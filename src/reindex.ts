#!/usr/bin/env node
/**
 * Rebuilds the keyword index and the vectors of the knowledge base from the stored chunks, with the current chunk
 * context and EMBEDDING_PROVIDER/EMBEDDING_MODEL. Run it after switching embedding model, and after an update that
 * changes the chunk context (the server logs a warning at startup then). Stop the server first.
 *
 *   npm run kb:reembed          # from a checkout
 *   node dist/reindex.js        # in the Docker image, with the same environment and /data volume as the server
 */
import { createApp } from './app.js';
import { loadConfig, loadDotEnv } from './config.js';
import { reindexKnowledgeBase } from './kb/reindex.js';

async function main(): Promise<void> {
  loadDotEnv();
  const app = createApp(loadConfig());
  try {
    const n = app.store.allChunks().length;
    console.log(
      app.embedder
        ? `Rebuilding the keyword index and vectors for ${n} chunks with ${app.embedder.id} …`
        : `EMBEDDING_PROVIDER=none: rebuilding the keyword index for ${n} chunks and removing the vector index …`,
    );
    const r = await reindexKnowledgeBase(app.store, app.embedder, (done, total) => {
      if (process.stdout.isTTY) process.stdout.write(`\r${done}/${total}`);
    });
    console.log(`${process.stdout.isTTY && app.embedder ? '\n' : ''}Done: ${r.documents} documents, ${r.chunks} chunks.`);
  } finally {
    app.close();
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
