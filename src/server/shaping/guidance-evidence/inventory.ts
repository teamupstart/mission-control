import { GUIDANCE_LIMITS, type GuidanceEvidenceRule } from "@shared/guidance-matching.ts";
import { run as defaultRun } from "../../util/exec.ts";
import { OFFLINE_GIT_ARGS, offlineGitEnv } from "../../util/git-tree.ts";

/**
 * The tracked-file inventory: what git's index says is tracked, and nothing else. It never walks
 * the directory tree, so an untracked file, a build output or a nested checkout is not listed.
 * Git runs offline, with every setting a repository could use to make it run its own code turned
 * off, and with its output bounded as it is read.
 */

/** Why an inventory is not complete, as the package states it. */
export type InventoryReason = "git-unavailable" | "not-a-checkout" | "path-limit" | "byte-limit" | "timeout" | "stopped";

export interface InventoryEntry {
  path: string;
  /** The index mode: `100644` and `100755` are files, `120000` a link, `160000` a submodule. */
  mode: string;
}

export interface Inventory {
  status: "complete" | "partial" | "unavailable";
  reason?: InventoryReason;
  /** Tracked entries, one per path, in code-unit order. */
  entries: InventoryEntry[];
}

type Run = typeof defaultRun;

/** The most the priority query may print. It asks for names that are few, so this is generous. */
const PRIORITY_QUERY_BYTES = 1024 * 1024;
const GIT_CALL_TIMEOUT_MS = 20_000;

/** File names whose location matters whatever the listing order: found by name at any depth. */
export const PRIORITY_NAMES = [
  "package.json", "go.mod", "go.work", "pyproject.toml", "Pipfile", "setup.cfg", "setup.py", "Cargo.toml", "pom.xml",
  "build.gradle", "build.gradle.kts", "settings.gradle", "settings.gradle.kts", "Gemfile", "composer.json", "Package.swift",
  "mix.exs", "Dockerfile", "Chart.yaml", "pnpm-workspace.yaml", "lerna.json", "openapi.yaml", "openapi.yml", "openapi.json",
  "swagger.yaml", "swagger.yml", "swagger.json", "asyncapi.yaml", "asyncapi.yml", "asyncapi.json", "CODEOWNERS",
] as const;
const PRIORITY_PATTERNS = ["requirements*.txt", "*.csproj", "*.proto", "*.graphql", "*.graphqls", "Dockerfile.*"] as const;
const PRIORITY_EXACT = ["AGENTS.md", ".github/CODEOWNERS", "docs/CODEOWNERS"] as const;

const GLOB_META = /[*?[\]\\{}!]/;

function priorityPathspecs(rules: readonly GuidanceEvidenceRule[]): string[] {
  const specs = new Set<string>();
  for (const name of PRIORITY_NAMES) specs.add(`:(glob)**/${name}`);
  for (const pattern of PRIORITY_PATTERNS) specs.add(`:(glob)**/${pattern}`);
  for (const exact of PRIORITY_EXACT) specs.add(`:(literal)${exact}`);
  for (const rule of rules) {
    for (const file of rule.files) {
      if (file.includes("/")) specs.add(`:(literal)${file}`);
      else if (!GLOB_META.test(file)) specs.add(`:(glob)**/${file}`);
    }
  }
  return [...specs].sort();
}

function gitEnv(literalPathspecs: boolean): NodeJS.ProcessEnv {
  // PATH is left to the executable locator, which supplies its own snapshot.
  const { PATH: _path, ...rest } = offlineGitEnv(process.env);
  for (const name of ["GIT_NOGLOB_PATHSPECS", "GIT_GLOB_PATHSPECS", "GIT_ICASE_PATHSPECS"]) delete rest[name];
  return { ...rest, GIT_LITERAL_PATHSPECS: literalPathspecs ? "1" : "0", GIT_OPTIONAL_LOCKS: "0" };
}

/** Settings that stop a repository's own configuration from running anything during a read. */
const SAFE_GIT_ARGS = ["-c", "core.fsmonitor=false", "-c", "core.quotepath=off", "--no-optional-locks"] as const;

type Page =
  | { ok: true; entries: InventoryEntry[]; cut: "path-limit" | "byte-limit" | null }
  | { ok: false; reason: InventoryReason };

/** `git ls-files -s -z` records: `<mode> <oid> <stage>\t<path>`, split on NUL. A last partial record is dropped. */
function parseRecords(raw: string, overflowed: boolean): InventoryEntry[] {
  const records = raw.split("\0");
  // Output cut at the byte bound ends inside a record, or just after a complete one.
  if (overflowed || records[records.length - 1] !== "") records.pop();
  const entries: InventoryEntry[] = [];
  for (const record of records) {
    const match = /^(\d{6}) [0-9a-f]{40,64} \d\t([\s\S]+)$/.exec(record);
    if (!match) continue;
    // Read as Latin-1 to keep the bytes; a name that is not UTF-8 decodes with U+FFFD and is filtered later.
    entries.push({ mode: match[1]!, path: Buffer.from(match[2]!, "latin1").toString("utf8") });
  }
  return entries;
}

export interface InventoryOptions {
  root: string;
  rules: readonly GuidanceEvidenceRule[];
  signal: AbortSignal;
  run?: Run;
  /** Milliseconds left, or null for no limit. */
  remainingMs: () => number | null;
  /** Why a stopped signal stopped: a deadline, or a caller. */
  stoppedReason: () => "timeout" | "stopped";
}

async function listPage(
  options: InventoryOptions,
  args: readonly string[],
  maxBytes: number,
  literalPathspecs: boolean,
): Promise<Page> {
  const run = options.run ?? defaultRun;
  const remaining = options.remainingMs();
  if (options.signal.aborted || (remaining !== null && remaining <= 0)) return { ok: false, reason: options.stoppedReason() };
  let result: Awaited<ReturnType<Run>>;
  try {
    result = await run("git", [...OFFLINE_GIT_ARGS, ...SAFE_GIT_ARGS, "-C", options.root, ...args], {
      timeoutMs: remaining === null ? GIT_CALL_TIMEOUT_MS : Math.max(1, Math.min(GIT_CALL_TIMEOUT_MS, remaining)),
      maxBuffer: maxBytes,
      stdoutEncoding: "latin1",
      env: gitEnv(literalPathspecs),
      signal: options.signal,
    });
  } catch {
    return { ok: false, reason: "git-unavailable" };
  }
  if (options.signal.aborted) return { ok: false, reason: options.stoppedReason() };
  if (result.timedOut) return { ok: false, reason: "timeout" };
  if (result.overflowed) return { ok: true, entries: parseRecords(result.stdout, true), cut: "byte-limit" };
  // No process at all is how `run` reports a git that is missing or refused to start.
  if (result.childPid === null || result.outcomeUnknown || result.code === null) return { ok: false, reason: "git-unavailable" };
  if (result.code !== 0) return { ok: false, reason: "not-a-checkout" };
  return { ok: true, entries: parseRecords(result.stdout, false), cut: null };
}

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * The tracked entries of the work tree at `options.root`. A priority query for the files that
 * must be found whatever the listing order comes first, so they are proven tracked and cannot be
 * starved by the bound on the full listing. Entries merge by path; a path with several index
 * stages (an unresolved merge) counts once.
 */
export async function listTrackedInventory(options: InventoryOptions): Promise<Inventory> {
  const merged = new Map<string, InventoryEntry>();
  const add = (entries: readonly InventoryEntry[]): void => {
    for (const entry of entries) if (!merged.has(entry.path)) merged.set(entry.path, entry);
  };
  const sorted = (): InventoryEntry[] => [...merged.values()].sort((a, b) => compareCodeUnits(a.path, b.path));

  const priority = await listPage(options, ["ls-files", "-s", "-z", "--", ...priorityPathspecs(options.rules)], PRIORITY_QUERY_BYTES, false);
  if (!priority.ok) return { status: "unavailable", reason: priority.reason, entries: [] };
  add(priority.entries);
  const priorityCut = priority.cut;

  const listing = await listPage(options, ["ls-files", "-s", "-z"], GUIDANCE_LIMITS.inventoryBytes, true);
  if (!listing.ok) return { status: "partial", reason: listing.reason, entries: sorted() };

  let reason: InventoryReason | null = listing.cut;
  const limit = GUIDANCE_LIMITS.inventoryPaths;
  const seen = new Set<string>();
  const kept: InventoryEntry[] = [];
  for (const entry of listing.entries) {
    if (seen.has(entry.path)) continue;
    if (seen.size >= limit) { reason = "path-limit"; break; }
    seen.add(entry.path);
    kept.push(entry);
  }
  add(kept);
  reason ??= priorityCut;
  return reason ? { status: "partial", reason, entries: sorted() } : { status: "complete", entries: sorted() };
}
