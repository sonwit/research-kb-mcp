import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { App } from '../src/app.js';
import { assertAllowedUrl, isAllowedByRobots } from '../src/kb/fetchDocument.js';
import { buildFtsQuery, makeExcerpt, searchKnowledge } from '../src/kb/search.js';
import { fakeFetch, standardRoutes, testApp, tmpDir } from './helpers.js';

let app: App | undefined;
afterEach(() => app?.close());

const NOTE = `# Notater om skygger

## Shadow mapping

Shadow mapping renders depth from the light and compares it in a second pass. Percentage-closer filtering softens the edges by averaging several depth comparisons. Cascaded shadow maps split the view frustum into several slices so that nearby geometry receives more shadow map resolution.

## Ambient occlusion

Screen-space ambient occlusion estimates occlusion from the depth buffer. Horizon-based methods integrate over the visible horizon angle in each direction.
`;

function setup(env: Record<string, string> = {}) {
  const dir = tmpDir();
  app = testApp(dir, fakeFetch(standardRoutes()), env);
  const importDir = app.config.importAllowedDirs[0]!;
  fs.mkdirSync(importDir, { recursive: true });
  fs.writeFileSync(path.join(importDir, 'skygger.md'), NOTE);
  return { dir, importDir, app };
}

describe('indexing', () => {
  it('imports a local file, marks an unknown license and indexes chunks', async () => {
    const { app } = setup();
    const res = await app.ingestor.ingest({ path: 'skygger.md' });
    expect(res.status).toBe('indexed');
    expect(res.document).toMatchObject({ title: 'Notater om skygger', licenseStatus: 'unknown', shareable: false, licenseSource: 'unknown' });
    expect(res.document.chunks).toBeGreaterThanOrEqual(2);
    expect(res.notes.join(' ')).toMatch(/License unknown/);
    expect(app.store.hasVectors()).toBe(true);
    const stored = path.join(app.config.dataDir, app.store.getDocument(res.document.id)!.stored_file!);
    expect(fs.existsSync(stored)).toBe(true);
  });

  it('does not index the same file twice', async () => {
    const { app } = setup();
    const first = await app.ingestor.ingest({ path: 'skygger.md' });
    const second = await app.ingestor.ingest({ path: 'skygger.md' });
    expect(second.status).toBe('already_indexed');
    expect(second.document.id).toBe(first.document.id);
    expect(app.store.listDocuments({ limit: 10, offset: 0 }).total).toBe(1);
  });

  it('does not index the same DOI twice, but can replace it', async () => {
    const { app, importDir } = setup();
    fs.writeFileSync(path.join(importDir, 'v2.md'), NOTE + '\nEn ny versjon.\n');
    const a = await app.ingestor.ingest({ path: 'skygger.md', paperId: '10.1234/synth.taa.2021', license: 'cc-by-4.0' });
    expect(a.document).toMatchObject({ doi: '10.1234/synth.taa.2021', arxivId: '2101.00001', licenseStatus: 'open', licenseSource: 'user' });
    expect(a.document.title).toBe('A Synthetic Study of Temporal Anti-Aliasing');
    const b = await app.ingestor.ingest({ path: 'v2.md', paperId: '10.1234/synth.taa.2021' });
    expect(b.status).toBe('already_indexed');
    expect(b.notes[0]).toMatch(/replace: true/);
    const c = await app.ingestor.ingest({ path: 'v2.md', paperId: '10.1234/synth.taa.2021', replace: true });
    expect(c.status).toBe('replaced');
    expect(app.store.listDocuments({ limit: 10, offset: 0 }).total).toBe(1);
    // Old chunks must be gone from both FTS and the vector index.
    const n = app.store.db.prepare('SELECT COUNT(*) AS n FROM chunks_fts').get() as { n: number };
    expect(n.n).toBe(c.document.chunks);
  });

  it('refuses files outside the import folders', async () => {
    const { app, dir } = setup();
    const outside = path.join(dir, 'hemmelig.txt');
    fs.writeFileSync(outside, 'secret');
    await expect(app.ingestor.ingest({ path: outside })).rejects.toThrow(/outside the allowed import folders/);
    await expect(app.ingestor.ingest({ path: '../hemmelig.txt' })).rejects.toThrow(/outside the allowed import folders/);
  });

  it('refuses shadow libraries and respects robots.txt', async () => {
    expect(() => assertAllowedUrl('https://sci-hub.se/10.1234/x')).toThrow(/shadow library/);
    expect(() => assertAllowedUrl('https://libgen.is/book')).toThrow(/shadow library/);
    expect(() => assertAllowedUrl('https://annas-archive.org/md5/x')).toThrow(/shadow library/);
    expect(() => assertAllowedUrl('https://user:pw@example.org/a.pdf')).toThrow(/login credentials/);
    expect(() => assertAllowedUrl('ftp://example.org/a.pdf')).toThrow(/http/);
    expect(assertAllowedUrl('https://arxiv.org/pdf/2308.04079').hostname).toBe('arxiv.org');

    const robots = 'User-agent: *\nAllow: /pdf\nDisallow: /e-print\nDisallow: /private*.pdf$\n\nUser-agent: BadBot\nDisallow: /';
    expect(isAllowedByRobots(robots, '/pdf/2308.04079')).toBe(true);
    expect(isAllowedByRobots(robots, '/e-print/2308.04079')).toBe(false);
    expect(isAllowedByRobots(robots, '/private-notes.pdf')).toBe(false);
    expect(isAllowedByRobots(robots, '/anything')).toBe(true);
    expect(isAllowedByRobots('User-agent: *\nDisallow:', '/x')).toBe(true);
  });

  it('gives up at a login page instead of getting around it', async () => {
    const routes = standardRoutes();
    routes.unshift([/paywalled\.example\.org\/robots\.txt/, new Response('', { status: 404 })]);
    routes.unshift([/paywalled\.example\.org\/article\.pdf/, new Response('login required', { status: 403 })]);
    app = testApp(tmpDir(), fakeFetch(routes));
    await expect(app.ingestor.ingest({ url: 'https://paywalled.example.org/article.pdf' })).rejects.toThrow(/does not bypass/);
  });

  it('fetches a legal PDF itself when only paperId is given, with the license from the OA lookup', async () => {
    const routes = standardRoutes();
    routes.unshift([/publisher\.example\.org\/robots\.txt/, new Response('User-agent: *\nAllow: /', { status: 200 })]);
    routes.unshift([
      /publisher\.example\.org\/article\/taa\.pdf/,
      new Response('%PDF-1.5 syntetisk', { status: 200, headers: { 'content-type': 'application/pdf' } }),
    ]);
    const dir = tmpDir();
    const fakePdfParser = {
      name: 'fake-pdf',
      canParse: (t: string) => t === 'application/pdf',
      parse: async () => ({
        title: 'Parsed title',
        blocks: [
          { kind: 'heading' as const, level: 1, text: '1 Introduction', page: 1 },
          { kind: 'text' as const, text: 'Temporal reprojection with neighbourhood clamping.', page: 1 },
        ],
        parser: 'fake-pdf',
        stats: { formulas: 0, formulasWithLatex: 0, tables: 0, pictures: 0, skippedBlocks: 0, pages: 1 },
        warnings: [],
      }),
    };
    app = testApp(dir, fakeFetch(routes), {}, { parsers: [fakePdfParser] });
    const res = await app.ingestor.ingest({ paperId: '10.1234/synth.taa.2021' });
    expect(res.status).toBe('indexed');
    expect(res.document).toMatchObject({
      sourceUrl: 'https://publisher.example.org/article/taa.pdf',
      license: 'cc-by',
      licenseStatus: 'open',
      licenseSource: 'open-access-lookup',
      oaStatus: 'hybrid',
      shareable: true,
    });
  });
});

describe('searching the knowledge base', () => {
  it('returns short excerpts with citation, page and section', async () => {
    const { app } = setup({ KB_MAX_EXCERPT_CHARS: '120' });
    await app.ingestor.ingest({ path: 'skygger.md' });
    const res = await searchKnowledge(app.store, app.embedder, 'percentage-closer filtering soft shadow edges', {
      limit: 5,
      maxExcerptChars: app.config.maxExcerptChars,
    });
    expect(res.mode).toBe('hybrid');
    const top = res.results[0]!;
    expect(top.location.section).toBe('Notater om skygger › Shadow mapping');
    expect(top.excerpt.length).toBeLessThanOrEqual(122);
    expect(top.excerpt.toLowerCase()).toContain('percentage-closer');
    expect(top.citation).toMatch(/“Notater om skygger”/);
    expect(top.license).toMatchObject({ status: 'unknown', shareable: false });
  });

  it('warns when the hits only come from vector search', async () => {
    const { app } = setup();
    await app.ingestor.ingest({ path: 'skygger.md' });
    const res = await searchKnowledge(app.store, app.embedder, 'zzzz qqqq', { limit: 3, maxExcerptChars: 200 });
    expect(res.mode).toBe('vector');
    expect(res.results.length).toBeGreaterThan(0);
    expect(res.results[0]!.score.vectorSimilarity).toBeTypeOf('number');
    expect(res.notes.join(' ')).toMatch(/weakly relevant/);
  });

  it('works without vectors (keywords only)', async () => {
    const { app } = setup();
    await app.ingestor.ingest({ path: 'skygger.md' });
    const res = await searchKnowledge(app.store, undefined, 'horizon occlusion', { limit: 3, maxExcerptChars: 200 });
    expect(res.mode).toBe('keyword');
    expect(res.results[0]?.location.section).toMatch(/Ambient occlusion/);
  });

  it('builds safe FTS queries and short excerpts', () => {
    expect(buildFtsQuery('Hvordan virker "SSAO" (screen-space)?')).toBe('"virker" OR "ssao" OR "screen" OR "space"');
    const long = 'word '.repeat(200) + 'target phrase here ' + 'word '.repeat(200);
    const ex = makeExcerpt(long, 'target phrase', 100);
    expect(ex.length).toBeLessThanOrEqual(102);
    expect(ex).toContain('target phrase');
  });
});
