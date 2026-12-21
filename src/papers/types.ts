import type { SourceName } from '../config.js';

export interface Author {
  name: string;
  orcid?: string;
}

/** One OA location as a source reports it. */
export interface OaLocation {
  url: string;
  pdfUrl?: string;
  /** Normalized license, e.g. `cc-by`, `cc-by-nc-nd`, `cc0`, `arxiv-nonexclusive`, `publisher-specific`. */
  license?: string;
  licenseUrl?: string;
  /** publishedVersion | acceptedVersion | submittedVersion */
  version?: string;
  hostType?: 'publisher' | 'repository';
  hostName?: string;
  reportedBy: SourceName;
}

export interface RetractionNotice {
  /** Type of update, e.g. `retraction`, `expression_of_concern`, `correction`. */
  type: string;
  doi?: string;
  date?: string;
  source: SourceName;
}

export interface LinkEvidence {
  url: string;
  kind: 'code' | 'data';
  /** Where the link was found, e.g. "arXiv comment" or "abstract (Semantic Scholar)". */
  foundIn: string;
}

/** One source's view of a paper, normalized. Fields the source does not provide are `undefined`. */
export interface SourceRecord {
  source: SourceName;
  sourceId: string;
  doi?: string;
  arxivId?: string;
  title?: string;
  authors?: Author[];
  year?: number;
  publicationDate?: string;
  venue?: string;
  venueType?: string;
  type?: string;
  abstract?: string;
  url?: string;
  citationCount?: number;
  influentialCitationCount?: number;
  referenceCount?: number;
  countsByYear?: { year: number; count: number }[];
  /** `true`/`false` only when the source states it explicitly. */
  isRetracted?: boolean;
  updates?: RetractionNotice[];
  isOa?: boolean;
  oaStatus?: string;
  oaLocations?: OaLocation[];
  /** The publisher's license for the article (Crossref). Does not by itself mean the article is openly available. */
  publisherLicense?: { url: string; contentVersion?: string };
  links?: LinkEvidence[];
  /** Free text that may contain links to code/data (arXiv comment etc.). */
  comment?: string;
  fieldsOfStudy?: string[];
  /** `partial` when the record only matched part of the query (e.g. arXiv's OR search). Gives a weaker ranking. */
  matchQuality?: 'partial';
}

export interface PaperIds {
  doi?: string;
  arxiv?: string;
  openalex?: string;
  semanticScholar?: string;
}

/** A paper merged from several sources. */
export interface MergedPaper {
  /** Preferred identifier: `doi:…`, `arxiv:…` or `<source>:<id>`. */
  id: string;
  ids: PaperIds;
  title?: string;
  authors: Author[];
  year?: number;
  publicationDate?: string;
  venue?: string;
  type?: string;
  abstract?: string;
  url?: string;
  foundIn: SourceName[];
  records: SourceRecord[];
  /** Ranking in search (reciprocal rank fusion over the sources). Not a measure of quality. */
  rankScore?: number;
}

export interface SearchFilters {
  yearFrom?: number;
  yearTo?: number;
  venue?: string;
}

export interface SourceStatus {
  source: SourceName;
  status: 'ok' | 'error' | 'skipped';
  results?: number;
  message?: string;
}
