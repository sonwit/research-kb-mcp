import { afterEach, describe, expect, it } from 'vitest';
import type { App } from '../src/app.js';
import { assessParsedHtml, detectChallengeInRawHtml } from '../src/kb/botCheck.js';
import { robotsContentSignals } from '../src/kb/fetchDocument.js';
import { JatsParser, parseJats } from '../src/parsers/jats.js';
import { TextParser } from '../src/parsers/text.js';
import type { DocumentParser, ParsedDocument } from '../src/parsers/types.js';
import { pmcIdFromUrl } from '../src/sources/europepmc.js';
import { fakeFetch, fixture, json, standardRoutes, testApp, tmpDir } from './helpers.js';

let app: App | undefined;
afterEach(() => app?.close());

/** Simple HTML parser for the tests (Docling is used in production): removes tags and scripts. */
const htmlParser: DocumentParser = {
  name: 'test-html',
  canParse: (t) => /html/.test(t),
  parse: async (data): Promise<ParsedDocument> => {
    const text = data
      .toString('utf8')
      .replace(/<(script|style)[\s\S]*?<\/\1>/gi, ' ')
      .replace(/<[^>]+>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    return {
      blocks: text ? [{ kind: 'text', text }] : [],
      parser: 'test-html',
      stats: { formulas: 0, formulasWithLatex: 0, tables: 0, pictures: 0, skippedBlocks: 0, pages: 0 },
      warnings: [],
    };
  },
};
const pdfParser: DocumentParser = {
  name: 'test-pdf',
  canParse: (t) => t === 'application/pdf',
  parse: async () => ({
    title: 'PDF',
    blocks: [{ kind: 'text', text: 'Full text of a synthetic article about strength training and running economy.', page: 1 }],
    parser: 'test-pdf',
    stats: { formulas: 0, formulasWithLatex: 0, tables: 0, pictures: 0, skippedBlocks: 0, pages: 1 },
    warnings: [],
  }),
};
const parsers = [new TextParser(), new JatsParser(), htmlParser, pdfParser];

const PMC_CHALLENGE = `<!DOCTYPE html><html><head><title>Checking your browser</title>
<meta http-equiv="refresh" content="5; url=/articles/PMC1234567/?verified=1"></head>
<body><p>Checking your browser before accessing pmc.ncbi.nlm.nih.gov ...</p>
<p>Click here if you are not automatically redirected after 5 seconds.</p></body></html>`;
const CLOUDFLARE = `<!DOCTYPE html><html lang="en-US"><head><title>Just a moment...</title></head><body>
<div id="challenge-platform"></div><noscript>Enable JavaScript and cookies to continue</noscript></body></html>`;
const ARTICLE = `<html><head><title>A real article</title></head><body>${'<p>Strength training improves running economy in trained runners. '.repeat(40)}</p></body></html>`;

const html = (body: string, status = 200) => new Response(body, { status, headers: { 'content-type': 'text/html; charset=utf-8' } });
const noRobots = () => new Response('', { status: 404 });

describe('detection of bot checks and landing pages', () => {
  it("recognizes PMC's check, Cloudflare and Anubis in raw HTML", () => {
    expect(detectChallengeInRawHtml(PMC_CHALLENGE)?.indicator).toBe('Checking your browser');
    expect(detectChallengeInRawHtml(CLOUDFLARE)?.indicator).toBe('Just a moment');
    expect(detectChallengeInRawHtml('<html><h1>Making sure you&#39;re not a bot!</h1></html>')).toBeUndefined();
    expect(detectChallengeInRawHtml("<html><h1>Making sure you're not a bot!</h1></html>")?.indicator).toMatch(/Anubis/);
    expect(detectChallengeInRawHtml(ARTICLE)).toBeUndefined();
  });

  it('assesses the amount of text after parsing', () => {
    expect(assessParsedHtml('<meta http-equiv="refresh" content="0;url=/x">', 'Redirecting to the article page now, please wait a little.')?.indicator).toBe(
      'meta refresh',
    );
    expect(assessParsedHtml('<html></html>', 'Journal home. Login. Subscribe.')?.reason).toMatch(/landing page/);
    const longWithCaptcha = 'A long article that mentions captcha research. '.repeat(60);
    expect(assessParsedHtml('<html></html>', longWithCaptcha)).toBeUndefined();
    expect(assessParsedHtml(ARTICLE, 'Strength training improves running economy. '.repeat(40))).toBeUndefined();
  });

  it('reads Content-Signal from robots.txt', () => {
    const txt = 'User-agent: *\nContent-Signal: search=yes, ai-train=no, ai-input=no\nAllow: /\n\nUser-agent: GPTBot\nDisallow: /';
    expect(robotsContentSignals(txt)).toEqual({ search: 'yes', 'ai-train': 'no', 'ai-input': 'no' });
    expect(robotsContentSignals('User-agent: *\nAllow: /')).toEqual({});
  });
});

describe('JATS', () => {
  const doc = parseJats(fixture('jats-article.xml'));

  it('gives title, DOI, license and sections', () => {
    expect(doc.title).toBe('A Synthetic Study of Running Economy');
    expect(doc.doi).toBe('10.1234/synth.running.2024');
    expect(doc.license).toBe('https://creativecommons.org/licenses/by/4.0/');
    expect(doc.blocks.filter((b) => b.kind === 'heading').map((b) => `${b.level}:${b.text}`)).toEqual([
      '1:Abstract',
      '1:1 Introduction',
      '2:Model',
      '1:Results',
      '1:Appendix A',
    ]);
  });

  it('keeps LaTeX, tables and figure captions, and skips references and acknowledgements', () => {
    const texts = doc.blocks.map((b) => b.text);
    expect(texts).toContain('$$ E = \\frac{1}{2} m v^2 $$');
    expect(texts.find((t) => t.startsWith('[formula (2)'))).toBe('[formula (2): P=Fv]');
    expect(texts.some((t) => t.includes('$C = \\dot{V}O_2 / v$'))).toBe(true);
    expect(texts).toContain('Table: Table 1 Synthetic results.\n| Group | Change (%) |\n| --- | --- |\n| Strength | -4.1 |\n| Control | 0.3 |');
    expect(texts).toContain('Figure: Figure 1 Synthetic oxygen cost curve.');
    expect(doc.blocks.filter((b) => b.kind === 'list')).toHaveLength(2);
    expect(texts.join(' ')).not.toMatch(/old synthetic paper|Another \(2011\)|synthetic volunteers/);
    expect(doc.stats).toMatchObject({ formulas: 2, formulasWithLatex: 1, tables: 1, pictures: 1 });
    // The table is inside <p>, but the paragraph text must not include the cell contents.
    expect(texts).toContain('Economy improved after twelve weeks.');
  });

  it('gives text before the first section its own heading instead of inheriting "Abstract"', () => {
    const xml = '<article><front><article-meta><title-group><article-title>T</article-title></title-group>' +
      '<abstract><p>Short abstract.</p></abstract></article-meta></front>' +
      '<body><p>Opening paragraph without a section.</p><sec><title>Method</title><p>Body.</p></sec></body></article>';
    const d = parseJats(xml);
    expect(d.blocks.map((b) => (b.kind === 'heading' ? `#${b.text}` : b.text))).toEqual([
      '#Abstract',
      'Short abstract.',
      '#Hovedtekst',
      'Opening paragraph without a section.',
      '#Method',
      'Body.',
    ]);
  });

  it('recognizes the PMCID in links to PMC and Europe PMC', () => {
    expect(pmcIdFromUrl('https://pmc.ncbi.nlm.nih.gov/articles/PMC10170568/')).toBe('PMC10170568');
    expect(pmcIdFromUrl('https://www.ncbi.nlm.nih.gov/pmc/articles/PMC10170568/pdf/x.pdf')).toBe('PMC10170568');
    expect(pmcIdFromUrl('https://europepmc.org/articles/PMC10170568?pdf=render')).toBe('PMC10170568');
    expect(pmcIdFromUrl('https://europepmc.org/article/PMC/PMC10170568')).toBe('PMC10170568');
    expect(pmcIdFromUrl('https://example.org/PMC10170568')).toBeUndefined();
  });
});

const europePmcRoutes = (oa: 'Y' | 'N') =>
  [
    [
      /www\.ebi\.ac\.uk\/europepmc\/webservices\/rest\/search/,
      json({
        resultList: {
          result: [{ pmcid: 'PMC1234567', doi: '10.1234/synth.running.2024', title: 'A Synthetic Study', license: 'cc by', isOpenAccess: oa }],
        },
      }),
    ],
    [/www\.ebi\.ac\.uk\/robots\.txt/, new Response('User-agent: *\nCrawl-Delay: 10\nDisallow: /cgi-bin/', { status: 200 })],
    [
      /www\.ebi\.ac\.uk\/europepmc\/webservices\/rest\/PMC1234567\/fullTextXML/,
      new Response(fixture('jats-article.xml'), { status: 200, headers: { 'content-type': 'application/xml' } }),
    ],
    [/pmc\.ncbi\.nlm\.nih\.gov\/robots\.txt/, noRobots()],
    [/pmc\.ncbi\.nlm\.nih\.gov\/articles\/PMC1234567/, html(PMC_CHALLENGE)],
  ] as Parameters<typeof fakeFetch>[0];

describe('ingest rejects bot checks and fetches PMC via Europe PMC', () => {
  it('rejects a Cloudflare challenge with suggestions for legal alternatives', async () => {
    const f = fakeFetch([[/cf\.example\/robots\.txt/, noRobots()], [/cf\.example\/paper/, html(CLOUDFLARE)], ...standardRoutes()]);
    app = testApp(tmpDir(), f, {}, { parsers });
    const err = await app.ingestor.ingest({ url: 'https://cf.example/paper' }).catch((e: Error) => e);
    expect((err as Error).message).toMatch(/bot check.*"Just a moment".*find_open_access.*PDF link.*\(path\)/s);
    expect(app.store.listDocuments({ limit: 5, offset: 0 }).total).toBe(0);
  });

  it('rejects a short redirect page after parsing', async () => {
    const page = '<html><head><meta http-equiv="refresh" content="0; url=/full"></head><body><p>Redirecting to the full text of the article now.</p></body></html>';
    const f = fakeFetch([[/redir\.example\/robots\.txt/, noRobots()], [/redir\.example\/a/, html(page)], ...standardRoutes()]);
    app = testApp(tmpDir(), f, {}, { parsers });
    await expect(app.ingestor.ingest({ url: 'https://redir.example/a' })).rejects.toThrow(/meta refresh/);
  });

  it('indexes an ordinary HTML article', async () => {
    const f = fakeFetch([[/blog\.example\/robots\.txt/, noRobots()], [/blog\.example\/post/, html(ARTICLE)], ...standardRoutes()]);
    app = testApp(tmpDir(), f, {}, { parsers });
    expect((await app.ingestor.ingest({ url: 'https://blog.example/post' })).status).toBe('indexed');
  });

  it('fetches PMC articles as JATS from Europe PMC instead of the web page', async () => {
    const f = fakeFetch([...europePmcRoutes('Y'), ...standardRoutes()]);
    app = testApp(tmpDir(), f, {}, { parsers });
    const res = await app.ingestor.ingest({ url: 'https://pmc.ncbi.nlm.nih.gov/articles/PMC1234567/', tags: ['running'] });
    expect(res.status).toBe('indexed');
    expect(res.document).toMatchObject({
      title: 'A Synthetic Study of Running Economy',
      doi: '10.1234/synth.running.2024',
      license: 'cc-by',
      licenseStatus: 'open',
      licenseSource: 'europe-pmc',
      parser: 'jats',
      tags: ['running'],
    });
    expect(res.notes.join(' ')).toMatch(/JATS XML from the Europe PMC API/);
    expect(f.calls.some((c) => c.includes('pmc.ncbi.nlm.nih.gov/articles'))).toBe(false);
    const row = app.store.getDocument(res.document.id)!;
    expect(JSON.parse(row.metadata!).pmcid).toBe('PMC1234567');
  });

  it('falls back to the web page when the article is not open access, and rejects the bot check there', async () => {
    const f = fakeFetch([...europePmcRoutes('N'), ...standardRoutes()]);
    app = testApp(tmpDir(), f, {}, { parsers });
    const err = (await app.ingestor.ingest({ url: 'https://pmc.ncbi.nlm.nih.gov/articles/PMC1234567/' }).catch((e: Error) => e)) as Error;
    expect(err.message).toMatch(/Checking your browser/);
  });

  it('tries the next legal candidate when the first one fails', async () => {
    const routes = standardRoutes();
    routes.unshift([/publisher\.example\.org\/robots\.txt/, noRobots()]);
    routes.unshift([/publisher\.example\.org\/article\/taa\.pdf/, html(CLOUDFLARE, 403)]);
    routes.unshift([/arxiv\.org\/robots\.txt/, noRobots()]);
    routes.unshift([/arxiv\.org\/pdf\/2101\.00001/, new Response('%PDF-1.5 x', { status: 200, headers: { 'content-type': 'application/pdf' } })]);
    app = testApp(tmpDir(), fakeFetch(routes), {}, { parsers });
    const res = await app.ingestor.ingest({ paperId: '10.1234/synth.taa.2021' });
    expect(res.status).toBe('indexed');
    expect(res.document.sourceUrl).toMatch(/arxiv\.org\/pdf\/2101\.00001/);
    expect(res.notes.join(' ')).toMatch(/Sources that did not give the document first: .*HTTP 403/);
  });

  it('respects Content-Signal ai-input=no', async () => {
    const f = fakeFetch([
      [/nosignal\.example\/robots\.txt/, new Response('User-agent: *\nContent-Signal: search=yes, ai-input=no\nAllow: /', { status: 200 })],
      [/nosignal\.example\/a/, html(ARTICLE)],
      ...standardRoutes(),
    ]);
    app = testApp(tmpDir(), f, {}, { parsers });
    await expect(app.ingestor.ingest({ url: 'https://nosignal.example/a' })).rejects.toThrow(/Content-Signal: ai-input=no/);
    expect(f.calls.some((c) => c === 'https://nosignal.example/a')).toBe(false);
  });
});
