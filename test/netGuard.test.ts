import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { HttpClient, SourceError } from '../src/http/httpClient.js';
import { downloadDocument, DownloadRefusedError } from '../src/kb/fetchDocument.js';
import {
  assertPublicDestination,
  BlockedAddressError,
  createGuardedFetch,
  createGuardedLookup,
  isPublicAddress,
  systemResolver,
  type Resolver,
} from '../src/kb/netGuard.js';
import { fakeFetch, fakeResolver } from './helpers.js';

const client = (fetchImpl: ReturnType<typeof fakeFetch>) =>
  new HttpClient({ fetchImpl, userAgent: 'test', timeoutMs: 2000, maxRetries: 2, maxRetryAfterS: 1, defaultTtlMs: 0, sleep: async () => {} });

const pdf = () => new Response('%PDF-1.5 test', { status: 200, headers: { 'content-type': 'application/pdf' } });
const redirect = (to: string, status = 302) => new Response(null, { status, headers: { location: to } });

describe('isPublicAddress', () => {
  it.each([
    '127.0.0.1',
    '127.8.9.10',
    '10.1.2.3',
    '172.16.0.1',
    '172.31.255.255',
    '192.168.50.20',
    '100.64.0.1',
    '100.101.102.103', // Tailscale
    '169.254.169.254', // cloud metadata
    '0.0.0.0',
    '224.0.0.1',
    '255.255.255.255',
    '::',
    '::1',
    'fc00::1',
    'fd12:3456::1',
    'fe80::1',
    'ff02::1',
    '::ffff:127.0.0.1',
    '::ffff:7f00:1',
    '::ffff:192.168.1.1',
    '64:ff9b::7f00:1',
    'not-an-ip',
  ])('refuses %s', (ip) => expect(isPublicAddress(ip)).toBe(false));

  it.each(['8.8.8.8', '151.101.3.42', '93.184.216.34', '2606:4700:4700::1111', '::ffff:8.8.8.8'])('accepts %s', (ip) =>
    expect(isPublicAddress(ip)).toBe(true),
  );
});

describe('assertPublicDestination', () => {
  const resolve = fakeResolver({
    'nas.home': ['192.168.50.10'],
    'mixed.example': ['93.184.216.34', '10.0.0.5'],
    'v6local.example': ['fd00::1'],
  });

  it.each([
    'http://127.0.0.1:8000/',
    'http://localhost:5001/',
    'http://api.localhost/',
    'http://[::1]:3335/mcp',
    'http://[::ffff:127.0.0.1]/',
    'http://2130706433/', // 127.0.0.1 as a decimal number
    'http://0x7f.1/', // 127.0.0.1 in hexadecimal
    'http://[fe80::1]/',
    'http://169.254.169.254/latest/meta-data/',
    'http://nas.home/',
    'https://mixed.example/a.pdf',
    'https://v6local.example/',
  ])('refuses %s', async (u) => {
    await expect(assertPublicDestination(new URL(u), resolve)).rejects.toBeInstanceOf(BlockedAddressError);
  });

  it('accepts public addresses and names', async () => {
    await expect(assertPublicDestination(new URL('https://arxiv.org/pdf/2308.04079'), resolve)).resolves.toBeUndefined();
    await expect(assertPublicDestination(new URL('http://8.8.8.8/'), resolve)).resolves.toBeUndefined();
  });

  it('refuses when the DNS lookup fails', async () => {
    const failing: Resolver = async () => {
      throw new Error('ENOTFOUND');
    };
    await expect(assertPublicDestination(new URL('https://finnes-ikke.example/'), failing)).rejects.toThrow(/Could not resolve/);
  });
});

describe('downloadDocument', () => {
  const resolve = fakeResolver({ 'evil.example': ['192.168.50.20'] });

  it('refuses a local address without making any request', async () => {
    const f = fakeFetch([[/./, pdf()]]);
    await expect(downloadDocument(client(f), 'http://127.0.0.1:8000/doc.pdf', { maxBytes: 1e6, resolve })).rejects.toBeInstanceOf(
      DownloadRefusedError,
    );
    expect(f.calls).toEqual([]);
  });

  it('refuses host names that point to the home network', async () => {
    const f = fakeFetch([[/./, pdf()]]);
    await expect(downloadDocument(client(f), 'https://evil.example/doc.pdf', { maxBytes: 1e6, resolve })).rejects.toThrow(
      /192\.168\.50\.20/,
    );
    expect(f.calls).toEqual([]);
  });

  it('checks every redirect and refuses forwarding to a local address', async () => {
    const f = fakeFetch([
      [/robots\.txt/, new Response('', { status: 404 })],
      [/public\.example\/start/, redirect('http://127.0.0.1:5001/v1/convert')],
    ]);
    await expect(downloadDocument(client(f), 'https://public.example/start', { maxBytes: 1e6, resolve })).rejects.toThrow(
      /127\.0\.0\.1/,
    );
    expect(f.calls.some((c) => c.includes('127.0.0.1'))).toBe(false);
  });

  it('refuses redirects to host names that point locally', async () => {
    const f = fakeFetch([
      [/robots\.txt/, new Response('', { status: 404 })],
      [/public\.example\/start/, redirect('https://evil.example/doc.pdf', 301)],
    ]);
    await expect(downloadDocument(client(f), 'https://public.example/start', { maxBytes: 1e6, resolve })).rejects.toThrow(
      /local or private/,
    );
    expect(f.calls.some((c) => c.includes('evil.example'))).toBe(false);
  });

  it('follows public redirects and gives the final URL', async () => {
    const f = fakeFetch([
      [/robots\.txt/, new Response('', { status: 404 })],
      [/a\.example\/start/, redirect('https://b.example/final.pdf', 303)],
      [/b\.example\/final\.pdf/, pdf()],
    ]);
    const res = await downloadDocument(client(f), 'https://a.example/start', { maxBytes: 1e6, resolve });
    expect(res.finalUrl).toBe('https://b.example/final.pdf');
    expect(res.mediaType).toBe('application/pdf');
  });

  it('stops after too many redirects', async () => {
    let n = 0;
    const f = fakeFetch([
      [/robots\.txt/, new Response('', { status: 404 })],
      [/loop\.example/, () => redirect(`https://loop.example/${++n}`)],
    ]);
    await expect(
      downloadDocument(client(f), 'https://loop.example/0', { maxBytes: 1e6, resolve, maxRedirects: 3 }),
    ).rejects.toThrow(/Too many redirects/);
  });

  it('does not follow redirects from robots.txt', async () => {
    const f = fakeFetch([
      [/public\.example\/robots\.txt/, redirect('http://127.0.0.1:8000/robots.txt')],
      [/public\.example\/doc\.pdf/, pdf()],
    ]);
    await downloadDocument(client(f), 'https://public.example/doc.pdf', { maxBytes: 1e6, resolve });
    expect(f.calls.some((c) => c.includes('127.0.0.1'))).toBe(false);
  });
});

describe('IP pinning when connecting', () => {
  let server: http.Server;
  let port: number;
  let hits = 0;

  beforeAll(async () => {
    server = http.createServer((_req, res) => {
      hits++;
      res.end('secret local service');
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    port = (server.address() as AddressInfo).port;
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  it('lookup only passes on public addresses', async () => {
    const lookup = createGuardedLookup(fakeResolver({ ok: ['93.184.216.34'], bad: ['10.0.0.1'] }));
    const one = await new Promise<unknown[]>((r) => lookup('ok', {}, (...a) => r(a)));
    expect(one).toEqual([null, '93.184.216.34', 4]);
    const all = await new Promise<unknown[]>((r) => lookup('ok', { all: true }, (...a) => r(a)));
    expect(all).toEqual([null, [{ address: '93.184.216.34', family: 4 }]]);
    const bad = await new Promise<unknown[]>((r) => lookup('bad', { all: true }, (...a) => r(a)));
    expect(bad[0]).toBeInstanceOf(BlockedAddressError);
  });

  it('does not connect to localhost with a real socket', async () => {
    const guarded = createGuardedFetch(systemResolver);
    const err = await guarded(`http://localhost:${port}/`).catch((e: unknown) => e);
    expect((err as { cause?: Error }).cause?.name).toBe('BlockedAddressError');
    expect(hits).toBe(0);
  });

  it('stops DNS rebinding: the check before the request sees a public address, the connection gets a local one', async () => {
    let calls = 0;
    const rebinding: Resolver = async () => [{ address: ++calls === 1 ? '93.184.216.34' : '127.0.0.1', family: 4 }];
    const http = new HttpClient({
      fetchImpl: createGuardedFetch(rebinding),
      userAgent: 'test',
      timeoutMs: 2000,
      maxRetries: 2,
      maxRetryAfterS: 1,
      defaultTtlMs: 0,
      sleep: async () => {},
    });
    await expect(downloadDocument(http, `http://rebind.example:${port}/doc.pdf`, { maxBytes: 1e6, resolve: rebinding })).rejects.toBeInstanceOf(
      DownloadRefusedError,
    );
    expect(hits).toBe(0);
  });

  it('the HTTP client does not retry when the guard has stopped the request', async () => {
    let lookups = 0;
    const counting: Resolver = async () => {
      lookups++;
      return [{ address: '127.0.0.1', family: 4 }];
    };
    const http = new HttpClient({
      fetchImpl: createGuardedFetch(counting),
      userAgent: 'test',
      timeoutMs: 2000,
      maxRetries: 3,
      maxRetryAfterS: 1,
      defaultTtlMs: 0,
      sleep: async () => {},
    });
    const err = await http.request(`http://blocked.example:${port}/`, { method: 'GET' }, { source: 'download' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SourceError);
    expect((err as SourceError).kind).toBe('blocked');
    expect(lookups).toBe(1);
  });
});
