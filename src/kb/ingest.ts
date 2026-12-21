import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { AppConfig } from '../config.js';
import type { HttpClient } from '../http/httpClient.js';
import { arxivIdFromDoi, isArxivDoi, normalizeArxivId, normalizeDoi, parsePaperId } from '../papers/ids.js';
import { normalizeLicense, type NormalizedLicense } from '../papers/license.js';
import type { OaCandidate, PaperService } from '../papers/service.js';
import type { DocumentParser, ParsedDocument } from '../parsers/types.js';
import { chunkDocument } from './chunker.js';
import { embeddingTexts } from './chunkContext.js';
import type { Embedder } from './embeddings.js';
import { downloadDocument, DownloadRefusedError, sniffMediaType } from './fetchDocument.js';
import { assertPdfNotDrm, DrmError } from './drm.js';
import { EpubError } from '../parsers/epub.js';
import { assessParsedHtml, botCheckMessage, detectChallengeInRawHtml } from './botCheck.js';
import { SourceError } from '../http/httpClient.js';
import { pmcIdFromUrl, type EuropePmcClient } from '../sources/europepmc.js';
import type { Resolver } from './netGuard.js';
import { normalizeTags, TagError, tagNotes } from './tags.js';
import type { DocumentMeta, DocumentRow, KnowledgeStore } from './store.js';

export interface IngestInput {
  url?: string;
  path?: string;
  /** DOI, arXiv ID or similar. Used for metadata, and to find legal full text when url/path is missing. */
  paperId?: string;
  title?: string;
  /** License given by the user (URL or a code such as "cc-by-4.0"). */
  license?: string;
  replace?: boolean;
  /** Tags (kebab-case). Also added if the document is already indexed. */
  tags?: string[];
}

export interface DocumentSummary {
  id: number;
  title?: string;
  authors?: string[];
  year?: number;
  doi?: string;
  arxivId?: string;
  isbn?: string;
  sourceUrl?: string;
  fileName?: string;
  license?: string;
  licenseStatus: string;
  licenseSource: string;
  shareable: boolean;
  oaStatus?: string;
  parser: string;
  pages?: number;
  chunks: number;
  ingestedAt: string;
  tags: string[];
}

export interface IngestResult {
  status: 'indexed' | 'already_indexed' | 'replaced';
  document: DocumentSummary;
  parse?: { parser: string; stats: ParsedDocument['stats']; warnings: string[] };
  licenseTerms?: string;
  notes: string[];
}

export function summarizeDocument(r: DocumentRow, tags: string[] = []): DocumentSummary {
  return {
    id: r.id,
    title: r.title ?? undefined,
    authors: r.authors ? (JSON.parse(r.authors) as string[]) : undefined,
    year: r.year ?? undefined,
    doi: r.doi ?? undefined,
    arxivId: r.arxiv_id ?? undefined,
    isbn: r.isbn ?? undefined,
    sourceUrl: r.source_url ?? undefined,
    fileName: r.file_name ?? undefined,
    license: r.license ?? undefined,
    licenseStatus: r.license_status,
    licenseSource: r.license_source,
    shareable: r.license_status === 'open',
    oaStatus: r.oa_status ?? undefined,
    parser: r.parser,
    pages: r.page_count ?? undefined,
    chunks: r.chunk_count,
    ingestedAt: r.ingested_at,
    tags,
  };
}

export const EXT_TYPES: Record<string, string> = {
  '.pdf': 'application/pdf',
  '.html': 'text/html',
  '.htm': 'text/html',
  '.md': 'text/markdown',
  '.markdown': 'text/markdown',
  '.txt': 'text/plain',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.tex': 'application/x-tex',
  '.epub': 'application/epub+zip',
};

function normUrl(u: string | undefined): string | undefined {
  return u?.replace(/^http:/, 'https:').replace(/[?#].*$/, '').replace(/\/$/, '').toLowerCase();
}

export interface IngestDeps {
  config: AppConfig;
  store: KnowledgeStore;
  /** HTTP client for document downloads (with the network guard). */
  downloadHttp: HttpClient;
  /** DNS lookups for checking local/private addresses. */
  resolver: Resolver;
  papers: PaperService;
  /** For PMC articles: full text and license via the Europe PMC API. */
  europePmc?: EuropePmcClient;
  parsers: DocumentParser[];
  embedder?: Embedder;
}

export class IngestError extends Error {}

/** One legal candidate for full text. */
interface Attempt {
  url: string;
  expectPdf: boolean;
  label: string;
  candidate?: OaCandidate;
  license?: string;
  licenseSource?: string;
  pmcid?: string;
  doi?: string;
}

/** How many candidates are tried before ingestion gives up. */
const MAX_ATTEMPTS = 4;

export class Ingestor {
  constructor(private readonly deps: IngestDeps) {}

  /** Checks that a local file is inside one of the folders in IMPORT_ALLOWED_DIRS (stops the agent from reading arbitrary files). */
  resolveImportPath(p: string): string {
    const allowed = this.deps.config.importAllowedDirs;
    const candidate = path.isAbsolute(p) ? p : path.join(allowed[0] ?? '.', p);
    if (!fs.existsSync(candidate)) throw new IngestError(`File not found: ${candidate}`);
    const real = fs.realpathSync(candidate);
    const ok = allowed.some((dir) => {
      if (!fs.existsSync(dir)) return false;
      const rd = fs.realpathSync(dir);
      return real === rd || real.startsWith(rd + path.sep);
    });
    if (!ok)
      throw new IngestError(
        `The file is outside the allowed import folders (${allowed.join(', ')}). Move it there or extend IMPORT_ALLOWED_DIRS.`,
      );
    return real;
  }

  /** Candidate via Europe PMC (JATS XML), if the article is in the open access subset. */
  private async europePmcAttempt(pmcid: string, candidate: OaCandidate | undefined, notes: string[]): Promise<Attempt | undefined> {
    if (!this.deps.europePmc) return undefined;
    try {
      const rec = await this.deps.europePmc.lookup(pmcid);
      if (!rec) return undefined;
      if (!rec.isOpenAccess) {
        notes.push(`${pmcid} is not in the Europe PMC open access subset; full text cannot be fetched from there.`);
        return undefined;
      }
      return {
        url: rec.fullTextXmlUrl,
        expectPdf: false,
        label: `Europe PMC (${pmcid})`,
        candidate,
        license: rec.license ?? candidate?.licenseUrl ?? candidate?.license,
        licenseSource: rec.license ? 'europe-pmc' : 'open-access-lookup',
        pmcid,
        doi: rec.doi,
      };
    } catch (err) {
      notes.push(`Europe PMC lookup failed: ${err instanceof Error ? err.message : String(err)}`);
      return undefined;
    }
  }

  /** Response for documents that already exist. Any new tags are added; nothing else changes. */
  private alreadyIndexed(row: DocumentRow, note: string, tags: string[], existingTags: string[]): IngestResult {
    const store = this.deps.store;
    const before = store.getTags(row.id);
    const after = tags.length > 0 ? store.updateTags(row.id, tags) : before;
    const added = after.filter((t) => !before.includes(t));
    const notes = [
      added.length > 0
        ? `${note} The tags ${added.map((t) => `"${t}"`).join(', ')} were added; nothing else was changed.`
        : `${note} Nothing was changed.`,
      ...tagNotes(added, existingTags),
    ];
    return { status: 'already_indexed', document: summarizeDocument(row, after), notes };
  }

  /**
   * Cheap checks of the input that need no network or parsing, so obvious mistakes (no source, both url and path, a file
   * outside the import folder, bad tags) are reported at once instead of after a wait in the ingest queue.
   * `ingest` runs the same checks again.
   */
  precheck(input: IngestInput): void {
    try {
      normalizeTags(input.tags);
    } catch (err) {
      if (err instanceof TagError) throw new IngestError(err.message);
      throw err;
    }
    if (!input.url && !input.path && !input.paperId)
      throw new IngestError('Give url, path or paperId (DOI/arXiv ID) for the document to index.');
    if (input.url && input.path) throw new IngestError('Give either url or path, not both.');
    if (input.paperId && !parsePaperId(input.paperId)) throw new IngestError(`Does not recognize paperId "${input.paperId}".`);
    if (input.path) this.resolveImportPath(input.path);
  }

  async ingest(input: IngestInput, progress: (msg: string) => void = () => undefined): Promise<IngestResult> {
    const { store, config, papers } = this.deps;
    const notes: string[] = [];
    let tags: string[];
    try {
      tags = normalizeTags(input.tags);
    } catch (err) {
      if (err instanceof TagError) throw new IngestError(err.message);
      throw err;
    }
    const existingTags = store.listTags().map((t) => t.tag);
    if (!input.url && !input.path && !input.paperId)
      throw new IngestError('Give url, path or paperId (DOI/arXiv ID) for the document to index.');
    if (input.url && input.path) throw new IngestError('Give either url or path, not both.');

    // 1. Identifiers from the input.
    let doi: string | undefined;
    let arxivId: string | undefined;
    if (input.paperId) {
      const id = parsePaperId(input.paperId);
      if (!id) throw new IngestError(`Does not recognize paperId "${input.paperId}".`);
      if (id.kind === 'doi') doi = id.value;
      if (id.kind === 'arxiv') arxivId = id.value;
    }
    if (input.url) {
      arxivId ??= /arxiv\.org\/(abs|pdf|html)\//i.test(input.url) ? normalizeArxivId(input.url) : undefined;
      doi ??= /doi\.org\//i.test(input.url) ? normalizeDoi(input.url) : undefined;
    }

    // 2. Legal candidates for full text, in order of priority.
    let url = input.url;
    let oaStatus: string | undefined;
    let oaCandidates: OaCandidate[] = [];
    const attempts: Attempt[] = [];
    const metadata: Record<string, unknown> = {};

    // PMC links: the web pages show bot checks, so use the Europe PMC API (JATS XML with license) first.
    const pmcFromUrl = input.url ? pmcIdFromUrl(input.url) : undefined;
    if (pmcFromUrl) {
      const a = await this.europePmcAttempt(pmcFromUrl, undefined, notes);
      if (a) {
        attempts.push(a);
        doi ??= a.doi;
        metadata['pmcid'] = pmcFromUrl;
      }
    }
    if (input.url) attempts.push({ url: input.url, expectPdf: false, label: 'given URL' });

    const idForLookup = input.paperId ?? (doi ? `doi:${doi}` : arxivId ? `arXiv:${arxivId}` : undefined);
    if (idForLookup && !input.path) {
      progress('Checking open access and license …');
      try {
        const oa = await papers.findOpenAccess(idForLookup);
        oaCandidates = oa.locations;
        oaStatus = oa.oaStatus;
        doi ??= oa.paper.doi;
        arxivId ??= oa.paper.arxivId;
      } catch (err) {
        if (!input.url)
          throw new IngestError(`Could not look up open access: ${err instanceof Error ? err.message : String(err)}`);
        notes.push(`OA/license lookup failed: ${err instanceof Error ? err.message : String(err)}`);
      }
      if (!input.url) {
        for (const c of oaCandidates) {
          if (attempts.length >= MAX_ATTEMPTS) break;
          const pmcid = pmcIdFromUrl(c.url) ?? (c.pdfUrl ? pmcIdFromUrl(c.pdfUrl) : undefined);
          if (pmcid && !attempts.some((a) => a.pmcid === pmcid)) {
            const a = await this.europePmcAttempt(pmcid, c, notes);
            if (a) {
              attempts.push(a);
              metadata['pmcid'] = pmcid;
              continue;
            }
          }
          if (c.pdfUrl)
            attempts.push({ url: c.pdfUrl, expectPdf: true, candidate: c, label: c.hostName ?? new URL(c.pdfUrl).host });
        }
        if (attempts.length === 0)
          throw new IngestError(
            'Found no legal open full text for the paper. Import a legal copy as a local file (path) if you have one.',
          );
      }
    }

    // 3. Fetch the bytes: try the candidates in turn until one gives the actual document.
    let data: Buffer | undefined;
    let mediaType = 'application/octet-stream';
    let fileName = 'document';
    let finalUrl: string | undefined;
    let chosen: Attempt | undefined;
    if (attempts.length > 0) {
      const failures: string[] = [];
      for (const a of attempts) {
        progress(`Downloading ${a.url} …`);
        try {
          const d = await downloadDocument(this.deps.downloadHttp, a.url, {
            maxBytes: config.maxDownloadBytes,
            expectPdf: a.expectPdf,
            resolve: this.deps.resolver,
          });
          if (/html/i.test(d.mediaType)) {
            const v = detectChallengeInRawHtml(d.data.toString('utf8'));
            if (v) throw new DownloadRefusedError(botCheckMessage(new URL(d.finalUrl).host, v));
          }
          ({ data, mediaType, fileName, finalUrl } = d);
          chosen = a;
          break;
        } catch (err) {
          if (err instanceof DownloadRefusedError || err instanceof SourceError) {
            failures.push(`${a.label}: ${err.message}`);
            continue;
          }
          throw err;
        }
      }
      if (!chosen || !data)
        throw new IngestError(
          failures.length === 1
            ? failures[0]!
            : `None of the ${failures.length} legal sources gave the document:\n${failures.map((f) => `- ${f}`).join('\n')}`,
        );
      url = chosen.url;
      if (chosen.candidate)
        notes.push(`Full text fetched from ${chosen.label} (reported by ${chosen.candidate.reportedBy.join(', ')}).`);
      else if (chosen.pmcid) notes.push(`Full text fetched as JATS XML from the Europe PMC API (${chosen.pmcid}).`);
      if (failures.length > 0) notes.push(`Sources that did not give the document first: ${failures.join(' | ')}`);
    } else {
      const real = this.resolveImportPath(input.path!);
      data = fs.readFileSync(real);
      fileName = path.basename(real);
      mediaType = EXT_TYPES[path.extname(real).toLowerCase()] ?? 'application/octet-stream';
      mediaType = sniffMediaType(data, mediaType);
    }
    if (data.length > config.maxDownloadBytes) throw new IngestError('The file is larger than MAX_DOWNLOAD_MB.');

    // 4. Duplicate by content.
    const hash = createHash('sha256').update(data).digest('hex');
    const sameContent = store.findByHash(hash);
    if (sameContent) {
      return this.alreadyIndexed(sameContent, 'Exactly the same file is already indexed (SHA-256).', tags, existingTags);
    }

    // 5. Metadata (best effort).
    let title = input.title;
    let authors: string[] | undefined;
    let replaceTarget: DocumentRow | undefined;
    let year: number | undefined;
    if (doi || arxivId) {
      progress('Fetching metadata …');
      try {
        const { paper } = await papers.lookupAll(doi ? `doi:${doi}` : `arXiv:${arxivId}`);
        title ??= paper.title;
        authors = paper.authors.map((a) => a.name);
        year = paper.year;
        doi ??= paper.ids.doi;
        arxivId ??= paper.ids.arxiv;
      } catch (err) {
        notes.push(`Metadata lookup failed: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (doi && isArxivDoi(doi)) {
      arxivId ??= arxivIdFromDoi(doi);
      doi = undefined;
    }

    // 6. Duplicate by identifier.
    const sameId = store.findByIdentifier(doi, arxivId);
    if (sameId && !input.replace) {
      return this.alreadyIndexed(
        sameId,
        `A document with the same ${sameId.doi && sameId.doi === doi ? `DOI (${doi})` : `arXiv ID (${arxivId})`} is already indexed ` +
          '(probably another version of the file). Use replace: true to replace it.',
        tags,
        existingTags,
      );
    }

    // 7. License.
    let lic: NormalizedLicense;
    let licenseSource: string;
    if (input.license) {
      lic = normalizeLicense(input.license);
      licenseSource = 'user';
      notes.push('The license was given by the user and is not verified by the server.');
    } else if (chosen?.license) {
      lic = normalizeLicense(chosen.license);
      licenseSource = chosen.licenseSource ?? 'open-access-lookup';
    } else {
      const targets = [normUrl(url), normUrl(finalUrl)].filter(Boolean);
      const matched =
        chosen?.candidate ??
        oaCandidates.find((c) => targets.includes(normUrl(c.pdfUrl)) || targets.includes(normUrl(c.url))) ??
        (arxivId && url && /arxiv\.org/i.test(url) ? oaCandidates.find((c) => c.hostName === 'arXiv') : undefined);
      if (matched) {
        lic = matched.licenseUrl ? normalizeLicense(matched.licenseUrl) : normalizeLicense(matched.license);
        if (lic.status === 'unknown' && matched.license) lic = normalizeLicense(matched.license);
        licenseSource = 'open-access-lookup';
      } else {
        lic = normalizeLicense(undefined);
        licenseSource = 'unknown';
      }
    }

    // 8. Parse.
    const parser = this.deps.parsers.find((p) => p.canParse(mediaType, fileName));
    if (!parser) throw new IngestError(`Unsupported file type (${mediaType}, ${fileName}).`);
    progress(`Parsing with ${parser.name} …`);
    let parsed: ParsedDocument;
    try {
      // DRM/copy protection is rejected before parsing; protection is never removed.
      if (mediaType === 'application/pdf') assertPdfNotDrm(data);
      parsed = await parser.parse(data, fileName, mediaType, progress);
    } catch (err) {
      if (err instanceof DrmError || err instanceof EpubError) throw new IngestError(err.message);
      throw err;
    }
    title ??= parsed.title ?? fileName;
    title = title.replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();

    // Bot checks and landing pages from the web are not indexed.
    if (url && /html/i.test(mediaType)) {
      const verdict = assessParsedHtml(data.toString('utf8'), parsed.blocks.map((b) => b.text).join('\n'));
      if (verdict) throw new IngestError(botCheckMessage(new URL(finalUrl ?? url).host, verdict));
    }
    // A license stated in the document itself (e.g. JATS) is used when no other source had one.
    if (lic.status === 'unknown' && licenseSource === 'unknown' && parsed.license) {
      lic = normalizeLicense(parsed.license);
      licenseSource = 'document-metadata';
      notes.push("The license was taken from the document's own metadata.");
    }
    if (lic.status === 'unknown' && licenseSource === 'unknown')
      notes.push(
        input.path
          ? 'License unknown for a local file. Give license when importing if you know it; until then the document is marked as not shareable.'
          : 'No license found for this URL in the OA sources. The document is marked as not shareable.',
      );
    doi ??= normalizeDoi(parsed.doi);
    const bib = parsed.bibliographic;
    authors ??= bib?.authors;
    year ??= bib?.year;
    const isbn = bib?.isbn;
    for (const [k, v] of Object.entries({ publisher: bib?.publisher, language: bib?.language, date: bib?.date }))
      if (v) metadata[k] = v;

    // Identifiers that only became known when parsing (ISBN, DOI in the file): the same book is not indexed twice.
    if (!sameId && (isbn || doi)) {
      const dup = store.findByIdentifier(doi, arxivId, isbn);
      if (dup && !input.replace)
        return this.alreadyIndexed(
          dup,
          `A document with the same ${dup.isbn && dup.isbn === isbn ? `ISBN (${isbn})` : `DOI (${doi})`} is already indexed ` +
            '(probably another copy or another version of the file). Use replace: true to replace it.',
          tags,
          existingTags,
        );
      if (dup) replaceTarget = dup;
    }

    // 9. Chunk.
    const { chunks, skipped } = chunkDocument(parsed, {
      targetChars: config.chunkTargetChars,
      overlapChars: config.chunkOverlapChars,
    });
    if (chunks.length === 0) throw new IngestError('Found no text to index in the document.');
    if (skipped > 0) notes.push(`${skipped} blocks in the reference list/acknowledgements were not indexed.`);

    // 10. Vectors.
    let vectors: Float32Array[] | undefined;
    if (this.deps.embedder) {
      progress(`Creating embeddings for ${chunks.length} chunks …`);
      const dim = await this.deps.embedder.dim();
      store.ensureVectorTable(this.deps.embedder.id, dim);
      vectors = await this.deps.embedder.embedPassages(embeddingTexts(title, chunks));
    }

    // 11. Store the original file privately and index it.
    fs.mkdirSync(config.filesDir, { recursive: true });
    const ext = path.extname(fileName) || (mediaType === 'application/pdf' ? '.pdf' : '');
    const storedFile = path.join(config.filesDir, `${hash.slice(0, 16)}${ext}`);
    fs.writeFileSync(storedFile, data);

    let status: IngestResult['status'] = 'indexed';
    // Tags carry over when a document is replaced.
    const target = sameId ?? replaceTarget;
    const carriedTags = target && input.replace ? store.getTags(target.id) : [];
    if (target && input.replace) {
      store.removeDocument(target.id);
      status = 'replaced';
    }
    const meta: DocumentMeta = {
      contentHash: hash,
      title,
      authors,
      year,
      doi,
      arxivId,
      isbn,
      sourceUrl: url ? finalUrl ?? url : undefined,
      fileName: input.path ? fileName : undefined,
      sourceType: url ? 'url' : 'file',
      mediaType,
      license: lic.license,
      licenseUrl: lic.url,
      licenseStatus: lic.status,
      licenseSource,
      oaStatus,
      parser: parsed.parser,
      pageCount: parsed.stats.pages,
      storedFile: path.relative(config.dataDir, storedFile),
      metadata: { ...metadata, parseStats: parsed.stats, embeddingModel: this.deps.embedder?.id },
    };
    let docId: number;
    try {
      docId = store.insertDocument(meta, chunks, vectors);
    } catch (err) {
      // Two simultaneous ingests of the same document: the second hits the UNIQUE index.
      const existing = store.findByHash(hash) ?? store.findByIdentifier(doi, arxivId);
      if (existing && err instanceof Error && /UNIQUE/i.test(err.message)) {
        return this.alreadyIndexed(existing, 'The document was indexed by a simultaneous call.', tags, existingTags);
      }
      throw err;
    }
    const finalTags = store.updateTags(docId, [...new Set([...carriedTags, ...tags])]);
    notes.push(...tagNotes(tags, existingTags));
    progress('Done.');
    return {
      status,
      document: summarizeDocument(store.getDocument(docId)!, finalTags),
      parse: { parser: parsed.parser, stats: parsed.stats, warnings: parsed.warnings },
      licenseTerms: lic.terms,
      notes,
    };
  }
}
