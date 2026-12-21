/**
 * Time and memory of re-ranking in search_knowledge, measured in-process against the eval knowledge base
 * (build it first with `npm run eval:kb`). Quality is measured by `npm run eval:kb`; this measures cost.
 *
 *   npm run rerank-bench                                   # model from RERANK_MODEL (default in src/config.ts)
 *   RERANK_MODEL=onnx-community/bge-reranker-v2-m3-ONNX npm run rerank-bench -- --candidates 50
 *   /usr/bin/time -l npm run rerank-bench                  # macOS: peak RSS of the whole process
 *
 * Every question is searched once without re-ranking and then `--repeat` times with it. The first re-ranked search
 * (model load and warm-up) is reported separately.
 */
import fs from 'node:fs';
import path from 'node:path';
import { createApp } from '../src/app.js';
import { loadConfig, loadDotEnv } from '../src/config.js';
import { searchKnowledge } from '../src/kb/search.js';
import type { RetrievalSpec } from '../eval/kbMetrics.js';
import { median } from '../eval/kbMetrics.js';
import { ROOT } from './mcpClient.js';

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

const mb = (b: number) => Math.round(b / 1024 / 1024);
const pct = (xs: number[], p: number) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(p * xs.length))]!;

async function main() {
  loadDotEnv();
  const dataDir = path.resolve(ROOT, arg('data-dir') ?? 'data/eval-kb');
  const file = path.resolve(ROOT, arg('file') ?? 'eval/questions/kb-retrieval.json');
  const repeat = Number(arg('repeat') ?? 2);
  const limit = Number(arg('limit') ?? 10);
  if (!fs.existsSync(path.join(dataDir, 'EVAL_KB'))) throw new Error(`${dataDir} is not an eval knowledge base. Run npm run eval:kb first.`);
  const env: NodeJS.ProcessEnv = { ...process.env, KB_DATA_DIR: dataDir, LOG_LEVEL: 'warn', RERANK_ENABLED: 'true' };
  if (arg('candidates')) env['RERANK_CANDIDATES'] = arg('candidates');
  const config = loadConfig(env);
  const app = createApp(config);
  const spec = JSON.parse(fs.readFileSync(file, 'utf8')) as RetrievalSpec;
  const queries = spec.questions.map((q) => q.question);
  let peak = 0;
  const sampler = setInterval(() => (peak = Math.max(peak, process.memoryUsage().rss)), 20);
  try {
    const plain: number[] = [];
    for (const q of queries) {
      const t0 = performance.now();
      await searchKnowledge(app.store, app.embedder, q, { limit, maxExcerptChars: config.maxExcerptChars });
      plain.push(performance.now() - t0);
    }
    const rssBefore = process.memoryUsage().rss;
    const opts = { limit, maxExcerptChars: config.maxExcerptChars, reranker: app.reranker, rerankCandidates: config.rerank.candidates };
    let t0 = performance.now();
    const first = await searchKnowledge(app.store, app.embedder, queries[0]!, opts);
    const firstMs = performance.now() - t0;
    if (!first.reranked) throw new Error(`Re-ranking did not run: ${first.notes.join(' ')}`);
    const rssLoaded = process.memoryUsage().rss;
    peak = rssLoaded;
    const reranked: number[] = [];
    for (let r = 0; r < repeat; r++)
      for (const q of queries) {
        t0 = performance.now();
        await searchKnowledge(app.store, app.embedder, q, opts);
        reranked.push(performance.now() - t0);
      }
    const rssAfter = process.memoryUsage().rss;
    peak = Math.max(peak, rssAfter);
    const row = (xs: number[]) => `median ${median(xs)!.toFixed(0)} ms, p90 ${pct(xs, 0.9).toFixed(0)} ms, max ${Math.max(...xs).toFixed(0)} ms`;
    console.log(
      JSON.stringify(
        {
          reranker: app.reranker?.id,
          candidates: config.rerank.candidates,
          maxLength: config.rerank.maxLength,
          searches: reranked.length,
          withoutRerank: row(plain),
          firstRerankedSearchMs: Math.round(firstMs),
          withRerank: row(reranked),
          rssMb: { beforeModel: mb(rssBefore), afterLoad: mb(rssLoaded), afterSearches: mb(rssAfter), peakSampled: mb(peak) },
        },
        null,
        2,
      ),
    );
  } finally {
    clearInterval(sampler);
    app.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exitCode = 1;
});
