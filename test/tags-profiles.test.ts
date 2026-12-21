import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import * as sqliteVec from 'sqlite-vec';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, describe, expect, it } from 'vitest';
import type { App } from '../src/app.js';
import { UnknownProfileError } from '../src/domain.js';
import { searchKnowledge } from '../src/kb/search.js';
import { KnowledgeStore, MIGRATIONS, SCHEMA_VERSION } from '../src/kb/store.js';
import { normalizeTag, normalizeTags, similarTags, TagError, tagNotes } from '../src/kb/tags.js';
import { createServer } from '../src/server.js';
import { fakeFetch, standardRoutes, testApp, tmpDir } from './helpers.js';

let app: App | undefined;
afterEach(() => app?.close());

describe('tag normalization', () => {
  it('cleans up spaces, capitals and underscores', () => {
    expect(normalizeTag('  Strength Training ')).toBe('strength-training');
    expect(normalizeTag('game_dev')).toBe('game-dev');
    expect(normalizeTag('--AI--')).toBe('ai');
    expect(normalizeTag('mcp')).toBe('mcp');
    expect(normalizeTag('web  front_end')).toBe('web-front-end');
  });

  it('rejects characters outside a–z, 0–9 and hyphen with an explanation', () => {
    expect(normalizeTag('løping')).toBeUndefined();
    expect(normalizeTag('c++')).toBeUndefined();
    expect(normalizeTag('x'.repeat(41))).toBeUndefined();
    expect(() => normalizeTags(['running', 'løping', 'søm'])).toThrow(TagError);
    expect(() => normalizeTags(['løping'])).toThrow(/"løping".*kebab-case.*Nothing was changed/s);
    expect(normalizeTags(['Running', 'running', 'game dev'])).toEqual(['running', 'game-dev']);
  });

  it('finds similar tags, but not synonyms', () => {
    const existing = ['game-dev', 'running', 'sewing', 'strength-training'];
    expect(similarTags('gamedev', existing)).toEqual(['game-dev']);
    expect(similarTags('sewings', existing)).toEqual(['sewing']);
    expect(similarTags('strength', existing)).toEqual(['strength-training']);
    expect(similarTags('runing', existing)).toEqual(['running']);
    expect(similarTags('jogging', existing)).toEqual([]);
    expect(tagNotes(['gamedev', 'running'], existing)).toEqual([
      'New tag "gamedev". Similar tags exist: "game-dev". Use one of them instead if they mean the same thing.',
    ]);
  });
});

describe('migration', () => {
  it('upgrades a v1 database with data in place (v1 → v2 → v3), without touching chunks or vectors', () => {
    const file = path.join(tmpDir(), 'kb.sqlite');
    const raw = new Database(file);
    sqliteVec.load(raw);
    raw.exec(MIGRATIONS[0]!);
    raw.pragma('user_version = 1');
    raw
      .prepare(
        `INSERT INTO documents (id, content_hash, title, source_type, media_type, license_status, license_source, parser, chunk_count, ingested_at)
         VALUES (1, 'abc', 'Gammelt dokument', 'file', 'text/markdown', 'unknown', 'unknown', 'text', 2, '2026-11-11T00:00:00Z')`,
      )
      .run();
    raw.prepare("INSERT INTO chunks (id, document_id, ord, kind, text) VALUES (1, 1, 0, 'text', 'Første bit om løping')").run();
    raw.prepare("INSERT INTO chunks (id, document_id, ord, kind, text) VALUES (2, 1, 1, 'text', 'Andre bit om styrke')").run();
    raw.prepare("INSERT INTO chunks_fts (rowid, text, section, title) VALUES (1, 'Første bit om løping', '', 'Gammelt dokument')").run();
    raw.prepare("INSERT INTO chunks_fts (rowid, text, section, title) VALUES (2, 'Andre bit om styrke', '', 'Gammelt dokument')").run();
    raw.exec('CREATE VIRTUAL TABLE chunks_vec USING vec0(embedding float[4] distance_metric=cosine)');
    raw.prepare('INSERT INTO chunks_vec (rowid, embedding) VALUES (?, ?)').run(1n, Buffer.from(new Float32Array([1, 0, 0, 0]).buffer));
    raw.prepare('INSERT INTO chunks_vec (rowid, embedding) VALUES (?, ?)').run(2n, Buffer.from(new Float32Array([0, 1, 0, 0]).buffer));
    raw.prepare("INSERT INTO meta (key, value) VALUES ('embedding_model', 'hash-4'), ('embedding_dim', '4')").run();
    raw.close();

    const store = new KnowledgeStore(file);
    try {
      expect(store.db.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
      expect(SCHEMA_VERSION).toBe(3);
      const cols = (store.db.prepare('PRAGMA table_info(documents)').all() as { name: string }[]).map((c) => c.name);
      expect(cols).toContain('isbn');
      const snapshot = () => ({
        chunks: store.db.prepare('SELECT * FROM chunks ORDER BY id').all(),
        fts: store.db.prepare('SELECT rowid, text FROM chunks_fts ORDER BY rowid').all(),
        vec: (store.db.prepare('SELECT rowid, embedding FROM chunks_vec ORDER BY rowid').all() as { rowid: number; embedding: Buffer }[]).map(
          (r) => [r.rowid, Buffer.from(r.embedding).toString('hex')],
        ),
        docs: store.db.prepare('SELECT * FROM documents').all(),
      });
      const before = snapshot();
      expect(before.chunks).toHaveLength(2);
      expect(before.vec).toHaveLength(2);

      expect(store.updateTags(1, ['running', 'strength-training'])).toEqual(['running', 'strength-training']);
      expect(store.updateTags(1, [], ['running'])).toEqual(['strength-training']);
      expect(store.listTags()).toEqual([{ tag: 'strength-training', documents: 1 }]);
      expect(snapshot()).toEqual(before);
      expect(store.hasVectors()).toBe(true);
    } finally {
      store.close();
    }
    // Reopening: no migration runs twice.
    const again = new KnowledgeStore(file);
    expect(again.getTags(1)).toEqual(['strength-training']);
    again.close();
  });
});

const NOTE_RUN = '# Løpeøkter\n\nIntervals at threshold pace improve running economy.\n';
const NOTE_STRENGTH = '# Styrke\n\nHeavy squats improve running economy and leg stiffness.\n';
const NOTE_GAME = '# Spill\n\nNavigation meshes speed up pathfinding in games.\n';

function setup() {
  app = testApp(tmpDir(), fakeFetch(standardRoutes()));
  const dir = app.config.importAllowedDirs[0]!;
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'run.md'), NOTE_RUN);
  fs.writeFileSync(path.join(dir, 'strength.md'), NOTE_STRENGTH);
  fs.writeFileSync(path.join(dir, 'game.md'), NOTE_GAME);
  return app;
}

describe('tags in ingest, listing and search', () => {
  it('stores tags on ingest, adds them on duplicates and keeps them on replace', async () => {
    const a = setup();
    const r1 = await a.ingestor.ingest({ path: 'run.md', tags: ['Running', 'endurance'] });
    expect(r1.document.tags).toEqual(['endurance', 'running']);
    expect(r1.notes.join(' ')).toMatch(/New tag "running"/);

    const dup = await a.ingestor.ingest({ path: 'run.md', tags: ['sports-science'] });
    expect(dup.status).toBe('already_indexed');
    expect(dup.document.tags).toEqual(['endurance', 'running', 'sports-science']);
    expect(dup.notes[0]).toMatch(/"sports-science" were added/);

    fs.writeFileSync(path.join(a.config.importAllowedDirs[0]!, 'run2.md'), NOTE_RUN + '\nMer tekst.\n');
    await a.ingestor.ingest({ path: 'strength.md', paperId: '10.1234/synth.taa.2021', tags: ['strength-training'] });
    const replaced = await a.ingestor.ingest({ path: 'run2.md', paperId: '10.1234/synth.taa.2021', replace: true, tags: ['running'] });
    expect(replaced.status).toBe('replaced');
    expect(replaced.document.tags).toEqual(['running', 'strength-training']);
  });

  it('rejects invalid tags before anything is indexed', async () => {
    const a = setup();
    await expect(a.ingestor.ingest({ path: 'run.md', tags: ['løping'] })).rejects.toThrow(/Invalid tags/);
    expect(a.store.listDocuments({ limit: 10, offset: 0 }).total).toBe(0);
  });

  it('filters list_documents and search_knowledge on tags (any/all)', async () => {
    const a = setup();
    const run = await a.ingestor.ingest({ path: 'run.md', tags: ['running'] });
    const str = await a.ingestor.ingest({ path: 'strength.md', tags: ['running', 'strength-training'] });
    await a.ingestor.ingest({ path: 'game.md', tags: ['game-dev'] });

    const ids = (tags: string[], tagsMode: 'any' | 'all' = 'any') =>
      a.store
        .listDocuments({ limit: 10, offset: 0, tags, tagsMode })
        .rows.map((r) => r.id)
        .sort();
    expect(ids(['running'])).toEqual([run.document.id, str.document.id].sort());
    expect(ids(['running', 'strength-training'], 'all')).toEqual([str.document.id]);
    expect(ids(['game-dev', 'strength-training'])).toHaveLength(2);
    expect(ids(['finnes-ikke'])).toEqual([]);

    const hits = await searchKnowledge(a.store, a.embedder, 'running economy', {
      limit: 5,
      maxExcerptChars: 200,
      tags: ['strength-training'],
    });
    expect(hits.results.map((h) => h.source.title)).toEqual(['Styrke']);
    expect(hits.results[0]!.source.tags).toEqual(['running', 'strength-training']);

    const unknown = await searchKnowledge(a.store, a.embedder, 'running', { limit: 5, maxExcerptChars: 200, tags: ['jogging'] });
    expect(unknown.results).toEqual([]);
    expect(unknown.notes.join(' ')).toMatch(/Unknown tags: "jogging"/);
  });
});

describe('MCP tools for tags and profiles', () => {
  async function connect(a: App): Promise<Client> {
    const [x, y] = InMemoryTransport.createLinkedPair();
    await createServer(a).connect(x);
    const c = new Client({ name: 't', version: '1' });
    await c.connect(y);
    return c;
  }
  const body = (r: unknown) => {
    const res = r as { content: { text: string }[]; isError?: boolean };
    return { error: res.isError ?? false, text: res.content[0]!.text };
  };

  it('tag_documents, list_tags and the filter in list_documents', async () => {
    const a = setup();
    const c = await connect(a);
    const r1 = await a.ingestor.ingest({ path: 'run.md', tags: ['running'] });
    const r2 = await a.ingestor.ingest({ path: 'game.md' });

    const tagged = body(
      await c.callTool({ name: 'tag_documents', arguments: { documentIds: [r1.document.id, r2.document.id], add: ['runing', 'notes'] } }),
    );
    expect(tagged.error).toBe(false);
    const parsed = JSON.parse(tagged.text) as { documents: { tags: string[] }[]; notes: string[] };
    expect(parsed.documents[0]!.tags).toEqual(['notes', 'runing', 'running']);
    expect(parsed.notes.join(' ')).toMatch(/"runing".*"running"/);

    await c.callTool({ name: 'tag_documents', arguments: { documentIds: [r1.document.id, r2.document.id], remove: ['runing'] } });
    const tags = JSON.parse(body(await c.callTool({ name: 'list_tags', arguments: {} })).text) as { tags: unknown[] };
    expect(tags.tags).toEqual([
      { tag: 'notes', documents: 2 },
      { tag: 'running', documents: 1 },
    ]);

    const listed = JSON.parse(body(await c.callTool({ name: 'list_documents', arguments: { tags: ['running'] } })).text) as {
      total: number;
      documents: { tags: string[] }[];
    };
    expect(listed.total).toBe(1);
    expect(listed.documents[0]!.tags).toEqual(['notes', 'running']);

    expect(body(await c.callTool({ name: 'tag_documents', arguments: { documentIds: [999], add: ['x'] } })).text).toMatch(
      /Document 999 not found/,
    );
    const bad = body(await c.callTool({ name: 'tag_documents', arguments: { documentIds: [r1.document.id], add: ['søm'] } }));
    expect(bad.error).toBe(true);
    expect(bad.text).toMatch(/Invalid tags/);
    expect(body(await c.callTool({ name: 'tag_documents', arguments: { documentIds: [r1.document.id] } })).text).toMatch(/at least one tag/);
    await c.close();
  });

  it('list_profiles shows all profiles with the default marked', async () => {
    const a = setup();
    const c = await connect(a);
    const res = JSON.parse(body(await c.callTool({ name: 'list_profiles', arguments: {} })).text) as {
      default: string;
      profiles: { id: string; default: boolean; sources: unknown }[];
    };
    expect(res.default).toBe('realtime-rendering');
    expect(res.profiles.map((p) => p.id)).toEqual([
      'ai-agents',
      'game-development',
      'realtime-rendering',
      'sewing-textiles',
      'sports-science',
      'web-frontend',
    ]);
    expect(res.profiles.find((p) => p.id === 'sports-science')!.sources).toEqual(['openalex', 'semanticscholar', 'crossref', 'unpaywall']);
    await c.close();
  });
});

describe('domain profile per search', () => {
  it('uses the chosen profile for arXiv categories and Semantic Scholar fields of study', async () => {
    const f = fakeFetch(standardRoutes());
    app = testApp(tmpDir(), f);
    const res = await app.papers.search('tool use agents', { limit: 5, useDomainFilters: true, profile: 'ai-agents' });
    expect(res.domain).toBe('ai-agents');
    const arxiv = decodeURIComponent(f.calls.find((c) => c.includes('export.arxiv.org'))!).replace(/\+/g, ' ');
    expect(arxiv).toContain('cat:cs.MA');
    expect(arxiv).not.toContain('cat:cs.GR');
  });

  it('skips sources the profile does not use', async () => {
    const f = fakeFetch(standardRoutes());
    app = testApp(tmpDir(), f);
    const res = await app.papers.search('running economy', { limit: 5, useDomainFilters: true, profile: 'sports-science' });
    expect(res.sources.find((s) => s.source === 'arxiv')).toMatchObject({ status: 'skipped', message: expect.stringMatching(/sports-science/) });
    expect(f.calls.some((c) => c.includes('export.arxiv.org'))).toBe(false);
    const s2 = decodeURIComponent(f.calls.find((c) => c.includes('paper/search'))!).replace(/\+/g, ' ');
    expect(s2).toContain('fieldsOfStudy=Medicine,Biology,Psychology,Education');
    // Without domain filters all sources are used.
    const all = await app.papers.search('running economy', { limit: 5, useDomainFilters: false, profile: 'sports-science' });
    expect(all.sources.find((s) => s.source === 'arxiv')?.status).toBe('ok');
  });

  it('the default profile is used without profile, and an unknown profile gives an explanation', async () => {
    app = testApp(tmpDir(), fakeFetch(standardRoutes()));
    expect((await app.papers.search('shadow maps', { limit: 3, useDomainFilters: true })).domain).toBe('realtime-rendering');
    await expect(app.papers.search('x y', { limit: 3, useDomainFilters: true, profile: 'finnes-ikke' })).rejects.toBeInstanceOf(
      UnknownProfileError,
    );
  });
});
