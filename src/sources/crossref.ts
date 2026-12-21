import { normalizeArxivId, normalizeDoi, type ParsedPaperId } from '../papers/ids.js';
import { extractCodeDataLinks } from '../papers/signals.js';
import type { LinkEvidence, RetractionNotice, SourceRecord } from '../papers/types.js';
import { SourceError } from '../http/httpClient.js';
import type { CitationDirection, CitationPage, PaperSource, SearchOptions, SourceContext } from './types.js';

const BASE = 'https://api.crossref.org';

type DateParts = { 'date-parts'?: (number | null)[][] };
interface CrossrefUpdate {
  DOI?: string;
  type?: string;
  label?: string;
  source?: string;
  updated?: DateParts & { 'date-time'?: string };
}
export interface CrossrefWork {
  DOI: string;
  title?: string[];
  author?: { given?: string; family?: string; name?: string; ORCID?: string }[];
  issued?: DateParts;
  published?: DateParts;
  'container-title'?: string[];
  type?: string;
  abstract?: string;
  URL?: string;
  'is-referenced-by-count'?: number;
  'references-count'?: number;
  license?: { URL: string; 'content-version'?: string; start?: { 'date-time'?: string }; 'delay-in-days'?: number }[];
  'update-to'?: CrossrefUpdate[];
  'updated-by'?: CrossrefUpdate[];
  relation?: Record<string, { 'id-type'?: string; id?: string; 'asserted-by'?: string }[]>;
  reference?: CrossrefReference[];
}

export interface CrossrefReference {
  key?: string;
  DOI?: string;
  'article-title'?: string;
  'volume-title'?: string;
  'journal-title'?: string;
  'series-title'?: string;
  author?: string;
  year?: string;
  unstructured?: string;
}

/**
 * Turns a Crossref reference into an (incomplete) record. The article title is preferred; otherwise the whole
 * unstructured reference text is used (more informative than `volume-title`, which is the book/proceedings title).
 * References with only a DOI get no title; the DOI can be looked up with get_paper.
 */
export function mapCrossrefReference(ref: CrossrefReference, parentDoi: string, index: number): SourceRecord {
  const doi = normalizeDoi(ref.DOI);
  const title = ref['article-title'] ?? ref.unstructured?.slice(0, 300) ?? ref['volume-title'];
  const year = ref.year ? Number.parseInt(ref.year, 10) : undefined;
  return {
    source: 'crossref',
    sourceId: doi ?? `${parentDoi}#ref${index + 1}`,
    doi,
    title: title?.replace(/\s+/g, ' ').trim(),
    authors: ref.author ? [{ name: ref.author }] : [],
    year: Number.isFinite(year) ? year : undefined,
    venue: ref['journal-title'] ?? ref['series-title'],
  };
}

/** Removes JATS/XML tags from Crossref abstracts. */
export function stripJats(s: string | undefined): string | undefined {
  if (!s) return undefined;
  const t = s
    .replace(/<jats:title>[^<]*<\/jats:title>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return t || undefined;
}

function yearOf(d: DateParts | undefined): number | undefined {
  const y = d?.['date-parts']?.[0]?.[0];
  return typeof y === 'number' ? y : undefined;
}

function dateOf(d: DateParts | undefined): string | undefined {
  const p = d?.['date-parts']?.[0];
  if (!p || typeof p[0] !== 'number') return undefined;
  return p
    .filter((x): x is number => typeof x === 'number')
    .map((x, i) => (i === 0 ? String(x) : String(x).padStart(2, '0')))
    .join('-');
}

/** Crossref types that are not standalone works (supplements, peer reviews, journal/series records …). */
const NON_WORK_TYPES = new Set(['component', 'peer-review', 'grant', 'journal', 'journal-issue', 'journal-volume', 'proceedings', 'proceedings-series', 'book-series', 'book-set', 'report-series', 'database']);

export function isStandaloneWork(w: Pick<CrossrefWork, 'type'>): boolean {
  return !w.type || !NON_WORK_TYPES.has(w.type);
}

const CODE_DATA_RELATIONS = ['is-supplemented-by', 'has-related-material', 'is-derived-from', 'references', 'requires'];

export function mapCrossrefWork(w: CrossrefWork): SourceRecord {
  const updates: RetractionNotice[] = (w['updated-by'] ?? []).map((u) => ({
    type: (u.type ?? u.label ?? 'update').toLowerCase(),
    doi: normalizeDoi(u.DOI),
    date: u.updated?.['date-time']?.slice(0, 10) ?? dateOf(u.updated),
    source: 'crossref' as const,
  }));

  let arxivId: string | undefined;
  const links: LinkEvidence[] = [];
  for (const [relType, rels] of Object.entries(w.relation ?? {})) {
    for (const r of rels) {
      if (!r.id) continue;
      if (r['id-type'] === 'arxiv') arxivId ??= normalizeArxivId(r.id);
      if (relType === 'has-preprint') arxivId ??= normalizeArxivId(r.id);
      if (CODE_DATA_RELATIONS.includes(relType)) {
        const asUrl = r['id-type'] === 'doi' ? `https://doi.org/${r.id}` : r.id;
        links.push(...extractCodeDataLinks(asUrl, `relation ${relType} (Crossref)`));
      }
    }
  }

  // The license for the published version (vor) is preferred, otherwise the accepted manuscript (am).
  const lic =
    w.license?.find((l) => l['content-version'] === 'vor') ??
    w.license?.find((l) => l['content-version'] === 'am') ??
    w.license?.[0];

  return {
    source: 'crossref',
    sourceId: w.DOI.toLowerCase(),
    doi: normalizeDoi(w.DOI),
    arxivId,
    title: w.title?.[0]?.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim(),
    authors: (w.author ?? [])
      .map((a) => ({
        name: a.name ?? [a.given, a.family].filter(Boolean).join(' '),
        orcid: a.ORCID?.replace(/^https?:\/\/orcid\.org\//, ''),
      }))
      .filter((a) => a.name),
    year: yearOf(w.issued) ?? yearOf(w.published),
    publicationDate: dateOf(w.issued) ?? dateOf(w.published),
    venue: w['container-title']?.[0],
    type: w.type,
    abstract: stripJats(w.abstract),
    url: w.URL,
    citationCount: w['is-referenced-by-count'],
    referenceCount: w['references-count'],
    updates,
    links,
    // The Crossref license applies to the publisher's version; it does not say the article is openly available.
    oaLocations: [],
    publisherLicense: lic ? { url: lic.URL, contentVersion: lic['content-version'] } : undefined,
  };
}

export class CrossrefSource implements PaperSource {
  readonly name = 'crossref' as const;
  constructor(private readonly ctx: SourceContext) {}

  private url(path: string, params: Record<string, string | number | undefined> = {}): string {
    const u = new URL(BASE + path);
    for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== '') u.searchParams.set(k, String(v));
    if (this.ctx.config.contactEmail) u.searchParams.set('mailto', this.ctx.config.contactEmail);
    return u.toString();
  }

  async search(query: string, opts: SearchOptions): Promise<SourceRecord[]> {
    const filter: string[] = [];
    if (opts.yearFrom !== undefined) filter.push(`from-pub-date:${opts.yearFrom}`);
    if (opts.yearTo !== undefined) filter.push(`until-pub-date:${opts.yearTo}`);
    const data = await this.ctx.http.getJson<{ message?: { items?: CrossrefWork[] } }>(
      this.url('/works', {
        'query.bibliographic': query,
        'query.container-title': opts.venue,
        rows: Math.min(opts.limit, 50),
        filter: filter.join(',') || undefined,
      }),
      { source: this.name },
    );
    return (data?.message?.items ?? []).filter(isStandaloneWork).map(mapCrossrefWork);
  }

  supportsLookup(id: ParsedPaperId): boolean {
    return id.kind === 'doi';
  }

  /**
   * Only references (what the article cites), and only when the publisher has deposited them openly.
   * Crossref does not offer "cited by" without a membership agreement.
   */
  async citations(id: ParsedPaperId, direction: CitationDirection, offset: number, limit: number): Promise<CitationPage> {
    if (direction !== 'references')
      throw new SourceError(this.name, 'disabled', 'Crossref does not offer "cited by" without a membership agreement; references only.');
    if (id.kind !== 'doi') return { items: [], offset, limit };
    const data = await this.ctx.http.getJson<{ message?: CrossrefWork }>(
      this.url(`/works/${encodeURIComponent(id.value)}`),
      { source: this.name, allowStatus: [404] },
    );
    const refs = data?.message?.reference ?? [];
    const slice = refs.slice(offset, offset + limit);
    const next = offset + slice.length;
    return {
      items: slice.map((r, i) => ({ record: mapCrossrefReference(r, id.value, offset + i) })),
      offset,
      limit,
      total: refs.length,
      nextOffset: next < refs.length ? next : undefined,
    };
  }

  async lookup(id: ParsedPaperId): Promise<SourceRecord | null> {
    if (id.kind !== 'doi') return null;
    const data = await this.ctx.http.getJson<{ message?: CrossrefWork }>(
      this.url(`/works/${encodeURIComponent(id.value)}`),
      { source: this.name, allowStatus: [404] },
    );
    return data?.message ? mapCrossrefWork(data.message) : null;
  }
}
