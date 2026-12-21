import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import * as sqliteVec from 'sqlite-vec';
import type { LicenseStatus } from '../papers/license.js';
import type { Chunk } from './chunker.js';
import { CHUNK_CONTEXT, keywordText } from './chunkContext.js';

export type TagsMode = 'any' | 'all';

export interface DocumentMeta {
  contentHash: string;
  title?: string;
  authors?: string[];
  year?: number;
  doi?: string;
  arxivId?: string;
  isbn?: string;
  sourceUrl?: string;
  /** File name for local imports (not the full path). */
  fileName?: string;
  sourceType: 'url' | 'file';
  mediaType: string;
  license?: string;
  licenseUrl?: string;
  licenseStatus: LicenseStatus;
  /** Where the license came from: `user`, `open-access-lookup`, `arxiv-oai`, `unknown`. */
  licenseSource: string;
  oaStatus?: string;
  parser: string;
  pageCount?: number;
  storedFile?: string;
  metadata?: Record<string, unknown>;
}

export interface DocumentRow {
  id: number;
  content_hash: string;
  title: string | null;
  authors: string | null;
  year: number | null;
  doi: string | null;
  arxiv_id: string | null;
  isbn: string | null;
  source_url: string | null;
  file_name: string | null;
  source_type: string;
  media_type: string;
  license: string | null;
  license_url: string | null;
  license_status: LicenseStatus;
  license_source: string;
  oa_status: string | null;
  parser: string;
  page_count: number | null;
  chunk_count: number;
  stored_file: string | null;
  ingested_at: string;
  metadata: string | null;
}

export interface ChunkRow {
  id: number;
  document_id: number;
  ord: number;
  section: string | null;
  page_start: number | null;
  page_end: number | null;
  kind: string;
  text: string;
}

/**
 * Schema migrations. Element n gives `user_version` n + 1. Only add new ones at the end; never change a
 * migration that has been rolled out, since existing databases only run the ones they are missing.
 */
export const MIGRATIONS: readonly string[] = [
  // v1: documents, chunks and keyword index. The vector table is created later, once the model's dimension is known.
  `
      CREATE TABLE IF NOT EXISTS meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS documents (
        id INTEGER PRIMARY KEY,
        content_hash TEXT NOT NULL UNIQUE,
        title TEXT,
        authors TEXT,
        year INTEGER,
        doi TEXT,
        arxiv_id TEXT,
        source_url TEXT,
        file_name TEXT,
        source_type TEXT NOT NULL,
        media_type TEXT NOT NULL,
        license TEXT,
        license_url TEXT,
        license_status TEXT NOT NULL CHECK (license_status IN ('open','restricted','unknown')),
        license_source TEXT NOT NULL,
        oa_status TEXT,
        parser TEXT NOT NULL,
        page_count INTEGER,
        chunk_count INTEGER NOT NULL DEFAULT 0,
        stored_file TEXT,
        ingested_at TEXT NOT NULL,
        metadata TEXT
      );
      CREATE UNIQUE INDEX IF NOT EXISTS documents_doi ON documents(doi) WHERE doi IS NOT NULL;
      CREATE UNIQUE INDEX IF NOT EXISTS documents_arxiv ON documents(arxiv_id) WHERE arxiv_id IS NOT NULL;
      CREATE TABLE IF NOT EXISTS chunks (
        id INTEGER PRIMARY KEY,
        document_id INTEGER NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
        ord INTEGER NOT NULL,
        section TEXT,
        page_start INTEGER,
        page_end INTEGER,
        kind TEXT NOT NULL,
        text TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS chunks_doc ON chunks(document_id, ord);
      CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(
        text, section, title,
        tokenize = 'porter unicode61 remove_diacritics 2'
      );
  `,
  // v2: tags per document. Does not change chunks, keyword index or vectors.
  `
      CREATE TABLE IF NOT EXISTS document_tags (
        document_id INTEGER NOT NULL REFERENCES documents(id) ON DELETE CASCADE,
        tag TEXT NOT NULL CHECK (length(tag) BETWEEN 1 AND 40),
        PRIMARY KEY (document_id, tag)
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS document_tags_tag ON document_tags(tag);
  `,
  // v3: ISBN for books (EPUB). The same ISBN is not indexed twice, as for DOI.
  `
      ALTER TABLE documents ADD COLUMN isbn TEXT;
      CREATE UNIQUE INDEX IF NOT EXISTS documents_isbn ON documents(isbn) WHERE isbn IS NOT NULL;
  `,
];

export const SCHEMA_VERSION = MIGRATIONS.length;

/**
 * Storage for the knowledge base: SQLite with FTS5 (keywords, BM25) and sqlite-vec (vectors).
 * The vector table is only created once the embedding model's dimension is known.
 */
export class KnowledgeStore {
  readonly db: Database.Database;
  private vecReady = false;

  constructor(file: string) {
    if (file !== ':memory:') fs.mkdirSync(path.dirname(file), { recursive: true });
    this.db = new Database(file);
    sqliteVec.load(this.db);
    this.db.pragma('journal_mode = WAL');
    this.db.pragma('foreign_keys = ON');
    this.migrate();
    this.vecReady = this.hasTable('chunks_vec');
    // An empty knowledge base is indexed with the current chunk context from the first document.
    if (!this.getMeta('chunk_context') && !this.db.prepare('SELECT 1 FROM chunks LIMIT 1').get())
      this.setMeta('chunk_context', CHUNK_CONTEXT);
  }

  /**
   * True when the chunks were indexed with another chunk context than the current code uses (see chunkContext.ts).
   * Search still works, but is not what was measured until `npm run kb:reembed` has rebuilt the index.
   */
  chunkContextStale(): boolean {
    return this.getMeta('chunk_context') !== CHUNK_CONTEXT;
  }

  private hasTable(name: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM sqlite_master WHERE name = ? AND type IN ('table','view')").get(name);
  }

  /** Runs missing migrations in order, each in its own transaction. Existing data is not touched. */
  private migrate(): void {
    const version = this.db.pragma('user_version', { simple: true }) as number;
    for (let v = version; v < MIGRATIONS.length; v++) {
      this.db.transaction(() => {
        this.db.exec(MIGRATIONS[v]!);
        this.db.pragma(`user_version = ${v + 1}`);
      })();
    }
  }

  getMeta(key: string): string | undefined {
    return (this.db.prepare('SELECT value FROM meta WHERE key = ?').get(key) as { value: string } | undefined)?.value;
  }

  setMeta(key: string, value: string): void {
    this.db.prepare('INSERT OR REPLACE INTO meta (key, value) VALUES (?, ?)').run(key, value);
  }

  /**
   * Makes sure the vector table exists with the right dimension. Throws if the database was built with a
   * different model (then the vectors must be rebuilt: `npm run kb:reembed`).
   */
  ensureVectorTable(embedderId: string, dim: number): void {
    const existing = this.getMeta('embedding_model');
    const existingDim = Number(this.getMeta('embedding_dim'));
    if (this.vecReady && existing && (existing !== embedderId || existingDim !== dim)) {
      throw new Error(
        `The knowledge base is indexed with ${existing} (${existingDim} dim), but the current model is ${embedderId} (${dim} dim). ` +
          'Run "npm run kb:reembed" to rebuild the vectors, or switch EMBEDDING_MODEL back.',
      );
    }
    if (!this.vecReady) {
      this.db.exec(`CREATE VIRTUAL TABLE chunks_vec USING vec0(embedding float[${dim}] distance_metric=cosine)`);
      this.vecReady = true;
    }
    this.setMeta('embedding_model', embedderId);
    this.setMeta('embedding_dim', String(dim));
  }

  /** Drops the vector table (used when switching models). */
  dropVectors(): void {
    this.db.exec('DROP TABLE IF EXISTS chunks_vec');
    this.db.prepare("DELETE FROM meta WHERE key IN ('embedding_model','embedding_dim')").run();
    this.vecReady = false;
  }

  hasVectors(): boolean {
    return this.vecReady;
  }

  vectorModel(): string | undefined {
    return this.getMeta('embedding_model');
  }

  findByHash(hash: string): DocumentRow | undefined {
    return this.db.prepare('SELECT * FROM documents WHERE content_hash = ?').get(hash) as DocumentRow | undefined;
  }

  findByIdentifier(doi?: string, arxivId?: string, isbn?: string): DocumentRow | undefined {
    if (doi) {
      const r = this.db.prepare('SELECT * FROM documents WHERE doi = ?').get(doi) as DocumentRow | undefined;
      if (r) return r;
    }
    if (arxivId) {
      const r = this.db.prepare('SELECT * FROM documents WHERE arxiv_id = ?').get(arxivId) as DocumentRow | undefined;
      if (r) return r;
    }
    if (isbn) return this.db.prepare('SELECT * FROM documents WHERE isbn = ?').get(isbn) as DocumentRow | undefined;
    return undefined;
  }

  /** Indexed documents per original file name (for local imports). The first (oldest) wins if a name occurs twice. */
  documentsByFileName(): Map<string, { id: number; title: string | null }> {
    const rows = this.db
      .prepare('SELECT id, title, file_name FROM documents WHERE file_name IS NOT NULL ORDER BY id')
      .all() as { id: number; title: string | null; file_name: string }[];
    const map = new Map<string, { id: number; title: string | null }>();
    for (const r of rows) if (!map.has(r.file_name)) map.set(r.file_name, { id: r.id, title: r.title });
    return map;
  }

  getDocument(id: number): DocumentRow | undefined {
    return this.db.prepare('SELECT * FROM documents WHERE id = ?').get(id) as DocumentRow | undefined;
  }

  /** Stores the document, chunks, FTS index and vectors in one transaction. */
  insertDocument(meta: DocumentMeta, chunks: Chunk[], vectors?: Float32Array[]): number {
    if (vectors && vectors.length !== chunks.length) throw new Error('The number of vectors does not match the number of chunks.');
    if (vectors && !this.vecReady) throw new Error('The vector table has not been created.');
    const tx = this.db.transaction(() => {
      const info = this.db
        .prepare(
          `INSERT INTO documents (content_hash, title, authors, year, doi, arxiv_id, isbn, source_url, file_name, source_type,
             media_type, license, license_url, license_status, license_source, oa_status, parser, page_count, chunk_count,
             stored_file, ingested_at, metadata)
           VALUES (@contentHash, @title, @authors, @year, @doi, @arxivId, @isbn, @sourceUrl, @fileName, @sourceType, @mediaType,
             @license, @licenseUrl, @licenseStatus, @licenseSource, @oaStatus, @parser, @pageCount, @chunkCount,
             @storedFile, @ingestedAt, @metadata)`,
        )
        .run({
          contentHash: meta.contentHash,
          title: meta.title ?? null,
          authors: meta.authors ? JSON.stringify(meta.authors) : null,
          year: meta.year ?? null,
          doi: meta.doi ?? null,
          arxivId: meta.arxivId ?? null,
          isbn: meta.isbn ?? null,
          sourceUrl: meta.sourceUrl ?? null,
          fileName: meta.fileName ?? null,
          sourceType: meta.sourceType,
          mediaType: meta.mediaType,
          license: meta.license ?? null,
          licenseUrl: meta.licenseUrl ?? null,
          licenseStatus: meta.licenseStatus,
          licenseSource: meta.licenseSource,
          oaStatus: meta.oaStatus ?? null,
          parser: meta.parser,
          pageCount: meta.pageCount ?? null,
          chunkCount: chunks.length,
          storedFile: meta.storedFile ?? null,
          ingestedAt: new Date().toISOString(),
          metadata: meta.metadata ? JSON.stringify(meta.metadata) : null,
        });
      const docId = Number(info.lastInsertRowid);
      const insChunk = this.db.prepare(
        'INSERT INTO chunks (document_id, ord, section, page_start, page_end, kind, text) VALUES (?, ?, ?, ?, ?, ?, ?)',
      );
      const insFts = this.db.prepare('INSERT INTO chunks_fts (rowid, text, section, title) VALUES (?, ?, ?, ?)');
      const insVec = vectors ? this.db.prepare('INSERT INTO chunks_vec (rowid, embedding) VALUES (?, ?)') : undefined;
      chunks.forEach((c, i) => {
        const r = insChunk.run(docId, c.ord, c.section ?? null, c.pageStart ?? null, c.pageEnd ?? null, c.kind, c.text);
        const chunkId = BigInt(r.lastInsertRowid);
        insFts.run(chunkId, keywordText(meta.title, c), c.section ?? '', meta.title ?? '');
        // sqlite-vec requires an integer rowid; better-sqlite3 sends numbers as REAL, hence BigInt.
        insVec?.run(chunkId, Buffer.from(vectors![i]!.buffer, vectors![i]!.byteOffset, vectors![i]!.byteLength));
      });
      return docId;
    });
    return tx();
  }

  removeDocument(id: number): void {
    const tx = this.db.transaction(() => {
      const ids = (this.db.prepare('SELECT id FROM chunks WHERE document_id = ?').all(id) as { id: number }[]).map((r) => r.id);
      const delFts = this.db.prepare('DELETE FROM chunks_fts WHERE rowid = ?');
      const delVec = this.vecReady ? this.db.prepare('DELETE FROM chunks_vec WHERE rowid = ?') : undefined;
      for (const cid of ids) {
        delFts.run(BigInt(cid));
        delVec?.run(BigInt(cid));
      }
      this.db.prepare('DELETE FROM chunks WHERE document_id = ?').run(id);
      this.db.prepare('DELETE FROM documents WHERE id = ?').run(id);
    });
    tx();
  }

  listDocuments(opts: {
    limit: number;
    offset: number;
    licenseStatus?: LicenseStatus;
    tags?: string[];
    tagsMode?: TagsMode;
  }): { rows: DocumentRow[]; total: number } {
    const clauses: string[] = [];
    const params: (string | number)[] = [];
    if (opts.licenseStatus) {
      clauses.push('license_status = ?');
      params.push(opts.licenseStatus);
    }
    if (opts.tags && opts.tags.length > 0) {
      const ph = opts.tags.map(() => '?').join(',');
      clauses.push(
        opts.tagsMode === 'all'
          ? `id IN (SELECT document_id FROM document_tags WHERE tag IN (${ph}) GROUP BY document_id HAVING COUNT(DISTINCT tag) = ?)`
          : `id IN (SELECT document_id FROM document_tags WHERE tag IN (${ph}))`,
      );
      params.push(...opts.tags);
      if (opts.tagsMode === 'all') params.push(new Set(opts.tags).size);
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const total = (this.db.prepare(`SELECT COUNT(*) AS n FROM documents ${where}`).get(...params) as { n: number }).n;
    const rows = this.db
      .prepare(`SELECT * FROM documents ${where} ORDER BY ingested_at DESC, id DESC LIMIT ? OFFSET ?`)
      .all(...params, opts.limit, opts.offset) as DocumentRow[];
    return { rows, total };
  }

  /* ---------------- Tags ---------------- */

  getTags(documentId: number): string[] {
    return (
      this.db.prepare('SELECT tag FROM document_tags WHERE document_id = ? ORDER BY tag').all(documentId) as { tag: string }[]
    ).map((r) => r.tag);
  }

  /** Tags for several documents at once. */
  tagsFor(documentIds: number[]): Map<number, string[]> {
    const out = new Map<number, string[]>(documentIds.map((id) => [id, []]));
    if (documentIds.length === 0) return out;
    const ph = documentIds.map(() => '?').join(',');
    const rows = this.db
      .prepare(`SELECT document_id, tag FROM document_tags WHERE document_id IN (${ph}) ORDER BY tag`)
      .all(...documentIds) as { document_id: number; tag: string }[];
    for (const r of rows) out.get(r.document_id)?.push(r.tag);
    return out;
  }

  /** Adds and removes tags (already normalized). Only touches document_tags. */
  updateTags(documentId: number, add: string[], remove: string[] = []): string[] {
    this.db.transaction(() => {
      const ins = this.db.prepare('INSERT OR IGNORE INTO document_tags (document_id, tag) VALUES (?, ?)');
      const del = this.db.prepare('DELETE FROM document_tags WHERE document_id = ? AND tag = ?');
      for (const t of add) ins.run(documentId, t);
      for (const t of remove) del.run(documentId, t);
    })();
    return this.getTags(documentId);
  }

  listTags(): { tag: string; documents: number }[] {
    return this.db
      .prepare('SELECT tag, COUNT(*) AS documents FROM document_tags GROUP BY tag ORDER BY documents DESC, tag')
      .all() as { tag: string; documents: number }[];
  }

  /** Document IDs that have at least one (`any`) or all (`all`) of the tags. */
  documentIdsWithTags(tags: string[], mode: TagsMode = 'any'): Set<number> {
    if (tags.length === 0) return new Set();
    const ph = tags.map(() => '?').join(',');
    const sql =
      mode === 'all'
        ? `SELECT document_id FROM document_tags WHERE tag IN (${ph}) GROUP BY document_id HAVING COUNT(DISTINCT tag) = ?`
        : `SELECT DISTINCT document_id FROM document_tags WHERE tag IN (${ph})`;
    const params: (string | number)[] = mode === 'all' ? [...tags, new Set(tags).size] : tags;
    return new Set((this.db.prepare(sql).all(...params) as { document_id: number }[]).map((r) => r.document_id));
  }

  /** BM25 search. A lower `score` is better (SQLite's bm25 returns negative numbers). */
  keywordSearch(ftsQuery: string, limit: number): { id: number; score: number }[] {
    if (!ftsQuery) return [];
    return this.db
      .prepare(
        `SELECT rowid AS id, bm25(chunks_fts, 1.0, 0.4, 0.3) AS score FROM chunks_fts
         WHERE chunks_fts MATCH ? ORDER BY score LIMIT ?`,
      )
      .all(ftsQuery, limit) as { id: number; score: number }[];
  }

  vectorSearch(query: Float32Array, k: number): { id: number; distance: number }[] {
    if (!this.vecReady) return [];
    return this.db
      .prepare('SELECT rowid AS id, distance FROM chunks_vec WHERE embedding MATCH ? AND k = ? ORDER BY distance')
      .all(Buffer.from(query.buffer, query.byteOffset, query.byteLength), k) as { id: number; distance: number }[];
  }

  getChunks(ids: number[]): ChunkRow[] {
    if (ids.length === 0) return [];
    const ph = ids.map(() => '?').join(',');
    return this.db.prepare(`SELECT * FROM chunks WHERE id IN (${ph})`).all(...ids) as ChunkRow[];
  }

  allChunks(): ChunkRow[] {
    return this.db.prepare('SELECT * FROM chunks ORDER BY id').all() as ChunkRow[];
  }

  insertVector(chunkId: number, v: Float32Array): void {
    this.db
      .prepare('INSERT INTO chunks_vec (rowid, embedding) VALUES (?, ?)')
      .run(BigInt(chunkId), Buffer.from(v.buffer, v.byteOffset, v.byteLength));
  }

  /**
   * Replaces the keyword index and the vectors for all chunks in one transaction, so a failure leaves the old index
   * as it was. `vectors` maps chunk ID to vector; without `embedding` the vector index is removed. The chunks
   * themselves are not touched. Throws, and changes nothing, if the chunks no longer match `vectors` (another process
   * added or deleted documents while the vectors were computed).
   */
  replaceIndexes(vectors: Map<number, Float32Array> | undefined, embedding?: { id: string; dim: number }): void {
    const tx = this.db.transaction(() => {
      // Read inside the (immediate) transaction, so the chunks cannot change between the check and the writes.
      const rows = this.db
        .prepare('SELECT c.id, c.section, c.text, d.title FROM chunks c JOIN documents d ON d.id = c.document_id ORDER BY c.id')
        .all() as { id: number; section: string | null; text: string; title: string | null }[];
      if (embedding && vectors && (rows.length !== vectors.size || rows.some((r) => !vectors.has(r.id))))
        throw new Error(
          'The chunks changed while the vectors were computed. Stop the server (or other ingests) and run the rebuild again.',
        );
      this.db.exec('DELETE FROM chunks_fts');
      const insFts = this.db.prepare('INSERT INTO chunks_fts (rowid, text, section, title) VALUES (?, ?, ?, ?)');
      for (const r of rows) insFts.run(BigInt(r.id), keywordText(r.title, r), r.section ?? '', r.title ?? '');
      this.dropVectors();
      if (embedding && vectors) {
        this.ensureVectorTable(embedding.id, embedding.dim);
        for (const r of rows) this.insertVector(r.id, vectors.get(r.id)!);
      }
      this.setMeta('chunk_context', CHUNK_CONTEXT);
    });
    try {
      tx.immediate();
    } finally {
      // A rolled back transaction restores the old vector table, so the flag is read from the database again.
      this.vecReady = this.hasTable('chunks_vec');
    }
  }

  close(): void {
    this.db.close();
  }
}
