import type { DocumentParser, ParsedBlock, ParsedDocument } from './types.js';

/**
 * Simple parser for plain text and Markdown, so notes can be imported without Docling.
 * Markdown headings (#, ##, …) become sections; blank lines separate paragraphs.
 */
export class TextParser implements DocumentParser {
  readonly name = 'text';

  canParse(mediaType: string, fileName: string): boolean {
    return /^text\/(plain|markdown|x-markdown)/i.test(mediaType) || /\.(txt|md|markdown)$/i.test(fileName);
  }

  async parse(data: Buffer, fileName: string): Promise<ParsedDocument> {
    return parseText(data.toString('utf8'), fileName);
  }
}

export function parseText(content: string, fileName = 'document.txt'): ParsedDocument {
  const blocks: ParsedBlock[] = [];
  let title: string | undefined;
  let formulas = 0;
  let tables = 0;
  const lines = content.replace(/\r\n?/g, '\n').split('\n');
  let para: string[] = [];
  let inMath = false;
  let math: string[] = [];

  const flush = () => {
    const text = para.join(' ').replace(/\s+/g, ' ').trim();
    if (text) {
      const isTable = para.length > 1 && para.every((l) => l.trim().startsWith('|'));
      if (isTable) {
        tables++;
        blocks.push({ kind: 'table', text: para.join('\n').trim() });
      } else blocks.push({ kind: /^\s*([-*+]|\d+\.)\s/.test(para[0] ?? '') ? 'list' : 'text', text });
    }
    para = [];
  };

  for (const line of lines) {
    if (line.trim() === '$$') {
      if (inMath) {
        formulas++;
        blocks.push({ kind: 'formula', text: `$$ ${math.join(' ').trim()} $$` });
        math = [];
      } else flush();
      inMath = !inMath;
      continue;
    }
    if (inMath) {
      math.push(line);
      continue;
    }
    const h = /^(#{1,6})\s+(.*)$/.exec(line);
    if (h) {
      flush();
      const level = h[1]!.length;
      const text = h[2]!.trim();
      if (level === 1 && !title) title = text;
      blocks.push({ kind: 'heading', level, text });
      continue;
    }
    if (line.trim() === '') flush();
    else para.push(line);
  }
  flush();

  return {
    title: title ?? fileName.replace(/\.[^.]+$/, ''),
    blocks,
    parser: 'text',
    stats: { formulas, formulasWithLatex: formulas, tables, pictures: 0, skippedBlocks: 0 },
    warnings: [],
  };
}
