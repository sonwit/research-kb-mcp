import { HttpClient, SourceError } from '../http/httpClient.js';
import { log } from '../logger.js';
import { assertPublicDestination, BlockedAddressError, type Resolver } from './netGuard.js';

/**
 * Known shadow libraries. The server refuses to download from these, whatever the agent asks for.
 * The list is a safety net; the main rule is that only legal sources are used.
 */
const BLOCKED_HOSTS =
  /(^|\.)(sci-hub\.[a-z.]+|scihub\.[a-z.]+|sci-net\.[a-z.]+|libgen\.[a-z.]+|library\.lol|libgen|gen\.lib\.rus\.ec|annas-archive\.[a-z.]+|z-lib\.[a-z.]+|zlibrary\.[a-z.]+|z-library\.[a-z.]+|1lib\.[a-z.]+|b-ok\.[a-z.]+|booksc\.[a-z.]+|singlelogin\.[a-z.]+|libstc\.cc|standard-template-construct\.org)$/i;

export class DownloadRefusedError extends Error {}

/** Recognizes PDF and EPUB from the content, regardless of file name and Content-Type. */
export function sniffMediaType(data: Buffer, fallback: string): string {
  if (data.subarray(0, 5).toString('latin1') === '%PDF-') return 'application/pdf';
  // EPUB: a zip whose first file is "mimetype" containing application/epub+zip (uncompressed, offset 30).
  if (data.subarray(0, 4).toString('latin1') === 'PK\x03\x04' && data.subarray(30, 58).toString('latin1') === 'mimetypeapplication/epub+zip')
    return 'application/epub+zip';
  return fallback;
}

export function assertAllowedUrl(raw: string): URL {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new DownloadRefusedError(`Invalid URL: ${raw}`);
  }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') throw new DownloadRefusedError('Only http(s) URLs are supported.');
  if (u.username || u.password) throw new DownloadRefusedError('URLs with login credentials are not supported.');
  if (BLOCKED_HOSTS.test(u.hostname) || /sci-?hub|libgen|annas-archive/i.test(u.hostname))
    throw new DownloadRefusedError(
      `${u.hostname} is a shadow library. The server only fetches from legal sources (open archives, open access publishers, the user's own files).`,
    );
  return u;
}

type RobotsGroup = { agents: string[]; rules: { allow: boolean; path: string }[]; signals: Record<string, string> };

/** Groups in robots.txt that apply to our agent: its own groups if there are any, otherwise `User-agent: *`. */
function applicableGroups(robotsTxt: string, agent: string): RobotsGroup[] {
  const groups: RobotsGroup[] = [];
  let current: RobotsGroup | undefined;
  let lastWasAgent = false;
  for (const rawLine of robotsTxt.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*/, '').trim();
    if (!line) continue;
    const m = /^([a-z-]+)\s*:\s*(.*)$/i.exec(line);
    if (!m) continue;
    const key = m[1]!.toLowerCase();
    const val = m[2]!.trim();
    if (key === 'user-agent') {
      if (!current || !lastWasAgent) {
        current = { agents: [], rules: [], signals: {} };
        groups.push(current);
      }
      current.agents.push(val.toLowerCase());
      lastWasAgent = true;
      continue;
    }
    lastWasAgent = false;
    if (!current) continue;
    if (key === 'allow' || key === 'disallow') current.rules.push({ allow: key === 'allow', path: val });
    if (key === 'content-signal')
      for (const part of val.split(',')) {
        const [k, v] = part.split('=').map((x) => x.trim().toLowerCase());
        if (k && v) current.signals[k] = v;
      }
  }
  const specific = groups.filter((g) => g.agents.some((a) => a !== '*' && agent.toLowerCase().includes(a)));
  return specific.length > 0 ? specific : groups.filter((g) => g.agents.includes('*'));
}

/** Simple robots.txt parsing: applies `User-agent: *` and our own agent; supports Allow/Disallow prefixes. */
export function isAllowedByRobots(robotsTxt: string, pathAndQuery: string, agent = 'shelf-mcp'): boolean {
  let best: { allow: boolean; len: number } | undefined;
  for (const g of applicableGroups(robotsTxt, agent)) {
    for (const r of g.rules) {
      if (!r.path) continue; // "Disallow:" without a path means allow everything
      const pattern = r.path.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*');
      const re = new RegExp(`^${pattern.endsWith('\\$') ? pattern.slice(0, -2) + '$' : pattern}`);
      if (re.test(pathAndQuery) && (!best || r.path.length > best.len || (r.path.length === best.len && r.allow)))
        best = { allow: r.allow, len: r.path.length };
    }
  }
  return best ? best.allow : true;
}

/**
 * Content-Signal directives (contentsignals.org) for our agent, e.g. `{ search: 'yes', 'ai-train': 'no' }`.
 * The knowledge base builds a search index and gives excerpts to an AI agent, which corresponds to the `search` and `ai-input` uses.
 */
export function robotsContentSignals(robotsTxt: string, agent = 'shelf-mcp'): Record<string, string> {
  return Object.assign({}, ...applicableGroups(robotsTxt, agent).map((g) => g.signals)) as Record<string, string>;
}

export interface DownloadedFile {
  data: Buffer;
  mediaType: string;
  fileName: string;
  finalUrl: string;
}

function fileNameFrom(url: URL, mediaType: string, disposition: string | null): string {
  const m = disposition ? /filename\*?=(?:UTF-8'')?"?([^";]+)"?/i.exec(disposition) : null;
  let name = m?.[1] ? decodeURIComponent(m[1]) : (url.pathname.split('/').filter(Boolean).pop() ?? 'document');
  if (!/\.[a-z0-9]{2,5}$/i.test(name)) {
    if (mediaType.includes('pdf')) name += '.pdf';
    else if (mediaType.includes('html')) name += '.html';
    else if (mediaType.includes('markdown')) name += '.md';
    else if (mediaType === 'application/epub+zip') name += '.epub';
    else if (mediaType.startsWith('text/')) name += '.txt';
  }
  return name.replace(/[^\w.\-]+/g, '_').slice(0, 120);
}

const REDIRECT_STATUS = new Set([301, 302, 303, 307, 308]);
export const MAX_REDIRECTS = 5;

async function checkRobots(http: HttpClient, url: URL): Promise<void> {
  const robotsUrl = `${url.protocol}//${url.host}/robots.txt`;
  try {
    // No automatic redirects: a robots.txt that forwards to a local address must not be followed.
    const robots = await http.getText(robotsUrl, {
      source: 'download',
      allowStatus: [301, 302, 303, 307, 308, 401, 403, 404, 410],
      redirect: 'manual',
      ttlMs: 86_400_000,
    });
    if (robots && !isAllowedByRobots(robots, url.pathname + url.search))
      throw new DownloadRefusedError(`robots.txt on ${url.host} does not allow automated download of ${url.pathname}.`);
    const signals = robots ? robotsContentSignals(robots) : {};
    const denied = ['ai-input', 'search'].filter((k) => signals[k] === 'no');
    if (denied.length > 0)
      throw new DownloadRefusedError(
        `${url.host} does not allow this use (Content-Signal: ${denied.map((k) => `${k}=no`).join(', ')} in robots.txt). ` +
          'The knowledge base builds a search index and gives excerpts to an AI agent, so the document is not fetched from here.',
      );
  } catch (err) {
    if (err instanceof DownloadRefusedError) throw err;
    if (err instanceof SourceError && err.kind === 'blocked') throw new DownloadRefusedError(err.message);
    log.debug(`Could not fetch robots.txt for ${url.host}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * Downloads a document from a legal URL:
 * - refuses shadow libraries and URLs with login credentials,
 * - refuses local and private addresses, also after redirects (see kb/netGuard),
 * - respects robots.txt,
 * - sends no cookies or credentials, and gives up at 401/402/403 (paywalls/logins are not bypassed),
 * - stops at files that are too large and at too many redirects.
 */
export async function downloadDocument(
  http: HttpClient,
  rawUrl: string,
  opts: { maxBytes: number; expectPdf?: boolean; resolve: Resolver; maxRedirects?: number },
): Promise<DownloadedFile> {
  const maxRedirects = opts.maxRedirects ?? MAX_REDIRECTS;
  let url = assertAllowedUrl(rawUrl);
  let res: Response | null = null;

  for (let hop = 0; ; hop++) {
    try {
      await assertPublicDestination(url, opts.resolve);
    } catch (err) {
      if (err instanceof BlockedAddressError) throw new DownloadRefusedError(err.message);
      throw err;
    }
    await checkRobots(http, url);

    try {
      res = await http.request(
        url.toString(),
        { method: 'GET', headers: { Accept: 'application/pdf, application/epub+zip, text/html;q=0.8, */*;q=0.5' } },
        { source: 'download', timeoutMs: 180_000, redirect: 'manual', returnRedirects: true },
      );
    } catch (err) {
      if (err instanceof SourceError && err.kind === 'blocked') throw new DownloadRefusedError(err.message);
      if (err instanceof SourceError && (err.status === 401 || err.status === 402 || err.status === 403))
        throw new DownloadRefusedError(
          `Access denied (HTTP ${err.status}). The document probably requires a login or payment, or the site shows a ` +
            'bot check; the server does not bypass this. ' +
            'Find an open version with find_open_access, or import a legal copy as a local file.',
        );
      throw err;
    }
    if (!res) throw new Error('Empty response when downloading.');
    if (!REDIRECT_STATUS.has(res.status)) break;

    const location = res.headers.get('location');
    void res.body?.cancel().catch(() => undefined);
    if (!location) throw new DownloadRefusedError(`Redirect (HTTP ${res.status}) without Location from ${url.host}.`);
    if (hop >= maxRedirects) throw new DownloadRefusedError(`Too many redirects (more than ${maxRedirects}).`);
    url = assertAllowedUrl(new URL(location, url).toString());
  }

  const declared = Number(res.headers.get('content-length') ?? '0');
  if (declared > opts.maxBytes) {
    void res.body?.cancel().catch(() => undefined);
    throw new DownloadRefusedError(`The file is too large (${Math.round(declared / 1e6)} MB > MAX_DOWNLOAD_MB).`);
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = res.body?.getReader();
  if (reader) {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > opts.maxBytes) {
        void reader.cancel().catch(() => undefined);
        throw new DownloadRefusedError('The file is too large (MAX_DOWNLOAD_MB).');
      }
      chunks.push(value);
    }
  }
  const data = Buffer.concat(chunks);
  const finalUrl = url.toString();
  let mediaType = (res.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase();
  mediaType = sniffMediaType(data, mediaType);
  if (!mediaType) mediaType = 'application/octet-stream';

  if (opts.expectPdf && mediaType !== 'application/pdf') {
    throw new DownloadRefusedError(
      `Expected a PDF, but got ${mediaType} from ${new URL(finalUrl).host}. It may be a login or landing page; ` +
        'the server does not try to get around it.',
    );
  }
  return { data, mediaType, fileName: fileNameFrom(new URL(finalUrl), mediaType, res.headers.get('content-disposition')), finalUrl };
}
