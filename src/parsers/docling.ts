import type { FetchLike } from '../http/httpClient.js';
import type { BlockKind, DocumentParser, ParsedBlock, ParsedDocument, ParseStats } from './types.js';

/* ---------- Minimal typing of DoclingDocument (docling-core) ---------- */
interface Ref {
  $ref: string;
}
interface Prov {
  page_no?: number;
}
interface DlItem {
  self_ref: string;
  label: string;
  content_layer?: string;
  children?: Ref[];
  prov?: Prov[];
  text?: string;
  orig?: string;
  level?: number;
  captions?: Ref[];
  data?: { num_rows?: number; num_cols?: number; grid?: { text?: string }[][] };
}
export interface DoclingDocumentJson {
  name?: string;
  body: { children?: Ref[] };
  texts: DlItem[];
  tables: DlItem[];
  pictures: DlItem[];
  groups: DlItem[];
  pages?: Record<string, unknown>;
}

/** Converts a table grid to Markdown. */
export function tableToMarkdown(grid: { text?: string }[][] | undefined): string {
  if (!grid || grid.length === 0) return '';
  const clean = (s: string | undefined) => (s ?? '').replace(/\s+/g, ' ').replace(/\|/g, '\\|').trim();
  const rows = grid.map((r) => `| ${r.map((c) => clean(c.text)).join(' | ')} |`);
  const sep = `| ${grid[0]!.map(() => '---').join(' | ')} |`;
  return [rows[0], sep, ...rows.slice(1)].join('\n');
}

/**
 * Formulas without formula enrichment have an empty `text` and an `orig` with mathematical Unicode characters from
 * the PDF's text layer (𝐶 = 𝑁∑ …). NFKC turns them into ordinary letters so they are at least searchable.
 */
function formulaText(item: DlItem): { text: string; latex: boolean } {
  const t = item.text?.trim();
  if (t) return { text: `$$ ${t} $$`, latex: true };
  const orig = item.orig?.normalize('NFKC').replace(/[�︀-️]/g, '').replace(/\s+/g, ' ').trim();
  return { text: orig ? `[formula, not decoded: ${orig}]` : '[formula]', latex: false };
}

const fold = (s: string) => s.normalize('NFKD').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

/** Is the heading just the document title repeated as a running header, possibly with a page number ("Title • 7")? */
export function isRunningTitle(text: string, title: string | undefined): boolean {
  if (!title) return false;
  const t = fold(text);
  const ti = fold(title);
  if (!t.startsWith(ti)) return false;
  return /^[\d\s]*$/.test(t.slice(ti.length));
}

const LABEL_KIND: Record<string, BlockKind> = {
  text: 'text',
  paragraph: 'text',
  list_item: 'list',
  footnote: 'footnote',
  code: 'code',
  caption: 'caption',
};

/** Turns DoclingDocument JSON into our parser format by walking `body` in reading order. */
export function doclingJsonToParsed(doc: DoclingDocumentJson, parserVersion = 'docling'): ParsedDocument {
  const blocks: ParsedBlock[] = [];
  const warnings: string[] = [];
  const stats: ParseStats = {
    pages: doc.pages ? Object.keys(doc.pages).length : undefined,
    formulas: 0,
    formulasWithLatex: 0,
    tables: 0,
    pictures: 0,
    skippedBlocks: 0,
  };
  const emitted = new Set<string>();
  let title: string | undefined;

  const resolve = (ref: string): DlItem | undefined => {
    const m = /^#\/(texts|tables|pictures|groups)\/(\d+)$/.exec(ref);
    if (!m) return undefined;
    const arr = doc[m[1] as 'texts' | 'tables' | 'pictures' | 'groups'];
    return arr?.[Number(m[2])];
  };
  const pageOf = (it: DlItem) => it.prov?.[0]?.page_no;
  const captionText = (it: DlItem) =>
    (it.captions ?? [])
      .map((c) => {
        emitted.add(c.$ref);
        return resolve(c.$ref)?.text?.trim();
      })
      .filter(Boolean)
      .join(' ');

  const visit = (ref: string) => {
    if (emitted.has(ref)) return;
    const it = resolve(ref);
    if (!it) return;
    emitted.add(ref);
    if (it.content_layer && it.content_layer !== 'body') {
      stats.skippedBlocks++;
      return;
    }
    const page = pageOf(it);
    switch (it.label) {
      case 'title':
      case 'section_header': {
        const text = (it.text ?? '').trim();
        if (!text) break;
        // The first heading before any content counts as the document title.
        if (!title && (it.label === 'title' || blocks.length === 0)) {
          title = text;
          break;
        }
        // Running headers wrongly marked as headings (repeating the title, possibly with a page number).
        if (isRunningTitle(text, title)) {
          stats.skippedBlocks++;
          break;
        }
        blocks.push({ kind: 'heading', level: it.label === 'title' ? 1 : Math.max(1, it.level ?? 1), text, page });
        break;
      }
      case 'formula': {
        stats.formulas++;
        const f = formulaText(it);
        if (f.latex) stats.formulasWithLatex++;
        blocks.push({ kind: 'formula', text: f.text, page });
        break;
      }
      case 'table': {
        stats.tables++;
        const cap = captionText(it);
        const md = tableToMarkdown(it.data?.grid);
        const text = [cap ? `Table: ${cap}` : undefined, md].filter(Boolean).join('\n');
        if (text) blocks.push({ kind: 'table', text, page });
        break;
      }
      case 'picture':
      case 'chart': {
        stats.pictures++;
        const cap = captionText(it);
        if (cap) blocks.push({ kind: 'caption', text: `Figure: ${cap}`, page });
        break;
      }
      case 'page_header':
      case 'page_footer':
        stats.skippedBlocks++;
        break;
      default: {
        if (it.self_ref.startsWith('#/groups/')) break;
        const kind = LABEL_KIND[it.label] ?? 'text';
        const text = (it.text ?? '').trim();
        if (text) blocks.push({ kind, text, page });
      }
    }
    for (const child of it.children ?? []) visit(child.$ref);
  };

  for (const child of doc.body.children ?? []) visit(child.$ref);

  if (stats.formulas > 0 && stats.formulasWithLatex === 0)
    warnings.push(
      `${stats.formulas} formulas were found, but not decoded to LaTeX (formula enrichment off or model missing). ` +
        'They are stored as raw text from the PDF.',
    );
  if (stats.pictures > 0)
    warnings.push(`${stats.pictures} figures: only captions are indexed, not the contents of the figures.`);
  if (blocks.length === 0) warnings.push('No text found. Scanned PDF? Try DOCLING_OCR=true.');

  return { title: title ?? doc.name, blocks, parser: parserVersion, stats, warnings };
}

export interface DoclingOptions {
  url: string;
  timeoutS: number;
  formulaEnrichment: boolean;
  ocr: boolean;
  fetchImpl?: FetchLike;
  sleep?: (ms: number) => Promise<void>;
}

export class DoclingTaskFailed extends Error {
  constructor(message: string) {
    super(`Docling could not parse the document: ${message}`);
  }
}

const DOCLING_FORMATS = /\.(pdf|docx?|pptx?|xlsx?|html?|xhtml|odt|rtf|epub|tex|latex|png|jpe?g|tiff?)$/i;
const DOCLING_TYPES = /(pdf|html|xhtml|officedocument|msword|ms-powerpoint|ms-excel|opendocument|epub|latex|x-tex|rtf|image\/)/i;

/** Client for docling-serve (a local service started with Docker Compose). Uses the async API for long documents. */
export class DoclingParser implements DocumentParser {
  readonly name = 'docling';
  private readonly fetchImpl: FetchLike;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(private readonly opts: DoclingOptions) {
    this.fetchImpl = opts.fetchImpl ?? ((i, init) => fetch(i, init));
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  canParse(mediaType: string, fileName: string): boolean {
    return DOCLING_TYPES.test(mediaType) || DOCLING_FORMATS.test(fileName);
  }

  async version(): Promise<string | undefined> {
    try {
      const res = await this.fetchImpl(`${this.opts.url}/version`, { signal: AbortSignal.timeout(5000) });
      if (!res.ok) return undefined;
      const v = (await res.json()) as Record<string, string>;
      return v['docling'] ? `docling ${v['docling']} (docling-serve ${v['docling-serve'] ?? '?'})` : undefined;
    } catch {
      return undefined;
    }
  }

  async parse(data: Buffer, fileName: string, mediaType: string, onProgress?: (m: string) => void): Promise<ParsedDocument> {
    const version = await this.version();
    if (!version) {
      throw new Error(
        `docling-serve does not respond at ${this.opts.url}. Start it with "docker compose up -d docling" ` +
          '(see README), or set DOCLING_URL.',
      );
    }
    try {
      return await this.convert(data, fileName, mediaType, version, this.opts.formulaEnrichment, onProgress);
    } catch (err) {
      if (!this.opts.formulaEnrichment || !(err instanceof DoclingTaskFailed)) throw err;
      // Most common cause: the formula model has not been downloaded. Parse without formulas rather than fail completely.
      onProgress?.('Docling failed with formula enrichment; retrying without …');
      const parsed = await this.convert(data, fileName, mediaType, version, false, onProgress);
      parsed.warnings.unshift(
        `Formula enrichment failed (${err.message}). The document was parsed without it; formulas are stored as raw text. ` +
          'Check that the formula model is downloaded (docker compose run --rm docling-models), or set DOCLING_FORMULA_ENRICHMENT=false.',
      );
      return parsed;
    }
  }

  private async convert(
    data: Buffer,
    fileName: string,
    mediaType: string,
    version: string,
    formulaEnrichment: boolean,
    onProgress?: (m: string) => void,
  ): Promise<ParsedDocument> {
    const form = new FormData();
    form.append('files', new Blob([new Uint8Array(data)], { type: mediaType || 'application/octet-stream' }), fileName);
    form.append('to_formats', 'json');
    form.append('do_ocr', String(this.opts.ocr));
    form.append('do_formula_enrichment', String(formulaEnrichment));
    form.append('do_table_structure', 'true');
    form.append('do_pdf_heading_hierarchy', 'true');
    form.append('image_export_mode', 'placeholder');
    form.append('include_images', 'false');
    form.append('abort_on_error', 'false');

    const submit = await this.fetchImpl(`${this.opts.url}/v1/convert/file/async`, {
      method: 'POST',
      body: form,
      signal: AbortSignal.timeout(60_000),
    });
    if (!submit.ok) throw new Error(`docling-serve rejected the document: HTTP ${submit.status} ${await submit.text()}`);
    const task = (await submit.json()) as { task_id: string };
    onProgress?.(`Docling is parsing the document${formulaEnrichment ? ' with formula enrichment (can take several minutes on CPU)' : ''} …`);

    const deadline = Date.now() + this.opts.timeoutS * 1000;
    let status = 'pending';
    while (Date.now() < deadline) {
      const res = await this.fetchImpl(`${this.opts.url}/v1/status/poll/${task.task_id}?wait=5`, {
        signal: AbortSignal.timeout(30_000),
      });
      if (!res.ok) throw new Error(`docling-serve statusfeil: HTTP ${res.status}`);
      const st = (await res.json()) as { task_status: string; task_position?: number | null; error_message?: string | null };
      status = st.task_status;
      if (status === 'success') break;
      if (status === 'failure') throw new DoclingTaskFailed(st.error_message ?? 'unknown error');
      onProgress?.(`Docling: ${status}${st.task_position ? ` (queue: ${st.task_position})` : ''}`);
      await this.sleep(3000);
    }
    if (status !== 'success') throw new Error(`Docling took more than ${this.opts.timeoutS} s (DOCLING_TIMEOUT_S).`);

    const res = await this.fetchImpl(`${this.opts.url}/v1/result/${task.task_id}`, { signal: AbortSignal.timeout(60_000) });
    if (!res.ok) throw new Error(`docling-serve resultatfeil: HTTP ${res.status}`);
    const body = (await res.json()) as {
      status?: string;
      errors?: { error_message?: string }[];
      document?: { json_content?: DoclingDocumentJson };
    };
    const json = body.document?.json_content;
    if (!json) throw new Error(`Docling did not return JSON content (status ${body.status}).`);
    const parsed = doclingJsonToParsed(json, version);
    for (const e of body.errors ?? []) if (e.error_message) parsed.warnings.push(`Docling: ${e.error_message}`);
    if (body.status === 'partial_success') parsed.warnings.push('Docling reported partial success; some pages may be missing.');
    return parsed;
  }
}
