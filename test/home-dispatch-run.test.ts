// The daemon side of `mctl run`: `POST /dispatch/run` checks a request with the dashboard's own
// dispatch checks and files the task through its creation, and `GET /dispatch/runs/:taskId` reads
// where the launch stands. The CLI side is pinned in mctl-run.test.ts against a fake daemon.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { after, beforeEach, mock, test } from "node:test";
import { mkTask } from "./helpers/session-fixture.ts";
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
const { SessionListSchema } = await import("../src/shared/home-dispatch-sessions.ts");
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

// ---- the rest of the dispatch form: shelve, dependencies, priority, labels, repositories, call sign ----

const other = join(home, "other-repo");
mkdirSync(other, { recursive: true });
execFileSync("git", ["init", "-q", other]);

test("a shelved run files a backlog task with its priority, labels, call sign and dependency, and names what it waits on", async () => {
  const dependency = tasks.create({ repoRoot: repo, intent: "migrate the billing tables", kind: "scout", backlog: true, enabled: false, workflowId: null });
  const res = await post("/dispatch/run", {
    prompt: "ship the report",
    repo,
    kind: "scout",
    workflowId: null,
    shelve: true,
    priority: "high",
    labels: ["billing", " Billing ", "q4"],
    dependsOn: [dependency.id],
    callSign: "Sable Fox",
  });
  assert.equal(res.status, 200, await res.clone().text());
  const answer = shared.RunAnswerSchema.parse(await res.json());
  assert.equal(answer.shelved, true);
  assert.deepEqual(answer.waitingOn?.map((entry) => entry.id), [dependency.id]);
  const task = registry.getTask(answer.task!.id)!;
  assert.equal(task.status, "backlog");
  assert.equal(task.priority, "high");
  assert.deepEqual(task.labels, ["billing", "q4"], "labels are normalized the way the dashboard does");
  assert.equal(task.callSign, "Sable Fox");
  assert.equal(task.dependencies.length, 1);
  assert.deepEqual([answer.plan.priority?.label, answer.plan.labels, answer.plan.callSign], ["High", ["billing", "q4"], "Sable Fox"]);
});

test("a task with an unmet dependency is created waiting even when it was not shelved", async () => {
  const dependency = tasks.create({ repoRoot: repo, intent: "a prerequisite", kind: "scout", backlog: true, enabled: false, workflowId: null });
  const res = await post("/dispatch/run", { prompt: "after the prerequisite", repo, kind: "scout", workflowId: null, dependsOn: [dependency.id] });
  assert.equal(res.status, 200, await res.clone().text());
  const answer = shared.RunAnswerSchema.parse(await res.json());
  assert.equal(answer.shelved, undefined);
  assert.equal(answer.waitingOn?.length, 1);
  assert.equal(registry.getTask(answer.task!.id)?.status, "backlog", "a waiting task holds in the backlog until its dependency is met");
});

test("a second repository is attached to the task", async () => {
  const res = await post("/dispatch/run", { prompt: "touch both", repo, attach: [other], kind: "scout", workflowId: null, shelve: true });
  assert.equal(res.status, 200, await res.clone().text());
  const answer = shared.RunAnswerSchema.parse(await res.json());
  assert.deepEqual(answer.plan.attached?.map((entry) => entry.name), ["other-repo"]);
  assert.equal(registry.getTask(answer.task!.id)?.extraRepos?.length, 1);
});

test("a call sign an unfinished task holds is refused with the dashboard's reason, and nothing is created", async () => {
  tasks.create({ repoRoot: repo, intent: "holds a name", kind: "scout", backlog: true, enabled: false, workflowId: null, callSign: "Granite Owl" });
  const before = registry.listTasks().length;
  const res = await post("/dispatch/run", { prompt: "x", repo, kind: "scout", workflowId: null, shelve: true, callSign: "granite  owl" });
  assert.equal(res.status, 400);
  const refusal = shared.RunRefusalSchema.parse(await res.json());
  assert.equal(refusal.code, "invalid");
  assert.match(refusal.error, /the call sign “granite owl” is already in use\. It can be heard as Granite Owl, which another agent answers to\./);
  assert.equal(registry.listTasks().length, before);
});

test("a call sign a finished task held is free to use again", async () => {
  const finished = tasks.create({ repoRoot: repo, intent: "held a name once", kind: "scout", backlog: true, enabled: false, workflowId: null, callSign: "Copper Finch" });
  registry.upsertTask({ ...registry.getTask(finished.id)!, status: "done" });
  const res = await post("/dispatch/run", { prompt: "reuse the name", repo, kind: "scout", workflowId: null, shelve: true, callSign: "Copper Finch" });
  assert.equal(res.status, 200, await res.clone().text());
  const answer = shared.RunAnswerSchema.parse(await res.json());
  assert.equal(registry.getTask(answer.task!.id)?.callSign, "Copper Finch");
});

test("a dependency whose pull request already merged leaves nothing to wait on", async () => {
  registry.upsertTask(mkTask({ id: "landed", title: "Landed work", status: "running", repoRoot: repo, worktreePath: join(home, "wt-landed") }));
  registry.applyDiscovery([
    {
      syntheticId: "landed-session", agent: "claude", name: "agent-landed", nameSource: "process", cwd: join(home, "wt-landed"),
      gitBranch: "feat/landed", gitRoot: repo, repoRoot: repo, pid: 100, tty: null, terminals: [], startedAt: 0,
    },
  ]);
  registry.applyHook({ agent: "claude", event: "Stop", sessionId: "landed-episode", cwd: join(home, "wt-landed"), transcriptPath: null, env: {} });
  registry.upsertTask({ ...registry.getTask("landed")!, sessionId: "landed-session" });
  registry.bindTaskToWorkEpisode("landed", "landed-session");
  registry.reconcilePrs(
    new Map([
      [
        "landed-session",
        {
          url: "https://github.com/example/repo/pull/9", number: 9, state: "merged" as const, checks: "passing" as const, branch: "feat/landed",
          agentSessionId: "landed-episode", episodeId: registry.workEpisodeForSession("landed-session")!.episodeId, createdAt: registry.workEpisodeForSession("landed-session")!.startedAt, mergedAt: Date.now(),
          headSha: "h", worktreeHeadSha: "h",
        },
      ],
    ]),
    new Set(),
  );
  const res = await post("/dispatch/run", { prompt: "after the landed work", repo, kind: "scout", workflowId: null, shelve: true, dependsOn: ["landed"] });
  assert.equal(res.status, 200, await res.clone().text());
  const answer = shared.RunAnswerSchema.parse(await res.json());
  const live = registry.getTask(answer.task!.id)!;
  assert.ok(live.dependencies[0]?.satisfiedAt, "the edge was met when it was drawn");
  assert.equal(answer.waitingOn, undefined, "a met dependency is not named as something the task waits on");
});

test("an unknown dependency or Persona is refused before anything is created", async () => {
  const before = registry.listTasks().length;
  const dependency = await post("/dispatch/run", { prompt: "x", repo, kind: "scout", workflowId: null, shelve: true, dependsOn: ["no-such-task"] });
  assert.equal(dependency.status, 400);
  assert.match(shared.RunRefusalSchema.parse(await dependency.json()).error, /no task has the id no-such-task/);
  const persona = await post("/dispatch/run", { prompt: "x", repo, kind: "scout", workflowId: null, shelve: true, personaId: "no-such-persona" });
  assert.equal(persona.status, 400);
  assert.match(shared.RunRefusalSchema.parse(await persona.json()).error, /no Persona has the id no-such-persona/);
  assert.equal(registry.listTasks().length, before);
});

test("the sessions list names a task with no session when asked, and only then", async () => {
  const task = tasks.create({ repoRoot: repo, intent: "a held task with no session", kind: "scout", backlog: true, enabled: false, workflowId: null, callSign: "Quiet Heron" });
  const plain = await app.request("/dispatch/sessions?all=1", { headers: { ...headers, "x-harness-surface": "cli" } });
  const without = (await plain.json()) as { sessions: Array<{ taskId?: string }> };
  assert.equal(without.sessions.some((entry) => entry.taskId === task.id), false);
  const asked = await app.request("/dispatch/sessions?all=1&tasks=1", { headers: { ...headers, "x-harness-surface": "cli" } });
  const parsed = SessionListSchema.parse(await asked.json());
  const found = parsed.sessions.find((entry) => entry.taskId === task.id);
  assert.ok(found, "a backlog task is listed when asked");
  assert.deepEqual([found.name, found.state, found.sessionId], ["Quiet Heron", "backlog", task.id]);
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
    workflows: { bindingSummaries: () => [], runEndedReason: () => null, runs: () => [run("mine", "sess-mine", dispatchedAt + 2), run("stale", "sess-mine", dispatchedAt - 5), run("theirs", "sess-other", dispatchedAt + 2), run("unstamped", "sess-mine")] },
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
      text += decoder.decode(chunk.value);
    }
    return true;
  };
  const parsed = () => text.split("\n").filter((l) => l.startsWith("data:")).map((l) => watch.RunWatchEventSchema.parse(JSON.parse(l.slice(5))));
  const kinds = () => parsed().map((e) => e.kind);
  assert.equal(await read((seen) => seen.includes("data:")), true);
  assert.deepEqual(kinds(), ["state"]);
  // A later change wakes the loop; the state event already sent is not sent again.
  registry.upsertTask({ ...registry.getTask(task.id)!, status: "failed", error: "worktree is dirty", updatedAt: Date.now() + 1, completedAt: Date.now() + 1 });
  assert.equal(await read((seen) => seen.includes('"kind":"end"')), true);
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

// ---- a run attributed to the calling home session ----

function registerHome(sessionId: string, repoRoot: string, startedAt: number = Date.now()): void {
  openDb()
    .prepare(
      "INSERT INTO home_dispatch_sessions (session_id, harness, cwd, repo_root, client_version, start_source, entrypoint, launcher_offered_at, launcher_disabled, started_at) VALUES (?, 'claude', ?, ?, NULL, NULL, NULL, NULL, 0, ?)",
    )
    .run(sessionId, repoRoot, repoRoot, startedAt);
}

function shelveInsteadOfStarting(): void {
  const create = tasks.create.bind(tasks);
  mock.method(tasks, "create", (...args: Parameters<typeof tasks.create>) =>
    create({ ...args[0], backlog: true, enabled: false }, ...(args.slice(1) as [never, never, never, never, never])));
}

test("a run naming a live home session stamps that session as the task's origin", async () => {
  shelveInsteadOfStarting();
  registerHome("home-live", repo);
  registry.applyDiscovery([
    { syntheticId: "home-live", agent: "claude", name: "home-live", nameSource: "process", cwd: repo, gitBranch: "main", gitRoot: repo, repoRoot: repo, pid: 4242, tty: null, terminals: [], startedAt: 0 },
  ]);
  const res = await post("/dispatch/run", { prompt: "from a home session", repo, kind: "scout", workflowId: null, sessionId: "home-live" });
  assert.equal(res.status, 200, await res.clone().text());
  const answer = shared.RunAnswerSchema.parse(await res.json());
  const origin = openDb()
    .prepare("SELECT origin_surface, origin_repo, origin_session_id FROM tasks WHERE id = ?")
    .get(answer.task!.id) as { origin_surface: string; origin_repo: string; origin_session_id: string };
  assert.deepEqual({ ...origin }, { origin_surface: "home-session", origin_repo: repo, origin_session_id: "home-live" });
});

test("a run naming an unregistered session is refused and creates nothing", async () => {
  const before = registry.listTasks().length;
  const unknown = await post("/dispatch/run", { prompt: "x", repo, kind: "scout", workflowId: null, sessionId: "never-registered" });
  assert.equal(unknown.status, 400);
  const refusal = shared.RunRefusalSchema.parse(await unknown.json());
  assert.equal(refusal.code, "invalid");
  assert.match(refusal.error, /not a live Mission Control home session/);
  assert.equal(registry.listTasks().length, before);
});

test("a session the registry knows has exited is refused, found by its id or its agent session id", async () => {
  const before = registry.listTasks().length;
  registerHome("home-ended", repo);
  registry.applyDiscovery([
    { syntheticId: "home-ended", agent: "claude", name: "home-ended", nameSource: "process", cwd: repo, gitBranch: "main", gitRoot: repo, repoRoot: repo, pid: 4242, tty: null, terminals: [], startedAt: 0 },
  ]);
  // The next sweep no longer sees it: the daemon marks it exited.
  registry.applyDiscovery([]);
  assert.equal(registry.getSession("home-ended")?.state, "exited");
  const ended = await post("/dispatch/run", { prompt: "x", repo, kind: "scout", workflowId: null, sessionId: "home-ended" });
  assert.equal(ended.status, 400);
  assert.match(shared.RunRefusalSchema.parse(await ended.json()).error, /not a live Mission Control home session/);

  registerHome("home-by-agent-id", repo);
  registry.applyDiscovery([
    { syntheticId: "home-by-agent-pane", agent: "claude", name: "home-by-agent-pane", nameSource: "process", cwd: join(home, "wt-by-agent"), gitBranch: "main", gitRoot: repo, repoRoot: repo, pid: 4243, tty: null, terminals: [], startedAt: 0 },
  ]);
  registry.applyHook({ agent: "claude", event: "Stop", sessionId: "home-by-agent-id", cwd: join(home, "wt-by-agent"), transcriptPath: null, env: {} });
  registry.applyDiscovery([]);
  assert.equal(registry.sessionList().find((s) => s.agentSessionId === "home-by-agent-id")?.state, "exited");
  const byAgent = await post("/dispatch/run", { prompt: "x", repo, kind: "scout", workflowId: null, sessionId: "home-by-agent-id" });
  assert.equal(byAgent.status, 400);
  assert.equal(registry.listTasks().length, before);
});

test("a run naming a worker session is refused and creates nothing", async () => {
  const before = registry.listTasks().length;
  registerHome("sdk:run-worker", repo);
  registry.registerSdkSession({ id: "sdk:run-worker", agent: "claude", name: "worker", cwd: repo, agentSessionId: "harness-run-worker" });
  const res = await post("/dispatch/run", { prompt: "x", repo, kind: "scout", workflowId: null, sessionId: "sdk:run-worker" });
  assert.equal(res.status, 400);
  assert.equal(registry.listTasks().length, before);
});

test("a registered session the registry never discovered can file a run long after it registered", async () => {
  shelveInsteadOfStarting();
  // Terminal Claude sessions are not always bound to their Claude session id, so the registry may
  // never know this one. The launcher re-registers right before it files, so it is the caller.
  registerHome("home-undiscovered", repo, Date.now() - 60 * 60_000);
  assert.equal(registry.getSession("home-undiscovered"), undefined);
  const res = await post("/dispatch/run", { prompt: "an hour after start", repo, kind: "scout", workflowId: null, sessionId: "home-undiscovered" });
  assert.equal(res.status, 200, await res.clone().text());
  const answer = shared.RunAnswerSchema.parse(await res.json());
  const origin = openDb()
    .prepare("SELECT origin_surface, origin_session_id FROM tasks WHERE id = ?")
    .get(answer.task!.id) as { origin_surface: string; origin_session_id: string };
  assert.deepEqual({ ...origin }, { origin_surface: "home-session", origin_session_id: "home-undiscovered" });
});
