// One table over every exported schema in src/shared/home-dispatch.ts: each has at least one
// payload it must accept and one it must refuse. A schema added without a row fails the
// completeness test, so no contract ships unparsed.
import assert from "node:assert/strict";
import test from "node:test";
import * as contracts from "../src/shared/home-dispatch.ts";

const counts = { waiting: 0, blocked: 0, ready: 0, running: 1, queued: 0, shelved: 0, failed: 0 };
const registration = {
  sessionId: "s1", harness: "claude", cwd: "/repo", clientVersion: "1.0.0", source: "startup",
  entrypoint: null, interactive: true, beforeFirstPrompt: true, launcherDisabled: false,
};
const reviewer = { name: "Codex", runner: "codex", model: null, state: "running", attempt: 1, startedAt: 1, endedAt: null, failure: null };
const item = {
  taskId: "t1", title: "Fix it", kind: "bugfix", state: "running", origin: "mctl", changedAt: 1,
  canMessage: true, agent: "claude", runtime: null,
};
const target = { taskId: "t1", reviewId: "r1", sessionId: "s1" };
const resident = {
  runId: "run1", taskId: "t1", name: "Observer", builtIn: false, repos: 1, loopState: "waiting", needsYou: false, iteration: 0,
  nextWakeAt: null, pauseReason: null, wakeReason: null, runRequestedAt: null, contextPercent: null, costUsd: null,
};
const message = { id: "m1", role: "user", text: "hi", tools: [], ts: 0 };
const subagentLine = { type: "mission-explorer", state: "running", elapsedMs: 0, description: null };
const question = { id: "kind", header: "Kind", question: "What kind?", options: [{ value: "ship", label: "Ship" }] };
const pair = { model: null, transport: "exec" };
const readiness = {
  checkedAt: null, stale: true, accountChangeVisible: false, accountVerified: false,
  observed: { codexPath: null, binarySize: null, binaryMtime: null, authMtime: null, codexVersion: null, account: null },
  required: false, canStart: false, reviewPath: null, reviewsReady: false, workflows: [], reviewerSet: [pair],
  checks: [{ id: "codex-cli", level: "prerequisite", ok: null, required: true, detail: "x", fix: null }],
};
const draftSummary = {
  draftId: "d1", repoRoot: "/repo", kind: "ship", kindLabel: "Ship", afterWork: "None", afterWorkApplies: true,
  words: "w", context: null, needs: [], brief: "w", text: "t",
};

const launcherRepo = { name: "web", path: "/code/web", trusted: false, refusal: null };
const launcherModel = { id: "m1", label: "M1", efforts: ["low", "high"], defaultEffort: "high" };
const launcherAgent = { value: "claude", label: "Claude", defaultModel: "m1", defaultEfforts: ["low"], defaultEffort: "low", models: [launcherModel] };
const launcherAfterWork = { value: null, label: "None", default: true, needsLive: false };
const launcherChoices = { kind: "ship", kindLabel: "ship", afterWorkApplies: true, afterWork: [launcherAfterWork], agents: [launcherAgent], liveEnabled: true };

/** [schema name, a payload it accepts, a payload it refuses]. */
const launchTask = { id: "t1", title: "Task", callSign: "Nova", kind: "ship", status: "done", repoName: null };
const shapingRecord = { state: "ok", at: 1, entries: 0, bytes: 0, durationMs: 0, truncated: false, limit: null };
const launchSection = {
  id: "task-skill", label: "Task skill", token: "bugfix skill", state: "absent", detail: "none", bytes: null, text: null, format: "markdown", note: null,
};
const intentGoal = { noteKey: "agent:s1", objective: "Ship the parser", objectiveVersion: 2 };
const intentRun = {
  runId: "run-1", workflowName: "Review", status: "waiting_for_session", repoRoot: "/repo", frozen: true, intentState: "frozen",
  reviewingVersion: 1, liveVersion: 2, behind: true, canApply: true, adoptions: 0,
};
const intentChange = { id: 1, objectiveVersion: 2, objective: "Ship the parser", origin: "operator_edit", actor: "mctl", clicked: true, createdAt: 1 };
const TABLE: Array<[string, unknown, unknown]> = [
  ["HomeDispatchCallerSchema", { sessionId: "s1" }, {}],
  ["HomeSessionRegistrationSchema", registration, { ...registration, harness: "codex" }],
  ["HomeSessionRegistrationAnswerSchema",
    { sessionId: "s1", repoRoot: null, created: true, offerLauncher: false, counts: { running: 0, waiting: 0 }, daemonVersion: "1", minModApi: 1, dashboardUrl: "" },
    { sessionId: "s1" }],
  ["HomeSessionTrustSchema", { repoTrusted: true, autoTrusted: false, liveEnabled: true }, { repoTrusted: true }],
  ["InboxStateSchema", "waiting", "asleep"],
  ["ReviewerFailureClassSchema", "signed-out", "broken"],
  ["HomeDispatchReviewerSchema", reviewer, { ...reviewer, state: "done" }],
  ["HomeDispatchSubagentCountsSchema", { running: 0, finished: 0 }, { running: 1 }],
  ["HomeDispatchStageSchema", { name: "Review", tone: "running" }, { name: "Review", tone: "blocked" }],
  ["HomeDispatchStageMemberSchema", { name: "Risk", kind: "reviewer", tone: "skipped" }, { name: "Risk", kind: "other", tone: "skipped" }],
  ["HomeDispatchInboxItemSchema", item, { ...item, state: "asleep" }],
  ["HomeDispatchForemanSchema", { enabled: true, running: false }, { enabled: true }],
  ["HomeDispatchInboxSchema", { items: [item], needsYou: [], counts, slots: { used: 0, ceiling: 2 }, dashboardOnly: 0 }, { items: [] }],
  ["HomeDispatchGlobalSchema", { running: 3, waiting: 1, blocked: 0, queued: 0, ready: 0, slots: { used: 4, ceiling: 20 } }, { running: 3 }],
  ["HomeDispatchInboxQuerySchema", { repo: "*", session: "s1" }, { repo: 1 }],
  ["HomeDispatchAnswerRequestSchema", { ...target, action: "chat_first" }, { ...target, action: "approve_plan" }],
  ["HomeDispatchReceiptSchema", { reviewId: "r1", taskId: "t1", sent: "x", at: 1 }, { reviewId: "r1" }],
  ["HomeDispatchLauncherRepoSchema", launcherRepo, { ...launcherRepo, trusted: "yes" }],
  ["HomeDispatchLauncherReposRequestSchema", { sessionId: "s1", cwd: "/repo" }, { sessionId: "s1" }],
  ["HomeDispatchLauncherReposResponseSchema", { current: launcherRepo, nearby: [launcherRepo], truncated: false }, { current: launcherRepo, nearby: [launcherRepo] }],
  ["HomeDispatchLauncherChoicesRequestSchema", { sessionId: "s1", kind: "ship" }, { sessionId: "s1", kind: "nope" }],
  ["HomeDispatchLauncherModelSchema", launcherModel, { ...launcherModel, efforts: "high" }],
  ["HomeDispatchLauncherAgentSchema", launcherAgent, { ...launcherAgent, value: "nope" }],
  ["HomeDispatchLauncherAfterWorkSchema", launcherAfterWork, { ...launcherAfterWork, needsLive: "yes" }],
  ["HomeDispatchLauncherChoicesResponseSchema", launcherChoices, { ...launcherChoices, liveEnabled: "on" }],
  ["HomeDispatchLauncherTrustRequestSchema", { sessionId: "s1", op: "grant-repo", repo: "/repo" }, { sessionId: "s1", op: "grant-repo" }],
  ["HomeDispatchLauncherTrustResponseSchema", { liveEnabled: true, repoTrusted: null, repoChanged: false, liveChanged: false }, { liveEnabled: true }],
  ["HomeDispatchLauncherWorkStreamSchema",
    { id: "ws_01", name: "Payments v2", color: "#5e9cff", colorName: "Blue", active: 2, needsYou: 1 },
    { id: "ws_01", name: "Payments v2", color: "#5e9cff", colorName: "Blue", active: -1, needsYou: 0 }],
  ["HomeDispatchOptionsRequestSchema", { sessionId: "s1", cwd: "/repo", entry: "command" }, { sessionId: "s1", cwd: "/repo", entry: "other" }],
  ["HomeDispatchQuestionSchema", question, { ...question, id: "harness" }],
  ["HomeDispatchAgentChoiceSchema", { value: "claude", label: "Claude Code", defaultModel: "Opus 5.5" }, { value: "pi-2", label: "x", defaultModel: null }],
  ["HomeDispatchOptionsResponseSchema", { questions: [question] }, { questions: [{}] }],
  ["HomeDispatchDecisionFormSchema",
    { revisionHash: "h1", body: "b", decisions: [{ id: "d1", question: "q", options: [{ id: "add", label: "Add" }], allowsText: false }] },
    { revisionHash: "h1", body: "b" }],
  ["HomeDispatchDraftCreateSchema", { sessionId: "s1", kind: "ship" }, { sessionId: "s1" }],
  ["HomeDispatchDraftUpdateSchema", { sessionId: "s1", words: "x" }, { words: "x" }],
  ["HomeDispatchDraftConfirmSchema", { sessionId: "s1", choice: "start" }, { sessionId: "s1", choice: "go" }],
  ["HomeDispatchDraftSummarySchema", draftSummary, { ...draftSummary, brief: undefined }],
  ["HomeDispatchConfirmResultSchema", { choice: "cancel", taskId: null, started: false }, { choice: "cancel", started: false }],
  ["HomeDispatchResidentSchema", resident, { ...resident, loopState: "asleep" }],
  ["HomeDispatchResidentsSchema", { residents: [resident] }, { residents: [{}] }],
  ["HomeDispatchResidentActionRequestSchema", { sessionId: "s1" }, {}],
  ["HomeDispatchResidentActionResultSchema", { ok: true }, "ok"],
  ["HomeDispatchSubagentLineSchema", subagentLine, { ...subagentLine, state: "paused" }],
  ["HomeDispatchTranscriptQuerySchema", { session: "s1", since: "0" }, { since: "-1" }],
  ["HomeDispatchStreamQuerySchema", { repo: "/repo", from: "0" }, { from: "1.5" }],
  ["HomeDispatchTranscriptMessageSchema", message, {}],
  ["HomeDispatchTranscriptSchema",
    { sessionId: "s1", messages: [message], next: 1, canMessage: true, state: "running", elapsedMs: 1, costUsd: null, subagents: [subagentLine] },
    { sessionId: "s1", messages: [{}], next: 1, canMessage: true, state: "running", elapsedMs: 1, costUsd: null, subagents: [] }],
  ["HomeDispatchLaunchContextSectionSchema", launchSection, { ...launchSection, state: "lost" }],
  ["HomeDispatchLaunchContextSchema", { sessionId: "s1", bytes: 0, sections: [launchSection] }, { sessionId: "s1", bytes: 0 }],
  ["HomeDispatchTaskLaunchContextQuerySchema", { task: "Quasar", cwd: "/w" }, { task: "" }],
  ["HomeDispatchLaunchContextTaskSchema", launchTask, { ...launchTask, id: "" }],
  ["HomeDispatchTaskLaunchContextSchema",
    { task: launchTask, liveSession: false, notice: null, parts: ["standing"], launch: { sessionId: "s1", bytes: 0, sections: [] } },
    { task: launchTask, liveSession: false, notice: null, launch: { sessionId: "s1", bytes: 0, sections: [] } }],
  ["LaunchContextShapingRecordSchema", shapingRecord, { ...shapingRecord, state: "lost" }],
  ["LaunchContextShapersPartSchema", { available: true, reason: null, record: shapingRecord, shapers: [] }, { available: true, reason: null, record: shapingRecord }],
  ["LaunchContextSkillsPartSchema", { available: true, reason: null, skills: [] }, { available: true, reason: null }],
  ["LaunchContextAfterWorkPartSchema", { available: true, reason: null, skills: [], prompt: null }, { available: true, reason: null, skills: [] }],
  ["LaunchContextTextPartSchema", { available: true, reason: null, text: "t", bytes: 1, note: null }, { available: true, reason: null, text: "t", bytes: -1, note: null }],
  ["HomeDispatchLaunchCandidateSchema", { ...launchTask, launchedAt: 1, finished: false }, { ...launchTask, launchedAt: 1 }],
  ["HomeDispatchLaunchContextCandidatesSchema",
    { reason: "missing", finished: false, notice: "n", candidates: [{ ...launchTask, launchedAt: null, finished: true }] },
    { reason: "other", finished: false, notice: "n", candidates: [] }],
  ["HomeDispatchLaunchContextRefusalSchema", { error: "no task named x", code: "no_such_task" }, { code: "no_such_task" }],
  ["HomeDispatchSendRequestSchema", { sessionId: "s1", text: "hello" }, { sessionId: "s1", text: "" }],
  ["HomeDispatchSendResultSchema", { ok: true, at: 1 }, { ok: true }],
  ["HomeDispatchSessionFiguresSchema",
    { total: 0, kinds: Object.fromEntries(contracts.SESSION_FIGURE_KINDS.map((kind) => [kind, 0])) },
    { total: 0, kinds: {} }],
  ["CodexReadinessSchema", readiness, { ...readiness, accountVerified: undefined }],
  ["HomeDispatchReadinessQuerySchema", { live: "1" }, { live: "0" }],
  ["HomeDispatchConfigSchema", { launcher: { prompt: true } }, { launcher: {} }],
  ["HomeDispatchIntentRunSchema", intentRun, { ...intentRun, behind: "yes" }],
  ["HomeDispatchIntentReadSchema", { goal: intentGoal, history: [intentChange], opening: null, steering: [], runs: [intentRun] }, { goal: intentGoal, history: [{ ...intentChange, origin: "guessed" }], opening: null, steering: [], runs: [] }],
  ["HomeDispatchIntentEditResultSchema", { goal: intentGoal, change: intentChange, notice: "sent" }, { goal: intentGoal, change: intentChange }],
  ["HomeDispatchIntentStopAskingResultSchema",
    { stopAsking: { taskId: "t1", enabled: true, grantedAt: 1 }, change: { ...intentChange, origin: "stop_asking_granted" } },
    { stopAsking: { taskId: "t1", enabled: "yes", grantedAt: 1 }, change: null }],
  ["HomeDispatchIntentAdoptResultSchema",
    { adoptions: [{ runId: "run-1", adoption: { sequence: 1, objectiveVersion: 2, afterRound: 1 } }] },
    { adoptions: [{ runId: "run-1", adoption: { sequence: 0, objectiveVersion: 2, afterRound: 1 } }] }],
  ["HomeDispatchFixSchema",
    { id: "grant-rounds", role: "primary", label: "Grant 2 more rounds", explanation: "x", confirmation: null, runnable: true, requestId: "r1" },
    { id: "grant-rounds", role: "boss", label: "x", explanation: "x", confirmation: null, runnable: true }],
  ["HomeDispatchFixRequestSchema",
    { sessionId: "s1", taskId: "t1", runId: "run-1", fixId: "grant-rounds", requestId: "r1" },
    { sessionId: "s1", taskId: "t1", runId: "run-1", fixId: "grant-rounds" }],
  ["HomeDispatchFixResultSchema",
    { ok: true, fixId: "grant-rounds", runId: "run-1", idempotent: false, status: "blocked", phase: null },
    { ok: false, fixId: "grant-rounds", runId: "run-1", idempotent: false, status: "blocked", phase: null }],
];

type Parser = { safeParse: (value: unknown) => { success: boolean } };
const exported = (name: string) => (contracts as unknown as Record<string, Parser | undefined>)[name];

test("every exported schema has a row in the table", () => {
  const schemas = Object.keys(contracts).filter((name) => name.endsWith("Schema")).sort();
  assert.deepEqual(TABLE.map(([name]) => name).sort(), schemas);
});

for (const [name, valid, invalid] of TABLE) {
  test(`${name} accepts its valid payload and refuses its invalid one`, () => {
    const schema = exported(name);
    assert.ok(schema, `${name} is exported`);
    const accepted = schema.safeParse(valid);
    assert.equal(accepted.success, true, `${name} should accept the valid case`);
    assert.equal(schema.safeParse(invalid).success, false, `${name} should refuse the invalid case`);
  });
}

test("offsets accept zero and refuse negative and fractional values; live accepts only 1", () => {
  const since = contracts.HomeDispatchTranscriptQuerySchema;
  const from = contracts.HomeDispatchStreamQuerySchema;
  for (const [schema, key] of [[since, "since"], [from, "from"]] as const) {
    assert.equal(schema.safeParse({ [key]: "0" }).success, true);
    assert.equal(schema.safeParse({ [key]: "-1" }).success, false);
    assert.equal(schema.safeParse({ [key]: "1.5" }).success, false);
  }
  assert.equal(contracts.HomeDispatchReadinessQuerySchema.safeParse({ live: "1" }).success, true);
  for (const live of ["0", "true", ""]) assert.equal(contracts.HomeDispatchReadinessQuerySchema.safeParse({ live }).success, false);
});

test("the registration answer's optional repoSetup block parses, and an empty reasons list is refused", () => {
  const answer = { sessionId: "s1", repoRoot: "/repo", created: true, offerLauncher: false, counts: { running: 0, waiting: 0 }, daemonVersion: "1", minModApi: 1, dashboardUrl: "" };
  const block = { repoName: "repo", reasons: ["no-agents-md"], line: "repo is not set up for agents: no AGENTS.md" };
  const schema = contracts.HomeSessionRegistrationAnswerSchema;
  assert.equal(schema.safeParse(answer).success, true, "an older daemon's answer, with no block");
  assert.equal(schema.safeParse({ ...answer, repoSetup: block }).success, true);
  assert.equal(schema.safeParse({ ...answer, repoSetup: { ...block, reasons: [] } }).success, false);
  assert.equal(schema.safeParse({ ...answer, repoSetup: { ...block, reasons: ["unknown-reason"] } }).success, false);
});
