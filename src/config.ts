import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

/** The project's root folder (where package.json is). */
export const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * Reads `.env` in the project folder if it exists, so keys only need to live in one place.
 * Variables already set in the environment (e.g. by the MCP client) are not overridden.
 */
export function loadDotEnv(file = path.join(PROJECT_ROOT, '.env')): boolean {
  if (!fs.existsSync(file)) return false;
  process.loadEnvFile(file);
  return true;
}

export const ALL_SOURCES = ['openalex', 'semanticscholar', 'crossref', 'unpaywall', 'arxiv'] as const;
export type SourceName = (typeof ALL_SOURCES)[number];

const bool = z
  .string()
  .optional()
  .transform((v) => (v === undefined || v === '' ? undefined : ['1', 'true', 'yes', 'on'].includes(v.toLowerCase())));

const int = (def: number, min = 0, max = Number.MAX_SAFE_INTEGER) =>
  z
    .string()
    .optional()
    .transform((v) => (v === undefined || v === '' ? def : Number.parseInt(v, 10)))
    .pipe(z.number().int().min(min).max(max));

const optStr = z
  .string()
  .optional()
  .transform((v) => (v === undefined || v.trim() === '' ? undefined : v.trim()));

const EnvSchema = z.object({
  KB_DATA_DIR: optStr,
  DOMAIN_PROFILE: optStr,
  DOMAIN_CONFIG_DIR: optStr,
  CONTACT_EMAIL: optStr,
  OPENALEX_API_KEY: optStr,
  SEMANTIC_SCHOLAR_API_KEY: optStr,
  SOURCES_ENABLED: optStr,
  HTTP_TIMEOUT_MS: int(20_000, 1000),
  HTTP_MAX_RETRIES: int(3, 0),
  HTTP_MAX_RETRY_AFTER_S: int(30, 0),
  CACHE_TTL_HOURS: int(24, 0),
  DOCLING_URL: optStr,
  DOCLING_TIMEOUT_S: int(1800, 10),
  DOCLING_FORMULA_ENRICHMENT: bool,
  DOCLING_OCR: bool,
  EMBEDDING_PROVIDER: z.enum(['transformers', 'openai', 'hash', 'none']).optional(),
  EMBEDDING_MODEL: optStr,
  EMBEDDING_BASE_URL: optStr,
  EMBEDDING_API_KEY: optStr,
  RERANK_ENABLED: bool,
  RERANK_MODEL: optStr,
  RERANK_DTYPE: z.enum(['fp32', 'fp16', 'q8', 'int8', 'uint8', 'q4', 'bnb4', 'q4f16']).optional(),
  RERANK_CANDIDATES: int(20, 1, 200),
  RERANK_MAX_LENGTH: int(512, 32),
  IMPORT_ALLOWED_DIRS: optStr,
  MAX_DOWNLOAD_MB: int(50, 1),
  KB_MAX_EXCERPT_CHARS: int(400, 80),
  CHUNK_TARGET_CHARS: int(1200, 200),
  CHUNK_OVERLAP_CHARS: int(150, 0),
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).optional(),
  MCP_TRANSPORT: z.enum(['stdio', 'http']).optional(),
  MCP_HOST: optStr,
  MCP_PORT: int(3335, 1),
  MCP_TOKEN: optStr,
  MCP_ALLOWED_HOSTS: optStr,
  MCP_ALLOWED_ORIGINS: optStr,
});

/**
 * Secrets that can also be read from a file with `<NAME>_FILE`, e.g. Docker/compose secrets in `/run/secrets`.
 * Environment variables show up in `docker inspect` and `/proc/<pid>/environ`. A mounted file does not.
 */
export const FILE_SECRETS = ['MCP_TOKEN', 'OPENALEX_API_KEY', 'SEMANTIC_SCHOLAR_API_KEY', 'EMBEDDING_API_KEY'] as const;

/**
 * Replaces `<NAME>_FILE` with the contents of the file (without the trailing newline). If both `<NAME>` and
 * `<NAME>_FILE` are set, it is ambiguous which one applies, so that is an error. Error messages never show the file's
 * contents.
 */
export function resolveSecretFiles(
  env: NodeJS.ProcessEnv,
  readFile: (file: string) => string = (file) => fs.readFileSync(file, 'utf8'),
): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = { ...env };
  for (const name of FILE_SECRETS) {
    const file = env[`${name}_FILE`]?.trim();
    if (!file) continue;
    if (env[name]?.trim()) throw new Error(`Both ${name} and ${name}_FILE are set. Use only one of them.`);
    let value: string;
    try {
      value = readFile(file);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code ?? 'unknown error';
      throw new Error(`Could not read ${name}_FILE (${file}): ${code}`);
    }
    value = value.trim();
    if (!value) throw new Error(`${name}_FILE (${file}) is empty.`);
    out[name] = value;
    delete out[`${name}_FILE`];
  }
  return out;
}

export interface AppConfig {
  dataDir: string;
  kbDbPath: string;
  cacheDbPath: string;
  filesDir: string;
  modelsDir: string;
  domainProfile: string;
  domainConfigDir: string;
  contactEmail?: string;
  openalexApiKey?: string;
  semanticScholarApiKey?: string;
  sourcesEnabled: SourceName[];
  http: {
    timeoutMs: number;
    maxRetries: number;
    maxRetryAfterS: number;
    cacheTtlHours: number;
    userAgent: string;
  };
  docling: {
    url: string;
    timeoutS: number;
    formulaEnrichment: boolean;
    ocr: boolean;
  };
  embedding: {
    provider: 'transformers' | 'openai' | 'hash' | 'none';
    model: string;
    baseUrl?: string;
    apiKey?: string;
  };
  /** Cross-encoder that re-orders the candidates from hybrid search before the per-document cap and the limit. */
  rerank: {
    enabled: boolean;
    model: string;
    /** ONNX weights to load (transformers.js dtype). */
    dtype: 'fp32' | 'fp16' | 'q8' | 'int8' | 'uint8' | 'q4' | 'bnb4' | 'q4f16';
    /** How many of the best fused hits are re-ranked (never fewer than the search's limit). */
    candidates: number;
    /** Max tokens per (query, passage) pair; longer passages are truncated. */
    maxLength: number;
  };
  importAllowedDirs: string[];
  maxDownloadBytes: number;
  maxExcerptChars: number;
  chunkTargetChars: number;
  chunkOverlapChars: number;
  logLevel: 'debug' | 'info' | 'warn' | 'error';
  server: {
    /** `stdio` (default, for local clients) or `http` (Streamable HTTP, for connectors). */
    transport: 'stdio' | 'http';
    host: string;
    port: number;
    /** Bearer token for HTTP mode. The server refuses to start in HTTP mode without one. */
    token?: string;
    /** Host names accepted in the Host header in addition to localhost/127.0.0.1/::1. */
    allowedHosts: string[];
    /** If set: requests with an Origin header must have one of these. */
    allowedOrigins: string[];
  };
}

export const DEFAULT_EMBEDDING_MODELS: Record<string, string> = {
  transformers: 'Xenova/multilingual-e5-small',
  openai: 'nomic-embed-text',
  hash: 'hash-384',
  none: 'none',
};

/** Chosen from the retrieval eval in docs/evaluation.md. The model publishes no quantized weights under the names transformers.js loads, so fp32. */
export const DEFAULT_RERANK = { enabled: true, model: 'cross-encoder/mmarco-mMiniLMv2-L12-H384-v1', dtype: 'fp32' } as const;

const list = (v: string | undefined): string[] =>
  (v ?? '')
    .split(',')
    .map((x) => x.trim())
    .filter(Boolean);

export function loadConfig(env: NodeJS.ProcessEnv = process.env): AppConfig {
  const parsed = EnvSchema.safeParse(resolveSecretFiles(env));
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new Error(`Invalid configuration in environment variables: ${issues}`);
  }
  const e = parsed.data;
  const dataDir = path.resolve(PROJECT_ROOT, e.KB_DATA_DIR ?? 'data');

  const sourcesEnabled = (e.SOURCES_ENABLED ?? ALL_SOURCES.join(','))
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter((s): s is SourceName => (ALL_SOURCES as readonly string[]).includes(s));

  const provider = e.EMBEDDING_PROVIDER ?? 'transformers';
  const importDirs = (e.IMPORT_ALLOWED_DIRS ?? path.join(dataDir, 'import'))
    .split(',')
    .map((d) => d.trim())
    .filter(Boolean)
    .map((d) => path.resolve(PROJECT_ROOT, d));

  const version = '0.1.0';
  const contact = e.CONTACT_EMAIL ? `; mailto:${e.CONTACT_EMAIL}` : '';

  return {
    dataDir,
    kbDbPath: path.join(dataDir, 'kb.sqlite'),
    cacheDbPath: path.join(dataDir, 'cache.sqlite'),
    filesDir: path.join(dataDir, 'files'),
    modelsDir: path.join(dataDir, 'models'),
    domainProfile: e.DOMAIN_PROFILE ?? 'realtime-rendering',
    domainConfigDir: path.resolve(PROJECT_ROOT, e.DOMAIN_CONFIG_DIR ?? 'config/domains'),
    contactEmail: e.CONTACT_EMAIL,
    openalexApiKey: e.OPENALEX_API_KEY,
    semanticScholarApiKey: e.SEMANTIC_SCHOLAR_API_KEY,
    sourcesEnabled,
    http: {
      timeoutMs: e.HTTP_TIMEOUT_MS,
      maxRetries: e.HTTP_MAX_RETRIES,
      maxRetryAfterS: e.HTTP_MAX_RETRY_AFTER_S,
      cacheTtlHours: e.CACHE_TTL_HOURS,
      userAgent: `shelf-mcp/${version} (+https://github.com/sonwit/research-kb-mcp${contact})`,
    },
    docling: {
      url: (e.DOCLING_URL ?? 'http://localhost:5001').replace(/\/+$/, ''),
      timeoutS: e.DOCLING_TIMEOUT_S,
      formulaEnrichment: e.DOCLING_FORMULA_ENRICHMENT ?? true,
      ocr: e.DOCLING_OCR ?? false,
    },
    embedding: {
      provider,
      model: e.EMBEDDING_MODEL ?? DEFAULT_EMBEDDING_MODELS[provider]!,
      baseUrl: e.EMBEDDING_BASE_URL,
      apiKey: e.EMBEDDING_API_KEY,
    },
    rerank: {
      enabled: e.RERANK_ENABLED ?? DEFAULT_RERANK.enabled,
      model: e.RERANK_MODEL ?? DEFAULT_RERANK.model,
      dtype: e.RERANK_DTYPE ?? DEFAULT_RERANK.dtype,
      candidates: e.RERANK_CANDIDATES,
      maxLength: e.RERANK_MAX_LENGTH,
    },
    importAllowedDirs: importDirs,
    maxDownloadBytes: e.MAX_DOWNLOAD_MB * 1024 * 1024,
    maxExcerptChars: e.KB_MAX_EXCERPT_CHARS,
    chunkTargetChars: e.CHUNK_TARGET_CHARS,
    chunkOverlapChars: e.CHUNK_OVERLAP_CHARS,
    logLevel: e.LOG_LEVEL ?? 'info',
    server: {
      transport: e.MCP_TRANSPORT ?? 'stdio',
      host: e.MCP_HOST ?? '127.0.0.1',
      port: e.MCP_PORT,
      token: e.MCP_TOKEN,
      allowedHosts: list(e.MCP_ALLOWED_HOSTS),
      allowedOrigins: list(e.MCP_ALLOWED_ORIGINS),
    },
  };
}
