/**
 * Tests PDF parsing on an openly licensed paper and reports how formulas, tables and
 * figures are handled. Does not store full text; only prints statistics and short excerpts.
 *
 *   npm run pdf-report                         # arXiv:2308.04079 (CC BY 4.0), with and without formula enrichment
 *   npm run pdf-report -- --arxiv 2308.04079 --mode formulas|plain|both
 *
 * Requires network access and docling-serve (docker compose up -d docling).
 */
import { createApp } from '../src/app.js';
import { loadConfig, loadDotEnv } from '../src/config.js';
import { chunkDocument } from '../src/kb/chunker.js';
import { downloadDocument } from '../src/kb/fetchDocument.js';
import { normalizeLicense } from '../src/papers/license.js';
import { DoclingParser } from '../src/parsers/docling.js';
import type { ParsedDocument } from '../src/parsers/types.js';

function arg(name: string, def: string): string {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1]! : def;
}

function report(label: string, parsed: ParsedDocument, seconds: number, chunkCount: number) {
  const s = parsed.stats;
  console.log(`\n=== ${label} ===`);
  console.log(`Parser: ${parsed.parser}`);
  console.log(`Time: ${seconds.toFixed(0)} s | pages: ${s.pages} | blocks: ${parsed.blocks.length} | chunks: ${chunkCount}`);
  console.log(`Formulas: ${s.formulas} (LaTeX: ${s.formulasWithLatex}) | tables: ${s.tables} | figures: ${s.pictures} | skipped: ${s.skippedBlocks}`);
  const headings = parsed.blocks.filter((b) => b.kind === 'heading');
  console.log(`Headings (${headings.length}): ${headings.map((h) => `${'#'.repeat(h.level ?? 1)} ${h.text}`).slice(0, 12).join(' | ')}`);
  const formulas = parsed.blocks.filter((b) => b.kind === 'formula').slice(0, 3);
  for (const f of formulas) console.log(`  formula (p. ${f.page}): ${f.text.slice(0, 140)}`);
  const table = parsed.blocks.find((b) => b.kind === 'table');
  if (table) console.log(`  first table (p. ${table.page}):\n    ${table.text.split('\n').slice(0, 4).join('\n    ').slice(0, 500)}`);
  const caption = parsed.blocks.find((b) => b.kind === 'caption');
  if (caption) console.log(`  first caption (p. ${caption.page}): ${caption.text.slice(0, 160)}`);
  for (const w of parsed.warnings) console.log(`  warning: ${w}`);
}

async function main() {
  const arxivId = arg('arxiv', '2308.04079');
  const mode = arg('mode', 'both');
  loadDotEnv();
  const app = createApp(loadConfig());
  try {
    const licenseUrl = await app.sources.arxiv?.license(arxivId);
    const lic = normalizeLicense(licenseUrl);
    console.log(`arXiv:${arxivId} license: ${licenseUrl ?? 'unknown'} → ${lic.license ?? '?'} (${lic.status})`);
    if (lic.status !== 'open') {
      console.log('Aborting: the test must only be run on openly licensed papers.');
      process.exitCode = 1;
      return;
    }
    const file = await downloadDocument(app.downloadHttp, `https://arxiv.org/pdf/${arxivId}`, {
      maxBytes: app.config.maxDownloadBytes,
      expectPdf: true,
      resolve: app.resolver,
    });
    console.log(`Downloaded ${Math.round(file.data.length / 1024)} kB from ${file.finalUrl}`);

    const variants = mode === 'both' ? [false, true] : [mode === 'formulas'];
    for (const formulaEnrichment of variants) {
      const parser = new DoclingParser({
        url: app.config.docling.url,
        timeoutS: app.config.docling.timeoutS,
        formulaEnrichment,
        ocr: app.config.docling.ocr,
      });
      const t0 = Date.now();
      const parsed = await parser.parse(file.data, file.fileName, file.mediaType, (m) => process.stderr.write(`  … ${m}\n`));
      const { chunks } = chunkDocument(parsed, {
        targetChars: app.config.chunkTargetChars,
        overlapChars: app.config.chunkOverlapChars,
      });
      report(formulaEnrichment ? 'With formula enrichment (LaTeX)' : 'Without formula enrichment', parsed, (Date.now() - t0) / 1000, chunks.length);
    }
  } finally {
    app.close();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
