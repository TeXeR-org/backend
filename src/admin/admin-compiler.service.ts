import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { createHash, randomBytes } from 'crypto';
import { Prisma } from '../../generated/prisma';
import { PrismaService } from '../prisma/prisma.service';
import { siteUrls } from '../common/site';

const DAY = 24 * 60 * 60 * 1000;
const SYNC_MS = 15_000;
const PUSH_EVERY_MS = 60_000;
/** Names the compiler gives compiles of its own accord, which no client may take. */
const RESERVED = new Set(['texer', 'anonymous', 'unrecognized', 'api']);
const NAME = /^[a-z0-9_-]{1,32}$/;

export const RECORD_SORTS = [
  'finishedAt',
  'durationMs',
  'queuedMs',
  'client',
  'engine',
  'outcome',
] as const;

type DayCount = { day: string; count: number };
type Person = { id: number; name: string; email: string };
type ProjectName = { uid: string; title: string };

export interface LiveJob {
  id: string;
  client: string;
  source: string | null;
  engine: string;
  userId: number | null;
  projectUid: string | null;
  files: number;
  state: 'running' | 'queued';
  queuedAt: string;
  startedAt: string | null;
  elapsedMs: number;
}

/**
 * TeXeR's compiler, seen from the admin panel.
 *
 * Every 15 seconds this service talks to the compiler with the internal token: it pushes the clients issued here (their names, limits, and keys' sha256, never a key), and collects the compiles that finished since it last asked into `compile_records`. Issuing, changing, rotating, or revoking a client pushes the list at once, so the change works within seconds and needs no restart. A key is made here, shown once, and kept only as its hash.
 */
@Injectable()
export class AdminCompilerService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(AdminCompilerService.name);
  private timer: NodeJS.Timeout | null = null;
  private cursor = 0;
  private lastPush = 0;
  private lastPushed = '';
  private syncing = false;

  constructor(private readonly prisma: PrismaService) {}

  private get db() {
    return this.prisma.client;
  }

  private get compiler(): { url: string; secret: string } | null {
    const url = siteUrls().compiler;
    const secret = process.env.COMPILER_INTERNAL_SECRET ?? '';
    return url && secret ? { url, secret } : null;
  }

  onModuleInit() {
    if (process.env.NODE_ENV === 'test' || !this.compiler) return;
    this.timer = setInterval(() => void this.sync(), SYNC_MS);
    this.timer.unref();
    setTimeout(() => void this.sync(), 2000).unref();
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  private async call<T>(path: string, init: RequestInit = {}): Promise<T> {
    const c = this.compiler;
    if (!c)
      throw new Error(
        'The compiler is not set up: COMPILER_URL and COMPILER_INTERNAL_SECRET are needed.',
      );
    const response = await fetch(`${c.url}${path}`, {
      ...init,
      headers: {
        'Content-Type': 'application/json',
        'X-Internal-Token': c.secret,
        ...(init.headers ?? {}),
      },
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok)
      throw new Error(`The compiler answered ${response.status} to ${path}`);
    return (await response.json()) as T;
  }

  /** Push the clients (when they changed, or every minute in case the compiler restarted), then collect finished compiles. */
  async sync(forcePush = false): Promise<void> {
    if (this.syncing || !this.compiler) return;
    this.syncing = true;
    try {
      await this.pushClients(forcePush);
      await this.collect();
    } catch (error) {
      this.logger.debug(`compiler sync: ${(error as Error).message}`);
    } finally {
      this.syncing = false;
    }
  }

  private async pushClients(force: boolean) {
    const clients = await this.db.compilerClient.findMany({
      where: { revokedAt: null },
      select: { name: true, keyHash: true, rateLimit: true },
      orderBy: { name: 'asc' },
    });
    const signature = JSON.stringify(clients);
    if (
      !force &&
      signature === this.lastPushed &&
      Date.now() - this.lastPush < PUSH_EVERY_MS
    )
      return;
    await this.call('/internal/clients', {
      method: 'PUT',
      body: JSON.stringify({ clients }),
    });
    this.lastPushed = signature;
    this.lastPush = Date.now();
  }

  private async collect() {
    for (let round = 0; round < 10; round++) {
      const batch = await this.call<{
        records: (Omit<
          Prisma.CompileRecordCreateManyInput,
          'startedAt' | 'finishedAt'
        > & { seq: number; startedAt: string; finishedAt: string })[];
        last: number;
      }>(`/internal/records?after=${this.cursor}`);
      if (batch.records.length) {
        await this.db.compileRecord.createMany({
          data: batch.records.map((r) => ({
            jobId: r.jobId,
            client: r.client,
            source: r.source,
            engine: r.engine,
            userId: r.userId,
            projectUid: r.projectUid,
            outcome: r.outcome,
            queuedMs: r.queuedMs,
            durationMs: r.durationMs,
            files: r.files,
            startedAt: new Date(r.startedAt),
            finishedAt: new Date(r.finishedAt),
          })),
          skipDuplicates: true,
        });
        // Each named client's last compile.
        const last = new Map<string, Date>();
        for (const r of batch.records)
          last.set(r.client, new Date(r.finishedAt));
        for (const [name, at] of last) {
          if (RESERVED.has(name)) continue;
          await this.db.compilerClient.updateMany({
            where: {
              name,
              OR: [{ lastUsedAt: null }, { lastUsedAt: { lt: at } }],
            },
            data: { lastUsedAt: at },
          });
        }
      }
      this.cursor = batch.last;
      if (batch.records.length < 1000) break;
    }
  }

  // ── Live ──

  /** What the compiler is doing this moment, with the accounts and projects behind TeXeR's own compiles. */
  async live() {
    try {
      const now = await this.call<{
        engines: string[];
        active: number;
        queued: number;
        capacity: number;
        queueLimit: number;
        jobs: LiveJob[];
      }>('/internal/jobs');
      const userIds = [
        ...new Set(
          now.jobs
            .map((j) => j.userId)
            .filter((id): id is number => id !== null),
        ),
      ];
      const uids = [
        ...new Set(
          now.jobs
            .map((j) => j.projectUid)
            .filter((uid): uid is string => !!uid),
        ),
      ];
      const [users, projects]: [Person[], ProjectName[]] = await Promise.all([
        userIds.length
          ? this.db.user.findMany({
              where: { id: { in: userIds } },
              select: { id: true, name: true, email: true },
            })
          : [],
        uids.length
          ? this.db.project.findMany({
              where: { uid: { in: uids } },
              select: { uid: true, title: true },
            })
          : [],
      ]);
      const user = new Map<number, { id: number; name: string; email: string }>(
        users.map((u) => [u.id, u] as const),
      );
      const project = new Map<string, string>(
        projects.map((p) => [p.uid, p.title] as const),
      );
      return {
        up: true as const,
        ...now,
        jobs: now.jobs
          .sort((a, b) => b.elapsedMs - a.elapsedMs)
          .map((j) => ({
            ...j,
            user: j.userId ? (user.get(j.userId) ?? null) : null,
            projectTitle: j.projectUid
              ? (project.get(j.projectUid) ?? null)
              : null,
          })),
        checkedAt: new Date().toISOString(),
      };
    } catch (error) {
      return {
        up: false as const,
        error: (error as Error).message,
        checkedAt: new Date().toISOString(),
      };
    }
  }

  // ── History ──

  private async perDay(
    days: number,
    where: Prisma.Sql = Prisma.empty,
  ): Promise<DayCount[]> {
    const since = new Date(Date.now() - (days - 1) * DAY);
    since.setUTCHours(0, 0, 0, 0);
    const rows = await this.db.$queryRaw<{ day: Date; count: bigint }[]>(
      Prisma.sql`SELECT date_trunc('day', "finishedAt") AS day, count(*) AS count FROM compile_records WHERE "finishedAt" >= ${since} ${where} GROUP BY 1 ORDER BY 1`,
    );
    const byDay = new Map(
      rows.map((r) => [r.day.toISOString().slice(0, 10), Number(r.count)]),
    );
    return Array.from({ length: days }, (_, i) => {
      const day = new Date(since.getTime() + i * DAY)
        .toISOString()
        .slice(0, 10);
      return { day, count: byDay.get(day) ?? 0 };
    });
  }

  /** The compiler over `days`: totals, outcomes, engines, who compiles, timing, a daily series overall and failed, and the clients with their use. */
  async overview(days: number) {
    const since = new Date(Date.now() - days * DAY);
    const dayAgo = new Date(Date.now() - DAY);
    const range = { finishedAt: { gte: since } };
    const [
      total,
      byOutcome,
      byEngine,
      byClient,
      bySource,
      timing,
      today,
      series,
      failures,
      clients,
      perClient24h,
      perClientRange,
      users,
    ] = await Promise.all([
      this.db.compileRecord.count({ where: range }),
      this.db.compileRecord.groupBy({
        by: ['outcome'],
        where: range,
        _count: true,
      }),
      this.db.compileRecord.groupBy({
        by: ['engine'],
        where: range,
        _count: true,
      }),
      this.db.compileRecord.groupBy({
        by: ['client'],
        where: range,
        _count: true,
      }),
      this.db.compileRecord.groupBy({
        by: ['source'],
        where: { ...range, client: 'texer' },
        _count: true,
      }),
      this.db.$queryRaw<
        {
          p50: number | null;
          p95: number | null;
          avg_queue: number | null;
          max_queue: number | null;
        }[]
      >(
        Prisma.sql`SELECT percentile_cont(0.5) WITHIN GROUP (ORDER BY "durationMs") AS p50, percentile_cont(0.95) WITHIN GROUP (ORDER BY "durationMs") AS p95, avg("queuedMs") AS avg_queue, max("queuedMs") AS max_queue FROM compile_records WHERE "finishedAt" >= ${since}`,
      ),
      this.db.compileRecord.count({ where: { finishedAt: { gte: dayAgo } } }),
      this.perDay(days),
      this.perDay(days, Prisma.sql`AND outcome <> 'success'`),
      this.db.compilerClient.findMany({
        orderBy: [
          { revokedAt: { sort: 'asc', nulls: 'first' } },
          { name: 'asc' },
        ],
      }),
      this.db.compileRecord.groupBy({
        by: ['client'],
        where: { finishedAt: { gte: dayAgo } },
        _count: true,
      }),
      this.db.compileRecord.groupBy({
        by: ['client'],
        where: range,
        _count: true,
        _avg: { durationMs: true },
      }),
      this.db.compileRecord.findMany({
        where: { ...range, userId: { not: null } },
        distinct: ['userId'],
        select: { userId: true },
      }),
    ]);
    const count = (rows: { _count: number }[], pick: (r: never) => string) =>
      rows
        .map((r) => ({ name: pick(r as never) ?? 'unknown', count: r._count }))
        .sort((a, b) => b.count - a.count);
    const used24h = new Map(perClient24h.map((r) => [r.client, r._count]));
    const usedRange = new Map(
      perClientRange.map((r) => [
        r.client,
        { count: r._count, avgMs: Math.round(r._avg.durationMs ?? 0) },
      ]),
    );
    const ok = byOutcome.find((o) => o.outcome === 'success')?._count ?? 0;
    const t = timing[0] ?? {
      p50: null,
      p95: null,
      avg_queue: null,
      max_queue: null,
    };
    return {
      days,
      total,
      today,
      successRate: total ? ok / total : null,
      accounts: users.length,
      timing: {
        p50Ms: Math.round(Number(t.p50 ?? 0)),
        p95Ms: Math.round(Number(t.p95 ?? 0)),
        avgQueueMs: Math.round(Number(t.avg_queue ?? 0)),
        maxQueueMs: Number(t.max_queue ?? 0),
      },
      byOutcome: count(byOutcome, (r: { outcome: string }) => r.outcome),
      byEngine: count(byEngine, (r: { engine: string }) => r.engine),
      byClient: count(byClient, (r: { client: string }) => r.client),
      bySource: count(
        bySource,
        (r: { source: string | null }) => r.source ?? 'editor',
      ),
      series: { all: series, failed: failures },
      clients: clients.map((c) => ({
        id: c.id,
        name: c.name,
        keyPrefix: c.keyPrefix,
        rateLimit: c.rateLimit,
        note: c.note,
        createdAt: c.createdAt,
        rotatedAt: c.rotatedAt,
        revokedAt: c.revokedAt,
        lastUsedAt: c.lastUsedAt,
        compiles24h: used24h.get(c.name) ?? 0,
        compilesRange: usedRange.get(c.name)?.count ?? 0,
        avgMs: usedRange.get(c.name)?.avgMs ?? null,
      })),
    };
  }

  /** One page of finished compiles, newest first unless asked otherwise, with each one's account and project. */
  async records(query: {
    client?: string;
    outcome?: string;
    engine?: string;
    userId?: number;
    search?: string;
    sort: (typeof RECORD_SORTS)[number];
    order: 'asc' | 'desc';
    page: number;
    limit: number;
  }) {
    const where: Prisma.CompileRecordWhereInput = {
      ...(query.client ? { client: query.client } : {}),
      ...(query.outcome ? { outcome: query.outcome } : {}),
      ...(query.engine ? { engine: query.engine } : {}),
      ...(query.userId ? { userId: query.userId } : {}),
      ...(query.search
        ? {
            OR: [
              { projectUid: { contains: query.search } },
              { jobId: { startsWith: query.search } },
            ],
          }
        : {}),
    };
    const [rows, total] = await Promise.all([
      this.db.compileRecord.findMany({
        where,
        orderBy: { [query.sort]: query.order },
        skip: (query.page - 1) * query.limit,
        take: query.limit,
      }),
      this.db.compileRecord.count({ where }),
    ]);
    const userIds = [
      ...new Set(
        rows.map((r) => r.userId).filter((id): id is number => id !== null),
      ),
    ];
    const uids = [
      ...new Set(
        rows.map((r) => r.projectUid).filter((uid): uid is string => !!uid),
      ),
    ];
    const [users, projects]: [Person[], ProjectName[]] = await Promise.all([
      userIds.length
        ? this.db.user.findMany({
            where: { id: { in: userIds } },
            select: { id: true, name: true, email: true },
          })
        : [],
      uids.length
        ? this.db.project.findMany({
            where: { uid: { in: uids } },
            select: { uid: true, title: true },
          })
        : [],
    ]);
    const user = new Map<number, { id: number; name: string; email: string }>(
      users.map((u) => [u.id, u] as const),
    );
    const project = new Map<string, string>(
      projects.map((p) => [p.uid, p.title] as const),
    );
    return {
      data: rows.map((r) => ({
        ...r,
        user: r.userId ? (user.get(r.userId) ?? null) : null,
        projectTitle: r.projectUid ? (project.get(r.projectUid) ?? null) : null,
      })),
      meta: {
        page: query.page,
        limit: query.limit,
        total,
        totalPages: Math.ceil(total / query.limit),
        hasNext: query.page * query.limit < total,
        hasPrev: query.page > 1,
      },
    };
  }

  // ── Clients ──

  private newKey() {
    const key = `ck_${randomBytes(24).toString('base64url')}`;
    return {
      key,
      keyHash: createHash('sha256').update(key).digest('hex'),
      keyPrefix: key.slice(0, 10),
    };
  }

  private limitOf(value: unknown, fallback: number): number {
    if (value === undefined || value === null || value === '') return fallback;
    const n = Number(value);
    if (!Number.isInteger(n) || n < 1 || n > 10000)
      throw new BadRequestException(
        'The limit is a whole number of compiles a minute, from 1 to 10,000.',
      );
    return n;
  }

  /** A new client with a new key. The key is in the answer and nowhere else. A revoked client's name can be issued again: it gets a fresh key. */
  async create(
    body: { name?: unknown; rateLimit?: unknown; note?: unknown },
    actorId: number,
  ) {
    const name = (typeof body.name === 'string' ? body.name : '')
      .trim()
      .toLowerCase();
    if (!NAME.test(name))
      throw new BadRequestException(
        'A name is lowercase letters, digits, - and _, up to 32 characters.',
      );
    if (RESERVED.has(name))
      throw new BadRequestException(
        `"${name}" is a name the compiler uses itself.`,
      );
    const rateLimit = this.limitOf(body.rateLimit, 60);
    const note =
      typeof body.note === 'string' && body.note.trim()
        ? body.note.trim().slice(0, 200)
        : null;
    const existing = await this.db.compilerClient.findUnique({
      where: { name },
    });
    if (existing && !existing.revokedAt)
      throw new ConflictException(
        `There is already a client called "${name}". Rotate its key instead.`,
      );
    const fresh = this.newKey();
    const client = existing
      ? await this.db.compilerClient.update({
          where: { id: existing.id },
          data: {
            keyHash: fresh.keyHash,
            keyPrefix: fresh.keyPrefix,
            rateLimit,
            note,
            revokedAt: null,
            rotatedAt: new Date(),
            createdById: actorId,
          },
        })
      : await this.db.compilerClient.create({
          data: {
            name,
            keyHash: fresh.keyHash,
            keyPrefix: fresh.keyPrefix,
            rateLimit,
            note,
            createdById: actorId,
          },
        });
    void this.sync(true);
    return {
      client: {
        id: client.id,
        name: client.name,
        keyPrefix: client.keyPrefix,
        rateLimit: client.rateLimit,
      },
      key: fresh.key,
    };
  }

  private async live_(id: number) {
    const client = await this.db.compilerClient.findUnique({ where: { id } });
    if (!client) throw new NotFoundException('No such client.');
    return client;
  }

  async update(id: number, body: { rateLimit?: unknown; note?: unknown }) {
    const client = await this.live_(id);
    const data: Prisma.CompilerClientUpdateInput = {};
    if (body.rateLimit !== undefined)
      data.rateLimit = this.limitOf(body.rateLimit, client.rateLimit);
    if (body.note !== undefined)
      data.note =
        typeof body.note === 'string' && body.note.trim()
          ? body.note.trim().slice(0, 200)
          : null;
    const updated = await this.db.compilerClient.update({
      where: { id },
      data,
    });
    void this.sync(true);
    return {
      id: updated.id,
      name: updated.name,
      rateLimit: updated.rateLimit,
      note: updated.note,
    };
  }

  /** A new key for the same client: the old one stops working within seconds. */
  async rotate(id: number) {
    const client = await this.live_(id);
    if (client.revokedAt)
      throw new BadRequestException(
        'This client is revoked. Issue it again instead.',
      );
    const fresh = this.newKey();
    const updated = await this.db.compilerClient.update({
      where: { id },
      data: {
        keyHash: fresh.keyHash,
        keyPrefix: fresh.keyPrefix,
        rotatedAt: new Date(),
      },
    });
    void this.sync(true);
    return {
      client: {
        id: updated.id,
        name: updated.name,
        keyPrefix: updated.keyPrefix,
      },
      key: fresh.key,
    };
  }

  /** The key stops working within seconds; the client and its history stay, so it can be issued again. */
  async revoke(id: number) {
    const client = await this.live_(id);
    if (client.revokedAt) return { id, revokedAt: client.revokedAt };
    const updated = await this.db.compilerClient.update({
      where: { id },
      data: { revokedAt: new Date() },
    });
    void this.sync(true);
    return { id, revokedAt: updated.revokedAt };
  }
}
