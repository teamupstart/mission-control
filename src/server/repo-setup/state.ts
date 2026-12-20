import { basename, resolve } from "node:path";
import {
  REPO_SETUP_QUIET_MS,
  repoSetupCopy,
  type RepoSetupCheck,
  type RepoSetupHiddenReason,
  type RepoSetupNeverList,
  type RepoSetupRegistrationBlock,
  type RepoSetupView,
} from "@shared/repo-setup.ts";
import { TERMINAL_TASK_STATUSES } from "@shared/task-status.ts";
import type { Task } from "@shared/types.ts";
import { getTask, openDb, pullRequestKey, unmergedPrUrlsForTask } from "../db.ts";
import { checkRepositorySetup, type RepositorySetupCheckOptions } from "../shaping/builtin/repository-files.ts";
import { mainRepoRoot, mainRepoRootAsync, type GitLookupOptions } from "../util/git.ts";

/**
 * Per-repository setup state (`docs/repo-setup.md`, schema 171): the stored Not now and Never, the
 * record of every setup task Mission Control filed, and the one view both surfaces draw.
 *
 * Every row is keyed by the main checkout root (`mainRepoRoot`), so every worktree of one
 * repository shares one dismissal. The view reads local state only, never the network.
 */

/** The key a repository's rows are stored under: its main checkout, or the path itself outside one. */
export function repoSetupKey(repoRoot: string): string {
  return mainRepoRoot(repoRoot) ?? resolve(repoRoot);
}

/** What the surfaces call a repository: its main checkout's directory name. */
export function repoSetupName(repoRoot: string): string {
  return resolveRepoSetupRepo(repoRoot).name;
}

/**
 * A repository resolved once: its key (`repoSetupKey`), name and path. A request resolves it once,
 * with `resolveRepoSetupRepoAsync`, and hands this down instead of a path. The synchronous
 * `repoSetupKey` and `resolveRepoSetupRepo` give the same answer but block the event loop while they
 * read (and, for a config Git must parse, while a git child runs), so nothing under a deadline uses
 * them.
 */
export interface RepoSetupRepo {
  /** The stored key: the main checkout, or the path itself outside one. Rows and events use it. */
  key: string;
  name: string;
  /**
   * The checkout the request named, which the setup check reads. It can differ from `key`: for a
   * worktree of a bare repository, `key` is the bare directory, which is no checkout at all.
   */
  path: string;
}

/** A repository as a path, or already resolved. Every function here takes either. */
export type RepoSetupRef = string | RepoSetupRepo;

export function resolveRepoSetupRepo(ref: RepoSetupRef): RepoSetupRepo {
  if (typeof ref !== "string") return ref;
  const key = repoSetupKey(ref);
  return { key, name: basename(key) || key, path: ref };
}

/**
 * `resolveRepoSetupRepo` without blocking the event loop: the main checkout comes from
 * `mainRepoRootAsync`, whose reads are asynchronous and whose one git fallback `signal` stops.
 */
export async function resolveRepoSetupRepoAsync(ref: RepoSetupRef, options: GitLookupOptions = {}): Promise<RepoSetupRepo> {
  if (typeof ref !== "string") return ref;
  const key = (await mainRepoRootAsync(ref, options)) ?? resolve(ref);
  return { key, name: basename(key) || key, path: ref };
}

function keyOf(ref: RepoSetupRef): string {
  return typeof ref === "string" ? repoSetupKey(ref) : ref.key;
}

export interface RepoSetupPromptRow {
  repoRoot: string;
  quietUntil: number | null;
  neverAt: number | null;
  updatedAt: number;
}

interface PromptDbRow {
  repo_root: string;
  quiet_until: number | null;
  never_at: number | null;
  updated_at: number;
}

function promptRow(row: PromptDbRow): RepoSetupPromptRow {
  return {
    repoRoot: row.repo_root,
    quietUntil: row.quiet_until === null ? null : Number(row.quiet_until),
    neverAt: row.never_at === null ? null : Number(row.never_at),
    updatedAt: Number(row.updated_at),
  };
}

/** The stored choices for a repository, or null when none was ever made. */
export function readRepoSetupPrompt(repo: RepoSetupRef): RepoSetupPromptRow | null {
  const row = openDb()
    .prepare("SELECT repo_root, quiet_until, never_at, updated_at FROM repo_setup_prompts WHERE repo_root = ?")
    .get(keyOf(repo)) as PromptDbRow | undefined;
  return row ? promptRow(row) : null;
}

/** The choices this module records. `start` files a task instead and changes neither field. */
export type RepoSetupRecordedChoice = "later" | "never" | "reset";

/**
 * Record a choice, by the plan's rule:
 *
 * - `later` starts a 7-day quiet period only when none is running; a repeated Not now keeps the
 *   first `quiet_until`.
 * - `never` sets `never_at` only when it is null; a repeated Never keeps the first.
 * - `reset` (Ask again) clears both.
 *
 * A different choice adds its own field and leaves the other: Not now after Never keeps Never.
 */
export function recordRepoSetupChoice(repo: RepoSetupRef, choice: RepoSetupRecordedChoice, now = Date.now()): RepoSetupPromptRow {
  const key = keyOf(repo);
  const db = openDb();
  const quietUntil = now + REPO_SETUP_QUIET_MS;
  if (choice === "later") {
    db.prepare(
      `INSERT INTO repo_setup_prompts (repo_root, quiet_until, never_at, updated_at) VALUES (?, ?, NULL, ?)
         ON CONFLICT(repo_root) DO UPDATE SET
           quiet_until = CASE WHEN quiet_until IS NOT NULL AND quiet_until > ? THEN quiet_until ELSE excluded.quiet_until END,
           updated_at = excluded.updated_at`,
    ).run(key, quietUntil, now, now);
  } else if (choice === "never") {
    db.prepare(
      `INSERT INTO repo_setup_prompts (repo_root, quiet_until, never_at, updated_at) VALUES (?, NULL, ?, ?)
         ON CONFLICT(repo_root) DO UPDATE SET
           never_at = COALESCE(never_at, excluded.never_at),
           updated_at = excluded.updated_at`,
    ).run(key, now, now);
  } else {
    db.prepare(
      `INSERT INTO repo_setup_prompts (repo_root, quiet_until, never_at, updated_at) VALUES (?, NULL, NULL, ?)
         ON CONFLICT(repo_root) DO UPDATE SET quiet_until = NULL, never_at = NULL, updated_at = excluded.updated_at`,
    ).run(key, now);
  }
  return readRepoSetupPrompt({ key, name: basename(key) || key, path: key })!;
}

/** Every repository marked Never, newest first, for the Settings list. */
export function listRepoSetupNever(): RepoSetupNeverList {
  const rows = openDb()
    .prepare("SELECT repo_root, never_at FROM repo_setup_prompts WHERE never_at IS NOT NULL ORDER BY never_at DESC, repo_root")
    .all() as Array<{ repo_root: string; never_at: number }>;
  return {
    repos: rows.map((row) => ({ repoRoot: row.repo_root, repoName: basename(row.repo_root) || row.repo_root, neverAt: Number(row.never_at) })),
  };
}

/* ----------------------------------------------------------- the setup task record */

/**
 * Whether a task is a setup task: it has a `repo_setup_tasks` row, whatever its status and however
 * many setup tasks its repository has had since. The row outlives the task, so a removed setup task
 * is still one. The task label plays no part, since an operator can edit labels.
 */
export function isRepoSetupTask(taskId: string): boolean {
  return openDb().prepare("SELECT 1 FROM repo_setup_tasks WHERE task_id = ?").get(taskId) !== undefined;
}

/** The repository a setup task was filed for (its row's `repo_root`), or null for any other task. */
export function repoSetupTaskRepoKey(taskId: string): string | null {
  const row = openDb().prepare("SELECT repo_root FROM repo_setup_tasks WHERE task_id = ?").get(taskId) as { repo_root: string } | undefined;
  return row?.repo_root ?? null;
}

/**
 * The merge commit of every merged pull request recorded for a task, current and historical
 * bindings both, or null for a merge GitHub reported without one.
 */
export function repoSetupMergeCommits(taskId: string): Array<string | null> {
  const rows = openDb().prepare(
    `SELECT merge_commit_sha FROM task_work_episode_bindings WHERE task_id = ? AND pr_url IS NOT NULL AND merged_at IS NOT NULL
     UNION ALL
     SELECT merge_commit_sha FROM historical_task_work_episode_bindings WHERE task_id = ? AND pr_url IS NOT NULL AND merged_at IS NOT NULL`,
  ).all(taskId, taskId) as Array<{ merge_commit_sha: string | null }>;
  return [...new Set(rows.map((row) => row.merge_commit_sha ?? null))];
}

/** Every recorded setup task id for a repository, newest first. */
function repoSetupTaskIds(key: string): string[] {
  const rows = openDb()
    .prepare("SELECT task_id FROM repo_setup_tasks WHERE repo_root = ? ORDER BY filed_at DESC, rowid DESC")
    .all(key) as Array<{ task_id: string }>;
  return rows.map((row) => row.task_id);
}

export interface PreviousSetupRun {
  /** The newest existing setup task for the repository that is not done, cancelled or failed. */
  openTask: Task | null;
  /** Every setup task's recorded, unmerged pull request URL, the launching task's included. */
  candidates: string[];
}

/**
 * The local record of earlier setup runs for a repository, with no network call. `launching`
 * names the setup task about to launch: its own open status does not count, while its recorded
 * pull request is still a candidate. A row whose task never existed (an unused reservation)
 * contributes neither. A candidate is never a refusal by itself: the record reads a pull request
 * closed unmerged as open, so only GitHub decides.
 */
export function openPreviousSetupRun(repo: RepoSetupRef, options: { launching?: string } = {}): PreviousSetupRun {
  const resolved = resolveRepoSetupRepo(repo);
  const candidates: string[] = [];
  const seen = new Set<string>();
  for (const taskId of repoSetupTaskIds(resolved.key)) {
    for (const url of unmergedPrUrlsForTask(taskId)) {
      // One pull request recorded under two spellings (owner case, a trailing path) is one candidate.
      const key = pullRequestKey(url);
      if (!seen.has(key)) {
        seen.add(key);
        candidates.push(url);
      }
    }
  }
  return { openTask: openSetupTask(resolved, options), candidates };
}

/**
 * The newest existing setup task for a repository that is not done, cancelled or failed, leaving
 * out `launching`, or null. One indexed query, so the view reads no more than it shows.
 */
export function openSetupTask(repo: RepoSetupRef, options: { launching?: string } = {}): Task | null {
  const row = openDb()
    .prepare(
      `SELECT r.task_id FROM repo_setup_tasks r JOIN tasks t ON t.id = r.task_id
        WHERE r.repo_root = ? AND t.id IS NOT ? AND t.status NOT IN (${TERMINAL_TASK_STATUSES.map(() => "?").join(", ")})
        ORDER BY r.filed_at DESC, r.rowid DESC LIMIT 1`,
    )
    .get(keyOf(repo), options.launching ?? null, ...TERMINAL_TASK_STATUSES) as { task_id: string } | undefined;
  return row ? getTask(row.task_id) ?? null : null;
}

/* ------------------------------------------------------------------------ the view */

export interface RepoSetupViewOptions extends RepositorySetupCheckOptions {
  /** The daemon's clock, replaceable in tests. */
  now?: number;
}

/** Why the nudge is hidden: the first that holds, in the contract's order, or null when it shows. */
function hiddenBecause(
  check: RepoSetupCheck,
  quiet: boolean,
  never: boolean,
  taskOpen: boolean,
): RepoSetupHiddenReason | null {
  if (check.state === "set-up") return "set-up";
  if (check.state === "not-applicable") return "not-applicable";
  if (check.state === "error") return "error";
  if (quiet) return "quiet";
  if (never) return "never";
  if (taskOpen) return "task-open";
  return null;
}

/** Fold the stored state into a check's answer. Pure, so the order is tested on its own. */
export function foldRepoSetupView(
  repo: RepoSetupRepo,
  check: RepoSetupCheck,
  prompt: RepoSetupPromptRow | null,
  previous: PreviousSetupRun,
  now: number,
): RepoSetupView {
  const quietUntil = prompt?.quietUntil != null && prompt.quietUntil > now ? prompt.quietUntil : null;
  const reason = hiddenBecause(check, quietUntil !== null, prompt?.neverAt != null, previous.openTask !== null);
  const task = previous.openTask;
  return {
    repoRoot: repo.key,
    repoName: repo.name,
    check,
    prompt: {
      show: reason === null,
      hiddenBecause: reason,
      quietUntil,
      setupTask: task ? { id: task.id, title: task.title, status: task.status } : null,
    },
  };
}

/**
 * The view for a repository: the gatherer's setup check, folded with its stored choices and any
 * open setup task. `show` is true only when the check says `needed`, no quiet period is running,
 * Never is not set, and no setup task is open.
 */
export async function repoSetupView(ref: RepoSetupRef, options: RepoSetupViewOptions = {}): Promise<RepoSetupView> {
  const { now: fixedNow, ...checkOptions } = options;
  // Resolved once for the whole view, asynchronously and under the view's signal, so a deadline
  // (`repoSetupViewWithin`) can end it; every read below takes this key.
  const repo = await resolveRepoSetupRepoAsync(ref, {
    ...(checkOptions.signal ? { signal: checkOptions.signal } : {}),
    ...(checkOptions.run ? { run: checkOptions.run } : {}),
  });
  const check = await checkRepositorySetup(repo.path, checkOptions);
  // The clock is read after the check, which can take a while, so a quiet period that ended
  // while git ran does not still hide the nudge.
  const now = fixedNow ?? Date.now();
  // The view shows only the open task; the pull request candidates are the setup task's to read.
  const previous: PreviousSetupRun = { openTask: openSetupTask(repo), candidates: [] };
  return foldRepoSetupView(repo, check, readRepoSetupPrompt(repo), previous, now);
}

/** The registration answer's `repoSetup` block for a view, or null when the nudge does not show. */
export function repoSetupRegistrationBlock(view: RepoSetupView): RepoSetupRegistrationBlock | null {
  if (!view.prompt.show || view.check.state !== "needed") return null;
  const { reasons } = view.check;
  return { repoName: view.repoName, reasons: [...reasons], line: repoSetupCopy({ repoName: view.repoName, reasons }).line };
}

/** How long registration waits for the view before it answers without the block. */
export const REPO_SETUP_REGISTRATION_BUDGET_MS = 500;

/**
 * The view within `budgetMs`, or null when it took longer or failed. The check's git calls are
 * stopped at the deadline, so nothing it started outlives the answer.
 */
export async function repoSetupViewWithin(
  repoRoot: string,
  budgetMs: number,
  options: Omit<RepoSetupViewOptions, "signal"> = {},
): Promise<RepoSetupView | null> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<null>((resolveDeadline) => {
    timer = setTimeout(() => {
      controller.abort();
      resolveDeadline(null);
    }, budgetMs);
  });
  try {
    return await Promise.race([
      repoSetupView(repoRoot, { ...options, signal: controller.signal }).catch(() => null),
      deadline,
    ]);
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}
