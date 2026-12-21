import type { LicenseStatus } from '../papers/license.js';
import { log } from '../logger.js';
import type { Embedder } from './embeddings.js';
import { tokenize } from './embeddings.js';
import type { Reranker } from './rerank.js';
import type { ChunkRow, DocumentRow, KnowledgeStore, TagsMode } from './store.js';

const STOPWORDS = new Set(
  (
    'the a an and or of to in on for with by from at as is are was were be been this that these those it its into ' +
    'how what why which when where who does do can using use used than then there their our we you i ' +
    // Norwegian stop words, so Norwegian questions do not match on filler words.
    'og i på for med av til fra som er var en et den det de om hvordan hva hvorfor hvilke når hvor kan bruke'
  ).split(' '),
);

/** Builds an FTS5 query: the terms are OR-ed (BM25 rewards hits on more terms) and quoted to avoid syntax errors. */
export function buildFtsQuery(query: string): string {
  const terms = [...new Set(tokenize(query).filter((t) => !STOPWORDS.has(t)))].slice(0, 16);
  return terms.map((t) => `"${t}"`).join(' OR ');
}

/**
 * Makes a short excerpt (≤ maxChars) around the area with the most query hits.
 * search_knowledge must never return whole documents, only short excerpts with a citation.
 */
export function makeExcerpt(text: string, query: string, maxChars: number): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (clean.length <= maxChars) return clean;
  const terms = [...new Set(tokenize(query).filter((t) => !STOPWORDS.has(t) && t.length > 2))];
  const lower = clean.toLowerCase();
  const hits: number[] = [];
  for (const t of terms) {
    const stem = t.length > 5 ? t.slice(0, t.length - 2) : t;
    let i = lower.indexOf(stem);
    while (i >= 0 && hits.length < 200) {
      hits.push(i);
      i = lower.indexOf(stem, i + stem.length);
    }
  }
  let start = 0;
  if (hits.length > 0) {
    hits.sort((a, b) => a - b);
    // Sliding window: find the start position that covers the most hits.
    let best = 0;
    let bestStart = hits[0]!;
    let j = 0;
    for (let i = 0; i < hits.length; i++) {
      while (hits[i]! - hits[j]! > maxChars * 0.8) j++;
      if (i - j + 1 > best) {
        best = i - j + 1;
        bestStart = hits[j]!;
      }
    }
    start = Math.max(0, bestStart - Math.floor(maxChars * 0.15));
  }
  let end = Math.min(clean.length, start + maxChars);
  start = Math.max(0, end - maxChars);
  // Adjust to word boundaries.
  if (start > 0) {
    const sp = clean.indexOf(' ', start);
    if (sp > 0 && sp - start < 30) start = sp + 1;
  }
  if (end < clean.length) {
    const sp = clean.lastIndexOf(' ', end);
    if (sp > start && end - sp < 30) end = sp;
  }
  return `${start > 0 ? '…' : ''}${clean.slice(start, end).trim()}${end < clean.length ? '…' : ''}`;
}

export interface KnowledgeHit {
  excerpt: string;
  source: {
    documentId: number;
    title?: string;
    authors?: string[];
    year?: number;
    doi?: string;
    arxivId?: string;
    isbn?: string;
    url?: string;
    fileName?: string;
    tags: string[];
  };
  location: { section?: string; pages?: string; kind: string };
  /** Ready-made citation. */
  citation: string;
  license: { license?: string; status: LicenseStatus; shareable: boolean; note?: string };
  /**
   * Ranking details. `vectorSimilarity` is cosine similarity (0–1); the threshold for "relevant" depends on the model
   * (multilingual-e5 typically scores 0.75–0.9 even for weakly related texts), so it is a hint, not a verdict.
   * `rerank` is the cross-encoder's relevance score (0–1) when re-ranking is on; the hits are ordered by it.
   */
  score: { fused: number; keywordRank?: number; vectorRank?: number; vectorSimilarity?: number; rerank?: number };
}

export interface KnowledgeSearchResult {
  query: string;
  mode: 'hybrid' | 'keyword' | 'vector';
  /** Whether the hits were re-ordered by the cross-encoder. */
  reranked: boolean;
  results: KnowledgeHit[];
  notes: string[];
}

function pagesLabel(c: ChunkRow): string | undefined {
  if (c.page_start == null) return undefined;
  return c.page_end != null && c.page_end !== c.page_start ? `pp. ${c.page_start}–${c.page_end}` : `p. ${c.page_start}`;
}

export function formatCitation(doc: DocumentRow, chunk: ChunkRow): string {
  const authors: string[] = doc.authors ? (JSON.parse(doc.authors) as string[]) : [];
  const lastName = (n: string) => n.trim().split(/\s+/).pop() ?? n;
  const who =
    authors.length === 0
      ? ''
      : authors.length === 1
        ? lastName(authors[0]!)
        : authors.length === 2
          ? `${lastName(authors[0]!)} and ${lastName(authors[1]!)}`
          : `${lastName(authors[0]!)} et al.`;
  const head = [who, doc.year ? `(${doc.year})` : ''].filter(Boolean).join(' ');
  const title = doc.title ? `“${doc.title}”` : doc.file_name ?? `document ${doc.id}`;
  // Books (EPUB) have chapters; without printed page numbers the chapter is the precise location.
  const sectionLabel = doc.media_type === 'application/epub+zip' ? 'ch.' : 'section';
  const where = [pagesLabel(chunk), chunk.section ? `${sectionLabel} “${chunk.section}”` : undefined].filter(Boolean).join(', ');
  const id = doc.doi
    ? `https://doi.org/${doc.doi}`
    : doc.arxiv_id
      ? `arXiv:${doc.arxiv_id}`
      : doc.isbn
        ? `ISBN ${doc.isbn}`
        : (doc.source_url ?? doc.file_name);
  return [head ? `${head}. ${title}` : title, where, id].filter(Boolean).join('. ') + '.';
}

/** What the cross-encoder reads for a chunk: title and section path give context the chunk text often lacks. */
export function rerankText(doc: Pick<DocumentRow, 'title'>, chunk: Pick<ChunkRow, 'section' | 'text'>): string {
  return [doc.title, chunk.section, chunk.text.replace(/\s+/g, ' ').trim()].filter(Boolean).join('\n');
}

export async function searchKnowledge(
  store: KnowledgeStore,
  embedder: Embedder | undefined,
  query: string,
  opts: {
    limit: number;
    maxExcerptChars: number;
    documentIds?: number[];
    licenseStatus?: LicenseStatus;
    /** Already normalized tags. */
    tags?: string[];
    tagsMode?: TagsMode;
    /** Cross-encoder that re-orders the best `rerankCandidates` (at least `limit`) fused hits before the per-document cap. */
    reranker?: Reranker;
    rerankCandidates?: number;
  },
): Promise<KnowledgeSearchResult> {
  const notes: string[] = [];
  const tagged = opts.tags && opts.tags.length > 0 ? store.documentIdsWithTags(opts.tags, opts.tagsMode) : undefined;
  if (opts.tags?.length) {
    const known = new Set(store.listTags().map((t) => t.tag));
    const unknown = opts.tags.filter((t) => !known.has(t));
    if (unknown.length) notes.push(`Unknown tags: ${unknown.map((t) => `"${t}"`).join(', ')}. See list_tags.`);
  }
  const filtered = (opts.documentIds?.length ?? 0) > 0 || !!opts.licenseStatus || !!tagged;
  // Each retriever must deliver at least as many hits as are re-ranked, or the candidate count would be capped silently.
  const rerankCount = opts.reranker ? Math.max(opts.limit, opts.rerankCandidates ?? 20) : 0;
  const depth = Math.max(filtered ? 300 : Math.max(50, opts.limit * 5), rerankCount);

  const kw = store.keywordSearch(buildFtsQuery(query), depth);
  let vec: { id: number; distance: number }[] = [];
  if (embedder && store.hasVectors()) {
    try {
      vec = store.vectorSearch(await embedder.embedQuery(query), Math.min(depth, 4096));
    } catch (err) {
      notes.push(`Vector search failed, using keywords only: ${err instanceof Error ? err.message : String(err)}`);
    }
  } else if (!embedder) notes.push('Vector search is off (EMBEDDING_PROVIDER=none); keyword search only.');

  // Reciprocal rank fusion: robust to BM25 and cosine distance being on completely different scales.
  const K = 60;
  const fused = new Map<number, { fused: number; keywordRank?: number; vectorRank?: number }>();
  kw.forEach((r, i) => fused.set(r.id, { fused: 1 / (K + i + 1), keywordRank: i + 1 }));
  const similarity = new Map<number, number>();
  vec.forEach((r, i) => {
    const e = fused.get(r.id) ?? { fused: 0 };
    e.fused += 1 / (K + i + 1);
    e.vectorRank = i + 1;
    fused.set(r.id, e);
    similarity.set(r.id, Math.round((1 - r.distance) * 1000) / 1000);
  });

  const ranked = [...fused.entries()].sort((a, b) => b[1].fused - a[1].fused);
  const chunkMap = new Map(store.getChunks(ranked.map(([id]) => id)).map((c) => [c.id, c]));
  const docCache = new Map<number, DocumentRow | undefined>();

  // Every hit that passes the filters, in fused order. The per-document cap comes after re-ranking.
  type Candidate = { id: number; score: (typeof ranked)[number][1]; chunk: ChunkRow; doc: DocumentRow; rerank?: number };
  let candidates: Candidate[] = [];
  for (const [id, score] of ranked) {
    const chunk = chunkMap.get(id);
    if (!chunk) continue;
    if (opts.documentIds?.length && !opts.documentIds.includes(chunk.document_id)) continue;
    if (tagged && !tagged.has(chunk.document_id)) continue;
    if (!docCache.has(chunk.document_id)) docCache.set(chunk.document_id, store.getDocument(chunk.document_id));
    const doc = docCache.get(chunk.document_id);
    if (!doc) continue;
    if (opts.licenseStatus && doc.license_status !== opts.licenseStatus) continue;
    candidates.push({ id, score, chunk, doc });
  }

  let reranked = false;
  if (opts.reranker && candidates.length > 0) {
    // The cross-encoder reads the question together with each of the best fused hits and re-orders them.
    // Never fewer than the hits returned, so every returned hit has been scored.
    const head = candidates.slice(0, rerankCount);
    try {
      const scores = await opts.reranker.score(query, head.map((c) => rerankText(c.doc, c.chunk)));
      head.forEach((c, i) => (c.rerank = scores[i]));
      head.sort((a, b) => b.rerank! - a.rerank!);
      candidates = [...head, ...candidates.slice(head.length)];
      reranked = true;
    } catch (err) {
      // The details (paths, URLs) go to the log only.
      log.warn('Re-ranking failed, using the hybrid order', err);
      notes.push('Re-ranking failed, so the hits are in hybrid order. See the server log.');
    }
  }

  const results: KnowledgeHit[] = [];
  const perDoc = new Map<number, number>();
  for (const { id, score, chunk, doc, rerank } of candidates) {
    if (results.length >= opts.limit) break;
    // At most three excerpts per document, so a document cannot be reconstructed through many hits.
    const n = perDoc.get(doc.id) ?? 0;
    if (n >= 3) continue;
    perDoc.set(doc.id, n + 1);

    results.push({
      excerpt: makeExcerpt(chunk.text, query, opts.maxExcerptChars),
      source: {
        documentId: doc.id,
        title: doc.title ?? undefined,
        authors: doc.authors ? (JSON.parse(doc.authors) as string[]).slice(0, 6) : undefined,
        year: doc.year ?? undefined,
        doi: doc.doi ?? undefined,
        arxivId: doc.arxiv_id ?? undefined,
        isbn: doc.isbn ?? undefined,
        url: doc.source_url ?? undefined,
        fileName: doc.file_name ?? undefined,
        tags: [],
      },
      location: { section: chunk.section ?? undefined, pages: pagesLabel(chunk), kind: chunk.kind },
      citation: formatCitation(doc, chunk),
      license: {
        license: doc.license ?? undefined,
        status: doc.license_status,
        shareable: doc.license_status === 'open',
        note:
          doc.license_status === 'unknown'
            ? 'License unknown: not free to share. Cite and link to the source instead.'
            : doc.license_status === 'restricted'
              ? 'Restricted license: for private use, do not share the document.'
              : undefined,
      },
      score: {
        fused: Math.round(score.fused * 10000) / 10000,
        keywordRank: score.keywordRank,
        vectorRank: score.vectorRank,
        vectorSimilarity: similarity.get(id),
        rerank: rerank === undefined ? undefined : Math.round(rerank * 1000) / 1000,
      },
    });
  }

  const tagMap = store.tagsFor([...new Set(results.map((r) => r.source.documentId))]);
  for (const r of results) r.source.tags = tagMap.get(r.source.documentId) ?? [];
  const mode = vec.length > 0 && kw.length > 0 ? 'hybrid' : vec.length > 0 ? 'vector' : 'keyword';
  if (results.length === 0) notes.push('No hits in the knowledge base. Use ingest_document to add sources.');
  else if (results.every((r) => r.score.keywordRank === undefined))
    notes.push(
      'None of the hits contain the search terms (common when the question is in another language than the sources). ' +
        'The hits are the semantically closest text and may be only weakly relevant: vector search always returns the closest chunks, ' +
        'even when the knowledge base does not cover the question. Judge relevance from the excerpt.',
    );
  return { query, mode, reranked, results, notes };
}
