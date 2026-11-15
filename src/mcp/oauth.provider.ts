import { Injectable, Logger } from '@nestjs/common';
import { createHash, randomBytes } from 'crypto';
import type { Response } from 'express';
import type {
  AuthorizationParams,
  OAuthServerProvider,
} from '@modelcontextprotocol/sdk/server/auth/provider.js';
import type { OAuthRegisteredClientsStore } from '@modelcontextprotocol/sdk/server/auth/clients.js';
import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import {
  InvalidClientMetadataError,
  InvalidGrantError,
  InvalidTokenError,
} from '@modelcontextprotocol/sdk/server/auth/errors.js';
import type {
  OAuthClientInformationFull,
  OAuthTokenRevocationRequest,
  OAuthTokens,
} from '@modelcontextprotocol/sdk/shared/auth.js';
import { PrismaService } from '../prisma/prisma.service';
import { ApiKeysService } from '../api-keys/api-keys.service';
import { AuditService } from '../audit/audit.service';
import { guardedFetch } from '../ai/url-guard';
import { siteUrls } from '../common/site';

/** The one scope: the projects the person can open, as they can open them. */
export const MCP_SCOPE = 'texer';

const ACCESS_TTL_S = 60 * 60;
const REFRESH_TTL_S = 60 * 60 * 24 * 60;
/** How long the consent page may take, and then how long the code lives. */
const REQUEST_TTL_MS = 10 * 60 * 1000;
const CODE_TTL_MS = 5 * 60 * 1000;
/** A client described by a metadata document is fetched again after this long. */
const METADATA_TTL_MS = 24 * 60 * 60 * 1000;
const METADATA_MAX_BYTES = 64 * 1024;

const hash = (value: string) =>
  createHash('sha256').update(value).digest('hex');
const token = (kind: 'at' | 'rt' | 'code' | 'req') =>
  `texer_${kind}_${randomBytes(32).toString('base64url')}`;

/** Where an app may be sent back to: https anywhere, http only on this machine (RFC 8252 loopback), or an app's own scheme (cursor://, vscode://). Never a scheme that runs or reads something in the browser. */
export function allowedRedirect(raw: string): boolean {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.hash) return false;
  if (url.protocol === 'https:') return true;
  if (url.protocol === 'http:')
    return ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
  return (
    /^[a-z][a-z0-9+.-]*:$/.test(url.protocol) &&
    ![
      'javascript:',
      'data:',
      'file:',
      'blob:',
      'vbscript:',
      'about:',
      'ftp:',
      'ws:',
      'wss:',
    ].includes(url.protocol)
  );
}

/**
 * TeXeR as an OAuth 2.1 authorization server for AI tools (Claude Code, claude.ai, Codex, Copilot), as the MCP specification asks: clients register themselves (dynamic client registration) or are described by a metadata document at their client_id URL; a person approves on texer.org (the consent page), signed in as themselves; the app gets a short-lived access token and a rotating refresh token, both stored here only as hashes and revocable from Settings. A TeXeR API key (txr_…) is accepted as a bearer token too, for tools that only take a fixed header.
 */
@Injectable()
export class McpOAuthProvider implements OAuthServerProvider {
  private readonly logger = new Logger(McpOAuthProvider.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly apiKeys: ApiKeysService,
    private readonly audit: AuditService,
  ) {}

  get clientsStore(): OAuthRegisteredClientsStore {
    return {
      getClient: (clientId) => this.getClient(clientId),
      registerClient: (client) => this.registerClient(client),
    };
  }

  private async getClient(
    clientId: string,
  ): Promise<OAuthClientInformationFull | undefined> {
    const row = await this.prisma.client.oAuthClient.findUnique({
      where: { id: clientId },
    });
    if (clientId.startsWith('https://')) {
      if (row && Date.now() - row.createdAt.getTime() < METADATA_TTL_MS)
        return row.metadata as OAuthClientInformationFull;
      return (
        (await this.fetchMetadataDocument(clientId)) ??
        (row?.metadata as OAuthClientInformationFull | undefined)
      );
    }
    return row ? (row.metadata as OAuthClientInformationFull) : undefined;
  }

  /** A client whose client_id is the address of its metadata document (Client ID Metadata Documents, the MCP specification's default way for clients to identify themselves; claude.ai's "published identity"). Fetched through the same guard that keeps server-side requests off private networks. */
  private async fetchMetadataDocument(
    url: string,
  ): Promise<OAuthClientInformationFull | undefined> {
    try {
      const response = await guardedFetch(false)(url, {
        headers: { Accept: 'application/json' },
        redirect: 'error',
        signal: AbortSignal.timeout(5000),
      });
      if (!response.ok) return undefined;
      const text = await response.text();
      if (text.length > METADATA_MAX_BYTES) return undefined;
      const doc = JSON.parse(text) as Partial<OAuthClientInformationFull>;
      const redirects = Array.isArray(doc.redirect_uris)
        ? doc.redirect_uris.filter(
            (r): r is string => typeof r === 'string' && allowedRedirect(r),
          )
        : [];
      if (doc.client_id !== url || !redirects.length) return undefined;
      const client: OAuthClientInformationFull = {
        client_id: url,
        client_name:
          typeof doc.client_name === 'string'
            ? doc.client_name.slice(0, 100)
            : undefined,
        client_uri:
          typeof doc.client_uri === 'string' ? doc.client_uri : undefined,
        redirect_uris: redirects,
        token_endpoint_auth_method: 'none',
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
      };
      await this.prisma.client.oAuthClient.upsert({
        where: { id: url },
        create: {
          id: url,
          name: client.client_name ?? null,
          redirectUris: redirects,
          metadata: client,
        },
        update: {
          name: client.client_name ?? null,
          redirectUris: redirects,
          metadata: client,
          createdAt: new Date(),
        },
      });
      return client;
    } catch (err) {
      this.logger.warn(
        `Client metadata document ${url} could not be read: ${(err as Error).message}`,
      );
      return undefined;
    }
  }

  private async registerClient(
    client: Omit<
      OAuthClientInformationFull,
      'client_id' | 'client_id_issued_at'
    >,
  ): Promise<OAuthClientInformationFull> {
    const redirects = (client.redirect_uris ?? [])
      .filter((r) => allowedRedirect(String(r)))
      .map(String);
    if (
      !redirects.length ||
      redirects.length !== (client.redirect_uris ?? []).length
    ) {
      throw new InvalidClientMetadataError(
        'Each redirect_uri must be https, http on localhost, or an app scheme.',
      );
    }
    const full: OAuthClientInformationFull = {
      ...client,
      client_name: client.client_name?.slice(0, 100),
      redirect_uris: redirects,
      client_id: `texer_client_${randomBytes(16).toString('base64url')}`,
      client_id_issued_at: Math.floor(Date.now() / 1000),
    };
    await this.prisma.client.oAuthClient.create({
      data: {
        id: full.client_id,
        name: full.client_name ?? null,
        redirectUris: redirects,
        metadata: full,
      },
    });
    return full;
  }

  /** The app asked to connect: the request is kept, and the person is sent to texer.org to approve it, signed in (OAuthController finishes it). */
  async authorize(
    client: OAuthClientInformationFull,
    params: AuthorizationParams,
    res: Response,
  ): Promise<void> {
    const id = token('req');
    await this.prisma.client.oAuthAuthorization.create({
      data: {
        id,
        clientId: client.client_id,
        redirectUri: params.redirectUri,
        codeChallenge: params.codeChallenge,
        scopes: params.scopes?.length ? params.scopes : [MCP_SCOPE],
        state: params.state ?? null,
        resource: params.resource?.href ?? null,
        expiresAt: new Date(Date.now() + REQUEST_TTL_MS),
      },
    });
    res.redirect(
      302,
      `${siteUrls().frontend}/oauth/authorize?request=${encodeURIComponent(id)}`,
    );
  }

  /** A pending request, for the consent page: what the app is and where it will be sent back. */
  async pendingRequest(id: string) {
    const row = await this.prisma.client.oAuthAuthorization.findUnique({
      where: { id },
      include: { client: true },
    });
    if (!row || row.approvedAt || row.expiresAt < new Date()) return null;
    const redirect = new URL(row.redirectUri);
    return {
      client: {
        name: row.client.name,
        id: row.clientId,
        uri:
          (row.client.metadata as OAuthClientInformationFull).client_uri ??
          null,
      },
      redirectHost:
        redirect.protocol === 'https:' || redirect.protocol === 'http:'
          ? redirect.host
          : redirect.protocol.replace(/:$/, ''),
      scopes: row.scopes,
    };
  }

  /** The person's answer on the consent page. Approved: a one-time code bound to them. Either way, where to send the browser. */
  async decide(
    id: string,
    userId: number,
    approve: boolean,
  ): Promise<string | null> {
    const row = await this.prisma.client.oAuthAuthorization.findUnique({
      where: { id },
    });
    if (!row || row.approvedAt || row.expiresAt < new Date()) return null;
    const back = new URL(row.redirectUri);
    if (row.state) back.searchParams.set('state', row.state);
    back.searchParams.set('iss', this.issuer());
    if (!approve) {
      await this.prisma.client.oAuthAuthorization.delete({ where: { id } });
      back.searchParams.set('error', 'access_denied');
      return back.href;
    }
    const code = token('code');
    const claimed = await this.prisma.client.oAuthAuthorization.updateMany({
      where: { id, approvedAt: null },
      data: {
        userId,
        approvedAt: new Date(),
        codeHash: hash(code),
        expiresAt: new Date(Date.now() + CODE_TTL_MS),
      },
    });
    if (!claimed.count) return null;
    void this.audit.log({
      userId,
      action: 'oauth.approve',
      resource: 'oauth_client',
      resourceId: row.clientId,
    });
    back.searchParams.set('code', code);
    return back.href;
  }

  private issuer() {
    return siteUrls().mcp;
  }

  private async approvedCode(client: OAuthClientInformationFull, code: string) {
    const row = await this.prisma.client.oAuthAuthorization.findUnique({
      where: { codeHash: hash(code) },
    });
    if (
      !row ||
      row.clientId !== client.client_id ||
      !row.userId ||
      row.usedAt ||
      row.expiresAt < new Date()
    ) {
      throw new InvalidGrantError('The authorization code is not valid.');
    }
    return row;
  }

  async challengeForAuthorizationCode(
    client: OAuthClientInformationFull,
    code: string,
  ): Promise<string> {
    return (await this.approvedCode(client, code)).codeChallenge;
  }

  async exchangeAuthorizationCode(
    client: OAuthClientInformationFull,
    code: string,
    _verifier?: string,
    redirectUri?: string,
  ): Promise<OAuthTokens> {
    const row = await this.approvedCode(client, code);
    if (redirectUri && redirectUri !== row.redirectUri)
      throw new InvalidGrantError(
        'The redirect_uri does not match the one the code was issued for.',
      );
    // Spent once: a second exchange of the same code finds nothing to claim.
    const spent = await this.prisma.client.oAuthAuthorization.updateMany({
      where: { id: row.id, usedAt: null },
      data: { usedAt: new Date() },
    });
    if (!spent.count)
      throw new InvalidGrantError('The authorization code was already used.');
    await this.assertActive(row.userId!);
    const issued = this.newTokens();
    await this.prisma.client.oAuthGrant.create({
      data: {
        clientId: client.client_id,
        userId: row.userId!,
        scopes: row.scopes,
        resource: row.resource,
        ...issued.stored,
      },
    });
    return issued.tokens(row.scopes);
  }

  async exchangeRefreshToken(
    client: OAuthClientInformationFull,
    refreshToken: string,
  ): Promise<OAuthTokens> {
    const grant = await this.prisma.client.oAuthGrant.findUnique({
      where: { refreshTokenHash: hash(refreshToken) },
    });
    if (
      !grant ||
      grant.clientId !== client.client_id ||
      grant.revokedAt ||
      grant.refreshExpiresAt < new Date()
    ) {
      throw new InvalidGrantError('The refresh token is not valid.');
    }
    await this.assertActive(grant.userId);
    // Rotated: the old refresh token stops working the moment the new one is issued.
    const issued = this.newTokens();
    const rotated = await this.prisma.client.oAuthGrant.updateMany({
      where: {
        id: grant.id,
        refreshTokenHash: grant.refreshTokenHash,
        revokedAt: null,
      },
      data: issued.stored,
    });
    if (!rotated.count)
      throw new InvalidGrantError('The refresh token is not valid.');
    return issued.tokens(grant.scopes);
  }

  private newTokens() {
    const access = token('at');
    const refresh = token('rt');
    return {
      stored: {
        accessTokenHash: hash(access),
        accessExpiresAt: new Date(Date.now() + ACCESS_TTL_S * 1000),
        refreshTokenHash: hash(refresh),
        refreshExpiresAt: new Date(Date.now() + REFRESH_TTL_S * 1000),
      },
      tokens: (scopes: string[]): OAuthTokens => ({
        access_token: access,
        token_type: 'Bearer',
        expires_in: ACCESS_TTL_S,
        refresh_token: refresh,
        scope: scopes.join(' '),
      }),
    };
  }

  private async assertActive(userId: number) {
    const user = await this.prisma.client.user.findUnique({
      where: { id: userId },
      select: { accountStatus: true },
    });
    if (!user || user.accountStatus !== 'active')
      throw new InvalidGrantError('This account cannot connect apps.');
  }

  async verifyAccessToken(value: string): Promise<AuthInfo> {
    const expiresAt = Math.floor(Date.now() / 1000) + ACCESS_TTL_S;
    if (value.startsWith('txr_')) {
      // The key's owner, when the key is valid.
      const owner = await this.apiKeys.validateApiKey(value);
      if (!owner || owner.accountStatus !== 'active')
        throw new InvalidTokenError('The API key is not valid.');
      return {
        token: value,
        clientId: 'api-key',
        scopes: [MCP_SCOPE],
        expiresAt,
        extra: { userId: owner.id },
      };
    }
    const grant = await this.prisma.client.oAuthGrant.findUnique({
      where: { accessTokenHash: hash(value) },
      include: { user: { select: { accountStatus: true } } },
    });
    if (
      !grant ||
      grant.revokedAt ||
      grant.accessExpiresAt < new Date() ||
      grant.user.accountStatus !== 'active'
    ) {
      throw new InvalidTokenError('The access token is not valid.');
    }
    // Last used, to the minute: enough for Settings, without a write on every call.
    if (!grant.lastUsedAt || Date.now() - grant.lastUsedAt.getTime() > 60_000) {
      void this.prisma.client.oAuthGrant
        .update({ where: { id: grant.id }, data: { lastUsedAt: new Date() } })
        .catch(() => undefined);
    }
    return {
      token: value,
      clientId: grant.clientId,
      scopes: grant.scopes,
      expiresAt: Math.floor(grant.accessExpiresAt.getTime() / 1000),
      ...(grant.resource ? { resource: new URL(grant.resource) } : {}),
      extra: { userId: grant.userId },
    };
  }

  async revokeToken(
    client: OAuthClientInformationFull,
    request: OAuthTokenRevocationRequest,
  ): Promise<void> {
    const h = hash(request.token);
    await this.prisma.client.oAuthGrant.updateMany({
      where: {
        clientId: client.client_id,
        revokedAt: null,
        OR: [{ accessTokenHash: h }, { refreshTokenHash: h }],
      },
      data: { revokedAt: new Date() },
    });
  }

  /** The apps a person has connected, for Settings. */
  async grantsFor(userId: number) {
    const grants = await this.prisma.client.oAuthGrant.findMany({
      where: { userId, revokedAt: null, refreshExpiresAt: { gt: new Date() } },
      include: { client: { select: { name: true, id: true } } },
      orderBy: { createdAt: 'desc' },
    });
    return grants.map((g) => ({
      id: g.id,
      app: g.client.name ?? 'An app',
      clientId: g.client.id,
      connectedAt: g.createdAt,
      lastUsedAt: g.lastUsedAt,
    }));
  }

  async revokeGrant(userId: number, id: number): Promise<boolean> {
    const done = await this.prisma.client.oAuthGrant.updateMany({
      where: { id, userId, revokedAt: null },
      data: { revokedAt: new Date() },
    });
    if (done.count)
      void this.audit.log({
        userId,
        action: 'oauth.revoke',
        resource: 'oauth_grant',
        resourceId: String(id),
      });
    return done.count > 0;
  }
}
