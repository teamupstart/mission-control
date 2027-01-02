// What leaves the dashboard for a plugin: our own names only, and nothing a mapper did not write.
import assert from "node:assert/strict";
import test from "node:test";
import {
  PluginDataSchema, PluginQuestionSchema, PluginSessionSchema, PluginTaskSchema, PluginWorkflowRunSchema,
} from "../src/shared/plugin-api/v1/data.ts";
import type { ReviewItem, Session, SessionState, Task, TaskStatus } from "../src/shared/types.ts";
import type { WorkflowRunSummary } from "../src/shared/workflow.ts";
import { foldAttention } from "../src/web/lib/attention.ts";
import { PluginDataMapper, pluginQuestions, pluginSession, pluginTask, pluginWorkflowRun, type PluginSources } from "../src/web/ui-plugins/data.ts";
import { mkEnsembleSummary, mkSession, mkTask, mkTaskSummary } from "./helpers/session-fixture.ts";
import { mkReport } from "./helpers/report-fixture.ts";

const session = (over: Partial<Session> = {}) => pluginSession(mkSession(over), [], false);
const review = (over: Partial<ReviewItem> = {}): ReviewItem => ({
  id: "r-1", sessionId: "s1", kind: "input", title: "Which parser?", body: "Two would work.", status: "pending",
  response: null, createdAt: 1_000, resolvedAt: null, ...over,
});
const run = (over: Partial<WorkflowRunSummary> = {}): WorkflowRunSummary => ({
  id: "run", bindingId: "binding", workflowId: "workflow", workflowName: "Review", workflowVersion: 4, sessionId: "s1",
  noteKey: "note", status: "running", phase: "persona_review", round: 2, maxRepairRounds: 5, activePersonaNames: [],
  failedPersonaCount: 0, bypassedPersonaReview: false, gate: "none", gatePrNumber: null, gateHeadShort: null,
  reviewPosture: null, uncertainDeliveryCount: 0, refusedDeliveryCount: 0, updatedAt: 10, ...over,
});

test("a session is its name, agent, state, place and pull requests", () => {
  const mapped = session({
    id: "s1", name: "Fix login", state: "working", stateConfirmed: true, activity: "Running tests", gitBranch: "fix-login",
    repoRoot: "/work/shop", prUrl: "https://github.com/acme/shop/pull/7", prNumber: 7, prState: "open", prChecks: "passing",
    task: mkTaskSummary({ id: "t1", title: "Fix login", repoPrs: [
      { prUrl: "https://github.com/acme/shop/pull/7", prState: "open" },
      { prUrl: "https://github.com/acme/docs/pull/3", prState: "merged" },
    ] as never }),
  });
  PluginSessionSchema.parse(mapped);
  assert.equal(mapped.id, "s1");
  assert.equal(mapped.name, "Fix login");
  assert.equal(mapped.state, "working");
  assert.equal(mapped.activity, "Running tests");
  assert.equal(mapped.branch, "fix-login");
  assert.equal(mapped.taskId, "t1");
  assert.deepEqual(mapped.project, { path: "/work/shop", name: "shop" });
  assert.deepEqual(mapped.pullRequests, [
    { url: "https://github.com/acme/shop/pull/7", number: 7, state: "open", checks: "passing" },
    { url: "https://github.com/acme/docs/pull/3", number: 3, state: "merged", checks: null },
  ]);
});

test("every session state has a name of ours, and a question on its screen means it needs you", () => {
  const states: Record<SessionState, string> = {
    starting: "starting", working: "working", idle: "idle", awaiting_input: "needs-you", awaiting_review: "needs-you",
    stopping: "stopping", exited: "exited",
  };
  for (const [state, expected] of Object.entries(states)) {
    assert.equal(session({ state: state as SessionState, stateConfirmed: true }).state, expected, state);
  }
  const asking = session({ state: "working", stateConfirmed: true, paneDialog: { options: [], highlighted: 0, prompt: "Run it?" } as never });
  assert.equal(asking.state, "needs-you");
  assert.ok(asking.waitingFor);
});

test("a task and a workflow run use our words for every status", () => {
  const statuses: Record<TaskStatus, string> = {
    backlog: "backlog", dispatching: "starting", running: "running", hibernated: "sleeping", done: "done", cancelled: "cancelled", failed: "failed",
  };
  for (const [status, expected] of Object.entries(statuses)) assert.equal(pluginTask(mkTask({ status: status as TaskStatus })).status, expected);
  const task = pluginTask(mkTask({ id: "t1", title: "Fix login", intent: "Make it work", labels: ["web"], repoRoot: "/work/shop", backlogRank: 2, sessionId: "s1" }));
  PluginTaskSchema.parse(task);
  assert.equal(task.instructions, "Make it work");
  assert.equal(task.order, 2);
  assert.deepEqual([task.labels, task.project, task.sessionId], [["web"], { path: "/work/shop", name: "shop" }, "s1"]);

  const mapped = pluginWorkflowRun(run({ status: "waiting_for_session" }));
  PluginWorkflowRunSchema.parse(mapped);
  assert.equal(mapped.status, "waiting");
  assert.equal(mapped.workflow, "Review");
  assert.equal(pluginWorkflowRun(run({ status: "blocked" })).status, "blocked");
});

test("each inbox row becomes the questions it stands for, and a report becomes none", () => {
  const sessions = [
    mkSession({ id: "s1", name: "Asking" }),
    mkSession({ id: "s2", name: "Menu", paneDialog: { options: [{ number: 1, label: "Yes" }, { number: 2, label: "No" }], highlighted: 0, prompt: "Allow rm?" } as never }),
  ];
  const { items } = foldAttention({
    sessions,
    reviews: [
      review(),
      review({ id: "r-2", kind: "plan-decisions", decisions: [{
        id: "store", question: "Where?", allowOther: true, options: [{ id: "a", label: "Here", recommended: true }, { id: "b", label: "There", detail: "Slower" }],
      }] as never }),
      review({ id: "r-3", kind: "diff" as never }),
    ],
    ensembles: [mkEnsembleSummary({ id: "e1", status: "awaiting_decision" })],
    reports: [mkReport({ id: "rep-1" })],
  });
  assert.ok(items.some(({ kind }) => kind === "agent_reports"), "the report is in the inbox");
  const questions = items.flatMap(pluginQuestions);
  for (const question of questions) PluginQuestionSchema.parse(question);
  assert.deepEqual(questions.map(({ kind }) => kind), ["question", "question", "approval", "menu", "notice"]);
  assert.deepEqual(questions[1]!.parts, [{
    id: "store", text: "Where?", multiple: false, other: true,
    choices: [{ id: "a", label: "Here", detail: null, recommended: true }, { id: "b", label: "There", detail: "Slower", recommended: false }],
  }]);
  assert.equal(questions[3]!.sessionId, "s2");
  assert.deepEqual(questions[3]!.parts[0]!.choices.map(({ label }) => label), ["Yes", "No"]);
});

/** The object with a marked value beside every field it has, at every depth: what a new field looks like. */
function withSecrets<Value>(value: Value): Value {
  if (Array.isArray(value)) return value.map(withSecrets) as Value;
  if (value === null || typeof value !== "object") return value;
  return { ...Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, withSecrets(inner)])), addedLater: "SECRET" } as Value;
}

test("no field outside the schema leaves the dashboard, now or when one is added to a session", () => {
  const sessions = [mkSession({
    id: "s1", transcriptPath: "/home/me/SECRET.jsonl", task: mkTaskSummary({ id: "t1" }),
    blocker: { reason: "CI", waitingOn: "GitHub", resumeWhen: "green", referenceUrl: null, details: "SECRET" } as never,
  } as Partial<Session>)].map(withSecrets);
  const { items } = foldAttention({ sessions, reviews: [withSecrets(review({ response: "SECRET" }))], ensembles: [] });
  const sources: PluginSources = {
    sessions,
    tasks: [withSecrets(mkTask({ id: "t1", kickoffPrompt: "SECRET" } as Partial<Task>))],
    workflowRuns: [withSecrets(run({ noteKey: "SECRET" }))],
    inbox: items,
    residents: [],
    spokenNames: false,
  };
  const data = new PluginDataMapper().read(sources);
  PluginDataSchema.parse({ ...data, view: { skin: { id: "dark", scheme: "dark", values: {} }, search: "", screen: null, session: null } });
  assert.equal(data.questions.length, 1);
  assert.doesNotMatch(JSON.stringify(data), /SECRET|addedLater/);
});

test("an unchanged session keeps its mapped copy, and a changed one gets a new one", () => {
  const mapper = new PluginDataMapper();
  const same = mkSession({ id: "same" });
  const read = (changing: Session, residents: PluginSources["residents"]) => mapper.read({
    sessions: [same, changing], tasks: [], workflowRuns: [], inbox: [], residents, spokenNames: false,
  }).sessions;
  const residents: PluginSources["residents"] = [];
  const first = read(mkSession({ id: "b" }), residents);
  const second = read(mkSession({ id: "b" }), residents);
  assert.equal(second[0], first[0]);
  assert.notEqual(second[1], first[1]);
  assert.notEqual(read(mkSession({ id: "b" }), [])[0], first[0], "its name can depend on the residents");
});
