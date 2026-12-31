import { z } from "zod";

/**
 * Wire contract of `GET /dispatch/catalog/:name`, the reads behind `mctl get`. Each catalog lists
 * the named values one kind of option accepts: a stable kebab-case `slug` that comes from the
 * registry owning the item, the display `name` a person reads, and the default's marker. `mctl`
 * resolves every named option against these answers and keeps no table of its own, so an item
 * added to its owning registry is listed and resolvable with no CLI change. Browser safe: no
 * `node:` imports. A later change only adds optional fields.
 */

export const CATALOG_NAMES = ["kinds", "workflows", "models", "personas", "repos", "profiles"] as const;
export type CatalogName = (typeof CATALOG_NAMES)[number];

/** The slug of a display name: lower case, runs of other characters become one hyphen. */
export function slugify(name: string): string {
  const slug = name
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug === "" ? "item" : slug;
}

/** A short, stable tag of an identity (FNV-1a, base 36), so a slug does not depend on its neighbours. */
export function identityTag(identity: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < identity.length; i++) {
    hash ^= identity.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(36).padStart(6, "0").slice(-6);
}

/**
 * The slugs the daemon has handed out for one catalog, by item identity (id or path). It is kept
 * across requests and restarts and is never pruned of an item that went away, so a slug that once
 * named an item is never reissued to another. Stored under `dispatch.catalog.slugs`, by catalog name.
 */
export const SlugLedgerSchema = z.record(z.string(), z.record(z.string(), z.string()));
export type SlugLedger = z.infer<typeof SlugLedgerSchema>;

/**
 * One slug per item, in order, and the same slug for the same item ever after.
 *
 * - A slug the owner states (a built-in's id) is kept as is.
 * - An item already in `ledger` keeps the slug it was given, whatever happened to its neighbours.
 * - A new item takes the kebab-case form of its name when nobody holds it: not a reserved or
 *   stated slug, not any slug in the ledger (an item that was removed still holds its slug), and
 *   not another new item with the same name. Otherwise it takes that form with a tag of its own
 *   identity (`nightly-audit-3k9x2a`).
 *
 * A `suffix` the plain slug ends in stays at the end of a tagged one (`nightly-audit-3k9x2a-v2`).
 *
 * `ledger` maps identity to slug and is updated in place with every slug given out; the caller
 * stores it. `reserved` holds slugs a catalog keeps for itself, such as `none` and `default`.
 */
export function assignSlugs<T>(
  items: readonly T[],
  pick: (item: T) => { stated?: string | null; name: string; identity: string; suffix?: string },
  reserved: readonly string[] = [],
  ledger: Record<string, string> = {},
): string[] {
  const picks = items.map((item) => pick(item));
  const used = new Set<string>([...reserved, ...Object.values(ledger)]);
  for (const { stated } of picks) if (stated) used.add(stated);
  const fresh = picks.filter(({ stated, identity }) => !stated && ledger[identity] === undefined);
  const counts = new Map<string, number>();
  for (const { name } of fresh) counts.set(slugify(name), (counts.get(slugify(name)) ?? 0) + 1);
  // A plain slug a single new item is about to take is held first, so no tagged slug handed out
  // earlier in the same pass can land on it.
  const plain = new Set([...counts].filter(([base, n]) => n === 1 && !used.has(base)).map(([base]) => base));
  for (const base of plain) used.add(base);
  return picks.map(({ stated, name, identity, suffix = "" }) => {
    if (stated) return stated;
    const known = ledger[identity];
    if (known !== undefined) return known;
    const base = slugify(name);
    let slug = base;
    if (!plain.has(base)) {
      const tag = identityTag(identity);
      const stem = suffix && base.endsWith(suffix) ? base.slice(0, -suffix.length) : base;
      slug = `${stem}-${tag}${suffix}`;
      for (let n = 2; used.has(slug); n++) slug = `${stem}-${tag}-${n}${suffix}`;
    }
    used.add(slug);
    ledger[identity] = slug;
    return slug;
  });
}

const Slug = z.string().min(1);
const Name = z.string().min(1);

export const KindEntrySchema = z.object({
  slug: Slug,
  name: Name,
  blurb: z.string().optional(),
  /** True on the kind a task takes when none is named. */
  default: z.boolean(),
});
export const KindsCatalogSchema = z.object({ kinds: z.array(KindEntrySchema) });
export type KindsCatalog = z.infer<typeof KindsCatalogSchema>;

export const WorkflowEntrySchema = z.object({
  slug: Slug,
  name: Name,
  id: z.string().min(1),
  builtin: z.boolean(),
  /** The kinds whose After work is this workflow when nobody chooses; empty when it is none's. */
  defaultForKinds: z.array(z.string()),
});
export const WorkflowsCatalogSchema = z.object({
  workflows: z.array(WorkflowEntrySchema),
  /**
   * Slugs this catalog once handed out for items it no longer lists. Absent when there are none. A
   * client refuses one of these instead of matching it to a new item of the same display name.
   */
  retired: z.array(Slug).optional(),
});
export type WorkflowsCatalog = z.infer<typeof WorkflowsCatalogSchema>;

export const ModelEntrySchema = z.object({
  /** The catalog id, passed to the harness as is. */
  slug: Slug,
  name: Name,
  default: z.boolean(),
});
export const ProviderEntrySchema = z.object({
  /** The harness id, such as `claude`. */
  slug: Slug,
  name: Name,
  models: z.array(ModelEntrySchema),
  /** The effort levels this provider offers, lowest first; empty when it has no effort control. */
  efforts: z.array(Slug),
});
export const ModelsCatalogSchema = z.object({ providers: z.array(ProviderEntrySchema) });
export type ModelsCatalog = z.infer<typeof ModelsCatalogSchema>;

export const PersonaEntrySchema = z.object({
  slug: Slug,
  name: Name,
  id: z.string().min(1),
  builtin: z.boolean(),
});
export const PersonasCatalogSchema = z.object({
  personas: z.array(PersonaEntrySchema),
  /**
   * Slugs this catalog once handed out for items it no longer lists. Absent when there are none. A
   * client refuses one of these instead of matching it to a new item of the same display name.
   */
  retired: z.array(Slug).optional(),
});
export type PersonasCatalog = z.infer<typeof PersonasCatalogSchema>;

export const RepoEntrySchema = z.object({
  slug: Slug,
  name: Name,
  path: z.string().min(1),
  /** True on the repository that holds the caller's working directory, when it names one. */
  default: z.boolean(),
});
export const ReposCatalogSchema = z.object({
  repos: z.array(RepoEntrySchema),
  /**
   * Present only when the request named a `path`: the `path` of the catalog repository that path
   * is in, resolved by the daemon through symlinks, or null when no workspace repository holds it.
   */
  pathMatch: z.string().nullable().optional(),
  /**
   * Slugs this catalog once handed out for items it no longer lists. Absent when there are none. A
   * client refuses one of these instead of matching it to a new item of the same display name.
   */
  retired: z.array(Slug).optional(),
});
export type ReposCatalog = z.infer<typeof ReposCatalogSchema>;

export const ProfileEntrySchema = z.object({
  slug: Slug,
  name: Name,
  id: z.string().min(1),
  builtin: z.boolean(),
});
export const ProfilesCatalogSchema = z.object({
  profiles: z.array(ProfileEntrySchema),
  /**
   * Slugs this catalog once handed out for items it no longer lists. Absent when there are none. A
   * client refuses one of these instead of matching it to a new item of the same display name.
   */
  retired: z.array(Slug).optional(),
});
export type ProfilesCatalog = z.infer<typeof ProfilesCatalogSchema>;

/** The schema of each catalog's answer, by name. `mctl get --json` prints exactly this shape. */
export const CATALOG_SCHEMAS = {
  kinds: KindsCatalogSchema,
  workflows: WorkflowsCatalogSchema,
  models: ModelsCatalogSchema,
  personas: PersonasCatalogSchema,
  repos: ReposCatalogSchema,
  profiles: ProfilesCatalogSchema,
} as const satisfies Record<CatalogName, z.ZodType>;

export interface CatalogByName {
  kinds: KindsCatalog;
  workflows: WorkflowsCatalog;
  models: ModelsCatalog;
  personas: PersonasCatalog;
  repos: ReposCatalog;
  profiles: ProfilesCatalog;
}

/** The two words After work accepts besides a workflow: no workflow, or the kind's own default. */
export const AFTER_WORK_NONE = "none";
export const AFTER_WORK_DEFAULT = "default";
