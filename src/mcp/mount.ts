import { Logger } from '@nestjs/common';
import type { NestExpressApplication } from '@nestjs/platform-express';
import type { Express, NextFunction, Request, Response } from 'express';
import {
  createOAuthMetadata,
  getOAuthProtectedResourceMetadataUrl,
  mcpAuthRouter,
} from '@modelcontextprotocol/sdk/server/auth/router.js';
import { requireBearerAuth } from '@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { siteUrls } from '../common/site';
import { MCP_SCOPE, McpOAuthProvider } from './oauth.provider';
import { McpToolsService } from './mcp-tools.service';

const logger = new Logger('MCP');

/** AI tools call from anywhere, with a bearer token and never a cookie, so any origin may: there is no session here for another site to ride on. */
function anyOrigin(req: Request, res: Response, next: NextFunction) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  res.setHeader(
    'Access-Control-Allow-Headers',
    'Authorization, Content-Type, Accept, Mcp-Session-Id, Mcp-Protocol-Version, Last-Event-ID',
  );
  res.setHeader(
    'Access-Control-Expose-Headers',
    'Mcp-Session-Id, WWW-Authenticate',
  );
  if (req.method === 'OPTIONS') {
    res.sendStatus(204);
    return;
  }
  next();
}

/**
 * Serves TeXeR to AI tools, on the API's own process at the MCP address (siteUrls().mcp: https://mcp.<domain>, or this machine in development):
 *
 *   <mcp>/mcp                                   the MCP server (Streamable HTTP, stateless; one server per request, bound to the token's person)
 *   <mcp>/.well-known/oauth-protected-resource/mcp, /.well-known/oauth-authorization-server   discovery
 *   <mcp>/authorize, /token, /register, /revoke   OAuth 2.1 with PKCE, dynamic client registration, and client metadata documents
 *
 * Mounted on Express before Nest's own routes and CORS, which are for texer.org's pages, not for these.
 */
export function mountMcp(app: NestExpressApplication): void {
  const base = siteUrls().mcp;
  if (!base) {
    logger.warn('MCP is off: set DOMAIN_NAME for its address (mcp.<domain>).');
    return;
  }
  const issuerUrl = new URL(base);
  const mcpUrl = new URL('/mcp', base);
  const docs = siteUrls().frontend
    ? new URL('/docs/ai-tools', siteUrls().frontend)
    : undefined;
  const provider = app.get(McpOAuthProvider);
  const tools = app.get(McpToolsService);
  const http: Express = app.getHttpAdapter().getInstance();

  // The authorization server's metadata, as the library writes it, plus the one thing it does not say: that a client may name itself by the address of its metadata document (OAuthProvider.getClient reads those).
  const metadata = {
    ...createOAuthMetadata({
      provider,
      issuerUrl,
      scopesSupported: [MCP_SCOPE],
      serviceDocumentationUrl: docs,
    }),
    client_id_metadata_document_supported: true,
  };
  http.get(
    '/.well-known/oauth-authorization-server',
    anyOrigin,
    (_req, res) => {
      res.json(metadata);
    },
  );
  http.use(
    mcpAuthRouter({
      provider,
      issuerUrl,
      scopesSupported: [MCP_SCOPE],
      resourceName: 'TeXeR',
      resourceServerUrl: mcpUrl,
      serviceDocumentationUrl: docs,
    }),
  );

  const bearer = requireBearerAuth({
    verifier: provider,
    resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(mcpUrl),
  });
  const notStreaming = (_req: Request, res: Response) => {
    res
      .status(405)
      .setHeader('Allow', 'POST')
      .json({
        jsonrpc: '2.0',
        error: { code: -32000, message: 'This server answers POST only.' },
        id: null,
      });
  };

  http.options('/mcp', anyOrigin);
  http.get('/mcp', anyOrigin, notStreaming);
  http.delete('/mcp', anyOrigin, notStreaming);
  http.post('/mcp', anyOrigin, bearer, async (req: Request, res: Response) => {
    const userId = Number(req.auth?.extra?.userId);
    if (!Number.isInteger(userId)) {
      res.status(401).json({
        jsonrpc: '2.0',
        error: { code: -32001, message: 'Sign in again.' },
        id: null,
      });
      return;
    }
    const server = tools.serverFor(userId);
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    res.on('close', () => {
      void transport.close();
      void server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (err) {
      logger.error(`MCP request failed: ${(err as Error).message}`);
      if (!res.headersSent)
        res.status(500).json({
          jsonrpc: '2.0',
          error: { code: -32603, message: 'Something went wrong.' },
          id: null,
        });
    }
  });

  logger.log(`MCP at ${mcpUrl.href}`);
}
