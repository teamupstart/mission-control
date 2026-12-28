// Headless mode: the fixes a blocked workflow run offers in the inbox, and POST /dispatch/workflow-fixes.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { after, beforeEach, test } from "node:test";
import { randomUUID } from "node:crypto";
import type { DiscoveredSession } from "../src/server/discovery/correlate.ts";
import { tempDir } from "./temp-root.mjs";
import { attempt, ladderDetail, LADDER_NODE } from "./helpers/workflow-ladder.ts";
import { workflowAttentionMoves } from "../src/shared/workflow-recovery-moves.ts";
import { SCOPED_STAGE_FIX_CONTRACT, SCOPED_STAGE_FIX_UPDATE } from "../src/shared/home-dispatch.ts";
import { confirmedRequest, fixProposalText, proposeFix } from "../src/modv2/hooks/workflow-fix-tool.ts";
import { FIXTURE_RUN_INTENT } from "./helpers/workflow-run-intent.ts";

// Above the imports: `openDb` refuses a state dir this file did not name.
const home = realpathSync(tempDir("mission-home-dispatch-fixes-"));
process.env.MISSION_HOME = home;

const { buildApp } = await import("../src/server/routes.ts");
const { Registry, noteKeyFor } = await import("../src/server/registry.ts");
const { ReviewManager } = await import("../src/server/reviews.ts");
const { QueueManager } = await import("../src/server/queue.ts");
const { TaskManager } = await import("./helpers/task-manager-fixture.ts");
const { WorkflowManager } = await import("../src/server/workflows/manager.ts");
const { BUILTIN_WORKFLOWS } = await import("../src/server/workflows/builtin-workflows.ts");
const { closeDb, openDb } = await import("../src/server/db.ts");
const { ensureToken } = await import("../src/server/auth.ts");
const flags = await import("../src/server/feature-flags/index.ts");
const { recoveryChoicesFor } = await import("../src/shared/workflow-recovery-moves.ts");
const { WORKFLOW_LIMITS } = await import("../src/shared/workflow.ts");
const { HomeDispatchFixResultSchema, HomeDispatchInboxItemSchema } = await import("../src/shared/home-dispatch.ts");
const { mkTask, mkMuxHandle } = await import("./helpers/session-fixture.ts");
const { phraseRefusal, fixOfferSource } = await import("../src/server/home-dispatch/fixes.ts");
const { fixesFor, offeredMoves } = await import("../src/server/home-dispatch/fix-offer.ts");
const { workflowItemId } = await import("../src/shared/home-dispatch-inbox.ts");
const { projectInboxStageLedger } = await import("../src/server/workflows/stage-ledger.ts");

const registry = new Registry();
const workflows = new WorkflowManager(registry);
const store = workflows.store;
after(async () => {
  await workflows.stop();
  closeDb();
  rmSync(home, { recursive: true, force: true });
});
const app = buildApp({
  registry, reviews: new ReviewManager(registry), tasks: new TaskManager(registry), queues: new QueueManager(registry), workflows,
});
const headers = { host: "127.0.0.1:7317", "x-harness-token": ensureToken(), "content-type": "application/json" };

beforeEach(() => {
  assert.equal(flags.applyFeatureFlagIntent({ kind: "flag", id: "headless-mode", enabled: true }).ok, true);
});

// ---- fixtures ---------------------------------------------------------------------------

interface Home { dir: string; repo: string; sessionId: string }

async function homeIn(name: string): Promise<Home> {
  const dir = join(home, name);
  mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "-q", dir]);
  const sessionId = `home-${name}`;
  const res = await app.request("/dispatch/sessions", {
    method: "POST", headers,
    body: JSON.stringify({
      sessionId, harness: "claude", cwd: dir, clientVersion: "1.0.0", source: "resume", entrypoint: "cli",
      interactive: true, beforeFirstPrompt: false, launcherDisabled: false,
    }),
  });
  assert.equal(res.status, 200, await res.clone().text());
  return { dir, repo: realpathSync(dir), sessionId };
}

const discovered: DiscoveredSession[] = [];
function liveSession(id: string, repoRoot: string): string {
  discovered.push({
    syntheticId: id, agent: "claude", name: id, nameSource: "process", cwd: join(home, "worker", id), gitBranch: "feature",
    pid: 1, tty: "ttys1", terminals: [mkMuxHandle({ session: id, windowName: "w", windowIndex: 0, paneId: `%${discovered.length + 1}` })],
    startedAt: 0, repoRoot, gitRoot: repoRoot,
  } as DiscoveredSession);
  registry.applyDiscovery(discovered);
  return id;
}

/** A task in `repo` whose session owns one workflow run, stopped by its round limit. */
function stoppedRun(name: string, repo: string, opts: { maxRepairRounds?: number; block?: boolean } = {}) {
  const worker = liveSession(`w-${name}`, repo);
  registry.upsertTask(mkTask({
    id: `t-${name}`, title: name, status: "running", sessionId: worker, repoRoot: repo, createdAt: 1_000, updatedAt: 1_000,
  }));
  openDb().prepare(`UPDATE tasks SET origin_surface = 'home-session', origin_repo = ? WHERE id = ?`).run(repo, `t-${name}`);
  return { taskId: `t-${name}`, runId: stoppedSessionRun(name, repo, worker, opts) };
}

function stoppedSessionRun(name: string, repo: string, worker: string, opts: { maxRepairRounds?: number; block?: boolean } = {}) {
  const key = randomUUID();
  const version = store.getWorkflowVersionById(BUILTIN_WORKFLOWS[0]!.definition.currentVersionId!)!;
  const binding = store.insertBinding({
    id: `binding-${key}`, workflowVersionId: version.id, noteKey: noteKeyFor(registry.getSession(worker)!), sessionId: worker, sessionAgent: "claude",
    sessionName: name, sessionCwd: repo, sessionRepoRoot: repo, repoRoot: repo, triggerMode: "manual",
    deliveryMode: "preview", maxRepairRounds: opts.maxRepairRounds ?? 1, now: Date.now(),
  });
  const { run } = store.createInitialSubmission({
    id: key, binding, intent: FIXTURE_RUN_INTENT, triggerSource: "manual", triggerKey: key, now: Date.now(),
  }, { id: `submission-${key}`, triggerSource: "manual", triggerKey: key, context: {}, evidence: {}, now: Date.now() });
  store.createRepairSubmission({
    id: `repair-${key}`, runId: run.id, round: 2, triggerSource: "manual", triggerKey: `repair-${key}`,
    context: {}, evidence: {}, now: Date.now(),
  });
  if (opts.block !== false) store.blockForRoundLimit(store.getRun(run.id)!);
  return run.id;
}

const inbox = async (h: Home, routes = app) => {
  const res = await routes.request(`/dispatch/inbox?session=${h.sessionId}`, { headers });
  assert.equal(res.status, 200);
  return (await res.json()) as { items: Array<Record<string, unknown> & { taskId: string; run?: Record<string, unknown> }> };
};
const itemOf = async (h: Home, taskId: string) => (await inbox(h)).items.find((i) => i.taskId === taskId)!;

interface Offered {
  id: string; requestId?: string; runnable: boolean; reason?: string; label: string;
  grant?: { suggested: number; min: number; max: number };
}
const fixesOfItem = async (h: Home, taskId: string) => ((await itemOf(h, taskId)).run?.fixes ?? []) as Offered[];

const runFix = (h: Home, body: Record<string, unknown>, routes = app) =>
  routes.request("/dispatch/workflow-fixes", { method: "POST", headers, body: JSON.stringify({ sessionId: h.sessionId, cwd: h.dir, ...body }) });
const refusal = async (res: Response) => (await res.json()) as { code: string; error: string };
const budget = (runId: string) => store.getRun(runId)!.maxRepairRounds;
const headlessEvents = (runId: string) => [...store.runEventsOfKind(runId, "headless_fix_run")];

// ---- the offer --------------------------------------------------------------------------

test("a blocked run lists the dashboard's own fixes, with the grant's suggested count and range", async () => {
  const h = await homeIn("offer");
  const { taskId, runId } = stoppedRun("offer", h.repo);
  const item = await itemOf(h, taskId);
  assert.doesNotThrow(() => HomeDispatchInboxItemSchema.parse(item));
  assert.equal(item.run?.runId, runId);

  const found = workflows.run(runId);
  assert.ok(found.kind === "found");
  const shared = recoveryChoicesFor(found.detail)!;
  const offered = item.run!.fixes as Offered[];
  assert.deepEqual(offered.map((f) => [f.id, f.label]), shared.choices.map((c) => [c.id, c.label]));
  const full = offered as unknown as Array<{ explanation: string; confirmation: unknown; role: string }>;
  assert.deepEqual(
    full.map((f) => [f.explanation, f.confirmation, f.role]),
    shared.choices.map((c) => [c.explanation, c.confirmation, c.role]),
  );

  const grant = offered.find((f) => f.id === "grant-rounds")!;
  assert.equal(grant.runnable, true);
  assert.deepEqual(grant.grant, { suggested: 2, min: 1, max: WORKFLOW_LIMITS.repairRoundsMax - 1 });
  const choice = shared.choices.find((c) => c.id === "grant-rounds") as { request: { parameters: { requestId: string } } };
  assert.equal(grant.requestId, choice.request.parameters.requestId);
  // The stale refusal reads this id back, so every id the daemon offers must name its run.
  const { isRecoveryRequestOfRun } = await import("../src/shared/workflow-recovery-moves.ts");
  for (const fix of offered) if (fix.requestId) assert.ok(isRecoveryRequestOfRun(fix.requestId, runId), fix.requestId);
  assert.equal(isRecoveryRequestOfRun(grant.requestId!, "another-run"), false);
});

test("a fix only the dashboard can run is listed with the plain reason it cannot run here", async () => {
  const h = await homeIn("dashonly");
  const { taskId, runId } = stoppedRun("dashonly", h.repo, { maxRepairRounds: 3, block: false });
  store.setRunState(runId, "blocked", "judge_repair_limit",
    { nodeId: "reviewer", persona: "Judge", maxRounds: 1 });
  const offered = await fixesOfItem(h, taskId);
  const dashboard = offered.filter((f) => !f.runnable);
  assert.ok(dashboard.length > 0, JSON.stringify(offered));
  for (const f of dashboard) {
    assert.equal(f.requestId, undefined);
    assert.ok(f.reason && f.reason.length > 10, "a dashboard-only fix names why");
  }
});

test("a run that is not blocked lists no fixes, and its detail is never read", async () => {
  const h = await homeIn("quiet");
  const running = stoppedRun("quiet", h.repo, { block: false });
  const item = await itemOf(h, running.taskId);
  assert.equal(item.run?.fixes, undefined);
  assert.equal(item.run?.runId, undefined);

  const cancelled = stoppedRun("quiet-cancelled", h.repo);
  assert.equal(workflows.cancel(cancelled.runId, "c-1").ok, true);
  assert.equal((await itemOf(h, cancelled.taskId)).run?.fixes, undefined);

  let reads = 0;
  const spy = { workflows: { run: () => { reads += 1; return { kind: "missing" }; } } } as never;
  for (const status of ["running", "completed", "cancelled", "failed", "waiting_for_session"] as const) {
    assert.equal(fixesFor(spy, { id: "r", status }), null);
  }
  assert.equal(reads, 0);
});

test("with headless mode off the new fields are absent and the call is refused like other headless calls", async () => {
  const h = await homeIn("off");
  const { taskId, runId } = stoppedRun("off", h.repo);
  const grant = (await fixesOfItem(h, taskId)).find((f) => f.id === "grant-rounds")!;
  assert.equal(flags.applyFeatureFlagIntent({ kind: "flag", id: "headless-mode", enabled: false }).ok, true);
  assert.equal(fixesFor({ workflows } as never, { id: runId, status: "blocked" }), null);
  const res = await runFix(h, { taskId, runId, fixId: "grant-rounds", requestId: grant.requestId });
  assert.equal(res.status, 404);
  assert.equal(((await res.json()) as { feature: string }).feature, "headless-mode");
  assert.equal(budget(runId), 1);
});

// ---- running a fix ----------------------------------------------------------------------

test("a grant with no count adds the suggested rounds, and the history records where it came from", async () => {
  const h = await homeIn("grant");
  const { taskId, runId } = stoppedRun("grant", h.repo);
  const grant = (await fixesOfItem(h, taskId)).find((f) => f.id === "grant-rounds")!;
  const res = await runFix(h, { taskId, runId, fixId: "grant-rounds", requestId: grant.requestId });
  assert.equal(res.status, 200, await res.clone().text());
  const result = HomeDispatchFixResultSchema.parse(await res.json());
  assert.deepEqual([result.idempotent, result.rounds], [false, 2]);
  assert.equal(budget(runId), 3);
  const [event] = headlessEvents(runId);
  assert.deepEqual(event!.payload, {
    requestId: grant.requestId, fixId: "grant-rounds", taskId, surface: "headless", sessionId: h.sessionId,
    status: result.status, phase: result.phase, rounds: 2,
  });
});

test("a grant with a count in range adds exactly that many; zero, negative, fractional and too many change nothing", async () => {
  const h = await homeIn("count");
  const { taskId, runId } = stoppedRun("count", h.repo);
  const grant = (await fixesOfItem(h, taskId)).find((f) => f.id === "grant-rounds")!;
  const base = { taskId, runId, fixId: "grant-rounds", requestId: grant.requestId };
  for (const rounds of [0, -1, 1.5, "2", grant.grant!.max + 1]) {
    const res = await runFix(h, { ...base, rounds });
    assert.equal(res.status, 400, JSON.stringify(rounds));
    const body = await refusal(res);
    assert.equal(body.code, "bad_count");
    assert.match(body.error, /whole number from 1 to 39/);
    assert.equal(budget(runId), 1);
  }
  assert.equal(headlessEvents(runId).length, 0);
  const ok = await runFix(h, { ...base, rounds: 5 });
  assert.equal(ok.status, 200, await ok.clone().text());
  assert.equal(budget(runId), 6);
  assert.equal(HomeDispatchFixResultSchema.parse(await ok.json()).rounds, 5);
});

test("sending the same request again returns the first result and applies nothing more, even with another count", async () => {
  const h = await homeIn("replay");
  const { taskId, runId } = stoppedRun("replay", h.repo);
  const grant = (await fixesOfItem(h, taskId)).find((f) => f.id === "grant-rounds")!;
  const base = { taskId, runId, fixId: "grant-rounds", requestId: grant.requestId };
  const first = await runFix(h, { ...base, rounds: 3 });
  assert.equal(first.status, 200);
  const again = await runFix(h, { ...base, rounds: 7 });
  assert.equal(again.status, 200, await again.clone().text());
  const repeat = HomeDispatchFixResultSchema.parse(await again.json());
  assert.deepEqual([repeat.idempotent, repeat.rounds], [true, 3]);
  const none = await runFix(h, base);
  assert.equal(HomeDispatchFixResultSchema.parse(await none.json()).rounds, 3);
  assert.equal(budget(runId), 4);
  assert.equal(headlessEvents(runId).length, 1);
});

test("a request made at an earlier stop, or after the run was fixed elsewhere, is refused as stale", async () => {
  const h = await homeIn("stale");
  const { taskId, runId } = stoppedRun("stale", h.repo);
  const old = (await fixesOfItem(h, taskId)).find((f) => f.id === "grant-rounds")!;

  // Fixed elsewhere: the dashboard's own grant, under its own request id.
  assert.equal(workflows.grantRepairRounds(runId, { requestId: "dashboard-1", rounds: 2 }).ok, true);
  const elsewhere = await runFix(h, { taskId, runId, fixId: "grant-rounds", requestId: old.requestId });
  assert.equal(elsewhere.status, 409);
  const body = await refusal(elsewhere);
  assert.equal(body.code, "stale");
  assert.match(body.error, /moved on/);
  assert.equal(budget(runId), 3);

  // A later stop of the same run: the old offer's id no longer names anything on offer.
  const latest = store.latestSubmission(runId)!;
  store.createRepairSubmission({
    id: `repair-${randomUUID()}`, runId, round: latest.round + 3, triggerSource: "manual", triggerKey: `r-${randomUUID()}`,
    context: {}, evidence: {}, now: Date.now(),
  });
  store.blockForRoundLimit(store.getRun(runId)!);
  const current = (await fixesOfItem(h, taskId)).find((f) => f.id === "grant-rounds")!;
  assert.notEqual(current.requestId, old.requestId);
  const earlier = await runFix(h, { taskId, runId, fixId: "grant-rounds", requestId: old.requestId });
  assert.equal(earlier.status, 409);
  assert.equal((await refusal(earlier)).code, "stale");
  assert.equal(budget(runId), 3);
  assert.equal(headlessEvents(runId).length, 0);
});

test("a fix that was not offered, and a dashboard-only fix, are refused and change nothing", async () => {
  const h = await homeIn("refuse");
  const { taskId, runId } = stoppedRun("refuse", h.repo);
  const grant = (await fixesOfItem(h, taskId)).find((f) => f.id === "grant-rounds")!;

  const invented = await runFix(h, { taskId, runId, fixId: "restart-full", requestId: "made-up" });
  assert.equal(invented.status, 403);
  const inventedBody = await refusal(invented);
  assert.equal(inventedBody.code, "not_offered");
  assert.ok(inventedBody.error.length > 10);

  // An id the daemon did offer, for a different fix, is still not that fix.
  const crossed = await runFix(h, { taskId, runId, fixId: "retry", requestId: grant.requestId });
  assert.equal((await refusal(crossed)).code, "not_offered");
  assert.equal(budget(runId), 1);

  const dash = stoppedRun("refuse-dash", h.repo, { maxRepairRounds: 3, block: false });
  store.setRunState(dash.runId, "blocked", "judge_repair_limit",
    { nodeId: "reviewer", persona: "Judge", maxRounds: 1 });
  const dashFix = (await fixesOfItem(h, dash.taskId)).find((f) => !f.runnable)!;
  const before = store.listEvents(dash.runId).length;
  const refused = await runFix(h, { taskId: dash.taskId, runId: dash.runId, fixId: dashFix.id, requestId: "anything" });
  assert.equal(refused.status, 403);
  const dashBody = await refusal(refused);
  assert.equal(dashBody.code, "dashboard_only");
  assert.ok(dashBody.error.includes(dashFix.reason!));
  assert.equal(store.listEvents(dash.runId).length, before);
});

test("a fix on a task outside the calling session's repository is refused and changes nothing", async () => {
  const mine = await homeIn("mine");
  const other = await homeIn("other");
  const { taskId, runId } = stoppedRun("theirs", other.repo);
  const grant = (await fixesOfItem(other, taskId)).find((f) => f.id === "grant-rounds")!;
  const res = await runFix(mine, { taskId, runId, fixId: "grant-rounds", requestId: grant.requestId });
  assert.equal(res.status, 403);
  const body = await refusal(res);
  assert.equal(body.code, "outside_repository");
  assert.match(body.error, /different repository/);
  assert.equal(budget(runId), 1);

  // Nor can a task in the caller's own repository be paired with a run that is not its own.
  const own = stoppedRun("mine-own", mine.repo);
  const paired = await runFix(mine, { taskId: own.taskId, runId, fixId: "grant-rounds", requestId: grant.requestId });
  assert.equal(paired.status, 404);
  assert.equal(budget(runId), 1);
});

test("the command line cannot run a fix", async () => {
  const h = await homeIn("cli");
  const { taskId, runId } = stoppedRun("cli", h.repo);
  const res = await app.request("/dispatch/workflow-fixes", {
    method: "POST", headers: { ...headers, "x-harness-surface": "cli" },
    body: JSON.stringify({ repo: h.repo, sessionId: h.sessionId, taskId, runId, fixId: "grant-rounds", requestId: "x" }),
  });
  assert.equal(res.status, 403);
  assert.equal(budget(runId), 1);
});

test("a fix that asks for a typed phrase runs only on the exact phrase", () => {
  const confirmation = { requirePhrase: "abandon this run" };
  assert.equal(phraseRefusal(null, undefined), null);
  assert.equal(phraseRefusal({}, undefined), null);
  assert.equal(phraseRefusal(confirmation, "abandon this run"), null);
  for (const typed of [undefined, "", "Abandon this run", "abandon this run ", "abandon"]) {
    const refused = phraseRefusal(confirmation, typed);
    assert.equal(refused?.refusal.code, "phrase_required", String(typed));
    assert.match(refused!.refusal.error, /abandon this run/);
  }
});

// ---- boundaries and the remaining refusals ----------------------------------------------

test("a grant of exactly the minimum and exactly the maximum is accepted", async () => {
  const h = await homeIn("bounds");
  for (const edge of ["min", "max"] as const) {
    const { taskId, runId } = stoppedRun(`bounds-${edge}`, h.repo);
    const grant = (await fixesOfItem(h, taskId)).find((f) => f.id === "grant-rounds")!;
    const rounds = grant.grant![edge];
    const res = await runFix(h, { taskId, runId, fixId: "grant-rounds", requestId: grant.requestId, rounds });
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(budget(runId), 1 + rounds);
    assert.equal(HomeDispatchFixResultSchema.parse(await res.json()).rounds, rounds);
  }
});

/** Offer the real choices, with `change` applied to the grant choice. */
function withOffer(t: { after: (fn: () => void) => void }, change: (choice: any, runId: string) => any[]) {
  const real = fixOfferSource.choicesFor;
  fixOfferSource.choicesFor = (detail) => {
    const offer = real(detail);
    return offer ? { ...offer, choices: change(offer.choices[0], detail.run.id) } : offer;
  };
  t.after(() => { fixOfferSource.choicesFor = real; });
}

test("through the route, a fix that asks for a typed phrase is refused without it and runs with it", async (t) => {
  const h = await homeIn("phrase");
  const { taskId, runId } = stoppedRun("phrase", h.repo);
  withOffer(t, (choice) => [{ ...choice, confirmation: { ...choice.confirmation, requirePhrase: "grant it" } }]);
  const grant = (await fixesOfItem(h, taskId)).find((f) => f.id === "grant-rounds")!;
  const base = { taskId, runId, fixId: "grant-rounds", requestId: grant.requestId };
  for (const confirmPhrase of [undefined, "Grant it", "grant"]) {
    const res = await runFix(h, { ...base, confirmPhrase });
    assert.equal(res.status, 403);
    const body = await refusal(res);
    assert.equal(body.code, "phrase_required");
    assert.match(body.error, /grant it.*Nothing was changed\.$/);
    assert.equal(budget(runId), 1);
    assert.equal(headlessEvents(runId).length, 0);
  }
  const ok = await runFix(h, { ...base, confirmPhrase: "grant it" });
  assert.equal(ok.status, 200, await ok.clone().text());
  assert.equal(budget(runId), 3);
});

test("a fix the workflow itself refuses is reported as refused, with a plain reason, and records nothing", async (t) => {
  const h = await homeIn("wfrefuse");
  const { taskId, runId } = stoppedRun("wfrefuse", h.repo);
  const requestId = `recovery-${runId}:round_limit:2-recheck-inspector`;
  withOffer(t, (choice) => [{
    ...choice, id: "recheck-inspector", kind: "recheck-inspector",
    request: { action: "recheck-inspector", runId, parameters: { requestId } },
  }]);
  const before = store.listEvents(runId).length;
  const res = await runFix(h, { taskId, runId, fixId: "recheck-inspector", requestId });
  assert.ok(res.status === 409 || res.status === 404, String(res.status));
  const body = await refusal(res);
  assert.equal(body.code, "refused");
  assert.match(body.error, /Nothing was changed\.$/);
  assert.equal(headlessEvents(runId).length, 0);
  assert.equal(store.listEvents(runId).length, before);
  assert.equal(budget(runId), 1);
});

test("a request id that already ran one fix cannot be replayed as another", async () => {
  const h = await homeIn("crossreplay");
  const { taskId, runId } = stoppedRun("crossreplay", h.repo);
  const grant = (await fixesOfItem(h, taskId)).find((f) => f.id === "grant-rounds")!;
  const first = await runFix(h, { taskId, runId, fixId: "grant-rounds", requestId: grant.requestId });
  assert.equal(first.status, 200);
  const other = await runFix(h, { taskId, runId, fixId: "retry", requestId: grant.requestId });
  assert.equal(other.status, 409);
  const body = await refusal(other);
  assert.equal(body.code, "not_offered");
  assert.match(body.error, /different fix/);
  assert.equal(budget(runId), 3);
  assert.equal(headlessEvents(runId).length, 1);
});

test("an unknown task and an unregistered session are refused", async () => {
  const h = await homeIn("unknown");
  const { runId } = stoppedRun("unknown", h.repo);
  const noTask = await runFix(h, { taskId: "t-missing", runId, fixId: "grant-rounds", requestId: "x" });
  assert.equal(noTask.status, 404);
  assert.equal((await refusal(noTask)).code, "not_offered");
  const stranger = await app.request("/dispatch/workflow-fixes", {
    method: "POST", headers,
    body: JSON.stringify({ sessionId: "not-registered", taskId: "t-unknown", runId, fixId: "grant-rounds", requestId: "x" }),
  });
  assert.equal(stranger.status, 403);
  assert.equal(budget(runId), 1);
});

// ---- review repairs ---------------------------------------------------------------------

test("an id another surface already applied is stale here, never a replay of whichever fix the client names", async () => {
  const h = await homeIn("elsewhere-id");
  const { taskId, runId } = stoppedRun("elsewhere-id", h.repo);
  const grant = (await fixesOfItem(h, taskId)).find((f) => f.id === "grant-rounds")!;
  // The dashboard applies this very id (the id is shared by every surface that reads the offer).
  assert.equal(workflows.grantRepairRounds(runId, { requestId: grant.requestId!, rounds: 2 }).ok, true);
  for (const fixId of ["grant-rounds", "retry"]) {
    const res = await runFix(h, { taskId, runId, fixId, requestId: grant.requestId });
    assert.equal(res.status, 409, fixId);
    assert.equal((await refusal(res)).code, "stale");
  }
  assert.equal(headlessEvents(runId).length, 0);
  assert.equal(budget(runId), 3);
});

test("a replay returns the recorded result even after the run advanced and another run took the inbox slot", async () => {
  const h = await homeIn("advanced");
  const { taskId, runId } = stoppedRun("advanced", h.repo);
  const grant = (await fixesOfItem(h, taskId)).find((f) => f.id === "grant-rounds")!;
  const base = { taskId, runId, fixId: "grant-rounds", requestId: grant.requestId };
  const first = HomeDispatchFixResultSchema.parse(await (await runFix(h, { ...base, rounds: 2 })).json());
  // The run moves on, and a second, blocked run in the same session now wins the task's inbox selection.
  assert.equal(workflows.cancel(runId, "advance-1").ok, true);
  const task = registry.getTask(taskId)!;
  const version = store.getWorkflowVersionById(BUILTIN_WORKFLOWS[0]!.definition.currentVersionId!)!;
  const key = randomUUID();
  const binding = store.insertBinding({
    id: `binding-${key}`, workflowVersionId: version.id, noteKey: key, sessionId: task.sessionId!, sessionAgent: "claude",
    sessionName: "later", sessionCwd: h.repo, sessionRepoRoot: h.repo, repoRoot: h.repo, triggerMode: "manual",
    deliveryMode: "preview", maxRepairRounds: 1, now: Date.now(),
  });
  const { run: later } = store.createInitialSubmission({
    id: key, binding, intent: FIXTURE_RUN_INTENT, triggerSource: "manual", triggerKey: key, now: Date.now() + 10,
  }, { id: `submission-${key}`, triggerSource: "manual", triggerKey: key, context: {}, evidence: {}, now: Date.now() + 10 });
  store.blockForRoundLimit(store.getRun(later.id)!);
  const again = await runFix(h, base);
  assert.equal(again.status, 200, await again.clone().text());
  const repeat = HomeDispatchFixResultSchema.parse(await again.json());
  assert.deepEqual(
    [repeat.idempotent, repeat.rounds, repeat.status, repeat.phase, repeat.runId],
    [true, first.rounds, first.status, first.phase, runId],
  );
});

test("an explicit null count is refused, not read as the default", async () => {
  const h = await homeIn("nullcount");
  const { taskId, runId } = stoppedRun("nullcount", h.repo);
  const grant = (await fixesOfItem(h, taskId)).find((f) => f.id === "grant-rounds")!;
  const res = await runFix(h, { taskId, runId, fixId: "grant-rounds", requestId: grant.requestId, rounds: null });
  assert.equal(res.status, 400);
  assert.equal((await refusal(res)).code, "bad_count");
  assert.equal(budget(runId), 1);
});

test("an unregistered session is refused with the refused code", async () => {
  const h = await homeIn("nocode");
  const { taskId, runId } = stoppedRun("nocode", h.repo);
  const res = await app.request("/dispatch/workflow-fixes", {
    method: "POST", headers,
    body: JSON.stringify({ sessionId: "not-registered", taskId, runId, fixId: "grant-rounds", requestId: "x" }),
  });
  assert.equal(res.status, 403);
  assert.equal((await refusal(res)).code, "refused");
});

test("a real non-grant offer (retry the failed call) runs through the endpoint and changes the workflow", async () => {
  const h = await homeIn("retry");
  const { taskId, runId } = stoppedRun("retry", h.repo, { maxRepairRounds: 3, block: false });
  const version = store.getWorkflowVersionById(store.getRun(runId)!.workflowVersionId)!;
  const node = version.graph.nodes.find((item) => item.kind === "persona");
  assert.ok(node?.kind === "persona");
  const latest = store.latestSubmission(runId)!;
  const failed = store.insertAttempt({
    id: randomUUID(), submissionId: latest.id, nodeId: node.id, attempt: 1, state: "error",
    persona: node.persona, inputFingerprint: "failed-input", now: Date.now(),
  });
  store.setSubmissionState(latest.id, "failed");
  store.setRunState(runId, "blocked", "infrastructure_error", { nodeId: node.id, error: "fixture provider failure" });
  const retry = (await fixesOfItem(h, taskId)).find((f) => f.id === "retry")!;
  assert.ok(retry?.runnable, JSON.stringify(await fixesOfItem(h, taskId)));
  const res = await runFix(h, { taskId, runId, fixId: "retry", requestId: retry.requestId });
  assert.equal(res.status, 200, await res.clone().text());
  const next = store.latestAttemptForNode(latest.id, node.id)!;
  assert.notEqual(next.id, failed.id);
  assert.equal(next.attempt, 2);
  assert.ok(store.listEvents(runId).some((event) => event.kind === "manual_infrastructure_retry"));
  assert.equal(headlessEvents(runId).length, 1);
});

test("a repeat sent while the first is still applying gets the first result, not stale", async () => {
  const h = await homeIn("concurrent");
  const { taskId, runId } = stoppedRun("concurrent", h.repo);
  const grant = (await fixesOfItem(h, taskId)).find((f) => f.id === "grant-rounds")!;
  const base = { taskId, runId, fixId: "grant-rounds", requestId: grant.requestId, rounds: 3 };
  const [a, b] = await Promise.all([runFix(h, base), runFix(h, base)]);
  assert.deepEqual([a.status, b.status], [200, 200]);
  const results = [HomeDispatchFixResultSchema.parse(await a.json()), HomeDispatchFixResultSchema.parse(await b.json())];
  assert.deepEqual(results.map((r) => r.idempotent).sort(), [false, true]);
  assert.deepEqual(results.map((r) => r.rounds), [3, 3]);
  assert.equal(budget(runId), 4);
  assert.equal(headlessEvents(runId).length, 1);
});

test("a repeat that waits on the first is still checked as its own caller", async () => {
  const mine = await homeIn("wait-mine");
  const other = await homeIn("wait-other");
  const { taskId, runId } = stoppedRun("wait", mine.repo);
  const grant = (await fixesOfItem(mine, taskId)).find((f) => f.id === "grant-rounds")!;
  const base = { taskId, runId, fixId: "grant-rounds", requestId: grant.requestId, rounds: 3 };
  const [first, stranger, wrongFix] = await Promise.all([
    runFix(mine, base), runFix(other, base), runFix(mine, { ...base, fixId: "retry" }),
  ]);
  assert.equal(first.status, 200);
  assert.equal(stranger.status, 403);
  assert.equal((await refusal(stranger)).code, "outside_repository");
  assert.equal(wrongFix.status, 409);
  assert.equal((await refusal(wrongFix)).code, "not_offered");
  assert.equal(budget(runId), 4);
});

test("preview grants use the shared range and record one replayable operator move, including across a flag change", async t => {
  const { overrideFeatureFlag } = await import("./helpers/feature-flag-override.ts");
  const toggle = overrideFeatureFlag(t, "workflow-inbox-cards", true);
  const h = await homeIn("preview-grant");
  const { taskId, runId } = stoppedRun("preview-grant", h.repo);
  const manager = new WorkflowManager(registry, store);
  t.after(() => manager.stop());
  const routes = buildApp({ registry, reviews: new ReviewManager(registry), tasks: new TaskManager(registry),
    queues: new QueueManager(registry), workflows: manager });
  const offer = fixesFor({ workflows: manager, registry }, storeSummary())!;
  function storeSummary() {
    return manager.runs().find(r => r.id === runId)!;
  }
  const grant = offer.fixes.find(f => f.id === "grant-rounds")!;
  assert.equal(grant.confirmation, null);
  assert.equal(grant.input, "grant-count");
  const post = (rounds: number, requestId = grant.requestId) => routes.request("/dispatch/workflow-fixes", {
    method: "POST", headers, body: JSON.stringify({
      sessionId: h.sessionId, cwd: h.dir, taskId, runId, fixId: grant.id, requestId, rounds,
    }),
  });
  assert.equal((await refusal(await post(grant.grant!.max + 1))).code, "bad_count");
  assert.equal((await refusal(await post(1, `recovery-${runId}:old`))).code, "stale");
  assert.equal((await refusal(await post(1, "invented"))).code, "not_offered");
  const first = await post(1);
  assert.equal(first.status, 200, await first.clone().text());
  const result = HomeDispatchFixResultSchema.parse(await first.json());
  assert.equal(result.rounds, 1);
  toggle(false);
  assert.deepEqual(await (await post(2)).json(), { ...result, idempotent: true });
  assert.equal(budget(runId), 2);
  assert.deepEqual(headlessEvents(runId), []);
  const moves = [...store.runEventsOfKind(runId, "recovery_move")];
  assert.equal(moves.length, 1);
  assert.deepEqual(moves[0]!.payload, {
    actor: "operator", surface: "headless", sessionId: h.sessionId, requestId: grant.requestId,
    fixId: grant.id, taskId, rounds: 1, move: "grant-rounds", result: { status: result.status, phase: result.phase },
  });
});

test("headless refuses a previously offered judge skip with the stage ledger preview on and accepts it with the preview off", async (t) => {
  const { overrideFeatureFlag } = await import("./helpers/feature-flag-override.ts");
  overrideFeatureFlag(t, "workflow-inbox-cards", true);
  const ledgerPreview = overrideFeatureFlag(t, "workflow-inbox-stage-ledger", false);
  const h = await homeIn("ledger-skip");
  const { taskId, runId } = stoppedRun("ledger-skip", h.repo, { block: false });
  const run = store.getRun(runId)!;
  const version = store.getWorkflowVersionById(run.workflowVersionId)!;
  const judge = version.graph.nodes.find(node => node.kind === "persona");
  assert.ok(judge);
  store.setRunState(runId, "blocked", "judge_repair_limit", {
    nodeId: judge.id, persona: judge.persona.name, maxRounds: 1,
  }, Date.now());

  const manager = new WorkflowManager(registry, store, {
    engine: { runnerFor: () => { throw new Error("The skip route test must not run a model"); } },
  });
  t.after(() => manager.stop());
  const routes = buildApp({ registry, reviews: new ReviewManager(registry), tasks: new TaskManager(registry),
    queues: new QueueManager(registry), workflows: manager });
  const readFixes = async () => {
    const row = HomeDispatchInboxItemSchema.parse((await inbox(h, routes)).items.find(item => item.taskId === taskId));
    return row.run?.fixes ?? [];
  };
  const offered = (await readFixes()).find(fix => fix.id === "skip-judge");
  assert.ok(offered?.runnable && offered.requestId);
  const request = { taskId, runId, fixId: offered.id, requestId: offered.requestId };

  ledgerPreview(true);
  assert.ok((await readFixes()).every(fix => fix.id !== offered.id));
  const refused = await runFix(h, request, routes);
  assert.equal(refused.status, 409);
  assert.equal((await refusal(refused)).code, "stale");
  assert.deepEqual(store.getRun(runId)?.disabledNodeIds ?? [], []);
  assert.deepEqual([...store.runEventsOfKind(runId, "node_disabled")], []);

  ledgerPreview(false);
  const accepted = await runFix(h, request, routes);
  assert.equal(accepted.status, 200, await accepted.clone().text());
  assert.deepEqual(store.getRun(runId)?.disabledNodeIds, [judge.id]);
  assert.equal([...store.runEventsOfKind(runId, "node_disabled")].length, 1);
});

test("a taskless workflow row authorizes fixes against its binding repository", async t => {
  const { overrideFeatureFlag } = await import("./helpers/feature-flag-override.ts");
  overrideFeatureFlag(t, "workflow-inbox-cards", true);
  const home = await homeIn("taskless");
  const other = await homeIn("taskless-other");
  const worker = liveSession("w-taskless", home.repo);
  const runId = stoppedSessionRun("taskless", home.repo, worker);
  assert.equal(registry.listTasks().some(task => task.sessionId === worker), false);
  const manager = new WorkflowManager(registry, store);
  t.after(() => manager.stop());
  const routes = buildApp({ registry, reviews: new ReviewManager(registry), tasks: new TaskManager(registry),
    queues: new QueueManager(registry), workflows: manager });
  const taskId = workflowItemId(runId);
  const row = HomeDispatchInboxItemSchema.parse((await inbox(home, routes)).items.find(item => item.taskId === taskId));
  assert.equal(row.run?.runId, runId);
  const grant = row.run?.fixes?.find(fix => fix.id === "grant-rounds");
  assert.ok(grant?.runnable && grant.requestId);
  const request = { taskId, runId, fixId: grant.id, requestId: grant.requestId, rounds: 1 };

  await t.test("another repository gets outside_repository without applying the grant", async () => {
    const res = await runFix(other, request, routes);
    assert.equal(res.status, 403);
    assert.equal((await refusal(res)).code, "outside_repository");
    assert.equal(budget(runId), 1);
    assert.deepEqual([...store.runEventsOfKind(runId, "recovery_move")], []);
  });

  await t.test("the bound repository applies the grant with one headless recovery_move", async () => {
    const res = await runFix(home, request, routes);
    assert.equal(res.status, 200, await res.clone().text());
    const result = HomeDispatchFixResultSchema.parse(await res.json());
    assert.equal(result.idempotent, false);
    assert.equal(budget(runId), 2);
    assert.deepEqual(headlessEvents(runId), []);
    assert.deepEqual([...store.runEventsOfKind(runId, "recovery_move")].map(event => event.payload), [{
      actor: "operator", surface: "headless", sessionId: home.sessionId, requestId: grant.requestId,
      fixId: grant.id, taskId, rounds: 1, move: grant.id, result: { status: result.status, phase: result.phase },
    }]);
  });
});

test("Continue and Tell it to push each queue one message and replay one headless recovery_move", async t => {
  const { overrideFeatureFlag } = await import("./helpers/feature-flag-override.ts");
  const { PendingTurnManager } = await import("../src/server/pending-turns.ts");
  const { unexpectedActiveSdkDelivery } = await import("./helpers/pending-turn-sender.ts");
  const { listPendingTurns } = await import("../src/server/db.ts");
  const { INBOX_MESSAGES } = await import("../src/shared/inbox.ts");
  overrideFeatureFlag(t, "workflow-inbox-cards", true);
  const h = await homeIn("preview-messages");
  const owner = registry.registerSdkSession({ id: `sdk:${randomUUID()}`, name: "Review", agent: "claude",
    agentSessionId: randomUUID(), cwd: h.repo, repoRoot: h.repo, gitRoot: h.repo, initialState: "idle" });
  const runId = stoppedSessionRun("preview-messages", h.repo, owner.id, { block: false });
  store.setRunState(runId, "waiting_for_session", "persona_feedback", null);
  const manager = new WorkflowManager(registry, store);
  t.after(() => manager.stop());
  // Hold delivery so both the original queue entry and any duplicate remain observable.
  const pendingTurns = new PendingTurnManager(registry, {
    ...unexpectedActiveSdkDelivery, holdsDelivery: () => true, sendWhenIdle: async () => null,
  });
  pendingTurns.start();
  t.after(() => pendingTurns.stop());
  const routes = buildApp({ registry, workflows: manager, pendingTurns, reviews: new ReviewManager(registry),
    tasks: new TaskManager(registry), queues: new QueueManager(registry) });
  const taskId = workflowItemId(runId);
  const row = HomeDispatchInboxItemSchema.parse((await inbox(h, routes)).items.find(item => item.taskId === taskId));
  const messages = [];
  const moves = [];
  for (const move of ["continue", "push"] as const) {
    const fix = row.run?.fixes?.find(f => f.id === move);
    assert.ok(fix?.runnable && fix.requestId, move);
    const request = { taskId, runId, fixId: move, requestId: fix.requestId };
    const first = await runFix(h, request, routes);
    assert.equal(first.status, 200, await first.clone().text());
    const result = HomeDispatchFixResultSchema.parse(await first.json());
    assert.equal(result.idempotent, false);
    const replay = await runFix(h, request, routes);
    assert.equal(replay.status, 200);
    assert.deepEqual(await replay.json(), { ...result, idempotent: true });
    messages.push(INBOX_MESSAGES[move]);
    assert.deepEqual(listPendingTurns(noteKeyFor(owner)).map(turn => turn.text), messages);
    moves.push({ actor: "operator", surface: "headless", sessionId: h.sessionId, requestId: fix.requestId,
      taskId, fixId: move, move, result: { status: result.status, phase: result.phase } });
    assert.deepEqual(store.listEvents(runId).filter(e => e.kind === "recovery_move").map(e => e.payload), moves);
  }
  assert.deepEqual(headlessEvents(runId), []);
});

test("owed, stalled, failed and hard offers preserve builder order, inputs and labels and post only the offered target", async t => {
  const { overrideFeatureFlag } = await import("./helpers/feature-flag-override.ts");
  overrideFeatureFlag(t, "workflow-inbox-cards", true);
  const { workflowAttentionMoves } = await import("../src/shared/workflow-recovery-moves.ts");
  const { ladderDetail } = await import("./helpers/workflow-ladder.ts");
  const { withWorkflowRecovery } = await import("./helpers/workflow-recovery.ts");
  const { canMessage } = await import("../src/shared/pane.ts");
  const h = await homeIn("preview-targets");
  const { taskId, runId } = stoppedRun("preview-targets", h.repo);
  const owner = registry.getSession("w-preview-targets")!;
  assert.ok(canMessage(owner));
  const paths: string[] = [];
  const original = app.request.bind(app);
  let posted: unknown;
  t.mock.method(app, "request", (path: string, init: RequestInit, env: { workflowOrigin: { surface: string } }) => {
    if (path === "/dispatch/workflow-fixes") return original(path, init);
    assert.equal(env.workflowOrigin.surface, "headless");
    paths.push(new URL(path).pathname);
    posted = JSON.parse(String(init.body));
    return Response.json({ error: "test refusal" }, { status: 409 });
  });
  let detail = ladderDetail("changes");
  t.mock.method(workflows, "run", () => ({ kind: "found", detail }));
  for (const [status, phase, need] of [
    ["blocked", "judge_repair_limit", "hard"], ["blocked", "delivery_uncertain", "hard"],
    ["blocked", "delivery_refused", "hard"], ["blocked", "inspector_disabled", "hard"],
    ["blocked", "stale_capture", "hard"], ["waiting_for_session", "persona_feedback", "owed"],
    ["waiting_for_evidence_readiness", "evidence_readiness", "stall"], ["failed", "failed_outcome", "failed"],
  ] as const) {
    detail = ladderDetail(phase.startsWith("delivery") ? "uncertain" : "changes");
    Object.assign(detail.binding, { sessionId: owner.id });
    Object.assign(detail.run, { id: runId, status, currentPhase: phase });
    Object.assign(detail.summary, { id: runId, status, phase, publishable: true,
      attention: { need, since: 1, cause: phase, stopKey: `${runId}:${phase}:2` } });
    if (phase === "judge_repair_limit") detail.run.gateState = { nodeId: "reviewer", persona: "Judge", maxRounds: 1 };
    if (phase === "delivery_refused") detail.deliveries[0]!.state = "refused";
    if (need === "stall") detail.submissions.at(-1)!.status = "waiting_for_evidence_readiness";
    detail = withWorkflowRecovery(detail);
    const moves = workflowAttentionMoves(detail, { canMessage: true, publishable: true });
    const fixes = fixesFor({ workflows, registry }, detail.summary)!.fixes;
    assert.deepEqual(fixes.map(f => [f.id, f.label, f.input]), moves.map(m => [m.id, m.label, m.input]));
    for (const [i, fix] of fixes.entries()) {
      const move = moves[i]!;
      const count = paths.length;
      const res = await runFix(h, { taskId, runId, fixId: fix.id, requestId: fix.requestId ?? "not-runnable" });
      if (move.input === "evidence-packet" || !move.request) {
        assert.equal(fix.runnable, false);
        assert.equal(fix.requestId, undefined);
        assert.ok(fix.reason);
        assert.equal((await refusal(res)).code, "dashboard_only");
        assert.equal(paths.length, count);
      } else {
        assert.equal((await refusal(res)).code, "refused", fix.id);
        assert.equal(paths.length, count + 1, fix.id);
        assert.deepEqual(posted, move.request.parameters);
      }
    }
  }
  for (const suffix of ["/cancel-and-publish", "/set-nodes-disabled", "/resolve", "/retry", "/evidence-readiness/retry",
    "/evidence-readiness/override", "/inbox-message"]) assert.ok(paths.some(path => path.endsWith(suffix)), suffix);
  detail.summary.publishable = false;
  assert.equal(fixesFor({ workflows, registry }, detail.summary)!.fixes.at(-1)!.label, "Detach workflow");
  detail.summary.attention = null;
  assert.equal(fixesFor({ workflows, registry }, detail.summary), null);
});

test("the pane and conversation tool use the scoped descriptor and older clients receive a read-only offer", async t => {
  const { overrideFeatureFlag } = await import("./helpers/feature-flag-override.ts");
  overrideFeatureFlag(t, "workflow-inbox-cards", true);
  overrideFeatureFlag(t, "workflow-inbox-stage-ledger", true);
  const home = await homeIn("scoped-contract");
  const other = await homeIn("scoped-contract-other");
  const { taskId, runId } = stoppedRun("scoped-contract", home.repo);
  const detail = structuredClone(ladderDetail("changes"));
  const target = detail.version!.graph.nodes.find(node => node.id === LADDER_NODE.test)!;
  assert.equal(target.kind, "check");
  target.optionalForRecovery = true;
  const last = detail.submissions.at(-1)!;
  last.status = "failed";
  const failure = attempt(target.id, { state: "error", verdict: null, failureKind: "command_timeout", error: "Command timed out" });
  detail.attempts = [failure];
  detail.stageExceptionFreshnessKnown = true;
  Object.assign(detail.run, { id: runId, status: "blocked", currentPhase: "infrastructure_error",
    gateState: { nodeId: target.id, failedAttemptId: failure.id } });
  Object.assign(detail.summary, { id: runId, status: "blocked", phase: "infrastructure_error",
    attention: { need: "hard", cause: "Command needs operator action", stopKey: "scoped-stop", since: 1 } });
  detail.binding.sessionRepoRoot = home.repo;
  const facts = { publishable: false, canMessage: false, stageLedger: true };
  const descriptor = workflowAttentionMoves(detail, facts).find(move => move.request?.action === "skip-stage")!;
  assert.ok(descriptor);
  const offers = (contract?: string) => offeredMoves({ registry }, detail, true, contract).find(({ fix }) => fix.id === descriptor.id)!;
  const legacy = offers();
  assert.equal(legacy.request, null);
  assert.equal(legacy.fix.runnable, false);
  assert.equal(legacy.fix.reason, SCOPED_STAGE_FIX_UPDATE);
  assert.equal(legacy.fix.requestId, undefined);
  const current = offers(SCOPED_STAGE_FIX_CONTRACT);
  assert.deepEqual(current.request, descriptor.request);
  assert.equal(current.fix.explanation, descriptor.explanation);
  const original = HomeDispatchInboxItemSchema.parse(await itemOf(home, taskId));
  const stageLedger = projectInboxStageLedger(workflows, detail, "session")!;
  const candidate = { ...original, run: { ...original.run!, runId, stageLedger, fixes: [current.fix] } };
  const proposed = proposeFix({ items: [candidate] }, { task: candidate.title, fix: current.fix.id });
  assert.ok("offer" in proposed);
  const disclosure = fixProposalText(proposed.offer, proposed.fix, "fixture", proposed.diagnosis);
  assert.ok(disclosure.includes(current.fix.explanation));
  assert.match(disclosure, /stages complete/);
  assert.match(disclosure, /Command timed out/);
  const confirmed = confirmedRequest({ code: "fixture", offer: proposed.offer, replied: true, approved: true, phraseTyped: false },
    { items: [candidate] }, { sessionId: home.sessionId, cwd: home.dir });
  assert.ok("request" in confirmed);
  assert.equal(confirmed.request.contract, SCOPED_STAGE_FIX_CONTRACT);
  assert.equal(confirmed.request.requestId, current.fix.requestId);
  const previousDaemon = { ...current.fix, contract: undefined };
  const reading = proposeFix({ items: [{ ...candidate, run: { ...candidate.run, fixes: [previousDaemon] } }] },
    { task: candidate.title, fix: current.fix.id });
  assert.ok("answer" in reading && /Update Mission Control/.test(reading.answer));
  const request = { taskId, runId, fixId: current.fix.id, requestId: current.fix.requestId };
  const submissionsBefore = store.listSubmissions(runId).map(submission => submission.id);
  const budgetBefore = budget(runId);
  for (const contract of [undefined, "scoped-stage-v99"]) {
    const reply = await runFix(home, { ...request, contract });
    assert.equal(reply.status, 403);
    assert.deepEqual(await refusal(reply), { code: "client_update_required", error: SCOPED_STAGE_FIX_UPDATE });
  }
  for (const rounds of [0, 1, null]) {
    const reply = await runFix(home, { ...request, contract: SCOPED_STAGE_FIX_CONTRACT, rounds });
    assert.equal(reply.status, 400);
    assert.deepEqual(await refusal(reply), {
      code: "bad_count", error: "This fix reserves the exact round and budget shown in the offer.",
    });
  }
  assert.equal((await refusal(await runFix(other, { ...request, contract: SCOPED_STAGE_FIX_CONTRACT }))).code, "outside_repository");
  assert.deepEqual(store.listSubmissions(runId).map(submission => submission.id), submissionsBefore);
  assert.equal(budget(runId), budgetBefore);
  assert.equal([...store.runEventsOfKind(runId, "repair_rounds_granted")].length, 0);
  delete detail.stageExceptionFreshnessKnown;
  assert.equal(offers(SCOPED_STAGE_FIX_CONTRACT), undefined);
  assert.deepEqual(store.stageExceptions(runId), []);
});

test("corrupt or stale headless detail preserves one stop and withholds its fixes", async t => {
  const { overrideFeatureFlag } = await import("./helpers/feature-flag-override.ts");
  overrideFeatureFlag(t, "workflow-inbox-cards", true);
  overrideFeatureFlag(t, "workflow-inbox-stage-ledger", true);
  const home = await homeIn("unreadable-stage");
  const { taskId, runId } = stoppedRun("unreadable-stage", home.repo);
  const manager = new WorkflowManager(registry, store);
  t.after(() => manager.stop());
  const routes = buildApp({ registry, reviews: new ReviewManager(registry), tasks: new TaskManager(registry),
    queues: new QueueManager(registry), workflows: manager });
  const readStop = async () => {
    const rows = (await inbox(home, routes)).items.filter(item => item.taskId === taskId);
    assert.equal(rows.length, 1);
    return HomeDispatchInboxItemSchema.parse(rows[0]);
  };
  const current = await readStop();
  const attention = current.run?.attention;
  assert.ok(attention?.cause);
  assert.equal(current.run?.stageLedgerState, "available");
  assert.ok(current.run?.fixes?.some(fix => fix.runnable));

  const original = manager.run.bind(manager);
  const found = original(runId);
  assert.equal(found.kind, "found");
  assert.equal(found.detail.summary.attention?.stopKey, attention.stopKey);
  // Change only the detail revision, leaving the stop key and runnable moves intact.
  const staleDetail = { ...found.detail, summary: { ...found.detail.summary, updatedAt: found.detail.summary.updatedAt - 1 } };
  for (const [state, result] of [
    ["corrupt", { kind: "corrupt" }],
    ["stale", { kind: "found", detail: staleDetail }],
  ] as const) {
    await t.test(`${state} detail withholds fixes`, async subtest => {
      subtest.mock.method(manager, "run", (id: string) => id === runId ? result : original(id));
      const row = await readStop();
      assert.deepEqual(row.run?.attention, attention);
      assert.equal(row.run?.stageLedgerState, state);
      assert.equal(row.run?.stageLedger, undefined);
      assert.equal(row.run?.fixes, undefined);
    });
  }
});
