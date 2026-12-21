import type { SourceName } from '../config.js';
import { arxivIdFromDoi, isArxivDoi, titleFingerprint } from './ids.js';
import type { Author, MergedPaper, SourceRecord } from './types.js';

/**
 * Priority per field. Crossref is the publisher's own metadata and wins for bibliographic fields;
 * arXiv's abstract is written by the authors and wins for abstracts.
 */
const PRIORITY: Record<'bibliographic' | 'abstract', SourceName[]> = {
  bibliographic: ['crossref', 'openalex', 'semanticscholar', 'arxiv', 'unpaywall'],
  abstract: ['arxiv', 'semanticscholar', 'openalex', 'crossref', 'unpaywall'],
};

class UnionFind {
  private parent: number[];
  constructor(n: number) {
    this.parent = Array.from({ length: n }, (_, i) => i);
  }
  find(i: number): number {
    while (this.parent[i] !== i) {
      this.parent[i] = this.parent[this.parent[i]!]!;
      i = this.parent[i]!;
    }
    return i;
  }
  union(a: number, b: number): void {
    const ra = this.find(a);
    const rb = this.find(b);
    if (ra !== rb) this.parent[rb] = ra;
  }
}

function publisherDoi(r: SourceRecord): string | undefined {
  return r.doi && !isArxivDoi(r.doi) ? r.doi : undefined;
}

function arxivOf(r: SourceRecord): string | undefined {
  return r.arxivId ?? arxivIdFromDoi(r.doi);
}

/**
 * Merges records from several sources into papers.
 *
 * Step 1: records with the same publisher DOI or the same arXiv ID are merged (union-find, so a
 *         Semantic Scholar record with both DOI and arXiv ID ties together Crossref and arXiv hits).
 * Step 2: groups without a publisher DOI are linked by title (+ year ±1) – but only when the link is unambiguous,
 *         so two different DOIs are never merged because of an identical title.
 *
 * `ranks` (optional) is the position each record had in its source's hit list; used for
 * reciprocal rank fusion when the result is sorted.
 */
export function mergeRecords(records: SourceRecord[], ranks?: number[]): MergedPaper[] {
  const uf = new UnionFind(records.length);
  const owner = new Map<string, number>();
  records.forEach((r, i) => {
    const keys: string[] = [];
    const doi = publisherDoi(r);
    if (doi) keys.push(`doi:${doi}`);
    const ax = arxivOf(r);
    if (ax) keys.push(`arxiv:${ax}`);
    if (r.source && r.sourceId) keys.push(`${r.source}:${r.sourceId}`);
    for (const k of keys) {
      const prev = owner.get(k);
      if (prev === undefined) owner.set(k, i);
      else uf.union(prev, i);
    }
  });

  // Step 2: title linking for groups without a publisher DOI.
  const groups = collectGroups(records, uf);
  const groupInfo = [...groups.entries()].map(([root, idx]) => ({
    root,
    hasDoi: idx.some((i) => publisherDoi(records[i]!) !== undefined),
    fps: new Set(idx.map((i) => titleFingerprint(records[i]!.title)).filter((x): x is string => !!x)),
    years: idx.map((i) => records[i]!.year).filter((y): y is number => typeof y === 'number'),
  }));
  const yearsCompatible = (a: number[], b: number[]) =>
    a.length === 0 || b.length === 0 || a.some((x) => b.some((y) => Math.abs(x - y) <= 1));

  for (const g of groupInfo) {
    if (g.hasDoi || g.fps.size === 0) continue;
    const candidates = groupInfo.filter(
      (o) => o.root !== g.root && [...g.fps].some((fp) => o.fps.has(fp)) && yearsCompatible(g.years, o.years),
    );
    const withDoi = candidates.filter((c) => c.hasDoi);
    if (withDoi.length === 1) uf.union(withDoi[0]!.root, g.root);
    else if (withDoi.length === 0) for (const c of candidates) uf.union(c.root, g.root);
    // Several DOI candidates: ambiguous, do not merge.
  }

  const merged: MergedPaper[] = [];
  for (const idx of collectGroups(records, uf).values()) {
    const recs = idx.map((i) => records[i]!);
    const paper = buildMerged(recs);
    if (ranks) paper.rankScore = idx.reduce((s, i) => s + 1 / (60 + (ranks[i] ?? 100)), 0);
    merged.push(paper);
  }
  if (ranks) merged.sort((a, b) => (b.rankScore ?? 0) - (a.rankScore ?? 0));
  return merged;
}

function collectGroups(records: SourceRecord[], uf: UnionFind): Map<number, number[]> {
  const groups = new Map<number, number[]>();
  records.forEach((_, i) => {
    const root = uf.find(i);
    const list = groups.get(root) ?? [];
    list.push(i);
    groups.set(root, list);
  });
  return groups;
}

function pick<T>(recs: SourceRecord[], order: SourceName[], get: (r: SourceRecord) => T | undefined): T | undefined {
  for (const src of order) {
    for (const r of recs) {
      if (r.source !== src) continue;
      const v = get(r);
      if (v !== undefined && v !== null && !(typeof v === 'string' && v.trim() === '')) return v;
    }
  }
  return undefined;
}

export function buildMerged(recs: SourceRecord[]): MergedPaper {
  const order = PRIORITY.bibliographic;
  const doi = pick(recs, order, publisherDoi);
  const arxiv = pick(recs, ['arxiv', 'semanticscholar', 'openalex', 'crossref'], arxivOf);
  const openalex = recs.find((r) => r.source === 'openalex')?.sourceId;
  const s2 = recs.find((r) => r.source === 'semanticscholar')?.sourceId;

  const authors = pick<Author[]>(recs, order, (r) => (r.authors && r.authors.length > 0 ? r.authors : undefined)) ?? [];
  const arxivOnly = recs.every((r) => r.source === 'arxiv' || (!publisherDoi(r) && !r.venue));
  const venue = pick(recs, order, (r) => r.venue) ?? (arxivOnly && arxiv ? 'arXiv (preprint)' : undefined);

  const foundIn = [...new Set(recs.map((r) => r.source))];
  return {
    id: doi ? `doi:${doi}` : arxiv ? `arxiv:${arxiv}` : `${recs[0]!.source}:${recs[0]!.sourceId}`,
    ids: {
      ...(doi ? { doi } : {}),
      ...(arxiv ? { arxiv } : {}),
      ...(openalex ? { openalex } : {}),
      ...(s2 ? { semanticScholar: s2 } : {}),
    },
    title: pick(recs, order, (r) => r.title),
    authors,
    year: pick(recs, order, (r) => r.year),
    publicationDate: pick(recs, order, (r) => r.publicationDate),
    venue,
    type: pick(recs, order, (r) => r.type),
    abstract: pick(recs, PRIORITY.abstract, (r) => r.abstract),
    url: doi ? `https://doi.org/${doi}` : arxiv ? `https://arxiv.org/abs/${arxiv}` : pick(recs, order, (r) => r.url),
    foundIn,
    records: recs,
  };
}

/** Filters on year and venue after merging (the sources support the filters differently). */
export function applyFilters(
  papers: MergedPaper[],
  filters: { yearFrom?: number; yearTo?: number; venue?: string },
  venueAliases: string[] = [],
): MergedPaper[] {
  const needles = filters.venue ? [filters.venue, ...venueAliases].map((v) => v.toLowerCase()) : [];
  return papers.filter((p) => {
    if (filters.yearFrom !== undefined && (p.year === undefined || p.year < filters.yearFrom)) return false;
    if (filters.yearTo !== undefined && (p.year === undefined || p.year > filters.yearTo)) return false;
    if (needles.length > 0) {
      const venues = [p.venue, ...p.records.map((r) => r.venue)].filter((v): v is string => !!v).map((v) => v.toLowerCase());
      if (!venues.some((v) => needles.some((n) => v.includes(n)))) return false;
    }
    return true;
  });
}
