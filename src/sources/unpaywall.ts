import { normalizeDoi, type ParsedPaperId } from '../papers/ids.js';
import { normalizeLicense } from '../papers/license.js';
import type { OaLocation, SourceRecord } from '../papers/types.js';
import type { PaperSource, SourceContext } from './types.js';

const BASE = 'https://api.unpaywall.org/v2';

interface UpLocation {
  url?: string | null;
  url_for_pdf?: string | null;
  url_for_landing_page?: string | null;
  host_type?: string | null;
  version?: string | null;
  license?: string | null;
  repository_institution?: string | null;
}
export interface UnpaywallRecord {
  doi: string;
  title?: string | null;
  year?: number | null;
  journal_name?: string | null;
  is_oa?: boolean;
  oa_status?: string | null;
  best_oa_location?: UpLocation | null;
  oa_locations?: UpLocation[];
}

export function mapUnpaywall(r: UnpaywallRecord): SourceRecord {
  const locations: OaLocation[] = (r.oa_locations ?? [])
    .filter((l) => l.url || l.url_for_pdf || l.url_for_landing_page)
    .map((l) => {
      const lic = normalizeLicense(l.license);
      return {
        url: (l.url_for_landing_page ?? l.url ?? l.url_for_pdf)!,
        pdfUrl: l.url_for_pdf ?? undefined,
        license: lic.license,
        version: l.version ?? undefined,
        hostType: l.host_type === 'repository' ? 'repository' : l.host_type === 'publisher' ? 'publisher' : undefined,
        hostName: l.repository_institution ?? undefined,
        reportedBy: 'unpaywall' as const,
      };
    });
  return {
    source: 'unpaywall',
    sourceId: r.doi.toLowerCase(),
    doi: normalizeDoi(r.doi),
    title: r.title ?? undefined,
    year: r.year ?? undefined,
    venue: r.journal_name ?? undefined,
    isOa: r.is_oa,
    oaStatus: r.oa_status ?? undefined,
    oaLocations: locations,
  };
}

/**
 * Unpaywall is only used for OA lookups by DOI (the search endpoint has been retired).
 * The service requires a real email address in every request; without CONTACT_EMAIL it is skipped.
 */
export class UnpaywallSource implements PaperSource {
  readonly name = 'unpaywall' as const;
  constructor(private readonly ctx: SourceContext) {}

  unavailableReason(): string | undefined {
    return this.ctx.config.contactEmail
      ? undefined
      : 'Unpaywall requires a real email address. Set CONTACT_EMAIL to enable the source.';
  }

  supportsLookup(id: ParsedPaperId): boolean {
    return id.kind === 'doi';
  }

  async lookup(id: ParsedPaperId): Promise<SourceRecord | null> {
    if (id.kind !== 'doi' || !this.ctx.config.contactEmail) return null;
    const u = new URL(`${BASE}/${encodeURIComponent(id.value)}`);
    u.searchParams.set('email', this.ctx.config.contactEmail);
    const r = await this.ctx.http.getJson<UnpaywallRecord>(u.toString(), { source: this.name, allowStatus: [404] });
    return r ? mapUnpaywall(r) : null;
  }
}
