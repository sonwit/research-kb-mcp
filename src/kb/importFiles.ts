import fs from 'node:fs';
import path from 'node:path';
import type { AppConfig } from '../config.js';
import { EXT_TYPES } from './ingest.js';
import type { KnowledgeStore } from './store.js';

export interface ImportFile {
  /** Pass this to ingest_document as `path`: relative for the first import folder, absolute for the others. */
  path: string;
  sizeBytes: number;
  modified: string;
  /** Whether ingest_document can parse this file type. */
  supported: boolean;
  /** Set if a document with the same file name is already indexed. */
  indexed?: { documentId: number; title?: string };
}

export interface ImportListing {
  importFolders: string[];
  files: ImportFile[];
  /** Number of files that matched, before `limit`. */
  total: number;
  truncated: boolean;
  notes: string[];
}

export class ImportListError extends Error {}

const MAX_DEPTH = 8;
const MAX_SCAN = 10_000;

/**
 * Lists the files in the import folders, so an agent does not have to guess paths. Read-only. Hidden files and
 * symbolic links are skipped, and nothing outside the import folders is ever listed.
 */
export function listImportFiles(
  config: Pick<AppConfig, 'importAllowedDirs'>,
  store: Pick<KnowledgeStore, 'documentsByFileName'>,
  opts: { folder?: string; onlyNew?: boolean; limit: number },
): ImportListing {
  const dirs = config.importAllowedDirs;
  const notes: string[] = [];
  const indexed = store.documentsByFileName();
  const found: ImportFile[] = [];
  let scanned = 0;

  dirs.forEach((dir, i) => {
    if (!fs.existsSync(dir)) {
      notes.push(`Import folder ${dir} does not exist.`);
      return;
    }
    const root = fs.realpathSync(dir);
    let start = root;
    if (opts.folder) {
      if (i > 0) return; // `folder` is relative to the first import folder
      start = path.resolve(root, opts.folder);
      if (start !== root && !start.startsWith(root + path.sep))
        throw new ImportListError('`folder` must be a subfolder of the import folder.');
      if (!fs.existsSync(start)) throw new ImportListError(`Folder not found in the import folder: ${opts.folder}`);
    }

    const walk = (current: string, depth: number): void => {
      if (depth > MAX_DEPTH || scanned >= MAX_SCAN) return;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(current, { withFileTypes: true });
      } catch {
        notes.push(`Could not read ${path.relative(root, current) || '.'}.`);
        return;
      }
      for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
        if (e.name.startsWith('.') || e.isSymbolicLink()) continue;
        const full = path.join(current, e.name);
        if (e.isDirectory()) {
          walk(full, depth + 1);
          continue;
        }
        if (!e.isFile() || ++scanned > MAX_SCAN) continue;
        const st = fs.statSync(full);
        const hit = indexed.get(e.name);
        found.push({
          path: i === 0 ? path.relative(root, full).split(path.sep).join('/') : full,
          sizeBytes: st.size,
          modified: st.mtime.toISOString(),
          supported: path.extname(e.name).toLowerCase() in EXT_TYPES,
          ...(hit ? { indexed: { documentId: hit.id, ...(hit.title ? { title: hit.title } : {}) } } : {}),
        });
      }
    };
    walk(start, 0);
  });

  if (scanned >= MAX_SCAN) notes.push(`Stopped after ${MAX_SCAN} files; narrow down with \`folder\`.`);
  const matching = opts.onlyNew ? found.filter((f) => f.supported && !f.indexed) : found;
  notes.push(
    '`indexed` is matched on file name only. A renamed copy shows as new, but ingest_document recognises identical content and does not index it twice.',
  );
  return {
    importFolders: dirs,
    files: matching.slice(0, opts.limit),
    total: matching.length,
    truncated: matching.length > opts.limit,
    notes,
  };
}
