#!/usr/bin/env node
// Regenerate Copilot's knowledge pack from the docs and the code registries.
//
//   npm run copilot-knowledge                 # the digest module and the docs index
//   node --import tsx scripts/copilot-knowledge.ts --docs-index   # the docs index alone (build)
//
// Two outputs, both selections of what the repository already says, never new content:
//
// - `src/server/copilot/knowledge.generated.ts`: the digest Copilot loads with its standing
//   instructions, `COPILOT_DIGEST`, and its sha256, `COPILOT_DIGEST_HASH`. Committed, and
//   `test/copilot-knowledge.test.ts` fails when it is stale.
// - `dist/copilot/docs-index.json`: every `docs/*.md` split at its headings, keyed `path#anchor`,
//   for `copilot_search_docs` and `copilot_read_doc`. Built, not committed: `docs/` is not in the
//   packaged app (see `scripts/builtin-markdown.ts`), so the build carries the docs as an app file.
//
// `copilot/manifest.json` lists the digest's sections in order, each with a token budget. Run this
// after changing a manifest source - a doc it names, `copilot/recipes/*.md`, `copilot/rules.md`, or
// a registry: keyboard actions, feature flags, settings categories, built-in residents or routes.
// See `docs/copilot.md#knowledge-pack`.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, posix, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { markdownSections, type MarkdownSection } from "./doc-anchors.mjs";
import {
  COPILOT_DIGEST_TOKEN_CAP,
  COPILOT_DIGEST_TOKEN_WARN,
  COPILOT_DOCS_INDEX_VERSION,
  CopilotManifestSchema,
  estimateCopilotTokens,
  type CopilotDocsIndex,
  type CopilotManifest,
  type CopilotManifestAnchor,
  type CopilotManifestSection,
  type CopilotRegistry,
} from "../src/shared/copilot.ts";
import { ACTIONS } from "../src/shared/keyboard-settings.ts";
import { formatChord } from "../src/shared/keyboard-chords.ts";
import { FEATURE_FLAGS } from "../src/shared/feature-flag-registry.ts";
import { SETTINGS_CATEGORIES, SETTINGS_GROUPS, settingsCategoryFlag, settingsCategoryInBuild } from "../src/shared/settings-registry.ts";
import { BUILTIN_RESIDENTS } from "../src/server/residents/builtin-residents.ts";
import { isClaudeModelFamily } from "../src/shared/model.ts";
import { residentProfileFlag } from "../src/shared/residents.ts";
import { missionRouteHash, type MissionRoute } from "../src/web/workflows/useWorkflowRoute.ts";

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..");

export const COPILOT_RECIPE_RANGE = { min: 30, max: 50 } as const;
const MODULE_PATH = ["src", "server", "copilot", "knowledge.generated.ts"] as const;
const INDEX_PATH = ["dist", "copilot", "docs-index.json"] as const;

/** Every reason the knowledge pack cannot be built, reported together rather than one per run. */
export class CopilotKnowledgeError extends Error {
  constructor(readonly problems: readonly string[]) {
    super(`Copilot knowledge pack:\n${problems.map((problem) => `  - ${problem}`).join("\n")}`);
    this.name = "CopilotKnowledgeError";
  }
}

export interface CopilotKnowledgeSectionReport {
  id: string;
  tokens: number;
  budgetTokens: number;
}

export interface CopilotKnowledge {
  digest: string;
  hash: string;
  tokens: number;
  sections: readonly CopilotKnowledgeSectionReport[];
  warnings: readonly string[];
  /** The committed module's exact text. */
  module: string;
}

export interface CopilotKnowledgeOptions {
  /** The repository whose `copilot/` and `docs/` are read. Registries always come from this build. */
  root?: string;
  /** A manifest to use instead of `<root>/copilot/manifest.json`. */
  manifest?: CopilotManifest;
}

// ---------------------------------------------------------------------------------------------
// Documents

interface LoadedDoc {
  path: string;
  markdown: string;
  sections: MarkdownSection[];
}

function loadDoc(root: string, path: string, docs: Map<string, LoadedDoc>): LoadedDoc | null {
  const cached = docs.get(path);
  if (cached) return cached;
  const file = join(root, path);
  if (!existsSync(file)) return null;
  const markdown = readFileSync(file, "utf8");
  const doc = { path, markdown, sections: markdownSections(markdown) };
  docs.set(path, doc);
  return doc;
}

/** Shift every heading outside fenced code so the first one sits at `level`. */
function nestHeadings(markdown: string, level: number): string {
  let shift: number | null = null;
  let fence: string | null = null;
  return markdown.split("\n").map((line) => {
    const marker = /^[ \t]{0,3}(`{3,}|~{3,})/.exec(line)?.[1] ?? null;
    if (fence) {
      if (marker && marker[0] === fence[0] && marker.length >= fence.length && line.trim() === marker) fence = null;
      return line;
    }
    if (marker) {
      fence = marker;
      return line;
    }
    const heading = /^(#{1,6})(\s.*)$/.exec(line);
    if (!heading) return line;
    shift ??= level - heading[1]!.length;
    return `${"#".repeat(Math.min(6, Math.max(1, heading[1]!.length + shift)))}${heading[2]}`;
  }).join("\n");
}

/**
 * Relative link destinations, rewritten from the repository root, so every citation Copilot copies
 * out of the digest reads `docs/<file>.md#<anchor>` - the key `copilot_read_doc` takes.
 */
function rootRelativeLinks(markdown: string, path: string): string {
  return markdown.replace(/\]\(([^()\s]+)\)/g, (match, destination: string) => {
    if (/^(?:[a-z][a-z+.-]*:|\/\/)/i.test(destination)) return match;
    if (destination.startsWith("#")) return `](${path}${destination})`;
    return `](${posix.normalize(posix.join(posix.dirname(path), destination))})`;
  });
}

/** A section's text up to its first subheading, found outside fenced code. */
function introOf(section: MarkdownSection): string {
  return section.ownText;
}

function anchorName(entry: CopilotManifestAnchor): string {
  return typeof entry === "string" ? entry : entry.anchor;
}

function renderDocSource(
  root: string,
  section: CopilotManifestSection,
  source: { doc: string; anchors?: readonly CopilotManifestAnchor[]; outline?: true },
  docs: Map<string, LoadedDoc>,
  problems: string[],
): string {
  const doc = loadDoc(root, source.doc, docs);
  if (!doc) {
    problems.push(`${section.id}: ${source.doc} does not exist`);
    return "";
  }
  if (!source.anchors?.length) {
    if (source.outline) problems.push(`${section.id}: an outline needs at least one anchor`);
    return `Source: ${doc.path}\n\n${nestHeadings(rootRelativeLinks(doc.markdown.trimEnd(), doc.path), 3)}`;
  }
  const parts: string[] = [];
  for (const entry of source.anchors) {
    const name = anchorName(entry);
    const index = doc.sections.findIndex((candidate) => candidate.anchor === name);
    const found = doc.sections[index];
    if (!found) {
      problems.push(`${section.id}: ${doc.path}#${name} is not a heading in ${doc.path}`);
      continue;
    }
    if (source.outline) {
      const children: string[] = [];
      for (const child of doc.sections.slice(index + 1)) {
        if (child.level <= found.level) break;
        if (child.level === found.level + 1) children.push(`- ${child.title}: \`${doc.path}#${child.anchor}\``);
      }
      parts.push(children.join("\n"));
      continue;
    }
    const text = typeof entry === "string" ? found.text : introOf(found);
    parts.push(`Source: \`${doc.path}#${found.anchor}\`\n\n${nestHeadings(rootRelativeLinks(text, doc.path), 3)}`);
  }
  return parts.join("\n\n");
}

// ---------------------------------------------------------------------------------------------
// Recipes

export interface CopilotRecipe {
  file: string;
  title: string;
  markdown: string;
  citations: readonly string[];
}

const SOURCE_LINE = /^Source: (.+)$/;
const CITATION = /^(docs\/[a-z0-9][a-z0-9-]*\.md)#([\p{L}\p{N}_-]+)$/u;

/**
 * Every recipe under `<root>/copilot/recipes`, in filename order, checked against the docs.
 *
 * A recipe is a `# ` title, numbered steps, and a closing `Source:` line citing one or more
 * `docs/<file>.md#<anchor>`, comma separated. A citation must name a heading anchor as
 * `markdownSections` resolves it, the rule the docs index keys by and `scripts/check-doc-links.mjs`
 * shares, so a renamed heading fails here and every citation is a key `copilot_read_doc` serves.
 */
export function readCopilotRecipes(root = repoRoot, problems: string[] = []): CopilotRecipe[] {
  const dir = join(root, "copilot", "recipes");
  const files = existsSync(dir)
    ? readdirSync(dir).filter((entry) => entry.endsWith(".md")).sort((a, b) => a.localeCompare(b, "en-US"))
    : [];
  const anchorCache = new Map<string, Set<string> | null>();
  const recipes: CopilotRecipe[] = [];
  for (const file of files) {
    const markdown = readFileSync(join(dir, file), "utf8");
    const lines = markdown.trimEnd().split("\n");
    const title = /^# (.+)$/.exec(lines[0] ?? "")?.[1]?.trim();
    if (!title) problems.push(`copilot/recipes/${file}: the first line must be a "# " title`);
    if (!lines.some((line) => /^\d+\. \S/.test(line))) problems.push(`copilot/recipes/${file}: no numbered steps`);
    const source = SOURCE_LINE.exec(lines.at(-1) ?? "")?.[1];
    const citations = source ? source.split(",").map((citation) => citation.trim().replace(/^`|`$/g, "")) : [];
    if (!source) problems.push(`copilot/recipes/${file}: the last line must be "Source: docs/<file>.md#<anchor>"`);
    for (const citation of citations) {
      const parsed = CITATION.exec(citation);
      if (!parsed) {
        problems.push(`copilot/recipes/${file}: "${citation}" is not docs/<file>.md#<anchor>`);
        continue;
      }
      const [, path, anchor] = parsed as unknown as [string, string, string];
      if (!anchorCache.has(path)) {
        const target = join(root, path);
        anchorCache.set(path, existsSync(target)
          ? new Set(markdownSections(readFileSync(target, "utf8")).map((section) => section.anchor))
          : null);
      }
      const known = anchorCache.get(path);
      if (!known) problems.push(`copilot/recipes/${file}: ${path} does not exist`);
      else if (!known.has(anchor)) problems.push(`copilot/recipes/${file}: ${path}#${anchor} is not an anchor in ${path}`);
    }
    recipes.push({ file, title: title ?? file, markdown: markdown.trimEnd(), citations });
  }
  return recipes;
}

function renderRecipes(root: string, problems: string[]): string {
  const recipes = readCopilotRecipes(root, problems);
  if (recipes.length < COPILOT_RECIPE_RANGE.min || recipes.length > COPILOT_RECIPE_RANGE.max) {
    problems.push(`copilot/recipes holds ${recipes.length} recipes; keep ${COPILOT_RECIPE_RANGE.min} to ${COPILOT_RECIPE_RANGE.max}`);
  }
  return recipes.map((recipe) => nestHeadings(recipe.markdown, 3)).join("\n\n");
}

// ---------------------------------------------------------------------------------------------
// Registries

function cell(text: string): string {
  return text.replace(/\s+/g, " ").replace(/\|/g, "\\|").trim();
}

function byLabel<T>(label: (item: T) => string): (a: T, b: T) => number {
  return (a, b) => label(a).localeCompare(label(b), "en-US");
}

function renderKeyboard(): string {
  const rows = [...ACTIONS].sort(byLabel((action) => action.label)).map((action) => {
    const key = action.defaultBinding ? `\`${formatChord(action.defaultBinding)}\`` : "unbound";
    const where = action.group === "global" ? "anywhere" : "card";
    const gate = action.featureFlag ? ` Needs the \`${action.featureFlag}\` flag.` : "";
    return `|${key}|${cell(action.label)}|${where}|${cell(action.description)}${gate}|`;
  });
  return [
    "These are the shipped defaults. Anyone can rebind any of them in Settings > Keyboard (`#/settings/keyboard`), so when someone's key does not work, ask whether they rebound it. Keys do nothing while you are typing in a field.",
    "",
    "| Key | Action | Where | What it does |",
    "| --- | --- | --- | --- |",
    ...rows,
  ].join("\n");
}

function renderFlags(): string {
  const rows = [...FEATURE_FLAGS]
    .sort(byLabel((flag) => flag.id))
    .map((flag) => {
      const stage = flag.stage === "default-on" ? "on" : "optIn" in flag && flag.optIn ? "opt-in preview" : flag.stage;
      return `|\`${flag.id}\`|${cell(flag.label)}|${stage}|${cell(flag.description)}|`;
    });
  return [
    "Set flags in Settings > Feature flags (`#/settings/feature-flags`). Changes apply in all windows immediately. Stage `on` is on by default, previews are off. **Enable all** enables previews. Opt-in previews require their own switch.",
    "",
    "| Flag | Label | Stage | What it does |",
    "| --- | --- | --- | --- |",
    ...rows,
  ].join("\n");
}

function renderSettings(): string {
  const parts = [
    "Each category is a page at `#/settings/<id>`, with its id in brackets below. Search the individual settings with `mission_settings` (`find`) rather than guessing a key.",
  ];
  for (const group of SETTINGS_GROUPS) {
    const rows = SETTINGS_CATEGORIES
      .filter((category) => category.group === group.id && settingsCategoryInBuild(category.id))
      .sort(byLabel((category) => category.label))
      .map((category) => {
        const flag = settingsCategoryFlag(category.id);
        const gate = flag ? ` Shown only with the \`${flag}\` flag on.` : "";
        return `- **${category.label}** (\`${category.id}\`): ${cell(category.blurb)}.${gate}`;
      });
    parts.push(`**${group.label}**\n\n${rows.join("\n")}`);
  }
  return parts.join("\n\n");
}

/**
 * How a built-in resident runs, and which caps hold it. The rolling iteration and spend caps
 * hold only loop wakes, so an on-call resident has none (docs/residents.md#on-call-residents):
 * its stored cap is reported only as what a copy put on a loop would keep.
 */
export function residentLoopLine(loop: { enabled: boolean; spendCapUsd?: number | null }): string {
  const cap = typeof loop.spendCapUsd === "number" ? `$${loop.spendCapUsd}` : null;
  if (loop.enabled) {
    return cap ? `Loops on its own schedule, with a ${cap} spend cap per rolling 24 hours.` : "Loops on its own schedule, with no spend cap.";
  }
  const copy = cap ? ` A copy you put on a loop keeps its ${cap} spend cap per rolling 24 hours.` : "";
  return `On call: acts only when you talk to it after its opening turn, so no iteration or spend cap applies.${copy}`;
}

function renderResidents(): string {
  const rows = [...BUILTIN_RESIDENTS].sort(byLabel((resident) => resident.settings.identity.name)).map(({ id, settings }) => {
    const call = settings.identity.referenceName ? ` Reference name "${settings.identity.referenceName}".` : "";
    const loop = residentLoopLine(settings.loop);
    const control = settings.authority.controlOtherSessions ? " Can control other sessions once your desktop Launch click grants it." : "";
    const flag = residentProfileFlag(id);
    const gate = flag ? ` Offered only with the \`${flag}\` flag on.` : "";
    const model = settings.execution.model;
    const modelText = isClaudeModelFamily(model) ? `\`${model}\` (latest)` : `\`${model}\``;
    return `- **${settings.identity.name}** (\`${id}\`): ${cell(settings.identity.description)}${call} Runs ${settings.execution.agent} ${modelText}. ${loop}${control}${gate}`;
  });
  return [
    "Mission Control ships these resident profiles. Launch one from Residents (`#/residents`); edit a copy with **Duplicate to edit**, because built-ins cannot be edited.",
    "",
    ...rows,
  ].join("\n");
}

/**
 * Every page the dashboard routes to, and what it is for. A `Record` over the route union, so a new
 * page does not compile until it says whether Copilot should know it.
 */
const SCREENS: Record<MissionRoute["page"], readonly { route: MissionRoute; purpose: string }[]> = {
  fleet: [{ route: { page: "fleet" }, purpose: "Fleet: the running sessions, as a Console or a Board, with the Line above them." }],
  library: [
    { route: { page: "library" }, purpose: "Library: the shelves of everything you author once and reuse. Nothing runs from here." },
    { route: { page: "library", shelf: "workflows" }, purpose: "Workflows you author and publish." },
    { route: { page: "library", shelf: "personas" }, purpose: "Personas: review and work roles a workflow or task can use." },
    { route: { page: "library", shelf: "actions" }, purpose: "Session actions." },
    { route: { page: "library", shelf: "commands" }, purpose: "Commands: what each workflow Command slot runs on this machine." },
  ],
  runs: [{ route: { page: "runs" }, purpose: "Runs: live and finished workflow runs and their evidence." }],
  ensembles: [{ route: { page: "ensembles" }, purpose: "Ensemble runs and their decision dossiers." }],
  shipped: [{ route: { page: "shipped" }, purpose: "Ship log: the pull requests Mission Control's agents landed, across repositories." }],
  scouts: [{ route: { page: "scouts" }, purpose: "Scouts: search finished investigations and the evidence they kept." }],
  settings: [{ route: { page: "settings", category: "display" }, purpose: "Settings: one page per category; see the Settings section for every category id." }],
  achievements: [{ route: { page: "achievements" }, purpose: "Achievements and levels, with the `achievements` flag on." }],
  residents: [
    { route: { page: "residents" }, purpose: "Residents: resident profiles, launching them, and the profile editor." },
    { route: { page: "residents", creating: true }, purpose: "A new resident profile." },
    { route: { page: "residents", mcpServers: true }, purpose: "Custom MCP servers for residents." },
    { route: { page: "residents", skillSources: true }, purpose: "Skill sources residents can use." },
  ],
  "voice-practice": [{ route: { page: "voice-practice" }, purpose: "Voice practice: the hands-on voice tour." }],
  "work-streams": [{ route: { page: "work-streams" }, purpose: "Manage work streams (`work-streams`)." }],
  plugins: [{ route: { page: "plugins" }, purpose: "Pages the operator's plugins add (`plugins`)." }],
  // The desktop's floating voice card windows, not a page anyone navigates to.
  "voice-card": [],
};

function renderRoutes(): string {
  const rows = Object.values(SCREENS).flat()
    .map(({ route, purpose }) => ({ hash: missionRouteHash(route), purpose }))
    .sort(byLabel((row) => row.hash))
    .map((row) => `- \`${row.hash}\`: ${row.purpose}`);
  return [
    "Link to a screen with its hash route, for example `[Runs](#/runs)`. Settings pages are `#/settings/<category id>`.",
    "",
    ...rows,
  ].join("\n");
}

/**
 * Each guide's label as `docs/README.md` links it, first link wins. A doc's own first heading is a
 * poor label: several docs open on one feature's heading (`docs/ui.md` on "Dialog keyboard
 * actions"), and the README is where each guide is described as a whole.
 */
function readmeLabels(root: string): Map<string, string> {
  const labels = new Map<string, string>();
  const readme = join(root, "docs", "README.md");
  if (!existsSync(readme)) return labels;
  for (const match of readFileSync(readme, "utf8").matchAll(/\[([^\]]+)\]\(([a-z0-9][a-z0-9-]*\.md)\)/g)) {
    const [, label, file] = match as unknown as [string, string, string];
    if (!labels.has(`docs/${file}`)) labels.set(`docs/${file}`, label);
  }
  return labels;
}

function renderDocsMap(root: string, docs: Map<string, LoadedDoc>): string {
  const labels = readmeLabels(root);
  const rows = docFiles(root).map((path) => {
    const doc = loadDoc(root, path, docs);
    const title = labels.get(path) ?? doc?.sections.find((section) => section.level === 1)?.title ?? path;
    return `- \`${path}\`: ${cell(title)}`;
  });
  return [
    "Every guide `copilot_search_docs` and `copilot_read_doc` can open, by file. Read a section as `docs/<file>.md#<anchor>`.",
    "",
    ...rows,
  ].join("\n");
}

function renderRegistry(registry: CopilotRegistry, root: string, docs: Map<string, LoadedDoc>): string {
  switch (registry) {
    case "keyboard": return renderKeyboard();
    case "flags": return renderFlags();
    case "settings": return renderSettings();
    case "residents": return renderResidents();
    case "routes": return renderRoutes();
    case "docs": return renderDocsMap(root, docs);
  }
}

// ---------------------------------------------------------------------------------------------
// The digest

function docFiles(root: string): string[] {
  return readdirSync(join(root, "docs"))
    .filter((entry) => entry.endsWith(".md"))
    .sort((a, b) => a.localeCompare(b, "en-US"))
    .map((entry) => `docs/${entry}`);
}

const DIGEST_PREAMBLE = [
  "# Mission Control knowledge digest",
  "",
  "Generated from Mission Control's docs and code registries for this build by `scripts/copilot-knowledge.ts`. Cite a doc as `docs/<file>.md#<anchor>`. Anything this digest does not cover is in the docs: find it with `copilot_search_docs` and read it with `copilot_read_doc`.",
].join("\n");

export function readCopilotManifest(root = repoRoot): CopilotManifest {
  return CopilotManifestSchema.parse(JSON.parse(readFileSync(join(root, "copilot", "manifest.json"), "utf8")));
}

/** Table rows without the spaces that only line up their source. A model reads both the same, and the digest is capped. */
function unpadTables(text: string): string {
  return text.replaceAll(/^\|.*\|$/gm, (row) => row.replaceAll(/ *(?<!\\)\| */g, "|"));
}

/**
 * The digest and the module that carries it. Throws `CopilotKnowledgeError` when a source is
 * missing, a recipe citation does not resolve, a section is over its budget, or the whole is over
 * the cap.
 */
export function renderCopilotKnowledge(options: CopilotKnowledgeOptions = {}): CopilotKnowledge {
  const root = options.root ?? repoRoot;
  const manifest = options.manifest ?? readCopilotManifest(root);
  const docs = new Map<string, LoadedDoc>();
  const problems: string[] = [];
  const warnings: string[] = [];
  const reports: CopilotKnowledgeSectionReport[] = [];
  const rendered: string[] = [DIGEST_PREAMBLE];

  for (const section of manifest.sections) {
    const source = section.source;
    const body = "doc" in source
      ? renderDocSource(root, section, source, docs, problems)
      : "registry" in source
        ? renderRegistry(source.registry, root, docs)
        : renderRecipes(root, problems);
    const text = `## ${section.title}\n\n${unpadTables(body)}`;
    const tokens = estimateCopilotTokens(text);
    reports.push({ id: section.id, tokens, budgetTokens: section.budgetTokens });
    if (tokens > section.budgetTokens) {
      problems.push(`section "${section.id}" is ${tokens} estimated tokens, over its budget of ${section.budgetTokens}`);
    }
    rendered.push(text);
  }

  const digest = `${rendered.join("\n\n")}\n`;
  const tokens = estimateCopilotTokens(digest);
  if (tokens > COPILOT_DIGEST_TOKEN_CAP) {
    problems.push(`the digest is ${tokens} estimated tokens, over the cap of ${COPILOT_DIGEST_TOKEN_CAP}`);
  } else if (tokens > COPILOT_DIGEST_TOKEN_WARN) {
    warnings.push(`the digest is ${tokens} estimated tokens, over the warning line of ${COPILOT_DIGEST_TOKEN_WARN}`);
  }
  if (problems.length > 0) throw new CopilotKnowledgeError(problems);

  const hash = createHash("sha256").update(digest).digest("hex");
  return { digest, hash, tokens, sections: reports, warnings, module: renderModule(digest, hash, tokens) };
}

function templateLiteral(text: string): string {
  return "`" + text
    .replaceAll("\\", "\\\\")
    .replaceAll("`", "\\`")
    .replaceAll("${", "\\${")
    .replaceAll("\r", "\\r") + "`";
}

function renderModule(digest: string, hash: string, tokens: number): string {
  return "// GENERATED FILE - do not edit by hand.\n"
    + "//\n"
    + "// Written by `scripts/copilot-knowledge.ts` from `copilot/manifest.json` and the docs, recipes\n"
    + "// and registries it names. Edit those and run `npm run copilot-knowledge`.\n"
    + "\n"
    + `/** Copilot's always-loaded knowledge digest, about ${tokens} estimated tokens. See \`docs/copilot.md\`. */\n`
    + `export const COPILOT_DIGEST = ${templateLiteral(digest)};\n`
    + "\n"
    + "/** The sha256 of `COPILOT_DIGEST`, hex. A run that pinned another hash is running older knowledge. */\n"
    + `export const COPILOT_DIGEST_HASH = ${JSON.stringify(hash)};\n`;
}

// ---------------------------------------------------------------------------------------------
// The docs index

/** Every `docs/*.md` under `root`, split at its headings (C7). */
export function renderCopilotDocsIndex(root = repoRoot): CopilotDocsIndex {
  const sections = docFiles(root).flatMap((path) =>
    markdownSections(readFileSync(join(root, path), "utf8")).map((section) => ({
      key: `${path}#${section.anchor}`,
      path,
      anchor: section.anchor,
      title: section.title,
      level: section.level,
      text: section.ownText,
    })));
  return { version: COPILOT_DOCS_INDEX_VERSION, sections };
}

function write(path: string, content: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content);
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const indexOnly = process.argv.includes("--docs-index");
  try {
    if (!indexOnly) {
      const knowledge = renderCopilotKnowledge();
      write(join(repoRoot, ...MODULE_PATH), knowledge.module);
      for (const warning of knowledge.warnings) console.warn(`warning: ${warning}`);
      console.log(`Wrote the Copilot digest: ${knowledge.tokens} estimated tokens in ${knowledge.sections.length} sections`);
    }
    const index = renderCopilotDocsIndex();
    write(join(repoRoot, ...INDEX_PATH), JSON.stringify(index));
    console.log(`Wrote the Copilot docs index: ${index.sections.length} sections`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
