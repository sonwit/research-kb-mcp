import type { AppConfig } from '../config.js';
import type { FetchLike } from '../http/httpClient.js';
import { log } from '../logger.js';

export interface Embedder {
  /** Identifies the model; stored in the database so we detect model changes. */
  readonly id: string;
  dim(): Promise<number>;
  embedQuery(text: string): Promise<Float32Array>;
  embedPassages(texts: string[]): Promise<Float32Array[]>;
}

function l2normalize(v: Float32Array): Float32Array {
  let s = 0;
  for (const x of v) s += x * x;
  const n = Math.sqrt(s) || 1;
  for (let i = 0; i < v.length; i++) v[i]! /= n;
  return v;
}

/* ---------------- Hash embedder (offline, deterministic) ---------------- */

function fnv1a(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

export function tokenize(text: string): string[] {
  return (
    text
      .normalize('NFKD')
      .replace(/[̀-ͯ]/g, '')
      .toLowerCase()
      .match(/[a-z0-9]+/g) ?? []
  ).filter((t) => t.length > 1);
}

/**
 * "Feature hashing" of words and word pairs. No semantics, but deterministic and with no download.
 * Used in tests and as a fallback (EMBEDDING_PROVIDER=hash). In practice it gives an extra keyword signal.
 */
export class HashEmbedder implements Embedder {
  readonly id: string;
  constructor(private readonly dimension = 384) {
    this.id = `hash-${dimension}`;
  }
  async dim(): Promise<number> {
    return this.dimension;
  }
  private embed(text: string): Float32Array {
    const v = new Float32Array(this.dimension);
    const toks = tokenize(text).map((t) => (t.length > 4 ? t.replace(/(ing|ed|es|s)$/, '') : t));
    const feats = [...toks, ...toks.slice(1).map((t, i) => `${toks[i]}_${t}`)];
    for (const f of feats) {
      const h = fnv1a(f);
      v[h % this.dimension]! += (h & 0x80000000) === 0 ? 1 : -1;
    }
    return l2normalize(v);
  }
  async embedQuery(text: string): Promise<Float32Array> {
    return this.embed(text);
  }
  async embedPassages(texts: string[]): Promise<Float32Array[]> {
    return texts.map((t) => this.embed(t));
  }
}

/* ---------------- Local model via transformers.js ---------------- */

type FeatureExtractor = (
  input: string[],
  opts: { pooling: 'mean'; normalize: boolean },
) => Promise<{ tolist(): number[][] }>;

/**
 * Runs an embedding model locally in Node (ONNX via @huggingface/transformers).
 * The model is downloaded from Hugging Face the first time and stored in data/models.
 * E5 models require the prefixes "query: " and "passage: ".
 */
export class TransformersEmbedder implements Embedder {
  readonly id: string;
  private extractor?: Promise<FeatureExtractor>;
  private dimension?: number;
  private readonly isE5: boolean;

  constructor(
    private readonly model: string,
    private readonly cacheDir: string,
  ) {
    this.id = `transformers:${model}`;
    this.isE5 = /e5/i.test(model);
  }

  private load(): Promise<FeatureExtractor> {
    this.extractor ??= (async () => {
      // Optional dependency: loaded dynamically so the rest of the server works without it.
      type TransformersModule = {
        env: { cacheDir: string };
        pipeline: (task: string, model: string, opts: { dtype: string }) => Promise<unknown>;
      };
      const moduleName = '@huggingface/transformers';
      let mod: TransformersModule;
      try {
        mod = (await import(moduleName)) as TransformersModule;
      } catch {
        throw new Error(
          'The package @huggingface/transformers is not installed. Run "npm install" (optional dependency) ' +
            'or set EMBEDDING_PROVIDER=openai|hash|none.',
        );
      }
      mod.env.cacheDir = this.cacheDir;
      log.info(`Loading embedding model ${this.model} (the first time it is downloaded to ${this.cacheDir}) …`);
      const pipe = await mod.pipeline('feature-extraction', this.model, { dtype: 'q8' });
      return pipe as unknown as FeatureExtractor;
    })();
    return this.extractor;
  }

  private async run(texts: string[]): Promise<Float32Array[]> {
    const ex = await this.load();
    const out: Float32Array[] = [];
    const batch = 16;
    for (let i = 0; i < texts.length; i += batch) {
      const t = await ex(texts.slice(i, i + batch), { pooling: 'mean', normalize: true });
      for (const row of t.tolist()) out.push(Float32Array.from(row));
    }
    if (out[0]) this.dimension = out[0].length;
    return out;
  }

  async dim(): Promise<number> {
    if (this.dimension) return this.dimension;
    await this.run(['dimensjonstest']);
    return this.dimension!;
  }
  async embedQuery(text: string): Promise<Float32Array> {
    return (await this.run([this.isE5 ? `query: ${text}` : text]))[0]!;
  }
  async embedPassages(texts: string[]): Promise<Float32Array[]> {
    return this.run(this.isE5 ? texts.map((t) => `passage: ${t}`) : texts);
  }
}

/* ---------------- OpenAI-compatible endpoint (Ollama, LM Studio, vLLM, OpenAI …) ---------------- */

export class OpenAiCompatibleEmbedder implements Embedder {
  readonly id: string;
  private dimension?: number;
  private readonly fetchImpl: FetchLike;

  constructor(
    private readonly baseUrl: string,
    private readonly model: string,
    private readonly apiKey?: string,
    fetchImpl?: FetchLike,
  ) {
    this.id = `openai:${model}`;
    this.fetchImpl = fetchImpl ?? ((i, init) => fetch(i, init));
  }

  private async run(texts: string[]): Promise<Float32Array[]> {
    const out: Float32Array[] = [];
    for (let i = 0; i < texts.length; i += 32) {
      const res = await this.fetchImpl(`${this.baseUrl.replace(/\/+$/, '')}/embeddings`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(this.apiKey ? { Authorization: `Bearer ${this.apiKey}` } : {}),
        },
        body: JSON.stringify({ model: this.model, input: texts.slice(i, i + 32) }),
        signal: AbortSignal.timeout(120_000),
      });
      if (!res.ok) throw new Error(`Embedding endpoint responded HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
      const body = (await res.json()) as { data: { embedding: number[]; index: number }[] };
      const sorted = [...body.data].sort((a, b) => a.index - b.index);
      for (const d of sorted) out.push(l2normalize(Float32Array.from(d.embedding)));
    }
    if (out[0]) this.dimension = out[0].length;
    return out;
  }

  async dim(): Promise<number> {
    if (this.dimension) return this.dimension;
    await this.run(['dimension probe']);
    return this.dimension!;
  }
  async embedQuery(text: string): Promise<Float32Array> {
    return (await this.run([text]))[0]!;
  }
  async embedPassages(texts: string[]): Promise<Float32Array[]> {
    return this.run(texts);
  }
}

export function createEmbedder(config: AppConfig): Embedder | undefined {
  const e = config.embedding;
  switch (e.provider) {
    case 'none':
      return undefined;
    case 'hash':
      return new HashEmbedder(384);
    case 'openai':
      if (!e.baseUrl) throw new Error('EMBEDDING_PROVIDER=openai requires EMBEDDING_BASE_URL (e.g. http://localhost:11434/v1).');
      return new OpenAiCompatibleEmbedder(e.baseUrl, e.model, e.apiKey);
    case 'transformers':
    default:
      return new TransformersEmbedder(e.model, config.modelsDir);
  }
}
