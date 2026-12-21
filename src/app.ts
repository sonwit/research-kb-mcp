import type { AppConfig } from './config.js';
import { DomainRegistry, loadDomainRegistry, type DomainProfile } from './domain.js';
import { log, setLogLevel } from './logger.js';
import { MemoryResponseCache, SqliteResponseCache, type ResponseCache } from './http/cache.js';
import { HttpClient, type FetchLike } from './http/httpClient.js';
import { createEmbedder, type Embedder } from './kb/embeddings.js';
import { IngestError, Ingestor } from './kb/ingest.js';
import { IngestJobQueue } from './kb/ingestJobs.js';
import { createGuardedFetch, systemResolver, type Resolver } from './kb/netGuard.js';
import { createReranker, type Reranker } from './kb/rerank.js';
import { KnowledgeStore } from './kb/store.js';
import { PaperService } from './papers/service.js';
import { DoclingParser } from './parsers/docling.js';
import { EpubParser } from './parsers/epub.js';
import { JatsParser } from './parsers/jats.js';
import { TextParser } from './parsers/text.js';
import { EuropePmcClient } from './sources/europepmc.js';
import type { DocumentParser } from './parsers/types.js';
import { createSources, hostPolicies, type SourceRegistry } from './sources/index.js';

export interface App {
  config: AppConfig;
  /** The default profile (DOMAIN_PROFILE). */
  domain: DomainProfile;
  /** All profiles in DOMAIN_CONFIG_DIR, selectable per search. */
  domains: DomainRegistry;
  http: HttpClient;
  /** Separate client for document downloads: IP pinning against local/private addresses and manual redirects. */
  downloadHttp: HttpClient;
  resolver: Resolver;
  sources: SourceRegistry;
  papers: PaperService;
  store: KnowledgeStore;
  embedder?: Embedder;
  /** Cross-encoder for search_knowledge; undefined when RERANK_ENABLED=false. */
  reranker?: Reranker;
  parsers: DocumentParser[];
  ingestor: Ingestor;
  /** Background ingestion, shared by every MCP request (HTTP mode creates one server per request). */
  ingestJobs: IngestJobQueue;
  close(): void;
}

export interface AppOverrides {
  fetchImpl?: FetchLike;
  cache?: ResponseCache;
  embedder?: Embedder | null;
  reranker?: Reranker | null;
  parsers?: DocumentParser[];
  domain?: DomainProfile;
  sleep?: (ms: number) => Promise<void>;
  /** DNS lookups for the network guard. The tests use a fake resolver. */
  resolver?: Resolver;
}

/** Wires all the parts together. The tests use overrides to run without a network. */
export function createApp(config: AppConfig, o: AppOverrides = {}): App {
  setLogLevel(config.logLevel);
  const domains = o.domain
    ? new DomainRegistry([o.domain], o.domain.id)
    : loadDomainRegistry(config.domainConfigDir, config.domainProfile);
  const domain = domains.default;
  const cache =
    o.cache ?? (config.http.cacheTtlHours > 0 ? new SqliteResponseCache(config.cacheDbPath) : new MemoryResponseCache());
  const httpOptions = {
    cache,
    userAgent: config.http.userAgent,
    timeoutMs: config.http.timeoutMs,
    maxRetries: config.http.maxRetries,
    maxRetryAfterS: config.http.maxRetryAfterS,
    defaultTtlMs: config.http.cacheTtlHours * 3_600_000,
    hostPolicies: hostPolicies(config),
    sleep: o.sleep,
  };
  // API calls go to fixed hosts we have chosen ourselves. Documents are fetched from URLs in tool input and API
  // responses, and therefore go through the network guard.
  const http = new HttpClient({ ...httpOptions, fetchImpl: o.fetchImpl });
  const resolver = o.resolver ?? systemResolver;
  const downloadHttp = new HttpClient({ ...httpOptions, fetchImpl: o.fetchImpl ?? createGuardedFetch(resolver) });
  const sources = createSources({ http, config });
  const papers = new PaperService(sources, domains);
  const store = new KnowledgeStore(config.kbDbPath);
  const embedder = o.embedder === null ? undefined : (o.embedder ?? createEmbedder(config));
  const reranker = o.reranker === null ? undefined : (o.reranker ?? createReranker(config));
  const parsers = o.parsers ?? [
    new TextParser(),
    new JatsParser(),
    new EpubParser(),
    new DoclingParser({
      url: config.docling.url,
      timeoutS: config.docling.timeoutS,
      formulaEnrichment: config.docling.formulaEnrichment,
      ocr: config.docling.ocr,
      fetchImpl: o.fetchImpl,
    }),
  ];
  const europePmc = new EuropePmcClient(http);
  const ingestor = new Ingestor({ config, store, downloadHttp, resolver, papers, europePmc, parsers, embedder });
  const ingestJobs = new IngestJobQueue((input, progress) => ingestor.ingest(input, progress), {
    describeError: (err) => {
      // Known user errors are shown as they are; anything else is logged and reported briefly, like other tools.
      if (err instanceof IngestError) return err.message;
      log.error('Ingest job failed', err);
      return `ingest_document failed: ${err instanceof Error ? err.message : String(err)}`;
    },
  });
  return {
    config,
    domain,
    domains,
    http,
    downloadHttp,
    resolver,
    sources,
    papers,
    store,
    embedder,
    reranker,
    parsers,
    ingestor,
    ingestJobs,
    close() {
      store.close();
      cache.close();
    },
  };
}
