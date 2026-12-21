import { afterEach, describe, expect, it } from 'vitest';
import type { App } from '../src/app.js';
import { fakeFetch, fixture, json, standardRoutes, testApp, text, tmpDir } from './helpers.js';

let app: App | undefined;
afterEach(() => app?.close());

describe('PaperService', () => {
  it('searches all sources and merges on DOI', async () => {
    app = testApp(tmpDir(), fakeFetch(standardRoutes()));
    const res = await app.papers.search('temporal anti-aliasing', { limit: 10, useDomainFilters: true });
    const top = res.results[0]!;
    expect(top.doi).toBe('10.1234/synth.taa.2021');
    expect(top.foundIn.sort()).toEqual(['arxiv', 'crossref', 'openalex', 'semanticscholar']);
    expect(top.citations).toEqual({ openalex: 40, semanticscholar: 44, crossref: 38 });
    expect(res.sources.find((s) => s.source === 'unpaywall')?.status).toBe('skipped');
    expect(res.sources.filter((s) => s.status === 'ok')).toHaveLength(4);
  });

  it('ranks partial arXiv hits (OR search) after precise hits', async () => {
    const routes = standardRoutes();
    // The AND search gives nothing, the OR search gives two hits.
    routes.unshift([/export\.arxiv\.org\/api\/query\?search_query=all%3Avirtual\+AND/, text('<feed xmlns="http://www.w3.org/2005/Atom"></feed>')]);
    routes.unshift([
      /api\.crossref\.org\/works\?/,
      json({
        message: {
          items: [
            { DOI: '10.1234/first', title: ['Shadow Maps for Virtual Worlds'], type: 'journal-article' },
            { DOI: '10.1234/exact', title: ['Virtual Shadow Maps in Practice'], type: 'journal-article' },
          ],
        },
      }),
    ]);
    routes.unshift([/api\.semanticscholar\.org|api\.openalex\.org/, () => new Response('x', { status: 503 })]);
    app = testApp(tmpDir(), fakeFetch(routes));
    const res = await app.papers.search('virtual shadow maps', { limit: 5, useDomainFilters: true });
    const ids = res.results.map((r) => r.doi ?? r.id);
    // Crossref's hit no. 2 (full match) must come before arXiv's hit no. 1 (partial match).
    expect(ids.indexOf('10.1234/synth.taa.2021')).toBeGreaterThan(-1);
    expect(ids.indexOf('10.1234/exact')).toBeLessThan(ids.indexOf('10.1234/synth.taa.2021'));
    expect(res.results.length).toBe(4);
  });

  it('continues when one source is down', async () => {
    const routes = standardRoutes();
    routes.unshift([/api\.semanticscholar\.org/, () => new Response('oops', { status: 500 })]);
    app = testApp(tmpDir(), fakeFetch(routes));
    const res = await app.papers.search('temporal anti-aliasing', { limit: 5, useDomainFilters: true });
    expect(res.results.length).toBeGreaterThan(0);
    const s2 = res.sources.find((s) => s.source === 'semanticscholar')!;
    expect(s2.status).toBe('error');
    expect(s2.message).toMatch(/HTTP 500/);
  });

  it('uses the domain profile (arXiv categories, S2 fields of study) and year/venue filters', async () => {
    const f = fakeFetch(standardRoutes());
    app = testApp(tmpDir(), f);
    const res = await app.papers.search('shadow maps', { limit: 10, useDomainFilters: true, yearFrom: 2018, venue: 'HPG' });
    expect(res.results.map((r) => r.doi)).toEqual(['10.1234/synth.shadow.2019']);
    const arxivCall = decodeURIComponent(f.calls.find((c) => c.includes('export.arxiv.org'))!).replace(/\+/g, ' ');
    expect(arxivCall).toContain('cat:cs.GR OR cat:cs.CV');
    const s2Call = decodeURIComponent(f.calls.find((c) => c.includes('paper/search'))!).replace(/\+/g, ' ');
    expect(s2Call).toContain('fieldsOfStudy=Computer Science');
    expect(s2Call).toContain('year=2018-');
  });

  it('get_paper: looks up in two rounds (arXiv → DOI) and gives signals', async () => {
    const f = fakeFetch(standardRoutes());
    app = testApp(tmpDir(), f);
    const res = await app.papers.getPaper('arXiv:2101.00001', {
      includeAbstract: true,
      includeRecommendations: false,
      recommendationLimit: 5,
    });
    expect(res.paper.doi).toBe('10.1234/synth.taa.2021');
    expect(res.paper.foundIn.sort()).toEqual(['arxiv', 'crossref', 'openalex', 'semanticscholar', 'unpaywall']);
    expect(f.calls.some((c) => c.includes('api.crossref.org/works/10.1234'))).toBe(true);
    expect(res.signals.influentialCitations.value).toBe(6);
    expect(res.signals.retraction.status).toBe('no_notice_found');
  });

  it('get_paper: finds the publisher DOI via an unambiguous title search in Crossref when S2/OpenAlex are down', async () => {
    const routes = standardRoutes();
    routes.unshift([/api\.semanticscholar\.org|api\.openalex\.org/, () => new Response('limit', { status: 429 })]);
    routes.unshift([/export\.arxiv\.org\/api\/query\?id_list=2303\.00003/, new Response(fixture('arxiv-search.xml'), { status: 200 })]);
    routes.unshift([
      /api\.crossref\.org\/works\?.*Synthetic\+Virtual\+Shadow\+Maps/,
      json({
        message: {
          items: [
            { DOI: '10.1234/synth.vsm.2023', title: ['Synthetic Virtual Shadow Maps'], issued: { 'date-parts': [[2023]] }, type: 'journal-article' },
            { DOI: '10.1234/other', title: ['Virtual Shadow Maps: A Survey'], issued: { 'date-parts': [[2023]] }, type: 'journal-article' },
          ],
        },
      }),
    ]);
    routes.unshift([
      /api\.crossref\.org\/works\/10\.1234%2Fsynth\.vsm\.2023/,
      json({ message: { DOI: '10.1234/synth.vsm.2023', title: ['Synthetic Virtual Shadow Maps'], 'is-referenced-by-count': 9, 'container-title': ['Synthetic Journal'] } }),
    ]);
    app = testApp(tmpDir(), fakeFetch(routes));
    const res = await app.papers.getPaper('arXiv:2303.00003', { includeAbstract: false, includeRecommendations: false, recommendationLimit: 1 });
    expect(res.paper.doi).toBe('10.1234/synth.vsm.2023');
    expect(res.notes[0]).toMatch(/unambiguous title search in Crossref/);
    expect(res.signals.citations.bySource).toEqual({ crossref: 9 });
    expect(res.signals.retraction.status).toBe('no_notice_found');
  });

  it('get_paper: clear error for an unknown identifier', async () => {
    app = testApp(tmpDir(), fakeFetch(standardRoutes()));
    await expect(
      app.papers.getPaper('ikke-en-id', { includeAbstract: false, includeRecommendations: false, recommendationLimit: 1 }),
    ).rejects.toThrow(/Does not recognize/);
  });

  it('find_open_access: collects locations and licenses and picks the best', async () => {
    app = testApp(tmpDir(), fakeFetch(standardRoutes()));
    const oa = await app.papers.findOpenAccess('10.1234/synth.taa.2021');
    expect(oa.isOa).toBe(true);
    expect(oa.oaStatus).toBe('hybrid');
    expect(oa.best).toMatchObject({ licenseStatus: 'open', version: 'publishedVersion', hostType: 'publisher' });
    const arxiv = oa.locations.find((l) => l.hostName === 'arXiv')!;
    expect(arxiv.license).toBe('cc-by');
    expect(arxiv.reportedBy).toEqual(expect.arrayContaining(['arxiv']));
    expect(oa.publisherLicense?.status).toBe('open');
  });

  it('get_citations: uses OpenAlex when Semantic Scholar fails', async () => {
    const routes = standardRoutes();
    routes.unshift([/api\.semanticscholar\.org/, () => new Response('nope', { status: 503 })]);
    routes.unshift([
      /api\.openalex\.org\/works\?filter=cites%3AW100/,
      json({ meta: { count: 1 }, results: [{ id: 'https://openalex.org/W999', display_name: 'Citing via OpenAlex', publication_year: 2024 }] }),
    ]);
    app = testApp(tmpDir(), fakeFetch(routes));
    const res = await app.papers.getCitations('10.1234/synth.taa.2021', 'citations', 0, 10);
    expect(res.source).toBe('openalex');
    expect(res.items[0]?.title).toBe('Citing via OpenAlex');
    expect(res.sources[0]).toMatchObject({ source: 'semanticscholar', status: 'error' });
  });

  it("get_citations: uses Crossref's reference list when S2 and OpenAlex are down", async () => {
    const routes = standardRoutes();
    routes.unshift([/api\.semanticscholar\.org|api\.openalex\.org/, () => new Response('limit', { status: 429 })]);
    app = testApp(tmpDir(), fakeFetch(routes));
    const refs = await app.papers.getCitations('10.1234/synth.taa.2021', 'references', 1, 2);
    expect(refs.source).toBe('crossref');
    expect(refs.items.map((i) => i.title)).toEqual([
      'A. Someone. 2010. An Older Synthetic Paper on Reprojection. Synthetic Journal 1, 1-10.',
      'Synthetic Motion Vectors',
    ]);
    expect(refs.pagination).toMatchObject({ offset: 1, total: 3 });
    expect(refs.note).toMatch(/Crossref/);
    // "Cited by" does not exist in Crossref: the response must then say clearly that no source was available.
    const cites = await app.papers.getCitations('10.1234/synth.taa.2021', 'citations', 0, 5);
    expect(cites.items).toEqual([]);
    expect(cites.sources.map((s) => s.status)).toEqual(['error', 'error']);
  });

  it('get_citations: paginates and shows isInfluential from Semantic Scholar', async () => {
    app = testApp(tmpDir(), fakeFetch(standardRoutes()));
    const res = await app.papers.getCitations('10.1234/synth.taa.2021', 'citations', 0, 2);
    expect(res.source).toBe('semanticscholar');
    expect(res.items.map((i) => i.isInfluential)).toEqual([true, false]);
    expect(res.pagination.nextOffset).toBe(2);
  });
});
