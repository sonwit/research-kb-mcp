import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { App } from '../src/app.js';
import { CHUNK_CONTEXT, contextPath, embeddingTexts, keywordText, NEIGHBOUR_CHARS } from '../src/kb/chunkContext.js';
import { HashEmbedder } from '../src/kb/embeddings.js';
import { reindexKnowledgeBase } from '../src/kb/reindex.js';
import { searchKnowledge } from '../src/kb/search.js';
import { KnowledgeStore } from '../src/kb/store.js';
import { fakeFetch, standardRoutes, testApp, tmpDir } from './helpers.js';

let app: App | undefined;
afterEach(() => app?.close());

const NOTE = `# Rendering notes

## 5 Optimization

### 5.2 Adaptive Control

Densification clones small primitives in under-reconstructed regions and splits large ones in over-reconstructed regions.

## 6 Rasterizer

The rasterizer sorts splats per tile with a radix sort before alpha blending them front to back.
`;

async function ingestNote() {
  app = testApp(tmpDir(), fakeFetch(standardRoutes()));
  const importDir = app.config.importAllowedDirs[0]!;
  fs.mkdirSync(importDir, { recursive: true });
  fs.writeFileSync(path.join(importDir, 'notes.md'), NOTE);
  const res = await app.ingestor.ingest({ path: 'notes.md' });
  expect(res.status).toBe('indexed');
  return app;
}

const words = (n: number, w: string) => Array.from({ length: n }, (_, i) => `${w}${i}`).join(' ');

describe('chunk context', () => {
  it('formats the title and section path', () => {
    expect(contextPath('Paper', '5 Optimization › 5.2 Adaptive Control')).toBe('Paper > 5 Optimization > 5.2 Adaptive Control');
    expect(contextPath(undefined, 'Intro')).toBe('Intro');
    expect(contextPath(' Paper ', null)).toBe('Paper');
    expect(contextPath(null, undefined)).toBe('');
    expect(contextPath('My  Paper', 'my paper › 1 Intro')).toBe('My  Paper > 1 Intro');
    expect(keywordText('Paper', { section: 'Intro', text: 'Body.' })).toBe('Paper > Intro\n\nBody.');
    expect(keywordText(null, { section: null, text: 'Body.' })).toBe('Body.');
  });

  it('adds the neighbours in the same section to the embedding text, cut at word boundaries', () => {
    const a = { section: 'S › 1', text: words(100, 'a') };
    const b = { section: 'S › 1', text: 'middle chunk' };
    const c = { section: 'S › 1', text: words(100, 'c') };
    const d = { section: 'S › 2', text: 'other section' };
    const [ta, tb, tc, td] = embeddingTexts('T', [a, b, c, d]);
    expect(ta).toBe(`T > S > 1\n\n${a.text}\nmiddle chunk`);
    const [prev, mid, next] = tb!.split('\n\n')[1]!.split('\n');
    expect(mid).toBe('middle chunk');
    expect(prev!.length).toBeLessThanOrEqual(NEIGHBOUR_CHARS);
    expect(a.text.endsWith(prev!)).toBe(true);
    expect(prev!.startsWith('a')).toBe(true);
    expect(next!.length).toBeLessThanOrEqual(NEIGHBOUR_CHARS);
    expect(c.text.startsWith(next!)).toBe(true);
    expect(c.text.charAt(next!.length)).toBe(' ');
    // c's next neighbour is in another section, and d has no neighbour in its own section.
    expect(tc).toBe(`T > S > 1\n\nmiddle chunk\n${c.text}`);
    expect(td).toBe('T > S > 2\n\nother section');
  });

  it('cuts neighbours without spaces hard at the limit, otherwise at a space', () => {
    const long = 'x'.repeat(500);
    const [, mid] = embeddingTexts(null, [{ text: long }, { text: 'mid' }, { text: long }]);
    expect(mid).toBe(`${'x'.repeat(NEIGHBOUR_CHARS)}\nmid\n${'x'.repeat(NEIGHBOUR_CHARS)}`);
    // The only space near the end is the last character: no word boundary to cut at, so the last 200 characters are used.
    const [, mid2] = embeddingTexts(null, [{ text: `${'y'.repeat(300)} ` }, { text: 'mid' }]);
    expect(mid2).toBe(`${'y'.repeat(NEIGHBOUR_CHARS - 1)} \nmid`);
    const [, mid3] = embeddingTexts(null, [{ text: `${'y'.repeat(300)} the end` }, { text: 'mid' }]);
    expect(mid3).toBe('the end\nmid');
  });

  it('puts the context in the keyword index but not in the excerpts', async () => {
    const app = await ingestNote();
    const fts = app.store.db.prepare('SELECT text FROM chunks_fts').all() as { text: string }[];
    expect(fts.some((r) => r.text.startsWith('Rendering notes > 5 Optimization > 5.2 Adaptive Control\n\nDensification'))).toBe(true);
    const chunks = app.store.allChunks();
    expect(chunks.every((c) => !c.text.includes(' > '))).toBe(true);

    const res = await searchKnowledge(app.store, app.embedder, 'adaptive control densification', { limit: 5, maxExcerptChars: 400 });
    expect(res.results[0]!.location.section).toMatch(/Adaptive Control/);
    expect(res.results[0]!.excerpt.startsWith('Densification')).toBe(true);
    for (const r of res.results) expect(r.excerpt).not.toContain('Rendering notes >');
    expect(app.store.chunkContextStale()).toBe(false);
  });

  it('rebuilds an index made with an older chunk context, with the same vectors as a fresh ingest', async () => {
    const app = await ingestNote();
    const vec = () =>
      app.store.db.prepare('SELECT rowid AS id, embedding FROM chunks_vec ORDER BY rowid').all() as { id: number; embedding: Buffer }[];
    const fresh = vec();
    // Simulate a knowledge base indexed before chunk context: raw text in FTS, other vectors, no marker.
    app.store.db.exec("UPDATE chunks_fts SET text = (SELECT text FROM chunks WHERE chunks.id = chunks_fts.rowid)");
    app.store.db.prepare("DELETE FROM meta WHERE key = 'chunk_context'").run();
    app.store.dropVectors();
    expect(app.store.chunkContextStale()).toBe(true);

    const r = await reindexKnowledgeBase(app.store, app.embedder);
    expect(r).toEqual({ documents: 1, chunks: app.store.allChunks().length });
    expect(app.store.chunkContextStale()).toBe(false);
    expect(app.store.getMeta('chunk_context')).toBe(CHUNK_CONTEXT);
    expect(app.store.hasVectors()).toBe(true);
    expect(vec()).toEqual(fresh);
    const fts = app.store.db.prepare('SELECT text FROM chunks_fts').all() as { text: string }[];
    expect(fts.every((x) => x.text.startsWith('Rendering notes'))).toBe(true);
  });

  it('removes the vector index but rebuilds keywords without an embedder', async () => {
    const app = await ingestNote();
    await reindexKnowledgeBase(app.store, undefined);
    expect(app.store.hasVectors()).toBe(false);
    expect(app.store.vectorModel()).toBeUndefined();
    const n = (app.store.db.prepare('SELECT COUNT(*) AS n FROM chunks_fts').get() as { n: number }).n;
    expect(n).toBe(app.store.allChunks().length);
  });

  it('leaves the old index untouched when the rebuild fails', async () => {
    const app = await ingestNote();
    const snapshot = () => ({
      fts: app.store.db.prepare('SELECT rowid, text, section, title FROM chunks_fts ORDER BY rowid').all(),
      vec: app.store.db.prepare('SELECT rowid, embedding FROM chunks_vec ORDER BY rowid').all(),
    });
    app.store.db.exec("UPDATE chunks_fts SET text = 'old format'");
    app.store.db.prepare("DELETE FROM meta WHERE key = 'chunk_context'").run();
    const before = snapshot();
    expect(() => app.store.replaceIndexes(new Map(), { id: 'hash-384', dim: 384 })).toThrow(/chunks changed/);
    expect(app.store.hasVectors()).toBe(true);
    expect(snapshot()).toEqual(before);
    expect(app.store.chunkContextStale()).toBe(true);
  });

  it('refuses to write vectors when documents were added while they were computed', async () => {
    const app = await ingestNote();
    const ids = app.store.allChunks().map((c) => c.id);
    const dim = await app.embedder!.dim();
    const vectors = new Map(ids.map((id) => [id, new Float32Array(dim).fill(0.1)]));
    app.store.insertDocument(
      { contentHash: 'other', title: 'Other', sourceType: 'file', mediaType: 'text/markdown', licenseStatus: 'unknown', licenseSource: 'unknown', parser: 'text' },
      [{ ord: 0, kind: 'text', text: 'Added during the rebuild.' }],
      await app.embedder!.embedPassages(['Added during the rebuild.']),
    );
    expect(() => app.store.replaceIndexes(vectors, { id: app.embedder!.id, dim })).toThrow(/chunks changed/);
    const n = (app.store.db.prepare('SELECT COUNT(*) AS n FROM chunks_vec').get() as { n: number }).n;
    expect(n).toBe(ids.length + 1);
  });

  it('embeds one document per call in the rebuild, as ingest does', async () => {
    // A vector that depends on which texts share the call, like the quantized local model.
    class BatchSensitive extends HashEmbedder {
      override async embedPassages(texts: string[]): Promise<Float32Array[]> {
        const vs = await super.embedPassages(texts);
        for (const v of vs) v[0] = texts.length;
        return vs;
      }
    }
    app = testApp(tmpDir(), fakeFetch(standardRoutes()), {}, { embedder: new BatchSensitive() });
    const importDir = app.config.importAllowedDirs[0]!;
    fs.mkdirSync(importDir, { recursive: true });
    fs.writeFileSync(path.join(importDir, 'a.md'), NOTE);
    fs.writeFileSync(path.join(importDir, 'b.md'), NOTE.replace('Rendering notes', 'Other notes') + '\nMore text.\n');
    await app.ingestor.ingest({ path: 'a.md' });
    await app.ingestor.ingest({ path: 'b.md' });
    const vec = () => app!.store.db.prepare('SELECT rowid, embedding FROM chunks_vec ORDER BY rowid').all();
    const fresh = vec();
    await reindexKnowledgeBase(app.store, app.embedder);
    expect(vec()).toEqual(fresh);
  });

  it('stays stale when a document is added to an index with an older chunk context', async () => {
    const app = await ingestNote();
    app.store.setMeta('chunk_context', 'older');
    const importDir = app.config.importAllowedDirs[0]!;
    fs.writeFileSync(path.join(importDir, 'more.md'), '# More\n\nAnother note.\n');
    await app.ingestor.ingest({ path: 'more.md' });
    expect(app.store.chunkContextStale()).toBe(true);
  });

  it('marks a new knowledge base as current, and an existing one without the marker as stale', async () => {
    const store = new KnowledgeStore(':memory:');
    expect(store.chunkContextStale()).toBe(false);
    store.close();

    const dir = tmpDir();
    const file = path.join(dir, 'kb.sqlite');
    const old = new KnowledgeStore(file);
    old.ensureVectorTable('hash-384', 384);
    old.insertDocument(
      { contentHash: 'h', title: 'T', sourceType: 'file', mediaType: 'text/markdown', licenseStatus: 'unknown', licenseSource: 'unknown', parser: 'text' },
      [{ ord: 0, kind: 'text', text: 'Some text.' }],
      await new HashEmbedder().embedPassages(['Some text.']),
    );
    old.db.prepare("DELETE FROM meta WHERE key = 'chunk_context'").run();
    old.close();
    const reopened = new KnowledgeStore(file);
    expect(reopened.chunkContextStale()).toBe(true);
    reopened.close();
  });
});
