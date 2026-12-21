/**
 * Normalization of license information from Unpaywall, OpenAlex, Semantic Scholar, Crossref and arXiv.
 *
 * Status:
 * - `open`: Creative Commons or public domain. Sharing is allowed on the license's terms (attribution, NC, ND …).
 * - `restricted`: a known license that gives no general right to redistribute (arXiv's default license,
 *   publisher-specific read/TDM licenses). May be read and used privately, but must not be shared on.
 * - `unknown`: no license or an unknown one. Treated as NOT free to share.
 */
export type LicenseStatus = 'open' | 'restricted' | 'unknown';

export interface NormalizedLicense {
  license?: string;
  status: LicenseStatus;
  url?: string;
  /** Short explanation of the terms, for display. */
  terms: string;
}

const CC_URL = /creativecommons\.org\/(licenses|publicdomain)\/([a-z-]+)\/?/i;

export function normalizeLicense(raw: string | undefined | null): NormalizedLicense {
  if (!raw || !raw.trim()) return unknown();
  const s = raw.trim();
  const lower = s.toLowerCase();

  const cc = CC_URL.exec(s);
  if (cc) {
    const kind = cc[1]!.toLowerCase();
    const code = cc[2]!.toLowerCase();
    if (kind === 'publicdomain') return open(code === 'zero' ? 'cc0' : 'public-domain', s);
    return open(`cc-${code}`, s);
  }
  if (/arxiv\.org\/licenses\/nonexclusive-distrib/i.test(s)) {
    return {
      license: 'arxiv-nonexclusive',
      status: 'restricted',
      url: s,
      terms:
        "arXiv's default license only gives arXiv the right to distribute. Free to read, but not free to redistribute.",
    };
  }
  if (/arxiv\.org\/licenses\/assumed-1991-2003/i.test(s)) {
    return { license: 'arxiv-assumed', status: 'restricted', url: s, terms: 'Older arXiv submission without an explicit license.' };
  }

  // Compact codes: cc-by, cc_by_nc, CCBYNCND, cc0, pd …
  const compact = lower.replace(/[\s_]/g, '-');
  if (compact === 'cc0' || compact === 'cc-0' || compact === 'cc-zero') return open('cc0', undefined);
  if (compact === 'pd' || compact === 'public-domain') return open('public-domain', undefined);
  const ccCode = /^cc-?(by(?:-?(?:nc|nd|sa))*)(?:-[\d.]+)?$/.exec(compact);
  if (ccCode) {
    const parts = ccCode[1]!.replace(/-/g, '').match(/by|nc|nd|sa/g) ?? ['by'];
    return open(`cc-${parts.join('-')}`, undefined);
  }

  if (/publisher-specific|elsevier-specific|acs-specific|tdm|userlicense|copyright|policy|all rights reserved/.test(lower)) {
    return {
      license: 'publisher-specific',
      status: 'restricted',
      url: s.startsWith('http') ? s : undefined,
      terms: 'Publisher-specific license. May give read access, but no general right to redistribute.',
    };
  }
  if (lower === 'other-oa' || lower === 'implied-oa') {
    return {
      license: lower,
      status: 'unknown',
      terms: 'Openly available, but without a known license. Not free to share.',
    };
  }
  return { ...unknown(), license: s };
}

function open(license: string, url: string | undefined): NormalizedLicense {
  const conditions: string[] = [];
  if (license.includes('by')) conditions.push('attribution');
  if (license.includes('nc')) conditions.push('non-commercial');
  if (license.includes('nd')) conditions.push('no derivatives');
  if (license.includes('sa')) conditions.push('share alike');
  return {
    license,
    status: 'open',
    url,
    terms:
      conditions.length > 0
        ? `Open license. Sharing allowed on these terms: ${conditions.join(', ')}.`
        : 'Open license / public domain.',
  };
}

function unknown(): NormalizedLicense {
  return {
    status: 'unknown',
    terms: 'License unknown. The document must not be treated as free to share.',
  };
}

/** Picks the most open of several licenses (open > restricted > unknown). */
export function mostPermissive(list: NormalizedLicense[]): NormalizedLicense {
  const rank: Record<LicenseStatus, number> = { open: 2, restricted: 1, unknown: 0 };
  return [...list].sort((a, b) => rank[b.status] - rank[a.status])[0] ?? unknown();
}
