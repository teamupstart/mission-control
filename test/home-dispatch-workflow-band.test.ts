// The workflow band's daemon side: which runs get a tab, the stages one run reads at one round (walked
// with the dashboard's own fold), its pull request, and the two `/dispatch/workflow-runs` routes behind
// Headless mode.
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { after, test } from "node:test";
import {
  HomeDispatchWorkflowBandRunsSchema,
  HomeDispatchWorkflowBandViewSchema,
  workflowBandPullRequest,
} from "../src/shared/home-dispatch-workflow-band.ts";
import type { WorkflowBindingSummary, WorkflowRunDetail, WorkflowRunSummary } from "../src/shared/workflow.ts";
import { LADDER_NODE, LADDER_SUMMARY, attempt, ladderDetail, submission } from "./helpers/workflow-ladder.ts";
import { tempDir } from "./temp-root.mjs";

// Above the imports: `openDb` refuses a state dir this file did not name.
const home = tempDir("mission-home-dispatch-workflow-band-");
process.env.MISSION_HOME = home;

const { buildApp } = await import("../src/server/routes.ts");
const { Registry } = await import("../src/server/registry.ts");
const { ReviewManager } = await import("../src/server/reviews.ts");
const { QueueManager } = await import("../src/server/queue.ts");
const { TaskManager } = await import("./helpers/task-manager-fixture.ts");
const { closeDb } = await import("../src/server/db.ts");
const { ensureToken } = await import("../src/server/auth.ts");
const flags = await import("../src/server/feature-flags/index.ts");
const { workflowBandList, workflowBandView } = await import("../src/server/home-dispatch/workflow-band.ts");

after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

const summary = (patch: Partial<WorkflowRunSummary>): WorkflowRunSummary => ({ ...LADDER_SUMMARY, ...patch });

test("open runs are ordered by the caller's repository then recency, including runs with a gone session", () => {
  const { runs, sessionGoneRuns } = workflowBandList([
    summary({ id: "other-new", sessionId: live.id, repoRoot: "/other", updatedAt: 30 }),
    summary({ id: "here-old", sessionId: live.id, repoRoot: "/here", updatedAt: 10 }),
    summary({ id: "here-new", sessionId: fixing.id, repoRoot: "/here", updatedAt: 20 }),
    summary({ id: "dead-session", sessionId: "gone", repoRoot: "/here", updatedAt: 40 }),
    summary({ id: "unbound", sessionId: null, repoRoot: "/here", updatedAt: 50 }),
    summary({ id: "done", sessionId: live.id, repoRoot: "/here", status: "completed", updatedAt: 60 }),
  ], [live, fixing], [], 3, (root) => root === "/here");
  assert.deepEqual(runs.map((run) => [run.id, run.inThisRepo]), [["here-new", true], ["here-old", true], ["other-new", false]]);
  assert.deepEqual(sessionGoneRuns?.map((run) => run.id), ["unbound", "dead-session"]);
  assert.deepEqual(
    { round: runs[0]!.round, maxRepairRounds: runs[0]!.maxRepairRounds, workflowName: runs[0]!.workflowName },
    { round: 2, maxRepairRounds: 5, workflowName: "No-Mistakes Review" },
  );
});

test("history keeps the newest finished runs outside the live session group, caller's repository first", () => {
  const all = [
    summary({ id: "open", status: "running", sessionId: "s1", repoRoot: "/here", updatedAt: 90 }),
    summary({ id: "other-done", status: "completed", sessionId: "gone", repoRoot: "/other", updatedAt: 80 }),
    summary({ id: "here-failed", status: "failed", sessionId: "gone", repoRoot: "/here", updatedAt: 20 }),
    summary({ id: "here-cancelled", status: "cancelled", sessionId: null, repoRoot: "/here", updatedAt: 30 }),
    summary({ id: "here-done", status: "completed", sessionId: "s1", repoRoot: "/here", updatedAt: 10 }),
  ];
  const history = (count: number) => workflowBandList(all, [], [], count, (root) => root === "/here").history?.map((run) => run.id);
  assert.deepEqual(history(3), ["here-cancelled", "here-failed", "here-done"]);
  assert.deepEqual(history(10), ["here-cancelled", "here-failed", "here-done", "other-done"]);
  assert.deepEqual(history(0), []);
});

test("switching workflows names the active binding before its first run", () => {
  const active = binding(fixing.id, { id: "replacement", workflowName: "Release Review" });
  const archived = binding(fixing.id, { id: "superseded", state: "archived" });
  const finished = summary({ id: "superseded-run", sessionId: fixing.id, bindingId: archived.id, status: "cancelled" });
  const tabs = workflowBandList([finished], [fixing], [active, archived], 3, () => true).liveSessions;
  assert.deepEqual(tabs?.map((tab) => [tab.workflowName, tab.run]), [["Release Review", null]]);
});

test("the newest active run keeps the session tab when an older repository review finishes later", () => {
  const first = binding(fixing.id, { id: "first", repoRoot: "/first" });
  const second = binding(fixing.id, { id: "second", repoRoot: "/second" });
  const older = summary({ id: "older", sessionId: fixing.id, bindingId: first.id, status: "completed", startedAt: 10, updatedAt: 40 });
  const newer = summary({ id: "newer", sessionId: fixing.id, bindingId: second.id, startedAt: 20, updatedAt: 20 });
  const neighbor = binding(armed.id);
  const other = summary({ id: "other", sessionId: armed.id, bindingId: neighbor.id, startedAt: 15, updatedAt: 30 });
  const tabs = workflowBandList([older, other, newer], [fixing, armed], [first, second, neighbor], 3, () => true).liveSessions;
  assert.deepEqual(tabs?.map((tab) => [tab.id, tab.run?.id]), [[armed.id, "other"], [fixing.id, "newer"]]);
});

test("legacy history keeps the run on a session tab and deduplicated history fills the limit with earlier runs", () => {
  const first = binding(fixing.id, { id: "first", repoRoot: "/first" });
  const second = binding(fixing.id, { id: "second", repoRoot: "/second" });
  const older = summary({ id: "older", sessionId: fixing.id, bindingId: first.id, status: "failed", startedAt: 10, updatedAt: 40 });
  const newest = summary({ id: "newest", sessionId: fixing.id, bindingId: second.id, status: "completed", startedAt: 20, updatedAt: 50 });
  const departed = summary({ id: "departed", sessionId: "gone", status: "completed", updatedAt: 30 });
  const list = workflowBandList([newest, older, departed], [fixing], [first, second], 2, () => true);
  assert.deepEqual(list.liveSessions?.map((tab) => tab.run?.id), ["newest"]);
  assert.deepEqual(list.history?.map((run) => run.id), ["newest", "older"]);
  assert.deepEqual(list.deduplicatedHistory?.map((run) => run.id), ["older", "departed"]);
});

test("a run's stages read as the dashboard's stage meter reads them, and it opens on the stage it is on", () => {
  const view = workflowBandView(ladderDetail("changes"), undefined, 0);
  assert.equal(HomeDispatchWorkflowBandViewSchema.safeParse(view).success, true);
  assert.deepEqual(view.round, { number: 2, inspectorOnly: false });
  assert.deepEqual(view.stages?.map((stage) => stage.tone), ["passed", "passed", "failed"]);
  assert.equal(view.current, 2);
  const reviewer = view.stages![2]!.rows.find((row) => row.tone === "failed")!;
  assert.match(reviewer.meta, /reviewer/, "a reviewer's line names its model");
  assert.equal(reviewer.note?.length ? true : false, true, "a reviewer's line carries its verdict summary");
});

test("a check's line is its command, its exit code and its run time, with the tail of a failure's output", () => {
  const detail = ladderDetail("reviewing");
  detail.attempts = detail.attempts.map((a) => a.nodeId === LADDER_NODE.test
    ? attempt(LADDER_NODE.test, {
      verdict: { verdict: "fail" },
      startedAt: 0,
      finishedAt: 252_000,
      output: { status: "failed", slot: "test", command: ["npm", "test"], exitCode: 1, output: "a\nb\n\nc\nd\n", truncatedBytes: 0, note: "The command exited 1." },
    })
    : a);
  const checks = workflowBandView(detail, undefined, 0).stages![0]!;
  const failed = checks.rows.find((row) => row.title === "$ npm test")!;
  assert.equal(failed.tone, "failed");
  assert.equal(failed.meta, "Failed · exit 1 · 4m12s");
  assert.deepEqual(failed.tail, ["b", "c", "d"], "the last three lines that say something");
  const passed = checks.rows.find((row) => row.title === "$ npm run typecheck")!;
  assert.deepEqual(passed.tail, [], "a passed command shows no output");
});

test("a command's colour codes and control characters never reach the wire", () => {
  const ESC = "\u001b";
  const detail = ladderDetail("reviewing");
  detail.attempts = detail.attempts.map((a) => a.nodeId === LADDER_NODE.test
    ? attempt(LADDER_NODE.test, {
      verdict: { verdict: "fail" },
      startedAt: 0,
      finishedAt: 1_000,
      output: { status: "failed", slot: "test", command: ["npm", `${ESC}[1mtest${ESC}[0m`], exitCode: 1, output: `ok\n${ESC}[31mnot ok 1${ESC}[0m\n${ESC}]0;title\u0007bell\u0007\n`, truncatedBytes: 0, note: `${ESC}[33mThe command exited 1.${ESC}[0m` },
    })
    : a);
  const row = workflowBandView(detail, undefined, 0).stages![0]!.rows.find((r) => r.title === "$ npm test")!;
  assert.deepEqual(row.tail, ["ok", "not ok 1", "bell"]);
  // eslint-disable-next-line no-control-regex
  const dirty = (text: string) => /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/.test(text);
  assert.equal([row.title, row.meta, row.note ?? "", ...row.tail].some(dirty), false);
});

test("the workflow band preserves the CodeRabbit error cause while redacting the credential", () => {
  const detail = ladderDetail("reviewing");
  const version = detail.version!;
  detail.version = {
    ...version,
    graph: {
      ...version.graph,
      nodes: version.graph.nodes.map((node) => node.kind === "check" && node.id === LADDER_NODE.test
        ? { ...node, slot: "coderabbit" }
        : node),
    },
  };
  const fixtureValue = "fixture-coderabbit-token";
  detail.attempts = detail.attempts.map((row) => row.nodeId === LADDER_NODE.test
    ? { ...row, state: "error", verdict: null, output: { codeRabbitExecutionError: true },
      error: `CodeRabbit could not authenticate: token=${fixtureValue}` }
    : row);
  const row = workflowBandView(detail, undefined, 0).stages![0]!.rows.find((r) => r.key === LADDER_NODE.test)!;
  assert.match(row.meta, /^Command failed to run/);
  assert.equal(row.note?.includes(fixtureValue), false, "the headless projection does not expose the credential");
  assert.equal(row.note, "CodeRabbit could not authenticate: token=[redacted]");

  detail.attempts = detail.attempts.map((entry) => entry.nodeId === LADDER_NODE.test
    ? { ...entry, output: null }
    : entry);
  const historical = workflowBandView(detail, undefined, 0).stages![0]!.rows.find((r) => r.key === LADDER_NODE.test)!;
  assert.equal(historical.meta, row.meta);
  assert.equal(historical.note, null, "historical errors keep their previous workflow band presentation");
});

test("a reviewer's call count and cost are marked as a floor when the detail holds only a page of the calls", () => {
  const detail = ladderDetail("changes");
  const reviewing = detail.attempts.find((a) => a.nodeId !== LADDER_NODE.test && a.nodeId !== LADDER_NODE.typecheck && a.model)!;
  detail.llmCalls = [{ id: "c1", nodeAttemptId: reviewing.id, costUsd: 0.5 } as never];
  const meta = (d: WorkflowRunDetail) => workflowBandView(d, undefined, 0).stages!.flatMap((stage) => stage.rows).find((row) => row.meta.includes("call"))?.meta;
  assert.match(meta(detail) ?? "", /1 call · .*\$0\.50$/);
  detail.nextLlmCallAfter = "c1";
  assert.match(meta(detail) ?? "", /1\+ calls · .*\$0\.50\+$/);
});

test("an earlier round walks that round's submission, and a round the run never had falls back to the newest", () => {
  const detail = ladderDetail("changes");
  const first = submission({ id: "round-1", round: 1, status: "completed" });
  detail.submissions = [first, ...detail.submissions];
  detail.attempts = [...detail.attempts, attempt(LADDER_NODE.typecheck, { id: "early", submissionId: "round-1", state: "running", verdict: null, finishedAt: null })];
  const earlier = workflowBandView(detail, 1, 0);
  assert.deepEqual(earlier.rounds, [1, 2]);
  assert.equal(earlier.round?.number, 1);
  assert.equal(earlier.stages?.[0]?.tone, "running");
  assert.equal(workflowBandView(detail, 9, 0).round?.number, 2);
});

test("an Inspector-only round runs no stages, and the band opens on the newest round that does", () => {
  const detail = ladderDetail("gate");
  const prior = detail.submissions[0]!;
  detail.submissions = [prior, { ...prior, id: "inspector-only", round: prior.round + 1, mode: "inspector_only" }];
  assert.equal(workflowBandView(detail, undefined, 0).round?.number, prior.round);
  const inspector = workflowBandView(detail, prior.round + 1, 0);
  assert.deepEqual([inspector.round, inspector.stages], [{ number: prior.round + 1, inspectorOnly: true }, null]);
});

test("the pull request comes from the Inspector gate, numbered by its key, and only an https address passes", () => {
  assert.deepEqual(workflowBandView(ladderDetail("gate"), undefined, 0).pullRequest, { number: 301, url: "https://example.test/pull/301" });
  assert.equal(workflowBandView(ladderDetail("reviewing"), undefined, 0).pullRequest, null);
  assert.deepEqual(workflowBandPullRequest({ prKey: null, prUrl: "https://github.com/o/r/pull/2465" }), { number: 2465, url: "https://github.com/o/r/pull/2465" });
  assert.equal(workflowBandPullRequest({ prKey: "o/r#7", prUrl: "javascript:alert(1)" }), null);
  assert.equal(workflowBandPullRequest({ prKey: "o/r#7", prUrl: "http://github.com/o/r/pull/7" }), null);
  assert.equal(workflowBandPullRequest(null), null);
});

test("the stage whose session action opens the pull request is marked, and no other", () => {
  const detail = ladderDetail("gate");
  const graph = detail.version!.graph;
  const end = graph.nodes.find((node) => node.kind === "end")!;
  const into = graph.edges.find((edge) => edge.target === end.id)!;
  const action = "40000000-0000-4000-8000-000000000001";
  graph.nodes.push({
    id: action, kind: "session_action", position: { x: 0, y: 0 },
    action: { sourceSessionActionId: "action-pr", sourceRevision: 1, name: "Open pull request", description: "", promptMarkdown: "x", requiredSkillId: null, completion: { kind: "pull_request" } },
  } as never);
  graph.edges = [
    ...graph.edges.filter((edge) => edge !== into),
    { ...into, target: action, targetPort: "activate" },
    { id: "40000000-0000-4000-8000-000000000002", source: action, sourcePort: "complete", target: end.id, targetPort: "terminal" } as never,
  ];
  const stages = workflowBandView(detail, undefined, 0).stages!;
  assert.deepEqual(stages.map((stage) => stage.opensPullRequest), [...Array(stages.length - 1).fill(false), true]);
});

// The routes, through the real app.
const registry = new Registry();
const live = registry.registerSdkSession({ id: "sdk:band-live", agent: "claude", name: "band-live", cwd: home, agentSessionId: "agent:band-live" });
const fixing = registry.registerSdkSession({ id: "sdk:fixing", agent: "claude", name: "Fixing", cwd: home, repoRoot: home });
const armed = registry.registerSdkSession({ id: "sdk:armed", agent: "claude", name: "Armed", cwd: home, repoRoot: home });
const exited = registry.registerSdkSession({ id: "sdk:exited", agent: "claude", name: "Exited", cwd: home });
registry.applyDriverEvent(fixing.id, { kind: "state", state: "working", activity: null });
registry.applyDriverEvent(armed.id, { kind: "state", state: "idle", activity: null });
registry.applyDriverEvent(exited.id, { kind: "exited", reason: "done", resumable: false });
const binding = (sessionId: string, patch: Partial<WorkflowBindingSummary> = {}): WorkflowBindingSummary => ({
  id: sessionId, sessionId, workflowId: "workflow", workflowVersionId: "version", workflowName: "No-Mistakes Review",
  workflowVersion: 4, noteKey: sessionId, repoRoot: home, state: "active", triggerMode: "manual", deliveryMode: "preview", updatedAt: 1,
  ...patch,
});
const bindings = [
  binding(fixing.id), binding(fixing.id, { id: "second-binding" }), binding(armed.id),
  binding(live.id, { state: "archived" }), binding(exited.id), binding("gone"),
];
const detail: WorkflowRunDetail = ladderDetail("gate");
const runs = [
  summary({ id: "run", sessionId: live.id, repoRoot: home }),
  summary({ id: "stale", sessionId: "gone", repoRoot: home }),
  summary({ id: "exited-open", sessionId: exited.id, status: "blocked", repoRoot: home, updatedAt: 50 }),
  summary({ id: "fixing-old", sessionId: fixing.id, bindingId: fixing.id, status: "failed", repoRoot: home, startedAt: 10, updatedAt: 60 }),
  summary({ id: "fixing-latest", sessionId: fixing.id, bindingId: "second-binding", status: "completed", repoRoot: home, startedAt: 20, updatedAt: 70 }),
  ...[1, 2, 3, 4].map((n) => summary({ id: `done-${n}`, status: "completed", sessionId: "gone", repoRoot: home, updatedAt: n })),
];
const { createTestWorkflowRouter } = await import("./helpers/workflow-engine-router.ts");
const app = buildApp({
  registry,
  reviews: new ReviewManager(registry),
  tasks: new TaskManager(registry),
  queues: new QueueManager(registry),
  workflowRouter: createTestWorkflowRouter({
    bindingSummaries: () => bindings,
    runs: () => runs,
  }),
  // The app also reads its plan publications and V1 run detail at start.
  workflows: {
    run: (id: string) => (id === "run" ? { kind: "found", detail } : { kind: "missing" }),
    localPlanPublication: () => null,
  } as never,
});

test("the daemon lists live bound sessions between runs and exposes open runs with a gone session", async () => {
  setFlag("headless-mode", true);
  const response = await get(`/dispatch/workflow-runs?repo=${encodeURIComponent(home)}`);
  assert.equal(response.status, 200);
  const wire: unknown = await response.json();
  const body = HomeDispatchWorkflowBandRunsSchema.parse(wire);
  assert.deepEqual(body.liveSessions?.map((session) => [session.id, session.state, session.tone, session.run?.id ?? null]), [
    [fixing.id, "working", "running", "fixing-latest"],
    [armed.id, "idle", "waiting", null],
  ]);
  assert.deepEqual(body.sessionGoneRuns?.map((run) => run.id), ["exited-open", "stale"]);
  assert.deepEqual(body.history?.map((run) => run.id), ["fixing-latest", "fixing-old", "done-4"]);
  assert.deepEqual(body.deduplicatedHistory?.map((run) => run.id), ["fixing-old", "done-4", "done-3"]);
  assert.equal(HomeDispatchWorkflowBandRunsSchema.safeParse({ runs: body.runs }).success, true);
  assert.deepEqual(body, wire);
});
// The command line names its repository itself; a home session is resolved from its registration.
const headers = { host: "127.0.0.1:7317", "x-harness-token": ensureToken(), "x-harness-surface": "cli" };
const get = (path: string) => app.request(path, { headers });

function setFlag(id: string, enabled: boolean): void {
  assert.equal(flags.applyFeatureFlagIntent({ kind: "flag", id, enabled }).ok, true);
}

test("the list holds the live session's run and the detail is its stage view", async () => {
  setFlag("headless-mode", true);
  const listed = await get(`/dispatch/workflow-runs?repo=${encodeURIComponent(home)}`);
  assert.equal(listed.status, 200);
  const body = HomeDispatchWorkflowBandRunsSchema.parse(await listed.json());
  assert.deepEqual(body.runs.map((run) => run.id), ["run"]);
  assert.deepEqual(body.history?.map((run) => run.id), ["fixing-latest", "fixing-old", "done-4"], "three finished runs unless asked");
  const ten = HomeDispatchWorkflowBandRunsSchema.parse(await (await get(`/dispatch/workflow-runs?repo=${encodeURIComponent(home)}&history=10`)).json());
  assert.equal(ten.history?.length, 6);
  assert.equal(ten.deduplicatedHistory?.length, 5);
  assert.equal((await get(`/dispatch/workflow-runs?repo=${encodeURIComponent(home)}&history=21`)).status, 400, "history past 20 is refused");

  const viewed = await get(`/dispatch/workflow-runs/run?repo=${encodeURIComponent(home)}&round=3`);
  assert.equal(viewed.status, 200);
  const view = HomeDispatchWorkflowBandViewSchema.parse(await viewed.json());
  assert.deepEqual([view.runId, view.round?.number, view.pullRequest?.number], ["run", 3, 301]);

  assert.equal((await get(`/dispatch/workflow-runs/nope?repo=${encodeURIComponent(home)}`)).status, 404);
  assert.equal((await get(`/dispatch/workflow-runs/run?repo=${encodeURIComponent(home)}&round=x`)).status, 400);
});

test("both routes refuse a caller that names no session and is not the command line, as every dispatch read does", async () => {
  setFlag("headless-mode", true);
  const modHeaders = { host: "127.0.0.1:7317", "x-harness-token": ensureToken() };
  for (const path of ["/dispatch/workflow-runs", "/dispatch/workflow-runs/run"]) {
    const res = await app.request(path, { headers: modHeaders });
    assert.equal(res.status, 400, path);
    assert.match(((await res.json()) as { error: string }).error, /session is required/, path);
    const stranger = await app.request(`${path}?session=unknown`, { headers: modHeaders });
    assert.notEqual(stranger.status, 200, `${path} with an unregistered session`);
  }
  // The command line names its repository instead of a session, and is let in.
  assert.equal((await get(`/dispatch/workflow-runs/run?repo=${encodeURIComponent(home)}`)).status, 200);
  assert.equal((await get("/dispatch/workflow-runs/run")).status, 400, "the command line must say which repository");
});

test("with Headless mode off, both routes answer the flag-off reply that names it", async () => {
  setFlag("headless-mode", false);
  const res = await get(`/dispatch/workflow-runs/run?repo=${encodeURIComponent(home)}`);
  assert.equal(res.status, 404);
  assert.equal(((await res.json()) as { feature?: string }).feature, "headless-mode");
});

test("Local Inspector change requests read Changes requested in the workflow band while errors keep Command failed to run", () => {
  const base = ladderDetail("reviewing");
  const session = base.version!.graph.nodes.find((node) => node.kind === "session")!;
  const end = base.version!.graph.nodes.find((node) => node.kind === "end")!;
  const inspectorNodeId = "30000000-0000-4000-8000-000000000909";
  base.version = {
    ...base.version!,
    graph: {
      nodes: [
        session,
        { id: inspectorNodeId, kind: "check", slot: "inspector", position: { x: 200, y: 0 } },
        end,
      ],
      edges: [
        { id: "e-submit", source: session.id, sourcePort: "submitted", target: inspectorNodeId, targetPort: "activate" },
        { id: "e-pass", source: inspectorNodeId, sourcePort: "pass", target: end.id, targetPort: "terminal" },
        { id: "e-fail", source: inspectorNodeId, sourcePort: "fail", target: session.id, targetPort: "return_for_changes" },
      ] as never,
    },
  };
  base.attempts = [attempt(inspectorNodeId, {
    persona: null,
    verdict: { verdict: "fail" },
    startedAt: 0,
    finishedAt: 12_000,
    output: {
      status: "failed",
      slot: "inspector",
      command: null,
      exitCode: null,
      output: "src/app.ts:10 major: Replace placeholder",
      truncatedBytes: 0,
      note: "Local Inspector found issues at major severity or above.",
    },
  })];
  const changesRow = workflowBandView(base, undefined, 0).stages![0]!.rows[0]!;
  assert.equal(changesRow.tone, "failed");
  assert.equal(changesRow.meta, "Changes requested · 12s");

  base.attempts = [attempt(inspectorNodeId, {
    persona: null,
    state: "error",
    verdict: null,
    startedAt: 0,
    finishedAt: 5_000,
    output: null,
    error: "Local Inspector requires permission.",
  })];
  const errorRow = workflowBandView(base, undefined, 0).stages![0]!.rows[0]!;
  assert.equal(errorRow.tone, "failed");
  assert.equal(errorRow.meta, "Command failed to run · 5s");
});
