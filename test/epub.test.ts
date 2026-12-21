import fs from 'node:fs';
import path from 'node:path';
import { strToU8, zipSync, type Zippable } from 'fflate';
import { afterEach, describe, expect, it } from 'vitest';
import type { App } from '../src/app.js';
import { assertPdfNotDrm, DrmError, inspectPdfEncryption } from '../src/kb/drm.js';
import { sniffMediaType } from '../src/kb/fetchDocument.js';
import { searchKnowledge } from '../src/kb/search.js';
import { DEFAULT_ZIP_LIMITS, readZip, safeZipPath, ZipError } from '../src/kb/zip.js';
import { EpubError, EpubParser, isWatermarkLine, normalizeIsbn, parseEpub } from '../src/parsers/epub.js';
import { JatsParser } from '../src/parsers/jats.js';
import { TextParser } from '../src/parsers/text.js';
import type { DocumentParser } from '../src/parsers/types.js';
import { fakeFetch, standardRoutes, testApp, tmpDir } from './helpers.js';

let app: App | undefined;
afterEach(() => app?.close());

/* ---------------- Synthetic EPUBs (our own content) ---------------- */

const CONTAINER = `<?xml version="1.0"?><container version="1.0" xmlns="urn:oasis:names:tc:opendocument:xmlns:container">
<rootfiles><rootfile full-path="OEBPS/content.opf" media-type="application/oebps-package+xml"/></rootfiles></container>`;

const OPF3 = `<?xml version="1.0" encoding="UTF-8"?>
<package xmlns="http://www.idpf.org/2007/opf" version="3.0" unique-identifier="bookid">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:identifier id="bookid">urn:isbn:978-0-306-40615-7</dc:identifier>
    <dc:title>Synthetic Running Science</dc:title>
    <dc:creator>Kari Testesen</dc:creator>
    <dc:language>en</dc:language>
    <dc:publisher>Syntetisk Forlag</dc:publisher>
    <dc:date>2024-03-01</dc:date>
    <dc:rights>© 2024 Syntetisk Forlag. All rights reserved.</dc:rights>
  </metadata>
  <manifest>
    <item id="nav" href="nav.xhtml" media-type="application/xhtml+xml" properties="nav"/>
    <item id="ch1" href="text/ch1.xhtml" media-type="application/xhtml+xml"/>
    <item id="ch2" href="text/ch2.xhtml" media-type="application/xhtml+xml"/>
    <item id="notes" href="text/notes.xhtml" media-type="application/xhtml+xml"/>
    <item id="cover" href="images/cover.jpg" media-type="image/jpeg"/>
    <item id="font" href="fonts/serif.otf" media-type="font/otf"/>
    <item id="remote" href="https://evil.example/remote.xhtml" media-type="application/xhtml+xml"/>
  </manifest>
  <spine>
    <itemref idref="ch1"/><itemref idref="ch2"/><itemref idref="notes" linear="no"/><itemref idref="remote"/>
  </spine>
</package>`;

const NAV = `<?xml version="1.0" encoding="UTF-8"?><html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><body>
<nav epub:type="toc"><ol>
  <li><a href="text/ch1.xhtml">Chapter 1: Threshold Training</a><ol><li><a href="text/ch1.xhtml#s2">Intervals</a></li></ol></li>
  <li><a href="text/ch2.xhtml">Chapter 2: Strength for Runners</a></li>
  <li><a href="text/notes.xhtml">Notes</a></li>
</ol></nav>
<nav epub:type="page-list"><ol>
  <li><a href="text/ch1.xhtml#p1">1</a></li><li><a href="text/ch1.xhtml#p2">2</a></li><li><a href="text/ch2.xhtml#p3">3</a></li>
</ol></nav></body></html>`;

const CH1 = `<?xml version="1.0" encoding="UTF-8"?><!DOCTYPE html>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><head><title>Ch1</title><style>p{}</style></head><body>
<section>
<h1>Chapter 1: Threshold Training</h1>
<span id="p1" epub:type="pagebreak" title="1"/>
<p>Threshold training means running near the <em>lactate threshold</em> for long periods.</p>
<h2 id="s2">Intervals</h2>
<p>Long intervals at lactate threshold improve running economy in synthetic runners.</p>
<span id="p2" epub:type="pagebreak" title="2"/>
<p>Recovery between intervals should be short.<a epub:type="noteref" href="#fn1">1</a></p>
<p>This copy is licensed to Ola Nordmann (ola.nordmann@example.com).</p>
<img src="../images/cover.jpg" alt="cover"/>
<aside epub:type="footnote" id="fn1"><p>A synthetic footnote about lactate measurement.</p></aside>
</section></body></html>`;

const CH2 = `<?xml version="1.0" encoding="UTF-8"?>
<html xmlns="http://www.w3.org/1999/xhtml" xmlns:epub="http://www.idpf.org/2007/ops"><head><title>Ch2</title></head><body>
<h1>Chapter 2: Strength for Runners</h1>
<div id="p3"/>
<h2>Heavy squats</h2>
<p>Heavy squats twice per week improve leg stiffness.</p>
<table><caption>Weekly plan</caption><tr><th>Exercise</th><th>Sets</th></tr><tr><td>Squat</td><td>4</td></tr></table>
<script>alert('x')</script>
<ul><li>Squats<ul><li>Back squat</li></ul></li><li>Deadlifts</li></ul>
<p>Remote image <img src="https://evil.example/track.png"/> is ignored.</p>
</body></html>`;

const NOTES = `<?xml version="1.0" encoding="UTF-8"?><html xmlns="http://www.w3.org/1999/xhtml"><body><p>Endnote text about running cadence.</p></body></html>`;

function epub(files: Record<string, string | Uint8Array>): Buffer {
  const z: Zippable = { mimetype: [strToU8('application/epub+zip'), { level: 0 }] };
  for (const [name, content] of Object.entries(files)) z[name] = typeof content === 'string' ? strToU8(content) : content;
  return Buffer.from(zipSync(z, { level: 6 }));
}

const EPUB3_FILES = {
  'META-INF/container.xml': CONTAINER,
  'OEBPS/content.opf': OPF3,
  'OEBPS/nav.xhtml': NAV,
  'OEBPS/text/ch1.xhtml': CH1,
  'OEBPS/text/ch2.xhtml': CH2,
  'OEBPS/text/notes.xhtml': NOTES,
  'OEBPS/images/cover.jpg': new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]),
  'OEBPS/fonts/serif.otf': new Uint8Array([0, 1, 0, 0, 9, 9]),
};

const OPF2 = `<?xml version="1.0"?>
<package xmlns="http://www.idpf.org/2007/opf" xmlns:opf="http://www.idpf.org/2007/opf" version="2.0" unique-identifier="id">
  <metadata xmlns:dc="http://purl.org/dc/elements/1.1/">
    <dc:title>Synthetic Pattern Making</dc:title>
    <dc:creator opf:role="aut">Siri Søm</dc:creator>
    <dc:creator opf:role="edt">Eddie Editor</dc:creator>
    <dc:identifier id="id" opf:scheme="ISBN">0-306-40615-2</dc:identifier>
    <dc:date>2019</dc:date>
  </metadata>
  <manifest>
    <item id="ncx" href="toc.ncx" media-type="application/x-dtbncx+xml"/>
    <item id="c1" href="c1.html" media-type="application/xhtml+xml"/>
  </manifest>
  <spine toc="ncx"><itemref idref="c1"/></spine>
</package>`;
const NCX = `<?xml version="1.0"?><ncx xmlns="http://www.daisy.org/z3986/2005/ncx/" version="2005-1">
<navMap><navPoint id="n1" playOrder="1"><navLabel><text>Darts and Pleats</text></navLabel><content src="c1.html"/></navPoint></navMap>
<pageList><pageTarget id="pg5" type="normal" value="5"><navLabel><text>5</text></navLabel><content src="c1.html#page5"/></pageTarget></pageList>
</ncx>`;
const C1 = `<?xml version="1.0" encoding="utf-8"?><html xmlns="http://www.w3.org/1999/xhtml"><body>
<h1>Darts and Pleats</h1><p>A dart removes excess fabric to shape the garment.</p>
<a id="page5"/><h2>Pleats</h2><p>Pleats are folds stitched at the waist.</p></body></html>`;
const EPUB2_FILES = { 'META-INF/container.xml': CONTAINER, 'OEBPS/content.opf': OPF2, 'OEBPS/toc.ncx': NCX, 'OEBPS/c1.html': C1 };

const encryption = (algorithm: string, uri: string) => `<?xml version="1.0"?>
<encryption xmlns="urn:oasis:names:tc:opendocument:xmlns:container" xmlns:enc="http://www.w3.org/2001/04/xmlenc#">
  <enc:EncryptedData><enc:EncryptionMethod Algorithm="${algorithm}"/><enc:CipherData><enc:CipherReference URI="${uri}"/></enc:CipherData></enc:EncryptedData>
</encryption>`;

/* ---------------- Tests ---------------- */

describe('EPUB 3', () => {
  const doc = parseEpub(epub(EPUB3_FILES));

  it('reads metadata from the OPF, including ISBN', () => {
    expect(doc.title).toBe('Synthetic Running Science');
    expect(doc.bibliographic).toEqual({
      authors: ['Kari Testesen'],
      year: 2024,
      date: '2024-03-01',
      isbn: '9780306406157',
      publisher: 'Syntetisk Forlag',
      language: 'en',
    });
    expect(doc.license).toBe('© 2024 Syntetisk Forlag. All rights reserved.');
  });

  it('gives the chapter path from nav and XHTML, printed page numbers and footnotes', () => {
    const headings = doc.blocks.filter((b) => b.kind === 'heading').map((b) => `${b.level}:${b.text}`);
    expect(headings).toEqual([
      '1:Chapter 1: Threshold Training',
      '3:Intervals',
      '1:Chapter 2: Strength for Runners',
      '3:Heavy squats',
      '1:Appendix: Notes',
    ]);
    const intervals = doc.blocks.find((b) => b.text.startsWith('Long intervals'))!;
    expect(intervals.page).toBe(1);
    expect(doc.blocks.find((b) => b.text.startsWith('Recovery'))!.page).toBe(2);
    expect(doc.blocks.find((b) => b.text.startsWith('Heavy squats twice'))!.page).toBe(3);
    expect(doc.blocks.find((b) => b.kind === 'footnote')!.text).toBe('Note: A synthetic footnote about lactate measurement.');
    expect(doc.stats.pages).toBe(3);
  });

  it('includes tables, lists and non-linear endnotes, but not scripts, images or external files', () => {
    const texts = doc.blocks.map((b) => b.text);
    expect(texts).toContain('Table: Weekly plan\n| Exercise | Sets |\n| --- | --- |\n| Squat | 4 |');
    expect(texts).toEqual(expect.arrayContaining(['Squats', 'Back squat', 'Deadlifts', 'Endnote text about running cadence.']));
    expect(texts.join(' ')).not.toMatch(/alert|evil\.example|remote/);
    expect(doc.stats.pictures).toBe(2);
  });

  it("leaves out watermark lines with the buyer's name and email", () => {
    expect(doc.blocks.map((b) => b.text).join(' ')).not.toMatch(/ola\.nordmann|Ola Nordmann/);
    expect(doc.warnings.join(' ')).toMatch(/1 lines that look like the buyer's watermark/);
    expect(isWatermarkLine('Purchased by Kari (kari@example.no) on 2026-11-12, order no. 123')).toBe(true);
    expect(isWatermarkLine('Kjøpt av Ola Nordmann, ordre nr. 991')).toBe(true);
    expect(isWatermarkLine('Prepared for the exclusive use of kari@example.no')).toBe(true);
    // The publisher's own text on the colophon page is not a watermark.
    expect(isWatermarkLine('Books may be purchased for educational use. Contact sales@publisher.example for details.')).toBe(false);
    // Contact addresses and examples are kept when they only appear once …
    expect(isWatermarkLine('Contact the author at author@example.com for errata.')).toBe(false);
    const once = parseEpub(epub({ ...EPUB3_FILES, 'OEBPS/text/notes.xhtml': NOTES.replace('</body>', '<p>Errata: errata@example.org</p></body>') }));
    expect(once.blocks.map((b) => b.text)).toContain('Errata: errata@example.org');
    // … but an email line that recurs in several chapters is probably a watermark.
    const stamp = '<p>kari.kjoper@example.no</p></body>';
    const repeated = parseEpub(
      epub({ ...EPUB3_FILES, 'OEBPS/text/ch2.xhtml': CH2.replace('</body>', stamp), 'OEBPS/text/notes.xhtml': NOTES.replace('</body>', stamp) }),
    );
    expect(repeated.blocks.map((b) => b.text).join(' ')).not.toMatch(/kari\.kjoper/);
    expect(isWatermarkLine('Threshold training is licensed by the coach to athletes over a long season of hard work.'.repeat(3))).toBe(false);
  });

  it('drops an XHTML heading that repeats the chapter name in different words', () => {
    const nav = NAV.replace('Chapter 1: Threshold Training', '1. Threshold Training');
    const d = parseEpub(epub({ ...EPUB3_FILES, 'OEBPS/nav.xhtml': nav }));
    expect(d.blocks.filter((b) => b.kind === 'heading').map((b) => b.text).slice(0, 2)).toEqual(['1. Threshold Training', 'Intervals']);
  });

  it('accepts encryption.xml that only obfuscates fonts', () => {
    for (const alg of ['http://www.idpf.org/2008/embedding', 'http://ns.adobe.com/pdf/enc#RC']) {
      const d = parseEpub(epub({ ...EPUB3_FILES, 'META-INF/encryption.xml': encryption(alg, 'OEBPS/fonts/serif.otf') }));
      expect(d.title).toBe('Synthetic Running Science');
    }
  });
});

describe('EPUB 2', () => {
  it('uses toc.ncx and pageList, and the author role aut', () => {
    const d = parseEpub(epub(EPUB2_FILES));
    expect(d.title).toBe('Synthetic Pattern Making');
    expect(d.bibliographic).toMatchObject({ authors: ['Siri Søm'], year: 2019, isbn: '0306406152' });
    expect(d.blocks.filter((b) => b.kind === 'heading').map((b) => `${b.level}:${b.text}`)).toEqual(['1:Darts and Pleats', '3:Pleats']);
    expect(d.blocks.find((b) => b.text.startsWith('A dart'))!.page).toBeUndefined();
    expect(d.blocks.find((b) => b.text.startsWith('Pleats are'))!.page).toBe(5);
  });

  it('without page numbers: warning that citations show the chapter', () => {
    const noPages = parseEpub(epub({ ...EPUB2_FILES, 'OEBPS/toc.ncx': NCX.replace(/<pageList>[\s\S]*<\/pageList>/, '') }));
    expect(noPages.stats.pages).toBeUndefined();
    expect(noPages.warnings.join(' ')).toMatch(/citations show the chapter/);
  });
});

describe('DRM', () => {
  it('rejects Adobe ADEPT and Apple FairPlay', () => {
    expect(() => parseEpub(epub({ ...EPUB3_FILES, 'META-INF/rights.xml': '<rights/>' }))).toThrow(/Adobe ADEPT/);
    expect(() => parseEpub(epub({ ...EPUB3_FILES, 'META-INF/sinf.xml': '<fairplayInfo/>' }))).toThrow(/FairPlay/);
  });

  it('rejects encrypted content, including obfuscation used on things other than fonts', () => {
    expect(() =>
      parseEpub(epub({ ...EPUB3_FILES, 'META-INF/encryption.xml': encryption('http://www.w3.org/2001/04/xmlenc#aes128-cbc', 'OEBPS/text/ch1.xhtml') })),
    ).toThrow(DrmError);
    expect(() =>
      parseEpub(epub({ ...EPUB3_FILES, 'META-INF/encryption.xml': encryption('http://www.idpf.org/2008/embedding', 'OEBPS/text/ch1.xhtml') })),
    ).toThrow(/not a font/);
  });

  it('rejects chapter files that are not readable text', () => {
    const garbage = new Uint8Array(2048).map((_, i) => (i * 7919 + 13) % 256);
    expect(() => parseEpub(epub({ ...EPUB3_FILES, 'OEBPS/text/ch2.xhtml': garbage }))).toThrow(/not readable text/);
  });

  it('the error says the server does not remove DRM and suggests buying DRM-free', () => {
    const msg = new DrmError('test').message;
    expect(msg).toMatch(/does not remove such protection/);
    expect(msg).toMatch(/DRM-free or watermarked/);
    expect(msg).not.toMatch(/calibre|dedrm|plugin|tool/i);
  });

  it('PDF: rejects encryption that prevents text extraction and unknown security handlers', () => {
    const pdf = (dict: string) =>
      Buffer.from(`%PDF-1.7\n1 0 obj << /Type /Catalog >> endobj\n5 0 obj << ${dict} >> endobj\ntrailer << /Root 1 0 R /Encrypt 5 0 R >>\n%%EOF`, 'latin1');
    expect(() => assertPdfNotDrm(pdf('/Filter /Standard /V 2 /R 3 /P -3904'))).toThrow(/does not allow text extraction/);
    expect(() => assertPdfNotDrm(pdf('/Filter /FOPN_fLock /P -4'))).toThrow(/FOPN_fLock/);
    expect(() => assertPdfNotDrm(pdf('/Filter /Standard /V 2 /R 3 /P -4'))).not.toThrow();
    expect(() => assertPdfNotDrm(Buffer.from('%PDF-1.7\n1 0 obj << /Type /Catalog >> endobj\n%%EOF'))).not.toThrow();
    expect(inspectPdfEncryption(pdf('/Filter /Standard /P -3904'))).toEqual({ encrypted: true, filter: 'Standard', permissions: -3904 });
  });
});

describe('safe zip handling', () => {
  it('ignores paths with .., absolute paths and backslashes (zip slip)', () => {
    expect(safeZipPath('../evil.xhtml')).toBeUndefined();
    expect(safeZipPath('OEBPS/../../etc/passwd')).toBeUndefined();
    expect(safeZipPath('/etc/passwd')).toBeUndefined();
    expect(safeZipPath('C:/x')).toBeUndefined();
    expect(safeZipPath('a\\b')).toBeUndefined();
    expect(safeZipPath('./OEBPS//x.xhtml')).toBe('OEBPS/x.xhtml');
    const d = parseEpub(epub({ ...EPUB3_FILES, '../evil.xhtml': '<p>evil</p>', '/abs.xhtml': '<p>abs</p>' }));
    expect(d.warnings.join(' ')).toMatch(/2 files with an invalid path/);
  });

  it('stops zip bombs on actual extracted size and compression ratio', () => {
    const zeros = new Uint8Array(4 * 1024 * 1024);
    const bomb = epub({ ...EPUB3_FILES, 'OEBPS/text/ch2.xhtml': zeros });
    expect(() => parseEpub(bomb, { ...DEFAULT_ZIP_LIMITS, maxTotalBytes: 1024 * 1024 })).toThrow(/zip bomb/);
    expect(() => parseEpub(bomb, { ...DEFAULT_ZIP_LIMITS, maxRatio: 20, ratioCheckAfterBytes: 64 * 1024 })).toThrow(/compression ratio/);
    const many: Record<string, string> = {};
    for (let i = 0; i < 30; i++) many[`OEBPS/x${i}.xhtml`] = '<p/>';
    expect(() => readZip(epub(many), () => true, { ...DEFAULT_ZIP_LIMITS, maxEntries: 10 })).toThrow(ZipError);
  });

  it('only extracts the files that are needed', () => {
    const z = readZip(epub(EPUB3_FILES), (n) => n.endsWith('.xhtml'));
    expect(z.names.has('OEBPS/images/cover.jpg')).toBe(true);
    expect(z.files.has('OEBPS/images/cover.jpg')).toBe(false);
    expect(z.files.has('OEBPS/text/ch1.xhtml')).toBe(true);
  });

  it('gives an understandable error for broken files', () => {
    expect(() => parseEpub(Buffer.from('ikke en zip'))).toThrow(EpubError);
    expect(() => parseEpub(epub({ 'META-INF/container.xml': CONTAINER }))).toThrow(/OPF|missing/);
  });
});

describe('ISBN', () => {
  it('validates the check digit', () => {
    expect(normalizeIsbn('978-0-306-40615-7')).toBe('9780306406157');
    expect(normalizeIsbn('urn:isbn:9780306406157')).toBe('9780306406157');
    expect(normalizeIsbn('0-306-40615-2')).toBe('0306406152');
    expect(normalizeIsbn('978-0-306-40615-8')).toBeUndefined();
    expect(normalizeIsbn('uuid:1234')).toBeUndefined();
  });
});

describe('ingest and search', () => {
  const pdfStub: DocumentParser = {
    name: 'pdf-stub',
    canParse: (t) => t === 'application/pdf',
    parse: async () => {
      throw new Error('must not be parsed');
    },
  };

  function setup() {
    app = testApp(tmpDir(), fakeFetch(standardRoutes()));
    const dir = app.config.importAllowedDirs[0]!;
    fs.mkdirSync(dir, { recursive: true });
    return { a: app, dir };
  }

  it('indexes an EPUB from a file with metadata, ISBN, tags and the chapter path in the citation', async () => {
    const { a, dir } = setup();
    fs.writeFileSync(path.join(dir, 'running.epub'), epub(EPUB3_FILES));
    const res = await a.ingestor.ingest({ path: 'running.epub', tags: ['running'] });
    expect(res.status).toBe('indexed');
    expect(res.document).toMatchObject({
      title: 'Synthetic Running Science',
      authors: ['Kari Testesen'],
      year: 2024,
      isbn: '9780306406157',
      parser: 'epub',
      licenseStatus: 'restricted',
      licenseSource: 'document-metadata',
      tags: ['running'],
    });
    const meta = JSON.parse(a.store.getDocument(res.document.id)!.metadata!) as Record<string, unknown>;
    expect(meta).toMatchObject({ publisher: 'Syntetisk Forlag', language: 'en', date: '2024-03-01' });
    const allText = a.store.allChunks().map((c) => c.text).join(' ');
    expect(allText).not.toMatch(/ola\.nordmann/);

    const hits = await searchKnowledge(a.store, a.embedder, 'long intervals lactate threshold running economy', { limit: 3, maxExcerptChars: 200 });
    const top = hits.results[0]!;
    expect(top.location.section).toBe('Chapter 1: Threshold Training › Intervals');
    expect(top.source.isbn).toBe('9780306406157');
    expect(top.citation).toMatch(/Testesen \(2024\)\. “Synthetic Running Science”\. pp?\. 1(–2)?, ch\. “Chapter 1: Threshold Training › Intervals”\. ISBN 9780306406157\./);
  });

  it('does not index the same ISBN twice (e.g. a new copy with a different watermark)', async () => {
    const { a, dir } = setup();
    fs.writeFileSync(path.join(dir, 'a.epub'), epub(EPUB3_FILES));
    fs.writeFileSync(path.join(dir, 'b.epub'), epub({ ...EPUB3_FILES, 'OEBPS/text/notes.xhtml': NOTES.replace('cadence', 'cadence and stride') }));
    await a.ingestor.ingest({ path: 'a.epub' });
    const second = await a.ingestor.ingest({ path: 'b.epub', tags: ['books'] });
    expect(second.status).toBe('already_indexed');
    expect(second.notes[0]).toMatch(/ISBN \(9780306406157\)/);
    expect(second.document.tags).toEqual(['books']);
    const replaced = await a.ingestor.ingest({ path: 'b.epub', replace: true });
    expect(replaced.status).toBe('replaced');
    expect(replaced.document.tags).toEqual(['books']);
    expect(a.store.listDocuments({ limit: 5, offset: 0 }).total).toBe(1);
  });

  it('recognizes EPUB from a URL by its content, even with a generic Content-Type', async () => {
    const routes = standardRoutes();
    routes.unshift([/books\.example\/robots\.txt/, new Response('', { status: 404 })]);
    routes.unshift([
      /books\.example\/free\.bin/,
      new Response(epub(EPUB2_FILES), { status: 200, headers: { 'content-type': 'application/octet-stream' } }),
    ]);
    app = testApp(tmpDir(), fakeFetch(routes));
    const res = await app.ingestor.ingest({ url: 'https://books.example/free.bin' });
    expect(res.document).toMatchObject({ parser: 'epub', title: 'Synthetic Pattern Making', isbn: '0306406152' });
    expect(sniffMediaType(epub(EPUB2_FILES), 'application/octet-stream')).toBe('application/epub+zip');
  });

  it('rejects EPUB with DRM and PDF without text extraction permission on ingest', async () => {
    app = testApp(tmpDir(), fakeFetch(standardRoutes()), {}, {
      parsers: [new TextParser(), new JatsParser(), new EpubParser(), pdfStub],
    });
    const importDir = app.config.importAllowedDirs[0]!;
    fs.mkdirSync(importDir, { recursive: true });
    fs.writeFileSync(path.join(importDir, 'drm.epub'), epub({ ...EPUB3_FILES, 'META-INF/rights.xml': '<rights/>' }));
    await expect(app.ingestor.ingest({ path: 'drm.epub' })).rejects.toThrow(/DRM.*does not remove/s);
    fs.writeFileSync(
      path.join(importDir, 'locked.pdf'),
      `%PDF-1.7\n5 0 obj << /Filter /Standard /V 2 /R 3 /P -3904 >> endobj\ntrailer << /Encrypt 5 0 R >>\n%%EOF`,
    );
    await expect(app.ingestor.ingest({ path: 'locked.pdf' })).rejects.toThrow(/does not allow text extraction/);
    expect(app.store.listDocuments({ limit: 5, offset: 0 }).total).toBe(0);
  });
});
