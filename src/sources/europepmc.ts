import type { HttpClient } from '../http/httpClient.js';
import { normalizeDoi } from '../papers/ids.js';

/**
 * The Europe PMC REST API for articles in PMC.
 *
 * The PMC (pmc.ncbi.nlm.nih.gov) and Europe PMC (europepmc.org) websites show bot checks to automated
 * clients. The official API at www.ebi.ac.uk instead gives full text as JATS XML for articles in the
 * open access subset, with the license. That is the legal, machine-readable route to the same content.
 */

const BASE = 'https://www.ebi.ac.uk/europepmc/webservices/rest';

export interface PmcRecord {
  pmcid: string;
  doi?: string;
  title?: string;
  /** License as Europe PMC states it, e.g. "cc by-nc". */
  license?: string;
  isOpenAccess: boolean;
  /** JATS full text (only for the open access subset). */
  fullTextXmlUrl: string;
  /** Link to the article at PMC, for citations. */
  articleUrl: string;
}

/** Finds the PMCID in links to PMC or Europe PMC. */
export function pmcIdFromUrl(raw: string): string | undefined {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return undefined;
  }
  const host = u.hostname.toLowerCase();
  const isPmcHost =
    host === 'pmc.ncbi.nlm.nih.gov' ||
    ((host === 'www.ncbi.nlm.nih.gov' || host === 'ncbi.nlm.nih.gov') && u.pathname.toLowerCase().startsWith('/pmc')) ||
    host === 'europepmc.org' ||
    host === 'www.europepmc.org';
  if (!isPmcHost) return undefined;
  const m = /PMC\d{3,10}/i.exec(u.pathname + u.search);
  return m ? m[0].toUpperCase() : undefined;
}

export class EuropePmcClient {
  constructor(private readonly http: HttpClient) {}

  /** Metadata and license for a PMC article. `null` if Europe PMC does not know it. */
  async lookup(pmcid: string): Promise<PmcRecord | null> {
    const u = new URL(`${BASE}/search`);
    u.searchParams.set('query', `PMCID:${pmcid}`);
    u.searchParams.set('format', 'json');
    u.searchParams.set('resultType', 'core');
    u.searchParams.set('pageSize', '1');
    const data = await this.http.getJson<{
      resultList?: { result?: { pmcid?: string; doi?: string; title?: string; license?: string; isOpenAccess?: string }[] };
    }>(u.toString(), { source: 'europepmc' });
    const r = data?.resultList?.result?.find((x) => x.pmcid?.toUpperCase() === pmcid);
    if (!r) return null;
    return {
      pmcid,
      doi: normalizeDoi(r.doi),
      title: r.title?.replace(/<[^>]+>/g, ''),
      license: r.license,
      isOpenAccess: r.isOpenAccess === 'Y',
      fullTextXmlUrl: `${BASE}/${pmcid}/fullTextXML`,
      articleUrl: `https://pmc.ncbi.nlm.nih.gov/articles/${pmcid}/`,
    };
  }
}
