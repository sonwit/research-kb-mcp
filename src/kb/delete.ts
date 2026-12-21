import fs from 'node:fs';
import path from 'node:path';
import type { AppConfig } from '../config.js';
import { summarizeDocument, type DocumentSummary } from './ingest.js';
import type { KnowledgeStore } from './store.js';

export interface DeleteResult {
  /** false: preview only, nothing has been deleted. */
  deleted: boolean;
  documents: DocumentSummary[];
  /** Chunks that disappear from search (keywords and vectors). */
  chunks: number;
  notes: string[];
}

export class DeleteError extends Error {}

/**
 * Deletes documents from the knowledge base: the document row, chunks, keyword index, vectors, tags and the private
 * copy in filesDir. The file in the import folder is never touched. Without `confirm` it only shows what would be deleted.
 * All the IDs must exist; otherwise nothing is deleted.
 */
export function deleteDocuments(
  store: KnowledgeStore,
  config: Pick<AppConfig, 'dataDir' | 'filesDir'>,
  documentIds: number[],
  confirm: boolean,
): DeleteResult {
  const ids = [...new Set(documentIds)];
  const missing = ids.filter((id) => !store.getDocument(id));
  if (missing.length > 0) throw new DeleteError(`Document ${missing.join(', ')} not found. Nothing was deleted.`);

  const rows = ids.map((id) => store.getDocument(id)!);
  const tags = store.tagsFor(ids);
  const documents = rows.map((r) => summarizeDocument(r, tags.get(r.id) ?? []));
  const chunks = rows.reduce((n, r) => n + r.chunk_count, 0);

  if (!confirm) {
    return {
      deleted: false,
      documents,
      chunks,
      notes: ['Preview: nothing has been deleted. Call again with confirm=true to delete.'],
    };
  }

  const notes: string[] = [];
  const filesRoot = path.resolve(config.filesDir);
  for (const r of rows) {
    store.removeDocument(r.id);
    if (!r.stored_file) continue;
    const file = path.resolve(config.dataDir, r.stored_file);
    // Only delete inside filesDir, whatever the database says.
    if (path.dirname(file) !== filesRoot) {
      notes.push(`Document ${r.id}: the stored file is outside the files folder and was not deleted.`);
      continue;
    }
    try {
      fs.unlinkSync(file);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT')
        notes.push(`Document ${r.id}: could not delete the stored file (${(err as Error).message}).`);
    }
  }
  notes.push('The files in the import folder were not touched.');
  return { deleted: true, documents, chunks, notes };
}
