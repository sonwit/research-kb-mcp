import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadDotEnv } from '../src/config.js';
import { isArxivDoi, normalizeArxivId, normalizeDoi, parsePaperId, titleFingerprint } from '../src/papers/ids.js';
import { mostPermissive, normalizeLicense } from '../src/papers/license.js';

describe('identifiers', () => {
  it('normalizes DOIs from different spellings', () => {
    expect(normalizeDoi('https://doi.org/10.1145/3592433')).toBe('10.1145/3592433');
    expect(normalizeDoi('doi:10.1145/ABC.Def')).toBe('10.1145/abc.def');
    expect(normalizeDoi('http://dx.doi.org/10.1016/S0140-6736(97)11096-0')).toBe('10.1016/s0140-6736(97)11096-0');
    expect(normalizeDoi('10.1234/x.')).toBe('10.1234/x');
    expect(normalizeDoi('ikke en doi')).toBeUndefined();
  });

  it('normalizes the arXiv ID and removes the version', () => {
    expect(normalizeArxivId('arXiv:2308.04079v2')).toBe('2308.04079');
    expect(normalizeArxivId('https://arxiv.org/pdf/2308.04079v1.pdf')).toBe('2308.04079');
    expect(normalizeArxivId('https://arxiv.org/abs/cs/0112017')).toBe('cs/0112017');
    expect(normalizeArxivId('10.48550/arXiv.2308.04079')).toBe('2308.04079');
    expect(normalizeArxivId('hello')).toBeUndefined();
  });

  it('recognizes ID types', () => {
    expect(parsePaperId('10.1145/3592433')).toEqual({ kind: 'doi', value: '10.1145/3592433' });
    expect(parsePaperId('https://doi.org/10.48550/arXiv.2308.04079')).toEqual({ kind: 'arxiv', value: '2308.04079' });
    expect(parsePaperId('2308.04079')).toEqual({ kind: 'arxiv', value: '2308.04079' });
    expect(parsePaperId('W2741809807')).toEqual({ kind: 'openalex', value: 'W2741809807' });
    expect(parsePaperId('https://openalex.org/W2741809807')).toEqual({ kind: 'openalex', value: 'W2741809807' });
    expect(parsePaperId('a'.repeat(40))).toEqual({ kind: 'semanticscholar', value: 'a'.repeat(40) });
    expect(parsePaperId('CorpusId:12345')).toEqual({ kind: 'semanticscholar', value: 'CorpusId:12345' });
    expect(parsePaperId('tull')).toBeUndefined();
    expect(isArxivDoi('10.48550/arxiv.2308.04079')).toBe(true);
  });

  it('makes title fingerprints independent of punctuation and accents', () => {
    expect(titleFingerprint('Real-Time Rendering: Café <i>Edition</i>')).toBe(titleFingerprint('real time rendering cafe edition'));
    expect(titleFingerprint('Short')).toBeUndefined();
  });
});

describe('license normalization', () => {
  it('recognizes Creative Commons in URL and code form', () => {
    expect(normalizeLicense('http://creativecommons.org/licenses/by/4.0/')).toMatchObject({ license: 'cc-by', status: 'open' });
    expect(normalizeLicense('https://creativecommons.org/licenses/by-nc-nd/4.0/')).toMatchObject({ license: 'cc-by-nc-nd', status: 'open' });
    expect(normalizeLicense('https://creativecommons.org/publicdomain/zero/1.0/')).toMatchObject({ license: 'cc0', status: 'open' });
    expect(normalizeLicense('cc-by')).toMatchObject({ license: 'cc-by', status: 'open' });
    expect(normalizeLicense('CCBYNCSA')).toMatchObject({ license: 'cc-by-nc-sa', status: 'open' });
    expect(normalizeLicense('cc-by-4.0')).toMatchObject({ license: 'cc-by', status: 'open' });
  });

  it('distinguishes restricted and unknown licenses', () => {
    expect(normalizeLicense('http://arxiv.org/licenses/nonexclusive-distrib/1.0/')).toMatchObject({
      license: 'arxiv-nonexclusive',
      status: 'restricted',
    });
    expect(normalizeLicense('https://www.elsevier.com/tdm/userlicense/1.0/').status).toBe('restricted');
    expect(normalizeLicense('publisher-specific-oa').status).toBe('restricted');
    expect(normalizeLicense('implied-oa').status).toBe('unknown');
    expect(normalizeLicense(undefined)).toMatchObject({ status: 'unknown' });
    expect(normalizeLicense(undefined).terms).toMatch(/not be treated as free to share/);
  });

  it('picks the most open license', () => {
    expect(mostPermissive([normalizeLicense(undefined), normalizeLicense('cc-by')]).license).toBe('cc-by');
  });
});

describe('.env', () => {
  it('reads .env without overriding variables that are already set', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'env-test-'));
    const file = path.join(dir, '.env');
    fs.writeFileSync(file, 'KB_TEST_FRA_FIL=fil\nKB_TEST_SATT=fil\n');
    process.env['KB_TEST_SATT'] = 'miljo';
    try {
      expect(loadDotEnv(file)).toBe(true);
      expect(process.env['KB_TEST_FRA_FIL']).toBe('fil');
      expect(process.env['KB_TEST_SATT']).toBe('miljo');
      expect(loadDotEnv(path.join(dir, 'finnes-ikke'))).toBe(false);
    } finally {
      delete process.env['KB_TEST_FRA_FIL'];
      delete process.env['KB_TEST_SATT'];
    }
  });
});
