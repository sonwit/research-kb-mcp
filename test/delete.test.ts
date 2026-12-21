import fs from 'node:fs';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, describe, expect, it } from 'vitest';
import type { App } from '../src/app.js';
import { searchKnowledge } from '../src/kb/search.js';
import { createServer } from '../src/server.js';
import { fakeFetch, standardRoutes, testApp, tmpDir } from './helpers.js';

let app: App | undefined;
let client: Client | undefined;
afterEach(async () => {
  await client?.close();
  app?.close();
});

async function setup(): Promise<{ a: App; c: Client; importDir: string }> {
  app = testApp(tmpDir(), fakeFetch(standardRoutes()));
  const importDir = app.config.importAllowedDirs[0]!;
  fs.mkdirSync(importDir, { recursive: true });
  fs.writeFileSync(path.join(importDir, 'gammel.md'), '# Gammel\n\nPirates elected their captains by vote aboard the ship.\n');
  fs.writeFileSync(path.join(importDir, 'ny.md'), '# Ny\n\nPirate crews elected captains and shared plunder by articles.\n');
  const [x, y] = InMemoryTransport.createLinkedPair();
  await createServer(app).connect(x);
  client = new Client({ name: 't', version: '1' });
  await client.connect(y);
  return { a: app, c: client, importDir };
}

function body(r: unknown): { error: boolean; json: Record<string, unknown>; text: string } {
  const res = r as { content: { text: string }[]; isError?: boolean };
  const text = res.content[0]!.text;
  let json: Record<string, unknown> = {};
  try {
    json = JSON.parse(text) as Record<string, unknown>;
  } catch {
    /* error message as plain text */
  }
  return { error: res.isError ?? false, json, text };
}

describe('delete_documents', () => {
  it('shows a preview without confirm and deletes nothing', async () => {
    const { a, c } = await setup();
    const old = await a.ingestor.ingest({ path: 'gammel.md', tags: ['piracy-history'] });
    const res = body(await c.callTool({ name: 'delete_documents', arguments: { documentIds: [old.document.id] } }));
    expect(res.error).toBe(false);
    expect(res.json['deleted']).toBe(false);
    expect((res.json['documents'] as { id: number; tags: string[] }[])[0]).toMatchObject({
      id: old.document.id,
      tags: ['piracy-history'],
    });
    expect(a.store.getDocument(old.document.id)).toBeDefined();
  });

  it('deletes the document, chunks, vectors, tags and stored copy, but not the import file', async () => {
    const { a, c, importDir } = await setup();
    const old = await a.ingestor.ingest({ path: 'gammel.md', tags: ['piracy-history'] });
    const keep = await a.ingestor.ingest({ path: 'ny.md', tags: ['piracy-history'] });
    const stored = path.resolve(a.config.dataDir, a.store.getDocument(old.document.id)!.stored_file!);
    expect(fs.existsSync(stored)).toBe(true);

    const res = body(
      await c.callTool({ name: 'delete_documents', arguments: { documentIds: [old.document.id], confirm: true } }),
    );
    expect(res.error).toBe(false);
    expect(res.json['deleted']).toBe(true);

    expect(a.store.getDocument(old.document.id)).toBeUndefined();
    expect(a.store.getDocument(keep.document.id)).toBeDefined();
    expect(fs.existsSync(stored)).toBe(false);
    expect(fs.existsSync(path.join(importDir, 'gammel.md'))).toBe(true);
    expect(a.store.listTags()).toEqual([{ tag: 'piracy-history', documents: 1 }]);

    const count = (sql: string) => (a.store.db.prepare(sql).get() as { n: number }).n;
    const keepChunks = a.store.getDocument(keep.document.id)!.chunk_count;
    expect(count('SELECT COUNT(*) AS n FROM chunks')).toBe(keepChunks);
    expect(count('SELECT COUNT(*) AS n FROM chunks_fts')).toBe(keepChunks);
    expect(count('SELECT COUNT(*) AS n FROM chunks_vec')).toBe(keepChunks);

    const hits = await searchKnowledge(a.store, a.embedder, 'pirates elected captains', { limit: 5, maxExcerptChars: 200 });
    expect(hits.results.map((h) => h.source.title)).toEqual(['Ny']);

    // Can be added again from the import folder afterwards.
    const again = await a.ingestor.ingest({ path: 'gammel.md' });
    expect(again.status).toBe('indexed');
  });

  it('deletes nothing when one of the IDs does not exist', async () => {
    const { a, c } = await setup();
    const old = await a.ingestor.ingest({ path: 'gammel.md' });
    const res = body(
      await c.callTool({ name: 'delete_documents', arguments: { documentIds: [old.document.id, 999], confirm: true } }),
    );
    expect(res.error).toBe(true);
    expect(res.text).toMatch(/Document 999 not found\. Nothing was deleted/);
    expect(a.store.getDocument(old.document.id)).toBeDefined();
  });
});
