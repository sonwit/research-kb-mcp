import type { ParsedBlock, ParsedDocument } from '../parsers/types.js';

export interface Chunk {
  ord: number;
  /** Section path, e.g. "3 Method › 3.2 Tile-based rasterizer". */
  section?: string;
  pageStart?: number;
  pageEnd?: number;
  /** `table` for tables (separate chunks), otherwise `text`. */
  kind: 'text' | 'table';
  text: string;
}

export interface ChunkOptions {
  /** Target size in characters (~4 characters per token). */
  targetChars: number;
  /** Overlap between consecutive chunks in the same section. */
  overlapChars: number;
}

const SKIP_SECTIONS = /^(\d+(\.\d+)*\.?\s+)?(references|bibliography|referanser|litteratur|acknowledg(e)?ments?)\b/i;

const ABBREVIATION = /\b(e\.g|i\.e|et al|fig|figs|eq|eqs|sec|ref|refs|vs|cf|approx|no|vol|pp)\.$/i;

/**
 * Splits text into sentences: after . ! ? followed by whitespace and a capital letter/digit/parenthesis,
 * but not after common abbreviations (e.g., i.e., et al., Fig., Eq.). Never loses text.
 */
export function splitSentences(text: string): string[] {
  const out: string[] = [];
  const re = /[.!?]+(?=\s+[A-Z0-9(["$\\]|\s*$)/g;
  let last = 0;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const end = m.index + m[0].length;
    const candidate = text.slice(last, end).trim();
    if (ABBREVIATION.test(candidate)) continue;
    if (candidate) out.push(candidate);
    last = end;
  }
  const rest = text.slice(last).trim();
  if (rest) out.push(rest);
  return out.length > 0 ? out : [text];
}

/** Splits a long text at sentence boundaries, with a hard split as the last resort. */
function splitLong(text: string, max: number): string[] {
  if (text.length <= max) return [text];
  const out: string[] = [];
  let cur = '';
  for (const s of splitSentences(text)) {
    if (s.length > max) {
      if (cur) out.push(cur);
      cur = '';
      for (let i = 0; i < s.length; i += max) out.push(s.slice(i, i + max));
      continue;
    }
    if (cur && cur.length + 1 + s.length > max) {
      out.push(cur);
      cur = s;
    } else cur = cur ? `${cur} ${s}` : s;
  }
  if (cur) out.push(cur);
  return out;
}

/**
 * The tail of a text for overlap: whole sentences from the end as far as they fit,
 * otherwise cut at a word boundary.
 */
function tail(text: string, n: number): string {
  if (n <= 0) return '';
  if (text.length <= n) return text;
  const sentences = splitSentences(text);
  let acc = '';
  for (let i = sentences.length - 1; i >= 0; i--) {
    const next = acc ? `${sentences[i]} ${acc}` : sentences[i]!;
    if (next.length > n) break;
    acc = next;
  }
  if (acc) return acc;
  const slice = text.slice(text.length - n);
  const space = slice.indexOf(' ');
  return space >= 0 ? slice.slice(space + 1) : slice;
}

/**
 * Splits a parsed document into chunks for indexing.
 * - Chunks never cross section boundaries, so every chunk can be cited with its section.
 * - Page numbers (from–to) go with every chunk.
 * - Tables become separate chunks; formulas stay in the text (LaTeX when the parser has it).
 * - Reference lists and acknowledgements are skipped: they pollute search and are covered by get_citations.
 */
export function chunkDocument(doc: ParsedDocument, opts: ChunkOptions): { chunks: Chunk[]; skipped: number } {
  const chunks: Chunk[] = [];
  const headings: { level: number; text: string }[] = [];
  let skipping = false;
  let skipped = 0;

  let buf: string[] = [];
  let bufLen = 0;
  let pages: number[] = [];

  const section = () => (headings.length > 0 ? headings.map((h) => h.text).join(' › ') : undefined);

  const push = (text: string, kind: Chunk['kind'], pg: number[]) => {
    const valid = pg.filter((p) => Number.isFinite(p));
    chunks.push({
      ord: chunks.length,
      section: section(),
      pageStart: valid.length ? Math.min(...valid) : undefined,
      pageEnd: valid.length ? Math.max(...valid) : undefined,
      kind,
      text,
    });
  };

  const flush = (carryOverlap: boolean) => {
    if (bufLen === 0) return;
    const text = buf.join('\n').trim();
    if (text) push(text, 'text', pages);
    if (carryOverlap && opts.overlapChars > 0) {
      const t = tail(text, opts.overlapChars);
      buf = t ? [t] : [];
      bufLen = t.length;
      pages = pages.length ? [pages[pages.length - 1]!] : [];
    } else {
      buf = [];
      bufLen = 0;
      pages = [];
    }
  };

  const add = (block: ParsedBlock) => {
    const pieces = splitLong(block.text, opts.targetChars);
    for (const piece of pieces) {
      if (bufLen > 0 && bufLen + piece.length + 1 > opts.targetChars) flush(true);
      buf.push(piece);
      bufLen += piece.length + 1;
      if (block.page !== undefined) pages.push(block.page);
    }
  };

  for (const block of doc.blocks) {
    if (block.kind === 'heading') {
      flush(false);
      const level = block.level ?? 1;
      while (headings.length > 0 && headings[headings.length - 1]!.level >= level) headings.pop();
      headings.push({ level, text: block.text.trim() });
      skipping = SKIP_SECTIONS.test(block.text.trim());
      continue;
    }
    if (skipping) {
      skipped++;
      continue;
    }
    if (!block.text.trim()) continue;
    if (block.kind === 'table') {
      flush(false);
      const pg = block.page !== undefined ? [block.page] : [];
      for (const part of splitLong(block.text, opts.targetChars * 2)) push(part, 'table', pg);
      continue;
    }
    add(block);
  }
  flush(false);
  // Remove chunks that consist only of overlap (can happen at the end of a section).
  const cleaned = chunks.filter((c, i) => i === 0 || c.text !== chunks[i - 1]!.text.slice(-c.text.length));
  cleaned.forEach((c, i) => (c.ord = i));
  return { chunks: cleaned, skipped };
}
