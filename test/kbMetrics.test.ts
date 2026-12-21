import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  aggregate,
  formatReport,
  isRelevant,
  parsePages,
  scoreQuestion,
  sectionMatches,
  separation,
  type RetrievalQuestion,
  type RetrievalSpec,
  type SearchHit,
} from '../eval/kbMetrics.js';
import { normalizeArxivId } from '../src/papers/ids.js';

const hit = (arxivId: string, section: string, pages: string, sim?: number, kw?: number): SearchHit => ({
  source: { arxivId },
  location: { section, pages },
  score: { fused: 0.01, vectorSimilarity: sim, keywordRank: kw },
});

const q = (id: string, expect: RetrievalQuestion['expect'], lang: 'en' | 'no' = 'en'): RetrievalQuestion => ({
  id,
  lang,
  question: `question ${id}`,
  expect,
});

const loc = { arxiv: '2308.04079', locations: [{ section: 'Adaptive Control of Gaussians', pages: [5, 6] }] };

describe('kb retrieval metrics', () => {
  it('parses page labels', () => {
    expect(parsePages('p. 6')).toEqual([6, 6]);
    expect(parsePages('pp. 5–6')).toEqual([5, 6]);
    expect(parsePages('pp. 5-7')).toEqual([5, 7]);
    expect(parsePages(undefined)).toBeUndefined();
  });

  it('matches the innermost heading, ignoring numbering, case and whitespace', () => {
    expect(sectionMatches('5 Optimization › 5.2 ADAPTIVE CONTROL OF  GAUSSIANS', 'Adaptive Control of Gaussians')).toBe(true);
    expect(sectionMatches('2 RELATEDWORK', 'Related work')).toBe(true);
    expect(sectionMatches('C DETAILS OF THE RASTERIZER', 'Details of the Rasterizer')).toBe(true);
    expect(sectionMatches('2. The hair rendering equation › 2.2. Per-vertex near field transmittance', 'Per-vertex near field transmittance')).toBe(true);
    // Parent headings and longer headings do not count.
    expect(sectionMatches('7 IMPLEMENTATION, RESULTS AND EVALUATION', 'Implementation')).toBe(false);
    expect(sectionMatches('7 IMPLEMENTATION, RESULTS AND EVALUATION › 7.2 Results and Evaluation', 'Implementation')).toBe(false);
    expect(sectionMatches('7 Implementation › 7.1 Implementation', 'Implementation')).toBe(true);
    expect(sectionMatches('4 2D GAUSSIAN SPLATTING', 'Splatting')).toBe(false);
    expect(sectionMatches('4 2D GAUSSIAN SPLATTING › 4.2 Splatting', 'Splatting')).toBe(true);
    expect(sectionMatches(undefined, 'Splatting')).toBe(false);
    expect(sectionMatches('Anything', '')).toBe(false);
  });

  it('requires the right paper and a matching section and page pair', () => {
    expect(isRelevant(hit('2308.04079', '5 Optimization › 5.2 Adaptive Control of Gaussians', 'pp. 4–5'), loc)).toBe(true);
    expect(isRelevant(hit('2403.17888', '5.2 Adaptive Control of Gaussians', 'p. 5'), loc)).toBe(false);
    expect(isRelevant(hit('2308.04079', '6 Fast Differentiable Rasterizer', 'p. 6'), loc)).toBe(false);
    expect(isRelevant(hit('2308.04079', '5.2 Adaptive Control of Gaussians', 'p. 9'), loc)).toBe(false);
    expect(isRelevant({ ...hit('2308.04079', '5.2 Adaptive Control of Gaussians', ''), location: { section: '5.2 Adaptive Control of Gaussians' } }, loc)).toBe(false);
    // Pages belong to their section: a section from one pair and a page from another is not a match.
    const two = { arxiv: '2301.05262', locations: [{ section: 'Loss function', pages: [4] }, { section: 'Temporal loss', pages: [10] }] };
    expect(isRelevant(hit('2301.05262', '2 TEMPORAL LOSS', 'p. 10'), two)).toBe(true);
    expect(isRelevant(hit('2301.05262', '3.3 Loss function', 'p. 10'), two)).toBe(false);
  });

  it('scores ranks, recall and MRR', () => {
    const relevant = hit('2308.04079', 'Adaptive Control of Gaussians', 'p. 5', 0.9, 1);
    const samePaper = hit('2308.04079', 'Introduction', 'p. 1', 0.85);
    const other = hit('2204.01287', 'Method', 'p. 3', 0.8, 2);
    const results = [
      scoreQuestion(q('a', loc), [relevant, other]),
      scoreQuestion(q('b', loc), [other, samePaper, other, relevant]),
      scoreQuestion(q('c', loc, 'no'), [other, samePaper, other, other, other, relevant]),
      scoreQuestion(q('d', loc, 'no'), [other]),
      scoreQuestion(q('none', null), [other, samePaper]),
    ];
    expect(results.map((r) => r.rank)).toEqual([1, 4, 6, null, null]);
    expect(results.map((r) => r.docRank)).toEqual([1, 2, 2, null, null]);
    expect(results[4]!.bestSimilarity).toBe(0.85);
    results[4]!.topVectorSimilarity = 0.86;
    expect(results[4]!.keywordHits).toBe(1);

    const a = aggregate(results);
    expect(a.n).toBe(4);
    expect(a.recallAt1).toBe(0.25);
    expect(a.recallAt5).toBe(0.5);
    expect(a.mrr).toBeCloseTo((1 + 1 / 4 + 1 / 6 + 0) / 4);
    expect(a.docAt1).toBe(0.25);

    const report = formatReport(results, results.map((r) => q(r.id, r.covered ? loc : null)));
    expect(report).toContain('| All with coverage | 4 | 0.25 | 0.50 | 0.35 | 0.25 |');
    expect(report).toContain('| Norwegian | 2 |');
    expect(report).toContain('| Without coverage | 1 | 0.860 | 0.860 | 0.860 |');
    expect(report).toContain('| none | question none | 0.860 | 1 |');
    expect(report).not.toContain('re-rank');
  });

  it('reports the re-rank score of the top hit and how well a score separates coverage', () => {
    const rr = (h: SearchHit, rerank: number): SearchHit => ({ ...h, score: { ...h.score, rerank } });
    const relevant = hit('2308.04079', 'Adaptive Control of Gaussians', 'p. 5', 0.9, 1);
    const other = hit('2204.01287', 'Method', 'p. 3', 0.8, 2);
    const results = [
      scoreQuestion(q('a', loc), [rr(relevant, 0.97), rr(other, 0.2)]),
      scoreQuestion(q('b', loc), [rr(other, 0.05)]),
      scoreQuestion(q('none', null), [rr(other, 0.1)]),
    ];
    expect(results.map((r) => r.topRerank)).toEqual([0.97, 0.05, 0.1]);
    expect(separation([0.97, 0.05], [0.1])).toEqual({ overlap: 1, maxUncovered: 0.1 });
    expect(separation([0.97], [])).toBeNull();
    const report = formatReport(results, results.map((r) => q(r.id, r.covered ? loc : null)));
    expect(report).toContain('| Top re-rank score | n | min | median | max |');
    expect(report).toContain('| With coverage | 2 | 0.050 | 0.510 | 0.970 |');
    expect(report).toContain('Top re-rank score: 1 of 2 covered questions are at or below the highest uncovered value (0.100).');
    expect(report).toContain('| none | question none | – | 0.100 | 1 |');
  });
});

describe('kb retrieval question file', () => {
  const spec = JSON.parse(
    fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'eval', 'questions', 'kb-retrieval.json'), 'utf8'),
  ) as RetrievalSpec;

  it('has a small, openly licensed, pinned corpus', () => {
    expect(spec.corpus.length).toBeGreaterThanOrEqual(5);
    expect(spec.corpus.length).toBeLessThanOrEqual(8);
    for (const p of spec.corpus) {
      expect(normalizeArxivId(p.arxiv)).toBe(p.arxiv);
      expect(p.version).toMatch(/^v\d+$/);
      expect(p.license).toMatch(/^https?:\/\/creativecommons\.org\/(licenses\/by\/|publicdomain\/zero\/)/);
    }
  });

  it('has 30–40 questions with valid expectations, Norwegian ones and uncovered ones', () => {
    const ids = new Set(spec.corpus.map((p) => p.arxiv));
    expect(spec.questions.length).toBeGreaterThanOrEqual(30);
    expect(spec.questions.length).toBeLessThanOrEqual(40);
    expect(new Set(spec.questions.map((x) => x.id)).size).toBe(spec.questions.length);
    const uncovered = spec.questions.filter((x) => x.expect === null);
    expect(uncovered.length).toBeGreaterThanOrEqual(5);
    expect(uncovered.length).toBeLessThanOrEqual(8);
    expect(spec.questions.filter((x) => x.lang === 'no').length).toBeGreaterThanOrEqual(3);
    for (const x of spec.questions) {
      if (!x.expect) continue;
      expect(ids.has(x.expect.arxiv), x.id).toBe(true);
      expect(x.expect.locations.length, x.id).toBeGreaterThan(0);
      for (const l of x.expect.locations) {
        expect(l.section.trim().length, x.id).toBeGreaterThan(2);
        expect(l.pages.length, x.id).toBeGreaterThan(0);
        expect(l.pages.every((p) => Number.isInteger(p) && p > 0), x.id).toBe(true);
      }
    }
    // Every paper is the answer to at least one question.
    for (const id of ids) expect(spec.questions.some((x) => x.expect?.arxiv === id), id).toBe(true);
  });
});
