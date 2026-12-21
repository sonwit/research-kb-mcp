/**
 * Context added to chunks before they are embedded and put in the keyword index (context enrichment).
 *
 * - Keyword index: the context path ("Title > 5 Optimization > 5.2 Adaptive Control") in front of the text.
 * - Embeddings: the context path, then the end of the previous chunk, the chunk itself and the start of the next
 *   chunk, when the neighbours are in the same section of the same document.
 *
 * Only the index sees the context. The stored chunk text, and so the excerpts search_knowledge returns, are unchanged.
 * Measured against the retrieval eval in docs/evaluation.md. Changing anything here changes the index: bump
 * CHUNK_CONTEXT, and existing knowledge bases must be rebuilt with `npm run kb:reembed` (`node dist/reindex.js`).
 */

/** Identifies the format below. Stored in the knowledge base, so a stale index can be detected at startup. */
export const CHUNK_CONTEXT = 'path+neighbours200/v1';

/** Characters taken from each neighbouring chunk for the embedding. */
export const NEIGHBOUR_CHARS = 200;

/** The parts of a chunk that matter for its context. */
export interface ContextChunk {
  section?: string | null;
  text: string;
}

/** Separator between the levels of a section path in the chunker. */
const SECTION_SEPARATOR = ' › ';

const sameText = (a: string, b: string) => a.replace(/\s+/g, ' ').toLowerCase() === b.replace(/\s+/g, ' ').toLowerCase();

/**
 * "Title > 5 Optimization > 5.2 Adaptive Control", or '' when there is neither title nor section. A top heading that
 * repeats the title (common in Markdown and some PDFs) is not repeated.
 */
export function contextPath(title: string | null | undefined, section: string | null | undefined): string {
  const t = title?.trim();
  const levels = (section ? section.split(SECTION_SEPARATOR) : []).map((s) => s.trim()).filter(Boolean);
  if (t && levels[0] && sameText(levels[0], t)) levels.shift();
  return [t, ...levels].filter((p): p is string => !!p).join(' > ');
}

/** Text for the keyword index (FTS5 `text` column). */
export function keywordText(title: string | null | undefined, chunk: ContextChunk): string {
  const path = contextPath(title, chunk.section);
  return path ? `${path}\n\n${chunk.text}` : chunk.text;
}

/** The first `n` characters, cut back to a word boundary. */
function head(text: string, n: number): string {
  if (text.length <= n) return text;
  const space = text.lastIndexOf(' ', n);
  return text.slice(0, space > 0 ? space : n);
}

/** The last `n` characters, cut forward to a word boundary. */
function tail(text: string, n: number): string {
  if (text.length <= n) return text;
  const start = text.length - n;
  const space = text.indexOf(' ', start);
  return text.slice(space >= 0 && space < text.length - 1 ? space + 1 : start);
}

/**
 * Texts to embed for all chunks of one document, in chunk order (the same order as `chunks`).
 * Neighbours are only used within the same section, so the context never crosses a heading.
 */
export function embeddingTexts(title: string | null | undefined, chunks: readonly ContextChunk[]): string[] {
  const sameSection = (a: ContextChunk | undefined, b: ContextChunk) => !!a && (a.section ?? null) === (b.section ?? null);
  return chunks.map((c, i) => {
    const prev = chunks[i - 1];
    const next = chunks[i + 1];
    const body = [
      sameSection(prev, c) ? tail(prev!.text, NEIGHBOUR_CHARS) : '',
      c.text,
      sameSection(next, c) ? head(next!.text, NEIGHBOUR_CHARS) : '',
    ]
      .filter(Boolean)
      .join('\n');
    const path = contextPath(title, c.section);
    return path ? `${path}\n\n${body}` : body;
  });
}
