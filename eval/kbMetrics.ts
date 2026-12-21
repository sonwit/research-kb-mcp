/**
 * Scoring for the knowledge base retrieval evaluation (`npm run eval:kb`). Pure functions, so the
 * metrics are unit tested (test/kbMetrics.test.ts) and later changes are measured with the same rules.
 */

export interface CorpusEntry {
  /** arXiv ID without version. */
  arxiv: string;
  /** Pinned version, e.g. "v1", so the full text does not change under the evaluation. */
  version: string;
  title: string;
  /** License URL as given by arXiv OAI-PMH when the corpus was put together. */
  license: string;
  licenseCheckedAt: string;
}

export interface ExpectedLocation {
  arxiv: string;
  /**
   * Places in the paper that answer the question. A hit is relevant if it matches one of them: the same section and an
   * overlapping page. List every place that answers the question directly (also in an appendix or supplement).
   */
  locations: { section: string; pages: number[] }[];
}

export interface RetrievalQuestion {
  id: string;
  lang: 'en' | 'no';
  question: string;
  /** Where the answer is. `null` means the corpus does not cover the question. */
  expect: ExpectedLocation | null;
}

export interface RetrievalSpec {
  description?: string;
  corpus: CorpusEntry[];
  questions: RetrievalQuestion[];
}

export interface SearchHit {
  source: { arxivId?: string; title?: string };
  location: { section?: string; pages?: string };
  score: { fused: number; keywordRank?: number; vectorRank?: number; vectorSimilarity?: number; rerank?: number };
}

export interface QuestionResult {
  id: string;
  lang: 'en' | 'no';
  covered: boolean;
  /** 1-based rank of the first relevant hit, or null if none in the returned hits. */
  rank: number | null;
  /** 1-based rank of the first hit from the expected document, or null. */
  docRank: number | null;
  /** Highest cosine similarity among the returned hits (depends on fusion and the per-document cap). */
  bestSimilarity: number | null;
  /**
   * Cosine similarity of the nearest chunk in the whole index (raw vector search, top 1). Independent of fusion and
   * re-ranking, so it is the measure used for a relevance threshold. Set by the runner.
   */
  topVectorSimilarity: number | null;
  /** Cross-encoder score of the top hit, when re-ranking is on (the highest score, since hits are ordered by it). */
  topRerank: number | null;
  /** Number of returned hits that contain at least one search term (keyword rank set). */
  keywordHits: number;
  top1?: { arxivId?: string; section?: string; pages?: string };
}

/** Parses "p. 6" or "pp. 5–6" into an inclusive page range. */
export function parsePages(label: string | undefined): [number, number] | undefined {
  if (!label) return undefined;
  const m = /(\d+)(?:\s*[–-]\s*(\d+))?/.exec(label);
  if (!m) return undefined;
  const a = Number(m[1]);
  const b = m[2] ? Number(m[2]) : a;
  return [Math.min(a, b), Math.max(a, b)];
}

export function sameDocument(hit: SearchHit, expect: ExpectedLocation): boolean {
  return (hit.source.arxivId ?? '').toLowerCase() === expect.arxiv.toLowerCase();
}

const compact = (s: string) => s.toLowerCase().replace(/\s+/g, '');
const NUMBERING = /^(?:\d+(?:\.\d+)*\.?|[a-z]\.?)$/i;

/**
 * Whether the innermost heading of a section path ("5 Optimization › 5.2 Adaptive Control of Gaussians") is the expected
 * section. Leading numbering ("5.2", "3.", "C") is ignored, as are case and whitespace, since parsers often drop spaces
 * in headings ("RELATEDWORK"). Parent headings do not count, so "Implementation" does not match
 * "7 Implementation, Results and Evaluation" or a subsection of it.
 */
export function sectionMatches(sectionPath: string | undefined, expected: string): boolean {
  if (!sectionPath) return false;
  const leaf = sectionPath.split('›').pop()!.trim();
  const want = compact(expected);
  if (!want) return false;
  if (compact(leaf) === want) return true;
  const [first, ...rest] = leaf.split(/\s+/);
  return rest.length > 0 && NUMBERING.test(first!) && compact(rest.join(' ')) === want;
}

/** A hit is relevant when it is from the expected paper, in an expected section and on a page of that section. */
export function isRelevant(hit: SearchHit, expect: ExpectedLocation): boolean {
  if (!sameDocument(hit, expect)) return false;
  const range = parsePages(hit.location.pages);
  if (!range) return false;
  return expect.locations.some(
    (l) => sectionMatches(hit.location.section, l.section) && l.pages.some((p) => p >= range[0] && p <= range[1]),
  );
}

export function scoreQuestion(q: RetrievalQuestion, hits: SearchHit[], topVectorSimilarity: number | null = null): QuestionResult {
  const sims = hits.map((h) => h.score.vectorSimilarity).filter((s): s is number => typeof s === 'number');
  const firstRank = (pred: (h: SearchHit) => boolean) => {
    const i = hits.findIndex(pred);
    return i >= 0 ? i + 1 : null;
  };
  const top = hits[0];
  return {
    id: q.id,
    lang: q.lang,
    covered: q.expect !== null,
    rank: q.expect ? firstRank((h) => isRelevant(h, q.expect!)) : null,
    docRank: q.expect ? firstRank((h) => sameDocument(h, q.expect!)) : null,
    bestSimilarity: sims.length > 0 ? Math.max(...sims) : null,
    topVectorSimilarity,
    topRerank: top?.score.rerank ?? null,
    keywordHits: hits.filter((h) => h.score.keywordRank !== undefined).length,
    top1: top ? { arxivId: top.source.arxivId, section: top.location.section, pages: top.location.pages } : undefined,
  };
}

export interface Aggregate {
  n: number;
  recallAt1: number;
  recallAt5: number;
  /** Mean reciprocal rank over the returned hits (0 when no relevant hit is returned). */
  mrr: number;
  /** Share of questions where the top hit is from the expected paper. */
  docAt1: number;
}

export function aggregate(results: QuestionResult[]): Aggregate {
  const covered = results.filter((r) => r.covered);
  const n = covered.length;
  if (n === 0) return { n: 0, recallAt1: 0, recallAt5: 0, mrr: 0, docAt1: 0 };
  const share = (pred: (r: QuestionResult) => boolean) => covered.filter(pred).length / n;
  return {
    n,
    recallAt1: share((r) => r.rank === 1),
    recallAt5: share((r) => r.rank !== null && r.rank <= 5),
    mrr: covered.reduce((s, r) => s + (r.rank ? 1 / r.rank : 0), 0) / n,
    docAt1: share((r) => r.docRank === 1),
  };
}

export function median(xs: number[]): number | null {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  const m = Math.floor(s.length / 2);
  return s.length % 2 ? s[m]! : (s[m - 1]! + s[m]!) / 2;
}

/**
 * How well a score separates covered from uncovered questions: the number of covered questions whose score is at or
 * below the highest uncovered score. 0 means a threshold exists that keeps every covered question and drops every
 * uncovered one.
 */
export function separation(covered: number[], uncovered: number[]): { overlap: number; maxUncovered: number } | null {
  if (covered.length === 0 || uncovered.length === 0) return null;
  const maxUncovered = Math.max(...uncovered);
  return { overlap: covered.filter((x) => x <= maxUncovered).length, maxUncovered };
}

const f2 = (x: number) => x.toFixed(2);
const f3 = (x: number | null) => (x === null ? '–' : x.toFixed(3));

/** Markdown tables: metrics per language, top vector similarity for covered vs uncovered questions, and uncovered per question. */
export function formatReport(results: QuestionResult[], questions: RetrievalQuestion[]): string {
  const lines: string[] = [];
  lines.push('| Questions | n | recall@1 | recall@5 | MRR | right paper @1 |', '|---|---|---|---|---|---|');
  const groups: [string, QuestionResult[]][] = [
    ['All with coverage', results],
    ['English', results.filter((r) => r.lang === 'en')],
    ['Norwegian', results.filter((r) => r.lang === 'no')],
  ];
  for (const [label, rs] of groups) {
    const a = aggregate(rs);
    if (a.n === 0) continue;
    lines.push(`| ${label} | ${a.n} | ${f2(a.recallAt1)} | ${f2(a.recallAt5)} | ${f2(a.mrr)} | ${f2(a.docAt1)} |`);
  }

  const hasRerank = results.some((r) => r.topRerank !== null);
  const signals: [string, (r: QuestionResult) => number | null][] = [['Top vector similarity', (r) => r.topVectorSimilarity]];
  if (hasRerank) signals.push(['Top re-rank score', (r) => r.topRerank]);
  for (const [name, get] of signals) {
    const values = (rs: QuestionResult[]) => rs.map(get).filter((s): s is number => s !== null);
    const cov = values(results.filter((r) => r.covered));
    const unc = values(results.filter((r) => !r.covered));
    lines.push('', `| ${name} | n | min | median | max |`, '|---|---|---|---|---|');
    for (const [label, xs] of [
      ['With coverage', cov],
      ['Without coverage', unc],
    ] as const)
      if (xs.length > 0)
        lines.push(`| ${label} | ${xs.length} | ${f3(Math.min(...xs))} | ${f3(median(xs))} | ${f3(Math.max(...xs))} |`);
    const s = separation(cov, unc);
    if (s) lines.push('', `${name}: ${s.overlap} of ${cov.length} covered questions are at or below the highest uncovered value (${f3(s.maxUncovered)}).`);
  }

  const uncovered = results.filter((r) => !r.covered);
  if (uncovered.length > 0) {
    const text = new Map(questions.map((q) => [q.id, q.question]));
    const rr = hasRerank ? ' Top re-rank score |' : '';
    lines.push('', `| Without coverage | Question | Top vector similarity |${rr} Hits with search terms |`, `|---|---|---|${hasRerank ? '---|' : ''}---|`);
    for (const r of uncovered)
      lines.push(`| ${r.id} | ${text.get(r.id) ?? ''} | ${f3(r.topVectorSimilarity)} |${hasRerank ? ` ${f3(r.topRerank)} |` : ''} ${r.keywordHits} |`);
  }
  return lines.join('\n');
}
