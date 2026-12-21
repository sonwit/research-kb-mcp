/**
 * End-to-end run against the real MCP server over stdio, with a real network:
 *   search → paper with signals → find OA → index (Docling) → search the knowledge base → list → citations.
 *
 * Requires network access and docling-serve (docker compose up -d docling). Run:
 *   npm run build && npm run e2e
 * Optional: E2E_QUERY, E2E_PAPER (default arXiv:2308.04079, CC BY 4.0).
 */
import { call, connectToServer } from './mcpClient.js';

interface Step {
  name: string;
  ok: boolean;
  ms: number;
  detail: string;
}

const steps: Step[] = [];
const record = (name: string, ok: boolean, ms: number, detail: string) => {
  steps.push({ name, ok, ms, detail });
  console.log(`\n${ok ? '✔' : '✘'} ${name} (${(ms / 1000).toFixed(1)} s)\n${detail}`);
};

const query = process.env['E2E_QUERY'] ?? '3D Gaussian splatting real-time radiance field rendering';
const fallbackPaper = process.env['E2E_PAPER'] ?? 'arXiv:2308.04079';

type SourceStatus = { source: string; status: string; results?: number; message?: string };
const fmtSources = (s: SourceStatus[]) =>
  s.map((x) => `   - ${x.source}: ${x.status}${x.results !== undefined ? ` (${x.results})` : ''}${x.message ? ` – ${x.message.slice(0, 160)}` : ''}`).join('\n');

async function main() {
  const client = await connectToServer();
  const tools = await client.listTools();
  const required = ['search_papers', 'get_paper', 'get_citations', 'find_open_access', 'ingest_document', 'search_knowledge', 'list_documents'];
  const names = tools.tools.map((t) => t.name);
  record('Start the server and list tools', required.every((n) => names.includes(n)), 0, `   ${names.join(', ')}`);

  // 1. Search
  const search = await call<{ results: { id: string; title: string; year?: number; arxivId?: string; doi?: string; foundIn: string[] }[]; sources: SourceStatus[] }>(
    client,
    'search_papers',
    { query, limit: 5 },
  );
  record(
    `search_papers "${query}"`,
    search.ok && (search.data?.results.length ?? 0) > 0,
    search.ms,
    search.ok
      ? `${search.data!.results.map((r, i) => `   ${i + 1}. ${r.title} (${r.year ?? '?'}) [${r.id}] found in: ${r.foundIn.join(', ')}`).join('\n')}\n  Sources:\n${fmtSources(search.data!.sources)}`
      : `   ${search.error}`,
  );

  const candidate = search.data?.results.find((r) => r.arxivId) ?? undefined;
  const paperId = candidate ? `arXiv:${candidate.arxivId}` : fallbackPaper;

  // 2. Paper with signals
  const paper = await call<{ paper: { title: string; doi?: string }; signals: Record<string, { status: string }> & { missing: { signal: string; reason: string }[] }; sources: SourceStatus[] }>(
    client,
    'get_paper',
    { id: paperId, includeAbstract: false, includeRecommendations: true, recommendationLimit: 3 },
  );
  record(
    `get_paper ${paperId}`,
    paper.ok,
    paper.ms,
    paper.ok
      ? `   ${paper.data!.paper.title} (DOI: ${paper.data!.paper.doi ?? '–'})\n   Signals: ${Object.entries(paper.data!.signals)
          .filter(([k]) => !['missing', 'disclaimer'].includes(k))
          .map(([k, v]) => `${k}=${(v as { status: string }).status}`)
          .join(', ')}\n   Missing: ${paper.data!.signals.missing.map((m) => `${m.signal} (${m.reason})`).join('; ') || '–'}\n  Sources:\n${fmtSources(paper.data!.sources)}`
      : `   ${paper.error}`,
  );

  // 3. Open access
  const oa = await call<{ best?: { pdfUrl?: string; license?: string; licenseStatus: string; hostName?: string; reportedBy: string[] }; locations: unknown[]; notes: string[] }>(
    client,
    'find_open_access',
    { id: paperId },
  );
  record(
    `find_open_access ${paperId}`,
    oa.ok && !!oa.data?.best?.pdfUrl,
    oa.ms,
    oa.ok
      ? `   Best: ${oa.data!.best?.pdfUrl ?? '–'} | license ${oa.data!.best?.license ?? 'unknown'} (${oa.data!.best?.licenseStatus}) | ${oa.data!.best?.hostName ?? ''} via ${oa.data!.best?.reportedBy.join(', ')}\n   ${oa.data!.locations.length} locations. ${oa.data!.notes.join(' ')}`
      : `   ${oa.error}`,
  );

  // 4. Index
  let lastProgress = '';
  const ingest = await call<{ status: string; document: { id: number; title: string; license?: string; licenseStatus: string; chunks: number; pages?: number; parser: string }; parse?: { stats: Record<string, number>; warnings: string[] }; notes: string[] }>(
    client,
    'ingest_document',
    { paperId },
    {
      timeoutMs: 30 * 60_000,
      onProgress: (m) => {
        if (m !== lastProgress) process.stdout.write(`   … ${m}\n`);
        lastProgress = m;
      },
    },
  );
  record(
    `ingest_document ${paperId}`,
    ingest.ok && ['indexed', 'already_indexed', 'replaced'].includes(ingest.data?.status ?? ''),
    ingest.ms,
    ingest.ok
      ? `   Status: ${ingest.data!.status}. “${ingest.data!.document.title}” – ${ingest.data!.document.chunks} chunks, ${ingest.data!.document.pages ?? '?'} pages, license ${ingest.data!.document.license ?? 'unknown'} (${ingest.data!.document.licenseStatus}), parser ${ingest.data!.document.parser}\n   Parsing: ${JSON.stringify(ingest.data!.parse?.stats ?? {})}\n   Warnings: ${(ingest.data!.parse?.warnings ?? []).join(' | ') || '–'}\n   Notes: ${ingest.data!.notes.join(' | ') || '–'}`
      : `   ${ingest.error}`,
  );

  // 5. Search the knowledge base (in English, and in Norwegian to test cross-language retrieval)
  for (const q of [
    'how are 3D Gaussians projected to screen space and sorted for alpha blending',
    'hvordan styres tettheten av gaussene under optimeringen',
  ]) {
    const kb = await call<{ mode: string; results: { excerpt: string; citation: string; license: { status: string } }[]; notes: string[] }>(
      client,
      'search_knowledge',
      { query: q, limit: 3 },
    );
    record(
      `search_knowledge "${q}"`,
      kb.ok && (kb.data?.results.length ?? 0) > 0,
      kb.ms,
      kb.ok
        ? `   Mode: ${kb.data!.mode}\n${kb.data!.results.map((r, i) => `   ${i + 1}. “${r.excerpt.slice(0, 220)}”\n      → ${r.citation} [license: ${r.license.status}]`).join('\n')}${kb.data!.notes.length ? `\n   ${kb.data!.notes.join(' ')}` : ''}`
        : `   ${kb.error}`,
    );
  }

  // 6. List documents
  const list = await call<{ total: number; documents: { id: number; title: string; license?: string; licenseStatus: string; ingestedAt: string }[]; vectorIndex: string }>(
    client,
    'list_documents',
    {},
  );
  record(
    'list_documents',
    list.ok,
    list.ms,
    list.ok
      ? `   ${list.data!.total} document(s), vector index: ${list.data!.vectorIndex}\n${list.data!.documents.map((d) => `   #${d.id} ${d.title} | ${d.license ?? 'unknown'} (${d.licenseStatus}) | ${d.ingestedAt}`).join('\n')}`
      : `   ${list.error}`,
  );

  // 7. Citations and references
  for (const direction of ['citations', 'references'] as const) {
    const cites = await call<{ source?: string; items: { title: string; isInfluential?: boolean }[]; pagination: { nextOffset?: number; total?: number }; sources: SourceStatus[]; note: string }>(
      client,
      'get_citations',
      { id: paperId, direction, limit: 5 },
    );
    record(
      `get_citations ${paperId} (${direction})`,
      cites.ok && (cites.data?.items.length ?? 0) > 0,
      cites.ms,
      cites.ok
        ? `   Source: ${cites.data!.source ?? '–'}; ${cites.data!.items.length} hits, total=${cites.data!.pagination.total ?? '?'}, nextOffset=${cites.data!.pagination.nextOffset ?? '–'}\n${cites.data!.items.map((c) => `   - ${(c.title ?? '').slice(0, 120)}${c.isInfluential ? ' (influential)' : ''}`).join('\n')}\n   ${cites.data!.note}\n  Sources:\n${fmtSources(cites.data!.sources)}`
        : `   ${cites.error}`,
    );
  }

  await client.close();

  console.log('\n=== Summary ===');
  for (const s of steps) console.log(`${s.ok ? 'OK  ' : 'FAIL'}  ${s.name}  (${(s.ms / 1000).toFixed(1)} s)`);
  const failed = steps.filter((s) => !s.ok).length;
  console.log(failed === 0 ? '\nAll steps OK.' : `\n${failed} step(s) failed (see details above).`);
  process.exitCode = failed === 0 ? 0 : 1;
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
