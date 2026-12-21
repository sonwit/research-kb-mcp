/**
 * Retrieval evaluation for search_knowledge against a fixed corpus of openly licensed arXiv papers.
 * Started from eval/run.ts when the question file has a `corpus` (`npm run eval:kb`).
 *
 * 1. Checks the license of every paper via arXiv OAI-PMH, as scripts/pdf-report.ts does, and stops unless it is CC BY/CC0.
 * 2. Indexes the pinned versions into a separate knowledge base (default data/eval-kb, gitignored) through the
 *    MCP server. An existing eval index is kept; --reingest empties it first and builds it again from scratch.
 * 3. Asks every question with search_knowledge and scores the hits against the expected sections and pages.
 * 4. Measures the raw vector similarity of the nearest chunk for every question (for a relevance threshold).
 *
 * Full text only lives in the eval knowledge base under data/. The repository only holds IDs, licenses and questions.
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { Client } from '@modelcontextprotocol/sdk/client/index.js';
import Database from 'better-sqlite3';
import { createApp } from '../src/app.js';
import { loadConfig, loadDotEnv, type AppConfig } from '../src/config.js';
import { normalizeLicense } from '../src/papers/license.js';
import { call, connectToServer, ROOT } from '../scripts/mcpClient.js';
import {
  formatReport,
  median,
  scoreQuestion,
  sectionMatches,
  type QuestionResult,
  type RetrievalQuestion,
  type RetrievalSpec,
  type SearchHit,
} from './kbMetrics.js';

export interface KbEvalOptions {
  file: string;
  dataDir: string;
  reingest: boolean;
  only?: string[];
  limit: number;
  /** Docling formula enrichment. Off by default: it takes minutes per formula on CPU and hardly changes text retrieval. */
  formulas: boolean;
}

interface DocSummary {
  id: number;
  arxivId?: string;
  sourceUrl?: string;
  license?: string;
  licenseStatus: string;
  pages?: number;
  chunks: number;
}

interface IngestState {
  status: 'queued' | 'running' | 'done' | 'failed' | 'indexed' | 'already_indexed' | 'replaced';
  jobId?: string;
  error?: string;
  result?: { status: string; document: DocSummary };
  document?: DocSummary;
}

/** Marks a folder as an eval knowledge base that --reingest may empty. */
const MARKER = 'EVAL_KB';
const SETUP_FILE = 'eval-setup.json';
/** What --reingest removes. The embedding model (models/) is kept. */
const INDEX_FILES = ['kb.sqlite', 'kb.sqlite-wal', 'kb.sqlite-shm', 'cache.sqlite', 'cache.sqlite-wal', 'cache.sqlite-shm', 'files', SETUP_FILE];

type Setup = Record<string, string | number | boolean>;

/** Version of the server code: the git tree hash of src/ (unchanged by docs-only commits), marked if src/ has local changes. */
function sourceVersion(): string {
  try {
    const tree = execFileSync('git', ['rev-parse', '--short', 'HEAD:src'], { cwd: ROOT, encoding: 'utf8' }).trim();
    const dirty = execFileSync('git', ['status', '--porcelain', '--', 'src'], { cwd: ROOT, encoding: 'utf8' }).trim();
    return dirty ? `${tree}+local changes` : tree;
  } catch {
    return 'unknown';
  }
}

/** Dependencies decide the embedding runtime too, so a change in package-lock.json is tracked. */
function lockfileHash(): string {
  try {
    return createHash('sha256').update(fs.readFileSync(path.join(ROOT, 'package-lock.json'))).digest('hex').slice(0, 12);
  } catch {
    return 'unknown';
  }
}

async function doclingVersion(url: string): Promise<string> {
  try {
    const res = await fetch(`${url}/version`, { signal: AbortSignal.timeout(5000) });
    const v = (await res.json()) as Record<string, string>;
    return `docling-serve ${v['docling-serve'] ?? '?'}, docling ${v['docling'] ?? '?'}`;
  } catch {
    return 'unknown';
  }
}

/** The settings and code that decide what gets indexed and how it is searched. */
async function describeSetup(c: AppConfig): Promise<Setup> {
  return {
    srcTree: sourceVersion(),
    packageLock: lockfileHash(),
    embedding: `${c.embedding.provider}:${c.embedding.model}`,
    chunkTargetChars: c.chunkTargetChars,
    chunkOverlapChars: c.chunkOverlapChars,
    docling: await doclingVersion(c.docling.url),
    doclingFormulaEnrichment: c.docling.formulaEnrichment,
    doclingOcr: c.docling.ocr,
  };
}

/** Empties an eval knowledge base. Refuses folders that are not marked as one, so the real knowledge base is never touched. */
function emptyEvalIndex(dataDir: string) {
  const entries = fs.existsSync(dataDir) ? fs.readdirSync(dataDir).filter((f) => f !== 'models') : [];
  if (entries.length > 0 && !entries.includes(MARKER))
    throw new Error(`${dataDir} is not empty and has no ${MARKER} file, so it was not made by the eval. Refusing to empty it.`);
  for (const f of INDEX_FILES) fs.rmSync(path.join(dataDir, f), { recursive: true, force: true });
}

async function checkLicenses(spec: RetrievalSpec, config: AppConfig): Promise<boolean> {
  const app = createApp(config);
  let allOpen = true;
  try {
    for (const p of spec.corpus) {
      const url = await app.sources.arxiv?.license(p.arxiv);
      const lic = normalizeLicense(url);
      const ok = lic.status === 'open' && /creativecommons\.org\/(licenses\/by\/|publicdomain\/zero\/)/.test(url ?? '');
      const changed = url !== p.license ? ` (the question file says ${p.license})` : '';
      console.log(`  arXiv:${p.arxiv}${p.version} ${url ?? 'unknown'} → ${lic.license ?? '?'} ${ok ? 'ok' : 'NOT CC BY/CC0'}${changed}`);
      if (!ok) allOpen = false;
    }
  } finally {
    app.close();
  }
  return allOpen;
}

async function ingest(client: Client, url: string, arxiv: string): Promise<DocSummary> {
  const first = await call<IngestState & DocSummary>(
    client,
    'ingest_document',
    { url, paperId: `arXiv:${arxiv}`, tags: ['eval'], waitSeconds: 120 },
    { timeoutMs: 600_000 },
  );
  if (!first.ok) throw new Error(`ingest_document arXiv:${arxiv}: ${first.error}`);
  let state: IngestState = first.data!;
  // Finished in time: the result itself. Otherwise a job to poll.
  while (state.jobId && (state.status === 'queued' || state.status === 'running')) {
    const s = await call<IngestState>(client, 'ingest_status', { jobId: state.jobId, waitSeconds: 120 }, { timeoutMs: 600_000 });
    if (!s.ok) throw new Error(`ingest_status: ${s.error}`);
    state = s.data!;
    if (state.status === 'failed') throw new Error(`ingest arXiv:${arxiv} failed: ${state.error}`);
  }
  const status = state.result?.status ?? state.status;
  const doc = state.document ?? state.result?.document;
  if (status !== 'indexed' || !doc)
    throw new Error(`ingest arXiv:${arxiv}: expected a new document, got ${JSON.stringify(state).slice(0, 300)}`);
  return doc;
}

/** Nearest chunk in the whole index per question, from the raw vector search (no fusion, no per-document cap). */
async function topVectorSimilarities(config: AppConfig, queries: string[]): Promise<(number | null)[]> {
  const app = createApp(config);
  try {
    if (!app.embedder || !app.store.hasVectors()) return queries.map(() => null);
    const out: (number | null)[] = [];
    for (const q of queries) {
      const [top] = app.store.vectorSearch(await app.embedder.embedQuery(q), 1);
      out.push(top ? Math.round((1 - top.distance) * 1000) / 1000 : null);
    }
    return out;
  } finally {
    app.close();
  }
}

/**
 * Expected locations that no chunk in the index matches. After a change to parsing or chunking these questions cannot
 * be answered any more, and the question file has to be updated, so they are reported instead of silently scoring 0.
 */
function unreachableLocations(dbPath: string, questions: RetrievalQuestion[]): string[] {
  const db = new Database(dbPath, { readonly: true });
  try {
    const rows = db
      .prepare('SELECT d.arxiv_id AS arxiv, c.section, c.page_start AS p0, c.page_end AS p1 FROM chunks c JOIN documents d ON d.id = c.document_id')
      .all() as { arxiv: string; section: string | null; p0: number | null; p1: number | null }[];
    const out: string[] = [];
    for (const q of questions)
      for (const l of q.expect?.locations ?? []) {
        const found = rows.some(
          (r) =>
            r.arxiv === q.expect!.arxiv &&
            sectionMatches(r.section ?? undefined, l.section) &&
            r.p0 !== null &&
            l.pages.some((p) => p >= r.p0! && p <= (r.p1 ?? r.p0!)),
        );
        if (!found) out.push(`${q.id}: "${l.section}" p. ${l.pages.join(', ')}`);
      }
    return out;
  } finally {
    db.close();
  }
}

export async function runKbRetrieval(opts: KbEvalOptions): Promise<void> {
  const spec = JSON.parse(fs.readFileSync(opts.file, 'utf8')) as RetrievalSpec;
  const questions = spec.questions.filter((q) => !opts.only || opts.only.includes(q.id));
  console.log(`Corpus: ${spec.corpus.length} papers, ${questions.length} questions, knowledge base in ${path.relative(ROOT, opts.dataDir)}`);

  // The server and the in-process checks use the same overrides, and the report shows the resulting config.
  loadDotEnv();
  const serverEnv = { KB_DATA_DIR: opts.dataDir, DOCLING_FORMULA_ENRICHMENT: String(opts.formulas) };
  const config = loadConfig({ ...process.env, ...serverEnv });
  if (path.resolve(config.dataDir) === path.resolve(loadConfig().dataDir))
    throw new Error('The eval must not use the regular knowledge base. Give another --data-dir.');

  if (opts.reingest) emptyEvalIndex(opts.dataDir);
  const fresh = !fs.existsSync(path.join(opts.dataDir, 'kb.sqlite'));
  fs.mkdirSync(opts.dataDir, { recursive: true });
  if (fresh) fs.writeFileSync(path.join(opts.dataDir, MARKER), 'Knowledge base for npm run eval:kb. --reingest empties this folder.\n');

  const setup = await describeSetup(config);
  console.log(`Setup: ${JSON.stringify(setup)}`);
  console.log('\nLicenses (arXiv OAI-PMH):');
  if (!(await checkLicenses(spec, config))) {
    console.log('Aborting: the corpus must only contain CC BY or CC0 papers.');
    process.exitCode = 1;
    return;
  }

  // Run the server from source, so a stale dist/ is never what gets measured.
  const client = await connectToServer(serverEnv, { useSource: true });
  const results: QuestionResult[] = [];
  const details: Record<string, unknown>[] = [];
  let vectorIndex: string | undefined;
  let reranker: string | undefined;
  const notReranked: string[] = [];
  let chunks = 0;
  const ingestTimes: { arxiv: string; seconds: number; pages?: number; chunks: number }[] = [];
  try {
    const listed = await call<{ documents: DocSummary[] }>(client, 'list_documents', { limit: 200 });
    if (!listed.ok) throw new Error(`list_documents: ${listed.error}`);
    const have = new Map(listed.data!.documents.map((d) => [d.arxivId, d]));

    console.log('\nIngest:');
    for (const p of spec.corpus) {
      const url = `https://arxiv.org/pdf/${p.arxiv}${p.version}`;
      const existing = have.get(p.arxiv);
      if (existing) {
        if (existing.sourceUrl !== url)
          throw new Error(`arXiv:${p.arxiv} is indexed from ${existing.sourceUrl}, not ${url}. Run with --reingest.`);
        console.log(`  arXiv:${p.arxiv}${p.version} already indexed (${existing.chunks} chunks), kept`);
        continue;
      }
      const t0 = Date.now();
      const doc = await ingest(client, url, p.arxiv);
      const seconds = (Date.now() - t0) / 1000;
      ingestTimes.push({ arxiv: p.arxiv, seconds, pages: doc.pages, chunks: doc.chunks });
      console.log(`  arXiv:${p.arxiv}${p.version} ${seconds.toFixed(0)} s, ${doc.pages ?? '?'} pages, ${doc.chunks} chunks, ${doc.license} (${doc.licenseStatus})`);
      if (doc.licenseStatus !== 'open') throw new Error(`arXiv:${p.arxiv} was stored with license status ${doc.licenseStatus}`);
    }
    if (ingestTimes.length > 0) {
      const sum = (f: (t: (typeof ingestTimes)[number]) => number) => ingestTimes.reduce((s, t) => s + f(t), 0);
      console.log(
        `  total: ${sum((t) => t.seconds).toFixed(0)} s for ${ingestTimes.length} papers, ${sum((t) => t.pages ?? 0)} pages, ${sum((t) => t.chunks)} chunks`,
      );
    }

    // Remember which settings and code the index was built with, and warn when they differ from the current ones.
    const setupFile = path.join(opts.dataDir, SETUP_FILE);
    if (fresh) fs.writeFileSync(setupFile, JSON.stringify(setup, null, 2));
    else if (!fs.existsSync(setupFile)) console.log('  WARNING: unknown settings for this index. Run with --reingest.');
    else {
      const built = JSON.parse(fs.readFileSync(setupFile, 'utf8')) as Setup;
      const changed = Object.keys(setup).filter((k) => built[k] !== setup[k]);
      if (changed.length > 0)
        console.log(
          `  WARNING: the index was built with other settings or code (${changed.map((k) => `${k}: ${built[k]} → ${setup[k]}`).join(', ')}). ` +
            'Run with --reingest if the change affects parsing, chunking or embeddings.',
        );
      if (ingestTimes.length > 0) console.log('  WARNING: papers were added to an existing index. Run with --reingest for a clean baseline.');
    }

    const after = await call<{ documents: DocSummary[]; vectorIndex: string; reranker: string }>(client, 'list_documents', { limit: 200 });
    const docs = after.data?.documents ?? [];
    const missing = spec.corpus.filter((p) => !docs.some((d) => d.arxivId === p.arxiv));
    if (missing.length > 0) throw new Error(`Not indexed: ${missing.map((p) => p.arxiv).join(', ')}`);
    const extra = docs.filter((d) => !spec.corpus.some((p) => p.arxiv === d.arxivId));
    if (extra.length > 0) console.log(`  WARNING: ${extra.length} documents outside the corpus are in the eval knowledge base and affect the results`);
    chunks = docs.reduce((s, d) => s + d.chunks, 0);
    vectorIndex = after.data?.vectorIndex;
    reranker = after.data?.reranker;
    console.log(`  knowledge base: ${docs.length} documents, ${docs.reduce((s, d) => s + (d.pages ?? 0), 0)} pages, ${chunks} chunks, vector index ${vectorIndex}`);
    console.log(`  re-ranking: ${reranker}${reranker && reranker !== 'off' ? `, ${config.rerank.candidates} candidates, max ${config.rerank.maxLength} tokens` : ''}`);

    for (const q of questions) {
      const res = await call<{ mode: string; reranked: boolean; notes: string[]; results: SearchHit[] }>(client, 'search_knowledge', {
        query: q.question,
        limit: opts.limit,
      });
      if (!res.ok) throw new Error(`search_knowledge (${q.id}): ${res.error}`);
      // Without this, a model that fails to load gives the baseline numbers under the re-ranker's name.
      if (reranker && reranker !== 'off' && !res.data!.reranked && res.data!.results.length > 0) notReranked.push(q.id);
      results.push(scoreQuestion(q, res.data!.results));
      details.push({ mode: res.data!.mode, ms: res.ms, hits: res.data!.results.map((h) => ({ ...h.source, ...h.location, ...h.score })) });
    }
  } finally {
    await client.close();
  }

  // The server has stopped; read the same index in-process.
  const unreachable = unreachableLocations(config.kbDbPath, questions);
  for (const u of unreachable) console.log(`  WARNING: no chunk matches the expected location ${u}`);
  const top = await topVectorSimilarities(config, questions.map((q) => q.question));
  console.log('\nQuestions:');
  results.forEach((r, i) => {
    r.topVectorSimilarity = top[i] ?? null;
    Object.assign(details[i]!, r);
    const outcome = r.covered ? (r.rank ? `#${r.rank}` : `– (paper at ${r.docRank ? `#${r.docRank}` : '–'})`) : 'no coverage';
    console.log(
      `  ${r.id.padEnd(24)} ${outcome.padEnd(20)} top vector sim ${r.topVectorSimilarity?.toFixed(3) ?? '–'}  top hit: ${r.top1?.arxivId ?? '–'} ${r.top1?.pages ?? ''} ${(r.top1?.section ?? '').slice(0, 60)}`,
    );
  });

  const ms = details.map((d) => d['ms'] as number).sort((a, b) => a - b);
  const timing = `Time per search_knowledge call over MCP (${ms.length} calls, sequential): median ${median(ms)} ms, p90 ${ms[Math.min(ms.length - 1, Math.floor(0.9 * ms.length))]} ms, max ${ms[ms.length - 1]} ms. The first call includes loading the models.`;
  const rerankWarning =
    notReranked.length > 0
      ? `\n\nWARNING: re-ranking is on (${reranker}) but did not run for ${notReranked.length} of ${questions.length} questions (${notReranked.join(', ')}). See the server log. These numbers are not a re-ranking result.`
      : '';
  const report = `${formatReport(results, questions)}\n\n${timing}${rerankWarning}`;
  console.log(`\n=== Result (top ${opts.limit}) ===\n\n${report}`);

  const outDir = path.join(ROOT, 'eval', 'results');
  fs.mkdirSync(outDir, { recursive: true });
  const out = path.join(outDir, `kb-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
  fs.writeFileSync(out, JSON.stringify({ file: opts.file, setup, vectorIndex, reranker, rerank: config.rerank, chunks, ingestTimes, report, results: details }, null, 2));
  console.log(`\nDetails saved in ${path.relative(ROOT, out)}`);
}
