// The daemon side of the operator MCP tool `run_task`: `POST /dispatch/run-task`. It rides
// `POST /dispatch/run`'s planner and the dashboard's checks, so these tests pin what it adds (the
// working-directory repository default, natural names, trust, the preview) and that its refusals
// are `POST /dispatch/run`'s own.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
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
const { requestInputReview } = await import("../src/shared/request-input.ts");
const { matchNaturalName } = await import("../src/shared/natural-names.ts");
const { provisionSessionScoutCredential } = await import("../src/server/scouts/submission-auth.ts");
const { MISSION_MCP_CALLER_HEADER } = await import("../src/shared/mission-mcp-calls.ts");

after(() => { closeDb(); rmSync(home, { recursive: true, force: true }); });

const registry = new Registry();
const tasks = new TaskManager(registry);
const workflows = new WorkflowManager(registry, new PersonaManager(registry).store);
const reviews = new ReviewManager(registry);
const app = buildApp({ registry, reviews, tasks, queues: new QueueManager(registry), workflows });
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


/** The operator answers the attention-inbox card the daemon asked for. `choice` 0 approves, 1 declines. */
const answerCard = (ask: { question: string; context: string }, choice = 0): string => {
  const card = requestInputReview({ question: ask.question, context: ask.context, options: [{ label: runTask.RUN_TASK_APPROVE_LABEL }, { label: runTask.RUN_TASK_DECLINE_LABEL }] });
  const review = reviews.create("approver-session", card.kind, card.title, card.body, card.decisions ?? null, { bodyIsContext: true });
  reviews.resolve(review.id, "answer", choice === 0 ? runTask.RUN_TASK_APPROVE_LABEL : runTask.RUN_TASK_DECLINE_LABEL, "human", [{ decisionId: "q", selected: [`o${choice}`], other: null }]);
  return review.id;
};
/** A real call as the tool makes it: the daemon asks for approval, the operator approves, the call repeats with the card. */
const startApproved = async (body: Record<string, unknown>) => {
  const first = await post("/dispatch/run-task", body);
  if (first.status !== 202) return first;
  return post("/dispatch/run-task", { ...body, approvalId: answerCard(await first.json() as never) });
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

  const started = await startApproved({ cwd: repo, ...preview.confirm });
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
    assert.doesNotMatch(preview.blockers.join(" "), /use a different repository/, "a tracked preview keeps its wording");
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

  const filed = await startApproved({ cwd: repo, ...preview.confirm });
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
  const gone = await startApproved({ cwd: repo, ...preview.confirm, model: "gpt-6.2-removed" });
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

test("a real call without the operator's inbox approval files a card and creates and trusts nothing", async () => {
  const before = registry.listTasks().length;
  const { text } = await previewOf({ kind: "scout", workflowId: null });
  const preview = runTask.RunTaskPreviewSchema.parse(JSON.parse(text));
  const first = await post("/dispatch/run-task", { cwd: repo, ...preview.confirm });
  assert.equal(first.status, 202);
  const ask = runTask.RunTaskApprovalAskSchema.parse(await first.json());
  assert.match(ask.context, /Approval code: [0-9a-f]{16}/);
  assert.ok(ask.context.includes("fix the flaky login test"), "the card shows the whole preview, prompt included");
  assert.equal(registry.listTasks().length, before);
  assert.deepEqual(getWorkflowPolicy().repoAllowlist, [], "no trust before approval");

  // A card nobody answered, a declined one, and one made for other values are all refused.
  const pending = reviews.create("approver-session", "input", ask.question, ask.context, null, { bodyIsContext: true });
  for (const approvalId of [pending.id, answerCard(ask, 1), answerCard({ ...ask, context: ask.context.replace("flaky", "stable") })]) {
    const refused = await post("/dispatch/run-task", { cwd: repo, ...preview.confirm, approvalId });
    assert.equal(refused.status, 409, await refused.clone().text());
  }
  assert.equal(registry.listTasks().length, before);
  assert.deepEqual(getWorkflowPolicy().repoAllowlist, []);

  // An approved card starts it once and cannot be used again.
  holdCreation();
  const approvalId = answerCard(ask);
  const started = await post("/dispatch/run-task", { cwd: repo, ...preview.confirm, approvalId });
  assert.equal(started.status, 200, await started.clone().text());
  const again = await post("/dispatch/run-task", { cwd: repo, ...preview.confirm, approvalId });
  assert.equal(again.status, 409);
  assert.match(((await again.json()) as { error: string }).error, /already used/);
});

test("confirmation names the previewed ids: a natural name no longer resolves a removed model to another", async () => {
  holdCreation();
  patchWorkflowPolicy({ repoAllowlist: [repo] });
  const preview = runTask.RunTaskPreviewSchema.parse(JSON.parse((await previewOf({ kind: "scout", workflowId: null, agent: "codex", model: "gpt 6.2 sol" })).text));
  const before = registry.listTasks().length;
  // "GPT-6.2 Sol" is the label of a live model, so a natural name would land on it. A real call must send the id.
  for (const named of [{ model: "GPT-6.2 Sol" }, { agent: "Codex" }]) {
    const res = await startApproved({ cwd: repo, ...preview.confirm, ...named });
    assert.equal(res.status, 400, await res.clone().text());
    assert.match(((await res.json()) as { error: string }).error, /must name the previewed ids/);
  }
  assert.equal(registry.listTasks().length, before);
});

test("a task with an unfinished prerequisite previews as waiting, and the answer says it waits", async () => {
  holdCreation();
  patchWorkflowPolicy({ repoAllowlist: [repo] });
  const dependency = tasks.create({ repoRoot: repo, intent: "migrate the billing tables", kind: "scout", backlog: true, enabled: false, workflowId: null });
  const preview = runTask.RunTaskPreviewSchema.parse(JSON.parse((await previewOf({ kind: "scout", workflowId: null, dependsOn: [dependency.id] })).text));
  assert.equal(preview.start.value, "waiting");
  assert.match(preview.start.label, /starts when .* finish/);
  const started = await startApproved({ cwd: repo, ...preview.confirm });
  const answer = runTask.RunTaskAnswerSchema.parse(await started.json());
  assert.equal(answer.waiting, true);
  assert.equal(answer.waitingOn?.length, 1);
});

test("a failure after the trust grant says the repository stayed trusted", async () => {
  const preview = runTask.RunTaskPreviewSchema.parse(JSON.parse((await previewOf({ kind: "scout", workflowId: null })).text));
  const { TaskHarnessUnavailableError } = await import("../src/server/tasks.ts");
  mock.method(tasks, "create", () => { throw new TaskHarnessUnavailableError("launch refused"); });
  const failing = await startApproved({ cwd: repo, ...preview.confirm });
  assert.equal(failing.status, 400);
  const body = (await failing.json()) as { error: string; trustedRepo?: boolean };
  assert.match(body.error, /launch refused.*was trusted for workflows before this failed and stays trusted/);
  assert.equal(body.trustedRepo, true);
  assert.ok(getWorkflowPolicy().repoAllowlist.includes(repo), "the grant took effect");
});

test("an unshelved confirmation launches the task with the confirmed settings", async () => {
  patchWorkflowPolicy({ repoAllowlist: [repo] });
  const launched: Array<{ id: string; options: unknown }> = [];
  // The fake agent: the dispatcher records the launch instead of starting a real one.
  const dispatcher = (tasks as unknown as { dispatcher: { dispatch: (id: string, options?: unknown) => Promise<unknown> } }).dispatcher;
  mock.method(dispatcher, "dispatch", async (id: string, options?: unknown) => { launched.push({ id, options }); return { ok: true }; });
  const preview = runTask.RunTaskPreviewSchema.parse(JSON.parse((await previewOf({ kind: "scout", workflowId: null, agent: "codex", model: "gpt 6.2 sol" })).text));
  assert.equal(preview.start.value, "now");
  const started = await startApproved({ cwd: repo, ...preview.confirm });
  assert.equal(started.status, 200, await started.clone().text());
  const answer = runTask.RunTaskAnswerSchema.parse(await started.json());
  assert.equal(answer.shelved, undefined);
  assert.equal(launched.length, 1, "confirmation launches the task");
  assert.equal(launched[0]!.id, answer.task!.id);
  const task = registry.getTask(answer.task!.id)!;
  assert.deepEqual([task.agent, task.model, task.kind], ["codex", "gpt-6.2-sol", "scout"]);
  assert.notEqual(task.status, "backlog", "it was not filed as a held backlog row");
});

test("a ready preview's confirm block must be a valid real call", () => {
  const preview = {
    preview: true, ready: true, blockers: [], prompt: "x", repo: { path: "/r", name: "r", default: true, label: "r" },
    plan: { kind: { value: "scout", label: "Scout", default: false }, afterWork: { value: null, label: "None", default: false }, provider: { value: "claude", label: "Claude", default: true }, model: { value: null, label: "harness default", default: true }, effort: { value: null, label: "harness default", default: true } },
    start: { value: "now", label: "starts now", default: true }, trust: { state: "trusted", label: "trusted" }, adds: [],
    confirm: { prompt: "x", repo: "/r", kind: "scout", agent: "claude", model: null, effort: null, workflowId: null, shelve: false },
  };
  assert.equal(runTask.RunTaskPreviewSchema.safeParse(preview).success, true);
  assert.equal(runTask.RunTaskPreviewSchema.safeParse({ ...preview, confirm: { ...preview.confirm, shelve: "no" } }).success, false);
  const { workflowId: _omit, ...missing } = preview.confirm;
  assert.equal(runTask.RunTaskPreviewSchema.safeParse({ ...preview, confirm: missing }).success, false);
  assert.equal(runTask.RunTaskPreviewSchema.safeParse({ ...preview, ready: false, confirm: {} }).success, true, "a blocked preview carries no call to make");
});

test("shelve reaches creation as a backlog save that is never launched, and unshelved does not", async () => {
  patchWorkflowPolicy({ repoAllowlist: [repo] });
  const filed: Array<{ backlog?: boolean }> = [];
  const create = tasks.create.bind(tasks);
  // Pass creation through untouched: what the daemon asked for is what is recorded.
  mock.method(tasks, "create", (...args: Parameters<typeof tasks.create>) => { filed.push(args[0]); return create(...args); });
  const dispatcher = (tasks as unknown as { dispatcher: { dispatch: (id: string, options?: unknown) => Promise<unknown> } }).dispatcher;
  const launched: string[] = [];
  mock.method(dispatcher, "dispatch", async (id: string) => { launched.push(id); return { ok: true }; });

  const shelved = runTask.RunTaskPreviewSchema.parse(JSON.parse((await previewOf({ kind: "scout", workflowId: null, shelve: true })).text));
  const saved = runTask.RunTaskAnswerSchema.parse(await (await startApproved({ cwd: repo, ...shelved.confirm })).json());
  assert.equal(filed.at(-1)?.backlog, true, "shelve is forwarded to creation");
  assert.equal(saved.shelved, true);
  assert.equal(registry.getTask(saved.task!.id)?.status, "backlog");
  assert.deepEqual(launched, [], "a saved task is not launched");

  const now = runTask.RunTaskPreviewSchema.parse(JSON.parse((await previewOf({ kind: "scout", workflowId: null })).text));
  await startApproved({ cwd: repo, ...now.confirm });
  assert.notEqual(filed.at(-1)?.backlog, true, "an unshelved start is not filed as a backlog row");
});

test("a card is an approval only when its first option is the approval itself", async () => {
  patchWorkflowPolicy({ repoAllowlist: [repo] });
  const preview = runTask.RunTaskPreviewSchema.parse(JSON.parse((await previewOf({ kind: "scout", workflowId: null })).text));
  const ask = runTask.RunTaskApprovalAskSchema.parse(await (await post("/dispatch/run-task", { cwd: repo, ...preview.confirm })).json());
  // Same text, but option 0 is something else: choosing it must not start anything.
  const card = requestInputReview({ question: ask.question, context: ask.context, options: [{ label: "Maybe later" }, { label: runTask.RUN_TASK_APPROVE_LABEL }] });
  const review = reviews.create("approver-session", card.kind, card.title, card.body, card.decisions ?? null, { bodyIsContext: true });
  reviews.resolve(review.id, "answer", "Maybe later", "human", [{ decisionId: "q", selected: ["o0"], other: null }]);
  const before = registry.listTasks().length;
  const res = await post("/dispatch/run-task", { cwd: repo, ...preview.confirm, approvalId: review.id });
  assert.equal(res.status, 409);
  assert.match(((await res.json()) as { error: string }).error, /not an approval card/);
  assert.equal(registry.listTasks().length, before);
});

test("an approval stays valid when only the readiness line changes, and fails when a confirmed value changes", async () => {
  holdCreation();
  patchWorkflowPolicy({ repoAllowlist: [repo] });
  const preview = runTask.RunTaskPreviewSchema.parse(JSON.parse((await previewOf({ kind: "scout", workflowId: null })).text));
  const ask = runTask.RunTaskApprovalAskSchema.parse(await (await post("/dispatch/run-task", { cwd: repo, ...preview.confirm })).json());
  // The card was filed while a prerequisite was unfinished; by the answer it has finished.
  const aged = ask.context.replace(/^Start: .*$/m, "Start: saved as waiting; starts when something finishes (default)");
  assert.notEqual(aged, ask.context);
  const ok = await post("/dispatch/run-task", { cwd: repo, ...preview.confirm, approvalId: answerCard({ ...ask, context: aged }) });
  assert.equal(ok.status, 200, await ok.clone().text());
  const changed = await post("/dispatch/run-task", { cwd: repo, ...preview.confirm, approvalId: answerCard({ ...ask, context: ask.context.replace("Kind: ", "Kind: not ") }) });
  assert.equal(changed.status, 409);
});

test("a verified session credential keeps the inbox card whatever the terminal details say", async () => {
  patchWorkflowPolicy({ repoAllowlist: [repo] });
  const [file] = provisionSessionScoutCredential({ taskId: null, sessionId: "verified-1", episodeId: "e1", pid: 0, agentSessionId: null, cwd: repo });
  const credential = readFileSync(file!, "utf8").trim();
  const call = (body: unknown) => app.request("/dispatch/run-task", {
    method: "POST", headers: { ...headers, [MISSION_MCP_CALLER_HEADER]: credential }, body: JSON.stringify(body),
  });
  // Terminal details that match no registry session, which alone would read as untracked.
  const env = { tmuxPane: "%404" };
  const preview = runTask.RunTaskPreviewSchema.parse(await (await call({ cwd: repo, prompt: "fix it", dryRun: true, env })).json());
  assert.equal(preview.approval, "card");
  const real = await call({ cwd: repo, env, ...preview.confirm });
  assert.equal(real.status, 202, "the card is asked for, nothing starts");
  assert.equal(runTask.RunTaskApprovalAskSchema.parse(await real.json()).sessionId, "verified-1");
});

test("an older MCP server, which sends no terminal details, gets the confirm shape it can parse", async () => {
  patchWorkflowPolicy({ repoAllowlist: [repo] });
  const preview = runTask.RunTaskPreviewSchema.parse(await (await previewOf({})).res.json());
  assert.equal("approval" in preview.confirm, false);
  assert.equal("startId" in preview.confirm, false);
});

test("a task that was filed is answered as filed when recording its origin fails, so a retry files no second one", async () => {
  patchWorkflowPolicy({ repoAllowlist: [repo] });
  holdCreation();
  openDb().exec("CREATE TRIGGER no_origin BEFORE UPDATE OF origin_surface ON tasks BEGIN SELECT RAISE(ABORT, 'no origin'); END");
  try {
    const env = { tmuxPane: "%405" };
    const preview = runTask.RunTaskPreviewSchema.parse(await (await post("/dispatch/run-task", { cwd: repo, prompt: "stamp fails", dryRun: true, env })).json());
    const before = registry.listTasks().length;
    const first = runTask.RunTaskAnswerSchema.parse(await (await post("/dispatch/run-task", { cwd: repo, env, ...preview.confirm })).json());
    const again = runTask.RunTaskAnswerSchema.parse(await (await post("/dispatch/run-task", { cwd: repo, env, ...preview.confirm })).json());
    assert.equal(again.repeated, true);
    assert.equal(again.task?.id, first.task?.id);
    assert.equal(registry.listTasks().length, before + 1);
  } finally {
    openDb().exec("DROP TRIGGER no_origin");
  }
});
