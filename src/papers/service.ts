import type { SourceName } from '../config.js';
import { venueAliasesFor, type DomainRegistry } from '../domain.js';
import { SourceError } from '../http/httpClient.js';
import { log } from '../logger.js';
import type { SourceRegistry } from '../sources/index.js';
import type { CitationDirection, PaperSource } from '../sources/types.js';
import { arxivIdFromDoi, isArxivDoi, parsePaperId, titleFingerprint, type ParsedPaperId } from './ids.js';
import { mostPermissive, normalizeLicense, type LicenseStatus } from './license.js';
import { applyFilters, buildMerged, mergeRecords } from './merge.js';
import { computeSignals, type QualitySignals } from './signals.js';
import type { MergedPaper, OaLocation, SearchFilters, SourceRecord, SourceStatus } from './types.js';

export interface PaperSummary {
  id: string;
  title?: string;
  authors: string[];
  year?: number;
  venue?: string;
  doi?: string;
  arxivId?: string;
  url?: string;
  foundIn: SourceName[];
  citations: Partial<Record<'openalex' | 'semanticscholar' | 'crossref', number>>;
  isOa?: boolean;
  retracted?: boolean;
}

export interface SearchResult {
  query: string;
  filters: SearchFilters & { useDomainFilters: boolean };
  domain: string;
  results: PaperSummary[];
  sources: SourceStatus[];
  note: string;
}

export interface OaCandidate {
  url: string;
  pdfUrl?: string;
  license?: string;
  licenseStatus: LicenseStatus;
  licenseTerms: string;
  licenseUrl?: string;
  version?: string;
  hostType?: string;
  hostName?: string;
  reportedBy: SourceName[];
}

export interface OpenAccessResult {
  paper: { id: string; title?: string; doi?: string; arxivId?: string };
  isOa: boolean | null;
  oaStatus?: string;
  best?: OaCandidate;
  locations: OaCandidate[];
  publisherLicense?: { url: string; contentVersion?: string; status: LicenseStatus; terms: string };
  sources: SourceStatus[];
  notes: string[];
}

export class IdentifierError extends Error {}

const AUTHOR_LIMIT = 6;
const PARTIAL_MATCH_RANK_PENALTY = 20;

export function summarize(p: MergedPaper): PaperSummary {
  const citations: PaperSummary['citations'] = {};
  for (const r of p.records) {
    if ((r.source === 'openalex' || r.source === 'semanticscholar' || r.source === 'crossref') && r.citationCount !== undefined)
      citations[r.source] = r.citationCount;
  }
  const names = p.authors.map((a) => a.name);
  const isOa = p.records.some((r) => r.isOa === true) ? true : p.records.some((r) => r.isOa === false) ? false : undefined;
  const retracted =
    p.records.some((r) => r.isRetracted === true || (r.updates ?? []).some((u) => /retract/i.test(u.type))) || undefined;
  return {
    id: p.id,
    title: p.title,
    authors: names.length > AUTHOR_LIMIT ? [...names.slice(0, AUTHOR_LIMIT), `… (+${names.length - AUTHOR_LIMIT})`] : names,
    year: p.year,
    venue: p.venue,
    doi: p.ids.doi,
    arxivId: p.ids.arxiv,
    url: p.url,
    foundIn: p.foundIn,
    citations,
    isOa,
    retracted,
  };
}

function errorStatus(source: SourceName, err: unknown): SourceStatus {
  const message = err instanceof SourceError ? err.message : err instanceof Error ? err.message : String(err);
  log.warn(`Source ${source} failed: ${message}`);
  return { source, status: 'error', message };
}

/** Orchestrates lookups against all sources. Each source runs in isolation: one failure gives status `error`, not a failed call. */
export class PaperService {
  constructor(
    private readonly sources: SourceRegistry,
    private readonly domains: DomainRegistry,
  ) {}

  private available(s: PaperSource): string | undefined {
    return s.unavailableReason?.();
  }

  async search(
    query: string,
    opts: SearchFilters & { limit: number; useDomainFilters: boolean; profile?: string },
  ): Promise<SearchResult> {
    const domain = this.domains.resolve(opts.profile);
    const statuses: SourceStatus[] = [];
    const tasks: { source: PaperSource; promise: Promise<SourceRecord[]> }[] = [];
    // Fetch a few more hits per source than will be returned, because filtering and merging shorten the list.
    const perSource = Math.min(Math.max(opts.limit * 2, 10), 50);
    for (const s of this.sources.all) {
      if (!s.search) {
        statuses.push({ source: s.name, status: 'skipped', message: 'The source does not support search (used for DOI lookups).' });
        continue;
      }
      if (opts.useDomainFilters && domain.sources && !domain.sources.includes(s.name)) {
        statuses.push({ source: s.name, status: 'skipped', message: `Not used for the profile ${domain.id}.` });
        continue;
      }
      const reason = this.available(s);
      if (reason) {
        statuses.push({ source: s.name, status: 'skipped', message: reason });
        continue;
      }
      tasks.push({ source: s, promise: s.search(query, { ...opts, domain, limit: perSource }) });
    }

    const settled = await Promise.allSettled(tasks.map((t) => t.promise));
    const records: SourceRecord[] = [];
    const ranks: number[] = [];
    settled.forEach((res, i) => {
      const src = tasks[i]!.source.name;
      if (res.status === 'fulfilled') {
        statuses.push({ source: src, status: 'ok', results: res.value.length });
        res.value.forEach((r, rank) => {
          records.push(r);
          // Partial hits (only some of the search terms) are ranked as if they were further down the list.
          ranks.push(r.matchQuality === 'partial' ? rank + PARTIAL_MATCH_RANK_PENALTY : rank);
        });
      } else statuses.push(errorStatus(src, res.reason));
    });

    const merged = mergeRecords(records, ranks);
    const aliases = opts.venue ? venueAliasesFor(domain, opts.venue) : [];
    const filtered = applyFilters(merged, opts, aliases).slice(0, opts.limit);

    return {
      query,
      filters: { yearFrom: opts.yearFrom, yearTo: opts.yearTo, venue: opts.venue, useDomainFilters: opts.useDomainFilters },
      domain: domain.id,
      results: filtered.map(summarize),
      sources: statuses,
      note:
        'Hits are merged on DOI/arXiv ID and sorted by combined ranking across the sources (not quality). ' +
        'Use get_paper for quality signals.',
    };
  }

  /**
   * Looks up a paper in all sources. Runs in two rounds: first with the ID we were given, then with the
   * DOI/arXiv ID that was discovered (e.g. arXiv ID → Semantic Scholar gives DOI → Crossref/Unpaywall).
   */
  async lookupAll(
    input: string,
  ): Promise<{ paper: MergedPaper; statuses: SourceStatus[]; failed: SourceName[]; notes: string[] }> {
    const id = parsePaperId(input);
    if (!id) {
      throw new IdentifierError(
        `Does not recognize the identifier "${input}". Use a DOI, arXiv ID, OpenAlex ID (W…) or Semantic Scholar ID.`,
      );
    }
    const statusBy = new Map<SourceName, SourceStatus>();
    const records: SourceRecord[] = [];
    const tried = new Map<SourceName, Set<string>>();

    const runRound = async (ids: ParsedPaperId[]) => {
      const tasks: { source: PaperSource; promise: Promise<SourceRecord | null> }[] = [];
      for (const s of this.sources.all) {
        if (!s.lookup) continue;
        if (records.some((r) => r.source === s.name)) continue;
        const reason = this.available(s);
        if (reason) {
          statusBy.set(s.name, { source: s.name, status: 'skipped', message: reason });
          continue;
        }
        const usable = ids.find((x) => (s.supportsLookup?.(x) ?? true) && !tried.get(s.name)?.has(`${x.kind}:${x.value}`));
        if (!usable) {
          if (!statusBy.has(s.name))
            statusBy.set(s.name, { source: s.name, status: 'skipped', message: 'Does not support this ID type.' });
          continue;
        }
        const set = tried.get(s.name) ?? new Set<string>();
        set.add(`${usable.kind}:${usable.value}`);
        tried.set(s.name, set);
        tasks.push({ source: s, promise: s.lookup(usable) });
      }
      const settled = await Promise.allSettled(tasks.map((t) => t.promise));
      settled.forEach((res, i) => {
        const src = tasks[i]!.source.name;
        if (res.status === 'fulfilled') {
          if (res.value) {
            records.push(res.value);
            statusBy.set(src, { source: src, status: 'ok', results: 1 });
          } else statusBy.set(src, { source: src, status: 'ok', results: 0, message: 'Not found in the source.' });
        } else statusBy.set(src, errorStatus(src, res.reason));
      });
    };

    await runRound([id]);
    // Round 2 with discovered IDs.
    const discovered: ParsedPaperId[] = [];
    const doi = records.map((r) => r.doi).find((d) => d && !isArxivDoi(d));
    const arxiv = records.map((r) => r.arxivId ?? arxivIdFromDoi(r.doi)).find(Boolean);
    if (doi && !(id.kind === 'doi' && id.value === doi)) discovered.push({ kind: 'doi', value: doi });
    if (arxiv && !(id.kind === 'arxiv' && id.value === arxiv)) discovered.push({ kind: 'arxiv', value: arxiv });
    if (discovered.length > 0) await runRound(discovered);

    // Round 3: no publisher DOI yet (typically a preprint when S2/OpenAlex is down). Try an unambiguous title search in Crossref,
    // so retractions and citations can be checked for the published version.
    const notes: string[] = [];
    if (!records.some((r) => r.doi && !isArxivDoi(r.doi))) {
      const found = await this.doiByTitle(records);
      if (found) {
        notes.push(`DOI ${found} was found by an unambiguous title search in Crossref (title and year match).`);
        await runRound([{ kind: 'doi', value: found }]);
      }
    }

    if (records.length === 0) {
      const statuses = [...statusBy.values()];
      const allFailed = statuses.filter((s) => s.status === 'error');
      throw new IdentifierError(
        allFailed.length > 0
          ? `Paper not found. Some sources failed: ${allFailed.map((s) => `${s.source} (${s.message})`).join('; ')}`
          : `Paper "${input}" not found in any source.`,
      );
    }
    const statuses = [...statusBy.values()];
    return {
      paper: buildMerged(records),
      statuses,
      failed: statuses.filter((s) => s.status === 'error').map((s) => s.source),
      notes,
    };
  }

  /** Finds the publisher DOI via a title search in Crossref. Only returns on exactly one hit with the same title and year ±1. */
  private async doiByTitle(records: SourceRecord[]): Promise<string | undefined> {
    const crossref = this.sources.get('crossref');
    const title = records.map((r) => r.title).find((t): t is string => !!t);
    const fp = titleFingerprint(title);
    if (!crossref?.search || !title || !fp) return undefined;
    const years = records.map((r) => r.year).filter((y): y is number => typeof y === 'number');
    try {
      const hits = await crossref.search(title, { limit: 5, useDomainFilters: false, domain: this.domains.default });
      const matches = hits.filter(
        (h) =>
          h.doi &&
          !isArxivDoi(h.doi) &&
          titleFingerprint(h.title) === fp &&
          (years.length === 0 || h.year === undefined || years.some((y) => Math.abs(y - h.year!) <= 1)),
      );
      const unique = [...new Set(matches.map((m) => m.doi!))];
      return unique.length === 1 ? unique[0] : undefined;
    } catch (err) {
      log.debug(`Title search in Crossref failed: ${err instanceof Error ? err.message : String(err)}`);
      return undefined;
    }
  }

  async getPaper(
    input: string,
    opts: { includeAbstract: boolean; includeRecommendations: boolean; recommendationLimit: number },
  ): Promise<{
    paper: Omit<PaperSummary, 'citations' | 'isOa' | 'retracted'> & {
      abstract?: string;
      publicationDate?: string;
      type?: string;
      ids: MergedPaper['ids'];
    };
    signals: QualitySignals;
    recommendations?: { items: PaperSummary[]; source: 'semanticscholar'; status: SourceStatus };
    sources: SourceStatus[];
    notes: string[];
  }> {
    const { paper, statuses, failed, notes } = await this.lookupAll(input);
    const signals = computeSignals(paper, { failedSources: failed });
    const s = summarize(paper);
    const result: Awaited<ReturnType<PaperService['getPaper']>> = {
      paper: {
        id: s.id,
        title: s.title,
        authors: paper.authors.map((a) => a.name),
        year: s.year,
        publicationDate: paper.publicationDate,
        venue: s.venue,
        type: paper.type,
        doi: s.doi,
        arxivId: s.arxivId,
        url: s.url,
        ids: paper.ids,
        foundIn: s.foundIn,
        ...(opts.includeAbstract ? { abstract: paper.abstract } : {}),
      },
      signals,
      sources: statuses,
      notes,
    };

    if (opts.includeRecommendations) {
      const s2 = this.sources.get('semanticscholar');
      const key: ParsedPaperId | undefined = paper.ids.semanticScholar
        ? { kind: 'semanticscholar', value: paper.ids.semanticScholar }
        : paper.ids.doi
          ? { kind: 'doi', value: paper.ids.doi }
          : paper.ids.arxiv
            ? { kind: 'arxiv', value: paper.ids.arxiv }
            : undefined;
      if (!s2?.recommendations || !key) {
        result.recommendations = {
          items: [],
          source: 'semanticscholar',
          status: { source: 'semanticscholar', status: 'skipped', message: 'Semantic Scholar is not enabled or the ID is missing.' },
        };
      } else {
        try {
          const recs = await s2.recommendations(key, opts.recommendationLimit);
          result.recommendations = {
            items: recs.map((r) => summarize(buildMerged([r]))),
            source: 'semanticscholar',
            status: { source: 'semanticscholar', status: 'ok', results: recs.length },
          };
        } catch (err) {
          result.recommendations = { items: [], source: 'semanticscholar', status: errorStatus('semanticscholar', err) };
        }
      }
    }
    return result;
  }

  async getCitations(
    input: string,
    direction: CitationDirection,
    offset: number,
    limit: number,
  ): Promise<{
    paper: { id: string; title?: string };
    direction: CitationDirection;
    source?: SourceName;
    items: (PaperSummary & { isInfluential?: boolean; intents?: string[] })[];
    pagination: { offset: number; limit: number; nextOffset?: number; total?: number };
    sources: SourceStatus[];
    note: string;
  }> {
    const parsed = parsePaperId(input);
    if (!parsed) throw new IdentifierError(`Does not recognize the identifier "${input}".`);
    const id: ParsedPaperId = parsed;
    const statuses: SourceStatus[] = [];
    // Semantic Scholar first (has isInfluential), OpenAlex as the fallback, Crossref as the last fallback for references.
    const order: SourceName[] =
      direction === 'references' ? ['semanticscholar', 'openalex', 'crossref'] : ['semanticscholar', 'openalex'];
    for (const name of order) {
      const s = this.sources.get(name);
      if (!s?.citations) continue;
      let sid = id;
      if (s.supportsLookup && !s.supportsLookup(id)) {
        // Crossref needs a DOI; try to find it (two-round lookup and title search, with cache).
        const doi = name === 'crossref' ? await this.lookupAll(input).then((r) => r.paper.ids.doi).catch(() => undefined) : undefined;
        if (!doi) {
          statuses.push({ source: name, status: 'skipped', message: 'Does not support this ID type.' });
          continue;
        }
        sid = { kind: 'doi', value: doi };
      }
      try {
        const page = await s.citations(sid, direction, offset, limit);
        statuses.push({ source: name, status: 'ok', results: page.items.length });
        return {
          paper: { id: `${id.kind}:${id.value}` },
          direction,
          source: name,
          items: page.items.map((it) => ({
            ...summarize(buildMerged([it.record])),
            ...(it.isInfluential !== undefined ? { isInfluential: it.isInfluential } : {}),
            ...(it.intents && it.intents.length > 0 ? { intents: it.intents } : {}),
          })),
          pagination: { offset: page.offset, limit: page.limit, nextOffset: page.nextOffset, total: page.total },
          sources: statuses,
          note:
            name === 'semanticscholar'
              ? "isInfluential is Semantic Scholar's classification."
              : name === 'openalex'
                ? 'From OpenAlex (Semantic Scholar unavailable); isInfluential does not exist here.'
                : "From the publisher's reference list in Crossref (Semantic Scholar and OpenAlex unavailable). References without a DOI only have unstructured text.",
        };
      } catch (err) {
        statuses.push(errorStatus(name, err));
      }
    }
    return {
      paper: { id: `${id.kind}:${id.value}` },
      direction,
      items: [],
      pagination: { offset, limit },
      sources: statuses,
      note: 'No source for citations was available.',
    };
  }

  async findOpenAccess(input: string): Promise<OpenAccessResult> {
    const { paper, statuses, notes } = await this.lookupAll(input);

    // The arXiv license is fetched via OAI-PMH if the arXiv lookup did not already give it.
    const arxivRec = paper.records.find((r) => r.source === 'arxiv');
    if (paper.ids.arxiv && this.sources.arxiv && !arxivRec?.oaLocations?.[0]?.license) {
      try {
        const lic = await this.sources.arxiv.license(paper.ids.arxiv);
        const loc: OaLocation = {
          url: `https://arxiv.org/abs/${paper.ids.arxiv}`,
          pdfUrl: `https://arxiv.org/pdf/${paper.ids.arxiv}`,
          license: normalizeLicense(lic).license,
          licenseUrl: lic,
          version: 'submittedVersion',
          hostType: 'repository',
          hostName: 'arXiv',
          reportedBy: 'arxiv',
        };
        if (arxivRec) arxivRec.oaLocations = [loc];
        else paper.records.push({ source: 'arxiv', sourceId: paper.ids.arxiv, arxivId: paper.ids.arxiv, oaLocations: [loc] });
      } catch (err) {
        notes.push(`Could not fetch the arXiv license: ${err instanceof Error ? err.message : String(err)}`);
      }
    }

    const byUrl = new Map<string, OaCandidate>();
    for (const r of paper.records) {
      for (const loc of r.oaLocations ?? []) {
        const key = (loc.pdfUrl ?? loc.url).replace(/^http:/, 'https:').replace(/\/$/, '').toLowerCase();
        const lic = loc.licenseUrl ? normalizeLicense(loc.licenseUrl) : normalizeLicense(loc.license);
        const existing = byUrl.get(key);
        if (existing) {
          if (!existing.reportedBy.includes(loc.reportedBy)) existing.reportedBy.push(loc.reportedBy);
          const better = mostPermissive([
            { status: existing.licenseStatus, license: existing.license, terms: existing.licenseTerms },
            lic,
          ]);
          existing.license = better.license;
          existing.licenseStatus = better.status;
          existing.licenseTerms = better.terms;
          existing.pdfUrl ??= loc.pdfUrl;
          existing.version ??= loc.version;
          continue;
        }
        byUrl.set(key, {
          url: loc.url,
          pdfUrl: loc.pdfUrl,
          license: lic.license,
          licenseStatus: lic.status,
          licenseTerms: lic.terms,
          licenseUrl: loc.licenseUrl ?? lic.url,
          version: loc.version,
          hostType: loc.hostType,
          hostName: loc.hostName,
          reportedBy: [loc.reportedBy],
        });
      }
    }
    const locations = [...byUrl.values()];
    const rank = (c: OaCandidate) =>
      (c.licenseStatus === 'open' ? 100 : c.licenseStatus === 'restricted' ? 50 : 0) +
      (c.pdfUrl ? 20 : 0) +
      (c.version === 'publishedVersion' ? 10 : c.version === 'acceptedVersion' ? 5 : 0) +
      c.reportedBy.length;
    locations.sort((a, b) => rank(b) - rank(a));

    const oaStatus =
      paper.records.find((r) => r.source === 'unpaywall')?.oaStatus ?? paper.records.find((r) => r.source === 'openalex')?.oaStatus;
    const anyTrue = paper.records.some((r) => r.isOa === true) || locations.length > 0;
    const anyFalse = paper.records.some((r) => r.isOa === false);
    const pubLic = paper.records.find((r) => r.publisherLicense)?.publisherLicense;
    const pubNorm = pubLic ? normalizeLicense(pubLic.url) : undefined;

    if (locations.length === 0)
      notes.push('No legal open full text found. Do not try to get around the paywall; ask the user to import a legal copy.');
    if (locations.some((l) => l.licenseStatus !== 'open'))
      notes.push('Locations without an open license may be read, but must not be shared on. An unknown license is treated as not shareable.');
    if (!statuses.some((s) => s.source === 'unpaywall' && s.status === 'ok'))
      notes.push('Unpaywall was not checked (CONTACT_EMAIL missing or the source failed); OA coverage may be incomplete.');

    return {
      paper: { id: paper.id, title: paper.title, doi: paper.ids.doi, arxivId: paper.ids.arxiv },
      isOa: anyTrue ? true : anyFalse ? false : null,
      oaStatus: oaStatus ?? (locations.length > 0 ? undefined : anyFalse ? 'closed' : undefined),
      best: locations[0],
      locations,
      publisherLicense: pubLic && pubNorm ? { ...pubLic, status: pubNorm.status, terms: pubNorm.terms } : undefined,
      sources: statuses,
      notes,
    };
  }
}
