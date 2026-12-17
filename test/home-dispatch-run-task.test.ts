// The daemon side of the operator MCP tool `run_task`: `POST /dispatch/run-task`. It rides
// `POST /dispatch/run`'s planner and the dashboard's checks, so these tests pin what it adds (the
// working-directory repository default, natural names, trust, the preview) and that its refusals
// are `POST /dispatch/run`'s own.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { after, beforeEach, mock, test } from "node:test";
import { tempDir } from "./temp-root.mjs";

// Above the imports: `openDb` refuses a state dir this file did not name.
const home = realpathSync(tempDir("mission-home-run-task-"));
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
const { getWorkflowPolicy, patchWorkflowPolicy } = await import("../src/server/workflows/config.ts");
const run = await import("../src/shared/home-dispatch-run.ts");
const runTask = await import("../src/shared/home-dispatch-run-task.ts");
const { driftOf } = await import("../src/server/home-dispatch/run-task.ts");
const { matchNaturalName } = await import("../src/shared/natural-names.ts");

after(() => { closeDb(); rmSync(home, { recursive: true, force: true }); });

const registry = new Registry();
const tasks = new TaskManager(registry);
const workflows = new WorkflowManager(registry, new PersonaManager(registry).store);
const app = buildApp({ registry, reviews: new ReviewManager(registry), tasks, queues: new QueueManager(registry), workflows });
const headers = { host: "127.0.0.1:7317", "x-harness-token": ensureToken(), "content-type": "application/json" };
const post = (path: string, body: unknown) => app.request(path, { method: "POST", headers, body: JSON.stringify(body) });

const repo = join(home, "repo");
mkdirSync(join(repo, "src"), { recursive: true });
execFileSync("git", ["init", "-q", repo]);
// A folder that is no repository, with one checkout inside it.
const outside = join(home, "outside");
mkdirSync(join(outside, "neighbor"), { recursive: true });
execFileSync("git", ["init", "-q", join(outside, "neighbor")]);

const previewOf = async (body: Record<string, unknown>) => {
  const res = await post("/dispatch/run-task", { cwd: repo, prompt: "fix the flaky login test", dryRun: true, ...body });
  return { res, text: await res.clone().text() };
};

/** Starting would launch a real agent: file the same task as a shelved backlog row. */
const holdCreation = () => {
  const create = tasks.create.bind(tasks);
  mock.method(tasks, "create", (...args: Parameters<typeof tasks.create>) =>
    create({ ...args[0], backlog: true, enabled: false }, ...(args.slice(1) as [never, never, never, never, never])));
};

beforeEach(() => {
  assert.equal(flags.applyFeatureFlagIntent({ kind: "flag", id: "headless-mode", enabled: true }).ok, true);
  patchWorkflowPolicy({ autoTrustRepos: false, repoAllowlist: [], liveEnabled: true });
  mock.restoreAll();
});

test("natural names ignore case, spaces and hyphens, and an ambiguous name lists its choices", () => {
  const items = [{ id: "gpt-6.2-sol", label: "GPT-6.2 Sol" }, { id: "gpt-6-sol", label: "GPT-6 Sol" }, { id: "a-b", label: "A B" }, { id: "ab", label: "AB" }];
  const names = (item: { id: string; label: string }) => [item.id, item.label];
  assert.deepEqual(matchNaturalName("gpt 6.2 sol", items, names), { kind: "one", item: items[0] });
  assert.deepEqual(matchNaturalName("GPT-6 SOL", items, names), { kind: "one", item: items[1] });
  assert.equal(matchNaturalName("gpt 7", items, names).kind, "none");
  assert.equal(matchNaturalName("a b", items, names).kind, "many");
  assert.deepEqual(matchNaturalName("ab", items, names), { kind: "one", item: items[3] }, "an exact id wins over a looser match");
});

test("a preview creates nothing and returns the resolved plan with each value marked set or default", async () => {
  const before = registry.listTasks().length;
  const { res, text } = await previewOf({ kind: "scout", workflowId: null });
  assert.equal(res.status, 200, text);
  const preview = runTask.RunTaskPreviewSchema.parse(JSON.parse(text));
  assert.equal(registry.listTasks().length, before, "a preview files nothing");
  assert.equal(preview.prompt, "fix the flaky login test");
  assert.equal(preview.ready, true);
  assert.deepEqual([preview.plan.kind.value, preview.plan.kind.default], ["scout", false]);
  assert.deepEqual([preview.plan.afterWork.value, preview.plan.afterWork.default], [null, false]);
  assert.equal(preview.plan.provider.default, true);
  assert.equal(preview.plan.model.default, true);
  assert.deepEqual([preview.start.value, preview.start.default], ["now", true]);
  assert.deepEqual(preview.adds, [...runTask.RUN_TASK_ADDED_AT_LAUNCH]);
  assert.equal(preview.confirm.shelve, false);
  assert.equal(preview.confirm.agent, preview.plan.provider.value, "the confirm block carries every resolved value");
  const shown = runTask.renderRunTaskPreview(preview);
  assert.match(shown, /nothing has been created/);
  assert.match(shown, /Agent: .* \(default\)/);
  assert.ok(shown.endsWith("-----"), "the verbatim prompt closes the text");
  assert.ok(shown.includes("fix the flaky login test"));
});

test("natural names resolve Codex and GPT-6.2 Sol, and the confirm block carries their ids", async () => {
  const { res, text } = await previewOf({ kind: "scout", workflowId: null, agent: "codex", model: "gpt 6.2 sol" });
  assert.equal(res.status, 200, text);
  const preview = runTask.RunTaskPreviewSchema.parse(JSON.parse(text));
  assert.deepEqual([preview.plan.provider.value, preview.plan.provider.default], ["codex", false]);
  assert.deepEqual([preview.plan.model.value, preview.plan.model.default], ["gpt-6.2-sol", false]);
  assert.equal(preview.confirm.model, "gpt-6.2-sol");

  // The same names reach POST /dispatch/run, so every client benefits.
  const viaRun = await post("/dispatch/run", { prompt: "x", repo, kind: "scout", workflowId: null, agent: "Codex", model: "GPT 6.2 Sol", dryRun: true });
  assert.equal(viaRun.status, 200, await viaRun.clone().text());
  assert.equal(run.RunAnswerSchema.parse(await viaRun.json()).plan.model.value, "gpt-6.2-sol");

  const unknown = await previewOf({ kind: "scout", workflowId: null, agent: "codex", model: "gpt 9 nova" });
  assert.equal(unknown.res.status, 400);
  assert.match(unknown.text, /is not a model Codex offers/);
});

test("Repo defaults to the repository containing the session's directory, marked as a default", async () => {
  const { res, text } = await previewOf({ cwd: join(repo, "src"), kind: "scout", workflowId: null });
  assert.equal(res.status, 200, text);
  const preview = runTask.RunTaskPreviewSchema.parse(JSON.parse(text));
  assert.equal(preview.repo.path, repo);
  assert.equal(preview.repo.default, true);
  assert.match(preview.repo.label, /default: this session's directory/);
  assert.equal(preview.nearby, undefined);
});

test("outside any repository the preview leaves Repo unset and lists nearby repositories, and the real call is refused", async () => {
  const { res, text } = await previewOf({ cwd: outside, kind: "scout", workflowId: null });
  assert.equal(res.status, 200, text);
  const preview = runTask.RunTaskPreviewSchema.parse(JSON.parse(text));
  assert.equal(preview.repo.path, null);
  assert.equal(preview.ready, false);
  assert.deepEqual(preview.nearby?.map((entry) => [entry.name, entry.trusted]), [["neighbor", false]]);
  assert.match(runTask.renderRunTaskPreview(preview), /neighbor/);

  const before = registry.listTasks().length;
  const real = await post("/dispatch/run-task", { cwd: outside, prompt: "x", kind: "scout", agent: "claude", model: null, effort: null, workflowId: null, shelve: false });
  assert.equal(real.status, 400);
  assert.match(((await real.json()) as { error: string }).error, /Repo is not set/);
  assert.equal(registry.listTasks().length, before);
});

test("an untrusted repository is said to be untrusted, the real call needs trustRepo, and trustRepo trusts it with the broad-path guard", async () => {
  const { text } = await previewOf({ kind: "scout", workflowId: null });
  const preview = runTask.RunTaskPreviewSchema.parse(JSON.parse(text));
  assert.deepEqual(preview.trust, { state: "untrusted", label: "not trusted; starting will trust it" });
  assert.equal(preview.confirm.trustRepo, true);

  holdCreation();
  const { trustRepo: _drop, ...withoutTrust } = preview.confirm;
  const before = registry.listTasks().length;
  const refused = await post("/dispatch/run-task", { cwd: repo, ...withoutTrust });
  assert.equal(refused.status, 409);
  assert.match(((await refused.json()) as { error: string }).error, /not trusted.*trustRepo: true/);
  assert.equal(registry.listTasks().length, before, "nothing was created");
  assert.deepEqual(getWorkflowPolicy().repoAllowlist, [], "nothing was trusted silently");

  const started = await post("/dispatch/run-task", { cwd: repo, ...preview.confirm });
  assert.equal(started.status, 200, await started.clone().text());
  const answer = runTask.RunTaskAnswerSchema.parse(await started.json());
  assert.equal(answer.trustedRepo, true);
  assert.ok(getWorkflowPolicy().repoAllowlist.includes(repo));
  const origin = openDb().prepare("SELECT origin_surface, origin_session_id FROM tasks WHERE id = ?").get(answer.task!.id) as { origin_surface: string; origin_session_id: string | null };
  assert.deepEqual([origin.origin_surface, origin.origin_session_id], ["mctl", null]);
  assert.equal(registry.listTasks().length, before + 1);

  const again = await previewOf({ kind: "scout", workflowId: null });
  assert.equal(runTask.RunTaskPreviewSchema.parse(JSON.parse(again.text)).trust.state, "trusted");
});

test("a folder the trusted-folders guard refuses is never trusted, by the preview or the real call", async () => {
  // Mission Control's own state directory is a root the guard refuses; make it a checkout for the test.
  execFileSync("git", ["init", "-q", home]);
  try {
    assert.equal(flags.applyFeatureFlagIntent({ kind: "flag", id: "trusted-folders", enabled: true }).ok, true);
    const { text } = await previewOf({ cwd: home, kind: "scout", workflowId: null });
    const preview = runTask.RunTaskPreviewSchema.parse(JSON.parse(text));
    assert.equal(preview.ready, false);
    assert.match(preview.trust.label, /cannot be/);
    assert.equal(preview.confirm.trustRepo, true, "the confirm block still says what a start would need");
    const before = registry.listTasks().length;
    const real = await post("/dispatch/run-task", { cwd: home, ...preview.confirm });
    assert.equal(real.status, 409, await real.clone().text());
    assert.deepEqual(getWorkflowPolicy().repoAllowlist, []);
    assert.equal(registry.listTasks().length, before);
  } finally {
    flags.applyFeatureFlagIntent({ kind: "flag", id: "trusted-folders", enabled: false });
    rmSync(join(home, ".git"), { recursive: true, force: true });
  }
});

test("when the After work delivers Live and Live delivery is off the preview refuses with the Settings sentence, and the real call too", async () => {
  patchWorkflowPolicy({ liveEnabled: false });
  const before = registry.listTasks().length;
  const { res, text } = await previewOf({});
  assert.equal(res.status, 409, text);
  const { error } = JSON.parse(text) as { error: string };
  assert.match(error, /^.+ delivers Live, and Live delivery is off\. Turn it on in Settings > Workflows, or choose a different After work\.$/);

  const real = await post("/dispatch/run-task", { cwd: repo, prompt: "x", dryRun: false });
  assert.equal(real.status, 409);
  assert.equal(registry.listTasks().length, before, "no Live delivery was turned on and nothing was created");
  assert.equal(getWorkflowPolicy().liveEnabled, false, "run_task never changes Live delivery");
});

test("shelve saves to the backlog, and a real call that leaves a previewed value out is refused", async () => {
  holdCreation();
  patchWorkflowPolicy({ repoAllowlist: [repo] });
  const preview = runTask.RunTaskPreviewSchema.parse(JSON.parse((await previewOf({ kind: "scout", workflowId: null, shelve: true })).text));
  assert.deepEqual([preview.start.value, preview.start.default], ["backlog", false]);
  assert.equal(preview.confirm.trustRepo, undefined, "a trusted repository needs no trust grant");

  const before = registry.listTasks().length;
  const { model: _model, ...missing } = preview.confirm;
  const partial = await post("/dispatch/run-task", { cwd: repo, ...missing });
  assert.equal(partial.status, 400);
  assert.match(((await partial.json()) as { error: string }).error, /every previewed value explicitly\. Missing: model/);
  assert.equal(registry.listTasks().length, before);

  const filed = await post("/dispatch/run-task", { cwd: repo, ...preview.confirm });
  assert.equal(filed.status, 200, await filed.clone().text());
  const answer = runTask.RunTaskAnswerSchema.parse(await filed.json());
  assert.equal(answer.shelved, true);
  assert.equal(registry.getTask(answer.task!.id)?.status, "backlog");
});

test("a previewed value that is no longer valid is refused, never substituted", async () => {
  holdCreation();
  patchWorkflowPolicy({ repoAllowlist: [repo] });
  const preview = runTask.RunTaskPreviewSchema.parse(JSON.parse((await previewOf({ kind: "scout", workflowId: null, agent: "codex", model: "gpt 6.2 sol" })).text));
  const before = registry.listTasks().length;
  // The model left the catalog between the preview and the call.
  const gone = await post("/dispatch/run-task", { cwd: repo, ...preview.confirm, model: "gpt-6.2-removed" });
  assert.equal(gone.status, 400);
  assert.match(((await gone.json()) as { error: string }).error, /is not a model Codex offers/);
  assert.equal(registry.listTasks().length, before, "the call created no task");
  // A harness default the preview confirmed as "none" that is now a model is refused, not adopted.
  const plan = { ...preview.plan, model: { value: "gpt-6.2-sol", label: "GPT-6.2 Sol", default: true } };
  assert.match(driftOf({ ...preview.confirm, model: null } as never, plan) ?? "", /the harness default, which is now GPT-6.2 Sol/);
  assert.match(driftOf({ ...preview.confirm, effort: null } as never, { ...plan, effort: { value: "high", label: "high", default: true } }) ?? "", /effort was the harness default/);
  assert.equal(driftOf(preview.confirm as never, preview.plan as never), null);
});

test("its refusals are POST /dispatch/run's own words", async () => {
  const cases: Array<Record<string, unknown>> = [
    { kind: "pipeline" },
    { kind: "scout", workflowId: "no-such-workflow" },
    { kind: "scout", workflowId: null, effort: "nonsense" },
    { kind: "scout", workflowId: null, dependsOn: ["no-such-task"] },
    { kind: "scout", workflowId: null, model: "claude-nonexistent" },
  ];
  for (const extra of cases) {
    const viaRun = await post("/dispatch/run", { prompt: "x", repo, dryRun: true, ...extra });
    const viaTask = await post("/dispatch/run-task", { cwd: repo, prompt: "x", dryRun: true, ...extra });
    assert.equal(viaTask.status, viaRun.status, JSON.stringify(extra));
    assert.deepEqual(await viaTask.json(), await viaRun.json(), JSON.stringify(extra));
  }
});

test("the route is behind the headless-mode flag and the token, and refuses unknown fields", async () => {
  const noToken = await app.request("/dispatch/run-task", { method: "POST", headers: { ...headers, "x-harness-token": "wrong" }, body: JSON.stringify({ cwd: repo, prompt: "x" }) });
  assert.equal(noToken.status, 401);
  const extra = await post("/dispatch/run-task", { cwd: repo, prompt: "x", surprise: true });
  assert.equal(extra.status, 400);
  assert.equal(flags.applyFeatureFlagIntent({ kind: "flag", id: "headless-mode", enabled: false }).ok, true);
  const off = await post("/dispatch/run-task", { cwd: repo, prompt: "x" });
  assert.equal(off.status, 404);
});
