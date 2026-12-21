import { describe, expect, it } from 'vitest';
import { chunkDocument, splitSentences } from '../src/kb/chunker.js';
import { DoclingParser, doclingJsonToParsed, isRunningTitle, tableToMarkdown, type DoclingDocumentJson } from '../src/parsers/docling.js';
import { parseText } from '../src/parsers/text.js';
import type { ParsedDocument } from '../src/parsers/types.js';
import { fakeFetch, fixtureJson, json } from './helpers.js';

const doclingDoc = fixtureJson<DoclingDocumentJson>('docling-document.json');

describe('Docling parsing', () => {
  const parsed = doclingJsonToParsed(doclingDoc, 'docling test');

  it('finds the title, skips running headers/footers and the repeated title', () => {
    expect(parsed.title).toBe('A Synthetic Study of Temporal Anti-Aliasing');
    expect(parsed.blocks.some((b) => b.text.includes('arXiv:2101.00001v2'))).toBe(false);
    expect(parsed.blocks.filter((b) => b.kind === 'heading').map((b) => b.text)).toEqual([
      '1 Introduction',
      '1.1 Reprojection',
      'References',
      'A Appendix',
    ]);
    expect(parsed.stats.skippedBlocks).toBe(3);
    expect(isRunningTitle('3D Gaussian Splatting for Real-Time Radiance Field Rendering • 7', '3D Gaussian Splatting for Real-Time Radiance Field Rendering')).toBe(true);
    expect(isRunningTitle('3D Gaussian Splatting in Practice', '3D Gaussian Splatting')).toBe(false);
  });

  it('keeps LaTeX for decoded formulas and marks undecoded ones', () => {
    const formulas = parsed.blocks.filter((b) => b.kind === 'formula').map((b) => b.text);
    expect(formulas[0]).toBe('$$ c_t = \\alpha x_t + (1 - \\alpha) c_{t-1} $$');
    expect(formulas[1]).toBe('[formula, not decoded: w = exp(−σ d)]');
    expect(parsed.stats).toMatchObject({ formulas: 2, formulasWithLatex: 1, tables: 1, pictures: 1, pages: 5 });
  });

  it('turns tables into Markdown with captions and includes figure captions', () => {
    const table = parsed.blocks.find((b) => b.kind === 'table')!;
    expect(table.text).toBe('Table: Table 1: Synthetic timings.\n| Method | ms |\n| --- | --- |\n| TAA | 0.4 |');
    expect(table.page).toBe(3);
    expect(parsed.blocks.find((b) => b.kind === 'caption')?.text).toBe('Figure: Figure 1: Ghosting artefacts with and without clamping.');
    // The caption must not appear twice.
    expect(parsed.blocks.filter((b) => b.text.includes('Ghosting artefacts'))).toHaveLength(1);
    expect(parsed.warnings.join(' ')).toMatch(/only captions/);
    expect(tableToMarkdown([[{ text: 'a|b' }]])).toBe('| a\\|b |\n| --- |');
  });

  it('uses the async API of docling-serve', async () => {
    let polls = 0;
    const f = fakeFetch([
      [/\/version$/, json({ docling: '2.0.0', 'docling-serve': '1.0.0' })],
      [/\/v1\/convert\/file\/async$/, json({ task_id: 't1', task_status: 'pending' })],
      [/\/v1\/status\/poll\/t1/, () => json({ task_status: ++polls < 2 ? 'started' : 'success' })],
      [/\/v1\/result\/t1$/, json({ status: 'success', errors: [], document: { json_content: doclingDoc } })],
    ]);
    const p = new DoclingParser({ url: 'http://docling.test', timeoutS: 30, formulaEnrichment: true, ocr: false, fetchImpl: f, sleep: async () => {} });
    expect(p.canParse('application/pdf', 'x.pdf')).toBe(true);
    expect(p.canParse('text/plain', 'x.txt')).toBe(false);
    const out = await p.parse(Buffer.from('%PDF-1.5'), 'x.pdf', 'application/pdf');
    expect(out.parser).toBe('docling 2.0.0 (docling-serve 1.0.0)');
    expect(out.blocks.length).toBeGreaterThan(5);
  });

  it('falls back to parsing without formula enrichment if it fails', async () => {
    const forms: string[] = [];
    let task = 0;
    const f = fakeFetch([
      [/\/version$/, json({ docling: '2.0.0', 'docling-serve': '1.0.0' })],
      [
        /\/v1\/convert\/file\/async$/,
        async (_u, init) => {
          forms.push(String((init?.body as FormData).get('do_formula_enrichment')));
          return json({ task_id: `t${++task}`, task_status: 'pending' });
        },
      ],
      [/\/v1\/status\/poll\/t1/, json({ task_status: 'failure', error_message: 'Internal processing error.' })],
      [/\/v1\/status\/poll\/t2/, json({ task_status: 'success' })],
      [/\/v1\/result\/t2$/, json({ status: 'success', errors: [], document: { json_content: doclingDoc } })],
    ]);
    const p = new DoclingParser({ url: 'http://docling.test', timeoutS: 30, formulaEnrichment: true, ocr: false, fetchImpl: f, sleep: async () => {} });
    const out = await p.parse(Buffer.from('%PDF-1.5'), 'x.pdf', 'application/pdf');
    expect(forms).toEqual(['true', 'false']);
    expect(out.warnings[0]).toMatch(/Formula enrichment failed/);
  });

  it('gives an understandable error when docling-serve is not running', async () => {
    const p = new DoclingParser({ url: 'http://docling.test', timeoutS: 5, formulaEnrichment: false, ocr: false, fetchImpl: fakeFetch([]) });
    await expect(p.parse(Buffer.from('x'), 'x.pdf', 'application/pdf')).rejects.toThrow(/docker compose up -d docling/);
  });
});

describe('chunking', () => {
  const opts = { targetChars: 200, overlapChars: 40 };

  it('never crosses section boundaries, includes pages and skips references', () => {
    const { chunks, skipped } = chunkDocument(doclingJsonToParsed(doclingDoc), opts);
    expect(skipped).toBe(1);
    expect(chunks.some((c) => c.text.includes('A cited synthetic paper'))).toBe(false);
    const intro = chunks.find((c) => c.text.startsWith('Temporal anti-aliasing'))!;
    expect(intro.section).toBe('1 Introduction');
    expect(intro.pageStart).toBe(1);
    const repro = chunks.filter((c) => c.section === '1 Introduction › 1.1 Reprojection');
    expect(repro.length).toBeGreaterThan(0);
    expect(repro.every((c) => !c.text.includes('Temporal anti-aliasing reuses'))).toBe(true);
    const table = chunks.find((c) => c.kind === 'table')!;
    expect(table.pageStart).toBe(3);
    expect(chunks.map((c) => c.ord)).toEqual(chunks.map((_, i) => i));
  });

  it('splits long paragraphs at sentence boundaries with overlap', () => {
    const sentences = Array.from({ length: 12 }, (_, i) => `Sentence number ${i} talks about shadow mapping.`);
    const doc: ParsedDocument = {
      blocks: [
        { kind: 'heading', level: 1, text: '2 Shadows', page: 4 },
        { kind: 'text', text: sentences.join(' '), page: 4 },
        { kind: 'text', text: 'Final paragraph on page five.', page: 5 },
      ],
      parser: 'test',
      stats: { formulas: 0, formulasWithLatex: 0, tables: 0, pictures: 0, skippedBlocks: 0 },
      warnings: [],
    };
    const o = { targetChars: 200, overlapChars: 60 };
    const { chunks } = chunkDocument(doc, o);
    expect(chunks.length).toBeGreaterThan(2);
    for (const c of chunks) expect(c.text.length).toBeLessThanOrEqual(o.targetChars + o.overlapChars + 10);
    // Overlap: the next chunk starts with the last whole sentence of the previous chunk.
    const lastSentence = splitSentences(chunks[0]!.text).pop()!;
    expect(chunks[1]!.text.startsWith(lastSentence)).toBe(true);
    // All the text is included.
    for (const s of sentences) expect(chunks.some((c) => c.text.includes(s))).toBe(true);
    const last = chunks[chunks.length - 1]!;
    expect(last.pageEnd).toBe(5);
    expect(chunks.every((c) => c.section === '2 Shadows')).toBe(true);
  });

  it('splits sentences without cutting at common abbreviations', () => {
    expect(splitSentences('See Fig. 3 for details. It works, e.g. in games. Done.')).toEqual([
      'See Fig. 3 for details.',
      'It works, e.g. in games.',
      'Done.',
    ]);
    const tricky = 'Uses i.e. a trick, cf. Ref. 4 and Eq. 2. Next sentence (with parens). 3 lights? Yes!';
    expect(splitSentences(tricky).join(' ')).toBe(tricky);
  });

  it('parses Markdown with headings, formulas and tables', () => {
    const p = parseText('# Notat\n\nTekst om SSAO.\n\n## Detaljer\n\n$$\na = b\n$$\n\n| x | y |\n| - | - |\n| 1 | 2 |\n');
    expect(p.title).toBe('Notat');
    expect(p.blocks.map((b) => b.kind)).toEqual(['heading', 'text', 'heading', 'formula', 'table']);
    expect(p.stats).toMatchObject({ formulas: 1, tables: 1 });
  });
});
