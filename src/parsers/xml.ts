import { XMLParser } from 'fast-xml-parser';

/** Helpers for XML parsed with fast-xml-parser in `preserveOrder` mode (JATS, EPUB). */
export type XmlNode = Record<string, unknown>;

export function createXmlParser(removeNSPrefix: boolean): XMLParser {
  return new XMLParser({
    preserveOrder: true,
    ignoreAttributes: false,
    attributeNamePrefix: '',
    removeNSPrefix,
    trimValues: false,
    processEntities: true,
    htmlEntities: true,
  });
}

export const tagOf = (n: XmlNode): string | undefined => Object.keys(n).find((k) => k !== ':@' && k !== '#text');

export const kids = (n: XmlNode): XmlNode[] => {
  const t = tagOf(n);
  return t ? ((n[t] as XmlNode[]) ?? []) : [];
};

export const attr = (n: XmlNode, name: string): string | undefined =>
  (n[':@'] as Record<string, string> | undefined)?.[name];

/** The first descendant (or the node itself) with the given tag, depth first. */
export function find(nodes: XmlNode[], tag: string): XmlNode | undefined {
  for (const n of nodes) {
    if (tagOf(n) === tag) return n;
    const hit = find(kids(n), tag);
    if (hit) return hit;
  }
  return undefined;
}

export function findAll(nodes: XmlNode[], tag: string, out: XmlNode[] = []): XmlNode[] {
  for (const n of nodes) {
    if (tagOf(n) === tag) out.push(n);
    findAll(kids(n), tag, out);
  }
  return out;
}

export const child = (n: XmlNode | undefined, tag: string): XmlNode | undefined =>
  n ? kids(n).find((k) => tagOf(k) === tag) : undefined;

export const childrenNamed = (n: XmlNode | undefined, tag: string): XmlNode[] =>
  n ? kids(n).filter((k) => tagOf(k) === tag) : [];

/** All text under the node(s), without special handling. */
export function plainText(nodes: XmlNode[] | XmlNode): string {
  const list = Array.isArray(nodes) ? nodes : [nodes];
  let out = '';
  for (const n of list) {
    if ('#text' in n) out += String(n['#text']);
    else out += plainText(kids(n));
  }
  return out;
}

export const clean = (s: string) => s.replace(/\s+/g, ' ').trim();
