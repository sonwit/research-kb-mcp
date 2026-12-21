import { normalizeArxivId, normalizeDoi, type ParsedPaperId } from '../papers/ids.js';
import { normalizeLicense } from '../papers/license.js';
import type { SourceRecord } from '../papers/types.js';
import type { CitationDirection, CitationPage, PaperSource, SearchOptions, SourceContext } from './types.js';

const GRAPH = 'https://api.semanticscholar.org/graph/v1';
const RECS = 'https://api.semanticscholar.org/recommendations/v1';

export const S2_FIELDS = [
  'paperId',
  'externalIds',
  'title',
  'abstract',
  'venue',
  'publicationVenue',
  'journal',
  'year',
  'publicationDate',
  'publicationTypes',
  'authors',
  'citationCount',
  'influentialCitationCount',
  'referenceCount',
  'isOpenAccess',
  'openAccessPdf',
  'fieldsOfStudy',
].join(',');

// Fields that are valid in nested citingPaper/citedPaper objects.
const S2_NESTED_FIELDS = [
  'paperId',
  'externalIds',
  'title',
  'venue',
  'year',
  'authors',
  'citationCount',
  'influentialCitationCount',
  'isOpenAccess',
].join(',');

export interface S2Paper {
  paperId: string;
  externalIds?: Record<string, string | number> | null;
  title?: string | null;
  abstract?: string | null;
  venue?: string | null;
  publicationVenue?: { name?: string; type?: string } | null;
  journal?: { name?: string } | null;
  year?: number | null;
  publicationDate?: string | null;
  publicationTypes?: string[] | null;
  authors?: { name?: string }[];
  citationCount?: number | null;
  influentialCitationCount?: number | null;
  referenceCount?: number | null;
  isOpenAccess?: boolean | null;
  openAccessPdf?: { url?: string | null; status?: string | null; license?: string | null } | null;
  fieldsOfStudy?: string[] | null;
}

export function mapS2Paper(p: S2Paper): SourceRecord {
  const ext = p.externalIds ?? {};
  const pdf = p.openAccessPdf;
  const lic = normalizeLicense(pdf?.license ?? undefined);
  return {
    source: 'semanticscholar',
    sourceId: p.paperId,
    doi: normalizeDoi(ext.DOI !== undefined ? String(ext.DOI) : undefined),
    arxivId: normalizeArxivId(ext.ArXiv !== undefined ? String(ext.ArXiv) : undefined),
    title: p.title ?? undefined,
    authors: (p.authors ?? []).map((a) => ({ name: a.name ?? '' })).filter((a) => a.name),
    year: p.year ?? undefined,
    publicationDate: p.publicationDate ?? undefined,
    venue: p.publicationVenue?.name || p.venue || p.journal?.name || undefined,
    venueType: p.publicationVenue?.type ?? undefined,
    type: p.publicationTypes?.[0],
    abstract: p.abstract ?? undefined,
    url: `https://www.semanticscholar.org/paper/${p.paperId}`,
    citationCount: p.citationCount ?? undefined,
    influentialCitationCount: p.influentialCitationCount ?? undefined,
    referenceCount: p.referenceCount ?? undefined,
    isOa: p.isOpenAccess ?? undefined,
    oaStatus: pdf?.status?.toLowerCase() ?? undefined,
    oaLocations: pdf?.url
      ? [{ url: pdf.url, pdfUrl: pdf.url, license: lic.license, reportedBy: 'semanticscholar' }]
      : [],
    fieldsOfStudy: p.fieldsOfStudy ?? undefined,
  };
}

export function s2IdFor(id: ParsedPaperId): string | undefined {
  switch (id.kind) {
    case 'doi':
      return `DOI:${id.value}`;
    case 'arxiv':
      return `ARXIV:${id.value}`;
    case 'semanticscholar':
      return id.value;
    default:
      return undefined;
  }
}

export class SemanticScholarSource implements PaperSource {
  readonly name = 'semanticscholar' as const;
  constructor(private readonly ctx: SourceContext) {}

  private headers(): Record<string, string> {
    const key = this.ctx.config.semanticScholarApiKey;
    return key ? { 'x-api-key': key } : {};
  }

  private url(base: string, path: string, params: Record<string, string | number | undefined> = {}): string {
    const u = new URL(base + path);
    for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== '') u.searchParams.set(k, String(v));
    return u.toString();
  }

  async search(query: string, opts: SearchOptions): Promise<SourceRecord[]> {
    const year =
      opts.yearFrom !== undefined || opts.yearTo !== undefined ? `${opts.yearFrom ?? ''}-${opts.yearTo ?? ''}` : undefined;
    const fos =
      opts.useDomainFilters && opts.domain.semanticScholarFieldsOfStudy.length > 0
        ? opts.domain.semanticScholarFieldsOfStudy.join(',')
        : undefined;
    const data = await this.ctx.http.getJson<{ data?: S2Paper[] }>(
      this.url(GRAPH, '/paper/search', {
        query,
        limit: Math.min(opts.limit, 100),
        fields: S2_FIELDS,
        year,
        fieldsOfStudy: fos,
      }),
      { source: this.name, headers: this.headers() },
    );
    return (data?.data ?? []).map(mapS2Paper);
  }

  supportsLookup(id: ParsedPaperId): boolean {
    return s2IdFor(id) !== undefined;
  }

  async lookup(id: ParsedPaperId): Promise<SourceRecord | null> {
    const sid = s2IdFor(id);
    if (!sid) return null;
    const p = await this.ctx.http.getJson<S2Paper>(
      this.url(GRAPH, `/paper/${encodeURIComponent(sid)}`, { fields: S2_FIELDS }),
      { source: this.name, headers: this.headers(), allowStatus: [404] },
    );
    return p ? mapS2Paper(p) : null;
  }

  async citations(id: ParsedPaperId, direction: CitationDirection, offset: number, limit: number): Promise<CitationPage> {
    const sid = s2IdFor(id);
    if (!sid) return { items: [], offset, limit };
    const lim = Math.min(limit, 1000);
    const data = await this.ctx.http.getJson<{
      offset?: number;
      next?: number;
      data?: { isInfluential?: boolean; intents?: string[]; citingPaper?: S2Paper; citedPaper?: S2Paper }[];
    }>(
      this.url(GRAPH, `/paper/${encodeURIComponent(sid)}/${direction}`, {
        fields: `isInfluential,intents,${S2_NESTED_FIELDS}`,
        offset,
        limit: lim,
      }),
      { source: this.name, headers: this.headers(), allowStatus: [404] },
    );
    if (!data) return { items: [], offset, limit: lim, total: 0 };
    const items = (data.data ?? []).flatMap((d) => {
      const p = direction === 'citations' ? d.citingPaper : d.citedPaper;
      if (!p || !p.paperId) return [];
      return [{ record: mapS2Paper(p), isInfluential: d.isInfluential, intents: d.intents ?? undefined }];
    });
    return { items, offset, limit: lim, nextOffset: data.next ?? undefined };
  }

  async recommendations(id: ParsedPaperId, limit: number): Promise<SourceRecord[]> {
    const sid = s2IdFor(id);
    if (!sid) return [];
    const data = await this.ctx.http.getJson<{ recommendedPapers?: S2Paper[] }>(
      this.url(RECS, `/papers/forpaper/${encodeURIComponent(sid)}`, {
        limit: Math.min(limit, 100),
        fields: S2_NESTED_FIELDS,
        from: 'all-cs',
      }),
      { source: this.name, headers: this.headers(), allowStatus: [404] },
    );
    return (data?.recommendedPapers ?? []).map(mapS2Paper);
  }
}
