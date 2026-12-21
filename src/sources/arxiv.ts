import { XMLParser } from 'fast-xml-parser';
import { normalizeArxivId, normalizeDoi, type ParsedPaperId } from '../papers/ids.js';
import { normalizeLicense } from '../papers/license.js';
import { SourceError } from '../http/httpClient.js';
import type { SourceRecord } from '../papers/types.js';
import type { PaperSource, SearchOptions, SourceContext } from './types.js';

const API = 'https://export.arxiv.org/api/query';
const OAI = 'https://oaipmh.arxiv.org/oai';

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: '@_',
  removeNSPrefix: true,
  isArray: (name) => ['entry', 'author', 'link', 'category'].includes(name),
  textNodeName: '#text',
  // Keep IDs as text (2308.04090 would otherwise become the number 2308.0409).
  parseTagValue: false,
});

type Text = string | { '#text'?: string };
const text = (v: Text | undefined): string | undefined => {
  const s = typeof v === 'string' ? v : v?.['#text'];
  return s ? s.replace(/\s+/g, ' ').trim() : undefined;
};

interface AtomEntry {
  id?: Text;
  title?: Text;
  summary?: Text;
  published?: Text;
  author?: { name?: Text }[];
  link?: { '@_href'?: string; '@_title'?: string; '@_type'?: string; '@_rel'?: string }[];
  doi?: Text;
  journal_ref?: Text;
  comment?: Text;
  category?: { '@_term'?: string }[];
}

export function parseArxivAtom(xml: string): SourceRecord[] {
  const doc = parser.parse(xml) as { feed?: { entry?: AtomEntry[] } };
  const entries = doc.feed?.entry ?? [];
  return entries.flatMap((e): SourceRecord[] => {
    const idUrl = text(e.id);
    const arxivId = normalizeArxivId(idUrl);
    // arXiv returns an "Error" entry for invalid queries.
    if (!arxivId) return [];
    const published = text(e.published);
    const pdf = e.link?.find((l) => l['@_title'] === 'pdf')?.['@_href'] ?? `https://arxiv.org/pdf/${arxivId}`;
    const journalRef = text(e.journal_ref);
    return [
      {
        source: 'arxiv',
        sourceId: arxivId,
        arxivId,
        doi: normalizeDoi(text(e.doi)),
        title: text(e.title),
        authors: (e.author ?? []).map((a) => ({ name: text(a.name) ?? '' })).filter((a) => a.name),
        year: published ? Number.parseInt(published.slice(0, 4), 10) : undefined,
        publicationDate: published?.slice(0, 10),
        venue: journalRef,
        type: 'preprint',
        abstract: text(e.summary),
        url: `https://arxiv.org/abs/${arxivId}`,
        comment: text(e.comment),
        fieldsOfStudy: (e.category ?? []).map((c) => c['@_term']).filter((c): c is string => !!c),
        isOa: true,
        oaStatus: 'green',
        oaLocations: [
          {
            url: `https://arxiv.org/abs/${arxivId}`,
            pdfUrl: pdf.replace(/^http:/, 'https:'),
            version: 'submittedVersion',
            hostType: 'repository',
            hostName: 'arXiv',
            reportedBy: 'arxiv',
          },
        ],
      },
    ];
  });
}

/** Fetches the license URL from OAI-PMH (the arXiv format). The Atom API does not provide the license. */
export function parseArxivOaiLicense(xml: string): string | undefined {
  const m = /<license>\s*([^<\s]+)\s*<\/license>/i.exec(xml);
  return m?.[1];
}

/**
 * Builds the arXiv search string. `and`: all terms must be present (precise). `or`: at least one term, ranked by relevance
 * (used as a fallback when AND gives too few hits). Domain filters become `cat:` terms, years become `submittedDate`.
 */
export function buildArxivQuery(
  query: string,
  opts: Pick<SearchOptions, 'yearFrom' | 'yearTo'>,
  categories: string[],
  mode: 'and' | 'or' = 'and',
): string {
  const terms = query
    .replace(/[():"]/g, ' ')
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length > 1 && !/^(and|or|not|andnot|the|of|for|in|on|a|an|with|to|how|what)$/i.test(t))
    .slice(0, 8);
  if (terms.length === 0) return '';
  const termPart =
    mode === 'and' || terms.length === 1
      ? terms.map((t) => `all:${t}`).join(' AND ')
      : `(${terms.map((t) => `all:${t}`).join(' OR ')})`;
  const parts = [termPart];
  if (categories.length > 0) parts.push(`(${categories.map((c) => `cat:${c}`).join(' OR ')})`);
  if (opts.yearFrom !== undefined || opts.yearTo !== undefined) {
    const from = `${opts.yearFrom ?? 1991}01010000`;
    const to = `${opts.yearTo ?? 9999}12312359`;
    parts.push(`submittedDate:[${from} TO ${to}]`);
  }
  return parts.join(' AND ');
}

export class ArxivSource implements PaperSource {
  readonly name = 'arxiv' as const;
  constructor(private readonly ctx: SourceContext) {}

  async search(query: string, opts: SearchOptions): Promise<SourceRecord[]> {
    const cats = opts.useDomainFilters ? opts.domain.arxivCategories : [];
    const max = Math.min(opts.limit, 50);
    const strict = await this.query(buildArxivQuery(query, opts, cats, 'and'), max);
    // AND of many terms often gives zero hits; supplement with a relevance-ranked OR search (within the domain categories).
    if (strict.length >= Math.min(3, max)) return strict;
    const loose = await this.query(buildArxivQuery(query, opts, cats, 'or'), max);
    const seen = new Set(strict.map((r) => r.arxivId));
    const partial = loose.filter((r) => !seen.has(r.arxivId)).map((r) => ({ ...r, matchQuality: 'partial' as const }));
    return [...strict, ...partial].slice(0, max);
  }

  private async query(q: string, max: number): Promise<SourceRecord[]> {
    if (!q) return [];
    const u = new URL(API);
    u.searchParams.set('search_query', q);
    u.searchParams.set('start', '0');
    u.searchParams.set('max_results', String(max));
    u.searchParams.set('sortBy', 'relevance');
    const xml = await this.ctx.http.getText(u.toString(), { source: this.name });
    return xml ? parseArxivAtom(xml) : [];
  }

  supportsLookup(id: ParsedPaperId): boolean {
    return id.kind === 'arxiv';
  }

  async lookup(id: ParsedPaperId): Promise<SourceRecord | null> {
    if (id.kind !== 'arxiv') return null;
    const u = new URL(API);
    u.searchParams.set('id_list', id.value);
    const xml = await this.ctx.http.getText(u.toString(), { source: this.name });
    if (!xml) return null;
    const rec = parseArxivAtom(xml).find((r) => r.arxivId === id.value) ?? null;
    if (rec) {
      const lic = await this.license(id.value).catch(() => undefined);
      if (lic && rec.oaLocations?.[0]) {
        const n = normalizeLicense(lic);
        rec.oaLocations[0].license = n.license;
        rec.oaLocations[0].licenseUrl = lic;
      }
    }
    return rec;
  }

  /** License URL for an arXiv paper, via OAI-PMH. */
  async license(arxivId: string): Promise<string | undefined> {
    const id = normalizeArxivId(arxivId);
    if (!id) throw new SourceError(this.name, 'parse', `Invalid arXiv ID: ${arxivId}`);
    const u = new URL(OAI);
    u.searchParams.set('verb', 'GetRecord');
    u.searchParams.set('identifier', `oai:arXiv.org:${id}`);
    u.searchParams.set('metadataPrefix', 'arXiv');
    const xml = await this.ctx.http.getText(u.toString(), { source: this.name, ttlMs: 7 * 24 * 3_600_000 });
    return xml ? parseArxivOaiLicense(xml) : undefined;
  }
}
