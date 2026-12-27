import { z } from "zod";
import { boundedRecord } from "./zod-shapes.ts";

/**
 * The repository guidance matching contract that setup review and (in a later phase) dispatch
 * share: the manifest setting that opts a selector in, the generic evidence package and its
 * allowlist policy, the saved decisions file, and the catalog pages a setup review reads.
 *
 * Everything here is generic. A catalog, a team scheme or a metadata format is never named: the
 * built-in signal types below are the only ones Mission Control knows, and anything specific to an
 * organization arrives through `GuidanceMatchingSettingSchema.evidence`, from the selector's
 * manifest. See `docs/task-shaping.md#guidance-matching`.
 *
 * Browser safe: no `node:` imports. This module is kept apart from the flat facts contract in
 * `shaping.ts` on purpose: facts stay bounded strings and lists for skill routing, and nothing
 * here is ever handed to a generic consumer.
 */

/** The file the saved choices live in, relative to a repository root. */
export const GUIDANCE_DECISIONS_PATH = ".agents/guidance-decisions.json";
/** The only schema number the decisions file has. */
export const GUIDANCE_DECISIONS_SCHEMA = 2;

const KIB = 1024;

/** Every bound of this contract, in one place. */
export const GUIDANCE_LIMITS = Object.freeze({
  /** The decisions file, bytes. */
  decisionsFileBytes: 64 * KIB,
  /** Decisions one file may hold. */
  decisionIds: 1024,
  /** One node ID, ASCII characters. */
  idChars: 128,
  /** The optional reviewed description, bytes. */
  descriptionBytes: 1 * KIB,
  /** The serialized evidence package, bytes. */
  evidenceBytes: 16 * KIB,
  /** Evidence budgets by category, bytes, JSON overhead included. They sum to `evidenceBytes`. */
  evidenceBudget: Object.freeze({ text: 5 * KIB, structure: 4 * KIB, signals: 5 * KIB, envelope: 2 * KIB }),
  /** The leading part of `AGENTS.md` the package may carry, at a line boundary. */
  summaryBytes: 4 * KIB,
  /** Tracked paths one inventory enumerates, and the bytes of their listing. */
  inventoryPaths: 25_000,
  inventoryBytes: 2 * KIB * KIB,
  /** Files one collection inspects, each file's cap, and all reads together. */
  inspectedInputs: 128,
  inputBytes: 64 * KIB,
  totalReadBytes: 1 * KIB * KIB,
  /** Sample paths run through this depth, a root file counting as depth one. */
  sampleDepth: 3,
  /** Test and e2e samples may take at most this fraction of the structure budget: 1/8. */
  testSampleShareDenominator: 8,
  /** Options and context characters one grouped review card may carry. */
  reviewGroupOptions: 50,
  reviewGroupContextChars: 4000,
  /** Catalog pages one read follows, and the nodes it accepts. */
  catalogPages: 64,
  catalogNodes: 2000,
  /** Evidence rules one manifest may configure. */
  evidenceRules: 16,
} as const);

/** A node ID: its folder path, lowercase segments joined by `/`, at most 128 ASCII characters. */
export const GUIDANCE_ID_PATTERN = /^[a-z0-9][a-z0-9._-]*(?:\/[a-z0-9][a-z0-9._-]*)*$/;

export function isGuidanceId(value: unknown): value is string {
  return typeof value === "string" && value.length <= GUIDANCE_LIMITS.idChars && GUIDANCE_ID_PATTERN.test(value);
}

export const GuidanceIdSchema = z.string().max(GUIDANCE_LIMITS.idChars).regex(GUIDANCE_ID_PATTERN, {
  message: "A node ID is its folder path: lowercase segments joined by /, at most 128 ASCII characters.",
});

const CATALOG_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const RELEASE_TAG = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/;
export const GuidanceCatalogNameSchema = z.string().regex(CATALOG_NAME, { message: "A catalog name is 1 to 128 letters, digits, dots, underscores or hyphens." });
export const GuidanceReleaseSchema = z.string().regex(RELEASE_TAG, { message: "A release tag is 1 to 64 letters, digits, dots, plus signs, underscores or hyphens." });

function utf8Bytes(value: string): number {
  return new TextEncoder().encode(value).length;
}

/* ------------------------------------------------------------------ the manifest setting */

/** What an evidence rule may report. Built-in types are never configurable. */
export const GUIDANCE_BUILTIN_SIGNAL_TYPES = [
  "manifest", "language", "framework", "dependency", "api-definition", "owner",
] as const;
export type GuidanceBuiltinSignalType = (typeof GUIDANCE_BUILTIN_SIGNAL_TYPES)[number];

const ToolNameSchema = z.string().min(1).max(128).regex(/^[A-Za-z0-9][A-Za-z0-9_.-]*$/, { message: "A tool name is letters, digits, dots, underscores and hyphens." });
const RulePathSchema = z.string().min(1).max(256)
  .refine((value) => !value.includes("\u0000") && !value.startsWith("/") && !value.split("/").some((part) => part === ".." || part === "." || part === ""), {
    message: "A rule file is a relative path or file name with no empty, . or .. segment.",
  })
  // A file name is matched exactly, never as a pattern: a glob would validate and then match nothing.
  .refine((value) => !/[*?[\]{}]/.test(value), { message: "A rule file is a literal path or file name. Patterns are not supported." });
const RuleKeySchema = z.string().min(1).max(64).regex(/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/, { message: "A rule key is letters, digits, dots, underscores and hyphens." });

/**
 * One organization-specific signal an operator configures, declaratively (no patterns an operator
 * can write that would run on the daemon's event loop): which files to look in, how to read them,
 * and which keys carry the value. A `files` entry with no `/` names that file at any depth of the
 * tracked inventory; one with `/` names that exact path.
 */
export const GuidanceEvidenceRuleSchema = z.strictObject({
  /** The signal type this rule reports. Never a built-in type. */
  type: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/).refine((value) => !(GUIDANCE_BUILTIN_SIGNAL_TYPES as readonly string[]).includes(value), {
    message: "A configured signal type cannot reuse a built-in type.",
  }),
  files: z.array(RulePathSchema).min(1).max(8),
  /**
   * `json`: a dotted path into an object. `lines`: a `key: value` or `key=value` line. `owners`: the
   * owner tokens of an ownership file such as CODEOWNERS (every token after a line's path pattern),
   * of which only those starting with the required `valuePrefix` are reported.
   */
  format: z.enum(["json", "lines", "owners"]),
  /** The keys that carry the value. For `owners` there is no key, so one label is given. */
  keys: z.array(RuleKeySchema).min(1).max(8),
  /** Report only values that start with this text. Required for `owners`. */
  valuePrefix: z.string().min(1).max(64).optional(),
}).superRefine((rule, ctx) => {
  if (rule.format === "owners" && rule.valuePrefix === undefined) {
    ctx.addIssue({ code: "custom", path: ["valuePrefix"], message: "An owners rule names the prefix that makes a token an identifier." });
  }
});
export type GuidanceEvidenceRule = z.output<typeof GuidanceEvidenceRuleSchema>;

/**
 * The generic switch a selector manifest carries to opt in to saved choices, evidence and the
 * catalog review. Off unless the manifest sets `enabled: true`. Phase 6 reads the same setting.
 */
export const GuidanceMatchingSettingSchema = z.strictObject({
  enabled: z.boolean(),
  /** The tool that describes the catalog and its releases. The server may prefix tool names, so it is configured. */
  versionsTool: ToolNameSchema,
  /** The tool that lists one release's nodes, one page at a time. */
  nodesTool: ToolNameSchema,
  /** When set, a catalog with another name is refused. */
  catalog: GuidanceCatalogNameSchema.optional(),
  /** Organization-specific signals, from configuration only. */
  evidence: z.strictObject({
    rules: z.array(GuidanceEvidenceRuleSchema).max(GUIDANCE_LIMITS.evidenceRules),
  }).optional().superRefine((value, ctx) => {
    const types = (value?.rules ?? []).map((rule) => rule.type);
    if (new Set(types).size !== types.length) ctx.addIssue({ code: "custom", message: "Each evidence rule has its own type." });
  }),
});
export type GuidanceMatchingSetting = z.output<typeof GuidanceMatchingSettingSchema>;

/**
 * What the collector is allowed to export, as one value: the built-in types plus the configured
 * rules. Setup and Gather build it from the same setting through `guidanceEvidencePolicy`, so
 * identical inputs give byte-identical evidence.
 */
export interface GuidanceEvidencePolicy {
  readonly schema: 1;
  readonly rules: readonly GuidanceEvidenceRule[];
}

export function guidanceEvidencePolicy(setting: Pick<GuidanceMatchingSetting, "evidence"> | null | undefined): GuidanceEvidencePolicy {
  return Object.freeze({ schema: 1, rules: Object.freeze([...(setting?.evidence?.rules ?? [])]) });
}

/* --------------------------------------------------------------------- the evidence package */

export const GUIDANCE_COMPONENT_ROLES = ["application", "library", "infrastructure", "test", "e2e", "example", "unknown"] as const;
export type GuidanceComponentRole = (typeof GUIDANCE_COMPONENT_ROLES)[number];

const Relative = z.string().max(256);

export const GuidanceSignalSchema = z.strictObject({
  /** A built-in type, or the type of a configured rule. */
  type: z.string().regex(/^[a-z][a-z0-9-]{0,31}$/),
  value: z.string().min(1).max(128),
  /** The tracked file the signal came from, relative to the root. */
  source: Relative,
  component: Relative.optional(),
  role: z.enum(GUIDANCE_COMPONENT_ROLES).optional(),
  /** For an API definition: `false` for a recognized client copy. Never `true`, since a definition alone cannot show the repository serves it. Absent means unknown. */
  served: z.boolean().optional(),
});
export type GuidanceSignal = z.output<typeof GuidanceSignalSchema>;

export const GuidanceComponentSchema = z.strictObject({
  /** The component's folder, `.` for the root. */
  path: Relative,
  role: z.enum(GUIDANCE_COMPONENT_ROLES),
  /** Languages, frameworks and manifest kinds seen in it. */
  indicators: z.array(z.string().max(64)).max(12),
  /** Tracked files under it, not counting deeper components. */
  files: z.number().int().nonnegative(),
});
export type GuidanceComponent = z.output<typeof GuidanceComponentSchema>;

const Count = z.number().int().nonnegative();

/**
 * The package a guidance selector scores a repository from. At most `evidenceBytes` serialized.
 * It never carries file contents beyond the allowlist, absolute paths, URLs, contacts, secrets or
 * names of filtered items: it reports counts of what was filtered.
 */
export const GuidanceEvidenceSchema = z.strictObject({
  schema: z.literal(1),
  repository: z.string().min(1).max(256),
  scope: z.strictObject({
    source: z.literal("tracked-files"),
    /** `complete`: every tracked path was listed. `partial`: a bound cut the listing. `unavailable`: no inventory could be read. */
    inventory: z.enum(["complete", "partial", "unavailable"]),
    /** Why `inventory` is not complete: a fixed word, never a message. */
    reason: z.enum(["git-unavailable", "not-a-checkout", "path-limit", "byte-limit", "timeout", "stopped"]).optional(),
  }),
  coverage: z.strictObject({
    /** Tracked entries enumerated, before any filter. */
    paths: Count,
    /** Entries that survived the export filters and the vendored and generated exclusions. */
    pathsListed: Count,
    inspected: Count,
    inspectLimited: z.boolean(),
    parseErrors: Count,
    truncatedInputs: Count,
    untrackedExcluded: z.boolean(),
    unresolvedWorkspaceGlobs: Count,
    memberLimitReached: z.boolean(),
    /** Signals the signal budget left out. */
    signalsOmitted: Count,
    /** Tracked inputs the collector tried to read and could not (missing, unreadable, replaced, or not a plain file). */
    unreadableInputs: Count,
    /** A per-file or per-type limit left evidence out: dependencies past one manifest's limit, or API definitions past the read limits. */
    extractionLimited: z.boolean(),
  }),
  /** The leading lines of `AGENTS.md`, at a line boundary, with secrets and contacts removed. */
  summary: z.string().max(GUIDANCE_LIMITS.summaryBytes).optional(),
  /** The reviewed description, from the decisions file only. */
  description: z.string().max(GUIDANCE_LIMITS.descriptionBytes).optional(),
  structure: z.strictObject({
    /** Filtered names of the root's entries, files and folders. */
    rootNames: z.array(Relative).max(128),
    /** Tracked file counts of the root's folders. */
    directoryCounts: z.array(z.strictObject({ path: Relative, files: Count })).max(128),
    /** Representative relative paths through depth three. */
    samples: z.array(Relative).max(256),
    components: z.array(GuidanceComponentSchema).max(128),
    /** What the budgets left out: paths, components and samples, as counts. */
    omitted: z.strictObject({ samples: Count, components: Count, rootNames: Count, directories: Count }),
  }),
  signals: z.array(GuidanceSignalSchema).max(512),
  /** What the export policy removed, as counts only. */
  filtered: z.strictObject({ paths: Count, signals: Count, secrets: Count, contacts: Count, absolutePaths: Count }),
});
export type GuidanceEvidence = z.output<typeof GuidanceEvidenceSchema>;

export function guidanceEvidenceBytes(evidence: GuidanceEvidence): number {
  return utf8Bytes(JSON.stringify(evidence));
}

/* --------------------------------------------------------------------- the decisions file */

export const GuidanceDecisionsFileSchema = z.strictObject({
  schema: z.literal(GUIDANCE_DECISIONS_SCHEMA),
  catalog: GuidanceCatalogNameSchema,
  reviewed_release: GuidanceReleaseSchema,
  description: z.string().refine((value) => utf8Bytes(value) <= GUIDANCE_LIMITS.descriptionBytes, {
    message: "The description is at most 1 KiB.",
  }).optional(),
  decisions: z.record(GuidanceIdSchema, z.boolean()).refine((value) => Object.keys(value).length <= GUIDANCE_LIMITS.decisionIds, {
    message: "A decisions file holds at most 1,024 decisions.",
  }),
});
export type GuidanceDecisionsFile = z.output<typeof GuidanceDecisionsFileSchema>;

export type GuidanceDecisionsParse =
  | { ok: true; file: GuidanceDecisionsFile }
  | { ok: false; kind: "oversize" | "malformed" | "duplicate-key" | "invalid"; reason: string };

/**
 * The first object key that repeats within one object of `text`, or null. `JSON.parse` keeps the
 * last of two equal keys, which would let a rejection (`false`) hide behind a later `true`, so
 * the file is scanned before it is parsed. Keys compare as decoded strings, so `"a"` and
 * `"\u0061"` are the same key. Malformed JSON gives null: the parse reports it.
 */
export function firstDuplicateJsonKey(text: string): string | null {
  type Frame = { object: boolean; keys: Set<string>; expectKey: boolean };
  const stack: Frame[] = [];
  let index = 0;
  const length = text.length;
  while (index < length) {
    const char = text[index]!;
    if (char === "{") { stack.push({ object: true, keys: new Set(), expectKey: true }); index++; continue; }
    if (char === "[") { stack.push({ object: false, keys: new Set(), expectKey: false }); index++; continue; }
    if (char === "}" || char === "]") { stack.pop(); index++; continue; }
    if (char === ",") {
      const top = stack.at(-1);
      if (top?.object) top.expectKey = true;
      index++;
      continue;
    }
    if (char === ":") {
      const top = stack.at(-1);
      if (top?.object) top.expectKey = false;
      index++;
      continue;
    }
    if (char === '"') {
      let end = index + 1;
      while (end < length && text[end] !== '"') end += text[end] === "\\" ? 2 : 1;
      if (end >= length) return null;
      const top = stack.at(-1);
      if (top?.object && top.expectKey) {
        let key: string;
        try { key = JSON.parse(text.slice(index, end + 1)) as string; } catch { return null; }
        if (top.keys.has(key)) return key;
        top.keys.add(key);
        top.expectKey = false;
      }
      index = end + 1;
      continue;
    }
    index++;
  }
  return null;
}

/**
 * The decisions file's text as a typed value, or the one reason it cannot be used. Oversize is
 * judged on the bytes before anything is parsed. A leading byte order mark is ignored, as the
 * gatherer's reader ignores it.
 */
export function parseGuidanceDecisions(text: string, bytes?: number): GuidanceDecisionsParse {
  const size = bytes ?? utf8Bytes(text);
  if (size > GUIDANCE_LIMITS.decisionsFileBytes) return { ok: false, kind: "oversize", reason: "The decisions file is larger than 64 KiB." };
  const body = text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
  const repeated = firstDuplicateJsonKey(body);
  if (repeated !== null) return { ok: false, kind: "duplicate-key", reason: "The decisions file repeats a key, so it cannot say which value stands." };
  let value: unknown;
  try { value = JSON.parse(body); } catch { return { ok: false, kind: "malformed", reason: "The decisions file is not valid JSON." }; }
  const parsed = GuidanceDecisionsFileSchema.safeParse(value);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    return { ok: false, kind: "invalid", reason: `The decisions file does not match its schema${issue ? ` (${issue.path.join(".") || "root"}: ${issue.message})` : ""}.` };
  }
  return { ok: true, file: parsed.data };
}

/** The text a decisions file is written as: two-space indent, IDs in ascending order, a final newline. */
export function serializeGuidanceDecisions(file: GuidanceDecisionsFile): string {
  const decisions: Record<string, boolean> = {};
  for (const id of Object.keys(file.decisions).sort()) decisions[id] = file.decisions[id]!;
  const ordered = {
    schema: file.schema,
    catalog: file.catalog,
    reviewed_release: file.reviewed_release,
    ...(file.description !== undefined ? { description: file.description } : {}),
    decisions,
  };
  return `${JSON.stringify(ordered, null, 2)}\n`;
}

/** What a save changes. Nothing outside it is touched. */
export interface GuidanceDecisionChanges {
  /** Decisions to record, each for an ID in the reviewed release. */
  set?: Readonly<Record<string, boolean>>;
  /** IDs whose saved choice the user confirmed removing. */
  remove?: readonly string[];
  /** A new reviewed description, or null to remove it. Absent leaves it as it is. */
  description?: string | null;
}

export type GuidanceDecisionsApplication =
  | { ok: true; file: GuidanceDecisionsFile; text: string; changed: boolean }
  | { ok: false; kind: "wrong-catalog" | "unknown-id" | "not-saved" | "conflicting" | "invalid" | "oversize"; reason: string };

/**
 * The file that results from applying `changes` to `current` for a review of `release` of
 * `catalog`. Every saved ID not named in `changes.remove` stays, including IDs the release no
 * longer has. A choice never moves to another ID. `reviewed_release` moves to the release under
 * review unless `review.advanceRelease` is false. Nothing is written here.
 */
export function applyGuidanceDecisionChanges(
  current: GuidanceDecisionsFile | null,
  review: { catalog: string; release: string; releaseIds: ReadonlySet<string>; advanceRelease?: boolean },
  changes: GuidanceDecisionChanges,
): GuidanceDecisionsApplication {
  if (current && current.catalog !== review.catalog) {
    return { ok: false, kind: "wrong-catalog", reason: `The saved decisions belong to catalog "${current.catalog}", not "${review.catalog}".` };
  }
  const decisions: Record<string, boolean> = { ...current?.decisions };
  const remove = new Set(changes.remove ?? []);
  const set = changes.set ?? {};
  for (const id of Object.keys(set)) {
    if (!review.releaseIds.has(id)) return { ok: false, kind: "unknown-id", reason: `"${id}" is not a node of release ${review.release}, so no choice is recorded for it.` };
    if (remove.has(id)) return { ok: false, kind: "conflicting", reason: `"${id}" is both set and removed.` };
    if (typeof set[id] !== "boolean") return { ok: false, kind: "invalid", reason: `The choice for "${id}" is not a boolean.` };
    decisions[id] = set[id]!;
  }
  for (const id of remove) {
    if (!Object.hasOwn(decisions, id)) return { ok: false, kind: "not-saved", reason: `"${id}" has no saved choice to remove.` };
    delete decisions[id];
  }
  let description = current?.description;
  if (changes.description === null) description = undefined;
  else if (changes.description !== undefined) description = changes.description;
  const next: GuidanceDecisionsFile = {
    schema: GUIDANCE_DECISIONS_SCHEMA,
    catalog: review.catalog,
    // A save that did not cover what the release added or changed leaves the last reviewed release as it was,
    // so those nodes still show as new or changed on the next review.
    reviewed_release: review.advanceRelease === false && current ? current.reviewed_release : review.release,
    ...(description !== undefined ? { description } : {}),
    decisions,
  };
  const checked = GuidanceDecisionsFileSchema.safeParse(next);
  if (!checked.success) {
    const issue = checked.error.issues[0];
    return { ok: false, kind: "invalid", reason: `The result is not a valid decisions file${issue ? ` (${issue.path.join(".") || "root"}: ${issue.message})` : ""}.` };
  }
  const text = serializeGuidanceDecisions(next);
  if (utf8Bytes(text) > GUIDANCE_LIMITS.decisionsFileBytes) {
    return { ok: false, kind: "oversize", reason: "The result would be larger than 64 KiB, so nothing is written." };
  }
  const changed = !current || serializeGuidanceDecisions(current) !== text;
  return { ok: true, file: next, text, changed };
}

/* ------------------------------------------------------------------------ the catalog pages */

export const GuidanceCatalogRowSchema = z.object({
  ordinal: z.number().int().nonnegative(),
  id: GuidanceIdSchema,
  display_name: z.string().min(1).max(256),
  tree: z.string().nullable(),
  parent: z.string().nullable(),
  kind: z.enum(["node", "global"]),
  selection: z.enum(["tree", "always"]),
  repository_criteria: z.string().nullable(),
  task_criteria: z.string().nullable(),
  repository_threshold: z.number().min(0).max(1).nullable(),
  task_threshold: z.number().min(0).max(1).nullable(),
});
export type GuidanceCatalogRow = z.output<typeof GuidanceCatalogRowSchema>;

export const GuidanceCatalogPageSchema = z.object({
  catalog: GuidanceCatalogNameSchema,
  schema_version: z.literal(2),
  version: GuidanceReleaseSchema,
  index_sha256: z.string().regex(/^[0-9a-f]{64}$/),
  total: z.number().int().nonnegative(),
  nodes: z.array(GuidanceCatalogRowSchema).max(50),
  next_cursor: z.string().min(1).max(256).nullable(),
});
export type GuidanceCatalogPage = z.output<typeof GuidanceCatalogPageSchema>;

export const GuidanceCatalogDiscoverySchema = z.object({
  catalog: GuidanceCatalogNameSchema,
  schema_version: z.literal(2),
  default: GuidanceReleaseSchema.nullable(),
  versions: z.record(GuidanceReleaseSchema, z.string().regex(/^[0-9a-f]{64}$/)),
  capabilities: z.object({ catalog: z.literal(true) }).passthrough(),
});
export type GuidanceCatalogDiscovery = z.output<typeof GuidanceCatalogDiscoverySchema>;

/** One release's reviewable nodes, after every page was read and checked. */
export interface GuidanceCatalogRelease {
  catalog: string;
  release: string;
  indexSha256: string;
  /** Every row, in ordinal order. Only `selection: tree` rows are reviewable. */
  rows: readonly GuidanceCatalogRow[];
}

/**
 * Whether `pages` are one consistent release read in order: the same catalog, schema, version and
 * digest on every page, contiguous ordinals from zero, unique ascending IDs, a constant total and
 * a final count equal to it. Null when they are, otherwise the reason the whole read is discarded.
 */
export function inconsistentCatalogPages(pages: readonly GuidanceCatalogPage[], expect: { catalog: string; release: string; indexSha256: string }): string | null {
  if (pages.length === 0) return "The catalog returned no page.";
  let ordinal = 0;
  let last: string | null = null;
  const total = pages[0]!.total;
  for (const [position, page] of pages.entries()) {
    if (page.catalog !== expect.catalog || page.version !== expect.release || page.index_sha256 !== expect.indexSha256) {
      return "A catalog page named another catalog, release or digest than the one requested.";
    }
    if (page.total !== total) return "The catalog's total changed between pages.";
    if ((page.next_cursor === null) !== (position === pages.length - 1)) return "The catalog's last page is not the one without a cursor.";
    for (const row of page.nodes) {
      if (row.ordinal !== ordinal) return "The catalog's ordinals are not contiguous from zero.";
      if (last !== null && !(row.id > last)) return "The catalog's IDs are not unique and ascending.";
      last = row.id;
      ordinal++;
    }
  }
  return ordinal === total ? null : "The catalog returned fewer or more nodes than its total.";
}

/** The reviewable rows of a release: the ones a user can say yes or no to. */
export function reviewableRows(release: Pick<GuidanceCatalogRelease, "rows">): GuidanceCatalogRow[] {
  return release.rows.filter((row) => row.selection === "tree");
}

/** How one saved choice stands against a release. */
export interface GuidanceChoiceStanding {
  id: string;
  answer: boolean;
  /** `current`: the ID is in the release. `gone`: it is not. Setup lists gone IDs and offers removal. */
  state: "current" | "gone";
}

/** Every saved choice, in ID order, with whether the release still has its ID. A choice never moves. */
export function standOfSavedChoices(file: GuidanceDecisionsFile | null, release: Pick<GuidanceCatalogRelease, "rows">): GuidanceChoiceStanding[] {
  if (!file) return [];
  const ids = new Set(release.rows.map((row) => row.id));
  return Object.keys(file.decisions).sort().map((id) => ({ id, answer: file.decisions[id]!, state: ids.has(id) ? "current" : "gone" }));
}

/** What changed between the last reviewed release and this one, by ID only. */
export interface GuidanceReleaseDiff {
  /** IDs in the release that the last review did not have: not reviewed. */
  added: string[];
  /** IDs the last review had that this release does not. */
  removed: string[];
  /** IDs in both whose repository criteria, task criteria or thresholds differ. */
  changed: string[];
}

export function diffGuidanceReleases(previous: Pick<GuidanceCatalogRelease, "rows">, current: Pick<GuidanceCatalogRelease, "rows">): GuidanceReleaseDiff {
  const before = new Map(previous.rows.map((row) => [row.id, row]));
  const after = new Map(current.rows.map((row) => [row.id, row]));
  const same = (a: GuidanceCatalogRow, b: GuidanceCatalogRow) => a.repository_criteria === b.repository_criteria
    && a.task_criteria === b.task_criteria && a.repository_threshold === b.repository_threshold && a.task_threshold === b.task_threshold;
  return {
    added: [...after.keys()].filter((id) => !before.has(id)).sort(),
    removed: [...before.keys()].filter((id) => !after.has(id)).sort(),
    changed: [...after.keys()].filter((id) => before.has(id) && !same(before.get(id)!, after.get(id)!)).sort(),
  };
}

/* ------------------------------------------------------------------------ the setup entry points */

/** What setup tells a user when it saves choices, until launches apply them. Phase 6 removes it. */
export const GUIDANCE_CHOICES_NOT_APPLIED_NOTICE =
  "These choices are recorded in the repository, but they are not applied at launch yet.";

/** The answer when no opted-in selector is configured, or a switch is off: nothing else is returned. */
export const GUIDANCE_NOT_CONFIGURED_MESSAGE =
  "No guidance catalog is configured for this repository. Run the generic setup steps only.";

const RepoSlotSchema = z.string().regex(/^repo-\d{2,}$/);

/** The read-only entry point's input. The checkout is the session's own issued slot, never a path. */
export const GuidanceSetupReadInputSchema = z.object({
  repoSlot: RepoSlotSchema.default("repo-01"),
  /** One-based page of reviewable nodes. Everything but the nodes comes with page 1. */
  page: z.number().int().min(1).max(64).default(1),
  /** The release page 1 reported. Pages after the first must name it (the read refuses one that does not), so every page comes from one release. */
  release: GuidanceReleaseSchema.optional(),
  /** A proposed reviewed description to include in the evidence preview. */
  description: z.string().refine((value) => utf8Bytes(value) <= GUIDANCE_LIMITS.descriptionBytes, { message: "The description is at most 1 KiB." }).optional(),
}).strict();
export type GuidanceSetupReadInput = z.output<typeof GuidanceSetupReadInputSchema>;

/** Nodes one page of the read carries. */
export const GUIDANCE_SETUP_PAGE_NODES = 100;

/** The save entry point's input. Nothing outside `set`, `remove` and `description` is touched. */
export const GuidanceSetupSaveInputSchema = z.object({
  repoSlot: RepoSlotSchema.default("repo-01"),
  catalog: GuidanceCatalogNameSchema,
  /** The release the review was made against. Every `set` ID must be a node of it. */
  release: GuidanceReleaseSchema,
  /** The `decisions.digest` the read returned. A file changed since then is refused. */
  expectedDigest: z.string().regex(/^(?:absent|[0-9a-f]{64})$/),
  set: boundedRecord(GuidanceIdSchema, z.boolean(), GUIDANCE_LIMITS.decisionIds, "At most 1,024 decisions.").optional(),
  remove: z.array(GuidanceIdSchema).max(GUIDANCE_LIMITS.decisionIds).optional(),
  description: z.string().refine((value) => utf8Bytes(value) <= GUIDANCE_LIMITS.descriptionBytes, { message: "The description is at most 1 KiB." }).nullable().optional(),
}).strict();
export type GuidanceSetupSaveInput = z.output<typeof GuidanceSetupSaveInputSchema>;

/** One reviewable node as setup shows it. `criteria` is the repository question the user answers. */
export interface GuidanceSetupNode {
  id: string;
  name: string;
  parent: string | null;
  criteria: string | null;
  /** The saved answer, when there is one. Absent means not reviewed. */
  saved?: boolean;
  /** `new`: not in the last reviewed release. `changed`: its conditions changed since. */
  since?: "new" | "changed";
}

export interface GuidanceSetupSavedChoice {
  id: string;
  answer: boolean;
  /** The display name the release gives it, when the release still has the ID. */
  name?: string;
  /** `gone`: the release no longer has this ID. Setup lists it and offers removal. */
  state: "current" | "gone";
}

export type GuidanceSetupReadReply =
  | { configured: false; message: string }
  /** Configured, but the catalog could not be read whole. Nothing was proposed or written. */
  | { configured: true; available: false; repository: string; kind: string; reason: string }
  | {
    configured: true;
    available: true;
    repository: string;
    catalog: { name: string; release: string; indexSha256: string; reviewable: number; page: number; pages: number };
    /** Only on page 1. */
    review?: {
      /** The release the saved choices were last reviewed against, and whether it could be compared. */
      previousRelease: { release: string; compared: boolean; reason?: string } | null;
      counts: { new: number; changed: number; gone: number; unreviewed: number };
    };
    /** Only on page 1. */
    decisions?: {
      state: "absent" | "valid" | "invalid";
      /** Pass this back to the save. `absent` or the SHA-256 of the file's text. */
      digest: string;
      reason?: string;
      reviewedRelease?: string;
      description?: string;
      /** Every saved choice, in ID order, including those whose ID the release no longer has. */
      saved: GuidanceSetupSavedChoice[];
    };
    nodes: GuidanceSetupNode[];
    /** Only on page 1. */
    evidence?: { package: GuidanceEvidence | null; reason?: string; bytes: number; leaves: string };
    notice: string;
  };

export type GuidanceSetupSaveReply =
  | { saved: true; changed: boolean; digest: string; path: string; decisions: number; notice: string }
  | { saved: false; kind: "not-configured" | "conflict" | "invalid" | "unsafe-path" | "unavailable"; reason: string };
