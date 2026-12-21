import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { fetch as undiciFetch } from 'undici';
import { afterEach, describe, expect, it } from 'vitest';
import type { App } from '../src/app.js';
import { hostnameFromHeader, startHttpServer, tokenMatches, validateHttpOptions } from '../src/httpServer.js';
import { fakeFetch, standardRoutes, testApp, tmpDir } from './helpers.js';

const TOKEN = 'a'.repeat(16) + 'b'.repeat(16) + 'c'.repeat(16);

let app: App | undefined;
let server: http.Server | undefined;
afterEach(async () => {
  await new Promise<void>((r) => (server ? server.close(() => r()) : r()));
  server = undefined;
  app?.close();
});

async function start(extra: { allowedHosts?: string[]; allowedOrigins?: string[] } = {}) {
  app = testApp(tmpDir(), fakeFetch(standardRoutes()));
  server = await startHttpServer(app, {
    host: '127.0.0.1',
    port: 0,
    token: TOKEN,
    allowedHosts: extra.allowedHosts ?? [],
    allowedOrigins: extra.allowedOrigins ?? [],
  });
  return (server.address() as AddressInfo).port;
}

/** Raw HTTP request, so we can set the Host header ourselves. */
function raw(
  port: number,
  opts: { method?: string; path?: string; headers?: Record<string, string>; body?: string },
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, method: opts.method ?? 'GET', path: opts.path ?? '/healthz', headers: opts.headers },
      (res) => {
        let body = '';
        res.on('data', (c) => (body += c));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body }));
      },
    );
    req.on('error', reject);
    req.end(opts.body);
  });
}

const initBody = JSON.stringify({
  jsonrpc: '2.0',
  id: 1,
  method: 'initialize',
  params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } },
});
const mcpHeaders = (extra: Record<string, string> = {}) => ({
  'content-type': 'application/json',
  accept: 'application/json, text/event-stream',
  ...extra,
});

async function connect(port: number): Promise<Client> {
  const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${TOKEN}` } },
    fetch: undiciFetch as unknown as typeof fetch,
  });
  const client = new Client({ name: 'http-test', version: '1.0.0' });
  await client.connect(transport);
  return client;
}

describe('helpers', () => {
  it('compares tokens', () => {
    expect(tokenMatches(`Bearer ${TOKEN}`, TOKEN)).toBe(true);
    expect(tokenMatches(`bearer ${TOKEN}`, TOKEN)).toBe(true);
    expect(tokenMatches(`Bearer ${TOKEN}x`, TOKEN)).toBe(false);
    expect(tokenMatches(`Bearer x`, TOKEN)).toBe(false);
    expect(tokenMatches(TOKEN, TOKEN)).toBe(false);
    expect(tokenMatches(undefined, TOKEN)).toBe(false);
  });

  it('reads the host name from Host', () => {
    expect(hostnameFromHeader('MyServer.Example.ts.net')).toBe('myserver.example.ts.net');
    expect(hostnameFromHeader('127.0.0.1:3335')).toBe('127.0.0.1');
    expect(hostnameFromHeader('[::1]:3335')).toBe('::1');
    expect(hostnameFromHeader(undefined)).toBeUndefined();
  });

  it('refuses to start without a token or with a token that is too short', () => {
    expect(() => validateHttpOptions({ host: '127.0.0.1', port: 1 })).toThrow(/requires MCP_TOKEN/);
    expect(() => validateHttpOptions({ host: '127.0.0.1', port: 1, token: 'kort' })).toThrow(/at least 32 characters/);
  });
});

describe('HTTP transport', () => {
  it('health check without a token', async () => {
    const port = await start();
    const res = await raw(port, {});
    expect(res.status).toBe(200);
    expect(JSON.parse(res.body)).toEqual({ status: 'ok' });
  });

  it('401 without a token and with a wrong token', async () => {
    const port = await start();
    const none = await raw(port, { method: 'POST', path: '/mcp', headers: mcpHeaders(), body: initBody });
    expect(none.status).toBe(401);
    expect(none.headers['www-authenticate']).toMatch(/^Bearer/);
    const wrong = await raw(port, {
      method: 'POST',
      path: '/mcp',
      headers: mcpHeaders({ authorization: `Bearer ${'x'.repeat(48)}` }),
      body: initBody,
    });
    expect(wrong.status).toBe(401);
  });

  it('accepts the right token for initialize', async () => {
    const port = await start();
    const res = await raw(port, {
      method: 'POST',
      path: '/mcp',
      headers: mcpHeaders({ authorization: `Bearer ${TOKEN}` }),
      body: initBody,
    });
    expect(res.status).toBe(200);
    expect(res.body).toContain('shelf');
  });

  it('rejects an unknown Host and accepts the configured Funnel host', async () => {
    const port = await start({ allowedHosts: ['myserver.example.ts.net'] });
    expect((await raw(port, { headers: { host: 'evil.example' } })).status).toBe(403);
    expect((await raw(port, { headers: { host: 'myserver.example.ts.net' } })).status).toBe(200);
    expect((await raw(port, { headers: { host: `localhost:${port}` } })).status).toBe(200);
  });

  it('rejects an unknown Origin when MCP_ALLOWED_ORIGINS is set', async () => {
    const port = await start({ allowedOrigins: ['https://claude.ai'] });
    expect((await raw(port, { headers: { origin: 'https://evil.example' } })).status).toBe(403);
    expect((await raw(port, { headers: { origin: 'https://claude.ai' } })).status).toBe(200);
    expect((await raw(port, {})).status).toBe(200);
  });

  it('405 for GET /mcp and 404 for unknown paths', async () => {
    const port = await start();
    const get = await raw(port, { method: 'GET', path: '/mcp', headers: { authorization: `Bearer ${TOKEN}` } });
    expect(get.status).toBe(405);
    expect((await raw(port, { path: '/other' })).status).toBe(404);
  });

  it('smoke test with the MCP client: tools, search and concurrent sessions against the same database', async () => {
    const port = await start();
    const importDir = app!.config.importAllowedDirs[0]!;
    fs.mkdirSync(importDir, { recursive: true });
    fs.writeFileSync(path.join(importDir, 'a.md'), '# Skygger\n\nCascaded shadow maps split the frustum.\n');
    fs.writeFileSync(path.join(importDir, 'b.md'), '# Antialiasing\n\nTemporal anti-aliasing reuses history.\n');

    const [c1, c2] = await Promise.all([connect(port), connect(port)]);
    try {
      const { tools } = await c1.listTools();
      expect(tools).toHaveLength(13);

      const search = (await c1.callTool({ name: 'search_papers', arguments: { query: 'temporal anti-aliasing', limit: 3 } })) as {
        content: { text: string }[];
      };
      expect(JSON.parse(search.content[0]!.text).results[0].doi).toBe('10.1234/synth.taa.2021');

      const [r1, r2] = await Promise.all([
        c1.callTool({ name: 'ingest_document', arguments: { path: 'a.md' } }),
        c2.callTool({ name: 'ingest_document', arguments: { path: 'b.md' } }),
      ]);
      for (const r of [r1, r2] as { isError?: boolean; content: { text: string }[] }[]) {
        expect(r.isError ?? false).toBe(false);
        expect(JSON.parse(r.content[0]!.text).status).toBe('indexed');
      }
      const list = (await c2.callTool({ name: 'list_documents', arguments: {} })) as { content: { text: string }[] };
      expect(JSON.parse(list.content[0]!.text).total).toBe(2);
      const kb = (await c1.callTool({ name: 'search_knowledge', arguments: { query: 'cascaded shadow maps' } })) as {
        content: { text: string }[];
      };
      expect(JSON.parse(kb.content[0]!.text).results[0].source.title).toBe('Skygger');
    } finally {
      await Promise.all([c1.close(), c2.close()]);
    }
  });
});
