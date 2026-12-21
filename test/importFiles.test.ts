import fs from 'node:fs';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { App } from '../src/app.js';
import { listImportFiles } from '../src/kb/importFiles.js';
import { fakeFetch, testApp, tmpDir } from './helpers.js';

let app: App | undefined;
afterEach(() => app?.close());

function setup(): { a: App; importDir: string } {
  const dataDir = tmpDir();
  const importDir = path.join(dataDir, 'import');
  fs.mkdirSync(path.join(importDir, 'sources', 'books'), { recursive: true });
  fs.writeFileSync(path.join(importDir, 'note.md'), '# Shadows\n\nShadow mapping renders depth from the light.');
  fs.writeFileSync(path.join(importDir, 'sources', 'paper.pdf'), '%PDF-1.4 not really');
  fs.writeFileSync(path.join(importDir, 'sources', 'books', 'book.epub'), 'x');
  fs.writeFileSync(path.join(importDir, 'sources', 'cover.jpg'), 'x');
  fs.writeFileSync(path.join(importDir, '.DS_Store'), 'x');
  fs.symlinkSync('/etc/hostname', path.join(importDir, 'link.md'));
  app = testApp(dataDir, fakeFetch([]));
  return { a: app, importDir };
}

describe('list_import_files', () => {
  it('lists files in subfolders with paths that ingest_document accepts, and skips hidden files and symlinks', () => {
    const { a } = setup();
    const res = listImportFiles(a.config, a.store, { limit: 200 });
    expect(res.files.map((f) => f.path)).toEqual(['note.md', 'sources/books/book.epub', 'sources/cover.jpg', 'sources/paper.pdf']);
    expect(res.files.find((f) => f.path === 'sources/cover.jpg')?.supported).toBe(false);
    expect(res.files.find((f) => f.path === 'note.md')?.supported).toBe(true);
    expect(res.total).toBe(4);
    expect(res.truncated).toBe(false);
  });

  it('marks indexed files and filters them out with onlyNew', async () => {
    const { a } = setup();
    const ingested = await a.ingestor.ingest({ path: 'note.md' });
    const all = listImportFiles(a.config, a.store, { limit: 200 });
    expect(all.files.find((f) => f.path === 'note.md')?.indexed?.documentId).toBe(ingested.document.id);
    const fresh = listImportFiles(a.config, a.store, { onlyNew: true, limit: 200 });
    expect(fresh.files.map((f) => f.path)).toEqual(['sources/books/book.epub', 'sources/paper.pdf']);
  });

  it('narrows down to a subfolder and refuses to leave the import folder', () => {
    const { a } = setup();
    expect(listImportFiles(a.config, a.store, { folder: 'sources/books', limit: 200 }).files.map((f) => f.path)).toEqual([
      'sources/books/book.epub',
    ]);
    expect(() => listImportFiles(a.config, a.store, { folder: '../', limit: 200 })).toThrow(/subfolder/);
    expect(() => listImportFiles(a.config, a.store, { folder: '/etc', limit: 200 })).toThrow(/subfolder/);
    expect(() => listImportFiles(a.config, a.store, { folder: 'missing', limit: 200 })).toThrow(/not found/);
  });

  it('respects limit', () => {
    const { a } = setup();
    const res = listImportFiles(a.config, a.store, { limit: 2 });
    expect(res.files).toHaveLength(2);
    expect(res.total).toBe(4);
    expect(res.truncated).toBe(true);
  });
});
