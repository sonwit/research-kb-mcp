import { randomUUID } from 'node:crypto';
import { log } from '../logger.js';
import { IngestError, type IngestInput, type IngestResult } from './ingest.js';

export type IngestJobStatus = 'queued' | 'running' | 'done' | 'failed';

/** What the caller sees of a job. */
export interface IngestJobView {
  jobId: string;
  status: IngestJobStatus;
  /** What is being indexed: the path, URL or paper ID from the input. */
  source: string;
  /** Place in the queue, 1 = next to start (only while queued). */
  queuePosition?: number;
  /** Latest progress message, e.g. "Docling: started". */
  lastMessage?: string;
  createdAt: string;
  startedAt?: string;
  finishedAt?: string;
  /** Seconds since the job started (or until it finished). */
  elapsedS?: number;
  result?: IngestResult;
  error?: string;
}

interface Job {
  id: string;
  key: string;
  input: IngestInput;
  status: IngestJobStatus;
  createdAt: Date;
  startedAt?: Date;
  finishedAt?: Date;
  lastMessage?: string;
  result?: IngestResult;
  error?: string;
  /** Resolves when the job is done or failed. Never rejects. */
  settled: Promise<void>;
  listeners: Set<(message: string) => void>;
}

export type IngestRunner = (input: IngestInput, progress: (message: string) => void) => Promise<IngestResult>;

export interface IngestJobQueueOptions {
  /** How many finished jobs to keep for ingest_status. Older ones are forgotten. */
  keepFinished?: number;
  /** Most queued and running jobs at once. Protects the server from an unbounded queue. */
  maxActive?: number;
  /** Turns an error into the message the caller sees. */
  describeError?: (err: unknown) => string;
}

/** Same source and replace flag means the same job, so a retried call joins the running job instead of queuing a new one. */
function jobKey(input: IngestInput): string {
  return JSON.stringify([input.path ?? null, input.url ?? null, input.paperId ?? null, input.replace ?? false]);
}

function sourceOf(input: IngestInput): string {
  return input.path ?? input.url ?? input.paperId ?? '?';
}

/**
 * Runs ingestion in the background, one document at a time, independent of the MCP request that started it.
 * A long PDF can take longer than an MCP client is willing to wait for one tool call; the job keeps running after
 * the request is gone, and the caller checks on it with ingest_status. Jobs live in memory and are lost on restart;
 * the ingestion itself only writes to the knowledge base when it is finished, so nothing is left half-written.
 */
export class IngestJobQueue {
  private readonly jobs = new Map<string, Job>();
  private readonly order: string[] = [];
  private tail: Promise<void> = Promise.resolve();
  private readonly keepFinished: number;
  private readonly maxActive: number;
  private readonly describeError: (err: unknown) => string;

  constructor(
    private readonly run: IngestRunner,
    opts: IngestJobQueueOptions = {},
  ) {
    this.keepFinished = opts.keepFinished ?? 100;
    this.maxActive = opts.maxActive ?? 50;
    this.describeError = opts.describeError ?? ((err) => (err instanceof Error ? err.message : String(err)));
  }

  /** Queues a job, or returns the active job for the same source. */
  submit(input: IngestInput): { job: IngestJobView; joined: boolean } {
    const key = jobKey(input);
    const active = this.order.map((id) => this.jobs.get(id)!).filter((j) => j.status === 'queued' || j.status === 'running');
    const same = active.find((j) => j.key === key);
    if (same) return { job: this.view(same), joined: true };
    if (active.length >= this.maxActive)
      throw new IngestError(`${active.length} documents are already queued or running. Wait for some to finish (see ingest_status).`);

    let resolveSettled!: () => void;
    const job: Job = {
      id: randomUUID(),
      key,
      input,
      status: 'queued',
      createdAt: new Date(),
      settled: new Promise<void>((r) => (resolveSettled = r)),
      listeners: new Set(),
    };
    this.jobs.set(job.id, job);
    this.order.push(job.id);
    this.tail = this.tail.then(() => this.execute(job).finally(resolveSettled));
    return { job: this.view(job), joined: false };
  }

  private async execute(job: Job): Promise<void> {
    job.status = 'running';
    job.startedAt = new Date();
    const progress = (message: string) => {
      log.info(`ingest: ${message}`);
      job.lastMessage = message;
      for (const l of job.listeners) l(message);
    };
    try {
      job.result = await this.run(job.input, progress);
      job.status = 'done';
    } catch (err) {
      job.error = this.describeError(err);
      job.status = 'failed';
    } finally {
      job.finishedAt = new Date();
      job.listeners.clear();
      this.prune();
    }
    log.info(`ingest job ${job.id} (${sourceOf(job.input)}): ${job.status}`);
  }

  /** Forgets the oldest finished jobs beyond keepFinished. */
  private prune(): void {
    const finished = this.order.filter((id) => {
      const s = this.jobs.get(id)!.status;
      return s === 'done' || s === 'failed';
    });
    for (const id of finished.slice(0, Math.max(0, finished.length - this.keepFinished))) {
      this.jobs.delete(id);
      this.order.splice(this.order.indexOf(id), 1);
    }
  }

  /**
   * Waits up to `ms` for the job to finish, and returns its state either way. `onProgress` gets the job's progress
   * messages while waiting.
   */
  async wait(jobId: string, ms: number, onProgress?: (message: string) => void): Promise<IngestJobView | undefined> {
    const job = this.jobs.get(jobId);
    if (!job) return undefined;
    if (ms > 0 && (job.status === 'queued' || job.status === 'running')) {
      if (onProgress) job.listeners.add(onProgress);
      let timer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([job.settled, new Promise<void>((r) => (timer = setTimeout(r, ms)))]);
      } finally {
        clearTimeout(timer);
        if (onProgress) job.listeners.delete(onProgress);
      }
    }
    return this.view(job);
  }

  get(jobId: string): IngestJobView | undefined {
    const job = this.jobs.get(jobId);
    return job ? this.view(job) : undefined;
  }

  /** Active jobs first (in queue order), then finished jobs, newest first. Results are left out to keep the list short. */
  list(): IngestJobView[] {
    const jobs = this.order.map((id) => this.jobs.get(id)!);
    const active = jobs.filter((j) => j.status === 'queued' || j.status === 'running');
    const finished = jobs.filter((j) => j.status === 'done' || j.status === 'failed').reverse();
    return [...active, ...finished].map((j) => {
      const { result, ...rest } = this.view(j);
      return result ? { ...rest, documentId: result.document.id, resultStatus: result.status } : rest;
    });
  }

  /** Resolves when every job queued so far has finished. Used on shutdown and in tests. */
  idle(): Promise<void> {
    return this.tail;
  }

  private view(job: Job): IngestJobView {
    const queued = this.order.filter((id) => this.jobs.get(id)!.status === 'queued');
    const end = job.finishedAt ?? new Date();
    return {
      jobId: job.id,
      status: job.status,
      source: sourceOf(job.input),
      queuePosition: job.status === 'queued' ? queued.indexOf(job.id) + 1 : undefined,
      lastMessage: job.lastMessage,
      createdAt: job.createdAt.toISOString(),
      startedAt: job.startedAt?.toISOString(),
      finishedAt: job.finishedAt?.toISOString(),
      elapsedS: job.startedAt ? Math.round((end.getTime() - job.startedAt.getTime()) / 1000) : undefined,
      result: job.result,
      error: job.error,
    };
  }
}
