/**
 * Tags for documents in the knowledge base.
 *
 * Format: English, lower case, kebab-case (`strength-training`, `game-dev`, `mcp`). The server cleans up the
 * obvious (spaces, capitals, `_`), but rejects characters outside [a-z0-9-] instead of guessing
 * (e.g. turning the Norwegian "løping" into "lping" would be worse than a clear error).
 */

export const TAG_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
export const MAX_TAG_LENGTH = 40;
export const MAX_TAGS_PER_CALL = 20;

export const TAG_RULES =
  'Tags must be English, lower case, with hyphens between words (kebab-case), e.g. "strength-training", ' +
  `"game-dev", "mcp". Only a–z, 0–9 and hyphens, at most ${MAX_TAG_LENGTH} characters.`;

export class TagError extends Error {}

/** Normalizes one tag, or returns `undefined` if it cannot become valid. */
export function normalizeTag(raw: string): string | undefined {
  const t = raw
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '');
  if (!t || t.length > MAX_TAG_LENGTH || !TAG_PATTERN.test(t)) return undefined;
  return t;
}

/** Normalizes a list of tags. Throws `TagError` with an explanation if any are invalid. */
export function normalizeTags(raw: string[] | undefined): string[] {
  if (!raw || raw.length === 0) return [];
  if (raw.length > MAX_TAGS_PER_CALL) throw new TagError(`Too many tags in one call (max ${MAX_TAGS_PER_CALL}).`);
  const invalid: string[] = [];
  const out = new Set<string>();
  for (const r of raw) {
    const n = normalizeTag(r);
    if (n) out.add(n);
    else invalid.push(r);
  }
  if (invalid.length > 0)
    throw new TagError(`Invalid tags: ${invalid.map((t) => `"${t}"`).join(', ')}. ${TAG_RULES} Nothing was changed.`);
  return [...out];
}

function levenshtein(a: string, b: string): number {
  if (a === b) return 0;
  const prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let diag = prev[0]!;
    prev[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = prev[j]!;
      prev[j] = Math.min(prev[j]! + 1, prev[j - 1]! + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1));
      diag = tmp;
    }
  }
  return prev[b.length]!;
}

const compact = (t: string) => t.replace(/-/g, '').replace(/s$/, '');

/**
 * Existing tags that resemble a new tag (spelling, plural, hyphen, prefix).
 * Catches "gamedev"/"game-dev", "sewings"/"sewing" and "game"/"game-dev", but not synonyms such as "jogging"/"running".
 */
export function similarTags(tag: string, existing: string[]): string[] {
  const c = compact(tag);
  return existing.filter((e) => {
    if (e === tag) return false;
    const ce = compact(e);
    if (ce === c) return true;
    if (Math.min(c.length, ce.length) >= 4 && (ce.startsWith(c) || c.startsWith(ce))) return true;
    if (e.split('-').includes(tag) || tag.split('-').includes(e)) return true;
    return Math.min(c.length, ce.length) >= 5 && levenshtein(c, ce) <= 2;
  });
}

/** Notes about new tags that resemble existing ones, so the agent can avoid duplicates. */
export function tagNotes(newTags: string[], existing: string[]): string[] {
  const known = new Set(existing);
  const notes: string[] = [];
  for (const t of newTags) {
    if (known.has(t)) continue;
    const sim = similarTags(t, existing);
    notes.push(
      sim.length > 0
        ? `New tag "${t}". Similar tags exist: ${sim.map((s) => `"${s}"`).join(', ')}. Use one of them instead if they mean the same thing.`
        : `New tag "${t}".`,
    );
  }
  return notes;
}
