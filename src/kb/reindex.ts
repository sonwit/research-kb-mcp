import { embeddingTexts } from './chunkContext.js';
import type { Embedder } from './embeddings.js';
import type { ChunkRow, KnowledgeStore } from './store.js';

/**
 * Rebuilds the keyword index and the vectors for every chunk from the stored chunk text, with the current chunk
 * context (chunkContext.ts) and embedding model. Needed after a change to either. Parsing and chunking are not
 * repeated, so documents do not have to be fetched again.
 *
 * Each document is embedded in one call, as during ingest, so a rebuilt index gets the same vectors as a fresh ingest.
 * (With the quantized local model, vectors depend slightly on which texts share a batch.) The vectors are computed
 * first and written in one transaction at the end, so a failure leaves the old index untouched.
 */
export async function reindexKnowledgeBase(
  store: KnowledgeStore,
  embedder: Embedder | undefined,
  progress: (done: number, total: number) => void = () => {},
): Promise<{ documents: number; chunks: number }> {
  const byDoc = new Map<number, ChunkRow[]>();
  for (const c of store.allChunks()) {
    const list = byDoc.get(c.document_id) ?? [];
    list.push(c);
    byDoc.set(c.document_id, list);
  }
  const total = [...byDoc.values()].reduce((n, l) => n + l.length, 0);
  if (!embedder) {
    store.replaceIndexes(undefined);
    return { documents: byDoc.size, chunks: total };
  }
  const dim = await embedder.dim();
  const vectors = new Map<number, Float32Array>();
  for (const [docId, chunks] of byDoc) {
    chunks.sort((a, b) => a.ord - b.ord);
    const title = store.getDocument(docId)?.title;
    const vs = await embedder.embedPassages(embeddingTexts(title, chunks));
    if (vs.length !== chunks.length) throw new Error(`The embedder returned ${vs.length} vectors for ${chunks.length} chunks.`);
    chunks.forEach((c, i) => vectors.set(c.id, vs[i]!));
    progress(vectors.size, total);
  }
  store.replaceIndexes(vectors, { id: embedder.id, dim });
  return { documents: byDoc.size, chunks: total };
}
