import fs from 'node:fs';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, describe, expect, it } from 'vitest';
import type { App } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import {
  createReranker,
  LOAD_RETRY_MS,
  MAX_QUERY_CHARS,
  TransformersReranker,
  type Classifier,
  type Reranker,
  type Tokenizer,
} from '../src/kb/rerank.js';
import { createServer } from '../src/server.js';
import { rerankText, searchKnowledge } from '../src/kb/search.js';
import { fakeFetch, standardRoutes, testApp, tmpDir } from './helpers.js';

let app: App | undefined;
let client: Client | undefined;
afterEach(async () => {
  await client?.close();
  client = undefined;
  app?.close();
});

const filler = (topic: string) =>
  `${topic} shadow map filtering compares shadow map depth and filters the shadow map samples. `.repeat(3);

// Six sections in one document. "Penumbra estimation" barely matches the query, so hybrid search ranks it low.
const DOC = `# Shadow notes

## Cascades

${filler('Cascades')}

## Filtering

${filler('Filtering')}

## Biasing

${filler('Biasing')}

## Sampling

${filler('Sampling')}

## Atlases

${filler('Atlases')}

## Penumbra estimation

The blocker search averages occluder depths to estimate the penumbra width before the shadow lookup.
`;

/** Scores passages that mention the needle high and everything else low, and records what it was asked. */
class FakeReranker implements Reranker {
  readonly id = 'fake';
  calls: { query: string; passages: string[] }[] = [];
  constructor(private readonly needle: string) {}
  async score(query: string, passages: string[]): Promise<number[]> {
    this.calls.push({ query, passages });
    return passages.map((p, i) => (p.includes(this.needle) ? 0.99 : 0.5 - i * 0.01));
  }
}

async function setup(reranker?: Reranker) {
  const dir = tmpDir();
  app = testApp(dir, fakeFetch(standardRoutes()), { CHUNK_TARGET_CHARS: '300', CHUNK_OVERLAP_CHARS: '0' }, reranker ? { reranker } : {});
  const importDir = app.config.importAllowedDirs[0]!;
  fs.mkdirSync(importDir, { recursive: true });
  fs.writeFileSync(path.join(importDir, 'shadows.md'), DOC);
  const res = await app.ingestor.ingest({ path: 'shadows.md' });
  expect(res.document.chunks).toBeGreaterThanOrEqual(6);
  return app;
}

const QUERY = 'shadow map filtering';
const isNeedle = (section?: string) => /Penumbra estimation/.test(section ?? '');

describe('re-ranking in search_knowledge', () => {
  it('re-orders candidates before the per-document cap', async () => {
    const app = await setup();
    const opts = { limit: 3, maxExcerptChars: 200 };
    const plain = await searchKnowledge(app.store, app.embedder, QUERY, opts);
    expect(plain.reranked).toBe(false);
    expect(plain.results).toHaveLength(3);
    // Precondition: without re-ranking the cap of three per document hides the section.
    expect(plain.results.some((r) => isNeedle(r.location.section))).toBe(false);

    const reranker = new FakeReranker('blocker search');
    const res = await searchKnowledge(app.store, app.embedder, QUERY, { ...opts, reranker, rerankCandidates: 30 });
    expect(res.reranked).toBe(true);
    expect(res.results).toHaveLength(3);
    expect(isNeedle(res.results[0]!.location.section)).toBe(true);
    expect(res.results[0]!.score.rerank).toBe(0.99);
    const scores = res.results.map((r) => r.score.rerank!);
    expect([...scores].sort((a, b) => b - a)).toEqual(scores);
    // The cross-encoder sees the title and section path with the chunk text.
    expect(reranker.calls[0]!.passages.some((p) => p.startsWith('Shadow notes\nShadow notes › Penumbra estimation\n'))).toBe(true);
  });

  it('scores the configured number of candidates, and never fewer than the limit', async () => {
    const app = await setup();
    const more = new FakeReranker('no passage contains this');
    const res = await searchKnowledge(app.store, app.embedder, QUERY, { limit: 1, maxExcerptChars: 200, reranker: more, rerankCandidates: 4 });
    expect(more.calls).toHaveLength(1);
    expect(more.calls[0]!.passages).toHaveLength(4);
    expect(res.results).toHaveLength(1);

    const opts = { limit: 3, maxExcerptChars: 200 };
    const plain = await searchKnowledge(app.store, app.embedder, QUERY, opts);
    const fewer = new FakeReranker('no passage contains this');
    const res2 = await searchKnowledge(app.store, app.embedder, QUERY, { ...opts, reranker: fewer, rerankCandidates: 1 });
    expect(fewer.calls[0]!.passages).toHaveLength(3);
    expect(res2.results.every((r) => r.score.rerank !== undefined)).toBe(true);
    // Fake scores fall with position, so the order is unchanged.
    expect(res2.results.map((r) => r.location.section)).toEqual(plain.results.map((r) => r.location.section));
  });

  it('falls back to the hybrid order with a note when the model fails', async () => {
    const app = await setup();
    const opts = { limit: 3, maxExcerptChars: 200 };
    const plain = await searchKnowledge(app.store, app.embedder, QUERY, opts);
    const broken: Reranker = { id: 'broken', score: async () => Promise.reject(new Error('model missing')) };
    const res = await searchKnowledge(app.store, app.embedder, QUERY, { ...opts, reranker: broken });
    expect(res.reranked).toBe(false);
    expect(res.notes.join(' ')).toMatch(/Re-ranking failed/);
    // Details such as paths and URLs stay in the server log.
    expect(res.notes.join(' ')).not.toMatch(/model missing/);
    expect(res.results.map((r) => r.location.section)).toEqual(plain.results.map((r) => r.location.section));
  });

  it('applies filters before re-ranking', async () => {
    const app = await setup();
    const reranker = new FakeReranker('blocker search');
    const res = await searchKnowledge(app.store, app.embedder, QUERY, {
      limit: 3,
      maxExcerptChars: 200,
      documentIds: [999],
      reranker,
    });
    expect(res.results).toHaveLength(0);
    expect(reranker.calls).toHaveLength(0);
  });

  it('applies license filters before re-ranking when hits remain', async () => {
    const app = await setup();
    const importDir = app.config.importAllowedDirs[0]!;
    fs.writeFileSync(path.join(importDir, 'open.md'), `# Open shadow paper\n\n${filler('Open')}\n`);
    await app.ingestor.ingest({ path: 'open.md', license: 'cc-by-4.0' });
    const reranker = new FakeReranker('nothing');
    const res = await searchKnowledge(app.store, app.embedder, QUERY, { limit: 3, maxExcerptChars: 200, licenseStatus: 'open', reranker });
    expect(res.reranked).toBe(true);
    expect(reranker.calls[0]!.passages.length).toBeGreaterThan(0);
    expect(reranker.calls[0]!.passages.every((p) => p.startsWith('Open shadow paper\n'))).toBe(true);
    expect(res.results.every((r) => r.source.title === 'Open shadow paper')).toBe(true);
  });

  it('scores a single candidate too, so its score is always there', async () => {
    const app = await setup();
    const importDir = app.config.importAllowedDirs[0]!;
    fs.writeFileSync(path.join(importDir, 'tiny.md'), '# Tiny\n\nShadow map filtering in one short chunk.\n');
    const tiny = await app.ingestor.ingest({ path: 'tiny.md' });
    expect(tiny.document.chunks).toBe(1);
    const reranker = new FakeReranker('nothing');
    const res = await searchKnowledge(app.store, app.embedder, QUERY, { limit: 3, maxExcerptChars: 200, documentIds: [tiny.document.id], reranker });
    expect(res.reranked).toBe(true);
    expect(res.results).toHaveLength(1);
    expect(res.results[0]!.score.rerank).toBeTypeOf('number');
  });

  it('is wired into the search_knowledge and list_documents tools', async () => {
    const reranker = new FakeReranker('blocker search');
    const app = await setup(reranker);
    const server = createServer(app);
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    client = new Client({ name: 'test', version: '1.0.0' });
    await client.connect(b);
    const text = (r: unknown) => JSON.parse((r as { content: { text: string }[] }).content[0]!.text);
    const res = text(await client.callTool({ name: 'search_knowledge', arguments: { query: QUERY, limit: 3 } }));
    expect(res.reranked).toBe(true);
    expect(res.results[0].score.rerank).toBe(0.99);
    expect(reranker.calls[0]!.passages.length).toBeGreaterThanOrEqual(6);
    const list = text(await client.callTool({ name: 'list_documents', arguments: {} }));
    expect(list.reranker).toBe('fake');
  });

  it('builds the text the cross-encoder reads', () => {
    expect(rerankText({ title: 'T' }, { section: 'A › B', text: 'one\n\n two' })).toBe('T\nA › B\none two');
    expect(rerankText({ title: null }, { section: null, text: 'x' })).toBe('x');
  });
});

describe('re-ranking configuration', () => {
  const base = { KB_DATA_DIR: tmpDir() };

  it('is on by default with a local multilingual cross-encoder', () => {
    const c = loadConfig(base);
    expect(c.rerank).toEqual({ enabled: true, model: 'cross-encoder/mmarco-mMiniLMv2-L12-H384-v1', dtype: 'fp32', candidates: 20, maxLength: 512 });
    expect(createReranker(c)?.id).toBe('transformers:cross-encoder/mmarco-mMiniLMv2-L12-H384-v1 (fp32)');
  });

  it('can be turned off and tuned with environment variables', () => {
    const off = loadConfig({ ...base, RERANK_ENABLED: 'false' });
    expect(off.rerank.enabled).toBe(false);
    expect(createReranker(off)).toBeUndefined();
    const tuned = loadConfig({ ...base, RERANK_CANDIDATES: '50', RERANK_MODEL: 'x/y', RERANK_DTYPE: 'fp32', RERANK_MAX_LENGTH: '256' });
    expect(tuned.rerank).toMatchObject({ candidates: 50, model: 'x/y', dtype: 'fp32', maxLength: 256 });
    expect(() => loadConfig({ ...base, RERANK_CANDIDATES: '0' })).toThrow(/RERANK_CANDIDATES/);
    expect(() => loadConfig({ ...base, RERANK_CANDIDATES: '201' })).toThrow(/RERANK_CANDIDATES/);
    expect(() => loadConfig({ ...base, RERANK_DTYPE: 'int4' })).toThrow(/RERANK_DTYPE/);
  });
});

describe('TransformersReranker', () => {
  /** A fake tokenizer and model: the "logit" of a pair is the passage length, so scores are predictable. */
  function fakeModel(width: 1 | 2) {
    const batches: { queries: string[]; passages: string[]; maxLength: number }[] = [];
    const tokenizer: Tokenizer = (text, opts) => {
      batches.push({ queries: text, passages: opts.text_pair, maxLength: opts.max_length });
      return { lengths: opts.text_pair.map((p) => p.length) };
    };
    const model: Classifier = async (inputs) => {
      const lengths = inputs['lengths'] as number[];
      const data = lengths.flatMap((l) => (width === 1 ? [l] : [0, l]));
      return { logits: { data, dims: [lengths.length, width] } };
    };
    return { batches, load: async () => ({ tokenizer, model }) };
  }

  it('scores in batches with the sigmoid of a single logit', async () => {
    const m = fakeModel(1);
    const r = new TransformersReranker('m', '/tmp', { dtype: 'q8', maxLength: 128 }, { loader: m.load });
    const passages = Array.from({ length: 10 }, (_, i) => 'x'.repeat(i));
    const scores = await r.score('q', passages);
    expect(m.batches.map((b) => b.passages.length)).toEqual([8, 2]);
    expect(m.batches[0]!.maxLength).toBe(128);
    expect(scores).toHaveLength(10);
    scores.forEach((s, i) => expect(s).toBeCloseTo(1 / (1 + Math.exp(-i)), 6));
  });

  it('uses the softmax probability of the last class for two-label models', async () => {
    const m = fakeModel(2);
    const r = new TransformersReranker('m', '/tmp', { dtype: 'q8', maxLength: 128 }, { loader: m.load });
    const scores = await r.score('q', ['', 'xx']);
    expect(scores[0]).toBeCloseTo(0.5, 6);
    expect(scores[1]).toBeCloseTo(Math.exp(2) / (1 + Math.exp(2)), 6);
  });

  it('cuts long questions', async () => {
    const m = fakeModel(1);
    const r = new TransformersReranker('m', '/tmp', { dtype: 'q8', maxLength: 128 }, { loader: m.load });
    await r.score('q'.repeat(5000), ['a']);
    expect(m.batches[0]!.queries[0]!.length).toBe(MAX_QUERY_CHARS);
  });

  it('waits before trying a failed load again', async () => {
    let now = 0;
    let attempts = 0;
    const m = fakeModel(1);
    const loader = async () => {
      attempts++;
      if (attempts === 1) throw new Error('offline');
      return m.load();
    };
    const r = new TransformersReranker('m', '/tmp', { dtype: 'q8', maxLength: 128 }, { loader, now: () => now });
    await expect(r.score('q', ['a'])).rejects.toThrow('offline');
    now = LOAD_RETRY_MS - 1;
    await expect(r.score('q', ['a'])).rejects.toThrow(/failed to load less than/);
    expect(attempts).toBe(1);
    now = LOAD_RETRY_MS;
    await expect(r.score('q', ['a'])).resolves.toHaveLength(1);
    expect(attempts).toBe(2);
  });
});
