// Repository clone: the one way a GitHub repository arrives on this machine through Mission
// Control. The daemon resolves `owner/name` with the operator's `gh`, clones it into the clone
// folder, indexes it and applies only the trust the operator chose, as a visible job that can be
// cancelled or retried. Every surface (the first-run card, the Repo field, the GitHub group in the
// picker, `mctl clone`) is a client of the routes these types describe; none clones or trusts on
// its own. Browser-safe: no `node:` imports. Later phases add fields here and never rename one.
// See `docs/configuration.md#clone-repositories-from-github-preview`.
import { z } from "zod";

/**
 * What trust a clone asks for. `none` indexes the clone and grants nothing; `repository` gives
 * the one checkout the Add repositories set (Foreman, Workflows, GitHub Inspector); `folder`
 * trusts the clone folder, which covers every repository inside it. Never YOLO merges.
 * A caller `sessionControlCallerRefusal` identifies as an agent or a CLI may ask for `none` only.
 */
export const REPO_CLONE_TRUSTS = ["none", "repository", "folder"] as const;
export type RepoCloneTrust = (typeof REPO_CLONE_TRUSTS)[number];

/** Where a clone lands when its default name is taken by another repository. */
export const REPO_CLONE_LAYOUTS = ["name", "owner-name"] as const;
export type RepoCloneLayout = (typeof REPO_CLONE_LAYOUTS)[number];

const ReferenceSchema = z.string().trim().min(1, "Name a GitHub repository as owner/name.").max(500);
/**
 * A client-chosen id for one start request. It lets a client that never received the answer find
 * the job its request made, or cancel it before it exists, without guessing from the job list.
 */
export const REPO_CLONE_REQUEST_ID_PATTERN = /^[A-Za-z0-9._-]{8,100}$/;
export const RepoCloneRequestIdSchema = z.string().regex(REPO_CLONE_REQUEST_ID_PATTERN, "A request id is 8 to 100 letters, digits, dots, dashes or underscores.");

const DirectorySchema = z.string().trim().min(1, "Name a folder.").max(4096);

/**
 * `POST /api/repos/clone/resolve`: the repository as typed or pasted (parsed by
 * `parseGitHubRepositoryReference`, which refuses anything but github.com), and optionally the
 * clone folder to judge the destination against instead of the saved one.
 */
export const RepoCloneResolveSchema = z.strictObject({
  repository: ReferenceSchema,
  directory: DirectorySchema.optional(),
});
export type RepoCloneResolve = z.infer<typeof RepoCloneResolveSchema>;

/**
 * `POST /api/repos/clone`: start a clone, or join the one already running for the same
 * `owner/name`. `directory` defaults to the saved folder, else the suggestion; an operator start
 * that names the unsaved suggestion saves it (the first confirmation). `layout` `owner-name`
 * takes the `<owner>-<name>` folder a collision offers. `trust` defaults to `none`.
 */
export const RepoCloneStartSchema = z.strictObject({
  repository: ReferenceSchema,
  directory: DirectorySchema.optional(),
  layout: z.enum(REPO_CLONE_LAYOUTS).default("name"),
  trust: z.enum(REPO_CLONE_TRUSTS).default("none"),
  /** Optional. Starting twice with the same id answers the job the first start made. */
  requestId: RepoCloneRequestIdSchema.optional(),
});
export type RepoCloneStart = z.input<typeof RepoCloneStartSchema>;

/** `PUT /api/repos/clone/config`: the clone folder, as typed; the daemon expands `~`. */
export const RepoCloneConfigPutSchema = z.strictObject({ directory: DirectorySchema });
export type RepoCloneConfigPut = z.infer<typeof RepoCloneConfigPutSchema>;

/** The stored setting (`repoClone.directory`): absolute, or empty until the operator confirms one. */
export const RepoCloneConfigSchema = z.object({
  directory: z.string().max(4096).prefault(""),
});
export type RepoCloneConfig = z.infer<typeof RepoCloneConfigSchema>;

export const CLONE_DIRECTORY_SUGGESTION_SOURCES = ["most-checkouts", "first-default", "fallback"] as const;
export interface CloneDirectorySuggestion {
  /** An absolute folder; it may not exist yet (it is created on the first clone). */
  path: string;
  source: (typeof CLONE_DIRECTORY_SUGGESTION_SOURCES)[number];
}

/** What `GET` and `PUT /api/repos/clone/config` answer. */
export interface RepoCloneConfigView {
  /** The folder clones land in now: the saved one, else the suggestion's path. */
  directory: string;
  /** `saved` once the operator has confirmed a folder; `suggested` until then. */
  source: "saved" | "suggested";
  suggested: CloneDirectorySuggestion;
  /** `environment` while `MISSION_WORKSPACE_DIRS` manages the index, which refuses every clone. */
  indexManagedBy: "environment" | null;
}

export const REPO_CLONE_ERROR_CODES = [
  "unparseable",
  "gh-missing",
  "gh-outdated",
  "gh-auth",
  "not-found",
  "sso",
  "directory",
  "index-managed",
  "index-full",
  "collision",
  "trust-folders-off",
  "cancelled",
  "network",
  "disk-full",
  "timeout",
  // An indexed checkout's git origin could not be read, so whether this repository is already on
  // the machine is unknown. Never treated as "not there": that would clone a duplicate.
  "origin-unread",
  "unknown",
] as const;
export type RepoCloneErrorCode = (typeof REPO_CLONE_ERROR_CODES)[number];

/** A refusal or a failure, in a sentence safe to show beside the control that caused it. */
export interface RepoCloneError {
  code: RepoCloneErrorCode;
  message: string;
  /** gh's SAML SSO authorize link, for `sso`. */
  authorizeUrl?: string;
}

export interface RepoCloneDestination {
  /** The clone folder this destination was judged under. */
  directory: string;
  /** Where the repository would land: `<directory>/<name>`, or `<owner>-<name>` when asked. */
  path: string;
  /**
   * `same-repository`: the folder already holds this repository (it is used, not cloned over).
   * `other`: it holds something else, which is never overwritten or merged into.
   */
  collision: null | "same-repository" | "other";
  /** The `<directory>/<owner>-<name>` folder to offer on a collision, when it is free. */
  alternative: string | null;
}

/** `POST /api/repos/clone/resolve`: what `gh repo view` proved, and where it would land. */
export interface RepoCloneResolution {
  owner: string;
  name: string;
  visibility: "public" | "private" | "internal";
  isFork: boolean;
  /** `owner/name` of the fork's parent. */
  parent: string | null;
  archived: boolean;
  diskUsageKb: number;
  defaultBranch: string | null;
  viewerPermission: string | null;
  /** The owner is the signed-in account or one of its organizations. */
  ownedByViewer: boolean;
  /** The checkout this repository already has in the index, when it has one. */
  onDisk: { path: string } | null;
  destination: RepoCloneDestination;
}

export const REPO_CLONE_STATES = [
  "queued",
  "resolving",
  "cloning",
  "finishing",
  "done",
  "failed",
  "cancelled",
  "interrupted",
] as const;
export type RepoCloneState = (typeof REPO_CLONE_STATES)[number];

/** States a job leaves only by being replaced by a new one (Retry starts a new job). */
export const REPO_CLONE_TERMINAL_STATES: readonly RepoCloneState[] = ["done", "failed", "cancelled", "interrupted"];

export const REPO_CLONE_AGENT_CONFIG_KINDS = [
  "claude-settings",
  "claude-local-settings",
  "mcp-config",
  "agents-md",
  "claude-md",
  "codex-config",
] as const;
export type RepoCloneAgentConfigKind = (typeof REPO_CLONE_AGENT_CONFIG_KINDS)[number];

/**
 * One file or folder the fresh clone carries that configures the first agent dispatched into it.
 * A fresh clone has no session, so the notice names the absolute `path`.
 */
export interface RepoCloneAgentConfig {
  kind: RepoCloneAgentConfigKind;
  /** Repository-relative, as a person writes it: `.claude/settings.json`. */
  label: string;
  path: string;
  /**
   * For `claude-settings` and `claude-local-settings`: the file defines `hooks`, which run shell
   * commands on the first dispatch. True for a symlink, whose target is never read here.
   */
  definesHooks: boolean;
  /** The entry, or a folder above it, is a symlink. It is listed and never followed. */
  symlink: boolean;

}

/** One clone, from the request to its end. In memory: the last 20 finished jobs are kept. */
export interface RepoCloneJob {
  id: string;
  owner: string;
  name: string;
  /** The clone folder the job was started under. */
  directory: string;
  /** Where the repository lands (or landed). */
  destination: string;
  state: RepoCloneState;
  /** 0 to 100, from git's own `Receiving objects` and `Resolving deltas` lines; null before any. */
  percent: number | null;
  /** What the job is doing, in words: `Receiving objects`, `Resolving deltas`. */
  phaseText: string;
  /** The trust the operator asked for. */
  trust: RepoCloneTrust;
  /** Whether the clone is covered by all three grants now, by this job or by a folder already trusted. */
  trusted: boolean;
  /** Why asked-for trust was not applied, when the clone landed but the grant was refused. */
  trustError: string | null;
  error: RepoCloneError | null;
  /** What the clone configures, listed on success (guard rail G6). */
  agentConfig: RepoCloneAgentConfig[];
  /** The request ids of every start that made this job or joined it, so a client can tell its own job in the list. */
  requestIds: string[];
  startedAt: number;
  endedAt: number | null;
}

/** `GET /api/repos/clones`: active jobs first, then the last finished ones, newest first. */
export interface RepoClonesView {
  jobs: RepoCloneJob[];
}

/**
 * What `POST /api/repos/clone/requests/:requestId/cancel` answers. `job` is the job that request made
 * (or joined), as it stood when the route returned. With no such job yet, the id is remembered for a
 * while and a start that arrives with it is refused (`cancelled`): `marked` is then true.
 */
export interface RepoCloneRequestCancelled {
  job: RepoCloneJob | null;
  cancelled: boolean;
  marked: boolean;
}

/** What `POST /api/repos/clone` answers: the job, and whether it joined one already running. */
export interface RepoCloneStarted {
  job: RepoCloneJob;
  joined: boolean;
}

/** Fewest characters of a name before the picker asks GitHub to search for it. */
export const GITHUB_SEARCH_MIN_CHARS = 2;
/** Rows the picker's GitHub group draws; the daemon returns more, and the group says "keep typing to narrow". */
export const GITHUB_GROUP_ROWS = 8;

/**
 * One repository in the picker's GitHub group. `onDisk` is the checkout among the indexed ones
 * whose folder is named for the repository and whose git origin is it (a folder-name comparison
 * only, never a pass over the index); null means "not found there", and a pick is still resolved
 * in full by the Repo field's clone row.
 */
export interface GitHubRepositoryRow {
  owner: string;
  name: string;
  visibility: "public" | "private" | "internal";
  isFork: boolean;
  archived: boolean;
  /** ISO time of the last push, or null when GitHub has none. */
  pushedAt: string | null;
  diskUsageKb: number;
  onDisk: { path: string } | null;
}

/** An organization whose repositories the signed-in token may not read until it is authorized for SAML SSO. */
export interface GitHubSsoNote {
  org: string | null;
  authorizeUrl: string | null;
}

/**
 * `GET /api/github/repositories`: the signed-in account's most recently pushed repositories
 * (`mode: "recent"`, no `q`), or a scoped name search (`mode: "search"`). Small and capped by
 * design: the daemon never lists everything an account can see.
 */
export interface GitHubRepositoriesView {
  /** The signed-in account, for "signed in as <login>". */
  login: string;
  mode: "recent" | "search";
  /** The normalized search text, for `search`. */
  query: string | null;
  repositories: GitHubRepositoryRow[];
  /** GitHub holds more than these rows (a search matched more than it returned, or the recent list is full). */
  hasMore: boolean;
  /** Set while GitHub's rate-limit budget is nearly spent: no call is made until `until` (ISO time). */
  paused: { until: string } | null;
  /** Organizations that withheld repositories until the token is authorized for them. */
  sso: GitHubSsoNote[];
  /**
   * Owners (the account's organizations) a search did not cover, because they do not fit in three
   * search strings; typing `owner/name` searches one of them. Zero for the recent list.
   */
  omittedOwners: number;
}

function parentOf(path: string): string {
  const trimmed = path.length > 1 ? path.replace(/\/+$/, "") : path;
  const cut = trimmed.lastIndexOf("/");
  return cut <= 0 ? "/" : trimmed.slice(0, cut);
}

function segments(path: string): number {
  return path.split("/").filter(Boolean).length;
}

function atOrAbove(path: string, home: string): boolean {
  const base = path.replace(/\/+$/, "");
  return base === "" || base === home.replace(/\/+$/, "") || `${home.replace(/\/+$/, "")}/`.startsWith(`${base}/`);
}

/**
 * The folder to suggest for clones, pure so the daemon and its tests agree (D3).
 *
 * With indexed repositories: the folder that directly holds the most checkouts, counted by the
 * parent of each repository root - `~/workspace/upstart` rather than `~/workspace`. A parent at or
 * above `home` is skipped. Ties go to the shallower folder, then to the name. With none: the first
 * default indexed directory that exists (`existingDefaults`, absolute and already filtered to what
 * exists, in `DEFAULT_INDEXED_DIRECTORIES` order, `src/shared/repo-index.ts`), else `<home>/code`.
 */
export function suggestCloneDirectory(input: {
  repos: readonly string[];
  existingDefaults: readonly string[];
  home: string;
}): CloneDirectorySuggestion {
  const counts = new Map<string, number>();
  for (const repo of input.repos) {
    const parent = parentOf(repo);
    if (atOrAbove(parent, input.home)) continue;
    counts.set(parent, (counts.get(parent) ?? 0) + 1);
  }
  const best = [...counts.entries()].sort(
    ([pathA, countA], [pathB, countB]) =>
      countB - countA || segments(pathA) - segments(pathB) || (pathA < pathB ? -1 : pathA > pathB ? 1 : 0),
  )[0];
  if (best) return { path: best[0], source: "most-checkouts" };
  const first = input.existingDefaults[0];
  if (first) return { path: first, source: "first-default" };
  return { path: `${input.home.replace(/\/+$/, "")}/code`, source: "fallback" };
}
