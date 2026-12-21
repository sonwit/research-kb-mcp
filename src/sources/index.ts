import type { AppConfig, SourceName } from '../config.js';
import type { HostPolicy } from '../http/httpClient.js';
import { ArxivSource } from './arxiv.js';
import { CrossrefSource } from './crossref.js';
import { OpenAlexSource } from './openalex.js';
import { SemanticScholarSource } from './semanticScholar.js';
import type { PaperSource, SourceContext } from './types.js';
import { UnpaywallSource } from './unpaywall.js';

/**
 * Minimum interval between requests per host, set from the services' documented limits (Nov. 2026):
 * - arXiv API: at most one request every 3 seconds, one connection at a time.
 * - arxiv.org (PDF): robots.txt has Crawl-delay: 15.
 * - Crossref: search/lists 1/s in the public pool, 3/s in the polite pool (with mailto).
 * - Semantic Scholar: 1/s with a key; shared pool without a key.
 * - OpenAlex: 10/s without a key, 30/s with a key (but the daily budget is the real limit).
 */
export function hostPolicies(config: AppConfig): Record<string, HostPolicy> {
  return {
    'export.arxiv.org': { minIntervalMs: 3100 },
    'oaipmh.arxiv.org': { minIntervalMs: 3100 },
    'arxiv.org': { minIntervalMs: 15_000 },
    'api.crossref.org': { minIntervalMs: config.contactEmail ? 400 : 1100 },
    'api.semanticscholar.org': { minIntervalMs: 1100 },
    'api.openalex.org': { minIntervalMs: config.openalexApiKey ? 50 : 120 },
    'api.unpaywall.org': { minIntervalMs: 100 },
    // Europe PMC (PMC full text as JATS). robots.txt for www.ebi.ac.uk has Crawl-Delay: 10.
    'www.ebi.ac.uk': { minIntervalMs: 10_000 },
  };
}

export interface SourceRegistry {
  all: PaperSource[];
  get(name: SourceName): PaperSource | undefined;
  arxiv?: ArxivSource;
}

export function createSources(ctx: SourceContext): SourceRegistry {
  const enabled = new Set(ctx.config.sourcesEnabled);
  const arxiv = enabled.has('arxiv') ? new ArxivSource(ctx) : undefined;
  const candidates: (PaperSource | undefined)[] = [
    enabled.has('openalex') ? new OpenAlexSource(ctx) : undefined,
    enabled.has('semanticscholar') ? new SemanticScholarSource(ctx) : undefined,
    enabled.has('crossref') ? new CrossrefSource(ctx) : undefined,
    enabled.has('unpaywall') ? new UnpaywallSource(ctx) : undefined,
    arxiv,
  ];
  const all = candidates.filter((s): s is PaperSource => s !== undefined);
  return { all, get: (n) => all.find((s) => s.name === n), arxiv };
}
