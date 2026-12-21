/**
 * Runs lookups for the evaluation questions and shows which sources were found.
 *
 *   npm run eval                       # all questions, search_papers (top 10)
 *   npm run eval -- --kb               # also search_knowledge against the local knowledge base
 *   npm run eval -- --only taa,restir  # only selected questions
 *   npm run eval -- --limit 20 --delay 5000 --file eval/questions/realtime-rendering.json
 *   npm run eval:kb                    # retrieval eval of search_knowledge on a fixed corpus (see eval/kbRetrieval.ts)
 *   npm run eval:kb -- --reingest      # index the corpus again (after changes to parsing, chunking or embeddings)
 *   npm run eval:kb -- --formulas      # with Docling formula enrichment (off by default in the eval: very slow on CPU)
 *
 * A question file with a `corpus` (eval/questions/kb-retrieval.json) runs the retrieval eval: recall@1, recall@5 and
 * MRR against the expected section and page, and the best similarity for questions the corpus does not cover.
 *
 * The script gives no answer key. It reports what was found, which APIs responded,
 * and whether known, verified sources (knownSources) turned up among the hits.
 * The result is also saved as JSON in eval/results/ (gitignored).
 */
import fs from 'node:fs';
import path from 'node:path';
import { call, connectToServer, ROOT } from '../scripts/mcpClient.js';
import { runKbRetrieval } from './kbRetrieval.js';

interface KnownSource {
  doi?: string;
  arxiv?: string;
  title: string;
  year?: number;
  verifiedVia: string;
}
interface Question {
  id: string;
  question: string;
  query: string;
  knownSources: KnownSource[];
}
interface PaperHit {
  id: string;
  title?: string;
  year?: number;
  venue?: string;
  doi?: string;
  arxivId?: string;
  foundIn: string[];
}
interface SourceStatus {
  source: string;
  status: string;
  results?: number;
  message?: string;
}

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}
const flag = (name: string) => process.argv.includes(`--${name}`);

async function main() {
  const file = path.resolve(ROOT, arg('file') ?? 'eval/questions/realtime-rendering.json');
  const limit = Number(arg('limit') ?? 10);
  const only = arg('only')?.split(',');
  const withKb = flag('kb');
  // Pause between questions to spare the APIs (Crossref's public pool is per IP).
  const delayMs = Number(arg('delay') ?? 3000);
  const spec = JSON.parse(fs.readFileSync(file, 'utf8')) as { questions: Question[]; corpus?: unknown };
  if (spec.corpus) {
    if (!withKb) throw new Error(`${path.relative(ROOT, file)} is a knowledge base retrieval eval; run it with --kb.`);
    await runKbRetrieval({
      file,
      dataDir: path.resolve(ROOT, arg('data-dir') ?? 'data/eval-kb'),
      reingest: flag('reingest'),
      formulas: flag('formulas'),
      only,
      limit,
    });
    return;
  }
  const questions = spec.questions.filter((q) => !only || only.includes(q.id));

  const client = await connectToServer();
  const results: unknown[] = [];
  const sourceOk: Record<string, number> = {};
  const sourceErr: Record<string, number> = {};
  let knownTotal = 0;
  let knownFound = 0;

  for (const [i, q] of questions.entries()) {
    if (i > 0 && delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
    console.log(`\n[${i + 1}/${questions.length}] ${q.id}: ${q.question}\n    query: "${q.query}"`);
    const res = await call<{ results: PaperHit[]; sources: SourceStatus[] }>(client, 'search_papers', { query: q.query, limit });
    if (!res.ok) {
      console.log(`    ERROR: ${res.error}`);
      results.push({ id: q.id, error: res.error });
      continue;
    }
    const hits = res.data!.results;
    for (const s of res.data!.sources) {
      if (s.status === 'ok') sourceOk[s.source] = (sourceOk[s.source] ?? 0) + 1;
      if (s.status === 'error') sourceErr[s.source] = (sourceErr[s.source] ?? 0) + 1;
    }
    console.log(
      `    sources: ${res.data!.sources.map((s) => `${s.source}=${s.status}${s.results !== undefined ? `(${s.results})` : ''}`).join(' ')}`,
    );
    hits.forEach((h, k) =>
      console.log(`    ${String(k + 1).padStart(2)}. ${h.title ?? '(untitled)'} (${h.year ?? '?'}; ${h.venue ?? '–'}) [${h.id}] ← ${h.foundIn.join('+')}`),
    );

    const known = q.knownSources.map((ks) => {
      const rank = hits.findIndex(
        (h) =>
          (ks.doi && h.doi?.toLowerCase() === ks.doi.toLowerCase()) || (ks.arxiv && h.arxivId === ks.arxiv),
      );
      return { ...ks, foundAtRank: rank >= 0 ? rank + 1 : null };
    });
    knownTotal += known.length;
    knownFound += known.filter((k) => k.foundAtRank !== null).length;
    for (const k of known)
      console.log(`    known source: ${k.title} (${k.doi ?? k.arxiv}) → ${k.foundAtRank ? `found at #${k.foundAtRank}` : `not in the top ${limit}`}`);
    if (known.length === 0) console.log('    (no verified reference for this question)');

    let kb: unknown;
    if (withKb) {
      const k = await call<{ mode: string; results: { citation: string; excerpt: string }[] }>(client, 'search_knowledge', {
        query: q.question,
        limit: 3,
      });
      kb = k.data;
      if (k.ok) {
        console.log(`    knowledge base (${k.data!.mode}):`);
        for (const r of k.data!.results) console.log(`      - ${r.citation}\n        “${r.excerpt.slice(0, 160)}…”`);
        if (k.data!.results.length === 0) console.log('      (no hits)');
      } else console.log(`    knowledge base: ERROR ${k.error}`);
    }
    results.push({ id: q.id, query: q.query, hits, sources: res.data!.sources, known, kb, ms: res.ms });
  }
  await client.close();

  console.log('\n=== Summary ===');
  console.log(`Questions: ${questions.length}`);
  console.log(`Known sources found in the top ${limit}: ${knownFound}/${knownTotal}`);
  const allSources = [...new Set([...Object.keys(sourceOk), ...Object.keys(sourceErr)])];
  for (const s of allSources) console.log(`  ${s}: ok ${sourceOk[s] ?? 0}, errors ${sourceErr[s] ?? 0}`);

  const outDir = path.join(ROOT, 'eval', 'results');
  fs.mkdirSync(outDir, { recursive: true });
  const out = path.join(outDir, `${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
  fs.writeFileSync(out, JSON.stringify({ file, limit, knownFound, knownTotal, results }, null, 2));
  console.log(`\nDetails saved in ${path.relative(ROOT, out)}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
