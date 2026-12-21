import fs from 'node:fs';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, describe, expect, it } from 'vitest';
import type { App } from '../src/app.js';
import { createServer } from '../src/server.js';
import { fakeFetch, standardRoutes, testApp, tmpDir } from './helpers.js';

let app: App | undefined;
let client: Client | undefined;
afterEach(async () => {
  await client?.close();
  app?.close();
});

async function connect(): Promise<Client> {
  app = testApp(tmpDir(), fakeFetch(standardRoutes()));
  const server = createServer(app);
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  client = new Client({ name: 'test', version: '1.0.0' });
  await client.connect(b);
  return client;
}

function parse(res: unknown): Record<string, unknown> {
  const r = res as { content: { type: string; text: string }[]; isError?: boolean };
  expect(r.isError ?? false).toBe(false);
  return JSON.parse(r.content[0]!.text) as Record<string, unknown>;
}

describe('MCP server', () => {
  it('exposes the tools and general instructions', async () => {
    const c = await connect();
    const { tools } = await c.listTools();
    expect(tools.map((t) => t.name).sort()).toEqual([
      'delete_documents',
      'find_open_access',
      'get_citations',
      'get_paper',
      'ingest_document',
      'ingest_status',
      'list_documents',
      'list_import_files',
      'list_profiles',
      'list_tags',
      'search_knowledge',
      'search_papers',
      'tag_documents',
    ]);
    const instructions = c.getInstructions()!;
    expect(instructions).toMatch(/The default is realtime-rendering/);
    expect(instructions).toMatch(/sports-science/);
    expect(instructions).toMatch(/list_tags/);
    const search = tools.find((t) => t.name === 'search_papers')!;
    expect((search.inputSchema.properties as Record<string, { enum?: string[] }>).profile?.enum).toContain('ai-agents');
  });

  it('runs a whole flow: search → paper → OA → index → search the knowledge base → list', async () => {
    const c = await connect();
    const search = parse(await c.callTool({ name: 'search_papers', arguments: { query: 'temporal anti-aliasing', limit: 3 } }));
    const first = (search['results'] as { id: string }[])[0]!;
    expect(first.id).toBe('doi:10.1234/synth.taa.2021');

    const paper = parse(await c.callTool({ name: 'get_paper', arguments: { id: first.id } }));
    expect((paper['signals'] as { disclaimer: string }).disclaimer).toMatch(/attention, not validity/);

    const oa = parse(await c.callTool({ name: 'find_open_access', arguments: { id: '10.1234/synth.taa.2021' } }));
    expect((oa['best'] as { licenseStatus: string }).licenseStatus).toBe('open');

    const importDir = app!.config.importAllowedDirs[0]!;
    fs.mkdirSync(importDir, { recursive: true });
    fs.writeFileSync(path.join(importDir, 'taa.md'), '# TAA-notat\n\nNeighbourhood clamping reduces ghosting in temporal anti-aliasing.\n');
    const ingest = parse(
      await c.callTool({ name: 'ingest_document', arguments: { path: 'taa.md', paperId: '10.1234/synth.taa.2021', license: 'cc-by' } }),
    );
    expect(ingest['status']).toBe('indexed');

    const kb = parse(await c.callTool({ name: 'search_knowledge', arguments: { query: 'ghosting clamping' } }));
    const hit = (kb['results'] as { citation: string; source: { doi: string } }[])[0]!;
    expect(hit.source.doi).toBe('10.1234/synth.taa.2021');
    expect(hit.citation).toMatch(/Testesen and Prøve \(2021\)/);

    const list = parse(await c.callTool({ name: 'list_documents', arguments: {} }));
    expect(list['total']).toBe(1);
    expect((list['documents'] as { license: string }[])[0]!.license).toBe('cc-by');
  });

  it('returns isError with an explanation on invalid input', async () => {
    const c = await connect();
    const res = (await c.callTool({ name: 'get_paper', arguments: { id: 'ikke-en-id' } })) as {
      isError?: boolean;
      content: { text: string }[];
    };
    expect(res.isError).toBe(true);
    expect(res.content[0]!.text).toMatch(/Does not recognize/);
    const bad = (await c.callTool({ name: 'ingest_document', arguments: { url: 'https://sci-hub.se/10.1/x' } })) as {
      isError?: boolean;
      content: { text: string }[];
    };
    expect(bad.isError).toBe(true);
    expect(bad.content[0]!.text).toMatch(/shadow library/);
  });
});
