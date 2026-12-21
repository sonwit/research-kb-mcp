import { normalizeArxivId, normalizeDoi, type ParsedPaperId } from '../papers/ids.js';
import type { OaLocation, SourceRecord } from '../papers/types.js';
import { normalizeLicense } from '../papers/license.js';
import type { CitationDirection, CitationPage, PaperSource, SearchOptions, SourceContext } from './types.js';

const BASE = 'https://api.openalex.org';
const SELECT = [
  'id',
  'doi',
  'display_name',
  'publication_year',
  'publication_date',
  'type',
  'primary_location',
  'locations',
  'authorships',
  'cited_by_count',
  'counts_by_year',
  'open_access',
  'best_oa_location',
  'is_retracted',
  'abstract_inverted_index',
  'referenced_works_count',
].join(',');

/* Minimal typing of the OpenAlex Work object (only the fields we use). */
interface OaSource {
  display_name?: string | null;
  type?: string | null;
}
interface OaLocationRaw {
  is_oa?: boolean;
  landing_page_url?: string | null;
  pdf_url?: string | null;
  license?: string | null;
  version?: string | null;
  source?: OaSource | null;
}
export interface OpenAlexWork {
  id: string;
  doi?: string | null;
  display_name?: string | null;
  title?: string | null;
  publication_year?: number | null;
  publication_date?: string | null;
  type?: string | null;
  primary_location?: OaLocationRaw | null;
  locations?: OaLocationRaw[];
  authorships?: { author?: { display_name?: string; orcid?: string | null } }[];
  cited_by_count?: number;
  counts_by_year?: { year: number; cited_by_count: number }[];
  open_access?: { is_oa?: boolean; oa_status?: string; oa_url?: string | null };
  is_retracted?: boolean;
  abstract_inverted_index?: Record<string, number[]> | null;
  referenced_works?: string[];
  referenced_works_count?: number;
}
interface OaList {
  meta?: { count?: number };
  results: OpenAlexWork[];
}

/** OpenAlex stores abstracts as an inverted index; this rebuilds the text. */
export function reconstructAbstract(index: Record<string, number[]> | null | undefined): string | undefined {
  if (!index) return undefined;
  const words: string[] = [];
  for (const [word, positions] of Object.entries(index)) for (const p of positions) words[p] = word;
  const text = words.filter((w) => w !== undefined).join(' ').trim();
  return text || undefined;
}

export function mapOpenAlexWork(w: OpenAlexWork): SourceRecord {
  const locations: OaLocation[] = [];
  let arxivId: string | undefined;
  for (const loc of w.locations ?? []) {
    const ax = normalizeArxivId(loc.landing_page_url ?? undefined) ?? normalizeArxivId(loc.pdf_url ?? undefined);
    if (ax) arxivId ??= ax;
    if (!loc.is_oa || !(loc.landing_page_url || loc.pdf_url)) continue;
    const lic = normalizeLicense(loc.license);
    locations.push({
      url: (loc.landing_page_url ?? loc.pdf_url)!,
      pdfUrl: loc.pdf_url ?? undefined,
      license: lic.license,
      version: loc.version ?? undefined,
      hostType: loc.source?.type === 'repository' ? 'repository' : loc.source?.type ? 'publisher' : undefined,
      hostName: loc.source?.display_name ?? undefined,
      reportedBy: 'openalex',
    });
  }
  return {
    source: 'openalex',
    sourceId: w.id.replace(/^https?:\/\/openalex\.org\//, ''),
    doi: normalizeDoi(w.doi),
    arxivId,
    title: (w.display_name ?? w.title ?? undefined)?.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim(),
    authors: (w.authorships ?? [])
      .map((a) => ({
        name: a.author?.display_name ?? '',
        orcid: a.author?.orcid?.replace(/^https?:\/\/orcid\.org\//, '') ?? undefined,
      }))
      .filter((a) => a.name),
    year: w.publication_year ?? undefined,
    publicationDate: w.publication_date ?? undefined,
    venue: w.primary_location?.source?.display_name ?? undefined,
    venueType: w.primary_location?.source?.type ?? undefined,
    type: w.type ?? undefined,
    abstract: reconstructAbstract(w.abstract_inverted_index),
    url: w.id,
    citationCount: w.cited_by_count,
    referenceCount: w.referenced_works_count,
    countsByYear: w.counts_by_year?.map((c) => ({ year: c.year, count: c.cited_by_count })),
    isRetracted: typeof w.is_retracted === 'boolean' ? w.is_retracted : undefined,
    isOa: w.open_access?.is_oa,
    oaStatus: w.open_access?.oa_status,
    oaLocations: locations,
  };
}

export class OpenAlexSource implements PaperSource {
  readonly name = 'openalex' as const;
  constructor(private readonly ctx: SourceContext) {}

  private url(pathAndQuery: string, params: Record<string, string | number | undefined> = {}): string {
    const u = new URL(BASE + pathAndQuery);
    for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== '') u.searchParams.set(k, String(v));
    if (this.ctx.config.openalexApiKey) u.searchParams.set('api_key', this.ctx.config.openalexApiKey);
    return u.toString();
  }

  async search(query: string, opts: SearchOptions): Promise<SourceRecord[]> {
    const filters: string[] = [];
    if (opts.yearFrom !== undefined || opts.yearTo !== undefined)
      filters.push(`publication_year:${opts.yearFrom ?? ''}-${opts.yearTo ?? ''}`);
    if (opts.useDomainFilters && opts.domain.openalexFilter) filters.push(opts.domain.openalexFilter);
    const data = await this.ctx.http.getJson<OaList>(
      this.url('/works', {
        search: query,
        per_page: Math.min(opts.limit, 100),
        filter: filters.join(',') || undefined,
        select: SELECT,
      }),
      { source: this.name },
    );
    return (data?.results ?? []).map(mapOpenAlexWork);
  }

  supportsLookup(id: ParsedPaperId): boolean {
    return id.kind === 'doi' || id.kind === 'openalex' || id.kind === 'arxiv';
  }

  private async getWork(id: ParsedPaperId, select?: string): Promise<OpenAlexWork | null> {
    let p: string;
    if (id.kind === 'doi') p = `/works/doi:${id.value}`;
    else if (id.kind === 'arxiv') p = `/works/doi:10.48550/arxiv.${id.value}`;
    else if (id.kind === 'openalex') p = `/works/${id.value}`;
    else return null;
    return this.ctx.http.getJson<OpenAlexWork>(this.url(p, { select }), { source: this.name, allowStatus: [404] });
  }

  async lookup(id: ParsedPaperId): Promise<SourceRecord | null> {
    if (!this.supportsLookup(id)) return null;
    const w = await this.getWork(id, SELECT);
    return w ? mapOpenAlexWork(w) : null;
  }

  async citations(id: ParsedPaperId, direction: CitationDirection, offset: number, limit: number): Promise<CitationPage> {
    const work = await this.getWork(id, 'id,referenced_works,cited_by_count');
    if (!work) return { items: [], offset, limit, total: 0 };
    const wid = work.id.replace(/^https?:\/\/openalex\.org\//, '');
    const perPage = Math.min(limit, 100);

    if (direction === 'citations') {
      // Page-based pagination: offset must be on a page boundary.
      const page = Math.floor(offset / perPage) + 1;
      const data = await this.ctx.http.getJson<OaList>(
        this.url('/works', { filter: `cites:${wid}`, per_page: perPage, page, select: SELECT, sort: 'cited_by_count:desc' }),
        { source: this.name },
      );
      const total = data?.meta?.count ?? work.cited_by_count;
      const start = (page - 1) * perPage;
      const next = start + perPage;
      return {
        items: (data?.results ?? []).map((w) => ({ record: mapOpenAlexWork(w) })),
        offset: start,
        limit: perPage,
        total,
        nextOffset: total !== undefined && next < total ? next : undefined,
      };
    }

    const refs = (work.referenced_works ?? []).map((r) => r.replace(/^https?:\/\/openalex\.org\//, ''));
    const slice = refs.slice(offset, offset + Math.min(limit, 50));
    if (slice.length === 0) return { items: [], offset, limit, total: refs.length };
    const data = await this.ctx.http.getJson<OaList>(
      this.url('/works', { filter: `openalex:${slice.join('|')}`, per_page: slice.length, select: SELECT }),
      { source: this.name },
    );
    const byId = new Map((data?.results ?? []).map((w) => [w.id.replace(/^https?:\/\/openalex\.org\//, ''), w]));
    const next = offset + slice.length;
    return {
      items: slice.flatMap((rid) => {
        const w = byId.get(rid);
        return w ? [{ record: mapOpenAlexWork(w) }] : [];
      }),
      offset,
      limit: slice.length,
      total: refs.length,
      nextOffset: next < refs.length ? next : undefined,
    };
  }
}
