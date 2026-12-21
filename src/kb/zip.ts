import { Unzip, UnzipInflate, UnzipPassThrough } from 'fflate';

/**
 * Safe in-memory extraction of zip archives (EPUB).
 *
 * - Nothing is written to disk, so paths in the archive cannot be used to write files elsewhere (zip slip).
 *   Paths with `..`, absolute paths and backslashes are ignored anyway.
 * - Limits on the number of files, size per file, total extracted size and compression ratio. The size is counted
 *   while the data is extracted, not from the zip headers, which a malicious file can lie in (zip bombs).
 * - Only files that `want` accepts are extracted; for the rest only the name is used.
 */

export interface ZipLimits {
  maxEntries: number;
  maxEntryBytes: number;
  maxTotalBytes: number;
  /** Max ratio between extracted and compressed size, checked once more than `ratioCheckAfterBytes` has been extracted. */
  maxRatio: number;
  ratioCheckAfterBytes: number;
}

export const DEFAULT_ZIP_LIMITS: ZipLimits = {
  maxEntries: 10_000,
  maxEntryBytes: 64 * 1024 * 1024,
  maxTotalBytes: 256 * 1024 * 1024,
  maxRatio: 200,
  ratioCheckAfterBytes: 16 * 1024 * 1024,
};

export class ZipError extends Error {}

export interface ZipContents {
  /** Extracted files, keyed by normalized path. */
  files: Map<string, Uint8Array>;
  /** All (valid) file names in the archive, including those that were not extracted. */
  names: Set<string>;
  /** Names that were ignored because the path was invalid. */
  ignored: string[];
}

/** Normalizes a path in the archive, or `undefined` if it is absolute, goes upwards (`..`) or is empty. */
export function safeZipPath(name: string): string | undefined {
  if (!name || name.includes('\0') || name.includes('\\')) return undefined;
  if (name.startsWith('/') || /^[a-z]:/i.test(name)) return undefined;
  const parts = name.split('/');
  if (parts.some((p) => p === '..')) return undefined;
  const clean = parts.filter((p) => p && p !== '.').join('/');
  return clean || undefined;
}

export function readZip(
  data: Uint8Array,
  want: (name: string) => boolean,
  limits: ZipLimits = DEFAULT_ZIP_LIMITS,
): ZipContents {
  const files = new Map<string, Uint8Array>();
  const names = new Set<string>();
  const ignored: string[] = [];
  let entries = 0;
  let total = 0;
  let failure: Error | undefined;

  const unzip = new Unzip((file) => {
    if (failure) return;
    entries++;
    if (entries > limits.maxEntries) {
      failure = new ZipError(`The archive has too many files (more than ${limits.maxEntries}).`);
      return;
    }
    const name = safeZipPath(file.name);
    if (!name) {
      ignored.push(file.name);
      return;
    }
    if (file.name.endsWith('/')) return; // folder
    names.add(name);
    if (!want(name)) return;

    const chunks: Uint8Array[] = [];
    let size = 0;
    file.ondata = (err, chunk, final) => {
      if (failure) return;
      if (err) {
        failure = new ZipError(`Could not extract ${name}: ${err.message}`);
        return;
      }
      size += chunk.length;
      total += chunk.length;
      if (size > limits.maxEntryBytes || total > limits.maxTotalBytes) {
        failure = new ZipError('The archive extracts to more than the allowed size (possible zip bomb).');
        file.terminate();
        return;
      }
      if (total > limits.ratioCheckAfterBytes && total / Math.max(1, data.length) > limits.maxRatio) {
        failure = new ZipError('The archive has an abnormally high compression ratio (possible zip bomb).');
        file.terminate();
        return;
      }
      chunks.push(chunk);
      if (final) {
        const out = new Uint8Array(size);
        let offset = 0;
        for (const c of chunks) {
          out.set(c, offset);
          offset += c.length;
        }
        files.set(name, out);
      }
    };
    file.start();
  });
  unzip.register(UnzipPassThrough);
  unzip.register(UnzipInflate);
  try {
    unzip.push(data, true);
  } catch (err) {
    if (!failure) failure = new ZipError(`Invalid zip archive: ${err instanceof Error ? err.message : String(err)}`);
  }
  if (failure) throw failure;
  return { files, names, ignored };
}
