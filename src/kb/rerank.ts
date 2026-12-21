import type { AppConfig } from '../config.js';
import { log } from '../logger.js';

/**
 * Scores (query, passage) pairs jointly. Used by search_knowledge to re-order the candidates from hybrid search.
 * Scores are in 0–1 (sigmoid of the model's logit), higher is more relevant.
 */
export interface Reranker {
  /** Identifies the model, shown in list_documents. */
  readonly id: string;
  score(query: string, passages: string[]): Promise<number[]>;
}

interface Tensor {
  data: ArrayLike<number>;
  dims: number[];
}
export type Tokenizer = (
  text: string[],
  opts: { text_pair: string[]; padding: boolean; truncation: boolean; max_length: number },
) => Record<string, unknown>;
export type Classifier = ((inputs: Record<string, unknown>) => Promise<{ logits: Tensor }>) & { dispose?: () => Promise<unknown> };

const sigmoid = (x: number) => 1 / (1 + Math.exp(-x));

/** After a failed load, searches use the hybrid order until this much time has passed, then the load is tried again. */
export const LOAD_RETRY_MS = 5 * 60_000;
/** The question is cut to this many characters, so a long question cannot crowd the passage out of the token window. */
export const MAX_QUERY_CHARS = 1000;

type Loader = () => Promise<{ tokenizer: Tokenizer; model: Classifier }>;

/**
 * Local cross-encoder via transformers.js (ONNX on CPU), e.g. a bge-reranker. Downloaded from Hugging Face the first
 * time and stored in data/models, like the embedding model.
 */
export class TransformersReranker implements Reranker {
  readonly id: string;
  private loaded?: Promise<{ tokenizer: Tokenizer; model: Classifier }>;
  private failedAt?: number;
  private readonly loader: Loader;
  private readonly now: () => number;

  constructor(
    private readonly model: string,
    private readonly cacheDir: string,
    private readonly opts: { dtype: string; maxLength: number; batchSize?: number },
    /** For tests: replaces loading from transformers.js. */
    deps: { loader?: Loader; now?: () => number } = {},
  ) {
    this.id = `transformers:${model} (${opts.dtype})`;
    this.loader = deps.loader ?? (() => this.loadTransformers());
    this.now = deps.now ?? Date.now;
  }

  private load() {
    if (!this.loaded && this.failedAt !== undefined && this.now() - this.failedAt < LOAD_RETRY_MS)
      throw new Error(`the re-ranking model failed to load less than ${LOAD_RETRY_MS / 60_000} minutes ago`);
    if (!this.loaded) {
      const p = this.loader();
      this.loaded = p;
      // A failed load is forgotten, so it is tried again, but not before LOAD_RETRY_MS has passed.
      p.catch(() => {
        if (this.loaded === p) this.loaded = undefined;
        this.failedAt = this.now();
      });
    }
    return this.loaded;
  }

  private async loadTransformers(): Promise<{ tokenizer: Tokenizer; model: Classifier }> {
    type TransformersModule = {
      env: { cacheDir: string };
      AutoTokenizer: { from_pretrained(model: string): Promise<unknown> };
      AutoModelForSequenceClassification: { from_pretrained(model: string, opts: { dtype: string }): Promise<unknown> };
    };
    const moduleName = '@huggingface/transformers';
    let mod: TransformersModule;
    try {
      mod = (await import(moduleName)) as TransformersModule;
    } catch {
      throw new Error('The package @huggingface/transformers is not installed. Run "npm install" or set RERANK_ENABLED=false.');
    }
    mod.env.cacheDir = this.cacheDir;
    log.info(`Loading re-ranking model ${this.model} (the first time it is downloaded to ${this.cacheDir}) …`);
    const [tokenizer, model] = await Promise.all([
      mod.AutoTokenizer.from_pretrained(this.model),
      mod.AutoModelForSequenceClassification.from_pretrained(this.model, { dtype: this.opts.dtype }),
    ]);
    return { tokenizer: tokenizer as Tokenizer, model: model as Classifier };
  }

  async score(query: string, passages: string[]): Promise<number[]> {
    if (passages.length === 0) return [];
    const { tokenizer, model } = await this.load();
    const q = query.slice(0, MAX_QUERY_CHARS);
    const out: number[] = [];
    const batch = this.opts.batchSize ?? 8;
    for (let i = 0; i < passages.length; i += batch) {
      const slice = passages.slice(i, i + batch);
      const inputs = tokenizer(
        slice.map(() => q),
        { text_pair: slice, padding: true, truncation: true, max_length: this.opts.maxLength },
      );
      const { logits } = await model(inputs);
      // One logit per pair (relevance). Models with two labels: softmax probability of the last ("relevant") class.
      const width = logits.dims[1] ?? 1;
      for (let r = 0; r < slice.length; r++) {
        const row = Array.from({ length: width }, (_, k) => Number(logits.data[r * width + k]));
        out.push(width === 1 ? sigmoid(row[0]!) : sigmoid(row[width - 1]! - Math.max(...row.slice(0, -1))));
      }
    }
    return out;
  }
}

export function createReranker(config: AppConfig): Reranker | undefined {
  const r = config.rerank;
  if (!r.enabled) return undefined;
  return new TransformersReranker(r.model, config.modelsDir, { dtype: r.dtype, maxLength: r.maxLength });
}
