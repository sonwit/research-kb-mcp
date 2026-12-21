import fs from 'node:fs';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { afterEach, describe, expect, it } from 'vitest';
import type { App } from '../src/app.js';
import { IngestError, type IngestInput, type IngestResult } from '../src/kb/ingest.js';
import { IngestJobQueue } from '../src/kb/ingestJobs.js';
import { parseText } from '../src/parsers/text.js';
import type { DocumentParser, ParsedDocument } from '../src/parsers/types.js';
import { createServer } from '../src/server.js';
import { fakeFetch, standardRoutes, testApp, tmpDir } from './helpers.js';

function deferred<T>() {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const fakeResult = (id: number): IngestResult =>
  ({ status: 'indexed', document: { id } as IngestResult['document'], notes: [] }) as IngestResult;

/** A runner where each call waits until the test releases it. */
function gatedRunner() {
  const gates = new Map<string, ReturnType<typeof deferred<IngestResult>>>();
  const started: string[] = [];
  const run = async (input: IngestInput, progress: (m: string) => void) => {
    const key = input.path!;
    started.push(key);
    progress(`parsing ${key}`);
    const g = deferred<IngestResult>();
    gates.set(key, g);
    return g.promise;
  };
  const gate = async (key: string) => {
    for (let i = 0; i < 100 && !gates.has(key); i++) await new Promise((r) => setTimeout(r, 1));
    return gates.get(key)!;
  };
  return { run, started, gate };
}

describe('IngestJobQueue', () => {
  it('runs jobs one at a time in order and reports queue position', async () => {
    const r = gatedRunner();
    const q = new IngestJobQueue(r.run);
    const a = q.submit({ path: 'a.pdf' }).job;
    const b = q.submit({ path: 'b.pdf' }).job;
    (await r.gate('a.pdf')).resolve(fakeResult(1));
    expect(q.get(b.jobId)!.status).not.toBe('done');

    await q.wait(a.jobId, 1000);
    expect(q.get(a.jobId)).toMatchObject({ status: 'done', result: { document: { id: 1 } } });
    (await r.gate('b.pdf')).resolve(fakeResult(2));
    await q.idle();
    expect(r.started).toEqual(['a.pdf', 'b.pdf']);
    expect(q.get(b.jobId)!.status).toBe('done');
  });

  it('gives the queue position of waiting jobs', async () => {
    const r = gatedRunner();
    const q = new IngestJobQueue(r.run);
    q.submit({ path: 'a.pdf' });
    const b = q.submit({ path: 'b.pdf' }).job;
    const c = q.submit({ path: 'c.pdf' }).job;
    await r.gate('a.pdf');
    expect(q.get(b.jobId)!.queuePosition).toBe(1);
    expect(q.get(c.jobId)!.queuePosition).toBe(2);
    expect(q.list().map((j) => j.source)).toEqual(['a.pdf', 'b.pdf', 'c.pdf']);
  });

  it('returns the running state when the wait times out, with the latest progress message', async () => {
    const r = gatedRunner();
    const q = new IngestJobQueue(r.run);
    const { job } = q.submit({ path: 'slow.pdf' });
    const messages: string[] = [];
    const state = await q.wait(job.jobId, 20, (m) => messages.push(m));
    expect(state).toMatchObject({ status: 'running', lastMessage: 'parsing slow.pdf' });
    expect(messages).toEqual(['parsing slow.pdf']);
    (await r.gate('slow.pdf')).resolve(fakeResult(1));
    await q.idle();
  });

  it('joins an active job for the same source instead of queuing it again', async () => {
    const r = gatedRunner();
    const q = new IngestJobQueue(r.run);
    const first = q.submit({ path: 'a.pdf', tags: ['x'] });
    const again = q.submit({ path: 'a.pdf', tags: ['y'] });
    expect(first.joined).toBe(false);
    expect(again).toMatchObject({ joined: true, job: { jobId: first.job.jobId } });
    expect(q.submit({ path: 'a.pdf', replace: true }).joined).toBe(false);

    (await r.gate('a.pdf')).resolve(fakeResult(1));
    await q.wait(first.job.jobId, 1000);
    // Finished jobs are not joined: a new call starts a new job.
    expect(q.submit({ path: 'a.pdf' }).joined).toBe(false);
  });

  it('marks failed jobs with the described error and keeps going', async () => {
    let n = 0;
    const q = new IngestJobQueue(
      async () => {
        if (++n === 1) throw new IngestError('File not found');
        return fakeResult(2);
      },
      { describeError: (e) => `described: ${(e as Error).message}` },
    );
    const a = q.submit({ path: 'a.pdf' }).job;
    const b = q.submit({ path: 'b.pdf' }).job;
    await q.idle();
    expect(q.get(a.jobId)).toMatchObject({ status: 'failed', error: 'described: File not found' });
    expect(q.get(b.jobId)!.status).toBe('done');
  });

  it('forgets the oldest finished jobs beyond keepFinished', async () => {
    const q = new IngestJobQueue(async (i) => fakeResult(Number(i.path)), { keepFinished: 2 });
    const ids = ['1', '2', '3'].map((p) => q.submit({ path: p }).job.jobId);
    await q.idle();
    expect(q.get(ids[0]!)).toBeUndefined();
    expect(q.list().map((j) => j.source)).toEqual(['3', '2']);
    expect(q.list()[0]).toMatchObject({ documentId: 3, resultStatus: 'indexed' });
    expect(q.list()[0]).not.toHaveProperty('result');
  });

  it('refuses new jobs when too many are active', async () => {
    const r = gatedRunner();
    const q = new IngestJobQueue(r.run, { maxActive: 2 });
    q.submit({ path: 'a.pdf' });
    q.submit({ path: 'b.pdf' });
    expect(() => q.submit({ path: 'c.pdf' })).toThrow(/already queued or running/);
    // Joining an active job is still allowed.
    expect(q.submit({ path: 'a.pdf' }).joined).toBe(true);
    (await r.gate('a.pdf')).resolve(fakeResult(1));
    (await r.gate('b.pdf')).resolve(fakeResult(2));
    await q.idle();
    expect(q.submit({ path: 'c.pdf' }).joined).toBe(false);
    (await r.gate('c.pdf')).resolve(fakeResult(3));
    await q.idle();
  });

  it('returns undefined for an unknown job', async () => {
    const q = new IngestJobQueue(async () => fakeResult(1));
    expect(await q.wait('nope', 10)).toBeUndefined();
  });
});

/** Text parser that waits until the test opens the gate, to simulate a long Docling run. */
class GatedParser implements DocumentParser {
  readonly name = 'gated';
  gate = deferred<void>();
  canParse(_mediaType: string, fileName: string): boolean {
    return fileName.endsWith('.md');
  }
  async parse(data: Buffer, fileName: string, _mediaType: string, onProgress?: (m: string) => void): Promise<ParsedDocument> {
    onProgress?.('Docling: started');
    await this.gate.promise;
    return parseText(data.toString('utf8'), fileName);
  }
}

describe('ingest_document in the background', () => {
  let app: App | undefined;
  let client: Client | undefined;
  afterEach(async () => {
    await client?.close();
    await app?.ingestJobs.idle();
    app?.close();
  });

  async function connect(parser: DocumentParser): Promise<Client> {
    app = testApp(tmpDir(), fakeFetch(standardRoutes()), {}, { parsers: [parser] });
    const server = createServer(app);
    const [a, b] = InMemoryTransport.createLinkedPair();
    await server.connect(a);
    client = new Client({ name: 'test', version: '1.0.0' });
    await client.connect(b);
    return client;
  }

  const body = (res: unknown) => {
    const r = res as { content: { text: string }[]; isError?: boolean };
    return { isError: r.isError ?? false, text: r.content[0]!.text, json: () => JSON.parse(r.content[0]!.text) as Record<string, unknown> };
  };

  it('returns a jobId for slow documents and the result through ingest_status', async () => {
    const parser = new GatedParser();
    const c = await connect(parser);
    const importDir = app!.config.importAllowedDirs[0]!;
    fs.mkdirSync(importDir, { recursive: true });
    fs.writeFileSync(path.join(importDir, 'book.md'), '# Ornithology\n\nFeathers are made of keratin.\n');

    const started = body(await c.callTool({ name: 'ingest_document', arguments: { path: 'book.md', tags: ['birds'], waitSeconds: 0 } }));
    expect(started.isError).toBe(false);
    const job = started.json();
    expect(job['status']).toMatch(/queued|running/);
    expect(job['jobId']).toEqual(expect.any(String));
    expect(String(job['notes'])).toMatch(/ingest_status/);

    // Starting the same file again joins the job instead of parsing it twice.
    const again = body(await c.callTool({ name: 'ingest_document', arguments: { path: 'book.md', waitSeconds: 0 } })).json();
    expect(again['jobId']).toBe(job['jobId']);
    expect(String(again['notes'])).toMatch(/joined/);

    const listed = body(await c.callTool({ name: 'ingest_status', arguments: {} })).json();
    expect(listed['jobs']).toEqual([expect.objectContaining({ jobId: job['jobId'], status: 'running', source: 'book.md' })]);

    parser.gate.resolve();
    const done = body(await c.callTool({ name: 'ingest_status', arguments: { jobId: job['jobId'], waitSeconds: 5 } })).json();
    expect(done).toMatchObject({ status: 'done', result: { status: 'indexed', document: { tags: ['birds'] } } });

    const docs = body(await c.callTool({ name: 'list_documents', arguments: {} })).json();
    expect(docs['total']).toBe(1);
  });

  it('returns the result directly when the document is done within waitSeconds', async () => {
    const parser = new GatedParser();
    parser.gate.resolve();
    const c = await connect(parser);
    const importDir = app!.config.importAllowedDirs[0]!;
    fs.mkdirSync(importDir, { recursive: true });
    fs.writeFileSync(path.join(importDir, 'note.md'), '# Note\n\nShort note.\n');
    const res = body(await c.callTool({ name: 'ingest_document', arguments: { path: 'note.md' } })).json();
    expect(res['status']).toBe('indexed');
  });

  it('reports input errors at once, without queuing a job', async () => {
    const c = await connect(new GatedParser());
    const missing = body(await c.callTool({ name: 'ingest_document', arguments: { path: 'nope.pdf' } }));
    expect(missing.isError).toBe(true);
    expect(missing.text).toMatch(/File not found/);
    const both = body(await c.callTool({ name: 'ingest_document', arguments: { path: 'a.md', url: 'https://example.org/a.pdf' } }));
    expect(both.isError).toBe(true);
    expect(both.text).toMatch(/either url or path/);
    expect(body(await c.callTool({ name: 'ingest_status', arguments: {} })).json()['jobs']).toEqual([]);
  });

  it('gives a clear error for an unknown jobId', async () => {
    const c = await connect(new GatedParser());
    const res = body(await c.callTool({ name: 'ingest_status', arguments: { jobId: 'unknown' } }));
    expect(res.isError).toBe(true);
    expect(res.text).toMatch(/No job with id unknown/);
  });
});
