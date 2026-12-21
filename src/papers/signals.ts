import type { SourceName } from '../config.js';
import type { LinkEvidence, MergedPaper, RetractionNotice, SourceRecord } from './types.js';

/**
 * Quality signals are shown separately. We deliberately make no combined score:
 * the signals measure different things, coverage varies between sources, and a weighting
 * would give an impression of precision we do not have.
 */
export const CITATION_DISCLAIMER =
  "Citations measure attention, not validity. A high count can be due to criticism, age or the size of the field; " +
  'a low count can be because the work is new or niche. Missing signals mean missing data, not low quality.';

export interface CitationSignal {
  status: 'available' | 'missing';
  /** Number of citations as each source reports it (the sources count differently). */
  bySource: Partial<Record<'openalex' | 'semanticscholar' | 'crossref', number>>;
  note?: string;
}

export interface CitationsPerYearSignal {
  status: 'available' | 'missing';
  /** Average per year since publication: citations / (current year − publication year + 1). */
  averagePerYear?: number;
  basis?: { source: SourceName; citations: number; years: number };
  /** Citations per calendar year from OpenAlex (counts_by_year), when available. */
  byYear?: { year: number; count: number }[];
  note?: string;
}

export interface InfluentialSignal {
  status: 'available' | 'missing';
  value?: number;
  source?: 'semanticscholar';
  note: string;
}

export interface VenueSignal {
  status: 'available' | 'missing';
  venue?: string;
  year?: number;
  type?: string;
  note?: string;
}

export interface RetractionSignal {
  /**
   * - `retracted`: at least one source reports a retraction.
   * - `expression_of_concern`: expression of concern, not retracted.
   * - `no_notice_found`: the sources we checked have no notice. That is not a guarantee.
   * - `unknown`: no source that reports retractions could be checked.
   */
  status: 'retracted' | 'expression_of_concern' | 'no_notice_found' | 'unknown';
  notices: RetractionNotice[];
  checkedSources: SourceName[];
  note?: string;
}

export interface CodeDataSignal {
  /**
   * - `found`: a link to code or data was found in the metadata.
   * - `not_found_in_checked_metadata`: we checked text/metadata without finding links – says little about whether any exist.
   * - `unknown`: no metadata to check.
   */
  status: 'found' | 'not_found_in_checked_metadata' | 'unknown';
  links: LinkEvidence[];
  checked: string[];
  note: string;
}

export interface QualitySignals {
  citations: CitationSignal;
  citationsPerYear: CitationsPerYearSignal;
  influentialCitations: InfluentialSignal;
  venue: VenueSignal;
  retraction: RetractionSignal;
  codeAndData: CodeDataSignal;
  /** Signals that are missing, with the reason. */
  missing: { signal: string; reason: string }[];
  disclaimer: string;
}

const CODE_HOSTS = /(github\.com|gitlab\.com|bitbucket\.org|codeberg\.org|sourceforge\.net|huggingface\.co\/spaces)/i;
const DATA_HOSTS = /(zenodo\.org|figshare\.com|osf\.io|dataverse|huggingface\.co\/datasets|kaggle\.com\/datasets|datadryad\.org|data\.mendeley\.com)/i;
const URL_RE = /https?:\/\/[^\s<>"'(){}\]]+/gi;

/** Finds links to code/data in free text (abstract, arXiv comment). */
export function extractCodeDataLinks(text: string | undefined, foundIn: string): LinkEvidence[] {
  if (!text) return [];
  const out: LinkEvidence[] = [];
  for (const raw of text.match(URL_RE) ?? []) {
    const url = raw.replace(/[.,;:]+$/, '');
    if (CODE_HOSTS.test(url)) out.push({ url, kind: 'code', foundIn });
    else if (DATA_HOSTS.test(url)) out.push({ url, kind: 'data', foundIn });
  }
  return out;
}

const SOURCE_LABEL: Record<SourceName, string> = {
  openalex: 'OpenAlex',
  semanticscholar: 'Semantic Scholar',
  crossref: 'Crossref',
  unpaywall: 'Unpaywall',
  arxiv: 'arXiv',
};

export function computeSignals(
  paper: MergedPaper,
  opts: { now?: Date; failedSources?: SourceName[] } = {},
): QualitySignals {
  const now = opts.now ?? new Date();
  const failed = new Set(opts.failedSources ?? []);
  const recs = paper.records;
  const bySrc = (s: SourceName): SourceRecord | undefined => recs.find((r) => r.source === s);
  const missing: { signal: string; reason: string }[] = [];
  const unavailable = (sources: SourceName[]) => {
    const down = sources.filter((s) => failed.has(s));
    return down.length > 0
      ? `source unavailable: ${down.map((s) => SOURCE_LABEL[s]).join(', ')}`
      : `not provided by ${sources.map((s) => SOURCE_LABEL[s]).join('/')}`;
  };

  // Citations
  const counts: CitationSignal['bySource'] = {};
  for (const s of ['openalex', 'semanticscholar', 'crossref'] as const) {
    const c = bySrc(s)?.citationCount;
    if (typeof c === 'number') counts[s] = c;
  }
  const citations: CitationSignal = {
    status: Object.keys(counts).length > 0 ? 'available' : 'missing',
    bySource: counts,
    note:
      Object.keys(counts).length > 1
        ? 'The sources have different coverage and counting; the numbers are not meant to be added up.'
        : undefined,
  };
  if (citations.status === 'missing')
    missing.push({ signal: 'citations', reason: unavailable(['openalex', 'semanticscholar', 'crossref']) });

  // Citations per year
  const basisSource = (['openalex', 'semanticscholar', 'crossref'] as const).find((s) => counts[s] !== undefined);
  const cpy: CitationsPerYearSignal = { status: 'missing' };
  if (basisSource && paper.year && paper.year <= now.getUTCFullYear()) {
    const years = now.getUTCFullYear() - paper.year + 1;
    const n = counts[basisSource]!;
    cpy.status = 'available';
    cpy.averagePerYear = Math.round((n / years) * 10) / 10;
    cpy.basis = { source: basisSource, citations: n, years };
  }
  const byYear = bySrc('openalex')?.countsByYear;
  if (byYear && byYear.length > 0) {
    cpy.byYear = [...byYear].sort((a, b) => a.year - b.year);
    cpy.status = 'available';
    cpy.note = 'byYear only covers the years OpenAlex reports (typically the last ten years).';
  }
  if (cpy.status === 'missing')
    missing.push({
      signal: 'citationsPerYear',
      reason: !paper.year ? 'publication year missing' : unavailable(['openalex', 'semanticscholar', 'crossref']),
    });

  // Influential citations (Semantic Scholar)
  const infl = bySrc('semanticscholar')?.influentialCitationCount;
  const influentialCitations: InfluentialSignal =
    typeof infl === 'number'
      ? {
          status: 'available',
          value: infl,
          source: 'semanticscholar',
          note: "Semantic Scholar's model for citations where the work has a large impact on the citing paper.",
        }
      : {
          status: 'missing',
          note: 'Only Semantic Scholar provides influential citations.',
        };
  if (influentialCitations.status === 'missing')
    missing.push({ signal: 'influentialCitations', reason: unavailable(['semanticscholar']) });

  // Venue and year
  const venue: VenueSignal = {
    status: paper.venue || paper.year ? 'available' : 'missing',
    venue: paper.venue,
    year: paper.year,
    type: paper.type,
    note:
      paper.venue === 'arXiv (preprint)'
        ? 'Only found as a preprint; not necessarily peer reviewed.'
        : undefined,
  };
  if (!paper.venue) missing.push({ signal: 'venue', reason: 'venue not provided by any source' });

  // Retraction
  const notices: RetractionNotice[] = recs.flatMap((r) => r.updates ?? []).filter((u) => /retract|withdraw|concern/i.test(u.type));
  const checked: SourceName[] = [];
  if (bySrc('crossref')) checked.push('crossref');
  if (bySrc('openalex')?.isRetracted !== undefined) checked.push('openalex');
  const openalexSaysRetracted = bySrc('openalex')?.isRetracted === true;
  if (openalexSaysRetracted && !notices.some((n) => n.source === 'openalex'))
    notices.push({ type: 'retraction', source: 'openalex' });
  let retractionStatus: RetractionSignal['status'] = 'unknown';
  if (notices.some((n) => /retract|withdraw/i.test(n.type))) retractionStatus = 'retracted';
  else if (notices.length > 0) retractionStatus = 'expression_of_concern';
  else if (checked.length > 0) retractionStatus = 'no_notice_found';
  const retraction: RetractionSignal = {
    status: retractionStatus,
    notices,
    checkedSources: checked,
    note:
      retractionStatus === 'no_notice_found'
        ? 'No notice found in the sources that were checked. That is not a guarantee that the paper has not been retracted.'
        : retractionStatus === 'unknown'
          ? paper.ids.doi
            ? 'Could not check: Crossref/OpenAlex did not respond or did not have the record.'
            : 'Could not check: the paper has no publisher DOI (often the case for pure preprints).'
          : undefined,
  };
  if (retractionStatus === 'unknown')
    missing.push({ signal: 'retraction', reason: paper.ids.doi ? unavailable(['crossref', 'openalex']) : 'DOI missing' });

  // Code and data
  const links: LinkEvidence[] = [];
  const checkedTexts: string[] = [];
  for (const r of recs) {
    if (r.links) links.push(...r.links);
    if (r.abstract) {
      checkedTexts.push(`abstract (${SOURCE_LABEL[r.source]})`);
      links.push(...extractCodeDataLinks(r.abstract, `abstract (${SOURCE_LABEL[r.source]})`));
    }
    if (r.comment) {
      checkedTexts.push(`comment (${SOURCE_LABEL[r.source]})`);
      links.push(...extractCodeDataLinks(r.comment, `comment (${SOURCE_LABEL[r.source]})`));
    }
    if (r.source === 'crossref') checkedTexts.push('relations (Crossref)');
  }
  const uniqueLinks = [...new Map(links.map((l) => [l.url.toLowerCase(), l])).values()];
  const codeAndData: CodeDataSignal = {
    status: uniqueLinks.length > 0 ? 'found' : checkedTexts.length > 0 ? 'not_found_in_checked_metadata' : 'unknown',
    links: uniqueLinks,
    checked: [...new Set(checkedTexts)],
    note:
      'Based on links in the metadata (abstract, arXiv comment, Crossref relations). Absence does not mean code/data is missing, ' +
      'and a link does not mean the code is complete or works.',
  };
  if (codeAndData.status === 'unknown') missing.push({ signal: 'codeAndData', reason: 'no metadata to check' });

  return {
    citations,
    citationsPerYear: cpy,
    influentialCitations,
    venue,
    retraction,
    codeAndData,
    missing,
    disclaimer: CITATION_DISCLAIMER,
  };
}
