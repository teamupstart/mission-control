// Repository standing instructions - the operator's own words, held on THIS machine, sent
// to every session Mission Control opens into a given checkout.
//
// The gap this fills is the intersection nothing else covered: a rule that is specific to
// one repository AND specific to one operator's machine. `AGENTS.md` is per-repository and
// committed, so it reaches every teammate; Foreman's instructions are machine-local but
// global and never reach a session at all.
//
// Browser-safe, and deliberately so: the matching rule has exactly one implementation, and
// a settings panel that wanted to preview a match reads the same function the launch does
// rather than reimplementing longest-path-match in the browser.

import type { TaskKind } from "./types.ts";

/** Why a repository's task skill file was not added to a first prompt (spec 7.15). Append-only. */
export type RepoTaskSkillSkipReason =
  | "outside-worktree"
  | "not-a-regular-file"
  | "too-large"
  | "unreadable"
  | "empty";

/**
 * A stored record is read back tolerantly (a newer build may have written a kind or a skip
 * reason this build does not know), so `kind` and `reason` admit any string. The known
 * literals stay in the union for autocomplete and for the resolver that writes them, but an
 * exhaustive switch over either field must keep a default: the type no longer promises a
 * value the parser does not check.
 */
export interface RepoTaskSkillIncluded {
  repo: string;
  kind: TaskKind | (string & {});
  path: string;
  bytes: number;
  truncated: boolean;
}

export interface RepoTaskSkillSkipped {
  repo: string;
  kind: TaskKind | (string & {});
  path: string;
  reason: RepoTaskSkillSkipReason | (string & {});
}

/**
 * What one launch did with repository task skills. Stored in
 * session_standing_instructions.repo_task_skills and returned as repoTaskSkills by
 * GET /api/sessions/:id/standing-instructions.
 */
export interface RepoTaskSkillRecord {
  included: RepoTaskSkillIncluded[];
  skipped: RepoTaskSkillSkipped[];
}

/**
 * What GET /api/sessions/:id/standing-instructions returns: the delivery, plus the repository
 * task skill launch record when the launch included or skipped one.
 */
export interface StandingInstructionsResponse extends StandingInstructionsDelivery {
  repoTaskSkills?: RepoTaskSkillRecord;
}

/** Semantic ceiling for one repository's block, and for the machine-wide default. */
export const STANDING_INSTRUCTIONS_MAX_LENGTH = 8_000;

/** How many repository keys one operator may configure. */
export const STANDING_INSTRUCTIONS_MAX_REPOSITORIES = 200;

/** Longest key we will store, matching the path bound the rest of the app uses. */
export const STANDING_INSTRUCTIONS_MAX_KEY_LENGTH = 4_096;

/**
 * WHICH channel carried the text to an agent.
 *
 * A persisted, APPEND-ONLY vocabulary: it is written into
 * `session_standing_instructions.mechanism` at launch and read back by exact value for the
 * life of that row. Rename one and every historical row becomes unreadable.
 *
 * The values name a harness · runtime channel rather than a harness, because that is what
 * the fact is: the same text is a system-prompt append on `claude · terminal`, a
 * `systemPrompt.append` on `claude · sdk`, developer instructions on `codex · sdk`, and
 * a system-prompt append on `pi · terminal`, and turn-one prose on `codex · terminal`.
 */
export const STANDING_INSTRUCTIONS_MECHANISMS = [
  /** Nothing applies to this checkout, so nothing is carried. */
  "none",
  /** Composed into turn one, above the intent. The pairs with no out-of-band channel. */
  "prompt-prefix",
  /** `claude --append-system-prompt <value>`, one flag carrying one composed value. */
  "claude-append-system-prompt",
  /** The Agent SDK's `systemPrompt: { type: "preset", preset: "claude_code", append }`. */
  "claude-sdk-system-prompt-append",
  /** Codex app-server `thread/start` `developerInstructions`. */
  "codex-developer-instructions",
  /** Pi system prompt appendix, delivered by the terminal extension or the SDK resource loader. */
  "pi-append-system-prompt",
  /**
   * Gemini CLI's global memory file in a launch's private `GEMINI_CLI_HOME` overlay. Retired: Gemini
   * sessions run on the Antigravity CLI now. Kept because the list is append-only and stored
   * session rows may still name it.
   */
  "gemini-home-memory",
  /** The Antigravity CLI's `session/new` `_meta.antigravity.systemPrompt.append`. */
  "agy-system-prompt-append",
] as const;
export type StandingInstructionsMechanism = (typeof STANDING_INSTRUCTIONS_MECHANISMS)[number];

/** The stored document: repository instructions and a separate resident-only block. */
export interface StandingInstructionsConfig {
  default: string;
  residents: string;
  repositories: Record<string, string>;
}

/** One repository's effective answer. The pure function's return, not the wire's. */
export interface ResolvedStandingInstructions {
  /** Nonempty contributions in delivery order. Composition owns their formatting. */
  parts: { source: "default" | "repository"; text: string }[];
  /** Which key contributed repository text, or null when only the default applies. */
  matchedKey: string | null;
  source: "repository" | "default" | "none";
}

/** One entry of provenance: the checkout that was matched, and the key that matched it. */
export interface StandingInstructionsSource {
  repoPath: string;
  matchedKey: string | null;
}

/**
 * What a session gets, composed.
 *
 * Returned by the resolved route for a launch that has not happened, and stored verbatim by
 * the launch snapshot for one that has - deliberately ONE type, so "what will be sent" and
 * "what was sent" render through the same component and cannot drift into two answers.
 */
export interface StandingInstructionsDelivery {
  /** The composed block exactly as it would be, or was, delivered. "" when nothing applies. */
  text: string;
  /** The channel that carries it for this harness · runtime pair. */
  mechanism: StandingInstructionsMechanism;
  /** One entry per contributing repository, in the launch manifest's order. */
  sources: StandingInstructionsSource[];
}

/** Drop a single trailing "/" (keeping bare "/") so "/repo/" and "/repo" compare equal. */
function stripTrailingSlash(p: string): string {
  return p.length > 1 && p.endsWith("/") ? p.slice(0, -1) : p;
}

/**
 * Whether `repoPath` sits at, or inside, the stored key `root`.
 *
 * The BOUNDARY rule `src/shared/allowlist.ts` already defines for consent, applied to the
 * same question here rather than written a second time: `/repo-backup` must never match a
 * key of `/repo`, and a `startsWith` alone says it does.
 */
function withinKey(repoPath: string, root: string): boolean {
  const dir = stripTrailingSlash(repoPath);
  const r = stripTrailingSlash(root);
  return dir === r || dir.startsWith(`${r}/`);
}

/**
 * The effective standing instructions for one checkout.
 *
 * `repoPath`, not `repoRoot`, and the name is load-bearing. The argument is the CANONICAL
 * REPO-ROOTED PATH of the checkout being matched, which is a repository root only when the
 * operator named one. A session in `~/ws/mono/packages/api` has to be matched as
 * `~/ws/mono/packages/api`; hand this its repository root instead and `~/ws/mono` is the
 * only key that can ever match, which makes the longest-match rule below decorative. Every
 * caller gets the argument from `resolveRepoPath(cwd).path`.
 *
 * The default always comes first. The longest matching key selects the repository text
 * to append, so a monorepo package's addition takes the place of its parent's addition.
 * An empty matching entry adds nothing and still keeps the default. It remains distinct
 * from an absent key: removing it may reveal a shorter matching repository key.
 */
export function resolveStandingInstructions(
  config: Pick<StandingInstructionsConfig, "default" | "repositories">,
  repoPath: string | null,
): ResolvedStandingInstructions {
  const fallback = (): ResolvedStandingInstructions =>
    config.default.length > 0
      ? { parts: [{ source: "default", text: config.default }], matchedKey: null, source: "default" }
      : { parts: [], matchedKey: null, source: "none" };

  if (!repoPath) return fallback();

  let best: string | null = null;
  for (const key of Object.keys(config.repositories)) {
    if (!withinKey(repoPath, key)) continue;
    if (best === null || stripTrailingSlash(key).length > stripTrailingSlash(best).length) {
      best = key;
    }
  }
  if (best === null) return fallback();

  const addition = config.repositories[best] ?? "";
  if (!addition) return fallback();
  const { parts } = fallback();
  parts.push({ source: "repository", text: addition });
  return { parts, matchedKey: best, source: "repository" };
}
