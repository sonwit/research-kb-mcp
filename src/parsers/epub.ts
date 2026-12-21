import path from 'node:path/posix';
import { XMLValidator } from 'fast-xml-parser';
import { DrmError, FONT_OBFUSCATION_ALGORITHMS } from '../kb/drm.js';
import { readZip, ZipError, type ZipLimits } from '../kb/zip.js';
import { tableToMarkdown } from './docling.js';
import type { DocumentParser, ParsedBlock, ParsedDocument, ParseStats } from './types.js';
import { attr, child, childrenNamed, clean, createXmlParser, find, findAll, kids, plainText, tagOf, type XmlNode } from './xml.js';

/**
 * Parser for DRM-free EPUB books (EPUB 2 and 3).
 *
 * - Extracted in memory with limits (kb/zip.ts). External resources referenced by the XHTML are never fetched.
 * - DRM is rejected: Adobe ADEPT (rights.xml), Apple FairPlay (sinf.xml), encrypted content in encryption.xml and
 *   chapter files that are not readable text. Font obfuscation (IDPF/Adobe) is not DRM and is accepted.
 * - Text in spine order. Chapter names from nav.xhtml (EPUB 3) or toc.ncx (EPUB 2), subsections from
 *   the XHTML headings. Printed page numbers from page-list / epub:type="pagebreak" when the book has them.
 * - Lines that look like the buyer's watermark (name/email) are left out of the chunks.
 */

export class EpubError extends Error {}

const xml = createXmlParser(false);

/** Is an XHTML heading the same title as the chapter name in the table of contents ("1. Intro" ≈ "Chapter 1. Intro")? */
// "kapittel" and "del" are the Norwegian words for chapter and part, so Norwegian books match too.
function sameTitle(heading: string, tocTitle: string): boolean {
  const letters = (s: string) => s.toLowerCase().replace(/\b(chapter|kapittel|part|del)\b/g, '').replace(/[^\p{L}]+/gu, '');
  const a = letters(heading);
  const b = letters(tocTitle);
  return a.length > 0 && b.length > 0 && (a === b || a.endsWith(b) || b.endsWith(a));
}
const decoder = new TextDecoder('utf-8', { fatal: true });

const FONT_TYPES = /font|opentype|truetype|woff|sfnt/i;
const FONT_EXT = /\.(otf|ttf|woff2?|eot)$/i;

interface ManifestItem {
  id: string;
  href: string;
  mediaType: string;
  properties: string[];
}
interface TocEntry {
  file: string;
  fragment?: string;
  title: string;
  depth: number;
}

function decode(bytes: Uint8Array | undefined, what: string): string {
  if (!bytes) throw new EpubError(`The EPUB is missing ${what}.`);
  try {
    return decoder.decode(bytes).replace(/^﻿/, '');
  } catch {
    throw new DrmError(`${what} is not readable text`);
  }
}

function parseXml(text: string): XmlNode[] {
  return xml.parse(text) as XmlNode[];
}

/** Does the file look encrypted/binary rather than text? */
function looksBinary(text: string): boolean {
  const sample = text.slice(0, 4000);
  if (!sample.trimStart().startsWith('<')) return true;
  const bad = (sample.match(/[\u0000-\u0008\u000E-\u001F�]/g) ?? []).length;
  return bad > sample.length * 0.01;
}

/** Normalizes and validates ISBN-10/13 (check digit). */
export function normalizeIsbn(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const s = raw.replace(/^urn:isbn:/i, '').replace(/^isbn[:\s]*/i, '').replace(/[\s-]/g, '').toUpperCase();
  if (/^\d{13}$/.test(s)) {
    const sum = [...s].reduce((acc, d, i) => acc + Number(d) * (i % 2 === 0 ? 1 : 3), 0);
    return sum % 10 === 0 && /^97[89]/.test(s) ? s : undefined;
  }
  if (/^\d{9}[\dX]$/.test(s)) {
    const sum = [...s].reduce((acc, d, i) => acc + (d === 'X' ? 10 : Number(d)) * (10 - i), 0);
    return sum % 11 === 0 ? s : undefined;
  }
  return undefined;
}

// Watermark phrases in English and Norwegian (kjøpt/lisensiert/lastet ned = bought/licensed/downloaded, ordre = order).
const WATERMARK = [
  /\b(this (e-?book|book|copy|file) (is|was) )?(licen[cs]ed|purchased|sold|bought|downloaded|personali[sz]ed) (to|by)\b/i,
  /\bfor the (exclusive|personal|sole) use of\b/i,
  /\b(kjøpt|lisensiert|lastet ned) (av|til|for)\b/i,
  /\b(order|ordre|transaction|transaksjon)\s*(no\.?|nr\.?|number|id|#)/i,
  /\bwatermark|vannmerke\b/i,
];
const EMAIL = /[\w.+-]+@[\w-]+\.[\w.-]+/;

/**
 * Assesses whether a short line may be the buyer's watermark:
 * - `phrase`: purchase wording ("licensed to", "kjøpt av", order number …) together with an email or purchase word. Always left out.
 * - `email`: a short line with an email without such wording. Only left out if it recurs in the book (watermarks
 *   typically repeat in every chapter), so contact addresses and examples in the text are kept.
 */
export function watermarkKind(text: string): 'phrase' | 'email' | undefined {
  if (text.length > 400) return undefined;
  const hasEmail = EMAIL.test(text);
  const phrase = WATERMARK.some((re) => re.test(text));
  if (phrase && (hasEmail || (/\b(licen[cs]ed|purchased|kjøpt|lisensiert)\b/i.test(text) && text.length < 200))) return 'phrase';
  if (hasEmail && text.length < 160) return 'email';
  return undefined;
}

export const isWatermarkLine = (text: string): boolean => watermarkKind(text) === 'phrase';

const INLINE = new Set([
  'a', 'abbr', 'b', 'bdi', 'bdo', 'cite', 'code', 'data', 'dfn', 'em', 'i', 'kbd', 'mark', 'q', 's', 'samp', 'small',
  'span', 'strong', 'sub', 'sup', 'time', 'u', 'var', 'del', 'ins', 'ruby', 'rb', 'rt', 'rp', 'font', 'big', 'tt', 'label',
]);
const SKIP = new Set(['script', 'style', 'head', 'img', 'svg', 'audio', 'video', 'object', 'embed', 'iframe', 'map', 'picture', 'source', 'math', 'button', 'input', 'form', 'nav']);
const NOTE_TYPES = /\b(footnote|endnote|rearnote|note)\b/;

export function parseEpub(data: Uint8Array, limits?: ZipLimits): ParsedDocument {
  const zip = (() => {
    try {
      return readZip(data, (n) => n === 'mimetype' || n.startsWith('META-INF/') || /\.(opf|ncx|x?html?|xml)$/i.test(n), limits);
    } catch (err) {
      if (err instanceof ZipError) throw new EpubError(err.message);
      throw err;
    }
  })();
  const warnings: string[] = [];
  if (zip.ignored.length > 0) warnings.push(`${zip.ignored.length} files with an invalid path in the archive were ignored.`);

  const mimetype = zip.files.get('mimetype');
  if (mimetype && decode(mimetype, 'mimetype').trim() !== 'application/epub+zip') throw new EpubError('The file is not an EPUB (wrong mimetype).');

  // DRM markers
  if (zip.names.has('META-INF/rights.xml')) throw new DrmError('Adobe ADEPT, META-INF/rights.xml');
  if (zip.names.has('META-INF/sinf.xml')) throw new DrmError('Apple FairPlay, META-INF/sinf.xml');

  const container = parseXml(decode(zip.files.get('META-INF/container.xml'), 'META-INF/container.xml'));
  const opfPath = findAll(container, 'rootfile')
    .map((r) => attr(r, 'full-path'))
    .find((p): p is string => !!p && /\.opf$/i.test(p));
  if (!opfPath) throw new EpubError('The package file (OPF) was not found in META-INF/container.xml.');
  const opfDir = path.dirname(opfPath) === '.' ? '' : path.dirname(opfPath);
  const resolve = (href: string, base = opfDir) => path.normalize(path.join(base, decodeURIComponent(href.split('#')[0]!))).replace(/^\.\//, '');
  const opf = parseXml(decode(zip.files.get(opfPath), opfPath));
  const pkg = find(opf, 'package');
  const metadata = find(pkg ? [pkg] : [], 'metadata');

  // Manifest and spine
  const manifest = new Map<string, ManifestItem>();
  for (const it of findAll(pkg ? [pkg] : [], 'item')) {
    const id = attr(it, 'id');
    const href = attr(it, 'href');
    if (!id || !href || /^[a-z]+:/i.test(href)) continue; // external resources are ignored
    manifest.set(id, { id, href: resolve(href), mediaType: attr(it, 'media-type') ?? '', properties: (attr(it, 'properties') ?? '').split(/\s+/) });
  }
  const spineNode = find(pkg ? [pkg] : [], 'spine');
  const spine = childrenNamed(spineNode, 'itemref')
    .map((r) => ({ item: manifest.get(attr(r, 'idref') ?? ''), linear: attr(r, 'linear') !== 'no' }))
    .filter((r): r is { item: ManifestItem; linear: boolean } => !!r.item);
  if (spine.length === 0) throw new EpubError('The EPUB has no chapters in the spine.');

  // Encryption: only obfuscated fonts are allowed.
  const encXml = zip.files.get('META-INF/encryption.xml');
  if (encXml) {
    const enc = parseXml(decode(encXml, 'META-INF/encryption.xml'));
    const byHref = new Map([...manifest.values()].map((m) => [m.href, m]));
    for (const ed of findAll(enc, 'enc:EncryptedData').concat(findAll(enc, 'EncryptedData'))) {
      const method = find(kids(ed), 'enc:EncryptionMethod') ?? find(kids(ed), 'EncryptionMethod');
      const algorithm = method ? attr(method, 'Algorithm') : undefined;
      const refNode = find(kids(ed), 'enc:CipherReference') ?? find(kids(ed), 'CipherReference');
      const uri = refNode ? path.normalize(decodeURIComponent(attr(refNode, 'URI') ?? '')) : '';
      const target = byHref.get(uri);
      const isFont = FONT_EXT.test(uri) || FONT_TYPES.test(target?.mediaType ?? '');
      if (!algorithm || !FONT_OBFUSCATION_ALGORITHMS.has(algorithm))
        throw new DrmError(`content encrypted with ${algorithm ?? 'an unknown algorithm'} in META-INF/encryption.xml`);
      if (!isFont) throw new DrmError(`${uri || 'a resource'} is encrypted, and it is not a font`);
    }
  }

  // Metadata
  const dc = (name: string) => childrenNamed(metadata, name);
  const title = clean(plainText(dc('dc:title')[0] ?? []));
  const creators = dc('dc:creator');
  const authorNodes = creators.filter((c) => !attr(c, 'opf:role') || attr(c, 'opf:role') === 'aut');
  const authors = (authorNodes.length ? authorNodes : creators).map((c) => clean(plainText(c))).filter(Boolean);
  const date = clean(plainText(dc('dc:date')[0] ?? []));
  const year = /\b(1[5-9]\d\d|20\d\d)\b/.exec(date)?.[1];
  let isbn: string | undefined;
  let doi: string | undefined;
  for (const idNode of dc('dc:identifier')) {
    const value = clean(plainText(idNode));
    const scheme = (attr(idNode, 'opf:scheme') ?? '').toLowerCase();
    if (!isbn && (scheme === 'isbn' || /isbn/i.test(value) || /^[\d-\s]{10,17}X?$/.test(value))) isbn = normalizeIsbn(value);
    const d = /(10\.\d{4,9}\/\S+)/.exec(value.replace(/^urn:doi:/i, ''));
    if (!doi && (scheme === 'doi' || /^(urn:doi:|doi:|10\.)/i.test(value)) && d) doi = d[1];
  }
  const rights = clean(plainText(dc('dc:rights')[0] ?? []));

  // Table of contents and page list
  const toc: TocEntry[] = [];
  const pageTargets = new Map<string, string>(); // "file#id" → page number
  const splitHref = (href: string, base: string) => {
    const [file, fragment] = href.split('#');
    return { file: resolve(file ?? '', base), fragment: fragment ? decodeURIComponent(fragment) : undefined };
  };
  const navItem = [...manifest.values()].find((m) => m.properties.includes('nav'));
  if (navItem && zip.files.has(navItem.href)) {
    const navDoc = parseXml(decode(zip.files.get(navItem.href), navItem.href));
    const base = path.dirname(navItem.href) === '.' ? '' : path.dirname(navItem.href);
    for (const nav of findAll(navDoc, 'nav')) {
      const type = attr(nav, 'epub:type') ?? attr(nav, 'role') ?? '';
      if (/\btoc\b|doc-toc/.test(type)) {
        const walkOl = (ol: XmlNode | undefined, depth: number) => {
          for (const li of childrenNamed(ol, 'li')) {
            const a = child(li, 'a') ?? child(li, 'span');
            const href = a ? attr(a, 'href') : undefined;
            const label = clean(plainText(a ?? []));
            if (href && label) toc.push({ ...splitHref(href, base), title: label, depth });
            walkOl(child(li, 'ol'), depth + 1);
          }
        };
        walkOl(child(nav, 'ol'), 1);
      } else if (/page-list|doc-pagelist/.test(type)) {
        for (const a of findAll(kids(nav), 'a')) {
          const href = attr(a, 'href');
          if (!href) continue;
          const t = splitHref(href, base);
          pageTargets.set(`${t.file}#${t.fragment ?? ''}`, clean(plainText(a)));
        }
      }
    }
  } else {
    const ncxItem = manifest.get(attr(spineNode ?? {}, 'toc') ?? '') ?? [...manifest.values()].find((m) => /dtbncx/.test(m.mediaType));
    if (ncxItem && zip.files.has(ncxItem.href)) {
      const ncx = parseXml(decode(zip.files.get(ncxItem.href), ncxItem.href));
      const base = path.dirname(ncxItem.href) === '.' ? '' : path.dirname(ncxItem.href);
      const walkPoints = (nodes: XmlNode[], depth: number) => {
        for (const np of nodes.filter((n) => tagOf(n) === 'navPoint')) {
          const label = clean(plainText(find(kids(np), 'text') ?? []));
          const src = attr(child(np, 'content') ?? {}, 'src');
          if (src && label) toc.push({ ...splitHref(src, base), title: label, depth });
          walkPoints(kids(np), depth + 1);
        }
      };
      walkPoints(kids(find(ncx, 'navMap') ?? {}), 1);
      for (const pt of findAll(ncx, 'pageTarget')) {
        const src = attr(child(pt, 'content') ?? {}, 'src');
        const label = clean(plainText(find(kids(pt), 'text') ?? [])) || attr(pt, 'value') || '';
        if (src) {
          const t = splitHref(src, base);
          pageTargets.set(`${t.file}#${t.fragment ?? ''}`, label);
        }
      }
    }
  }

  // Text
  const blocks: ParsedBlock[] = [];
  const stats: ParseStats = { formulas: 0, formulasWithLatex: 0, tables: 0, pictures: 0, skippedBlocks: 0 };
  let page: number | undefined;
  let maxPage = 0;
  let watermarks = 0;
  const setPage = (label: string | undefined) => {
    if (label === undefined) return;
    const m = /(\d+)\s*$/.exec(label.trim());
    page = m && !/^[ivxlcdm]+$/i.test(label.trim()) ? Number(m[1]) : undefined;
    if (page) maxPage = Math.max(maxPage, page);
  };
  const push = (b: ParsedBlock) => {
    blocks.push(page !== undefined ? { ...b, page } : b);
  };

  const ordered = [...spine.filter((s) => s.linear), ...spine.filter((s) => !s.linear)];
  for (const { item, linear } of ordered) {
    if (!/x?html|xml/i.test(item.mediaType) && !/\.x?html?$/i.test(item.href)) continue;
    const raw = zip.files.get(item.href);
    if (!raw) {
      warnings.push(`The chapter file ${item.href} is missing from the archive.`);
      continue;
    }
    const text = decode(raw, item.href);
    if (looksBinary(text)) throw new DrmError(`the chapter file ${item.href} is not readable text (probably encrypted)`);
    if (XMLValidator.validate(text) !== true) warnings.push(`${item.href} is not valid XHTML; parsed as well as possible.`);
    const docNodes = parseXml(text);
    const body = find(docNodes, 'body');
    if (!body) continue;

    const chapters = toc.filter((t) => t.file === item.href && !t.fragment);
    const first = chapters[0] ?? toc.find((t) => t.file === item.href);
    const chapterTitle = first?.title;
    let skipHeading = chapterTitle ? clean(chapterTitle).toLowerCase() : undefined;
    if (chapterTitle) blocks.push({ kind: 'heading', level: 1, text: linear ? chapterTitle : `Appendix: ${chapterTitle}` });
    const offset = chapterTitle ? 1 : 0;
    const fileTargets = new Map(
      [...pageTargets].filter(([k]) => k.startsWith(`${item.href}#`)).map(([k, v]) => [k.slice(item.href.length + 1), v]),
    );

    const pageMarker = (n: XmlNode): boolean => {
      const type = `${attr(n, 'epub:type') ?? ''} ${attr(n, 'role') ?? ''}`;
      const id = attr(n, 'id');
      if (/pagebreak/.test(type)) {
        setPage(attr(n, 'title') ?? attr(n, 'aria-label') ?? (clean(plainText(n)) || id));
        return true;
      }
      if (id && fileTargets.has(id)) setPage(fileTargets.get(id));
      return false;
    };

    const inlineText = (nodes: XmlNode[]): string => {
      let out = '';
      for (const n of nodes) {
        if ('#text' in n) {
          out += String(n['#text']);
          continue;
        }
        const t = (tagOf(n) ?? '').toLowerCase();
        if (pageMarker(n)) continue;
        if (t === 'br') out += ' ';
        else if (SKIP.has(t)) {
          if (t === 'img' || t === 'svg' || t === 'picture') stats.pictures++;
        } else out += inlineText(kids(n));
      }
      return out;
    };

    const walk = (nodes: XmlNode[]) => {
      let buffer = '';
      const flush = () => {
        const t = clean(buffer);
        if (t) push({ kind: 'text', text: t });
        buffer = '';
      };
      for (const n of nodes) {
        if ('#text' in n) {
          buffer += String(n['#text']);
          continue;
        }
        const t = (tagOf(n) ?? '').toLowerCase();
        if (pageMarker(n) && !kids(n).length) continue;
        if (SKIP.has(t)) {
          if (t === 'img' || t === 'svg' || t === 'picture') stats.pictures++;
          continue;
        }
        if (INLINE.has(t) || t === 'br') {
          buffer += t === 'br' ? ' ' : inlineText([n]);
          continue;
        }
        flush();
        const h = /^h([1-6])$/.exec(t);
        if (h) {
          const text = clean(inlineText(kids(n)));
          if (!text) continue;
          if (skipHeading && sameTitle(text, skipHeading)) {
            skipHeading = undefined;
            continue;
          }
          skipHeading = undefined;
          blocks.push({ kind: 'heading', level: Number(h[1]) + offset, text });
          continue;
        }
        if (t === 'table') {
          stats.tables++;
          const rows = findAll(kids(n), 'tr').map((tr) =>
            kids(tr)
              .filter((c) => ['td', 'th'].includes((tagOf(c) ?? '').toLowerCase()))
              .map((c) => ({ text: clean(inlineText(kids(c))) })),
          );
          const width = Math.max(0, ...rows.map((r) => r.length));
          const grid = rows.map((r) => [...r, ...Array.from({ length: width - r.length }, () => ({ text: '' }))]);
          const caption = clean(inlineText(childrenNamed(n, 'caption')));
          const md = grid.length ? tableToMarkdown(grid) : '';
          const textBlock = [caption ? `Table: ${caption}` : undefined, md].filter(Boolean).join('\n');
          if (textBlock) push({ kind: 'table', text: textBlock });
          continue;
        }
        if (t === 'p' || t === 'dt' || t === 'dd' || t === 'pre' || t === 'figcaption' || t === 'caption') {
          const text = clean(inlineText(kids(n)));
          if (text) push({ kind: t === 'figcaption' || t === 'caption' ? 'caption' : 'text', text: t === 'figcaption' ? `Figure: ${text}` : text });
          continue;
        }
        if (t === 'li') {
          const own = kids(n).filter((c) => !['ul', 'ol'].includes((tagOf(c) ?? '').toLowerCase()));
          const text = clean(inlineText(own));
          if (text) push({ kind: 'list', text });
          walk(kids(n).filter((c) => ['ul', 'ol'].includes((tagOf(c) ?? '').toLowerCase())));
          continue;
        }
        if (t === 'aside' && NOTE_TYPES.test(attr(n, 'epub:type') ?? attr(n, 'role') ?? '')) {
          const text = clean(inlineText(kids(n)));
          if (text) push({ kind: 'footnote', text: `Note: ${text}` });
          continue;
        }
        // Containers (div, section, blockquote, ul, ol, figure …): descend into them.
        walk(kids(n));
      }
      flush();
    };
    walk(kids(body));
  }

  // Watermarks: purchase wording always, short email lines only when they recur.
  const emailLines = new Map<string, number>();
  for (const b of blocks) if (b.kind !== 'heading' && watermarkKind(b.text) === 'email') emailLines.set(clean(b.text), (emailLines.get(clean(b.text)) ?? 0) + 1);
  for (let i = blocks.length - 1; i >= 0; i--) {
    const b = blocks[i]!;
    if (b.kind === 'heading') continue;
    const kind = watermarkKind(b.text);
    if (kind === 'phrase' || (kind === 'email' && (emailLines.get(clean(b.text)) ?? 0) >= 2)) {
      blocks.splice(i, 1);
      watermarks++;
    }
  }
  if (watermarks > 0) {
    stats.skippedBlocks += watermarks;
    warnings.push(`${watermarks} lines that look like the buyer's watermark (name/email) were left out.`);
  }
  if (stats.pictures > 0) warnings.push(`${stats.pictures} images: the contents of the images are not indexed.`);
  if (maxPage > 0) stats.pages = maxPage;
  else warnings.push('The book has no printed page numbers (page-list/pagebreak); citations show the chapter.');

  return {
    title: title || undefined,
    blocks,
    parser: 'epub',
    stats,
    warnings,
    // dc:rights may contain the buyer's watermark; only used if it has no email.
    license: rights && !EMAIL.test(rights) ? rights : undefined,
    doi,
    bibliographic: {
      authors: authors.length ? authors : undefined,
      year: year ? Number(year) : undefined,
      date: date || undefined,
      isbn,
      publisher: clean(plainText(dc('dc:publisher')[0] ?? [])) || undefined,
      language: clean(plainText(dc('dc:language')[0] ?? [])) || undefined,
    },
  };
}

export class EpubParser implements DocumentParser {
  readonly name = 'epub';
  constructor(private readonly limits?: ZipLimits) {}

  canParse(mediaType: string, fileName: string): boolean {
    return mediaType === 'application/epub+zip' || /\.epub$/i.test(fileName);
  }

  async parse(data: Buffer): Promise<ParsedDocument> {
    return parseEpub(new Uint8Array(data.buffer, data.byteOffset, data.byteLength), this.limits);
  }
}
