import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApp, type App, type AppOverrides } from '../src/app.js';
import { loadConfig, type AppConfig } from '../src/config.js';
import { MemoryResponseCache } from '../src/http/cache.js';
import type { FetchLike } from '../src/http/httpClient.js';
import { HashEmbedder } from '../src/kb/embeddings.js';
import type { Resolver } from '../src/kb/netGuard.js';

const here = path.dirname(fileURLToPath(import.meta.url));

export function fixture(name: string): string {
  return fs.readFileSync(path.join(here, 'fixtures', name), 'utf8');
}

export function fixtureJson<T = unknown>(name: string): T {
  return JSON.parse(fixture(name)) as T;
}

export function tmpDir(prefix = 'kb-test-'): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function testConfig(dataDir: string, env: Record<string, string> = {}): AppConfig {
  return loadConfig({
    KB_DATA_DIR: dataDir,
    CONTACT_EMAIL: 'tester@example.org',
    EMBEDDING_PROVIDER: 'hash',
    RERANK_ENABLED: 'false',
    HTTP_MAX_RETRIES: '2',
    LOG_LEVEL: 'error',
    ...env,
  });
}

type Responder = Response | ((url: string, init?: RequestInit) => Response | Promise<Response>);

/** Makes a fetch that answers based on regex patterns against the URL. Unknown URLs give 404. Logs all calls. */
export function fakeFetch(routes: [RegExp, Responder][]): FetchLike & { calls: string[] } {
  const calls: string[] = [];
  const fn = (async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push(url);
    for (const [re, resp] of routes) {
      if (re.test(url)) {
        const r = typeof resp === 'function' ? await resp(url, init) : resp.clone();
        return r;
      }
    }
    return new Response('not found', { status: 404 });
  }) as FetchLike & { calls: string[] };
  fn.calls = calls;
  return fn;
}

export const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

export const text = (body: string, status = 200, type = 'text/plain') =>
  new Response(body, { status, headers: { 'content-type': type } });

/** Default routes for all the sources with synthetic responses. */
export function standardRoutes(): [RegExp, Responder][] {
  return [
    [/api\.openalex\.org\/works\?.*search=/, json(fixtureJson('openalex-search.json'))],
    [/api\.openalex\.org\/works\/doi:10\.1234\/synth\.taa\.2021/, json(fixtureJson<{ results: unknown[] }>('openalex-search.json').results[0])],
    [/api\.semanticscholar\.org\/graph\/v1\/paper\/search/, json(fixtureJson('s2-search.json'))],
    [/api\.semanticscholar\.org\/graph\/v1\/paper\/[^/?]+\/citations/, json(fixtureJson('s2-citations.json'))],
    [
      /api\.semanticscholar\.org\/graph\/v1\/paper\/(DOI%3A10\.1234%2Fsynth\.taa\.2021|ARXIV%3A2101\.00001)\?/,
      json(fixtureJson<{ data: unknown[] }>('s2-search.json').data[0]),
    ],
    [/api\.crossref\.org\/works\?/, json(fixtureJson('crossref-search.json'))],
    [/api\.crossref\.org\/works\/10\.1234%2Fsynth\.taa\.2021/, json(fixtureJson('crossref-work.json'))],
    [/api\.crossref\.org\/works\/10\.1234%2Fsynth\.retracted\.2015/, json(fixtureJson('crossref-retracted.json'))],
    [/api\.unpaywall\.org\/v2\/10\.1234%2Fsynth\.taa\.2021/, json(fixtureJson('unpaywall.json'))],
    [/export\.arxiv\.org\/api\/query\?search_query=/, text(fixture('arxiv-search.xml'), 200, 'application/atom+xml')],
    [/export\.arxiv\.org\/api\/query\?id_list=2101\.00001/, text(fixture('arxiv-search.xml'), 200, 'application/atom+xml')],
    [/oaipmh\.arxiv\.org\/oai\?.*2101\.00001/, text(fixture('arxiv-oai.xml'), 200, 'text/xml')],
  ];
}

/** Fake DNS lookup: every name gives a public address, except those given in `map`. */
export function fakeResolver(map: Record<string, string[]> = {}): Resolver {
  return async (hostname) => {
    const addrs = map[hostname] ?? ['93.184.216.34'];
    return addrs.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));
  };
}

export function testApp(
  dataDir: string,
  fetchImpl: FetchLike,
  env: Record<string, string> = {},
  overrides: AppOverrides = {},
): App {
  return createApp(testConfig(dataDir, env), {
    fetchImpl,
    cache: new MemoryResponseCache(),
    embedder: new HashEmbedder(64),
    sleep: async () => undefined,
    resolver: fakeResolver(),
    ...overrides,
  });
}
