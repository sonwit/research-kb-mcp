#!/usr/bin/env node
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { createApp } from './app.js';
import { loadConfig, loadDotEnv } from './config.js';
import { log, redirectConsoleToStderr, setLogLevel } from './logger.js';
import { createServer, SERVER_VERSION } from './server.js';
import { startHttpServer, validateHttpOptions } from './httpServer.js';

async function main(): Promise<void> {
  // stdout is the MCP channel in stdio mode; everything else must go to stderr.
  redirectConsoleToStderr();
  const dotEnv = loadDotEnv();
  const config = loadConfig();
  setLogLevel(config.logLevel);
  const { server: srv } = config;
  // Validate the HTTP settings before anything else starts, so a bad token stops startup with a clear message.
  if (srv.transport === 'http') validateHttpOptions(srv);

  const app = createApp(config);
  if (app.store.chunkContextStale())
    log.warn(
      'The knowledge base was indexed with an older chunk context. Search works, but stop the server and run ' +
        '"npm run kb:reembed" (in Docker: node dist/reindex.js) to rebuild the keyword index and vectors.',
    );
  let close: () => Promise<void>;

  if (srv.transport === 'http') {
    const httpServer = await startHttpServer(app, srv);
    close = () => new Promise<void>((r) => httpServer.close(() => r()));
  } else {
    const server = createServer(app);
    await server.connect(new StdioServerTransport());
    close = () => server.close();
  }

  const shutdown = async () => {
    try {
      await close();
    } finally {
      app.close();
      process.exit(0);
    }
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  log.info(
    `shelf-mcp ${SERVER_VERSION} started (${srv.transport}). Domain: ${app.domain.id}. ` +
      `Sources: ${config.sourcesEnabled.join(', ')}. Data: ${config.dataDir}. Embeddings: ${app.embedder?.id ?? 'off'}. ` +
      `Re-ranking: ${app.reranker ? `${app.reranker.id}, ${config.rerank.candidates} candidates` : 'off'}. ` +
      `.env: ${dotEnv ? 'loaded' : 'not found'}.`,
  );
  if (!config.contactEmail) log.warn('CONTACT_EMAIL is not set: Unpaywall is off, and Crossref is used in the public pool.');
  if (!config.openalexApiKey) log.warn('OPENALEX_API_KEY is not set: OpenAlex has a very low daily budget without a key.');
}

main().catch((err) => {
  log.error('Startup failed', err);
  process.exit(1);
});
