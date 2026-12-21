import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * Starts the MCP server as a separate process over stdio, just as an MCP client does.
 * Uses the built version (dist/) if it exists, otherwise (or with useSource) the source via tsx.
 */
export async function connectToServer(
  extraEnv: Record<string, string> = {},
  opts: { useSource?: boolean } = {},
): Promise<Client> {
  const built = path.join(ROOT, 'dist', 'index.js');
  const useBuilt = !opts.useSource && fs.existsSync(built) && process.env['E2E_USE_TSX'] !== '1';
  const command = process.execPath;
  const args = useBuilt ? [built] : ['--import', 'tsx', path.join(ROOT, 'src', 'index.ts')];
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
  const transport = new StdioClientTransport({
    command,
    args,
    cwd: ROOT,
    env: { ...env, ...extraEnv },
    stderr: 'inherit',
  });
  const client = new Client({ name: 'shelf-script', version: '0.1.0' });
  await client.connect(transport);
  return client;
}

export interface ToolCallResult<T> {
  ok: boolean;
  data?: T;
  error?: string;
  ms: number;
}

export async function call<T = Record<string, unknown>>(
  client: Client,
  name: string,
  args: Record<string, unknown>,
  opts: { timeoutMs?: number; onProgress?: (msg: string) => void } = {},
): Promise<ToolCallResult<T>> {
  const t0 = Date.now();
  try {
    const res = (await client.callTool({ name, arguments: args }, undefined, {
      timeout: opts.timeoutMs ?? 120_000,
      resetTimeoutOnProgress: true,
      onprogress: opts.onProgress ? (p) => opts.onProgress!(String(p.message ?? p.progress)) : undefined,
    })) as { isError?: boolean; content: { type: string; text: string }[] };
    const text = res.content.map((c) => c.text).join('\n');
    if (res.isError) return { ok: false, error: text, ms: Date.now() - t0 };
    return { ok: true, data: JSON.parse(text) as T, ms: Date.now() - t0 };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err), ms: Date.now() - t0 };
  }
}
