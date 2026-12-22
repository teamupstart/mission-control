import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { after, beforeEach, test } from "node:test";
import { tempDir } from "./temp-root.mjs";
import { FIXTURE_GIT_ENV } from "./helpers/fixture-git-env.ts";
import { mkTask } from "./helpers/session-fixture.ts";
import type { Task } from "../src/shared/types.ts";
import type { PreviousSetupRun, RepoSetupPromptRow } from "../src/server/repo-setup/state.ts";
import { run } from "../src/server/util/exec.ts";

// Per-repository setup state (docs/repo-setup.md, schema 171): Not now, Never and Ask again by the
// plan's rule, the setup task record, and the one view both surfaces draw.

const home = tempDir("mission-repo-setup-state-");
process.env.MISSION_HOME = home;

const db = await import("../src/server/db.ts");
const state = await import("../src/server/repo-setup/state.ts");
const pendingView = await import("../src/server/repo-setup/pending-view.ts");
const { REPO_SETUP_QUIET_MS } = await import("../src/shared/repo-setup.ts");
const { clearRepositorySetupCache } = await import("../src/server/shaping/builtin/repository-files.ts");

after(() => rmSync(home, { recursive: true, force: true }));
beforeEach(() => {
  clearRepositorySetupCache();
  const d = db.openDb();
  d.exec("DELETE FROM repo_setup_prompts");
});

let counter = 0;
const DAY = 24 * 60 * 60 * 1000;
const NOW = 1_800_000_000_000;

function gitIn(dir: string, ...args: string[]): string {
  return execFileSync("git", ["-C", dir, "-c", "user.email=t@test", "-c", "user.name=t", ...args], { stdio: "pipe", env: FIXTURE_GIT_ENV }).toString().trim();
}

/** A checkout that needs setup (one commit with neither file), or with no commit at all. */
function checkout(options: { commit?: boolean; setUp?: boolean } = {}): string {
  const dir = join(home, `repo-${++counter}`);
  mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-q", "-b", "main", dir], { env: FIXTURE_GIT_ENV });
  if (options.commit === false) return dir;
  writeFileSync(join(dir, "README.md"), "x\n");
  if (options.setUp) {
    writeFileSync(join(dir, "AGENTS.md"), "x\n");
    mkdirSync(join(dir, ".agents/memory"), { recursive: true });
    writeFileSync(join(dir, ".agents/memory/MEMORY.md"), "x\n");
  }
  gitIn(dir, "add", "-A");
  gitIn(dir, "commit", "-qm", "seed");
  return dir;
}

/** File a setup task the way phase 2 will: the record row first, then the task. */
function fileSetupTask(repoRoot: string, over: Partial<Task> = {}, filedAt = NOW): Task {
  const id = over.id ?? `setup-${++counter}`;
  db.openDb().prepare("INSERT INTO repo_setup_tasks (task_id, repo_root, filed_at) VALUES (?, ?, ?)")
    .run(id, state.repoSetupKey(repoRoot), filedAt);
  const task = mkTask({ id, title: `Set up agent context in ${counter}`, status: "backlog", repoRoot, ...over });
  db.upsertTask(task);
  return task;
}

function bind(taskId: string, episodeId: string, prUrl: string, mergedAt: number | null, boundAt: number): void {
  db.bindTaskWorkEpisode({
    taskId, episodeId, sessionId: `s-${taskId}`, agentSessionId: `a-${taskId}`, branch: `harness/${taskId}`,
    prUrl, prHeadSha: null, mergedAt, boundAt, updatedAt: boundAt,
  });
}

test("Not now hides the nudge for seven days on the daemon's clock, then it shows again", async () => {
  const repo = checkout();
  assert.equal((await state.repoSetupView(repo, { now: NOW })).prompt.show, true);
  state.recordRepoSetupChoice(repo, "later", NOW);
  const quiet = await state.repoSetupView(repo, { now: NOW + DAY });
  assert.deepEqual(quiet.prompt, { show: false, hiddenBecause: "quiet", quietUntil: NOW + REPO_SETUP_QUIET_MS, setupTask: null });
  const back = await state.repoSetupView(repo, { now: NOW + REPO_SETUP_QUIET_MS + 1 });
  assert.equal(back.prompt.show, true);
  assert.equal(back.prompt.quietUntil, null, "an expired quiet period is ignored when read");
});

test("the quiet period holds until the instant before quietUntil and ends exactly at it", async () => {
  const repo = checkout();
  const quietUntil = state.recordRepoSetupChoice(repo, "later", NOW).quietUntil!;
  assert.equal(quietUntil, NOW + REPO_SETUP_QUIET_MS);
  const before = await state.repoSetupView(repo, { now: quietUntil - 1 });
  assert.deepEqual(before.prompt, { show: false, hiddenBecause: "quiet", quietUntil, setupTask: null });
  const at = await state.repoSetupView(repo, { now: quietUntil });
  assert.deepEqual(at.prompt, { show: true, hiddenBecause: null, quietUntil: null, setupTask: null });
  // A Not now one millisecond early keeps the running period; one exactly at expiry starts a new one.
  assert.equal(state.recordRepoSetupChoice(repo, "later", quietUntil - 1).quietUntil, quietUntil);
  assert.equal(state.recordRepoSetupChoice(repo, "later", quietUntil).quietUntil, quietUntil + REPO_SETUP_QUIET_MS);
  assert.equal((await state.repoSetupView(repo, { now: quietUntil })).prompt.hiddenBecause, "quiet");
});

test("a repeated Not now keeps the first quiet_until; one after expiry starts a new one", () => {
  const repo = checkout();
  state.recordRepoSetupChoice(repo, "later", NOW);
  assert.equal(state.recordRepoSetupChoice(repo, "later", NOW + DAY).quietUntil, NOW + REPO_SETUP_QUIET_MS);
  const later = NOW + REPO_SETUP_QUIET_MS + DAY;
  assert.equal(state.recordRepoSetupChoice(repo, "later", later).quietUntil, later + REPO_SETUP_QUIET_MS);
});

test("Never hides the nudge until Ask again, and a repeated Never keeps the first never_at", async () => {
  const repo = checkout();
  state.recordRepoSetupChoice(repo, "never", NOW);
  assert.equal(state.recordRepoSetupChoice(repo, "never", NOW + DAY).neverAt, NOW);
  const hidden = await state.repoSetupView(repo, { now: NOW + 365 * DAY });
  assert.equal(hidden.prompt.hiddenBecause, "never");
  assert.deepEqual(state.listRepoSetupNever().repos.map((r) => r.repoRoot), [state.repoSetupKey(repo)]);
  state.recordRepoSetupChoice(repo, "reset", NOW + 2 * DAY);
  assert.equal((await state.repoSetupView(repo, { now: NOW + 2 * DAY })).prompt.show, true);
  assert.deepEqual(state.listRepoSetupNever().repos, []);
});

test("Not now after Never keeps Never; Ask again with both set clears both", async () => {
  const repo = checkout();
  state.recordRepoSetupChoice(repo, "never", NOW);
  const both = state.recordRepoSetupChoice(repo, "later", NOW);
  assert.equal(both.neverAt, NOW);
  assert.equal(both.quietUntil, NOW + REPO_SETUP_QUIET_MS);
  // Past the quiet period, Never still hides it.
  assert.equal((await state.repoSetupView(repo, { now: NOW + REPO_SETUP_QUIET_MS + 1 })).prompt.hiddenBecause, "never");
  const cleared = state.recordRepoSetupChoice(repo, "reset", NOW + DAY);
  assert.deepEqual([cleared.quietUntil, cleared.neverAt], [null, null]);
});

test("Ask again with a setup task open clears both choices while the view still says task-open", async () => {
  const repo = checkout();
  const task = fileSetupTask(repo);
  state.recordRepoSetupChoice(repo, "never", NOW);
  state.recordRepoSetupChoice(repo, "later", NOW);
  const cleared = state.recordRepoSetupChoice(repo, "reset", NOW);
  assert.deepEqual([cleared.quietUntil, cleared.neverAt], [null, null]);
  const view = await state.repoSetupView(repo, { now: NOW });
  assert.equal(view.prompt.show, false);
  assert.equal(view.prompt.hiddenBecause, "task-open");
  assert.deepEqual(view.prompt.setupTask, { id: task.id, title: task.title, status: "backlog" });
});

test("hiddenBecause takes the first reason in the contract's order", () => {
  const prompt: RepoSetupPromptRow = { repoRoot: "/r", quietUntil: NOW + DAY, neverAt: NOW, updatedAt: NOW };
  const open: PreviousSetupRun = { openTask: mkTask({ id: "open", status: "running" }), candidates: [] };
  const needed: Parameters<typeof state.foldRepoSetupView>[1] = { state: "needed", ref: "main", baseOid: "a".repeat(40), reasons: ["no-agents-md"] };
  const fold = (check: Parameters<typeof state.foldRepoSetupView>[1], p: RepoSetupPromptRow | null, previous = open) =>
    state.foldRepoSetupView({ key: "/r", name: "r", path: "/r" }, check, p, previous, NOW).prompt.hiddenBecause;
  assert.equal(fold({ state: "set-up", ref: "main", baseOid: "a".repeat(40) }, prompt), "set-up");
  assert.equal(fold({ state: "not-applicable", why: "unknown" }, prompt), "not-applicable");
  assert.equal(fold({ state: "error", reason: "x" }, prompt), "error");
  assert.equal(fold(needed, prompt), "quiet");
  assert.equal(fold(needed, { ...prompt, quietUntil: null }), "never");
  assert.equal(fold(needed, null), "task-open");
  assert.equal(fold(needed, null, { openTask: null, candidates: [] }), null);
});

test("an open setup task hides the nudge, also once its recorded pull request closed unmerged", async () => {
  const repo = checkout();
  const task = fileSetupTask(repo, { status: "running" });
  // A pull request closed unmerged leaves exactly this durable record: the binding keeps its URL
  // and no merge (`src/server/pr.ts` records the closed state on the session, never a merge on the
  // binding), and the ship task stays open until it is cancelled.
  bind(task.id, "e1", "https://github.com/o/r/pull/1", null, NOW);
  const view = await state.repoSetupView(repo, { now: NOW });
  assert.equal(view.prompt.hiddenBecause, "task-open");
  assert.equal(view.prompt.setupTask?.id, task.id);
  // Its URL stays a candidate for GitHub to decide, never a refusal on the record alone.
  assert.deepEqual(state.openPreviousSetupRun(repo), { openTask: db.getTask(task.id), candidates: ["https://github.com/o/r/pull/1"] });
});

test("a checkout with no commits shows the nudge, until Not now or Never", async () => {
  const repo = checkout({ commit: false });
  const view = await state.repoSetupView(repo, { now: NOW });
  assert.equal(view.prompt.show, true);
  assert.deepEqual(view.check, { state: "needed", ref: null, baseOid: null, reasons: ["no-agents-md", "no-memory-index"] });
  state.recordRepoSetupChoice(repo, "later", NOW);
  assert.equal((await state.repoSetupView(repo, { now: NOW })).prompt.show, false);
  const other = checkout({ commit: false });
  state.recordRepoSetupChoice(other, "never", NOW);
  assert.equal((await state.repoSetupView(other, { now: NOW })).prompt.show, false);
});

test("a set-up repository never shows, whatever its state", async () => {
  const repo = checkout({ setUp: true });
  assert.equal((await state.repoSetupView(repo, { now: NOW })).prompt.hiddenBecause, "set-up");
});

test("a cancelled setup task with a recorded pull request does not hide the nudge and is a candidate", async () => {
  const repo = checkout();
  const task = fileSetupTask(repo, { status: "cancelled" });
  bind(task.id, "e1", "https://github.com/o/r/pull/2", null, NOW);
  const view = await state.repoSetupView(repo, { now: NOW });
  assert.equal(view.prompt.show, true);
  assert.deepEqual(state.openPreviousSetupRun(repo), { openTask: null, candidates: ["https://github.com/o/r/pull/2"] });
});

test("isRepoSetupTask names an older setup task after a newer one was filed, and an unused reservation", () => {
  const repo = checkout();
  const older = fileSetupTask(repo, { status: "failed" }, NOW);
  const newer = fileSetupTask(repo, { status: "backlog" }, NOW + 1);
  assert.equal(state.isRepoSetupTask(older.id), true);
  assert.equal(state.isRepoSetupTask(newer.id), true);
  assert.equal(state.isRepoSetupTask("not-a-setup-task"), false);
  assert.equal(state.openPreviousSetupRun(repo).openTask?.id, newer.id);

  const reserved = checkout();
  db.openDb().prepare("INSERT INTO repo_setup_tasks (task_id, repo_root, filed_at) VALUES (?, ?, ?)")
    .run("reserved-only", state.repoSetupKey(reserved), NOW);
  assert.deepEqual(state.openPreviousSetupRun(reserved), { openTask: null, candidates: [] });
  assert.equal(state.isRepoSetupTask("reserved-only"), true);
});

test("a deleted setup task keeps its unmerged URLs as candidates, never its merged ones", () => {
  const repo = checkout();
  const task = fileSetupTask(repo, { status: "running" });
  bind(task.id, "e1", "https://github.com/o/r/pull/3", NOW, NOW);
  bind(task.id, "e2", "https://github.com/o/r/pull/4", null, NOW + 1);
  assert.equal(db.deleteTask(task.id), true);
  assert.equal(db.getTask(task.id), undefined);
  assert.equal(state.isRepoSetupTask(task.id), true, "the record outlives the task");
  assert.deepEqual(db.unmergedPrUrlsForTask(task.id), ["https://github.com/o/r/pull/4"]);
  assert.deepEqual(state.openPreviousSetupRun(repo), { openTask: null, candidates: ["https://github.com/o/r/pull/4"] });
  assert.throws(() => db.openDb().prepare("DELETE FROM repo_setup_tasks WHERE task_id = ?").run(task.id), /append-only/);
  assert.throws(() => db.openDb().prepare("UPDATE repo_setup_prs SET pr_url = 'x'").run(), /append-only/);
});

test("deleting any other task saves nothing", () => {
  const task = mkTask({ id: "plain-task", status: "running" });
  db.upsertTask(task);
  bind(task.id, "e1", "https://github.com/o/r/pull/9", null, NOW);
  db.deleteTask(task.id);
  assert.deepEqual(db.unmergedPrUrlsForTask(task.id), []);
});

test("launching leaves out that task's open status and keeps its recorded pull request", () => {
  const repo = checkout();
  const task = fileSetupTask(repo, { status: "dispatching" });
  bind(task.id, "e1", "https://github.com/o/r/pull/5", null, NOW);
  assert.deepEqual(state.openPreviousSetupRun(repo, { launching: task.id }), {
    openTask: null, candidates: ["https://github.com/o/r/pull/5"],
  });
  assert.equal(state.openPreviousSetupRun(repo).openTask?.id, task.id);
});

test("a merge recorded under one spelling of a pull request URL excludes every spelling of it", () => {
  const task = mkTask({ id: "two-spellings", status: "running" });
  db.upsertTask(task);
  bind(task.id, "e1", "https://github.com/O/R/pull/8", null, NOW);
  bind(task.id, "e2", "https://github.com/o/r/pull/8", NOW, NOW + 1);
  assert.deepEqual(db.unmergedPrUrlsForTask(task.id), [], "the same pull request, merged");
  const open = mkTask({ id: "two-spellings-open", status: "running" });
  db.upsertTask(open);
  bind(open.id, "e1", "https://github.com/O/R/pull/9", null, NOW);
  bind(open.id, "e2", "https://github.com/o/r/pull/9", null, NOW + 1);
  assert.deepEqual(db.unmergedPrUrlsForTask(open.id), ["https://github.com/O/R/pull/9"], "one candidate, not two");
});

test("unmergedPrUrlsForTask keeps a current open pull request behind an earlier merged one", () => {
  const task = mkTask({ id: "two-bindings", status: "running" });
  db.upsertTask(task);
  bind(task.id, "e1", "https://github.com/o/r/pull/6", NOW, NOW);
  bind(task.id, "e2", "https://github.com/o/r/pull/7", null, NOW + 1);
  assert.equal(db.primaryRepoPrForTask(task.id).prUrl, "https://github.com/o/r/pull/6", "the merged-first reader hides it");
  assert.deepEqual(db.unmergedPrUrlsForTask(task.id), ["https://github.com/o/r/pull/7"]);
});

test("one view resolves the repository once: the check finds it, and every read takes its key", async () => {
  const repo = checkout();
  const git = await import("../src/server/util/git.ts");
  // A resolved repository is handed down as is, never resolved again.
  const resolved = state.resolveRepoSetupRepo(repo);
  assert.equal(state.resolveRepoSetupRepo(resolved), resolved, "an already resolved repository is returned as is");
  assert.equal(resolved.key, git.mainRepoRoot(repo));
  const byPath = await state.repoSetupView(repo, { now: NOW });
  const byRepo = await state.repoSetupView(resolved, { now: NOW });
  assert.deepEqual(byRepo, byPath, "a resolved repository gives the same view as its path");
});

test("a worktree of a bare repository is checked as the checkout it is, by path and by choice alike", async () => {
  // The stored key of such a worktree is the bare directory, which is no checkout. The check must
  // still read the worktree the request named, on GET (a path) and POST (a resolved repository).
  const seed = checkout();
  const bare = join(home, `bare-${++counter}.git`);
  execFileSync("git", ["clone", "-q", "--bare", seed, bare], { env: FIXTURE_GIT_ENV });
  const worktree = join(home, `bare-wt-${counter}`);
  gitIn(bare, "worktree", "add", "-q", worktree, "main");

  const resolved = state.resolveRepoSetupRepo(worktree);
  assert.notEqual(resolved.key, worktree, "the key is the bare repository, not the worktree");
  assert.equal(resolved.path, worktree);

  const byPath = await state.repoSetupView(worktree, { now: NOW });
  assert.equal(byPath.check.state, "needed", JSON.stringify(byPath.check));
  const byRepo = await state.repoSetupView(resolved, { now: NOW });
  assert.deepEqual(byRepo, byPath, "a resolved repository is checked at its checkout, not at its key");

  const { answerRepoSetupChoice } = await import("../src/server/repo-setup/choice.ts");
  const announced: string[] = [];
  const answer = await answerRepoSetupChoice(worktree, "later", (root) => announced.push(root), NOW);
  assert.equal(answer.status, 200);
  assert.ok(answer.status === 200 && answer.body.view.check.state === "needed", JSON.stringify(answer.body));
  assert.deepEqual(announced, [resolved.key], "the event names the stored key");
});

test("a linked worktree shares its main checkout's key and dismissal", async () => {
  const repo = checkout();
  const worktree = join(home, `wt-${++counter}`);
  gitIn(repo, "worktree", "add", "-q", "-b", "other", worktree);
  assert.equal(state.repoSetupKey(worktree), state.repoSetupKey(repo));
  state.recordRepoSetupChoice(worktree, "never", NOW);
  assert.equal((await state.repoSetupView(repo, { now: NOW })).prompt.hiddenBecause, "never");
});

/** The pid a hanging child recorded in `pidFile`, once it has. `echo $$ > file` creates the file before it writes, so an empty or partial read waits. */
async function recordedPid(pidFile: string): Promise<number | null> {
  return until(() => {
    const value = existsSync(pidFile) ? Number(readFileSync(pidFile, "utf8").trim()) : Number.NaN;
    return Number.isInteger(value) && value > 0 ? value : null;
  }, 5_000);
}

test("the registration view answers within its budget, or goes pending instead of aborting", async () => {
  const repo = checkout();
  const fast = await pendingView.repoSetupViewOrPending("fast-view", repo, 5_000, { now: NOW });
  assert.equal(fast.pending, false);
  assert.equal(fast.pending ? null : fast.view?.prompt.show, true);
  assert.equal(pendingView.hasPendingRepoSetupView("fast-view"), false, "a view that finished in time stores nothing");

  const late = await pendingView.repoSetupViewOrPending("late-view", repo, 0, { now: NOW });
  assert.deepEqual(late, { pending: true });
  // The view was not aborted at the deadline: it finishes, and the read gets it.
  const finished = await pendingView.readPendingRepoSetupView("late-view", repo);
  assert.equal(finished?.prompt.show, true);
  assert.equal((await pendingView.readPendingRepoSetupView("late-view", repo))?.prompt.show, true, "a second read gets the same result");
  assert.equal(await pendingView.readPendingRepoSetupView("late-view", join(repo, "other")), null, "another repository's read gets nothing");
  assert.equal(await pendingView.readPendingRepoSetupView("never-registered", repo), null);
  pendingView.dropPendingRepoSetupView("late-view");
  assert.equal(await pendingView.readPendingRepoSetupView("late-view", repo), null, "a dropped entry is gone");
});

test("a view past its budget keeps running until its entry leaves, a read that reaches its cap ends the entry, and its git calls stop", async () => {
  const repo = checkout();
  // The check's first git call (the checkout probe) hangs for 30 s: a real child that records its
  // pid and keeps it (`exec sleep`), started through the same runner, with the same options and
  // signal, as the real call. Each call's signal is kept, so the lifetime's end is observed too.
  const pidFile = join(home, `hang-${++counter}.pid`);
  const signals: AbortSignal[] = [];
  const hanging: typeof run = (bin, args, opts) => {
    if (opts?.signal) signals.push(opts.signal);
    return args.includes("--is-inside-work-tree")
      ? run("/bin/sh", ["-c", 'echo $$ > "$0"; exec sleep 30', pidFile], opts)
      : run(bin, args, opts);
  };
  pendingView.setRepoSetupPendingTimingForTesting({ lifetimeMs: 60_000, readWaitMs: 300 });
  try {
    const started = Date.now();
    assert.deepEqual(await pendingView.repoSetupViewOrPending("hang-view", repo, 1_000, { now: NOW, run: hanging }), { pending: true });
    assert.ok(Date.now() - started < 3_000, `answered at the budget, after ${Date.now() - started} ms`);
    const pid = await recordedPid(pidFile);
    assert.ok(pid !== null && pid > 0, "the hanging child was started");
    assert.equal(alive(pid), true, "the git call keeps running past the budget");
    assert.equal(signals.some((signal) => signal.aborted), false, "nothing was aborted at the deadline");
    const waited = Date.now();
    assert.equal(await pendingView.readPendingRepoSetupView("hang-view", repo), null, "a view still running at the read wait answers nothing");
    const readMs = Date.now() - waited;
    assert.ok(readMs >= 250 && readMs < 2_500, `the read waited its 300 ms cap, not less, and stopped the git call within the stop wait: ${readMs} ms`);
    // The read that gave up ends the entry: the git call it waited on does not outlive it.
    assert.equal(pendingView.hasPendingRepoSetupView("hang-view"), false, "a read that reached its cap ended the entry");
    // Not "soon after": the read answers only once the child has closed, so it is gone at this line.
    assert.equal(alive(pid), false, `the git call (pid ${pid}) had stopped by the time the read returned`);
    assert.ok(signals.length > 0 && signals.every((signal) => signal.aborted));
  } finally {
    pendingView.setRepoSetupPendingTimingForTesting(null);
    pendingView.dropPendingRepoSetupView("hang-view");
  }
});

test("the lifetime ends a pending view: the entry goes and its git calls stop", async () => {
  const repo = checkout();
  const signals: AbortSignal[] = [];
  const hanging: typeof run = (bin, args, opts) => {
    if (opts?.signal) signals.push(opts.signal);
    return args.includes("--is-inside-work-tree") ? run("/bin/sh", ["-c", "exec sleep 30"], opts) : run(bin, args, opts);
  };
  pendingView.setRepoSetupPendingTimingForTesting({ lifetimeMs: 400 });
  try {
    // A budget long enough that the view has reached its first git call (which hangs) before the
    // deadline, so the lifetime's end always has a running call to stop.
    assert.deepEqual(await pendingView.repoSetupViewOrPending("expiring-view", repo, 2_500, { now: NOW, run: hanging }), { pending: true });
    assert.ok(signals.length > 0, "the view reached git before the deadline");
    assert.equal(pendingView.hasPendingRepoSetupView("expiring-view"), true);
    assert.equal(await until(() => (pendingView.hasPendingRepoSetupView("expiring-view") ? null : true), 5_000), true, "the entry expired");
    assert.ok(signals.every((signal) => signal.aborted), "every git call the view started was told to stop");
    assert.equal(await pendingView.readPendingRepoSetupView("expiring-view", repo), null, "an expired result answers nothing");
  } finally {
    pendingView.setRepoSetupPendingTimingForTesting(null);
    pendingView.dropPendingRepoSetupView("expiring-view");
  }
});

test("a read in flight when its entry is dropped or replaced answers no view, even if the view then settles, and the lifetime waits for a read", async () => {
  const repo = checkout();
  pendingView.setRepoSetupPendingTimingForTesting({ lifetimeMs: 300, readWaitMs: 20_000 });
  const open = gate();
  try {
    // The runner ignores the abort signal, so the view still settles with a real view after its entry left.
    assert.deepEqual(await pendingView.repoSetupViewOrPending("read-expires", repo, 5, { now: NOW, run: gatedRun(open.promise) }), { pending: true });
    // The lifetime (300 ms) ends while the read waits: it does not end the entry under the read,
    // which waits to its own cap, then ends the entry.
    pendingView.setRepoSetupPendingTimingForTesting({ lifetimeMs: 300, readWaitMs: 900 });
    const started = Date.now();
    const expiring = pendingView.readPendingRepoSetupView("read-expires", repo);
    assert.equal(await expiring, null, "the view never finished, so the read answers nothing at its cap");
    assert.ok(Date.now() - started >= 800, `the lifetime did not cut the read short: ${Date.now() - started} ms`);
    assert.equal(pendingView.hasPendingRepoSetupView("read-expires"), false, "the read ended the entry at its cap");
    open.resolve();
    assert.equal(await pendingView.readPendingRepoSetupView("read-expires", repo), null);

    pendingView.setRepoSetupPendingTimingForTesting({ lifetimeMs: 60_000, readWaitMs: 20_000 });
    const second = gate();
    assert.deepEqual(await pendingView.repoSetupViewOrPending("read-dropped", repo, 5, { now: NOW, run: gatedRun(second.promise) }), { pending: true });
    const dropped = pendingView.readPendingRepoSetupView("read-dropped", repo);
    // The entry leaves and the view settles in the same turn: the read must still answer nothing.
    pendingView.dropPendingRepoSetupView("read-dropped");
    second.resolve();
    assert.equal(await dropped, null, "a dropped entry answers nothing even when its view settles");

    const third = gate();
    assert.deepEqual(await pendingView.repoSetupViewOrPending("read-replaced", repo, 5, { now: NOW, run: gatedRun(third.promise) }), { pending: true });
    const replaced = pendingView.readPendingRepoSetupView("read-replaced", repo);
    third.resolve();
    // A new eligible registration under the same id replaces the entry while the first read waits.
    const next = await pendingView.repoSetupViewOrPending("read-replaced", repo, 5_000, { now: NOW });
    assert.equal(next.pending, false);
    assert.equal(await replaced, null, "a read of the replaced entry answers nothing");
  } finally {
    open.resolve();
    pendingView.setRepoSetupPendingTimingForTesting(null);
    for (const id of ["read-expires", "read-dropped", "read-replaced"]) pendingView.dropPendingRepoSetupView(id);
  }
});

test("a read begun inside the lifetime is answered even when the view finishes after the lifetime would have ended", async () => {
  const repo = checkout();
  // Lifetime 300 ms, so the entry would have gone at 300 ms; the read starts at ~200 ms and the view finishes at ~600 ms.
  pendingView.setRepoSetupPendingTimingForTesting({ lifetimeMs: 300, readWaitMs: 5_000 });
  const open = gate();
  try {
    assert.deepEqual(await pendingView.repoSetupViewOrPending("late-read", repo, 5, { now: NOW, run: gatedRun(open.promise) }), { pending: true });
    await new Promise((done) => setTimeout(done, 200));
    assert.equal(pendingView.hasPendingRepoSetupView("late-read"), true, "the read starts inside the lifetime");
    const read = pendingView.readPendingRepoSetupView("late-read", repo);
    setTimeout(() => open.resolve(), 400);
    const view = await read;
    assert.equal(view?.prompt.show, true, "the result outlived the lifetime because a read was waiting on it");
    assert.equal(pendingView.hasPendingRepoSetupView("late-read"), false, "the last read to leave ended the expired entry");
  } finally {
    open.resolve();
    pendingView.setRepoSetupPendingTimingForTesting(null);
    pendingView.dropPendingRepoSetupView("late-read");
  }
});

test("two reads waiting across the lifetime are both answered from the entry that outlived it, and the last to leave ends it", async () => {
  const repo = checkout();
  pendingView.setRepoSetupPendingTimingForTesting({ lifetimeMs: 300, readWaitMs: 10_000 });
  const open = gate();
  try {
    assert.deepEqual(await pendingView.repoSetupViewOrPending("two-reads", repo, 5, { now: NOW, run: gatedRun(open.promise) }), { pending: true });
    const first = pendingView.readPendingRepoSetupView("two-reads", repo);
    const second = pendingView.readPendingRepoSetupView("two-reads", repo);
    // The lifetime (300 ms) ends with both reads waiting: the entry stays.
    await new Promise((done) => setTimeout(done, 450));
    assert.equal(pendingView.hasPendingRepoSetupView("two-reads"), true, "the entry outlives its lifetime while reads wait");
    open.resolve();
    assert.equal((await first)?.prompt.show, true);
    assert.equal((await second)?.prompt.show, true);
    assert.equal(pendingView.hasPendingRepoSetupView("two-reads"), false, "the last read to leave ended the expired entry");
  } finally {
    open.resolve();
    pendingView.setRepoSetupPendingTimingForTesting(null);
    pendingView.dropPendingRepoSetupView("two-reads");
  }
});

test("when the first of two overlapping reads reaches its cap, the git child has exited by the time either read returns", async () => {
  const repo = checkout();
  const pidFile = join(home, `overlap-${++counter}.pid`);
  const hanging: typeof run = (bin, args, opts) =>
    args.includes("--is-inside-work-tree")
      ? run("/bin/sh", ["-c", 'echo $$ > "$0"; exec sleep 30', pidFile], opts)
      : run(bin, args, opts);
  pendingView.setRepoSetupPendingTimingForTesting({ lifetimeMs: 60_000, readWaitMs: 300 });
  try {
    assert.deepEqual(await pendingView.repoSetupViewOrPending("overlap-view", repo, 1_000, { now: NOW, run: hanging }), { pending: true });
    const pid = await recordedPid(pidFile);
    assert.ok(pid !== null && alive(pid), "the git call is running");
    // Each read records whether the child is alive at its own settlement, so a response that
    // precedes cleanup fails whichever read it is and whatever order they are awaited in.
    const settle = (read: Promise<unknown>) => read.then((answer) => ({ answer, childAlive: alive(pid) }));
    const first = settle(pendingView.readPendingRepoSetupView("overlap-view", repo));
    pendingView.setRepoSetupPendingTimingForTesting({ lifetimeMs: 60_000, readWaitMs: 10_000 });
    const second = settle(pendingView.readPendingRepoSetupView("overlap-view", repo));
    const [firstResult, secondResult] = await Promise.all([first, second]);
    assert.deepEqual(firstResult, { answer: null, childAlive: false }, "the first read gave up at its cap with the git call gone");
    assert.deepEqual(secondResult, { answer: null, childAlive: false }, "the second read, whose entry left, answered nothing with the git call gone");
    assert.equal(pendingView.hasPendingRepoSetupView("overlap-view"), false, "the cap ended the entry");
  } finally {
    pendingView.setRepoSetupPendingTimingForTesting(null);
    pendingView.dropPendingRepoSetupView("overlap-view");
  }
});

test("a git child that ignores the abort is killed, so it is gone when the read returns", async () => {
  const repo = checkout();
  const pidFile = join(home, `stubborn-${++counter}.pid`);
  // The shell ignores SIGTERM, which the abort sends, and keeps running until it is sent SIGKILL.
  const stubborn: typeof run = (bin, args, opts) =>
    args.includes("--is-inside-work-tree")
      ? run("/bin/sh", ["-c", 'trap "" TERM; echo $$ > "$0"; while :; do sleep 0.2; done', pidFile], opts)
      : run(bin, args, opts);
  pendingView.setRepoSetupPendingTimingForTesting({ lifetimeMs: 60_000, readWaitMs: 300 });
  let pid: number | null = null;
  try {
    assert.deepEqual(await pendingView.repoSetupViewOrPending("stubborn-view", repo, 1_000, { now: NOW, run: stubborn }), { pending: true });
    pid = await recordedPid(pidFile);
    assert.ok(pid !== null && alive(pid), "the git call is running");
    const started = Date.now();
    const answer = await pendingView.readPendingRepoSetupView("stubborn-view", repo);
    const elapsed = Date.now() - started;
    assert.equal(answer, null);
    assert.equal(alive(pid), false, "a child that ignored the abort was gone when the read returned");
    assert.ok(
      elapsed < 300 + pendingView.REPO_SETUP_PENDING_STOP_WAIT_MS + 1_000,
      `cleanup stayed inside the stop wait: ${elapsed} ms`,
    );
  } finally {
    if (pid !== null && alive(pid)) process.kill(pid, "SIGKILL");
    pendingView.setRepoSetupPendingTimingForTesting(null);
    pendingView.dropPendingRepoSetupView("stubborn-view");
  }
});

test("a view that fails while a git child still runs answers nothing, with the child gone when the read returns", async () => {
  const repo = checkout();
  const pidFile = join(home, `failing-${++counter}.pid`);
  pendingView.setRepoSetupPendingTimingForTesting({ lifetimeMs: 60_000, readWaitMs: 5_000 });
  let pid: number | null = null;
  try {
    assert.deepEqual(
      await pendingView.repoSetupViewOrPending("failing-view", repo, 5, {
        view: async (_root, options) => {
          // A git call through the view's own runner that ignores the abort and keeps running, then the view fails.
          void options.run?.("/bin/sh", ["-c", 'trap "" TERM; echo $$ > "$0"; while :; do sleep 0.2; done', pidFile], { signal: options.signal });
          pid = await recordedPid(pidFile);
          throw new Error("the view failed");
        },
      }),
      { pending: true },
    );
    pid = await recordedPid(pidFile);
    assert.ok(pid !== null && alive(pid), "the git child is running when the read starts");
    assert.equal(await pendingView.readPendingRepoSetupView("failing-view", repo), null, "a failed view answers nothing");
    assert.equal(alive(pid), false, "the child the failed view left running was gone when the read returned");
  } finally {
    if (pid !== null && alive(pid)) process.kill(pid, "SIGKILL");
    pendingView.setRepoSetupPendingTimingForTesting(null);
    pendingView.dropPendingRepoSetupView("failing-view");
  }
});

test("a valid view that finishes just after the read's cap is not answered, and one just before it is", async () => {
  const repo = checkout();
  pendingView.setRepoSetupPendingTimingForTesting({ lifetimeMs: 60_000, readWaitMs: 1_500 });
  try {
    for (const [id, finishAfterMs, answered] of [["before-cap", 100, true], ["after-cap", 1_700, false]] as const) {
      // The runner ignores the abort signal, so the view still finishes with a real, showing view after the cap.
      const open = gate();
      assert.deepEqual(await pendingView.repoSetupViewOrPending(id, repo, 5, { now: NOW, run: gatedRun(open.promise) }), { pending: true });
      const opener = setTimeout(() => open.resolve(), finishAfterMs);
      try {
        const view = await pendingView.readPendingRepoSetupView(id, repo);
        assert.equal(view?.prompt.show === true, answered, `a view finishing ${finishAfterMs} ms in, against a 1500 ms cap`);
        if (!answered) {
          await new Promise((done) => setTimeout(done, 400));
          assert.equal(await pendingView.readPendingRepoSetupView(id, repo), null, "the late result is gone with its entry");
        }
      } finally {
        clearTimeout(opener);
        open.resolve();
        pendingView.dropPendingRepoSetupView(id);
      }
    }
  } finally {
    pendingView.setRepoSetupPendingTimingForTesting(null);
  }
});

test("a child that cannot exit is sent SIGKILL through its own handle only, and does not hold the read past its stop wait", async () => {
  const repo = checkout();
  // A bystander stands in for an unrelated process that reused a recorded pid: nothing signals by pid, so it is untouched.
  const bystander = spawn("sleep", ["30"], { stdio: "ignore" });
  const bystanderPid = bystander.pid;
  assert.ok(bystanderPid !== undefined);
  // A handle that never exits stands in for a git child in uninterruptible sleep, which SIGKILL cannot end.
  const kills: Array<NodeJS.Signals | number | undefined> = [];
  const unkillable = { exitCode: null, signalCode: null, kill: (signal?: NodeJS.Signals | number) => { kills.push(signal); return true; } } as unknown as ChildProcess;
  const fakeCall: typeof run = (_bin, _args, opts) =>
    new Promise((settle) => {
      opts?.onSpawn?.(bystanderPid, unkillable);
      opts?.signal?.addEventListener("abort", () => settle({ stdout: "", stderr: "", code: 1, childPid: bystanderPid, outcomeUnknown: true, overflowed: false }));
    });
  pendingView.setRepoSetupPendingTimingForTesting({ lifetimeMs: 60_000, readWaitMs: 300 });
  try {
    assert.deepEqual(
      await pendingView.repoSetupViewOrPending("unkillable-view", repo, 5, {
        run: fakeCall,
        view: async (_root, options) => {
          await options.run?.("git", ["status"], { signal: options.signal });
          return state.repoSetupView(repo, { now: NOW });
        },
      }),
      { pending: true },
    );
    const started = Date.now();
    assert.equal(await pendingView.readPendingRepoSetupView("unkillable-view", repo), null);
    const elapsed = Date.now() - started;
    assert.ok(
      elapsed >= 300 + pendingView.REPO_SETUP_PENDING_STOP_WAIT_MS - 50 && elapsed < 300 + pendingView.REPO_SETUP_PENDING_STOP_WAIT_MS + 1_000,
      `the read waited out its stop wait for the child that would not exit, then answered: ${elapsed} ms`,
    );
    assert.deepEqual(kills, ["SIGKILL"], "the child that outlasted the abort was sent SIGKILL once, through its handle");
    assert.equal(alive(bystanderPid), true, "no signal reached a process known only by its recorded pid");
  } finally {
    bystander.kill("SIGKILL");
    pendingView.setRepoSetupPendingTimingForTesting(null);
    pendingView.dropPendingRepoSetupView("unkillable-view");
  }
});

test("the link blob read, which git-tree spawns itself, is gone when a capped read returns", async () => {
  // AGENTS.md is a link, so the check reads its target through `gitBlobPrefix`, outside `run`. A
  // `git` on PATH hangs that one read, records its pid and keeps it (`exec sleep`).
  const repo = checkout();
  writeFileSync(join(repo, "CLAUDE.md"), "x\n");
  mkdirSync(join(repo, ".agents/memory"), { recursive: true });
  writeFileSync(join(repo, ".agents/memory/MEMORY.md"), "x\n");
  symlinkSync("CLAUDE.md", join(repo, "AGENTS.md"));
  gitIn(repo, "add", "-A");
  gitIn(repo, "commit", "-qm", "link");
  const bin = join(home, `bin-${++counter}`);
  mkdirSync(bin, { recursive: true });
  const pidFile = join(bin, "cat-file.pid");
  const realGit = execFileSync("which", ["git"], { encoding: "utf8" }).trim();
  writeFileSync(join(bin, "git"), `#!/bin/sh\ncase "$*" in\n  *" cat-file blob "*) echo $$ > '${pidFile}'; exec sleep 30 ;;\nesac\nexec '${realGit}' "$@"\n`);
  chmodSync(join(bin, "git"), 0o755);
  const path = process.env.PATH;
  const gitBin = process.env.MISSION_GIT_BIN;
  process.env.PATH = `${bin}${delimiter}${path ?? ""}`;
  process.env.MISSION_GIT_BIN = join(bin, "git");
  pendingView.setRepoSetupPendingTimingForTesting({ lifetimeMs: 60_000, readWaitMs: 400 });
  let pid: number | null = null;
  try {
    assert.deepEqual(await pendingView.repoSetupViewOrPending("blob-view", repo, 5, { now: NOW }), { pending: true });
    pid = await recordedPid(pidFile);
    assert.ok(pid !== null && alive(pid), "the check reached the link's blob read");
    assert.equal(await pendingView.readPendingRepoSetupView("blob-view", repo), null);
    assert.equal(alive(pid), false, "the blob read had exited by the time the read returned");
  } finally {
    if (pid !== null && alive(pid)) process.kill(pid, "SIGKILL");
    process.env.PATH = path;
    if (gitBin === undefined) delete process.env.MISSION_GIT_BIN;
    else process.env.MISSION_GIT_BIN = gitBin;
    pendingView.setRepoSetupPendingTimingForTesting(null);
    pendingView.dropPendingRepoSetupView("blob-view");
  }
});

test("a view that completes and wins the read's race is still discarded when its entry leaves before the read continues", async () => {
  const repo = checkout();
  const real = await state.repoSetupView(repo, { now: NOW });
  assert.equal(real.prompt.show, true);
  pendingView.setRepoSetupPendingTimingForTesting({ lifetimeMs: 60_000, readWaitMs: 20_000 });
  const realClearTimeout = globalThis.clearTimeout;
  try {
    for (const leaves of ["dropped", "replaced"] as const) {
      const id = `race-${leaves}`;
      let result!: (view: typeof real) => void;
      const viewPromise = new Promise<typeof real>((done) => { result = done; });
      assert.deepEqual(await pendingView.repoSetupViewOrPending(id, repo, 5, { view: () => viewPromise }), { pending: true });
      const read = pendingView.readPendingRepoSetupView(id, repo);
      // The read clears its wait timer in the step right after its race settles with the view and
      // right before it decides whether to answer it: the entry leaves exactly there, after the
      // view completed and won the race, so only the final identity check can discard the view.
      let armed = true;
      globalThis.clearTimeout = ((handle?: Parameters<typeof clearTimeout>[0]) => {
        if (armed) {
          armed = false;
          if (leaves === "dropped") pendingView.dropPendingRepoSetupView(id);
          else void pendingView.repoSetupViewOrPending(id, repo, 5_000, { view: async () => real });
        }
        return realClearTimeout(handle);
      }) as typeof clearTimeout;
      result(real);
      assert.equal(await read, null, `a completed view whose entry was ${leaves} before the read continued is not answered`);
      assert.equal(armed, false, "the entry left inside the read's own continuation");
      globalThis.clearTimeout = realClearTimeout;
    }
  } finally {
    globalThis.clearTimeout = realClearTimeout;
    pendingView.setRepoSetupPendingTimingForTesting(null);
    for (const id of ["race-dropped", "race-replaced"]) pendingView.dropPendingRepoSetupView(id);
  }
});

test("registering a session id again stops its earlier pending view", async () => {
  const repo = checkout();
  const signals: AbortSignal[] = [];
  const hanging: typeof run = (bin, args, opts) => {
    if (opts?.signal) signals.push(opts.signal);
    return args.includes("--is-inside-work-tree") ? run("/bin/sh", ["-c", "exec sleep 30"], opts) : run(bin, args, opts);
  };
  try {
    assert.deepEqual(await pendingView.repoSetupViewOrPending("again-view", repo, 50, { now: NOW, run: hanging }), { pending: true });
    // The view resolves the repository before its first git call, so wait for that call to start.
    assert.equal(await until(() => (signals.length > 0 ? true : null), 5_000), true, "the view reached git");
    const first = [...signals];
    const second = await pendingView.repoSetupViewOrPending("again-view", repo, 5_000, { now: NOW });
    assert.equal(second.pending, false);
    assert.ok(first.every((signal) => signal.aborted), "the earlier view was stopped");
  } finally {
    pendingView.dropPendingRepoSetupView("again-view");
  }
});

/** A promise a test settles by hand. */
function gate(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

/** A runner whose every git call waits for `gate` first, and keeps each call's signal. */
function gatedRun(open: Promise<void>, signals: AbortSignal[] = []): typeof run {
  return async (bin, args, opts) => {
    if (opts?.signal) signals.push(opts.signal);
    await open;
    return run(bin, args, opts);
  };
}

test("the deadline splits an inline answer from a pending one, and registration never waits for a view past it", async () => {
  assert.equal(state.REPO_SETUP_REGISTRATION_BUDGET_MS, 500, "the real budget stays 500 ms: the start menu waits only 1.5 s");
  const repo = checkout();

  // Just within the budget: the first git call is held for 100 ms, the budget is 5 s.
  const early = gate();
  setTimeout(() => early.resolve(), 100);
  const inline = await pendingView.repoSetupViewOrPending("deadline-inline", repo, 5_000, { now: NOW, run: gatedRun(early.promise) });
  assert.equal(inline.pending, false);
  assert.equal(inline.pending ? null : inline.view?.prompt.show, true);
  assert.equal(pendingView.hasPendingRepoSetupView("deadline-inline"), false);

  // Past the budget: the view cannot finish until this test opens the gate, which it does only
  // after the call returned. An implementation that waited for the view would never return.
  pendingView.setRepoSetupPendingTimingForTesting({ lifetimeMs: 60_000, readWaitMs: 10_000 });
  const late = gate();
  try {
    const started = Date.now();
    const result = await pendingView.repoSetupViewOrPending("deadline-late", repo, 300, { now: NOW, run: gatedRun(late.promise) });
    assert.deepEqual(result, { pending: true });
    assert.ok(Date.now() - started < 3_000, `answered at the 300 ms budget, after ${Date.now() - started} ms`);
    late.resolve();
    assert.equal((await pendingView.readPendingRepoSetupView("deadline-late", repo))?.prompt.show, true, "the view finished after the deadline");
  } finally {
    late.resolve();
    pendingView.setRepoSetupPendingTimingForTesting(null);
    pendingView.dropPendingRepoSetupView("deadline-late");
  }
});

/** A view that finishes with `real` once `open` does, and keeps the signal the store gave it. */
function heldView(open: Promise<void>, real: Awaited<ReturnType<typeof state.repoSetupView>>, signals: AbortSignal[] = []) {
  return (_repoRoot: string, options: { signal?: AbortSignal }) => {
    if (options.signal) signals.push(options.signal);
    return open.then(() => real);
  };
}

test("a burst of registrations keeps every eligible session's view: running views are never evicted or refused", async () => {
  const repo = checkout();
  const real = await state.repoSetupView(repo, { now: NOW });
  const open = gate();
  const signals: AbortSignal[] = [];
  const ids = Array.from({ length: 150 }, (_, n) => `burst-${n}`);
  pendingView.setRepoSetupPendingTimingForTesting({ lifetimeMs: 60_000, readWaitMs: 10_000 });
  try {
    for (const id of ids) assert.deepEqual(await pendingView.repoSetupViewOrPending(id, repo, 1, { view: heldView(open.promise, real, signals) }), { pending: true }, id);
    for (const id of ids) assert.equal(pendingView.hasPendingRepoSetupView(id), true, `${id} is kept while running`);
    assert.ok(signals.length === 150 && signals.every((signal) => !signal.aborted), "no running view was stopped or refused for room");
    open.resolve();
    for (const id of ids) assert.equal((await pendingView.readPendingRepoSetupView(id, repo))?.prompt.show, true, `${id}'s read returns its block`);
  } finally {
    open.resolve();
    pendingView.setRepoSetupPendingTimingForTesting(null);
    for (const id of ids) pendingView.dropPendingRepoSetupView(id);
  }
});

test("a finished result stays readable for its lifetime however many registrations follow it", async () => {
  const repo = checkout();
  const real = await state.repoSetupView(repo, { now: NOW });
  const ids = Array.from({ length: 50 }, (_, n) => `kept-${n}`);
  pendingView.setRepoSetupPendingTimingForTesting({ lifetimeMs: 60_000, readWaitMs: 10_000 });
  try {
    // Each finishes 20 ms after it starts, past the 1 ms budget: stored, then finished.
    const soon = () => new Promise<typeof real>((resolve) => setTimeout(() => resolve(real), 20));
    for (const id of ids) assert.deepEqual(await pendingView.repoSetupViewOrPending(id, repo, 1, { view: soon }), { pending: true });
    await new Promise((resolve) => setTimeout(resolve, 50));
    for (const id of ids) assert.equal((await pendingView.readPendingRepoSetupView(id, repo))?.prompt.show, true, `${id} is still readable`);
  } finally {
    pendingView.setRepoSetupPendingTimingForTesting(null);
    for (const id of ids) pendingView.dropPendingRepoSetupView(id);
  }
});

test("a view that fails answers no view before the deadline, and no block through the read after it", async () => {
  const repo = checkout();
  const failing = (async () => { throw new Error("git is gone"); }) as unknown as typeof run;
  const before = await pendingView.repoSetupViewOrPending("fail-early", repo, 5_000, { now: NOW, run: failing });
  assert.deepEqual(before, { pending: false, view: null });
  assert.equal(pendingView.hasPendingRepoSetupView("fail-early"), false);

  const hold = gate();
  const failsLater: typeof run = async () => {
    await hold.promise;
    throw new Error("git is gone");
  };
  pendingView.setRepoSetupPendingTimingForTesting({ lifetimeMs: 60_000, readWaitMs: 10_000 });
  try {
    assert.deepEqual(await pendingView.repoSetupViewOrPending("fail-late", repo, 100, { now: NOW, run: failsLater }), { pending: true });
    hold.resolve();
    assert.equal(await pendingView.readPendingRepoSetupView("fail-late", repo), null, "a view that failed after the deadline answers no view");
  } finally {
    hold.resolve();
    pendingView.setRepoSetupPendingTimingForTesting(null);
    pendingView.dropPendingRepoSetupView("fail-late");
  }
});

test("the registration view goes pending within its budget when finding the main checkout itself stalls", async () => {
  // A config only Git can parse (an include) sends the main-checkout lookup to git. A git on
  // PATH that hangs on exactly that lookup, `config --get core.bare`, stalls identity resolution
  // itself, before the setup check reads anything. Run synchronously, that lookup would block the
  // event loop past the deadline; it must instead end at the budget, its child killed.
  const repo = checkout();
  writeFileSync(join(repo, ".git", "extra.cfg"), "[user]\n\tname = t\n");
  execFileSync("git", ["-C", repo, "config", "--add", "include.path", "extra.cfg"], { env: FIXTURE_GIT_ENV });
  const realGit = execFileSync("sh", ["-c", "command -v git"]).toString().trim();
  const sq = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;
  const bin = join(home, `bin-identity-${++counter}`);
  mkdirSync(bin);
  const pidFile = join(bin, "core-bare.pid");
  writeFileSync(join(bin, "git"), `#!/bin/sh
case "$*" in
  *core.bare*) echo $$ > ${sq(pidFile)}; exec sleep 30 ;;
esac
exec ${sq(realGit)} "$@"
`);
  chmodSync(join(bin, "git"), 0o755);
  const path = process.env.PATH;
  const override = process.env.MISSION_GIT_BIN;
  process.env.PATH = `${bin}:${path ?? ""}`;
  process.env.MISSION_GIT_BIN = join(bin, "git");
  try {
    const started = Date.now();
    assert.deepEqual(await pendingView.repoSetupViewOrPending("identity-view", repo, 1_000, { now: NOW }), { pending: true });
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 2_500, `answered at the 1 s budget, after ${elapsed} ms`);
    const pid = await recordedPid(pidFile);
    assert.ok(pid !== null && pid > 0, "the identity lookup reached git");
    pendingView.dropPendingRepoSetupView("identity-view");
    const gone = await until(() => (alive(pid) ? null : true), 5_000);
    assert.equal(gone, true, `the identity lookup's git call (pid ${pid}) was stopped with the entry`);
  } finally {
    pendingView.dropPendingRepoSetupView("identity-view");
    process.env.PATH = path;
    if (override === undefined) delete process.env.MISSION_GIT_BIN;
    else process.env.MISSION_GIT_BIN = override;
  }
});

/** Whether a process with this pid still exists. */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Poll `read` until it returns a value or `ms` passes; the last value either way. */
async function until<T>(read: () => T | null, ms: number): Promise<T | null> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = read();
    if (value !== null || Date.now() > deadline) return value;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}
