import { createHash, randomBytes } from 'crypto';
import express from 'express';
import request from 'supertest';
import { CollaborationGateway } from '../collaboration/collaboration.gateway';
import { ProjectsController } from '../projects/projects.controller';
import { McpToolsService } from './mcp-tools.service';
import { mountMcp } from './mount';
import { allowedRedirect, McpOAuthProvider } from './oauth.provider';

/**
 * The whole way an AI tool connects, as Claude Code or Codex does it: discovery, registration, sign-in with PKCE, consent, tokens, MCP calls, refresh, and revocation. Real OAuth endpoints (the MCP SDK's), the real provider and mount; the database is a small in-memory stand-in, and the projects behind the tools are stand-ins too.
 */

type Row = Record<string, any>;

function memoryDb() {
  const tables: Record<string, Row[]> = { clients: [], auths: [], grants: [] };
  const users = [
    { id: 7, accountStatus: 'active' },
    { id: 8, accountStatus: 'suspended' },
  ];
  const match = (row: Row, where: Row): boolean =>
    Object.entries(where).every(([k, v]) => {
      if (k === 'OR') return (v as Row[]).some((w) => match(row, w));
      if (v && typeof v === 'object' && !(v instanceof Date)) {
        if ('gt' in v) return row[k] > v.gt;
        return false;
      }
      return (row[k] ?? null) === v;
    });
  const table = (name: string, auto?: boolean) => ({
    findUnique: async ({ where, include }: Row) => {
      const row = tables[name].find((r) => match(r, where));
      if (!row) return null;
      const out: Row = { ...row };
      if (include?.client)
        out.client = tables.clients.find((c) => c.id === row.clientId);
      if (include?.user) out.user = users.find((u) => u.id === row.userId);
      return out;
    },
    findMany: async ({ where, include }: Row) =>
      tables[name]
        .filter((r) => match(r, where))
        .map((r) => ({
          ...r,
          ...(include?.client
            ? { client: tables.clients.find((c) => c.id === r.clientId) }
            : {}),
        })),
    create: async ({ data }: Row) => {
      const row = {
        createdAt: new Date(),
        ...(auto ? { id: tables[name].length + 1 } : {}),
        ...data,
      };
      tables[name].push(row);
      return row;
    },
    upsert: async ({ where, create, update }: Row) => {
      const row = tables[name].find((r) => match(r, where));
      if (row) return Object.assign(row, update);
      tables[name].push({ createdAt: new Date(), ...create });
      return create;
    },
    update: async ({ where, data }: Row) =>
      Object.assign(
        tables[name].find((r) => match(r, where))!,
        data,
      ),
    updateMany: async ({ where, data }: Row) => {
      const rows = tables[name].filter((r) => match(r, where));
      rows.forEach((r) => Object.assign(r, data));
      return { count: rows.length };
    },
    delete: async ({ where }: Row) => {
      tables[name] = tables[name].filter((r) => !match(r, where));
    },
  });
  return {
    tables,
    client: {
      oAuthClient: table('clients'),
      oAuthAuthorization: table('auths'),
      oAuthGrant: table('grants', true),
      user: {
        findUnique: async ({ where }: Row) =>
          users.find((u) => u.id === where.id) ?? null,
      },
    },
  };
}

function projectStandIns() {
  const files: Record<string, string> = {
    'main.tex':
      '\\documentclass{article}\n\\begin{document}\nHello\n\\end{document}\n',
  };
  const writes: string[] = [];
  const snapshots: string[] = [];
  const projects = {
    findByUserId: async () => [
      {
        uid: 'p1',
        title: 'Thesis',
        myRole: 'owner',
        ownerName: 'Ada',
        updatedAt: new Date(0),
        _count: { files: 1 },
      },
    ],
    checkAccess: async (uid: string, userId: number) =>
      uid === 'p1' && userId === 7
        ? { canView: true, canEdit: true, project: { id: 1 } }
        : { canView: false, canEdit: false, project: null },
    getProjectFiles: async () =>
      Object.entries(files).map(([path, content], i) => ({
        id: i + 1,
        path,
        content,
        filePath: null,
      })),
    findFolders: async () => [],
    getFileByPath: async (_id: number, path: string) =>
      path in files
        ? {
            id: 1,
            path,
            content: files[path],
            isFolder: false,
            filePath: null,
            isMain: path === 'main.tex',
          }
        : null,
    writeFileContentByPath: async (
      _uid: string,
      path: string,
      content: string,
    ) => {
      files[path] = content;
      writes.push(path);
      return true;
    },
    createFile: async (
      _id: number,
      data: { path: string; content: string },
    ) => {
      files[data.path] = data.content;
      writes.push(data.path);
    },
    ensureFolders: async () => undefined,
    deleteFile: async () => undefined,
    create: async () => ({ uid: 'p2', title: 'New' }),
  };
  const gateway = {
    liveText: () => null,
    replaceLiveText: async () => true,
    forgetPaths: async () => undefined,
    announce: () => undefined,
    flushFiles: async () => undefined,
  };
  const controller = {
    compile: async () => ({
      success: false,
      errors: ['main.tex:3: Undefined control sequence.'],
      log: 'x'.repeat(10),
    }),
  };
  const moduleRef = {
    get: (cls: unknown) =>
      cls === CollaborationGateway
        ? gateway
        : cls === ProjectsController
          ? controller
          : null,
  };
  const history = {
    createSnapshot: async (input: { filePath: string }) =>
      void snapshots.push(input.filePath),
  };
  const settings = {
    getProjectSettings: async () => ({ mainDocument: 'main.tex' }),
  };
  return {
    files,
    writes,
    snapshots,
    tools: new McpToolsService(
      projects as never,
      history as never,
      settings as never,
      moduleRef as never,
    ),
  };
}

describe('MCP for AI tools', () => {
  const env = { ...process.env };
  let app: express.Express;
  let db: ReturnType<typeof memoryDb>;
  let stand: ReturnType<typeof projectStandIns>;

  beforeAll(() => {
    process.env.NODE_ENV = 'test';
    process.env.PORT = '2199';
    process.env.FRONTEND_URL = 'http://localhost:2160';
  });
  afterAll(() => {
    process.env = env;
  });

  beforeEach(() => {
    db = memoryDb();
    stand = projectStandIns();
    const apiKeys = {
      validateApiKey: async (key: string) =>
        key === 'txr_good' ? { id: 7, accountStatus: 'active' } : null,
    };
    const audit = { log: async () => undefined };
    const provider = new McpOAuthProvider(
      db as never,
      apiKeys as never,
      audit as never,
    );
    app = express();
    app.set('trust proxy', 1);
    app.use(express.json());
    app.use(express.urlencoded({ extended: true }));
    const nest = {
      get: (cls: unknown) =>
        cls === McpOAuthProvider ? provider : stand.tools,
      getHttpAdapter: () => ({ getInstance: () => app }),
    };
    mountMcp(nest as never);
    (app as unknown as { provider: McpOAuthProvider }).provider = provider;
  });

  const provider = () =>
    (app as unknown as { provider: McpOAuthProvider }).provider;
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const redirect = 'http://127.0.0.1:33418/callback';

  /** Registration, sign-in, consent, and the code exchange, as a client runs them. */
  async function connect(userId = 7) {
    const reg = await request(app)
      .post('/register')
      .send({
        redirect_uris: [redirect],
        token_endpoint_auth_method: 'none',
        client_name: 'Claude Code',
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
      });
    expect(reg.status).toBe(201);
    const clientId = reg.body.client_id as string;
    const auth = await request(app).get('/authorize').query({
      response_type: 'code',
      client_id: clientId,
      redirect_uri: redirect,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state: 's1',
      scope: 'texer',
    });
    expect(auth.status).toBe(302);
    const consent = new URL(auth.headers.location);
    expect(consent.origin + consent.pathname).toBe(
      'http://localhost:2160/oauth/authorize',
    );
    const requestId = consent.searchParams.get('request')!;
    expect(await provider().pendingRequest(requestId)).toMatchObject({
      client: { name: 'Claude Code' },
      redirectHost: '127.0.0.1:33418',
    });
    const back = new URL((await provider().decide(requestId, userId, true))!);
    expect(back.searchParams.get('state')).toBe('s1');
    const code = back.searchParams.get('code')!;
    const tokens = await request(app).post('/token').type('form').send({
      grant_type: 'authorization_code',
      code,
      code_verifier: verifier,
      client_id: clientId,
      redirect_uri: redirect,
    });
    return { clientId, code, tokens };
  }

  const rpc = (token: string, method: string, params: Row = {}, id = 1) =>
    request(app)
      .post('/mcp')
      .set('Authorization', `Bearer ${token}`)
      .set('Accept', 'application/json, text/event-stream')
      .send({ jsonrpc: '2.0', id, method, params });

  it('says where to sign in, and that clients may name themselves by a metadata document', async () => {
    const as = await request(app).get(
      '/.well-known/oauth-authorization-server',
    );
    expect(as.body).toMatchObject({
      issuer: 'http://localhost:2199/',
      authorization_endpoint: 'http://localhost:2199/authorize',
      registration_endpoint: 'http://localhost:2199/register',
      client_id_metadata_document_supported: true,
    });
    expect(as.body.code_challenge_methods_supported).toContain('S256');
    const rs = await request(app).get(
      '/.well-known/oauth-protected-resource/mcp',
    );
    expect(rs.body.resource).toBe('http://localhost:2199/mcp');
    const anonymous = await request(app).post('/mcp').send({});
    expect(anonymous.status).toBe(401);
    expect(anonymous.headers['www-authenticate']).toContain(
      'resource_metadata="http://localhost:2199/.well-known/oauth-protected-resource/mcp"',
    );
  });

  it('refuses redirects that could run or read something in the browser', async () => {
    expect(allowedRedirect('javascript:alert(1)')).toBe(false);
    expect(allowedRedirect('http://evil.example/cb')).toBe(false);
    expect(allowedRedirect('http://localhost:9/cb')).toBe(true);
    expect(allowedRedirect('cursor://anysphere.cursor-retrieval/oauth')).toBe(
      true,
    );
    const reg = await request(app)
      .post('/register')
      .send({
        redirect_uris: ['javascript:alert(1)'],
        token_endpoint_auth_method: 'none',
      });
    expect(reg.status).toBe(400);
  });

  it('signs a person in with PKCE, once per code', async () => {
    const { clientId, code, tokens } = await connect();
    expect(tokens.status).toBe(200);
    expect(tokens.body).toMatchObject({
      token_type: 'Bearer',
      expires_in: 3600,
      scope: 'texer',
    });
    expect(tokens.body.access_token).toMatch(/^texer_at_/);
    // Stored as hashes only.
    expect(JSON.stringify(db.tables.grants)).not.toContain(
      tokens.body.access_token,
    );
    const again = await request(app).post('/token').type('form').send({
      grant_type: 'authorization_code',
      code,
      code_verifier: verifier,
      client_id: clientId,
      redirect_uri: redirect,
    });
    expect(again.status).toBe(400);
    expect(again.body.error).toBe('invalid_grant');
  });

  it('refuses a code exchanged without the right verifier', async () => {
    const reg = await request(app)
      .post('/register')
      .send({ redirect_uris: [redirect], token_endpoint_auth_method: 'none' });
    const auth = await request(app).get('/authorize').query({
      response_type: 'code',
      client_id: reg.body.client_id,
      redirect_uri: redirect,
      code_challenge: challenge,
      code_challenge_method: 'S256',
    });
    const id = new URL(auth.headers.location).searchParams.get('request')!;
    const code = new URL(
      (await provider().decide(id, 7, true))!,
    ).searchParams.get('code')!;
    const res = await request(app)
      .post('/token')
      .type('form')
      .send({
        grant_type: 'authorization_code',
        code,
        code_verifier: 'wrong'.repeat(10),
        client_id: reg.body.client_id,
        redirect_uri: redirect,
      });
    expect(res.status).toBe(400);
  });

  it('sends the app away empty-handed when the person says no', async () => {
    const reg = await request(app)
      .post('/register')
      .send({ redirect_uris: [redirect], token_endpoint_auth_method: 'none' });
    const auth = await request(app).get('/authorize').query({
      response_type: 'code',
      client_id: reg.body.client_id,
      redirect_uri: redirect,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state: 'n',
    });
    const id = new URL(auth.headers.location).searchParams.get('request')!;
    const back = new URL((await provider().decide(id, 7, false))!);
    expect(back.searchParams.get('error')).toBe('access_denied');
    expect(back.searchParams.get('code')).toBeNull();
    expect(await provider().decide(id, 7, true)).toBeNull();
  });

  it("gives the tools the person's projects, and keeps each write in history", async () => {
    const { tokens } = await connect();
    const token = tokens.body.access_token as string;
    const init = await rpc(token, 'initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'test', version: '1' },
    });
    expect(init.status).toBe(200);
    expect(init.body.result.serverInfo.name).toBe('texer');
    const list = await rpc(token, 'tools/list', {}, 2);
    expect(list.body.result.tools.map((t: Row) => t.name).sort()).toEqual([
      'compile',
      'create_project',
      'delete_file',
      'edit_file',
      'list_files',
      'list_projects',
      'read_file',
      'write_file',
    ]);
    const projects = await rpc(
      token,
      'tools/call',
      { name: 'list_projects', arguments: {} },
      3,
    );
    expect(JSON.parse(projects.body.result.content[0].text)[0]).toMatchObject({
      uid: 'p1',
      title: 'Thesis',
      url: 'http://localhost:2160/projects/p1',
    });
    const edit = await rpc(
      token,
      'tools/call',
      {
        name: 'edit_file',
        arguments: {
          project: 'p1',
          path: 'main.tex',
          old_text: 'Hello',
          new_text: 'Hello, TeXeR',
        },
      },
      4,
    );
    expect(edit.body.result.isError).toBeFalsy();
    expect(stand.files['main.tex']).toContain('Hello, TeXeR');
    expect(stand.snapshots).toEqual(['main.tex']);
    const sneaky = await rpc(
      token,
      'tools/call',
      {
        name: 'write_file',
        arguments: { project: 'p1', path: '../etc/passwd', content: 'x' },
      },
      5,
    );
    expect(sneaky.body.result.isError).toBe(true);
    const other = await rpc(
      token,
      'tools/call',
      {
        name: 'read_file',
        arguments: { project: 'someone-elses', path: 'main.tex' },
      },
      6,
    );
    expect(other.body.result.isError).toBe(true);
    const compile = await rpc(
      token,
      'tools/call',
      { name: 'compile', arguments: { project: 'p1' } },
      7,
    );
    expect(JSON.parse(compile.body.result.content[0].text)).toMatchObject({
      success: false,
      errors: ['main.tex:3: Undefined control sequence.'],
    });
  });

  it('rotates refresh tokens and stops a revoked app at once', async () => {
    const { clientId, tokens } = await connect();
    const refreshed = await request(app).post('/token').type('form').send({
      grant_type: 'refresh_token',
      refresh_token: tokens.body.refresh_token,
      client_id: clientId,
    });
    expect(refreshed.status).toBe(200);
    const stale = await request(app).post('/token').type('form').send({
      grant_type: 'refresh_token',
      refresh_token: tokens.body.refresh_token,
      client_id: clientId,
    });
    expect(stale.status).toBe(400);
    const token = refreshed.body.access_token as string;
    expect((await rpc(token, 'tools/list')).status).toBe(200);
    const [grant] = await provider().grantsFor(7);
    expect(grant).toMatchObject({ app: 'Claude Code' });
    expect(await provider().revokeGrant(7, grant.id)).toBe(true);
    expect((await rpc(token, 'tools/list')).status).toBe(401);
  });

  it('will not sign in a suspended account, and takes a TeXeR API key as a bearer token', async () => {
    const { tokens } = await connect(8);
    expect(tokens.status).toBe(400);
    expect((await rpc('txr_good', 'tools/list')).status).toBe(200);
    expect((await rpc('txr_bad', 'tools/list')).status).toBe(401);
  });
});
