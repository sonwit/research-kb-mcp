/**
 * Recognizes bot checks, JavaScript challenges and empty landing pages, so they are not indexed as if they
 * were the document (example from production: "Checking your browser before accessing pmc.ncbi.nlm.nih.gov …" was
 * stored as one chunk with status indexed). The server does not try to get around such checks.
 */

/** Strong signs: pages that are almost always a challenge and not content. */
const STRONG: [RegExp, string][] = [
  [/checking (if the site connection is secure|your browser)/i, 'Checking your browser'],
  [/<title>\s*just a moment/i, 'Just a moment'],
  [/attention required!?\s*\|\s*cloudflare/i, 'Cloudflare: Attention required'],
  [/cf-chl-|challenge-platform|cf_chl_opt|__cf_chl/i, 'Cloudflare challenge'],
  [/making sure you(?:'|’)?re not a bot/i, 'Anubis: Making sure you’re not a bot'],
  [/\banubis\b[\s\S]{0,400}proof[- ]of[- ]work|proof[- ]of[- ]work[\s\S]{0,400}\banubis\b/i, 'Anubis proof-of-work'],
  [/verify(?:ing)? (?:that )?you are (?:a )?human/i, 'Verify you are human'],
  [/ddos protection by|ddos-guard/i, 'DDoS protection'],
  [/px-captcha|perimeterx/i, 'PerimeterX'],
  [/request unsuccessful\.\s*incapsula/i, 'Incapsula'],
  [/are you a robot\??/i, 'Are you a robot'],
];

/** Weak signs: can appear on normal pages, so they only count when the page has little text. */
const WEAK: [RegExp, string][] = [
  [/<meta[^>]+http-equiv=["']?refresh/i, 'meta refresh'],
  [/click here if you are not (?:automatically )?redirected/i, 'Click here if you are not redirected'],
  [/(please )?enable (javascript|cookies)( and cookies)? to continue/i, 'Enable JavaScript'],
  [/you need to enable javascript/i, 'Enable JavaScript'],
  [/\bcaptcha\b/i, 'captcha'],
  [/access denied/i, 'Access denied'],
];

/** Below this number of characters (after parsing) an HTML page from the web counts as a landing page. */
export const MIN_HTML_TEXT_CHARS = 500;
const STRONG_MAX_TEXT = 5000;
const WEAK_MAX_TEXT = 1500;

export interface BotCheckVerdict {
  reason: string;
  indicator?: string;
}

function match(list: [RegExp, string][], text: string): string | undefined {
  return list.find(([re]) => re.test(text))?.[1];
}

/** Quick check of raw HTML before parsing. Only strong signs on small pages, so normal articles are never stopped here. */
export function detectChallengeInRawHtml(html: string): BotCheckVerdict | undefined {
  if (html.length > 200_000) return undefined;
  const indicator = match(STRONG, html);
  return indicator ? { reason: 'bot check or JavaScript challenge', indicator } : undefined;
}

/** Assessment after parsing, when we know how much text the page actually contained. */
export function assessParsedHtml(html: string | undefined, text: string): BotCheckVerdict | undefined {
  const len = text.replace(/\s+/g, ' ').trim().length;
  const haystack = `${html?.slice(0, 200_000) ?? ''}\n${text}`;
  const strong = match(STRONG, haystack);
  if (strong && len < STRONG_MAX_TEXT) return { reason: 'bot check or JavaScript challenge', indicator: strong };
  const weak = match(WEAK, haystack);
  if (weak && len < WEAK_MAX_TEXT) return { reason: 'redirect, bot check or landing page', indicator: weak };
  if (len < MIN_HTML_TEXT_CHARS) return { reason: `almost no text (${len} characters), probably a landing page` };
  return undefined;
}

export function botCheckMessage(host: string, v: BotCheckVerdict): string {
  return (
    `The response from ${host} looks like a ${v.reason}${v.indicator ? ` ("${v.indicator}")` : ''}, not the document itself. ` +
    'It was not indexed, and the server does not try to get around such checks. Try find_open_access for another legal copy, ' +
    'a direct PDF link, or import a legal copy as a file (path).'
  );
}
