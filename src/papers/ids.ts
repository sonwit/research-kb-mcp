/** Helpers for normalizing and recognizing identifiers (DOI, arXiv, OpenAlex, Semantic Scholar). */

const DOI_PREFIX = /^(?:https?:\/\/)?(?:dx\.)?doi\.org\/|^doi:\s*/i;
const ARXIV_DOI = /^10\.48550\/arxiv\.(.+)$/i;
const NEW_ARXIV = /^(\d{4}\.\d{4,5})(v\d+)?$/i;
const OLD_ARXIV = /^([a-z-]+(?:\.[a-z]{2})?\/\d{7})(v\d+)?$/i;

export function normalizeDoi(input: string | undefined | null): string | undefined {
  if (!input) return undefined;
  let s = input.trim();
  try {
    s = decodeURIComponent(s);
  } catch {
    // keep it as it is
  }
  s = s.replace(DOI_PREFIX, '').trim().toLowerCase();
  s = s.replace(/[\s.,;]+$/, '');
  if (!/^10\.\d{4,9}\/\S+$/.test(s)) return undefined;
  return s;
}

/** Returns the arXiv ID without the version suffix, or `undefined`. */
export function normalizeArxivId(input: string | undefined | null): string | undefined {
  if (!input) return undefined;
  let s = input.trim();
  s = s.replace(/^arxiv:\s*/i, '');
  s = s.replace(/^(?:https?:\/\/)?(?:www\.|export\.)?arxiv\.org\/(?:abs|pdf|html)\//i, '');
  s = s.replace(/\.pdf$/i, '').replace(/\/$/, '');
  const fromDoi = ARXIV_DOI.exec(s);
  if (fromDoi) s = fromDoi[1]!;
  const m = NEW_ARXIV.exec(s) ?? OLD_ARXIV.exec(s);
  return m ? m[1]!.toLowerCase() : undefined;
}

/** arXiv's own DataCite DOI (10.48550/arxiv.X) is an alias for the arXiv ID, not a publisher DOI. */
export function isArxivDoi(doi: string | undefined): boolean {
  return !!doi && ARXIV_DOI.test(doi);
}

export function arxivIdFromDoi(doi: string | undefined): string | undefined {
  if (!doi) return undefined;
  const m = ARXIV_DOI.exec(doi);
  return m ? normalizeArxivId(m[1]) : undefined;
}

export type PaperIdKind = 'doi' | 'arxiv' | 'openalex' | 'semanticscholar';

export interface ParsedPaperId {
  kind: PaperIdKind;
  value: string;
}

/**
 * Parses an identifier the way the user or agent writes it:
 * DOI (with or without a URL), arXiv ID/URL, OpenAlex ID (W…), Semantic Scholar paperId (40 hex) or `CorpusId:123`.
 * Also supports the prefixes `doi:`, `arxiv:`, `openalex:`, `s2:`.
 */
export function parsePaperId(input: string): ParsedPaperId | undefined {
  const s = input.trim();
  if (!s) return undefined;

  const prefixed = /^(openalex|s2|semanticscholar):(.+)$/i.exec(s);
  if (prefixed) {
    const kind = prefixed[1]!.toLowerCase() === 'openalex' ? 'openalex' : 'semanticscholar';
    return { kind, value: prefixed[2]!.trim() };
  }

  const doi = normalizeDoi(s);
  if (doi) {
    const ax = arxivIdFromDoi(doi);
    return ax ? { kind: 'arxiv', value: ax } : { kind: 'doi', value: doi };
  }

  const arxiv = normalizeArxivId(s);
  if (arxiv) return { kind: 'arxiv', value: arxiv };

  const oa = /^(?:https?:\/\/(?:api\.)?openalex\.org\/(?:works\/)?)?(W\d+)$/i.exec(s);
  if (oa) return { kind: 'openalex', value: oa[1]!.toUpperCase() };

  const s2url = /semanticscholar\.org\/paper\/(?:[^/]+\/)?([0-9a-f]{40})/i.exec(s);
  if (s2url) return { kind: 'semanticscholar', value: s2url[1]!.toLowerCase() };
  if (/^[0-9a-f]{40}$/i.test(s)) return { kind: 'semanticscholar', value: s.toLowerCase() };
  if (/^corpusid:\d+$/i.test(s)) return { kind: 'semanticscholar', value: `CorpusId:${s.split(':')[1]}` };

  return undefined;
}

/** Normalized title used as a fallback key when the DOI is missing. */
export function titleFingerprint(title: string | undefined): string | undefined {
  if (!title) return undefined;
  const fp = title
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/<[^>]+>/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
  return fp.length >= 12 ? fp : undefined;
}
