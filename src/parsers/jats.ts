import { tableToMarkdown } from './docling.js';
import type { DocumentParser, ParsedBlock, ParsedDocument, ParseStats } from './types.js';
import { attr, child, childrenNamed, clean, createXmlParser, find, kids, tagOf, type XmlNode as Node } from './xml.js';

/**
 * Parser for JATS XML, the standard format for scientific articles in PMC/Europe PMC and at many
 * publishers (PLOS, eLife, Frontiers …). Gives sections, formulas (LaTeX when the article has it), tables and
 * figure captions, but not page numbers: XML has no pages, so citations only get the section.
 */

const parser = createXmlParser(true);

/** Text content. Formulas become LaTeX in $…$ when tex-math exists; alternatives give only one variant. */
function textOf(nodes: Node[] | Node): string {
  const list = Array.isArray(nodes) ? nodes : [nodes];
  let out = '';
  for (const n of list) {
    if ('#text' in n) {
      out += String(n['#text']);
      continue;
    }
    const t = tagOf(n);
    if (!t) continue;
    if (t === 'tex-math') {
      out += ` $${textOf(kids(n)).trim()}$ `;
      continue;
    }
    if (t === 'alternatives') {
      const pick = child(n, 'tex-math') ?? kids(n)[0];
      if (pick) out += textOf(pick);
      continue;
    }
    // Footnotes, figures and tables inside paragraphs are handled as separate blocks.
    if (t === 'fn' || t === 'fig' || t === 'table-wrap' || t === 'disp-formula') continue;
    out += textOf(kids(n));
  }
  return out;
}


function formulaBlock(n: Node): { text: string; latex: boolean } {
  const tex = find(kids(n), 'tex-math');
  if (tex) return { text: `$$ ${clean(textOf(kids(tex)))} $$`, latex: true };
  const label = clean(textOf(childrenNamed(n, 'label')));
  const body = clean(textOf(kids(n).filter((k) => tagOf(k) !== 'label')));
  return { text: `[formula${label ? ` ${label}` : ''}: ${body}]`, latex: false };
}

function tableBlock(n: Node): string {
  const label = clean(textOf(childrenNamed(n, 'label')));
  const caption = clean(textOf(childrenNamed(n, 'caption')));
  const table = find(kids(n), 'table');
  const rows: { text?: string }[][] = [];
  const collectRows = (nodes: Node[]) => {
    for (const x of nodes) {
      const t = tagOf(x);
      if (t === 'tr') rows.push(kids(x).filter((c) => ['td', 'th'].includes(tagOf(c) ?? '')).map((c) => ({ text: clean(textOf(kids(c))) })));
      else if (t) collectRows(kids(x));
    }
  };
  if (table) collectRows(kids(table));
  const width = Math.max(0, ...rows.map((r) => r.length));
  const grid = rows.map((r) => [...r, ...Array.from({ length: width - r.length }, () => ({ text: '' }))]);
  const head = [label, caption].filter(Boolean).join(' ');
  return [head ? `Table: ${head}` : undefined, grid.length ? tableToMarkdown(grid) : undefined].filter(Boolean).join('\n');
}

const SKIP_BACK = new Set(['ref-list', 'ack', 'fn-group', 'glossary', 'notes']);
// Europe PMC puts back matter as <sec sec-type="…"> inside <body>.
const SKIP_SEC_TYPES = new Set(['ref-list', 'references', 'bio']);

/** The first license URL in <license>: an attribute (xlink:href) on the element or a descendant, otherwise ali:license_ref. */
function licenseOf(license: Node | undefined): string | undefined {
  if (!license) return undefined;
  const hrefs: string[] = [];
  const collect = (n: Node) => {
    const h = attr(n, 'href');
    if (h) hrefs.push(h);
    kids(n).forEach(collect);
  };
  collect(license);
  const cc = hrefs.find((h) => /creativecommons\.org/i.test(h));
  if (cc) return cc;
  const ref = find(kids(license), 'license_ref');
  if (ref) return clean(textOf(kids(ref)));
  const inText = /https?:\/\/creativecommons\.org\/[^\s)"<]+/i.exec(textOf(kids(license)));
  return inText?.[0] ?? hrefs[0] ?? attr(license, 'license-type');
}

export function parseJats(xml: string): ParsedDocument {
  const doc = parser.parse(xml) as Node[];
  const article = find(doc, 'article');
  if (!article) throw new Error('Not JATS XML: <article> not found.');
  const front = child(article, 'front');
  const meta = find(front ? [front] : [], 'article-meta');
  const blocks: ParsedBlock[] = [];
  const stats: ParseStats = { formulas: 0, formulasWithLatex: 0, tables: 0, pictures: 0, skippedBlocks: 0 };

  const walk = (nodes: Node[], level: number) => {
    for (const n of nodes) {
      const t = tagOf(n);
      switch (t) {
        case 'sec':
        case 'app':
        case 'boxed-text': {
          if (SKIP_SEC_TYPES.has(attr(n, 'sec-type') ?? '')) {
            stats.skippedBlocks++;
            break;
          }
          const title = clean(textOf(childrenNamed(n, 'title')));
          const label = clean(textOf(childrenNamed(n, 'label')));
          const heading = [label, title].filter(Boolean).join(' ');
          if (heading) blocks.push({ kind: 'heading', level, text: heading });
          walk(kids(n), heading ? level + 1 : level);
          break;
        }
        case 'p': {
          const text = clean(textOf(kids(n)));
          if (text) blocks.push({ kind: 'text', text });
          // Block elements inside the paragraph.
          walk(kids(n).filter((k) => ['disp-formula', 'table-wrap', 'fig', 'list'].includes(tagOf(k) ?? '')), level);
          break;
        }
        case 'list':
          for (const item of childrenNamed(n, 'list-item')) {
            const text = clean(textOf(kids(item)));
            if (text) blocks.push({ kind: 'list', text });
          }
          break;
        case 'disp-formula': {
          stats.formulas++;
          const f = formulaBlock(n);
          if (f.latex) stats.formulasWithLatex++;
          blocks.push({ kind: 'formula', text: f.text });
          break;
        }
        case 'table-wrap': {
          stats.tables++;
          const text = tableBlock(n);
          if (text) blocks.push({ kind: 'table', text });
          break;
        }
        case 'fig': {
          stats.pictures++;
          const caption = clean([textOf(childrenNamed(n, 'label')), textOf(childrenNamed(n, 'caption'))].join(' '));
          if (caption) blocks.push({ kind: 'caption', text: `Figure: ${caption}` });
          break;
        }
        case 'title':
        case 'label':
          break; // handled by the section
        default:
          if (t && SKIP_BACK.has(t)) stats.skippedBlocks += kids(n).length;
          else if (t) walk(kids(n), level);
      }
    }
  };

  // Abstract
  for (const abs of childrenNamed(meta, 'abstract')) {
    if (attr(abs, 'abstract-type') && attr(abs, 'abstract-type') !== 'abstract') continue;
    blocks.push({ kind: 'heading', level: 1, text: clean(textOf(childrenNamed(abs, 'title'))) || 'Abstract' });
    walk(kids(abs).filter((k) => tagOf(k) !== 'title'), 2);
    break;
  }
  const body = child(article, 'body');
  if (body) {
    // Text before the first section must not inherit the heading "Abstract".
    const first = kids(body).find((k) => tagOf(k) && tagOf(k) !== 'title');
    if (first && tagOf(first) !== 'sec') blocks.push({ kind: 'heading', level: 1, text: 'Hovedtekst' });
    walk(kids(body), 1);
  }
  const back = child(article, 'back');
  if (back) walk(kids(back), 1);

  const licenseValue = licenseOf(find(meta ? [meta] : [], 'license'));
  const doiNode = childrenNamed(meta, 'article-id').find((n) => attr(n, 'pub-id-type') === 'doi');

  const warnings: string[] = ['JATS XML has no page numbers; citations only show the section.'];
  if (stats.pictures > 0) warnings.push(`${stats.pictures} figures: only captions are indexed, not the contents of the figures.`);
  if (!body) warnings.push('The article has no <body> (only metadata/abstract).');

  return {
    title: clean(textOf(find(meta ? [meta] : [], 'article-title') ?? [])) || undefined,
    blocks,
    parser: 'jats',
    stats,
    warnings,
    license: licenseValue || undefined,
    doi: doiNode ? clean(textOf(kids(doiNode))) : undefined,
  };
}

export class JatsParser implements DocumentParser {
  readonly name = 'jats';

  canParse(mediaType: string, fileName: string): boolean {
    return /(^|[/+])xml$/i.test(mediaType) || /\.(nxml|jats\.xml)$/i.test(fileName);
  }

  async parse(data: Buffer): Promise<ParsedDocument> {
    return parseJats(data.toString('utf8'));
  }
}
