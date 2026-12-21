import type { AppConfig, SourceName } from '../config.js';
import type { DomainProfile } from '../domain.js';
import type { HttpClient } from '../http/httpClient.js';
import type { ParsedPaperId } from '../papers/ids.js';
import type { SearchFilters, SourceRecord } from '../papers/types.js';

export interface SourceContext {
  http: HttpClient;
  config: AppConfig;
}

export interface SearchOptions extends SearchFilters {
  limit: number;
  /** The domain profile for this search (arXiv categories, fields of study, OpenAlex filter). */
  domain: DomainProfile;
  /** Use the domain profile's filters. */
  useDomainFilters: boolean;
}

export type CitationDirection = 'citations' | 'references';

export interface CitationItem {
  record: SourceRecord;
  /** Only Semantic Scholar provides this. */
  isInfluential?: boolean;
  intents?: string[];
}

export interface CitationPage {
  items: CitationItem[];
  offset: number;
  limit: number;
  /** The next offset, or undefined when there are no more. */
  nextOffset?: number;
  total?: number;
}

/**
 * Common interface for a metadata source. New kinds of source (e.g. talks, blogs, source code)
 * can be added by implementing this interface and registering the source in `sources/index.ts`.
 */
export interface PaperSource {
  readonly name: SourceName;
  /** Returns an explanation if the source is not available (e.g. email missing), otherwise `undefined`. */
  unavailableReason?(): string | undefined;
  search?(query: string, opts: SearchOptions): Promise<SourceRecord[]>;
  /** Looks up one paper. Returns `null` when the source does not know the ID or does not support the ID type. */
  lookup?(id: ParsedPaperId): Promise<SourceRecord | null>;
  supportsLookup?(id: ParsedPaperId): boolean;
  citations?(id: ParsedPaperId, direction: CitationDirection, offset: number, limit: number): Promise<CitationPage>;
  recommendations?(id: ParsedPaperId, limit: number): Promise<SourceRecord[]>;
}
