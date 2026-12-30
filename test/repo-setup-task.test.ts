import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";
import { tempDir } from "./temp-root.mjs";
import { FIXTURE_GIT_ENV, initRepoNeedingSetup } from "./helpers/fixture-git-env.ts";

// The setup task filer behind both Starts (docs/repo-setup.md, "The setup task"): the preflight's
// order and refusals, one filing at a time per repository, reserve-first, the workflow choice,
// the dispatch door's answer, and the requeue lock. `gh` is always a fake and no agent launches:
// the dispatch door is a stub that records what it was asked.

const home = realpathSync(tempDir("mission-repo-setup-task-"));
process.env.MISSION_HOME = home;

const { buildApp } = await import("../src/server/routes.ts");
const { Registry } = await import("../src/server/registry.ts");
const { ReviewManager } = await import("../src/server/reviews.ts");
const { QueueManager } = await import("../src/server/queue.ts");
const { TaskManager } = await import("./helpers/task-manager-fixture.ts");
const { closeDb, openDb, getTask } = await import("../src/server/db.ts");
const { ensureToken } = await import("../src/server/auth.ts");
const { run: realRun } = await import("../src/server/util/exec.ts");
const flags = await import("../src/server/feature-flags/index.ts");
const contract = await import("../src/shared/repo-setup.ts");
const { NO_MISTAKES_REVIEW_WORKFLOW_ID } = await import("../src/shared/builtin-workflow.ts");
const { repoSetupKey } = await import("../src/server/repo-setup/state.ts");
const { withRepoSetupLock } = await import("../src/server/repo-setup/guards.ts");
const { repoSetupWorkflowId } = await import("../src/server/repo-setup/task.ts");
const { clearRepositorySetupCache } = await import("../src/server/shaping/builtin/repository-files.ts");
const workflowConfig = await import("../src/server/workflows/config.ts");

after(() => { closeDb(); rmSync(home, { recursive: true, force: true }); });

const registry = new Registry();
const tasks = new TaskManager(registry);
const loopback = { host: "127.0.0.1:7317", "content-type": "application/json" };
const harness = { ...loopback, "x-harness-token": ensureToken() };

/* ----------------------------------------------------------------------- the seams */

/** What the fake `gh pr list` answers: a list, a failure, or a promise the test settles. */
let ghAnswer: () => Promise<{ code: number; stdout: string }> = async () => ({ code: 0, stdout: "[]" });
let ghCalls = 0;
const fakeRun = async (bin: string, args: string[], options: { cwd: string; timeoutMs: number }) => {
  if (bin === "gh") {
    ghCalls++;
    const answer = await ghAnswer();
    return { ...answer, stderr: answer.code === 0 ? "" : "gh: HTTP 502", outcomeUnknown: false, overflowed: false };
  }
  return realRun(bin, args, { ...options, env: FIXTURE_GIT_ENV });
};

/** The dispatch door: records each launch and answers as the test says. */
let doorAnswer: (id: string) => { ok: true } | { ok: false; error: string } = () => ({ ok: true });
const dispatched: string[] = [];
let createFault: (() => void) | null = null;
const fakeTasks = {
  create: (...args: Parameters<typeof tasks.create>) => {
    const fault = createFault;
    createFault = null;
    fault?.();
    return tasks.create(...args);
  },
  prepareCreationPolicy: (input: Parameters<typeof tasks.prepareCreationPolicy>[0]) => tasks.prepareCreationPolicy(input),
  dispatch: async (id: string) => {
    dispatched.push(id);
    const answer = doorAnswer(id);
    return answer.ok ? { ok: true as const, task: getTask(id)! } : { ok: false as const, error: answer.error, task: getTask(id)! };
  },
};
let skillOn = true;
const fakeSkill = () => skillOn
  ? { ok: true as const, command: "/setup" }
  : { ok: false as const, message: "Enable Skills and the setup skill before sending this instruction.", reason: "skills-off" as const };
/** Which workflows' current versions have a Pull Request action, for the workflow choice. */
const withPullRequestAction = new Set<string>();
const { createTestWorkflowRouter } = await import("./helpers/workflow-engine-router.ts");
const fakeWorkflows = createTestWorkflowRouter({
  facts: (id) => ({
    engine: "v1",
    name: id,
    versionId: `${id}:v1`,
    archived: false,
    acceptsEvidence: false,
    opensPullRequest: withPullRequestAction.has(id),
    needsLiveDelivery: false,
  }),
  launchBlock: () => null,
});

const app = buildApp({
  registry, reviews: new ReviewManager(registry), tasks, queues: new QueueManager(registry),
  repoSetupFiler: { tasks: fakeTasks as never, workflows: fakeWorkflows, lookup: { run: fakeRun as never }, check: { run: fakeRun as never }, resolveSkill: fakeSkill as never },
});

const events: string[] = [];
registry.subscribe((event) => { if (event.type === "repo_setup_changed") events.push(event.repoRoot); });

function setFlag(id: string, enabled: boolean) {
  assert.equal(flags.applyFeatureFlagIntent({ kind: "flag", id, enabled }).ok, true);
}
beforeEach(() => {
  setFlag("repo-setup", true);
  setFlag("headless-mode", true);
  openDb().exec("DELETE FROM repo_setup_prompts; DELETE FROM home_dispatch_sessions;");
  clearRepositorySetupCache();
  events.length = 0;
  dispatched.length = 0;
  ghCalls = 0;
  ghAnswer = async () => ({ code: 0, stdout: "[]" });
  doorAnswer = () => ({ ok: true });
  createFault = null;
  skillOn = true;
});

/* --------------------------------------------------------------------- fixtures */

let counter = 0;
/** A repository that needs setup, with a GitHub `origin` and no fetched remote refs. */
function onGitHub(): string {
  const dir = join(home, `repo-${++counter}`);
  mkdirSync(dir);
  initRepoNeedingSetup(dir);
  execFileSync("git", ["-C", dir, "remote", "add", "origin", `https://github.com/acme/repo-${counter}.git`], { env: FIXTURE_GIT_ENV });
  return dir;
}
function commitSetupFiles(dir: string): void {
  mkdirSync(join(dir, ".agents/memory"), { recursive: true });
  writeFileSync(join(dir, "AGENTS.md"), "# Agents\n");
  writeFileSync(join(dir, ".agents/memory/MEMORY.md"), "# Memory\n");
  execFileSync("git", ["-C", dir, "add", "-A"], { env: FIXTURE_GIT_ENV });
  execFileSync("git", ["-C", dir, "-c", "user.email=t@test", "-c", "user.name=t", "commit", "-q", "-m", "setup"], { env: FIXTURE_GIT_ENV });
  clearRepositorySetupCache();
}
const nameOf = (dir: string) => dir.split("/").at(-1)!;
const setupRows = (dir: string) => (openDb().prepare("SELECT task_id FROM repo_setup_tasks WHERE repo_root = ? ORDER BY rowid").all(repoSetupKey(dir)) as Array<{ task_id: string }>).map((r) => r.task_id);
const liveSetupTasks = (dir: string) => setupRows(dir).filter((id) => getTask(id));

const start = (repoRoot: string) => app.request("/api/repos/setup", { method: "POST", headers: loopback, body: JSON.stringify({ repoRoot, choice: "start" }) });

async function homeSession(cwd: string, sessionId: string): Promise<void> {
  const res = await app.request("/dispatch/sessions", {
    method: "POST", headers: harness,
    body: JSON.stringify({ sessionId, harness: "claude", cwd, clientVersion: "1.0.0", source: "resume", entrypoint: "cli", interactive: true, beforeFirstPrompt: false, launcherDisabled: false }),
  });
  assert.equal(res.status, 200);
}
const press = (sessionId: string) => app.request("/dispatch/repo-setup", { method: "POST", headers: harness, body: JSON.stringify({ sessionId, choice: "start" }) });

async function refusal(res: Response, status: number) {
  assert.equal(res.status, status);
  return contract.RepoSetupRefusalSchema.parse(await res.json());
}

/* ------------------------------------------------------------------------- tests */

test("Start files one ship backlog task with the title, label, intent and workflow, reserved first, then dispatches it", async () => {
  const repo = onGitHub();
  const res = await start(repo);
  assert.equal(res.status, 200);
  const answer = contract.RepoSetupChoiceAnswerSchema.parse(await res.json());
  assert.equal(answer.outcome, "filed");
  const task = getTask(answer.task!.id)!;
  assert.equal(task.kind, "ship");
  assert.equal(task.title, `Set up agent context in ${nameOf(repo)}`);
  assert.deepEqual(task.labels, ["agent-setup"]);
  assert.equal(task.intent, contract.repoSetupTaskIntent({ repoName: nameOf(repo), invocation: "/setup" }));
  assert.equal(task.workflowId, NO_MISTAKES_REVIEW_WORKFLOW_ID);
  assert.deepEqual(setupRows(repo), [task.id], "the row names the task under its reserved id");
  assert.deepEqual(dispatched, [task.id]);
  assert.equal(answer.receipt, contract.repoSetupReceipt({ kind: "filed", repoName: nameOf(repo), task: { id: task.id, title: task.title } }));
  assert.equal(answer.view.prompt.hiddenBecause, "task-open");
  assert.ok(events.includes(repoSetupKey(repo)));

  // A second Start, from either surface, answers the open task and files nothing.
  const again = contract.RepoSetupChoiceAnswerSchema.parse(await (await start(repo)).json());
  assert.equal(again.outcome, "existing");
  assert.equal(again.task!.id, task.id);
  await homeSession(repo, "home-existing");
  const fromHome = await press("home-existing");
  assert.equal(fromHome.status, 200);
  const home2 = contract.HomeRepoSetupAnswerSchema.parse(await fromHome.json());
  assert.deepEqual([home2.outcome, home2.task?.id], ["existing", task.id]);
  assert.deepEqual(liveSetupTasks(repo), [task.id]);
});

test("two Starts at once, one from each route, with a slow gh, file exactly one task", async () => {
  const repo = onGitHub();
  await homeSession(repo, "home-race");
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  ghAnswer = async () => { await gate; return { code: 0, stdout: "[]" }; };
  const first = start(repo);
  const second = press("home-race");
  await new Promise((resolve) => setTimeout(resolve, 50));
  release();
  const [a, b] = await Promise.all([first, second]);
  assert.equal(a.status, 200);
  assert.equal(b.status, 200);
  // Whichever took the lock first filed; the other answers that task as existing.
  const answers = [contract.RepoSetupChoiceAnswerSchema.parse(await a.json()), contract.HomeRepoSetupAnswerSchema.parse(await b.json())];
  assert.deepEqual(answers.map((answer) => answer.outcome).sort(), ["existing", "filed"]);
  assert.equal(answers[0]!.task!.id, answers[1]!.task!.id);
  assert.deepEqual(liveSetupTasks(repo), [answers[0]!.task!.id]);
});

test("a home-session Start stamps the task's origin", async () => {
  const repo = onGitHub();
  await homeSession(repo, "home-stamp");
  const answer = contract.HomeRepoSetupAnswerSchema.parse(await (await press("home-stamp")).json());
  assert.equal(answer.outcome, "filed");
  const row = openDb().prepare("SELECT origin_surface, origin_session_id FROM tasks WHERE id = ?").get(answer.task!.id) as { origin_surface: string; origin_session_id: string };
  assert.deepEqual({ ...row }, { origin_surface: "home-session", origin_session_id: "home-stamp" });
});

test("an earlier run's open pull request answers 409 open-pr with its URL on both routes, and files nothing", async () => {
  const repo = onGitHub();
  const url = "https://github.com/acme/x/pull/9";
  ghAnswer = async () => ({ code: 0, stdout: JSON.stringify([{ url, headRefName: "other", body: "", files: [{ path: "docs/AGENTS.md" }] }]) });
  const dashboard = await refusal(await start(repo), 409);
  assert.deepEqual([dashboard.kind, dashboard.url], ["open-pr", url]);
  assert.equal(dashboard.receipt, contract.repoSetupReceipt({ kind: "open-pr", repoName: nameOf(repo), url }));
  await homeSession(repo, "home-open");
  const fromHome = await refusal(await press("home-open"), 409);
  assert.deepEqual([fromHome.kind, fromHome.url], ["open-pr", url]);
  assert.deepEqual(setupRows(repo), []);
});

test("a gh failure, or 1000 open pull requests with no match, answers 503 and files nothing; 1000 holding a match is 409", async () => {
  const repo = onGitHub();
  ghAnswer = async () => ({ code: 1, stdout: "" });
  assert.equal((await refusal(await start(repo), 503)).kind, "unavailable");
  const page = Array.from({ length: 1000 }, (_, i) => ({ url: `https://github.com/acme/x/pull/${i}`, headRefName: "f", body: "", files: [{ path: "src/a.ts" }] }));
  ghAnswer = async () => ({ code: 0, stdout: JSON.stringify(page) });
  assert.equal((await refusal(await start(repo), 503)).kind, "unavailable");
  page[999] = { ...page[999]!, files: [{ path: ".agents/memory/MEMORY.md" }] };
  const matched = await refusal(await start(repo), 409);
  assert.deepEqual([matched.kind, matched.url], ["open-pr", page[999]!.url]);
  assert.deepEqual(setupRows(repo), []);
  // Once GitHub answers clear, the next Start files.
  ghAnswer = async () => ({ code: 0, stdout: "[]" });
  assert.equal(contract.RepoSetupChoiceAnswerSchema.parse(await (await start(repo)).json()).outcome, "filed");
});

test("without a GitHub origin both routes answer 503 with the GitHub-origin receipt, and gh is never asked", async () => {
  const dir = join(home, `plain-origin-${++counter}`);
  mkdirSync(dir);
  initRepoNeedingSetup(dir);
  const res = await refusal(await start(dir), 503);
  assert.equal(res.receipt, contract.repoSetupReceipt({ kind: "unavailable", repoName: nameOf(dir), reason: contract.REPO_SETUP_GITHUB_ORIGIN_REASON }));
  execFileSync("git", ["-C", dir, "remote", "add", "origin", "https://gitlab.com/acme/x.git"], { env: FIXTURE_GIT_ENV });
  await homeSession(dir, "home-gitlab");
  const fromHome = await refusal(await press("home-gitlab"), 503);
  assert.equal(fromHome.error, contract.REPO_SETUP_GITHUB_ORIGIN_REASON);
  assert.equal(ghCalls, 0);
  assert.deepEqual(setupRows(dir), []);
});

test("an open setup task answers existing before the GitHub-origin check, and set-up answers before existing", async () => {
  const repo = onGitHub();
  doorAnswer = () => ({ ok: false, error: "Mission Control is paused" });
  const filed = contract.RepoSetupChoiceAnswerSchema.parse(await (await start(repo)).json());
  assert.equal(filed.outcome, "filed");
  assert.match(filed.receipt, /waiting in the backlog: Mission Control is paused/);
  execFileSync("git", ["-C", repo, "remote", "remove", "origin"], { env: FIXTURE_GIT_ENV });
  ghCalls = 0;
  const existing = contract.RepoSetupChoiceAnswerSchema.parse(await (await start(repo)).json());
  assert.deepEqual([existing.outcome, existing.task!.id], ["existing", filed.task!.id]);
  assert.equal(ghCalls, 0);
  commitSetupFiles(repo);
  assert.equal((await refusal(await start(repo), 409)).kind, "set-up");
});

test("a repository with no commit answers 409 no-commits and files nothing", async () => {
  const dir = join(home, `empty-${++counter}`);
  mkdirSync(dir);
  execFileSync("git", ["init", "-q", "-b", "main", dir], { env: FIXTURE_GIT_ENV });
  assert.equal((await refusal(await start(dir), 409)).kind, "no-commits");
  assert.deepEqual(setupRows(dir), []);
});

test("the skill gate off at filing answers 503 with its fix and files nothing", async () => {
  const repo = onGitHub();
  skillOn = false;
  const res = await refusal(await start(repo), 503);
  assert.equal(res.error, contract.REPO_SETUP_SKILL_FIX);
  assert.deepEqual(setupRows(repo), []);
});

test("reserve first: a create that fails leaves an unused reservation and 503 with no task; the next Start files under a new id", async () => {
  const repo = onGitHub();
  createFault = () => { throw new Error("disk full"); };
  const res = await start(repo);
  assert.equal(res.status, 503);
  const body = await res.json() as Record<string, unknown>;
  assert.equal(body.kind, "unavailable");
  assert.equal(body.task, undefined);
  const [skipped] = setupRows(repo);
  assert.ok(skipped && !getTask(skipped), "the reservation is unused");
  const filed = contract.RepoSetupChoiceAnswerSchema.parse(await (await start(repo)).json());
  assert.equal(filed.outcome, "filed");
  assert.notEqual(filed.task!.id, skipped);
  assert.deepEqual(liveSetupTasks(repo), [filed.task!.id]);
});

test("create under a reserved id is a ship backlog task, idempotent for the same input and refused for another", () => {
  const repo = onGitHub();
  const id = "reserved-setup-id";
  const input = { repoRoot: repo, intent: "i", title: "Set up agent context in x", kind: "ship" as const, labels: ["agent-setup"], workflowId: NO_MISTAKES_REVIEW_WORKFLOW_ID, enabled: false, backlog: true };
  const first = tasks.create(input, { id });
  assert.deepEqual([first.id, first.kind, first.status], [id, "ship", "backlog"]);
  assert.equal(tasks.create(input, { id }).id, id);
  assert.throws(() => tasks.create({ ...input, intent: "other" }, { id }), (error: Error) => error.name === "TaskIdCollisionError" || /already exists/.test(error.message));
});

test("the workflow is the ship default only when its current version has a Pull Request action", () => {
  withPullRequestAction.add("with-pr");
  try {
    workflowConfig.patchWorkflowPolicy({ kindWorkflowDefaults: { ship: "with-pr" } });
    assert.equal(repoSetupWorkflowId(fakeWorkflows), "with-pr");
    workflowConfig.patchWorkflowPolicy({ kindWorkflowDefaults: { ship: "without-pr" } });
    assert.equal(repoSetupWorkflowId(fakeWorkflows), NO_MISTAKES_REVIEW_WORKFLOW_ID);
    workflowConfig.patchWorkflowPolicy({ kindWorkflowDefaults: { ship: null } });
    assert.equal(repoSetupWorkflowId(fakeWorkflows), NO_MISTAKES_REVIEW_WORKFLOW_ID, "no default falls back to the built-in");
  } finally {
    workflowConfig.patchWorkflowPolicy({ kindWorkflowDefaults: {} });
  }
});

test("the real workflow manager reads the built-in No-Mistakes Review's current version as having a Pull Request action", async () => {
  const { WorkflowManager } = await import("../src/server/workflows/manager.ts");
  const manager = new WorkflowManager(registry);
  assert.equal(manager.currentVersionHasPullRequestAction(NO_MISTAKES_REVIEW_WORKFLOW_ID), true);
  assert.equal(manager.currentVersionHasPullRequestAction("no-such-workflow"), false);
});

test("a requeue of a setup task waits for a Start holding the repository's lock", async () => {
  const repo = onGitHub();
  doorAnswer = () => ({ ok: false, error: "held" });
  const filed = contract.RepoSetupChoiceAnswerSchema.parse(await (await start(repo)).json());
  const order: string[] = [];
  let release!: () => void;
  const held = withRepoSetupLock(repoSetupKey(repo), () => new Promise<void>((resolve) => { release = () => { order.push("start decided"); resolve(); }; }));
  const requeued = tasks.requeue(filed.task!.id).then((result) => { order.push("requeue"); return result; });
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.deepEqual(order, [], "the requeue waits for the lock");
  release();
  await held;
  await requeued;
  assert.deepEqual(order, ["start decided", "requeue"]);
});

/* ------------------------------------------- the real dispatch door, requeue and records */

const { fileRepoSetupTask } = await import("../src/server/repo-setup/task.ts");
const { resolveRepoSetupRepoAsync } = await import("../src/server/repo-setup/state.ts");
const { applySkillsConfig } = await import("../src/server/skills/config.ts");

test("the real dispatch door holds a setup task whose skill gate is off after filing: filed, backlog, the gate's fix", async () => {
  const repo = onGitHub();
  // Filing sees the skill on; the door then reads the real config, where Skills are off.
  applySkillsConfig({ enabled: false });
  const result = await fileRepoSetupTask(
    { repo: await resolveRepoSetupRepoAsync(repo), origin: { surface: "dashboard" }, start: true },
    { tasks, workflows: fakeWorkflows, lookup: { run: fakeRun as never }, check: { run: fakeRun as never }, resolveSkill: fakeSkill as never, announce: () => {} },
  );
  assert.equal(result.kind, "filed");
  if (result.kind !== "filed") return;
  assert.equal(result.held, contract.REPO_SETUP_SKILL_FIX);
  assert.equal(getTask(result.task.id)?.status, "backlog");
  assert.equal(getTask(result.task.id)?.worktreePath, null);
});

test("a requeued older failed setup task returns to the backlog beside an open one, where its launch recheck answers existing", async () => {
  const repo = onGitHub();
  doorAnswer = () => ({ ok: false, error: "held" });
  const first = contract.RepoSetupChoiceAnswerSchema.parse(await (await start(repo)).json());
  const older = getTask(first.task!.id)!;
  // The older one failed; a newer one was filed and is open.
  registry.upsertTask({ ...older, status: "failed", error: "boom", updatedAt: Date.now() });
  const second = contract.RepoSetupChoiceAnswerSchema.parse(await (await start(repo)).json());
  assert.equal(second.outcome, "filed");
  const requeued = await tasks.requeue(older.id);
  assert.equal(requeued.ok, true, requeued.error);
  assert.equal(getTask(older.id)?.status, "backlog");
  const { repoSetupLaunchRecheck } = await import("../src/server/repo-setup/guards.ts");
  await assert.rejects(repoSetupLaunchRecheck(getTask(older.id)!, { run: fakeRun as never, resolveSkill: fakeSkill as never }), /already open/);
});

test("a cancelled setup task's recorded pull request: open on GitHub is 409 with its URL; absent from the list, Start files", async () => {
  const repo = onGitHub();
  doorAnswer = () => ({ ok: false, error: "held" });
  const first = contract.RepoSetupChoiceAnswerSchema.parse(await (await start(repo)).json());
  registry.upsertTask({ ...getTask(first.task!.id)!, status: "cancelled", updatedAt: Date.now() });
  const url = "https://github.com/acme/recorded/pull/5";
  openDb().prepare("INSERT INTO repo_setup_prs (task_id, pr_url, recorded_at) VALUES (?, ?, ?)").run(first.task!.id, url, Date.now());
  ghAnswer = async () => ({ code: 0, stdout: JSON.stringify([{ url, headRefName: "feature/x", body: "", files: [{ path: "src/a.ts" }] }]) });
  const open = await refusal(await start(repo), 409);
  assert.deepEqual([open.kind, open.url], ["open-pr", url]);
  ghAnswer = async () => ({ code: 0, stdout: "[]" });
  const filed = contract.RepoSetupChoiceAnswerSchema.parse(await (await start(repo)).json());
  assert.equal(filed.outcome, "filed");
  assert.notEqual(filed.task!.id, first.task!.id);
});

test("a git failure in the check answers 503 unavailable on both routes, and files nothing", async () => {
  const repo = onGitHub();
  const failingGit = async (bin: string, args: string[], options: { cwd: string; timeoutMs: number }) =>
    args.includes("--is-inside-work-tree") ? fakeRun(bin, args, options) : { code: 128, stdout: "", stderr: "fatal: broken", outcomeUnknown: false, overflowed: false };
  const failing = buildApp({
    registry, reviews: new ReviewManager(registry), tasks, queues: new QueueManager(registry),
    repoSetupFiler: { tasks: fakeTasks as never, workflows: fakeWorkflows, lookup: { run: fakeRun as never }, check: { run: failingGit as never }, resolveSkill: fakeSkill as never },
  });
  const dashboard = await failing.request("/api/repos/setup", { method: "POST", headers: loopback, body: JSON.stringify({ repoRoot: repo, choice: "start" }) });
  assert.equal((await refusal(dashboard, 503)).kind, "unavailable");
  const homeReg = await failing.request("/dispatch/sessions", {
    method: "POST", headers: harness,
    body: JSON.stringify({ sessionId: "home-gitfail", harness: "claude", cwd: repo, clientVersion: "1.0.0", source: "resume", entrypoint: "cli", interactive: true, beforeFirstPrompt: false, launcherDisabled: false }),
  });
  assert.equal(homeReg.status, 200);
  const fromHome = await failing.request("/dispatch/repo-setup", { method: "POST", headers: harness, body: JSON.stringify({ sessionId: "home-gitfail", choice: "start" }) });
  assert.equal((await refusal(fromHome, 503)).kind, "unavailable");
  assert.deepEqual(setupRows(repo), []);
});

test("an unreadable GitHub list (not JSON, not a list, an entry with no URL) answers 503 and files nothing", async () => {
  const repo = onGitHub();
  for (const stdout of ["<html>rate limited</html>", JSON.stringify({ message: "Not Found" }), JSON.stringify([{ headRefName: "x", body: "", files: [] }])]) {
    ghAnswer = async () => ({ code: 0, stdout });
    const res = await refusal(await start(repo), 503);
    assert.equal(res.kind, "unavailable", stdout);
    assert.match(res.error, /could not be read/, stdout);
  }
  assert.deepEqual(setupRows(repo), []);
});

test("the real dispatch door holds a setup task whose intent names another harness's invocation; a matching one passes the gate", async () => {
  const { skillInvocationForAgent } = await import("../src/server/skills/invoke.ts");
  const { repoSetupDispatchBlock, repoSetupLaunchRecheck } = await import("../src/server/repo-setup/guards.ts");
  applySkillsConfig({ enabled: true, skills: { setup: true } });
  try {
    const repo = onGitHub();
    const claude = skillInvocationForAgent("claude", "setup");
    const codex = skillInvocationForAgent("codex", "setup");
    assert.ok(claude.ok && codex.ok && claude.command !== codex.command, "the two harnesses speak different invocations");
    if (!claude.ok || !codex.ok) return;
    // Filed for Codex, then running on Claude: its intent tells the agent a command Claude does not speak.
    const id = `setup-harness-${counter}`;
    openDb().prepare("INSERT INTO repo_setup_tasks (task_id, repo_root, filed_at) VALUES (?, ?, ?)").run(id, repoSetupKey(repo), Date.now());
    const filedForCodex = contract.repoSetupTaskIntent({ repoName: nameOf(repo), invocation: codex.command });
    tasks.create({
      repoRoot: repo, intent: filedForCodex, title: contract.repoSetupTaskTitle(nameOf(repo)), kind: "ship", agent: "claude",
      labels: [contract.REPO_SETUP_TASK_LABEL], workflowId: null, enabled: false, backlog: true,
    }, { id });
    const door = await tasks.dispatch(id, { overrideDisabled: true });
    assert.equal(door.ok, false);
    assert.match(door.ok ? "" : door.error ?? "", /filed for another harness.*does not match Claude/);
    const held = getTask(id)!;
    assert.equal(held.status, "backlog", "left in the backlog");
    assert.equal(held.worktreePath, null, "no worktree");
    assert.equal(held.sessionId, null, "no session");

    // The same task with Claude's own invocation passes the gate, and its launch recheck goes on to
    // the pull request lookup (a clear fake list), so the refusal above is the mismatch alone.
    const matching = { ...held, intent: contract.repoSetupTaskIntent({ repoName: nameOf(repo), invocation: claude.command }) };
    assert.equal(repoSetupDispatchBlock(matching), null);
    ghCalls = 0;
    const launch = await repoSetupLaunchRecheck(matching, { run: fakeRun as never });
    assert.ok(launch?.firstStepBlock.includes(contract.REPO_SETUP_FIRST_STEP_HEADING));
    assert.equal(ghCalls, 1, "the lookup ran");
  } finally {
    applySkillsConfig({ enabled: false });
  }
});
