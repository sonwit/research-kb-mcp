import { createHash, timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import type { App } from './app.js';
import { log } from './logger.js';
import { createServer } from './server.js';

/**
 * Streamable HTTP transport for use as a connector (e.g. in claude.ai via Tailscale Funnel).
 *
 * - `POST /mcp`: MCP requests. Requires `Authorization: Bearer <MCP_TOKEN>`.
 * - `GET /healthz`: health check without a token. Reveals nothing about the contents.
 *
 * Stateless mode: every request gets its own McpServer and transport. They all share the same App, and thus
 * the same SQLite connection and HTTP clients (rate limiting and cache are shared). better-sqlite3 is synchronous and
 * Node is single-threaded, so concurrent requests cannot corrupt the database.
 */

export interface HttpServerOptions {
  host: string;
  port: number;
  token: string;
  allowedHosts: string[];
  allowedOrigins: string[];
}

export const MIN_TOKEN_LENGTH = 32;
const MAX_BODY_BYTES = 4 * 1024 * 1024;
const LOOPBACK_HOSTS = ['localhost', '127.0.0.1', '::1'];

export class HttpConfigError extends Error {}

export function validateHttpOptions(opts: Partial<HttpServerOptions>): asserts opts is HttpServerOptions {
  if (!opts.token)
    throw new HttpConfigError(
      'MCP_TRANSPORT=http requires MCP_TOKEN. Create a random token, e.g. with "openssl rand -hex 32", and set it in the environment.',
    );
  if (opts.token.length < MIN_TOKEN_LENGTH)
    throw new HttpConfigError(`MCP_TOKEN must be at least ${MIN_TOKEN_LENGTH} characters (e.g. "openssl rand -hex 32").`);
}

/** Compares the Bearer token in constant time (compares SHA-256 of both, so the length does not leak). */
export function tokenMatches(authorization: string | undefined, token: string): boolean {
  const m = /^Bearer\s+(\S+)\s*$/i.exec(authorization ?? '');
  if (!m) return false;
  const given = createHash('sha256').update(m[1]!).digest();
  const expected = createHash('sha256').update(token).digest();
  return timingSafeEqual(given, expected);
}

/** Host name from the Host header, without port and brackets, in lower case. */
export function hostnameFromHeader(host: string | undefined): string | undefined {
  if (!host) return undefined;
  const h = host.trim().toLowerCase();
  if (h.startsWith('[')) return h.slice(1, h.indexOf(']'));
  return h.replace(/:\d+$/, '');
}

function sendJson(res: http.ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  if (res.headersSent) return;
  res.writeHead(status, { 'content-type': 'application/json', ...headers });
  res.end(JSON.stringify(body));
}

const jsonRpcError = (message: string) => ({ jsonrpc: '2.0', error: { code: -32000, message }, id: null });

export function createHttpHandler(app: App, opts: HttpServerOptions): http.RequestListener {
  const allowedHosts = new Set([...LOOPBACK_HOSTS, ...opts.allowedHosts.map((h) => h.toLowerCase())]);
  const allowedOrigins = new Set(opts.allowedOrigins.map((o) => o.toLowerCase().replace(/\/+$/, '')));

  return (req, res) => {
    void (async () => {
      const path = (req.url ?? '/').split('?')[0]!;

      // Protection against DNS rebinding: only known host names.
      const host = hostnameFromHeader(req.headers.host);
      if (!host || !allowedHosts.has(host)) {
        log.warn(`HTTP: rejected Host "${req.headers.host ?? ''}" (add it to MCP_ALLOWED_HOSTS if it is correct)`);
        sendJson(res, 403, { error: 'Host not allowed' });
        return;
      }
      const origin = req.headers.origin?.toLowerCase().replace(/\/+$/, '');
      if (origin && allowedOrigins.size > 0 && !allowedOrigins.has(origin)) {
        sendJson(res, 403, { error: 'Origin not allowed' });
        return;
      }

      if (path === '/healthz') {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          sendJson(res, 405, { error: 'Method not allowed' }, { allow: 'GET, HEAD' });
          return;
        }
        sendJson(res, 200, { status: 'ok' });
        return;
      }

      if (path !== '/mcp') {
        sendJson(res, 404, { error: 'Not found' });
        return;
      }

      if (!tokenMatches(req.headers.authorization, opts.token)) {
        sendJson(res, 401, jsonRpcError('Unauthorized'), { 'www-authenticate': 'Bearer realm="shelf"' });
        return;
      }

      if (req.method !== 'POST') {
        // Stateless server: no SSE stream on GET and no sessions to end with DELETE.
        sendJson(res, 405, jsonRpcError('Method not allowed.'), { allow: 'POST' });
        return;
      }
      if (Number(req.headers['content-length'] ?? 0) > MAX_BODY_BYTES) {
        sendJson(res, 413, jsonRpcError('Request too large.'));
        return;
      }

      const server = createServer(app);
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
      res.on('close', () => {
        void transport.close().catch(() => undefined);
        void server.close().catch(() => undefined);
      });
      await server.connect(transport);
      await transport.handleRequest(req, res);
    })().catch((err: unknown) => {
      log.error('HTTP: unexpected error', err);
      sendJson(res, 500, jsonRpcError('Internal server error'));
    });
  };
}

/** Starts the HTTP server. Resolves when it is listening; `port: 0` gives a free port (for tests). */
export async function startHttpServer(app: App, opts: Partial<HttpServerOptions>): Promise<http.Server> {
  validateHttpOptions(opts);
  const server = http.createServer(createHttpHandler(app, opts));
  // Long PDF ingests stream progress over SSE; do not cut requests at Node's default limit.
  server.requestTimeout = 0;
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port, opts.host, () => {
      server.off('error', reject);
      resolve();
    });
  });
  const addr = server.address() as AddressInfo;
  if (!LOOPBACK_HOSTS.includes(opts.host))
    log.warn(`The HTTP server is listening on ${opts.host}, not only loopback. Make sure the port is not open to the network.`);
  log.info(`HTTP: listening on http://${addr.address.includes(':') ? `[${addr.address}]` : addr.address}:${addr.port}/mcp`);
  return server;
}
