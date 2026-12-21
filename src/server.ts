import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import type { App } from './app.js';
import { UnknownProfileError } from './domain.js';
import { DeleteError, deleteDocuments } from './kb/delete.js';
import { IngestError, summarizeDocument } from './kb/ingest.js';
import { ImportListError, listImportFiles } from './kb/importFiles.js';
import { searchKnowledge } from './kb/search.js';
import { normalizeTags, TAG_RULES, TagError, tagNotes } from './kb/tags.js';
import { log } from './logger.js';
import { IdentifierError } from './papers/service.js';

export const SERVER_VERSION = '0.1.0';

function ok(data: unknown): CallToolResult {
  return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
}

function fail(message: string): CallToolResult {
  return { isError: true, content: [{ type: 'text', text: message }] };
}

/** Known user errors become `isError` responses; unexpected errors are logged and reported briefly. */
async function guarded(name: string, fn: () => Promise<CallToolResult>): Promise<CallToolResult> {
  try {
    return await fn();
  } catch (err) {
    if (
      err instanceof IdentifierError ||
      err instanceof IngestError ||
      err instanceof UnknownProfileError ||
      err instanceof TagError ||
      err instanceof DeleteError ||
      err instanceof ImportListError
    )
      return fail(err.message);
    log.error(`Tool ${name} failed`, err);
    return fail(`${name} failed: ${err instanceof Error ? err.message : String(err)}`);
  }
}

const year = z.number().int().min(1900).max(2100);
const LICENSE_STATUS = z.enum(['open', 'restricted', 'unknown']);
const TAGS = z
  .array(z.string())
  .max(20)
  .describe('Tags in kebab-case, e.g. ["running", "strength-training"]. Run list_tags first and reuse existing ones.');
/** Stays well below the time MCP clients usually allow for one tool call (claude.ai stops after about four minutes). */
const DEFAULT_INGEST_WAIT_S = 60;
const MAX_INGEST_WAIT_S = 120;
const TAGS_MODE = z.enum(['any', 'all']).default('any').describe('any: at least one of the tags (default). all: every tag.');

export function createServer(app: App): McpServer {
  const d = app.domain;
  const profiles = app.domains.list();
  const profileIds = app.domains.ids() as [string, ...string[]];
  const server = new McpServer(
    { name: 'shelf', version: SERVER_VERSION },
    {
      instructions:
        'Shelf: research lookup and a private knowledge base with citations.\n' +
        `Domain profiles for search_papers: ${profiles.map((p) => `${p.id} (${p.name})`).join(', ')}. ` +
        `The default is ${d.id}; choose another with the profile parameter, and see list_profiles for details.\n` +
        'Typical flow: search_papers → get_paper (quality signals) → find_open_access → ingest_document → search_knowledge.\n' +
        'Local files: the user puts PDF, EPUB, Markdown and HTML files in the import folder (a network share on the server). ' +
        'Run list_import_files to see what is there and what is already indexed, and pass its `path` to ingest_document. ' +
        'Do not guess paths.\n' +
        'Indexing runs in the background: if ingest_document returns a jobId, the document is still being parsed; ' +
        'check it later with ingest_status instead of starting it again.\n' +
        'Tags: run list_tags before tagging, and reuse existing tags instead of creating synonyms. ' +
        'Use the tags filter in search_knowledge and list_documents to narrow down to a topic.\n' +
        'Rules: Use only legal sources (open APIs, open full text, the user\'s own files). Do not try to get around paywalls, ' +
        'logins, bot checks or DRM, and do not use shadow libraries. Documents with an unknown license are not free to share. ' +
        'Quality signals are shown separately; citations measure attention, not validity. ' +
        'Always cite the source (title, DOI/URL, page/section) when you use excerpts from search_knowledge.',
    },
  );

  server.registerTool(
    'search_papers',
    {
      title: 'Search for research papers',
      description:
        'Searches OpenAlex, Semantic Scholar, Crossref and arXiv at once and merges hits on DOI/arXiv ID. ' +
        'Use English technical terms for the best coverage. Filters for year and venue; venue can be an alias from the profile ' +
        '(see list_profiles). The domain profile limits arXiv categories, Semantic Scholar fields of study and which sources are used; ' +
        `the default is ${d.id}. The response shows which sources answered; one source being down does not stop the search.`,
      inputSchema: {
        query: z.string().min(2).describe('Topic or search terms'),
        profile: z.enum(profileIds).optional().describe(`Domain profile. Default: ${d.id}`),
        yearFrom: year.optional().describe('Earliest publication year'),
        yearTo: year.optional().describe('Latest publication year'),
        venue: z.string().optional().describe('Venue or an alias from the profile, e.g. "HPG", "BJSM", "NeurIPS"'),
        limit: z.number().int().min(1).max(50).default(10),
        useDomainFilters: z.boolean().default(true).describe("Limit to the profile's fields of study, categories and sources"),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    (args) =>
      guarded('search_papers', async () => {
        if (args.yearFrom && args.yearTo && args.yearFrom > args.yearTo) return fail('yearFrom cannot be after yearTo.');
        return ok(await app.papers.search(args.query, args));
      }),
  );

  server.registerTool(
    'list_profiles',
    {
      title: 'List domain profiles',
      description:
        'Shows the domain profiles search_papers can use (the profile parameter): fields of study, arXiv categories, sources, venue aliases and example queries.',
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    () =>
      guarded('list_profiles', async () =>
        ok({
          default: d.id,
          profiles: profiles.map((p) => ({
            id: p.id,
            name: p.name,
            description: p.description,
            default: p.id === d.id,
            sources: p.sources ?? 'all',
            arxivCategories: p.arxivCategories,
            semanticScholarFieldsOfStudy: p.semanticScholarFieldsOfStudy,
            openalexFilter: p.openalexFilter,
            venueAliases: Object.keys(p.venueAliases),
            exampleQueries: p.exampleQueries,
          })),
        }),
      ),
  );

  server.registerTool(
    'get_paper',
    {
      title: 'Get a paper with quality signals',
      description:
        'Metadata, abstract and quality signals for one paper: citations per source, citations per year, influential citations, ' +
        'venue and year, retractions and links to code/data. The signals are shown separately without a combined score, ' +
        'and missing signals are listed with the reason. Accepts a DOI, arXiv ID, OpenAlex ID (W…) or Semantic Scholar ID.',
      inputSchema: {
        id: z.string().min(3).describe('DOI, arXiv ID, OpenAlex ID or Semantic Scholar ID (URLs are accepted too)'),
        includeAbstract: z.boolean().default(true),
        includeRecommendations: z.boolean().default(false).describe('Include recommended papers from Semantic Scholar'),
        recommendationLimit: z.number().int().min(1).max(20).default(5),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    (args) => guarded('get_paper', async () => ok(await app.papers.getPaper(args.id, args))),
  );

  server.registerTool(
    'get_citations',
    {
      title: 'Citations and references',
      description:
        'Papers that cite a paper (direction=citations) or that it references itself (direction=references), with pagination. ' +
        'Semantic Scholar is used first (it marks influential citations); OpenAlex is the fallback. Use nextOffset for the next page.',
      inputSchema: {
        id: z.string().min(3),
        direction: z.enum(['citations', 'references']).default('citations'),
        limit: z.number().int().min(1).max(100).default(20),
        offset: z.number().int().min(0).max(9999).default(0),
      },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    (args) =>
      guarded('get_citations', async () => ok(await app.papers.getCitations(args.id, args.direction, args.offset, args.limit))),
  );

  server.registerTool(
    'find_open_access',
    {
      title: 'Find legal full text',
      description:
        'Finds legal open full text for a paper via Unpaywall, OpenAlex, Semantic Scholar and arXiv, with license, ' +
        'version and OA status per location. License status: open (CC/public domain), restricted (may be read, not shared), ' +
        'unknown (not free to share). Never returns links to shadow libraries.',
      inputSchema: { id: z.string().min(3).describe('DOI or arXiv ID') },
      annotations: { readOnlyHint: true, openWorldHint: true },
    },
    (args) => guarded('find_open_access', async () => ok(await app.papers.findOpenAccess(args.id))),
  );

  server.registerTool(
    'ingest_document',
    {
      title: 'Index a document in the knowledge base',
      description:
        'Downloads a document from a legal URL, or imports a local file from an allowed import folder, then parses (Docling), ' +
        'chunks and indexes it. With only paperId the server finds the best legal PDF itself via find_open_access. ' +
        'The same file or the same DOI/arXiv ID is not indexed twice (use replace=true to replace it). ' +
        'Respects robots.txt and gives up at logins, paywalls and bot checks. License and OA status are stored for every document. ' +
        'Tags are welcome; run list_tags first and reuse existing tags. ' +
        'Indexing runs as a background job, one document at a time. The call waits up to waitSeconds and returns the result ' +
        'if it is done by then. Long PDFs can take many minutes: then the response has status "queued" or "running" and a ' +
        'jobId, the job keeps running on the server, and ingest_status shows when it is done. Do not start the same file again ' +
        'while it is running; a repeated call joins the running job.',
      inputSchema: {
        url: z.string().url().optional().describe('Legal URL to a PDF/HTML'),
        path: z.string().optional().describe('Local file (relative to the first import folder, or absolute inside an import folder)'),
        paperId: z.string().optional().describe('DOI/arXiv ID for metadata and license, or on its own to fetch open full text'),
        title: z.string().optional(),
        license: z.string().optional().describe('Known license, e.g. "cc-by-4.0" or a license URL (for your own files)'),
        replace: z.boolean().default(false),
        tags: TAGS.optional(),
        waitSeconds: z
          .number()
          .int()
          .min(0)
          .max(MAX_INGEST_WAIT_S)
          .default(DEFAULT_INGEST_WAIT_S)
          .describe(
            `How long to wait for the result before returning a jobId (default ${DEFAULT_INGEST_WAIT_S}). ` +
              'Use 0 to queue several documents quickly.',
          ),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    (args, extra) =>
      guarded('ingest_document', async () => {
        const { waitSeconds, ...input } = args;
        app.ingestor.precheck(input);
        const token = extra._meta?.progressToken;
        let step = 0;
        const progress = (message: string) => {
          if (token === undefined) return;
          void extra
            .sendNotification({ method: 'notifications/progress', params: { progressToken: token, progress: ++step, message } })
            .catch(() => undefined);
        };
        const { job, joined } = app.ingestJobs.submit(input);
        const state = (await app.ingestJobs.wait(job.jobId, waitSeconds * 1000, progress)) ?? job;
        const notes = joined
          ? ['A job for the same source was already queued or running; this call joined it. Tags and other options from this call were not applied.']
          : [];
        if (state.status === 'done' && state.result)
          return ok(notes.length > 0 ? { ...state.result, notes: [...notes, ...state.result.notes] } : state.result);
        if (state.status === 'failed') return fail(state.error ?? 'ingest_document failed.');
        return ok({
          status: state.status,
          jobId: state.jobId,
          source: state.source,
          queuePosition: state.queuePosition,
          lastMessage: state.lastMessage,
          elapsedS: state.elapsedS,
          notes: [
            ...notes,
            `Not done after ${waitSeconds} s. The job keeps running on the server; call ingest_status with this jobId to see when it is done.`,
          ],
        });
      }),
  );

  server.registerTool(
    'ingest_status',
    {
      title: 'Status of indexing jobs',
      description:
        'Shows the state of background jobs started by ingest_document: queued, running (with the latest progress message and ' +
        'elapsed time), done (with the result) or failed (with the error). With jobId it shows one job; without it, it lists ' +
        'active jobs first and then recently finished ones. Jobs are kept in memory and are lost if the server restarts; ' +
        'check list_documents or list_import_files then.',
      inputSchema: {
        jobId: z.string().optional().describe('jobId from ingest_document. Leave out to list all jobs.'),
        waitSeconds: z
          .number()
          .int()
          .min(0)
          .max(MAX_INGEST_WAIT_S)
          .default(0)
          .describe('With jobId: wait up to this long for the job to finish before answering.'),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    (args) =>
      guarded('ingest_status', async () => {
        if (!args.jobId) return ok({ jobs: app.ingestJobs.list() });
        const job = await app.ingestJobs.wait(args.jobId, args.waitSeconds * 1000);
        if (!job)
          return fail(
            `No job with id ${args.jobId}. Jobs are forgotten when the server restarts; check list_documents or list_import_files.`,
          );
        return ok(job);
      }),
  );

  server.registerTool(
    'search_knowledge',
    {
      title: 'Search the knowledge base',
      description:
        'Hybrid search (keywords/BM25 + vectors) in the local knowledge base, re-ranked by a cross-encoder unless that is turned off. Returns short excerpts (never whole documents) ' +
        'with title, DOI/arXiv/URL, page and section, a ready-made citation and license status. Questions can be asked in English or other languages such as Norwegian.',
      inputSchema: {
        query: z.string().min(2),
        limit: z.number().int().min(1).max(20).default(8),
        documentIds: z.array(z.number().int()).optional().describe('Limit to these documents (id from list_documents)'),
        licenseStatus: LICENSE_STATUS.optional(),
        tags: TAGS.optional().describe('Limit to documents with these tags (see list_tags)'),
        tagsMode: TAGS_MODE,
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    (args) =>
      guarded('search_knowledge', async () =>
        ok(
          await searchKnowledge(app.store, app.embedder, args.query, {
            limit: args.limit,
            maxExcerptChars: app.config.maxExcerptChars,
            documentIds: args.documentIds,
            licenseStatus: args.licenseStatus,
            tags: normalizeTags(args.tags),
            tagsMode: args.tagsMode,
            reranker: app.reranker,
            rerankCandidates: app.config.rerank.candidates,
          }),
        ),
      ),
  );

  server.registerTool(
    'list_documents',
    {
      title: 'List indexed documents',
      description:
        'Shows what is indexed in the knowledge base, with license, license status, source, tags and time. Newest first. ' +
        'Can be filtered by tags.',
      inputSchema: {
        limit: z.number().int().min(1).max(200).default(50),
        offset: z.number().int().min(0).default(0),
        licenseStatus: LICENSE_STATUS.optional(),
        tags: TAGS.optional().describe('Only documents with these tags (see list_tags)'),
        tagsMode: TAGS_MODE,
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    (args) =>
      guarded('list_documents', async () => {
        const { rows, total } = app.store.listDocuments({ ...args, tags: normalizeTags(args.tags) });
        const tags = app.store.tagsFor(rows.map((r) => r.id));
        return ok({
          total,
          offset: args.offset,
          documents: rows.map((r) => summarizeDocument(r, tags.get(r.id) ?? [])),
          vectorIndex: app.store.vectorModel() ?? (app.embedder ? 'not created yet' : 'off'),
          reranker: app.reranker?.id ?? 'off',
        });
      }),
  );

  server.registerTool(
    'list_tags',
    {
      title: 'List tags',
      description:
        'All tags in the knowledge base with the number of documents. Run this before tagging, and reuse existing tags ' +
        'instead of creating new ones with the same meaning (e.g. "running" instead of "jogging").',
      inputSchema: {},
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    () => guarded('list_tags', async () => ok({ tags: app.store.listTags(), rules: TAG_RULES })),
  );

  server.registerTool(
    'tag_documents',
    {
      title: 'Add or remove tags',
      description:
        'Adds and/or removes tags on documents in the knowledge base (id from list_documents). Only changes the tags, ' +
        'not the text, chunks or vectors. Run list_tags first and reuse existing tags. ' +
        `${TAG_RULES} The response warns about new tags that resemble existing ones.`,
      inputSchema: {
        documentIds: z.array(z.number().int()).min(1).max(200),
        add: TAGS.optional(),
        remove: TAGS.optional(),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    (args) =>
      guarded('tag_documents', async () => {
        const add = normalizeTags(args.add);
        const remove = normalizeTags(args.remove);
        if (add.length === 0 && remove.length === 0) return fail('Give at least one tag in add or remove.');
        const ids = [...new Set(args.documentIds)];
        const missing = ids.filter((id) => !app.store.getDocument(id));
        if (missing.length > 0) return fail(`Document ${missing.join(', ')} not found. Nothing was changed.`);
        const existing = app.store.listTags().map((t) => t.tag);
        const documents = ids.map((id) => ({
          id,
          title: app.store.getDocument(id)!.title ?? undefined,
          tags: app.store.updateTags(id, add, remove),
        }));
        return ok({ documents, notes: tagNotes(add, existing) });
      }),
  );

  server.registerTool(
    'list_import_files',
    {
      title: 'List files in the import folder',
      description:
        'Lists the files the user has put in the import folder (PDF, EPUB, Markdown, HTML and more), including subfolders, ' +
        'with size, date, whether ingest_document can parse them, and whether a document with the same file name is already ' +
        'indexed. Each `path` can be passed straight to ingest_document. Use onlyNew=true to see only what is left to index. ' +
        'Read-only; hidden files and symbolic links are skipped.',
      inputSchema: {
        folder: z.string().optional().describe('Only this subfolder of the import folder, e.g. "sources"'),
        onlyNew: z.boolean().default(false).describe('Only supported files that are not indexed yet'),
        limit: z.number().int().min(1).max(1000).default(200),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    (args) => guarded('list_import_files', async () => ok(listImportFiles(app.config, app.store, args))),
  );

  server.registerTool(
    'delete_documents',
    {
      title: 'Delete documents from the knowledge base',
      description:
        'Deletes documents (id from list_documents) with their chunks, keyword index, vectors, tags and the private copy of the file. ' +
        'The file in the import folder is not touched, so the document can be added again. Without confirm=true it only shows what ' +
        'would be deleted. Show the user the preview and get confirmation before deleting. If any of the IDs do not exist, nothing is deleted.',
      inputSchema: {
        documentIds: z.array(z.number().int()).min(1).max(50),
        confirm: z.boolean().default(false).describe('true deletes. false (default) only shows what would be deleted.'),
      },
      annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    },
    (args) =>
      guarded('delete_documents', async () => {
        const result = deleteDocuments(app.store, app.config, args.documentIds, args.confirm);
        if (result.deleted) log.info(`delete_documents: deleted ${result.documents.map((d) => d.id).join(', ')}`);
        return ok(result);
      }),
  );

  return server;
}
