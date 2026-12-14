// The daemon side of `mctl run`: `POST /dispatch/run` checks a request with the dashboard's own
// dispatch checks and files the task through its creation, and `GET /dispatch/runs/:taskId` reads
// where the launch stands. The CLI side is pinned in mctl-run.test.ts against a fake daemon.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { after, beforeEach, mock, test } from "node:test";
import { tempDir } from "./temp-root.mjs";

// Above the imports: `openDb` refuses a state dir this file did not name.
const home = realpathSync(tempDir("mission-home-dispatch-run-"));
process.env.MISSION_HOME = home;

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
const shared = await import("../src/shared/home-dispatch-run.ts");
const watch = await import("../src/shared/home-dispatch-run-watch.ts");
const { CONDUCTOR_UNAVAILABLE_DETAIL } = await import("../src/shared/conductor-integration.ts");

after(() => { closeDb(); rmSync(home, { recursive: true, force: true }); });

const registry = new Registry();
const tasks = new TaskManager(registry);
const workflows = new WorkflowManager(registry, new PersonaManager(registry).store);
const app = buildApp({ registry, reviews: new ReviewManager(registry), tasks, queues: new QueueManager(registry), workflows });
const headers = { host: "127.0.0.1:7317", "x-harness-token": ensureToken(), "content-type": "application/json" };
const post = (path: string, body: unknown) => app.request(path, { method: "POST", headers, body: JSON.stringify(body) });

const repo = join(home, "repo");
mkdirSync(repo, { recursive: true });
execFileSync("git", ["init", "-q", repo]);
const plain = join(home, "plain");
mkdirSync(plain);

beforeEach(() => {
  assert.equal(flags.applyFeatureFlagIntent({ kind: "flag", id: "headless-mode", enabled: true }).ok, true);
  // The fixture repository is untrusted, so an After work workflow cannot arm until a test trusts it.
  patchWorkflowPolicy({ autoTrustRepos: false, repoAllowlist: [] });
  mock.restoreAll();
});

test("a dry run resolves the kind's defaults, marks them, and creates nothing", async () => {
  const before = registry.listTasks().length;
  // No After work named: the kind's default is a delivery Workflow, which an untrusted repository refuses (below).
  const res = await post("/dispatch/run", { prompt: "fix the flaky login test", repo, dryRun: true, workflowId: null });
  assert.equal(res.status, 200);
  const answer = shared.RunAnswerSchema.parse(await res.json());
  assert.equal(answer.preview, true);
  assert.equal(answer.task, undefined);
  assert.deepEqual([answer.plan.kind.value, answer.plan.kind.default], ["ship", true]);
  assert.deepEqual([answer.plan.afterWork.value, answer.plan.afterWork.default], [null, false]);
  assert.equal(answer.plan.provider.default, true);
  assert.equal(answer.plan.model.default, true);
  assert.equal(registry.listTasks().length, before, "a preview files nothing");
});

test("the dashboard's refusals reach the CLI as invalid or refused, before anything is created", async () => {
  const before = registry.listTasks().length;
  const pipeline = await post("/dispatch/run", { prompt: "x", repo, kind: "pipeline", dryRun: true });
  assert.equal(pipeline.status, 400);
  const refusal = shared.RunRefusalSchema.parse(await pipeline.json());
  assert.deepEqual([refusal.code, refusal.error], ["invalid", CONDUCTOR_UNAVAILABLE_DETAIL]);

  const notRepo = await post("/dispatch/run", { prompt: "x", repo: plain, workflowId: null, dryRun: true });
  assert.equal(notRepo.status >= 400, true);
  shared.RunRefusalSchema.parse(await notRepo.json());

  // The kind's default After work is a delivery Workflow, which an untrusted repository cannot arm.
  const untrusted = await post("/dispatch/run", { prompt: "x", repo, dryRun: true });
  assert.equal(untrusted.status, 409);
  const trust = shared.RunRefusalSchema.parse(await untrusted.json());
  assert.equal(trust.code, "refused");
  assert.equal(typeof trust.fix, "string", "a trust refusal names the grant that clears it");
  assert.equal(registry.listTasks().length, before);

  const unknownField = await post("/dispatch/run", { prompt: "x", repo, surprise: true });
  assert.equal(unknownField.status, 400);
});

test("a real run files the task through creation, stamps mctl as its origin, and answers its ids", async () => {
  // Starting would launch a real agent; file the same task as a shelved backlog row instead.
  const create = tasks.create.bind(tasks);
  const filed: unknown[] = [];
  mock.method(tasks, "create", (...args: Parameters<typeof tasks.create>) => {
    filed.push(args[0]);
    return create({ ...args[0], backlog: true, enabled: false }, ...(args.slice(1) as [never, never, never, never, never]));
  });
  const res = await post("/dispatch/run", { prompt: "fix the flaky login test", repo, kind: "scout", workflowId: null });
  assert.equal(res.status, 200, await res.clone().text());
  const answer = shared.RunAnswerSchema.parse(await res.json());
  assert.equal(answer.preview, false);
  assert.ok(answer.task);
  assert.equal(registry.getTask(answer.task.id)?.kind, "scout");
  const origin = openDb().prepare("SELECT origin_surface FROM tasks WHERE id = ?").get(answer.task.id) as { origin_surface: string | null };
  assert.equal(origin.origin_surface, "mctl");
  assert.equal(filed.length, 1);
});

test("the status route reads a task by id, and 404s one the daemon does not hold", async () => {
  const missing = await app.request("/dispatch/runs/no-such-task", { headers });
  assert.equal(missing.status, 404);
  const task = tasks.create({ repoRoot: repo, intent: "a held task", kind: "scout", backlog: true, enabled: false, workflowId: null });
  const read = await app.request("/dispatch/runs/" + task.id, { headers });
  assert.equal(read.status, 200);
  const status = shared.RunStatusSchema.parse(await read.json());
  assert.equal(status.task.id, task.id);
  assert.equal(status.outcome, "starting", "a task that has no session yet is still starting");
});

test("the catalog reports slugs it gave out that no listed item holds, so a client can refuse them", async () => {
  const { APP_CONFIG_ENTRIES } = await import("../src/shared/app-config-entries.ts");
  const { setAppConfig } = await import("../src/server/db.ts");
  setAppConfig(APP_CONFIG_ENTRIES.dispatchCatalogSlugs, { repos: { "/gone/api": "api" } });
  const res = await app.request("/dispatch/catalog/repos", { headers });
  assert.equal(res.status, 200);
  const body = (await res.json()) as { repos: Array<{ slug: string }>; retired?: string[] };
  assert.ok(body.retired?.includes("api"), "the slug of a repository that left is reported");
  assert.equal(body.repos.some((repo) => repo.slug === "api"), false);
  const kinds = (await (await app.request("/dispatch/catalog/kinds", { headers })).json()) as { retired?: string[] };
  assert.equal(kinds.retired, undefined, "a catalog with nothing retired carries no field");
});

test("a catalog read in flight keeps the slugs another request issued while it scanned", async () => {
  const { APP_CONFIG_ENTRIES } = await import("../src/shared/app-config-entries.ts");
  const { getAppConfig, setAppConfig } = await import("../src/server/db.ts");
  setAppConfig(APP_CONFIG_ENTRIES.dispatchCatalogSlugs, {});
  const pending = app.request("/dispatch/catalog/repos", { headers });
  // Another request issues a slug in a different catalog while the repository scan is still awaited.
  setAppConfig(APP_CONFIG_ENTRIES.dispatchCatalogSlugs, { personas: { "p-1": "reviewer" } });
  const res = await pending;
  assert.equal(res.status, 200);
  const shown = (await res.json()) as { repos: Array<{ slug: string; path: string }> };
  const stored = getAppConfig(APP_CONFIG_ENTRIES.dispatchCatalogSlugs) ?? {};
  assert.equal(stored.personas?.["p-1"], "reviewer", "the slug issued meanwhile is not overwritten");
  for (const row of shown.repos) assert.equal(stored.repos?.[row.path], row.slug, "a repository slug that was shown is stored");
});

test("the events route streams a task's timeline and closes after the ending", async () => {
  const missing = await app.request("/dispatch/runs/no-such-task/events", { headers });
  assert.equal(missing.status, 404);
  const task = tasks.create({ repoRoot: repo, intent: "a task that failed", kind: "scout", backlog: true, enabled: false, workflowId: null });
  registry.upsertTask({ ...registry.getTask(task.id)!, status: "failed", error: "worktree is dirty", updatedAt: Date.now(), completedAt: Date.now() });
  const res = await app.request("/dispatch/runs/" + task.id + "/events", { headers });
  assert.equal(res.status, 200);
  assert.match(res.headers.get("content-type") ?? "", /text\/event-stream/);
  // The stream ends on its own once the ending is sent, so reading the whole body terminates.
  const events = (await res.text()).split("\n").filter((l) => l.startsWith("data:")).map((l) => watch.RunWatchEventSchema.parse(JSON.parse(l.slice(5))));
  assert.deepEqual(events.map((e) => e.kind), ["state", "end"]);
  const last = events.at(-1)!;
  assert.deepEqual(last.kind === "end" && [last.outcome, last.reason], ["failed", "worktree is dirty"]);
});

test("the events route is behind the headless-mode flag and the token", async () => {
  const noToken = await app.request("/dispatch/runs/x/events", { headers: { host: headers.host } });
  assert.equal(noToken.status, 401);
  assert.equal(flags.applyFeatureFlagIntent({ kind: "flag", id: "headless-mode", enabled: false }).ok, true);
  const off = await app.request("/dispatch/runs/x/events", { headers });
  assert.equal(off.status, 404);
  assert.equal(((await off.json()) as { feature?: string }).feature, "headless-mode");
});

test("the live facts keep only this task's reports, runs and questions, and the stream sends each event once", async () => {
  const { liveRunWatchFacts } = await import("../src/server/home-dispatch/run-watch.ts");
  const dispatchedAt = Date.now() - 10_000;
  const task = tasks.create({ repoRoot: repo, intent: "a watched task", kind: "scout", backlog: true, enabled: false, workflowId: null });
  const base = { ...registry.getTask(task.id)!, status: "running" as const, sessionId: "sess-mine", dispatchedAt, updatedAt: Date.now() };
  registry.upsertTask(base);
  const report = (id: string, createdAt: number) => ({ id, title: id, body: id, createdAt });
  const run = (id: string, sessionId: string, startedAt?: number) =>
    ({ id, sessionId, startedAt, workflowId: "wf", workflowName: "Flow", status: "running", updatedAt: dispatchedAt + 1 });
  const reviews = [{ id: "q-old", title: "old", createdAt: dispatchedAt - 1 }, { id: "q-new", title: "new", createdAt: dispatchedAt + 1 }];
  const sessions = new Map([["sess-mine", { state: "running", prUrl: "https://github.com/acme/app/pull/7", prNumber: 7 }]]);
  const deps = {
    registry: {
      getTask: (id: string) => (id === task.id ? registry.getTask(id) : undefined),
      getSession: (id: string) => sessions.get(id),
      actionablePendingReviews: (sessionId: string) => (sessionId === "sess-mine" ? reviews : []),
      subscribe: () => () => {},
    },
    reports: { listForSession: (sessionId: string) => (sessionId === "sess-mine" ? [report("before", dispatchedAt - 1), report("after", dispatchedAt + 1)] : [report("other", dispatchedAt + 1)]) },
    workflows: { runs: () => [run("mine", "sess-mine", dispatchedAt + 2), run("stale", "sess-mine", dispatchedAt - 5), run("theirs", "sess-other", dispatchedAt + 2), run("unstamped", "sess-mine")] },
  } as unknown as Parameters<typeof liveRunWatchFacts>[0];

  const facts = liveRunWatchFacts(deps, task.id)!;
  assert.deepEqual(facts.reports.map((r) => r.id), ["after"], "a report from before the dispatch is not this run's");
  assert.deepEqual(facts.runs.map((r) => r.id).sort(), ["mine", "unstamped"], "another session's run and one that began before the dispatch are left out");
  assert.deepEqual(facts.pending.map((r) => r.id), ["q-new"], "a question from before the dispatch is not this run's");
  assert.deepEqual(facts.session, { state: "running", prUrl: "https://github.com/acme/app/pull/7", prNumber: 7 });
  assert.equal(liveRunWatchFacts(deps, "no-such-task"), null);
});

test("an open stream sends a later change without resending earlier events, and closes when the task is deleted", async () => {
  const task = tasks.create({ repoRoot: repo, intent: "a task watched live", kind: "scout", backlog: true, enabled: false, workflowId: null });
  registry.upsertTask({ ...registry.getTask(task.id)!, status: "running", updatedAt: Date.now() });
  const res = await app.request("/dispatch/runs/" + task.id + "/events", { headers });
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let text = "";
  const read = async (until: (seen: string) => boolean) => {
    while (!until(text)) {
      const chunk = await reader.read();
      if (chunk.done) return false;
      text += decoder.decode(chunk.value, { stream: true });
    }
    return true;
  };
  // Only complete frames are parsed: a read can end anywhere, and what follows the last blank line is unfinished.
  const parsed = () => text.split("\n\n").slice(0, -1).flatMap((frame) => frame.split("\n").filter((l) => l.startsWith("data:"))).map((l) => watch.RunWatchEventSchema.parse(JSON.parse(l.slice(5))));
  const kinds = () => parsed().map((e) => e.kind);
  assert.equal(await read((seen) => /data:[^\n]*\n\n/.test(seen)), true);
  assert.deepEqual(kinds(), ["state"]);
  // A later change wakes the loop; the state event already sent is not sent again.
  registry.upsertTask({ ...registry.getTask(task.id)!, status: "failed", error: "worktree is dirty", updatedAt: Date.now() + 1, completedAt: Date.now() + 1 });
  assert.equal(await read((seen) => /"kind":"end"[^\n]*\n\n/.test(seen)), true);
  const keys = parsed().map((e) => e.key);
  assert.equal(new Set(keys).size, keys.length, "no event is sent twice");
  assert.equal(kinds().at(-1), "end");
  assert.equal((await reader.read()).done, true, "the stream closes after the ending");

  const doomed = tasks.create({ repoRoot: repo, intent: "a task deleted mid-watch", kind: "scout", backlog: true, enabled: false, workflowId: null });
  registry.upsertTask({ ...registry.getTask(doomed.id)!, status: "running", updatedAt: Date.now() });
  const second = (await app.request("/dispatch/runs/" + doomed.id + "/events", { headers })).body!.getReader();
  assert.equal((await second.read()).done, false);
  registry.removeTask(doomed.id);
  for (;;) if ((await second.read()).done) break;
});

test("an After work run whose session went away still belongs to the watch once it has been matched", async () => {
  const { liveRunWatchFacts } = await import("../src/server/home-dispatch/run-watch.ts");
  const dispatchedAt = Date.now() - 10_000;
  const task = tasks.create({ repoRoot: repo, intent: "a task with orphaned After work", kind: "scout", backlog: true, enabled: false, workflowId: null });
  registry.upsertTask({ ...registry.getTask(task.id)!, status: "done", sessionId: "sess-mine", dispatchedAt, updatedAt: Date.now() });
  const live = { id: "mine", sessionId: "sess-mine", startedAt: dispatchedAt + 1, workflowId: "wf", workflowName: "Flow", status: "running", updatedAt: dispatchedAt + 2 };
  const unrelated = { id: "other", sessionId: null, startedAt: dispatchedAt + 1, workflowId: "wf", workflowName: "Flow", status: "blocked", updatedAt: dispatchedAt + 2 };
  let runs: unknown[] = [live, unrelated];
  const deps = {
    registry: { getTask: (id: string) => registry.getTask(id), getSession: () => undefined, actionablePendingReviews: () => [], subscribe: () => () => {} },
    reports: { listForSession: () => [] },
    workflows: { runs: () => runs },
  } as unknown as Parameters<typeof liveRunWatchFacts>[0];
  const known = new Set<string>();
  assert.deepEqual(liveRunWatchFacts(deps, task.id, known)!.runs.map((r) => r.id), ["mine"]);
  // The session goes: orphanBinding clears the run's sessionId and blocks it. It is still this task's run.
  runs = [{ ...live, sessionId: null, status: "blocked" }, unrelated];
  assert.deepEqual(liveRunWatchFacts(deps, task.id, known)!.runs.map((r) => [r.id, r.status]), [["mine", "blocked"]]);
  assert.deepEqual(liveRunWatchFacts(deps, task.id)!.runs, [], "a watch that never matched the run cannot claim it");
});
