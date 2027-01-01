import { z } from "zod";
import agentPluginsSchema from "./agent-plugins-1.1.0.schema.json" with { type: "json" };

/**
 * The one reading of a plugin's `plugin.json`, used by the daemon and by `mctl plugin check`.
 *
 * The file is an Agent Plugins 1.1.0 manifest. Everything Mission Control needs sits in one
 * extension section, so the same folder can also be a plugin for other tools. A copy of the
 * published schema sits beside this file and is never fetched.
 */

/** Our section in `extensions`, and the folder holding every file that section names. */
export const PLUGIN_SECTION = "io.github.teamupstart.mission-control";
export const PLUGIN_MANIFEST_FILE = "plugin.json";
export const PLUGIN_API = 1;
/** A manifest is a page of JSON. This only stops a file that is something else entirely. */
export const PLUGIN_MANIFEST_MAX_BYTES = 256 * 1024;

export const PLUGIN_SCREEN_KINDS = ["board", "session-view", "page"] as const;
export type PluginScreenKind = (typeof PLUGIN_SCREEN_KINDS)[number];
export type PluginPart = PluginScreenKind | "background";

/**
 * The parts this version can run. Phase 2 adds `page`, phase 4 adds `background`, and phase 5 adds
 * `board` and `session-view`. A part that is not listed is still read, copied and shown to the
 * operator, marked as not used by this version.
 */
export const SUPPORTED_PARTS: readonly PluginPart[] = [];

export interface PluginScreen {
  id: string;
  kind: PluginScreenKind;
  title: string;
  /** The page to open, from the plugin's root folder. */
  entry: string;
}

export interface PluginManifest {
  name: string;
  displayName: string;
  version: string | null;
  description: string | null;
  api: typeof PLUGIN_API;
  access: "isolated";
  screens: PluginScreen[];
  /** The page that works in the background, from the plugin's root folder. */
  background: string | null;
}

export interface ManifestReading {
  /** Null when `problems` is not empty. */
  manifest: PluginManifest | null;
  /** Reasons this plugin cannot be installed. */
  problems: string[];
  /** Things the operator should know that do not stop it. */
  notes: string[];
}

const MAX_SCREENS = 32;
const MAX_NOTES = 40;
const SCREEN_ID = /^[a-z0-9][a-z0-9-]{0,63}$/;

const { properties: schemaProperties } = agentPluginsSchema;
const { not: refusedName, ...nameRules } = schemaProperties.name;
const REFUSED_NAME = new RegExp(refusedName.pattern, "u");
/**
 * Zod's JSON Schema reader has no `not`, which the published schema uses once, for `name`. That
 * rule is checked beside it, from the same file, so the bundled copy stays exactly as published.
 */
let published: z.ZodType | null = null;
// Built on first use: every `mctl` command loads this file, and only one needs the schema.
const publishedManifest = (): z.ZodType => published ??= z.fromJSONSchema({
  ...agentPluginsSchema,
  properties: { ...schemaProperties, name: nameRules },
} as unknown as Parameters<typeof z.fromJSONSchema>[0]);

/** What our section may say. Unknown fields inside it are notes, as they are at the top level. */
const SectionSchema = z.object({
  screens: z.array(z.record(z.string(), z.unknown())).max(MAX_SCREENS).optional(),
  background: z.string().optional(),
});
const SECTION_FIELDS = new Set(["api", "access", "screens", "background"]);
const SCREEN_FIELDS = new Set(["id", "kind", "title", "entry"]);

/**
 * Text from a plugin that ends up in the approval window. Control and direction characters could
 * make a name read as something else there, so they are removed, and the length is limited.
 */
export function plainPluginText(value: string, max: number): string {
  const plain = value
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+/gu, " ")
    .replace(/\s+/gu, " ")
    .trim();
  const letters = [...plain];
  return letters.length > max ? `${letters.slice(0, max - 1).join("")}…` : plain;
}

const quoted = (value: unknown): string =>
  `"${plainPluginText(typeof value === "string" ? value : JSON.stringify(value) ?? String(value), 80)}"`;

/** Resolve a page named by our section, or say why it cannot be used. */
function entryPath(entry: string): { path: string } | { problem: string } {
  const parts = entry.split("/");
  if (entry === "" || entry.includes("\\") || parts.some((part) => part === "" || part === "." || part === "..")) {
    return { problem: `${quoted(entry)} is not a path inside ${PLUGIN_SECTION}/` };
  }
  if (!/\.html$/i.test(entry)) return { problem: `${quoted(entry)} is not an .html file` };
  return { path: `${PLUGIN_SECTION}/${entry}` };
}

function schemaProblem(issue: z.core.$ZodIssue): string {
  const where = issue.path.map(String).join(".");
  return where ? `${where}: ${issue.message}` : issue.message;
}

/** Skills, MCP servers and hooks an Agent Plugins folder can carry, found at their fixed places. */
function includedElsewhere(files: ReadonlySet<string>): string[] {
  const skills = new Set<string>();
  for (const file of files) {
    const skill = /^skills\/([^/]+)\/SKILL\.md$/.exec(file);
    if (skill) skills.add(skill[1]!);
  }
  const notes = [...skills].sort().map((name) => `Included, not used by this version: the skill ${quoted(name)}`);
  if (files.has("mcp.json")) notes.push("Included, not used by this version: MCP servers (mcp.json)");
  if (files.has("hooks.json")) notes.push("Included, not used by this version: hooks (hooks.json)");
  return notes;
}

const PART_NAMES: Record<PluginPart, string> = {
  board: "board",
  "session-view": "conversation window",
  page: "page",
  background: "background work",
};

/** What approving adds, in the approval window's words: "a board", "a page called Stats". */
export function describeParts(manifest: Pick<PluginManifest, "name" | "displayName" | "screens" | "background">): string[] {
  const parts = manifest.screens.map((screen) =>
    screen.title === manifest.displayName || screen.title === manifest.name
      ? `a ${PART_NAMES[screen.kind]}`
      : `a ${PART_NAMES[screen.kind]} called ${screen.title}`);
  if (manifest.background !== null) parts.push(PART_NAMES.background);
  return parts;
}

/**
 * Read `plugin.json`. `files` is every path in the plugin's folder, from its root, with `/`
 * between parts.
 */
export function readManifest(text: string, files: Iterable<string>): ManifestReading {
  const problems: string[] = [];
  const notes: string[] = [];
  // Two screens can earn the same sentence. Said once, it is still true of both.
  const shownNotes = (): string[] => {
    const all = [...new Set(notes)];
    return all.length > MAX_NOTES ? [...all.slice(0, MAX_NOTES - 1), `And ${all.length - MAX_NOTES + 1} more.`] : all;
  };
  const refuse = (...reasons: string[]): ManifestReading => ({ manifest: null, problems: [...new Set(reasons)], notes: shownNotes() });

  let raw: unknown;
  try {
    raw = JSON.parse(text.replace(/^\uFEFF/, ""));
  } catch {
    return refuse(`${PLUGIN_MANIFEST_FILE} is not valid JSON.`);
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return refuse(`${PLUGIN_MANIFEST_FILE} must hold one JSON object.`);
  }

  // The specification: report and ignore unknown top-level fields, then validate the rest.
  const known: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(raw)) {
    if (Object.hasOwn(schemaProperties, key)) known[key] = value;
    else notes.push(`Ignored: the unknown field ${quoted(key)} in ${PLUGIN_MANIFEST_FILE}`);
  }
  const checked = publishedManifest().safeParse(known);
  if (!checked.success) problems.push(...checked.error.issues.slice(0, 10).map(schemaProblem));
  if (typeof known.name === "string" && REFUSED_NAME.test(known.name)) {
    problems.push("name: use lowercase letters, numbers, single dots and single hyphens");
  }
  if (problems.length > 0) return refuse(...problems.map((problem) => `${PLUGIN_MANIFEST_FILE}: ${problem}`));

  const base = known as {
    name: string;
    version?: string;
    displayName?: string;
    description?: string;
    extensions?: Record<string, Record<string, unknown>>;
  };
  const present = new Set(files);
  notes.push(...includedElsewhere(present));

  const extensions = base.extensions ?? {};
  const section = Object.hasOwn(extensions, PLUGIN_SECTION) ? extensions[PLUGIN_SECTION]! : null;
  if (!section) return refuse(`${PLUGIN_MANIFEST_FILE} has no "${PLUGIN_SECTION}" section, so there is nothing here for Mission Control.`);

  // Guessing at either of these could give a plugin more than the operator approved.
  if (section.api !== PLUGIN_API) {
    problems.push(section.api === undefined
      ? `The section does not say which plugin API it uses. Add "api": ${PLUGIN_API}.`
      : `This plugin uses plugin API ${quoted(section.api)}. This version of Mission Control has API ${PLUGIN_API}, so it may need a newer Mission Control.`);
  }
  if (section.access !== "isolated") {
    problems.push(section.access === undefined
      ? 'The section does not say what access it needs. Add "access": "isolated".'
      : `This plugin asks for the access ${quoted(section.access)}, which this version of Mission Control does not have.`);
  }
  for (const key of Object.keys(section)) {
    if (!SECTION_FIELDS.has(key)) notes.push(`Ignored: the unknown field ${quoted(key)} in the Mission Control section`);
  }
  if (problems.length > 0) return refuse(...problems);

  const parsed = SectionSchema.safeParse(section);
  if (!parsed.success) return refuse(...parsed.error.issues.slice(0, 10).map(schemaProblem));

  const page = (what: string, entry: string): string | null => {
    const found = entryPath(entry);
    if ("problem" in found) problems.push(`${what}: ${found.problem}.`);
    else if (!present.has(found.path)) problems.push(`${what}: the file ${quoted(found.path)} is missing.`);
    else return found.path;
    return null;
  };

  const displayName = plainPluginText(base.displayName ?? "", 80) || base.name;
  const screens: PluginScreen[] = [];
  const ids = new Set<string>();
  const unused = (what: string) => notes.push(`Not used by this version: ${what}`);
  let unknownKinds = 0;
  for (const [index, screen] of (parsed.data.screens ?? []).entries()) {
    const kind = PLUGIN_SCREEN_KINDS.find((known) => known === screen.kind);
    const label = `Screen ${index + 1}`;
    if (typeof screen.kind !== "string") {
      problems.push(`${label}: "kind" is missing.`);
      continue;
    }
    if (!kind) {
      // A later version may know this kind, and everything else in the plugin still works.
      unknownKinds += 1;
      unused(`a screen of the unknown kind ${quoted(screen.kind)}`);
      continue;
    }
    const { id, title, entry } = screen;
    if (typeof id !== "string" || !SCREEN_ID.test(id)) {
      problems.push(`${label}: "id" must be lowercase letters, numbers and hyphens, 64 characters at most.`);
      continue;
    }
    if (ids.has(id)) problems.push(`${label}: another screen already has the id ${quoted(id)}.`);
    ids.add(id);
    const shownTitle = typeof title === "string" ? plainPluginText(title, 60) : "";
    if (!shownTitle) problems.push(`${label}: "title" is missing.`);
    if (typeof entry !== "string") {
      problems.push(`${label}: "entry" is missing.`);
      continue;
    }
    for (const key of Object.keys(screen)) {
      if (!SCREEN_FIELDS.has(key)) notes.push(`Ignored: the unknown field ${quoted(key)} on the screen ${quoted(id)}`);
    }
    const path = page(label, entry);
    if (!path || !shownTitle) continue;
    screens.push({ id, kind, title: shownTitle, entry: path });
    if (!SUPPORTED_PARTS.includes(kind)) unused(`the ${PART_NAMES[kind]} ${quoted(shownTitle)}`);
  }

  let background: string | null = null;
  if (parsed.data.background !== undefined) {
    background = page("Background work", parsed.data.background);
    if (background && !SUPPORTED_PARTS.includes("background")) unused(PART_NAMES.background);
  }
  if (problems.length === 0 && screens.length === 0 && background === null && unknownKinds === 0) {
    problems.push("The Mission Control section has no screens and no background work, so there is nothing to run.");
  }
  if (problems.length > 0) return refuse(...problems);

  const optional = (value: string | undefined, max: number) => (value ? plainPluginText(value, max) || null : null);
  return {
    manifest: {
      name: base.name,
      displayName,
      version: optional(base.version, 40),
      description: optional(base.description, 300),
      api: PLUGIN_API,
      access: "isolated",
      screens,
      background,
    },
    problems: [],
    notes: shownNotes(),
  };
}
