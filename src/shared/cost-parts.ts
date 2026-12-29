// The rules that turn a charge and a pull request into the cost dashboard's figures: which part
// of the work a charge paid for, and how large a pull request is.
//
// Pure, and in `shared`, because the daemon stores these answers and the dashboard shows them.

import type { LlmSpendRole } from "./llm-spend.ts";
import type { TaskKind } from "./types.ts";

/**
 * What a charge paid for. Every charge has exactly one part.
 *
 * APPEND-ONLY: stored in `cost_daily.part` and kept forever, long after the raw charge is gone.
 */
export const COST_PARTS = ["planning", "coding", "reviews", "foreman", "overhead", "pipelines"] as const;
export type CostPart = (typeof COST_PARTS)[number];

/** The parts that count toward cost per merged pull request until someone switches one. */
export const DEFAULT_PR_COST_PARTS: readonly CostPart[] = ["coding", "reviews", "foreman"];

/** Exhaustive, so a new spend role cannot ship without choosing its part. */
const SPEND_ROLE_PARTS: Record<LlmSpendRole, CostPart> = {
  "foreman:triage": "foreman",
  "foreman:review": "foreman",
  "foreman:verify": "foreman",
  // Choosing what to run next belongs to no pull request.
  "foreman:backlog": "overhead",
  "inspector:review": "reviews",
  "inspector:reply": "reviews",
  "pipeline:ai-conductor": "pipelines",
  "foreman:ship-recovery": "foreman",
  "workflow:persona": "reviews",
  "foreman:intent-draft": "foreman",
  "voice:form-fill": "overhead",
  "job:task-title": "overhead",
  "job:goal": "overhead",
  "job:away-digest": "overhead",
  "job:workflow-context": "overhead",
  "job:ensemble-comparison": "overhead",
  "job:voice-routing": "overhead",
  "job:worktree-cleanup-qa": "overhead",
  "job:inbox-summary": "overhead",
};

const PLANNING_TASK_KIND: TaskKind = "plan";

export function isPlanningTask(kind: string | null | undefined): boolean {
  return kind === PLANNING_TASK_KIND;
}

/**
 * The part one charge belongs to.
 *
 * `role` is null for a session's own spend. Everything spent on a planning task is planning,
 * whatever its role. A role this build does not know was written by another version, and counts
 * as overhead so it stays in the total without changing any pull request's cost.
 */
export function costPart(role: string | null, taskKind: string | null | undefined): CostPart {
  if (isPlanningTask(taskKind)) return "planning";
  if (role === null) return "coding";
  return (SPEND_ROLE_PARTS as Partial<Record<string, CostPart>>)[role] ?? "overhead";
}

/** One file of a pull request, as GitHub counts it. */
export interface PrFileLines {
  path: string;
  added: number;
  removed: number;
}

/** Lines added plus lines removed, by what kind of file they are in. */
export interface PrLineCounts {
  code: number;
  documentation: number;
  ignored: number;
}

export interface PrPathRules {
  ignored: readonly string[];
  documentation: readonly string[];
}

/**
 * Which files do not count as code. Three spellings:
 *
 * - `dist/` is a folder of that name anywhere in the path.
 * - `*.lock`, with no slash, is a file name anywhere.
 * - `docs/archive/*.svg` is a path from the repository root.
 *
 * `*` stops at a slash and `**` does not. With a slash after it, `**` is any number of
 * folders, or none. Matching ignores case.
 */
export const DEFAULT_PR_PATH_RULES: PrPathRules = {
  ignored: [
    "package-lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml", "bun.lockb", "go.sum", "packages.lock.json",
    "*.lock", "*.lockfile", "Package.resolved",
    "*.snap", "__snapshots__/",
    "*.min.js", "*.min.css", "*.map",
    "*.generated.*",
    "dist/", "build/", "vendor/", "node_modules/",
  ],
  documentation: ["*.md", "*.mdx", "*.rst", "*.adoc", "docs/"],
};

function globSource(glob: string): string {
  return glob.split(/((?<=^|\/)\*\*\/(?=.)|\*+)/)
    .map((piece) => piece === "**/" ? "(?:.*/)?" : piece.startsWith("**") ? ".*" : piece === "*" ? "[^/]*" : piece.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
    .join("");
}

/** Whether a path matches any of the patterns. See `DEFAULT_PR_PATH_RULES` for their spelling. */
export function pathMatcher(patterns: readonly string[]): (path: string) => boolean {
  const sources = patterns.flatMap((pattern) => {
    const glob = pattern.trim().replace(/^\//, "");
    if (!glob) return [];
    const folder = glob.endsWith("/");
    const anchored = glob.slice(0, -1).includes("/");
    return [`${anchored ? "^" : "(?:^|/)"}${globSource(glob)}${folder ? "" : "$"}`];
  });
  if (sources.length === 0) return () => false;
  const matcher = new RegExp(sources.join("|"), "i");
  return (path) => matcher.test(path);
}

/** Count a pull request's lines by kind. A file that is both ignored and documentation is ignored. */
export function classifyPrLines(files: readonly PrFileLines[], rules: PrPathRules = DEFAULT_PR_PATH_RULES): PrLineCounts {
  const ignored = pathMatcher(rules.ignored);
  const documentation = pathMatcher(rules.documentation);
  const counts: PrLineCounts = { code: 0, documentation: 0, ignored: 0 };
  for (const file of files) {
    const lines = file.added + file.removed;
    counts[ignored(file.path) ? "ignored" : documentation(file.path) ? "documentation" : "code"] += lines;
  }
  return counts;
}

/** How large a pull request is, by its counted code lines. Computed when read, never stored. */
export const PR_SIZE_BANDS = ["low", "medium", "high", "documentation", "unknown"] as const;
export type PrSizeBand = (typeof PR_SIZE_BANDS)[number];

/** The most lines that still count as low, and as medium. */
export interface PrSizeLimits {
  low: number;
  medium: number;
}

export const DEFAULT_PR_SIZE_LIMITS: PrSizeLimits = { low: 300, medium: 1200 };

/** `counts` is null until GitHub has said what the pull request changed, which is not "small". */
export function prSizeBand(
  counts: Pick<PrLineCounts, "code" | "documentation"> | null,
  limits: PrSizeLimits = DEFAULT_PR_SIZE_LIMITS,
): PrSizeBand {
  if (!counts) return "unknown";
  if (counts.code === 0 && counts.documentation > 0) return "documentation";
  if (counts.code <= limits.low) return "low";
  return counts.code <= limits.medium ? "medium" : "high";
}
