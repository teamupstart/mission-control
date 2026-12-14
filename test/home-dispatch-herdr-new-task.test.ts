// The Herdr app's New task dialog: `POST /dispatch/herdr/options` and `POST /dispatch/herdr/tasks`.
// They give a caller with no home session the pages and the filing a confirmed draft gets.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, beforeEach, mock, test } from "node:test";
import { tempDir } from "./temp-root.mjs";

// Above the imports: `openDb` refuses a state dir this file did not name.
const home = realpathSync(tempDir("mission-home-herdr-new-task-"));
process.env.MISSION_HOME = home;
// The dialog offers an agent only when its binary resolves: two stand-ins make "can run now" certain.
const fakeBin = (name: string): string => {
  const path = join(home, name);
  writeFileSync(path, "#!/bin/sh\nexit 0\n");
  chmodSync(path, 0o755);
  return path;
};
process.env.MISSION_CLAUDE_BIN = fakeBin("fake-claude");
process.env.MISSION_CODEX_BIN = fakeBin("fake-codex");

const { buildApp } = await import("../src/server/routes.ts");
const { Registry } = await import("../src/server/registry.ts");
const { ReviewManager } = await import("../src/server/reviews.ts");
const { QueueManager } = await import("../src/server/queue.ts");
const { PersonaManager } = await import("../src/server/workflows/personas.ts");
const { WorkflowManager } = await import("../src/server/workflows/manager.ts");
const { TaskManager } = await import("./helpers/task-manager-fixture.ts");
const { closeDb, openDb } = await import("../src/server/db.ts");
const { ensureToken } = await import("../src/server/auth.ts");
const flags = await import("../src/server/feature-flags/index.ts");
const { patchWorkflowPolicy } = await import("../src/server/workflows/config.ts");
const { HomeDispatchOptionsResponseSchema } = await import("../src/shared/home-dispatch.ts");
const { HerdrNewTaskResultSchema } = await import("../src/shared/herdr-tree.ts");
const { launcherModels } = await import("../src/shared/launcher-choices.ts");

after(() => { closeDb(); rmSync(home, { recursive: true, force: true }); });

const registry = new Registry();
const tasks = new TaskManager(registry);
const app = buildApp({
  registry,
  reviews: new ReviewManager(registry),
  tasks,
  queues: new QueueManager(registry),
  workflows: new WorkflowManager(registry, new PersonaManager(registry).store),
});
const headers = { host: "127.0.0.1:7317", "x-harness-token": ensureToken(), "content-type": "application/json" };
const post = (path: string, body: unknown) => app.request(path, { method: "POST", headers, body: JSON.stringify(body) });

function git(path: string): string {
  mkdirSync(path, { recursive: true });
  execFileSync("git", ["init", "-q", path]);
  return realpathSync(path);
}
const repo = git(join(home, "repo"));
const plain = join(home, "plain");
mkdirSync(plain);

let dispatched: string[] = [];
let dispatchResult: { ok: true } | { ok: false; error: string } = { ok: true };

beforeEach(() => {
  assert.equal(flags.applyFeatureFlagIntent({ kind: "flag", id: "headless-mode", enabled: true }).ok, true);
  patchWorkflowPolicy({ autoTrustRepos: false, repoAllowlist: [] });
  mock.restoreAll();
  dispatched = [];
  dispatchResult = { ok: true };
  // Starting a task would launch a real agent; record the call instead.
  mock.method(tasks, "dispatch", async (id: string) => {
    dispatched.push(id);
    return dispatchResult.ok ? { ok: true as const, task: registry.getTask(id)! } : { ok: false as const, error: dispatchResult.error };
  });
});

const row = (id: string) =>
  openDb()
    .prepare("SELECT status, kind, agent, repo_root, intent, origin_surface, origin_repo, origin_session_id FROM tasks WHERE id = ?")
    .get(id) as Record<string, unknown>;
const taskCount = () => (openDb().prepare("SELECT count(*) AS n FROM tasks").get() as { n: number }).n;

// ---- options ---------------------------------------------------------------------------

test("options answers the dialog's pages for a cwd with no home session, and names the agents once a kind is picked", async () => {
  const first = await post("/dispatch/herdr/options", { cwd: repo });
  assert.equal(first.status, 200, await first.clone().text());
  const pages = HomeDispatchOptionsResponseSchema.parse(await first.json());
  assert.ok(pages.questions.length > 0);
  assert.equal(pages.agents, undefined, "the agent slot needs a kind");

  const kinded = HomeDispatchOptionsResponseSchema.parse(await (await post("/dispatch/herdr/options", { cwd: repo, kind: "ship" })).json());
  assert.ok((kinded.agents?.length ?? 0) > 0, "a kind brings the agents that can run it");
  assert.ok(kinded.kindAgent);
  for (const agent of kinded.agents ?? []) {
    assert.deepEqual(agent.models, launcherModels(agent.value), `${agent.label} offers the catalog a filed model is checked against`);
  }
});

test("options asks for a repo only where the cwd is not one", async () => {
  const ids = async (cwd: string) =>
    HomeDispatchOptionsResponseSchema.parse(await (await post("/dispatch/herdr/options", { cwd })).json()).questions.map((q) => q.id);
  assert.ok(!(await ids(repo)).includes("repo"));
});

test("options refuses a body it does not know", async () => {
  assert.equal((await post("/dispatch/herdr/options", {})).status, 400);
  assert.equal((await post("/dispatch/herdr/options", { cwd: repo, kind: "nonsense" })).status, 400);
  assert.equal((await post("/dispatch/herdr/options", { cwd: repo, entry: "chip" })).status, 400, "the entry is always the command's");
});

// ---- filing ----------------------------------------------------------------------------

test("a backlog task is filed for the repo that holds the cwd, stamped as an mctl task, and not started", async () => {
  const res = await post("/dispatch/herdr/tasks", { kind: "ship", words: "clean up logging", when: "backlog", cwd: repo });
  assert.equal(res.status, 200, await res.clone().text());
  const result = HerdrNewTaskResultSchema.parse(await res.json());
  assert.equal(result.started, false);
  assert.deepEqual(dispatched, []);
  const filed = row(result.taskId);
  assert.equal(filed.repo_root, repo);
  assert.equal(filed.kind, "ship");
  assert.match(String(filed.intent), /clean up logging/);
  assert.deepEqual({ surface: filed.origin_surface, repo: filed.origin_repo, session: filed.origin_session_id }, { surface: "mctl", repo, session: null });
});

test("`now` files the task and starts it the way dispatch_task does", async () => {
  const res = await post("/dispatch/herdr/tasks", { kind: "ship", words: "start me", when: "now", repo, workflowId: "none" });
  assert.equal(res.status, 200, await res.clone().text());
  const result = HerdrNewTaskResultSchema.parse(await res.json());
  assert.equal(result.started, true);
  assert.deepEqual(dispatched, [result.taskId]);
});

test("a start that fails leaves the task filed and answers 409 with its id", async () => {
  dispatchResult = { ok: false, error: "launch is on hold" };
  const res = await post("/dispatch/herdr/tasks", { kind: "ship", words: "held", when: "now", repo, workflowId: "none" });
  assert.equal(res.status, 409);
  const body = (await res.json()) as { error: string; taskId: string; started: boolean };
  assert.deepEqual({ error: body.error, started: body.started }, { error: "launch is on hold", started: false });
  assert.equal(row(body.taskId).repo_root, repo, "the task exists, so the person can start it from the backlog");
});

test("a repo is a path, or a folder name the workspace knows, and a bad one is refused in words", async () => {
  const before = taskCount();
  const missing = await post("/dispatch/herdr/tasks", { kind: "ship", words: "x", when: "backlog", repo: join(home, "nope") });
  assert.equal(missing.status, 400);
  assert.match(((await missing.json()) as { error: string }).error, /not a repository/);
  const unknown = await post("/dispatch/herdr/tasks", { kind: "ship", words: "x", when: "backlog", repo: "no-such-repo-name" });
  assert.equal(unknown.status, 400);
  assert.match(((await unknown.json()) as { error: string }).error, /unknown repository/);
  const none = await post("/dispatch/herdr/tasks", { kind: "ship", words: "x", when: "backlog", cwd: plain });
  assert.equal(none.status, 400);
  assert.equal(((await none.json()) as { error: string }).error, "the task needs a repo");
  assert.equal(taskCount(), before, "nothing was filed");
});

test("the refusals a confirmed draft gives apply: no backlog for chat, an agent that cannot run, a model that is not its", async () => {
  const before = taskCount();
  const chat = await post("/dispatch/herdr/tasks", { kind: "chat", words: "x", when: "backlog", repo });
  assert.equal(chat.status, 400);
  const model = await post("/dispatch/herdr/tasks", { kind: "ship", words: "x", when: "backlog", repo, agent: "claude", model: "definitely-not-a-model" });
  assert.equal(model.status, 400);
  const workflow = await post("/dispatch/herdr/tasks", { kind: "ship", words: "x", when: "backlog", repo, workflowId: "no-such-workflow" });
  assert.ok(workflow.status >= 400 && workflow.status < 500, String(workflow.status));
  assert.equal(taskCount(), before, "nothing was filed");
});

test("an empty description or an unknown field does not parse", async () => {
  assert.equal((await post("/dispatch/herdr/tasks", { kind: "ship", words: "   ", when: "now", repo })).status, 400);
  assert.equal((await post("/dispatch/herdr/tasks", { kind: "ship", words: "x", when: "now", repo, sessionId: "s1" })).status, 400);
  assert.equal((await post("/dispatch/herdr/tasks", { kind: "ship", words: "x", repo })).status, 400, "when is required");
});

test("a pinned agent is kept on the task", async () => {
  const res = await post("/dispatch/herdr/tasks", { kind: "ship", words: "use codex", when: "backlog", repo, agent: "codex" });
  assert.equal(res.status, 200, await res.clone().text());
  assert.equal(row(HerdrNewTaskResultSchema.parse(await res.json()).taskId).agent, "codex");
});
