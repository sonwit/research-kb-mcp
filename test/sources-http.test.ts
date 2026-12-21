import { describe, expect, it } from 'vitest';
import { MemoryResponseCache } from '../src/http/cache.js';
import { HttpClient, parseRetryAfter, SourceError, stripSecrets } from '../src/http/httpClient.js';
import { buildArxivQuery, parseArxivAtom, parseArxivOaiLicense } from '../src/sources/arxiv.js';
import { isStandaloneWork, mapCrossrefWork, stripJats, type CrossrefWork } from '../src/sources/crossref.js';
import { mapOpenAlexWork, reconstructAbstract, type OpenAlexWork } from '../src/sources/openalex.js';
import { mapS2Paper, type S2Paper } from '../src/sources/semanticScholar.js';
import { mapUnpaywall, type UnpaywallRecord } from '../src/sources/unpaywall.js';
import { fakeFetch, fixture, fixtureJson, json } from './helpers.js';

describe('source mapping', () => {
  it('OpenAlex: rebuilds the abstract and finds the arXiv ID and OA locations', () => {
    expect(reconstructAbstract({ b: [1], a: [0], c: [2] })).toBe('a b c');
    const w = mapOpenAlexWork(fixtureJson<{ results: OpenAlexWork[] }>('openalex-search.json').results[0]!);
    expect(w).toMatchObject({
      sourceId: 'W100',
      doi: '10.1234/synth.taa.2021',
      arxivId: '2101.00001',
      venue: 'Journal of Synthetic Graphics',
      citationCount: 40,
      isRetracted: false,
      oaStatus: 'green',
      abstract: 'Synthetic abstract about temporal anti-aliasing.',
    });
    expect(w.authors?.[0]).toEqual({ name: 'Ada Testesen', orcid: '0000-0000-0000-0001' });
    expect(w.oaLocations).toEqual([
      expect.objectContaining({ pdfUrl: 'https://arxiv.org/pdf/2101.00001', license: 'cc-by', hostType: 'repository' }),
    ]);
  });

  it('Semantic Scholar: gets DOI, arXiv, influential and OA PDF', () => {
    const p = mapS2Paper(fixtureJson<{ data: S2Paper[] }>('s2-search.json').data[0]!);
    expect(p).toMatchObject({
      doi: '10.1234/synth.taa.2021',
      arxivId: '2101.00001',
      influentialCitationCount: 6,
      citationCount: 44,
      venue: 'Journal of Synthetic Graphics',
    });
    expect(p.oaLocations?.[0]).toMatchObject({ license: 'cc-by', reportedBy: 'semanticscholar' });
  });

  it('Crossref: license, preprint relation, retraction and JATS', () => {
    const c = mapCrossrefWork(fixtureJson<{ message: CrossrefWork }>('crossref-work.json').message);
    expect(c.arxivId).toBe('2101.00001');
    expect(c.publisherLicense).toEqual({ url: 'http://creativecommons.org/licenses/by/4.0/', contentVersion: 'vor' });
    expect(c.abstract).toBe('Synthetic abstract from Crossref.');
    expect(c.links?.[0]).toMatchObject({ url: 'https://zenodo.org/records/123456', kind: 'data' });
    expect(stripJats('<jats:p>a <jats:italic>b</jats:italic></jats:p>')).toBe('a b');
    const r = mapCrossrefWork(fixtureJson<{ message: CrossrefWork }>('crossref-retracted.json').message);
    expect(r.updates?.map((u) => u.type)).toEqual(['correction', 'retraction']);
    expect(r.year).toBe(2015);
    expect(isStandaloneWork({ type: 'component' })).toBe(false);
    expect(mapCrossrefWork({ DOI: '10.1/x', title: ['Behind the Scenes: <i>Portal</i> and  Its Paratexts'] }).title).toBe(
      'Behind the Scenes: Portal and Its Paratexts',
    );
    expect(isStandaloneWork({ type: 'journal-article' })).toBe(true);
  });

  it('Unpaywall: OA locations with license and version', () => {
    const u = mapUnpaywall(fixtureJson<UnpaywallRecord>('unpaywall.json'));
    expect(u.oaStatus).toBe('hybrid');
    expect(u.oaLocations).toHaveLength(2);
    expect(u.oaLocations?.[0]).toMatchObject({ hostType: 'publisher', version: 'publishedVersion', license: 'cc-by' });
    expect(u.oaLocations?.[1]?.license).toBeUndefined();
  });

  it('arXiv: parses Atom, license from OAI-PMH and builds the query', () => {
    const recs = parseArxivAtom(fixture('arxiv-search.xml'));
    expect(recs).toHaveLength(2);
    expect(recs[0]).toMatchObject({
      arxivId: '2101.00001',
      doi: '10.1234/synth.taa.2021',
      title: 'A Synthetic Study of Temporal Anti-Aliasing',
      year: 2021,
      venue: 'Journal of Synthetic Graphics 3(2), 2021',
      comment: '12 pages. Code: https://github.com/example/synthetic-taa',
    });
    expect(recs[0]!.oaLocations?.[0]?.pdfUrl).toBe('https://arxiv.org/pdf/2101.00001v2');
    expect(parseArxivOaiLicense(fixture('arxiv-oai.xml'))).toBe('http://creativecommons.org/licenses/by/4.0/');
    expect(buildArxivQuery('temporal anti-aliasing for games', { yearFrom: 2020 }, ['cs.GR'])).toBe(
      'all:temporal AND all:anti-aliasing AND all:games AND (cat:cs.GR) AND submittedDate:[202001010000 TO 999912312359]',
    );
    expect(buildArxivQuery('virtual shadow maps', {}, ['cs.GR', 'cs.CV'], 'or')).toBe(
      '(all:virtual OR all:shadow OR all:maps) AND (cat:cs.GR OR cat:cs.CV)',
    );
  });
});

describe('HTTP client', () => {
  const base = { userAgent: 'test', timeoutMs: 1000, maxRetries: 2, maxRetryAfterS: 5, defaultTtlMs: 60_000, sleep: async () => {} };

  it('retries on 503 and succeeds', async () => {
    let n = 0;
    const f = fakeFetch([[/x\.test/, () => (++n < 3 ? new Response('busy', { status: 503 }) : json({ ok: true }))]]);
    const http = new HttpClient({ ...base, fetchImpl: f });
    await expect(http.getJson('https://x.test/a', { source: 'openalex' })).resolves.toEqual({ ok: true });
    expect(f.calls).toHaveLength(3);
  });

  it('gives up after the max attempts with a SourceError', async () => {
    const f = fakeFetch([[/x\.test/, () => new Response('down', { status: 500 })]]);
    const http = new HttpClient({ ...base, fetchImpl: f });
    await expect(http.getJson('https://x.test/a', { source: 'crossref' })).rejects.toMatchObject({ kind: 'http', status: 500 });
    expect(f.calls).toHaveLength(3);
  });

  it('pauses the source when Retry-After is longer than we want to wait', async () => {
    const f = fakeFetch([[/x\.test/, () => json({ error: 'budget' }, 429, { 'retry-after': '34460' })]]);
    const http = new HttpClient({ ...base, fetchImpl: f });
    const err = await http.getJson('https://x.test/a', { source: 'openalex' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SourceError);
    expect((err as SourceError).kind).toBe('rate_limited');
    // The next request does not go out to the network at all.
    await expect(http.getJson('https://x.test/b', { source: 'openalex' })).rejects.toMatchObject({ kind: 'rate_limited' });
    expect(f.calls).toHaveLength(1);
  });

  it('pauses the source after persistent 429 without Retry-After', async () => {
    const f = fakeFetch([[/x\.test/, () => new Response('slow down', { status: 429 })]]);
    const http = new HttpClient({ ...base, fetchImpl: f });
    await expect(http.getJson('https://x.test/a', { source: 'semanticscholar' })).rejects.toMatchObject({ kind: 'rate_limited' });
    expect(f.calls).toHaveLength(3);
    await expect(http.getJson('https://x.test/b', { source: 'semanticscholar' })).rejects.toThrow(/pause/);
    expect(f.calls).toHaveLength(3);
    // Other sources are not affected.
    await expect(http.getJson('https://x.test/c', { source: 'crossref' })).rejects.toMatchObject({ kind: 'rate_limited' });
  });

  it('caches responses and removes secrets from the cache key', async () => {
    const cache = new MemoryResponseCache();
    const f = fakeFetch([[/x\.test/, json({ v: 1 })]]);
    const http = new HttpClient({ ...base, fetchImpl: f, cache });
    await http.getJson('https://x.test/a?q=1&api_key=SECRET', { source: 's' });
    await http.getJson('https://x.test/a?q=1&api_key=SECRET', { source: 's' });
    expect(f.calls).toHaveLength(1);
    expect(stripSecrets('https://x.test/a?q=1&api_key=SECRET&mailto=a@b.c')).toBe('https://x.test/a?q=1');
  });

  it('returns null for an allowed 404', async () => {
    const http = new HttpClient({ ...base, fetchImpl: fakeFetch([]) });
    await expect(http.getJson('https://x.test/missing', { source: 's', allowStatus: [404] })).resolves.toBeNull();
  });

  it('parses Retry-After', () => {
    expect(parseRetryAfter('3')).toBe(3000);
    expect(parseRetryAfter(null)).toBeUndefined();
  });
});
