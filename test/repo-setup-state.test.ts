import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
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

test("the registration view gives up within its budget and stops its git calls", async () => {
  const repo = checkout();
  const fast = await state.repoSetupViewWithin(repo, 5_000, { now: NOW });
  assert.equal(fast?.prompt.show, true);
  assert.equal(await state.repoSetupViewWithin(repo, 0, { now: NOW }), null);

  // The check's first git call (the checkout probe) hangs for 30 s: a real child that records its
  // pid and keeps it (`exec sleep`), started through the same runner, with the same options and
  // signal, as the real call. The deadline therefore always falls while that child runs.
  const pidFile = join(home, `hang-${++counter}.pid`);
  const hanging: typeof run = (bin, args, opts) =>
    args.includes("--is-inside-work-tree")
      ? run("/bin/sh", ["-c", 'echo $$ > "$0"; exec sleep 30', pidFile], opts)
      : run(bin, args, opts);
  const started = Date.now();
  assert.equal(await state.repoSetupViewWithin(repo, 1_000, { now: NOW, run: hanging }), null);
  assert.ok(Date.now() - started < 3_000, `answered at the budget, after ${Date.now() - started} ms`);
  // `echo $$ > file` creates the file before it writes the pid, so an empty or partial read waits.
  const pid = await until(() => {
    const value = existsSync(pidFile) ? Number(readFileSync(pidFile, "utf8").trim()) : Number.NaN;
    return Number.isInteger(value) && value > 0 ? value : null;
  }, 5_000);
  assert.ok(pid !== null && pid > 0, "the hanging child was started");
  const gone = await until(() => (alive(pid) ? null : true), 5_000);
  assert.equal(gone, true, `the git call (pid ${pid}) was stopped at the deadline`);
});

test("the registration view gives up within its budget when finding the main checkout itself stalls", async () => {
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
    assert.equal(await state.repoSetupViewWithin(repo, 1_000, { now: NOW }), null);
    const elapsed = Date.now() - started;
    assert.ok(elapsed < 2_500, `answered at the 1 s budget, after ${elapsed} ms`);
    const pid = await until(() => {
      const value = existsSync(pidFile) ? Number(readFileSync(pidFile, "utf8").trim()) : Number.NaN;
      return Number.isInteger(value) && value > 0 ? value : null;
    }, 5_000);
    assert.ok(pid !== null && pid > 0, "the identity lookup reached git");
    const gone = await until(() => (alive(pid) ? null : true), 5_000);
    assert.equal(gone, true, `the identity lookup's git call (pid ${pid}) was stopped at the deadline`);
  } finally {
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
