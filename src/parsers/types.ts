/** Common format for parsed documents, regardless of parser (Docling, plain text, …). */
export type BlockKind = 'heading' | 'text' | 'list' | 'formula' | 'table' | 'caption' | 'code' | 'footnote';

export interface ParsedBlock {
  kind: BlockKind;
  text: string;
  /** Heading level (1 = top level). Only for `heading`. */
  level?: number;
  /** Page number (1-based) when the parser knows it. */
  page?: number;
}

export interface ParseStats {
  pages?: number;
  formulas: number;
  /** Formulas where the parser gave LaTeX (requires formula enrichment in Docling). */
  formulasWithLatex: number;
  tables: number;
  pictures: number;
  /** Blocks that were skipped (reference list, running headers etc.). */
  skippedBlocks: number;
}

export interface ParsedDocument {
  title?: string;
  blocks: ParsedBlock[];
  parser: string;
  stats: ParseStats;
  warnings: string[];
  /** License stated in the document itself (e.g. JATS <license>), as a URL or code. */
  license?: string;
  /** DOI stated in the document itself. */
  doi?: string;
  /** Bibliographic data from the document itself (e.g. the EPUB's OPF). */
  bibliographic?: {
    authors?: string[];
    year?: number;
    date?: string;
    isbn?: string;
    publisher?: string;
    language?: string;
  };
}

export interface DocumentParser {
  readonly name: string;
  /** MIME types or file extensions the parser handles. */
  canParse(mediaType: string, fileName: string): boolean;
  parse(data: Buffer, fileName: string, mediaType: string, onProgress?: (msg: string) => void): Promise<ParsedDocument>;
}
