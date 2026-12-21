import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { ALL_SOURCES } from './config.js';

/**
 * Domain profile: makes it possible to use the server for other topics (3D modelling, game development …)
 * by switching the configuration file, without code changes.
 */
export const DomainProfileSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string().default(''),
  /**
   * The sources search_papers uses for this profile when domain filters are on. Omitted means all.
   * Used e.g. to turn off arXiv for fields that rarely publish there.
   */
  sources: z.array(z.enum(ALL_SOURCES)).optional(),
  /** arXiv categories that limit arXiv searches when domain filters are on, e.g. ["cs.GR"]. Empty list: no limit. */
  arxivCategories: z.array(z.string()).default([]),
  /** Semantic Scholar `fieldsOfStudy` filter, e.g. ["Computer Science"]. */
  semanticScholarFieldsOfStudy: z.array(z.string()).default([]),
  /** Extra OpenAlex filter (raw `filter=` syntax), e.g. "primary_topic.field.id:17". Optional. */
  openalexFilter: z.string().optional(),
  /**
   * Aliases for venues. The key is what the user types (lower case), the values are names
   * as they may appear in metadata. Used by the venue filter in search_papers.
   */
  venueAliases: z.record(z.string(), z.array(z.string())).default({}),
  /** Example queries shown in the tool description. */
  exampleQueries: z.array(z.string()).default([]),
});

export type DomainProfile = z.infer<typeof DomainProfileSchema>;

export function loadDomainProfile(dir: string, id: string): DomainProfile {
  const file = path.join(dir, `${id}.json`);
  if (!fs.existsSync(file)) {
    const available = fs.existsSync(dir)
      ? fs
          .readdirSync(dir)
          .filter((f) => f.endsWith('.json'))
          .map((f) => f.replace(/\.json$/, ''))
      : [];
    throw new Error(`Domain profile "${id}" not found in ${dir}. Available: ${available.join(', ') || '(none)'}`);
  }
  return DomainProfileSchema.parse(JSON.parse(fs.readFileSync(file, 'utf8')));
}

/** Looks up aliases for a venue (case-insensitive). */
export function venueAliasesFor(profile: DomainProfile, venue: string): string[] {
  const key = venue.trim().toLowerCase();
  for (const [k, v] of Object.entries(profile.venueAliases)) {
    if (k.toLowerCase() === key) return v;
  }
  return [];
}

/** All domain profiles in the folder, with one default profile. Used to choose a profile per search. */
export class DomainRegistry {
  private readonly byId: Map<string, DomainProfile>;

  constructor(
    profiles: DomainProfile[],
    readonly defaultId: string,
  ) {
    this.byId = new Map(profiles.map((p) => [p.id, p]));
    if (!this.byId.has(defaultId))
      throw new Error(`The default profile "${defaultId}" does not exist. Available: ${[...this.byId.keys()].join(", ")}.`);
  }

  get default(): DomainProfile {
    return this.byId.get(this.defaultId)!;
  }

  /** The profile with the given ID, or the default profile when the ID is missing. Throws on an unknown ID. */
  resolve(id?: string): DomainProfile {
    if (!id) return this.default;
    const p = this.byId.get(id);
    if (!p) throw new UnknownProfileError(`Unknown domain profile "${id}". Available: ${this.ids().join(', ')}.`);
    return p;
  }

  ids(): string[] {
    return [...this.byId.keys()].sort();
  }

  list(): DomainProfile[] {
    return this.ids().map((id) => this.byId.get(id)!);
  }
}

export class UnknownProfileError extends Error {}

/** Reads all profiles in the folder. The file name (without .json) must equal `id` in the file. */
export function loadDomainRegistry(dir: string, defaultId: string): DomainRegistry {
  const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.endsWith('.json')) : [];
  const profiles = files.map((f) => {
    const profile = DomainProfileSchema.parse(JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')));
    const expected = f.replace(/\.json$/, '');
    if (profile.id !== expected) throw new Error(`The domain profile ${f} has id "${profile.id}", but the file name implies "${expected}".`);
    return profile;
  });
  if (profiles.length === 0) throw new Error(`No domain profiles found in ${dir}.`);
  return new DomainRegistry(profiles, defaultId);
}
