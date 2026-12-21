import { describe, expect, it } from 'vitest';
import { applyFilters, buildMerged, mergeRecords } from '../src/papers/merge.js';
import { CITATION_DISCLAIMER, computeSignals, extractCodeDataLinks } from '../src/papers/signals.js';
import type { SourceRecord } from '../src/papers/types.js';
import { parseArxivAtom } from '../src/sources/arxiv.js';
import { mapCrossrefWork, type CrossrefWork } from '../src/sources/crossref.js';
import { mapOpenAlexWork, type OpenAlexWork } from '../src/sources/openalex.js';
import { mapS2Paper, type S2Paper } from '../src/sources/semanticScholar.js';
import { fixture, fixtureJson } from './helpers.js';

const openalex = fixtureJson<{ results: OpenAlexWork[] }>('openalex-search.json').results.map(mapOpenAlexWork);
const s2 = fixtureJson<{ data: S2Paper[] }>('s2-search.json').data.map(mapS2Paper);
const crossref = mapCrossrefWork(fixtureJson<{ message: CrossrefWork }>('crossref-work.json').message);
const arxiv = parseArxivAtom(fixture('arxiv-search.xml'));

describe('merging on DOI', () => {
  it('merges the same paper from four sources', () => {
    const merged = mergeRecords([...openalex, ...s2, crossref, ...arxiv]);
    const taa = merged.find((p) => p.ids.doi === '10.1234/synth.taa.2021')!;
    expect(taa).toBeDefined();
    expect(taa.foundIn.sort()).toEqual(['arxiv', 'crossref', 'openalex', 'semanticscholar']);
    expect(taa.id).toBe('doi:10.1234/synth.taa.2021');
    expect(taa.ids).toMatchObject({ arxiv: '2101.00001', openalex: 'W100', semanticScholar: 'a'.repeat(40) });
    // Crossref wins for bibliographic fields, arXiv for the abstract.
    expect(taa.venue).toBe('Journal of Synthetic Graphics');
    expect(taa.abstract).toMatch(/from arXiv/);
    expect(taa.url).toBe('https://doi.org/10.1234/synth.taa.2021');
  });

  it('does not merge different DOIs even if the title is the same', () => {
    const merged = mergeRecords(openalex);
    const sameTitle = merged.filter((p) => p.title === 'A Synthetic Study of Temporal Anti-Aliasing');
    expect(sameTitle).toHaveLength(2);
  });

  it('links an arXiv record without a DOI to the right paper via the arXiv ID from Semantic Scholar', () => {
    const arxivNoDoi: SourceRecord = { ...arxiv[0]!, doi: undefined };
    const merged = mergeRecords([crossref, arxivNoDoi, s2[0]!]);
    expect(merged).toHaveLength(1);
    expect(merged[0]!.foundIn.sort()).toEqual(['arxiv', 'crossref', 'semanticscholar']);
  });

  it('links by title only when it is unambiguous', () => {
    const a: SourceRecord = { source: 'arxiv', sourceId: '1', title: 'Synthetic Level of Detail for Real-Time Terrain', year: 2017 };
    const b: SourceRecord = { source: 'crossref', sourceId: '10.1/x', doi: '10.1/x', title: 'Synthetic level-of-detail for real time terrain', year: 2018 };
    expect(mergeRecords([a, b])).toHaveLength(1);
    const c: SourceRecord = { ...b, sourceId: '10.1/y', doi: '10.1/y' };
    expect(mergeRecords([a, b, c])).toHaveLength(3);
    const old: SourceRecord = { ...b, year: 2010 };
    expect(mergeRecords([a, old])).toHaveLength(2);
  });

  it('sorts with reciprocal rank fusion so hits in several sources come first', () => {
    const records = [...openalex, ...s2];
    const ranks = [...openalex.map((_, i) => i), ...s2.map((_, i) => i)];
    const merged = mergeRecords(records, ranks);
    expect(merged[0]!.ids.doi).toBe('10.1234/synth.taa.2021');
  });

  it('filters on year and venue with aliases', () => {
    const merged = mergeRecords([...openalex, ...s2, crossref, ...arxiv]);
    expect(applyFilters(merged, { yearFrom: 2022 }).every((p) => (p.year ?? 0) >= 2022)).toBe(true);
    const hpg = applyFilters(merged, { venue: 'hpg' }, ['High-Performance Graphics']);
    expect(hpg.map((p) => p.ids.doi)).toEqual(['10.1234/synth.shadow.2019']);
  });

  it('marks pure arXiv finds as preprints', () => {
    const p = buildMerged([arxiv[1]!]);
    expect(p.venue).toBe('arXiv (preprint)');
    expect(p.id).toBe('arxiv:2303.00003');
  });
});

describe('quality signals', () => {
  const now = new Date('2026-06-01T00:00:00Z');

  it('shows the signals separately without a combined score', () => {
    const paper = mergeRecords([...openalex.slice(0, 1), s2[0]!, crossref, arxiv[0]!])[0]!;
    const s = computeSignals(paper, { now });
    expect(s.citations.bySource).toEqual({ openalex: 40, semanticscholar: 44, crossref: 38 });
    expect(s.citations.note).toMatch(/not meant to be added up/);
    expect(s.citationsPerYear.basis).toEqual({ source: 'openalex', citations: 40, years: 6 });
    expect(s.citationsPerYear.averagePerYear).toBeCloseTo(6.7, 1);
    expect(s.citationsPerYear.byYear?.map((b) => b.year)).toEqual([2021, 2022, 2023]);
    expect(s.influentialCitations).toMatchObject({ status: 'available', value: 6 });
    expect(s.venue).toMatchObject({ venue: 'Journal of Synthetic Graphics', year: 2021 });
    expect(s.retraction.status).toBe('no_notice_found');
    expect(s.retraction.checkedSources).toEqual(['crossref', 'openalex']);
    expect(s.codeAndData.status).toBe('found');
    expect(s.codeAndData.links.map((l) => l.url)).toEqual(
      expect.arrayContaining(['https://github.com/example/synthetic-taa', 'https://zenodo.org/records/123456']),
    );
    expect(s.disclaimer).toBe(CITATION_DISCLAIMER);
    expect(Object.keys(s)).not.toContain('score');
    expect(s.missing).toEqual([]);
  });

  it('reports retractions from Crossref (Retraction Watch)', () => {
    const rec = mapCrossrefWork(fixtureJson<{ message: CrossrefWork }>('crossref-retracted.json').message);
    const s = computeSignals(buildMerged([rec]), { now });
    expect(s.retraction.status).toBe('retracted');
    expect(s.retraction.notices.map((n) => n.type)).toContain('retraction');
    expect(s.retraction.notices.find((n) => n.type === 'retraction')?.date).toBe('2018-02-02');
  });

  it('lists missing signals with the reason and does not read them as low quality', () => {
    const s = computeSignals(buildMerged([arxiv[1]!]), { now, failedSources: ['semanticscholar', 'openalex', 'crossref'] });
    expect(s.citations.status).toBe('missing');
    expect(s.influentialCitations.status).toBe('missing');
    expect(s.retraction.status).toBe('unknown');
    const reasons = Object.fromEntries(s.missing.map((m) => [m.signal, m.reason]));
    expect(reasons['influentialCitations']).toMatch(/unavailable: Semantic Scholar/);
    expect(reasons['retraction']).toMatch(/DOI missing/);
    expect(s.codeAndData.status).toBe('not_found_in_checked_metadata');
    expect(s.venue.note).toMatch(/preprint/);
    expect(s.disclaimer).toMatch(/not low quality/);
  });

  it('finds code and data links in free text', () => {
    const links = extractCodeDataLinks(
      'See https://github.com/a/b. Data at https://huggingface.co/datasets/x/y and https://example.com/z.',
      'test',
    );
    expect(links).toEqual([
      { url: 'https://github.com/a/b', kind: 'code', foundIn: 'test' },
      { url: 'https://huggingface.co/datasets/x/y', kind: 'data', foundIn: 'test' },
    ]);
  });
});
