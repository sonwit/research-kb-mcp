import { log } from '../logger.js';
import type { ResponseCache } from './cache.js';

export type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

export type SourceErrorKind =
  | 'rate_limited'
  | 'http'
  | 'network'
  | 'timeout'
  | 'not_found'
  | 'parse'
  | 'disabled'
  | 'blocked';

/** Error from an external source. Caught per source so one outage does not stop the whole lookup. */
export class SourceError extends Error {
  constructor(
    readonly source: string,
    readonly kind: SourceErrorKind,
    message: string,
    readonly status?: number,
    readonly retryAt?: Date,
  ) {
    super(message);
    this.name = 'SourceError';
  }
}

export interface HostPolicy {
  /** Minimum time between two requests to the same host (ms). */
  minIntervalMs: number;
}

export interface HttpClientOptions {
  fetchImpl?: FetchLike;
  cache?: ResponseCache;
  userAgent: string;
  timeoutMs: number;
  maxRetries: number;
  /** Longest Retry-After we wait for before giving up and marking the source as temporarily unavailable. */
  maxRetryAfterS: number;
  defaultTtlMs: number;
  hostPolicies?: Record<string, HostPolicy>;
  /** Can be overridden in tests to avoid real waiting. */
  sleep?: (ms: number) => Promise<void>;
}

export interface RequestOptions {
  source: string;
  headers?: Record<string, string>;
  /** Set to 0 to skip the cache. */
  ttlMs?: number;
  /** Cache key. The default is the URL without secret parameters. */
  cacheKey?: string;
  /** Status codes to return as `null` instead of throwing (e.g. 404). */
  allowStatus?: number[];
  /** Overrides the default timeout (e.g. for large downloads). */
  timeoutMs?: number;
  /** `manual` when the caller checks every redirect itself (document downloads). Default: `follow`. */
  redirect?: 'follow' | 'manual' | 'error';
  /** Return 3xx responses to the caller instead of treating them as errors (used with `redirect: 'manual'`). */
  returnRedirects?: boolean;
}

const RETRYABLE = new Set([408, 425, 429, 500, 502, 503, 504]);
/** Pause after persistent 429 without (or with a short) Retry-After. */
const RATE_LIMIT_PAUSE_MS = 60_000;
const SECRET_PARAMS = ['api_key', 'apikey', 'key', 'email', 'mailto'];

export function stripSecrets(url: string): string {
  try {
    const u = new URL(url);
    for (const p of SECRET_PARAMS) u.searchParams.delete(p);
    return u.toString();
  } catch {
    return url;
  }
}

/**
 * HTTP client with:
 * - per-host rate limiting (minimum interval between requests),
 * - exponential backoff with jitter, and respect for Retry-After,
 * - SQLite cache for successful responses,
 * - "pausing" a source when it has asked us to wait longer than we want to.
 */
export class HttpClient {
  private readonly fetchImpl: FetchLike;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly hostQueues = new Map<string, Promise<void>>();
  private readonly hostLast = new Map<string, number>();
  private readonly sourceBlockedUntil = new Map<string, number>();

  constructor(private readonly opts: HttpClientOptions) {
    this.fetchImpl = opts.fetchImpl ?? ((input, init) => fetch(input, init));
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  /** Fetches JSON. Returns `null` for status codes in `allowStatus`. */
  async getJson<T>(url: string, ro: RequestOptions): Promise<T | null> {
    const text = await this.getText(url, { ...ro, headers: { Accept: 'application/json', ...ro.headers } });
    if (text === null) return null;
    try {
      return JSON.parse(text) as T;
    } catch {
      throw new SourceError(ro.source, 'parse', `Invalid JSON from ${stripSecrets(url)}`);
    }
  }

  async getText(url: string, ro: RequestOptions): Promise<string | null> {
    const ttl = ro.ttlMs ?? this.opts.defaultTtlMs;
    const key = ro.cacheKey ?? `GET ${stripSecrets(url)}`;
    if (ttl > 0 && this.opts.cache) {
      const hit = this.opts.cache.get(key);
      if (hit !== undefined) {
        log.debug(`cache hit ${key}`);
        return hit === '\u0000NULL' ? null : hit;
      }
    }
    const res = await this.request(url, { method: 'GET', headers: ro.headers }, ro);
    if (res === null) {
      if (ttl > 0 && this.opts.cache) this.opts.cache.set(key, '\u0000NULL', Math.min(ttl, 3_600_000));
      return null;
    }
    const text = await res.text();
    if (ttl > 0 && this.opts.cache) this.opts.cache.set(key, text, ttl);
    return text;
  }

  /** Low level: performs the request with rate limiting and retries. Returns the Response (not read). */
  async request(url: string, init: RequestInit, ro: RequestOptions): Promise<Response | null> {
    const blocked = this.sourceBlockedUntil.get(ro.source);
    if (blocked && blocked > Date.now()) {
      throw new SourceError(
        ro.source,
        'rate_limited',
        `${ro.source} is temporarily paused after rate limiting (until ${new Date(blocked).toISOString()}).`,
        429,
        new Date(blocked),
      );
    }

    const host = new URL(url).host;
    let attempt = 0;
    for (;;) {
      await this.waitForHost(host);
      let res: Response;
      try {
        res = await this.fetchImpl(url, {
          ...init,
          headers: { 'User-Agent': this.opts.userAgent, ...(init.headers as Record<string, string>) },
          signal: AbortSignal.timeout(ro.timeoutMs ?? this.opts.timeoutMs),
          redirect: ro.redirect ?? 'follow',
        });
      } catch (err) {
        // The network guard (kb/netGuard) stopped the connection: do not retry.
        const cause = (err as { cause?: unknown })?.cause;
        if (cause instanceof Error && cause.name === 'BlockedAddressError')
          throw new SourceError(ro.source, 'blocked', cause.message);
        const isTimeout = err instanceof Error && (err.name === 'TimeoutError' || err.name === 'AbortError');
        if (attempt < this.opts.maxRetries) {
          await this.sleep(this.backoffMs(attempt));
          attempt++;
          continue;
        }
        throw new SourceError(
          ro.source,
          isTimeout ? 'timeout' : 'network',
          `${ro.source}: ${isTimeout ? 'timeout' : 'network error'} against ${host} (${err instanceof Error ? err.message : String(err)})`,
        );
      }

      if (res.ok) return res;
      if (ro.returnRedirects && res.status >= 300 && res.status < 400) return res;
      if (ro.allowStatus?.includes(res.status)) {
        void res.body?.cancel().catch(() => undefined);
        return null;
      }

      if (RETRYABLE.has(res.status)) {
        const retryAfterMs = parseRetryAfter(res.headers.get('retry-after'));
        void res.body?.cancel().catch(() => undefined);
        if (retryAfterMs !== undefined && retryAfterMs > this.opts.maxRetryAfterS * 1000) {
          const until = Date.now() + retryAfterMs;
          this.sourceBlockedUntil.set(ro.source, until);
          throw new SourceError(
            ro.source,
            'rate_limited',
            `${ro.source}: rate limit reached (HTTP ${res.status}). The service asks us to wait until ${new Date(until).toISOString()}.`,
            res.status,
            new Date(until),
          );
        }
        if (attempt < this.opts.maxRetries) {
          const wait = Math.max(retryAfterMs ?? 0, this.backoffMs(attempt));
          log.debug(`${ro.source}: HTTP ${res.status}, retrying in ${wait} ms`);
          await this.sleep(wait);
          attempt++;
          continue;
        }
        if (res.status === 429) {
          // Still 429 after all attempts: pause the source for a while instead of continuing to ask.
          const until = Date.now() + Math.max(retryAfterMs ?? 0, RATE_LIMIT_PAUSE_MS);
          this.sourceBlockedUntil.set(ro.source, until);
          throw new SourceError(
            ro.source,
            'rate_limited',
            `${ro.source}: HTTP 429 after ${attempt + 1} attempts; the source is paused until ${new Date(until).toISOString()}.`,
            429,
            new Date(until),
          );
        }
        throw new SourceError(ro.source, 'http', `${ro.source}: HTTP ${res.status} after ${attempt + 1} attempts`, res.status);
      }

      const body = await res.text().catch(() => '');
      throw new SourceError(
        ro.source,
        res.status === 404 ? 'not_found' : 'http',
        `${ro.source}: HTTP ${res.status}${body ? ` – ${body.slice(0, 200)}` : ''}`,
        res.status,
      );
    }
  }

  private backoffMs(attempt: number): number {
    const base = 500 * 2 ** attempt;
    return Math.round(base + Math.random() * base * 0.5);
  }

  /** Serializes requests per host and keeps the minimum interval. */
  private async waitForHost(host: string): Promise<void> {
    const policy = this.opts.hostPolicies?.[host];
    if (!policy || policy.minIntervalMs <= 0) return;
    const prev = this.hostQueues.get(host) ?? Promise.resolve();
    let release!: () => void;
    const mine = new Promise<void>((r) => (release = r));
    this.hostQueues.set(
      host,
      prev.then(() => mine),
    );
    await prev;
    const last = this.hostLast.get(host) ?? 0;
    const wait = last + policy.minIntervalMs - Date.now();
    if (wait > 0) await this.sleep(wait);
    this.hostLast.set(host, Date.now());
    release();
  }
}

export function parseRetryAfter(value: string | null): number | undefined {
  if (!value) return undefined;
  const secs = Number(value);
  if (Number.isFinite(secs)) return Math.max(0, secs * 1000);
  const date = Date.parse(value);
  if (!Number.isNaN(date)) return Math.max(0, date - Date.now());
  return undefined;
}
