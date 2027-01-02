// Every change a plugin can make, as the exact request it turns into, and who may ask for one.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { chmodSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { after, beforeEach } from "node:test";
import { Hono } from "hono";
import { PLUGIN_OPERATION_NAMES, type PluginOperationInput, type PluginOperationName } from "../src/shared/plugin-api/v1/operations.ts";
import { PLUGIN_SECTION } from "../src/shared/plugin-api/v1/manifest.ts";
import type { ReviewItem } from "../src/shared/types.ts";
import { DASHBOARD, activityOf, approvedPlugin, operate, type ApprovedPlugin } from "./helpers/ui-plugin-operations.ts";
import { tempDir } from "./temp-root.mjs";

const home = tempDir("ui-plugin-operations-");
process.env.MISSION_HOME = home;
const db = await import("../src/server/db.ts");
const { PLUGINS_FLAG_ID } = await import("../src/shared/feature-flag-registry.ts");
const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
const { UiPluginStore } = await import("../src/server/ui-plugins/store.ts");
const { registerUiPluginRoutes } = await import("../src/server/ui-plugins/routes.ts");
const { pluginCaller } = await import("../src/server/ui-plugins/caller.ts");
const { isOperatorDashboardRequest, sessionControlActor } = await import("../src/server/session-control.ts");

after(() => {
  db.closeDb();
  rmSync(home, { recursive: true, force: true });
});

/** Named here so a line that sends it is not taken for a secret, which would hide this file from a review. */
const AGENT_HEADER = "x-harness-token";
const CONFIRMED = "f".repeat(64);
const ask = (fields: Partial<ReviewItem>): ReviewItem => ({
  id: "q1", sessionId: "s1", kind: "input", title: "Which database?", body: "", status: "pending", response: null,
  createdAt: 1, resolvedAt: null, ...fields,
} as ReviewItem);
const QUESTIONS: Record<string, ReviewItem> = {
  q1: ask({ kind: "plan-decisions", decisions: [
    { id: "db", question: "Which database?", options: [{ id: "a", label: "SQLite" }, { id: "b", label: "Postgres" }] },
    { id: "extras", question: "What else?", options: [{ id: "x", label: "Docs" }, { id: "y", label: "Tests" }], multiSelect: true, allowOther: true },
  ] }),
  open: ask({ id: "open", title: "Anything to add?" }),
  plan: ask({ id: "plan", kind: "plan", title: "The plan" }),
};

interface Seen { method: string; path: string; body: unknown; plugin: unknown; headers: Record<string, string | undefined>; dashboard: boolean }
let store: InstanceType<typeof UiPluginStore>;
let app: Hono;
let plugin: ApprovedPlugin;
let seen: Seen[];
let answer: (path: string) => Response;
let n = 0;

beforeEach(async () => {
  db.openDb().exec("DELETE FROM ui_plugins");
  applyFeatureFlagIntent({ kind: "flag", id: PLUGINS_FLAG_ID, enabled: true });
  store = new UiPluginStore();
  app = new Hono();
  registerUiPluginRoutes(app, {
    authed: () => false, store,
    operations: {
      review: (id) => QUESTIONS[id],
      names: { session: (id) => `Session ${id}`, task: (id) => `Task ${id}`, resident: (id) => `Resident ${id}`, run: (id) => `Run ${id}` },
    },
  });
  seen = [];
  answer = () => Response.json({ ok: true });
  // Every other path stands for one of the daemon's own handlers.
  app.all("*", async (c) => {
    seen.push({
      method: c.req.method, path: c.req.path, body: await c.req.json(), plugin: pluginCaller(c.req.raw),
      headers: { surface: c.req.header("x-mission-operation-surface"), actor: c.req.header("x-mission-operation-actor"), id: c.req.header("x-mission-operation-id"), token: c.req.header("x-harness-token") },
      dashboard: isOperatorDashboardRequest(c) && sessionControlActor(c.req.raw) === undefined,
    });
    return answer(c.req.path);
  });
  plugin = await approvedPlugin(store, home, `acme-${++n}`);
});

const REQUEST = "0b9f2a52-31c4-4a8e-9a3e-6f1d2f9c3e11";
const issue = { type: "bug", title: "It broke", details: "When I press it", attachmentUploadIds: [], requestId: REQUEST, client: "electron" } as const;
type Expected = { input: unknown; requests: [method: string, path: string, body: unknown][]; target: string | null; result?: unknown; reply?: (path: string) => unknown };
const EXPECTED: { [Name in PluginOperationName]: Expected & { input: PluginOperationInput<Name> } } = {
  "send-message": { input: { sessionId: "s/1", text: "Run the tests" }, requests: [["POST", "/api/sessions/s%2F1/send", { text: "Run the tests", submit: true }]], target: "Session s/1" },
  "interrupt-session": { input: { sessionId: "s1" }, requests: [["POST", "/api/sessions/s1/interrupt", {}]], target: "Session s1" },
  "stop-session": { input: { sessionId: "s1" }, requests: [["POST", "/api/sessions/s1/kill", {}]], target: "Session s1" },
  "rename-session": { input: { sessionId: "s1", name: "Ada" }, requests: [["POST", "/api/sessions/s1/rename", { name: "Ada" }]], target: "Session s1" },
  "create-task": {
    input: { project: "/repo", instructions: "Fix the login\nIt fails", labels: ["ui"] },
    requests: [["POST", "/api/tasks", { repoRoot: "/repo", intent: "Fix the login\nIt fails", labels: ["ui"], backlog: true }]],
    target: "Fix the login", result: { taskId: "t9" }, reply: () => ({ id: "t9", title: "Fix the login" }),
  },
  "edit-task": {
    input: { taskId: "t1", title: "Sign in" }, requests: [["POST", "/api/tasks/t1/update", { title: "Sign in" }]], target: "Task t1", result: { taskId: "t1" },
  },
  "start-task": { input: { taskId: "t1" }, requests: [["POST", "/api/tasks/t1/dispatch", {}]], target: "Task t1", result: { taskId: "t1" } },
  "reorder-task": { input: { taskId: "t1", before: "t2" }, requests: [["POST", "/api/tasks/t1/reorder", { position: "before", anchorTaskId: "t2" }]], target: "Task t1" },
  "answer-question": {
    input: { questionId: "q1", parts: [{ id: "extras", choices: ["y", "x"], other: " and a changelog " }, { id: "db", choices: ["a"] }] },
    requests: [["POST", "/api/reviews/q1/resolve", {
      action: "answer", by: "human",
      response: "Plan decisions submitted:\n\n• Which database?\n  → SQLite\n\n• What else?\n  → Docs, Tests\n  Context: and a changelog",
      selections: [{ decisionId: "db", selected: ["a"], other: null }, { decisionId: "extras", selected: ["y", "x"], other: "and a changelog" }],
    }]],
    target: "Which database?",
  },
  "dismiss-question": { input: { questionId: "q1" }, requests: [["POST", "/api/reviews/q1/resolve", { action: "dismiss", by: "human" }]], target: "Which database?" },
  "set-session-control": { input: { sessionId: "s1", enabled: true }, requests: [["PUT", "/api/sessions/s1/session-control", { enabled: true, requestId: REQUEST }]], target: "Session s1" },
  "set-session-settings": { input: { enabled: false }, requests: [["PUT", "/api/session-settings-access", { enabled: false, requestId: REQUEST }]], target: null },
  "launch-resident": {
    input: { resident: "r1", project: "/repo", instructions: "Watch" },
    requests: [["POST", "/api/residents/profiles/r1/launch", { repoRoot: "/repo", instructions: "Watch", requestId: REQUEST, answerWhen: "accepted" }]],
    target: "Resident r1", reply: () => ({ state: "launched" }),
  },
  "record-decision": { input: { runId: "run1", decision: "Keep the old API" }, requests: [["POST", "/api/workflow-runs/run1/record-decision", { requestId: REQUEST, decision: "Keep the old API" }]], target: "Run run1" },
  "report-issue": {
    input: { type: "bug", title: "It broke", details: "When I press it" },
    requests: [["POST", "/api/product-issues/confirm", issue], ["POST", "/api/product-issues", { ...issue, confirmationToken: "f".repeat(64) }]],
    target: "It broke", result: { url: "https://example.com/1" },
    reply: (path) => path.endsWith("/confirm") ? { outcome: "confirmation", token: CONFIRMED } : { outcome: "created", issueUrl: "https://example.com/1" },
  },
};

for (const name of PLUGIN_OPERATION_NAMES) {
  test(`${name} becomes the request the dashboard's own button sends, as the operator`, async () => {
    const { input, requests, target, result = {}, reply } = EXPECTED[name];
    if (reply) answer = (path) => Response.json(reply(path));
    assert.deepEqual(await operate(app, plugin, name, input, { requestId: REQUEST }), { status: 200, body: { ok: true, result } });
    assert.deepEqual(seen.map(({ method, path, body }) => [method, path, body]), requests);
    for (const request of seen) {
      assert.deepEqual(request.plugin, { id: plugin.id, name: "Acme Board" });
      assert.deepEqual(request.headers, { surface: "plugin", actor: "human", id: REQUEST.replaceAll("-", ""), token: undefined });
      assert.equal(request.dashboard, true);
    }
    const [row, ...rest] = await activityOf(app, plugin);
    assert.deepEqual([row!.operation, row!.target, row!.state, row!.reason, rest.length], [name, target, "done", null, 0]);
  });
}

test("the other forms of a place in the backlog and of an answer", async () => {
  const requested = async (name: PluginOperationName, input: object) => {
    seen = [];
    assert.equal((await operate(app, plugin, name, input)).status, 200);
    return seen[0]!.body;
  };
  assert.deepEqual(await requested("reorder-task", { taskId: "t1", to: "top" }), { position: "top" });
  assert.deepEqual(await requested("reorder-task", { taskId: "t1", after: "t3" }), { position: "after", anchorTaskId: "t3" });
  assert.deepEqual(await requested("create-task", { project: "/repo", instructions: "Go", agent: "codex", start: true }), { repoRoot: "/repo", intent: "Go", agent: "codex", backlog: false });
  assert.deepEqual(await requested("answer-question", { questionId: "open", text: "No" }), { action: "answer", response: "No", by: "human" });
  assert.deepEqual(await requested("answer-question", { questionId: "plan", approved: true }), { action: "approve", response: null, by: "human" });
  assert.deepEqual(await requested("answer-question", { questionId: "plan", approved: false, text: "Too big" }), { action: "reject", response: "Too big", by: "human" });
});

test("an answer that does not fit its question never reaches the handler", async () => {
  const sqlite = { id: "db", choices: ["a"] };
  for (const [input, why] of [
    [{ questionId: "q1", parts: [sqlite] }, /Answer every part.*What else/],
    [{ questionId: "q1", parts: [sqlite, { id: "extras", choices: [], other: " " }] }, /Answer every part/],
    [{ questionId: "q1", parts: [sqlite, { id: "extras", choices: ["z"] }] }, /does not have/],
    [{ questionId: "q1", parts: [{ id: "db", choices: ["a", "b"] }, { id: "extras", choices: ["x"] }] }, /Only one choice/],
    [{ questionId: "q1", parts: [{ id: "db", choices: ["a"] }, { id: "extras", choices: ["x"] }, { id: "nope", choices: [] }] }, /part the question does not have/],
    [{ questionId: "q1", text: "SQLite" }, /parts/],
    [{ questionId: "q1", approved: true }, /not an approval/],
    [{ questionId: "open", parts: [sqlite] }, /no parts/],
    [{ questionId: "plan", text: "ok" }, /approved/],
  ] as const) {
    const { status, body } = await operate(app, plugin, "answer-question", input);
    assert.deepEqual([status, body.ok, !body.ok && body.code], [400, false, "input"], JSON.stringify(body));
    assert.match(body.ok ? "" : body.error, why);
  }
  assert.deepEqual(seen, []);
});

test("an id that is a step up the address never reaches another handler", async () => {
  const change = { sessionId: { text: "hi", name: "Ada", enabled: true }, taskId: { title: "Sign in", to: "top" }, questionId: { text: "hi" }, resident: {}, runId: { decision: "Yes" } };
  const byId = [
    ["send-message", "sessionId", "text"], ["interrupt-session", "sessionId"], ["stop-session", "sessionId"], ["rename-session", "sessionId", "name"],
    ["set-session-control", "sessionId", "enabled"], ["edit-task", "taskId", "title"], ["start-task", "taskId"], ["reorder-task", "taskId", "to"],
    ["answer-question", "questionId", "text"], ["dismiss-question", "questionId"], ["launch-resident", "resident"], ["record-decision", "runId", "decision"],
  ] as const;
  // Every operation whose address holds an id, so a new one has to be added here.
  const withoutId = ["create-task", "set-session-settings", "report-issue"];
  assert.deepEqual([...byId.map(([name]) => name), ...withoutId].sort(), [...PLUGIN_OPERATION_NAMES].sort());
  for (const [name, key, ...others] of byId) {
    for (const id of [".", ".."]) {
      const input = { [key]: id, ...Object.fromEntries(others.map((other) => [other, (change[key] as Record<string, unknown>)[other]])) };
      const { status, body } = await operate(app, plugin, name, input);
      assert.deepEqual([status, body.ok ? "ok" : body.code], [400, "input"], `${name} ${id}`);
    }
  }
  assert.deepEqual(seen, []);
  // Already encoded, or only starting with dots, is an ordinary id.
  for (const id of ["%2e%2e", "..a", "../x"]) await operate(app, plugin, "start-task", { taskId: id });
  assert.deepEqual(seen.map(({ path }) => path), ["/api/tasks/%252e%252e/dispatch", "/api/tasks/..a/dispatch", "/api/tasks/..%2Fx/dispatch"]);
});

test("a handler's refusal comes back in its own words", async () => {
  answer = () => Response.json({ error: "no such session" }, { status: 404 });
  assert.deepEqual(await operate(app, plugin, "send-message", { sessionId: "s1", text: "hi" }), { status: 404, body: { ok: false, code: "refused", error: "no such session" } });
  // The session handlers refuse with a 500. It has their own words, so the change was not lost half way.
  answer = () => Response.json({ ok: false, error: "no such pane" }, { status: 500 });
  assert.deepEqual(await operate(app, plugin, "stop-session", { sessionId: "s1" }), { status: 500, body: { ok: false, code: "refused", error: "no such pane" } });
  // Some handlers refuse inside a 200, and the issue service calls it a message.
  answer = () => Response.json({ state: "failed", error: "It did not start" });
  assert.deepEqual(await operate(app, plugin, "launch-resident", { resident: "r1" }), { status: 409, body: { ok: false, code: "refused", error: "It did not start" } });
  answer = () => Response.json({ outcome: "unknown", message: "GitHub did not answer" }, { status: 504 });
  assert.deepEqual(await operate(app, plugin, "report-issue", { type: "bug", title: "a", details: "b" }), { status: 504, body: { ok: false, code: "unknown", error: "GitHub did not answer" } });
  assert.equal(seen.filter(({ path }) => path === "/api/product-issues").length, 0, "nothing is published without its confirmation");
  assert.deepEqual((await activityOf(app, plugin)).map(({ state, reason }) => [state, reason]), [
    ["unknown", "GitHub did not answer"], ["refused", "It did not start"], ["refused", "no such pane"], ["refused", "no such session"],
  ]);
});

test("a plugin that may not run, or a page from an older copy, changes nothing", async () => {
  const send = (asked = plugin) => operate(app, asked, "send-message", { sessionId: "s1", text: "hi" });
  const code = async (asked?: ApprovedPlugin) => {
    const { status, body } = await send(asked);
    return [status, body.ok ? "ok" : body.code];
  };
  assert.deepEqual(await code({ ...plugin, fingerprint: "a".repeat(64) }), [409, "replaced"]);
  assert.deepEqual(await code({ ...plugin, id: "0".repeat(16) }), [404, "not-running"]);
  assert.deepEqual(await code({ ...plugin, id: "nonsense" }), [404, "not-running"]);
  await store.setEnabled(plugin.id, false);
  assert.deepEqual(await code(), [409, "not-running"]);
  await store.setEnabled(plugin.id, true);

  // Added and never approved.
  const { writePluginFolder, pluginManifestText } = await import("./helpers/ui-plugin-folder.ts");
  const waiting = await store.add(writePluginFolder(join(home, "waiting"), { "plugin.json": pluginManifestText({ name: "waiting" }) }));
  assert.ok(waiting.ok);
  assert.deepEqual(await code({ id: waiting.plugin.id, fingerprint: waiting.plugin.waiting!.fingerprint }), [409, "not-running"]);

  const running = await store.runnable(plugin.id);
  assert.ok(running.ok);
  const kept = join(running.dir, PLUGIN_SECTION, "stats.html");
  chmodSync(kept, 0o600);
  writeFileSync(kept, "changed on disk");
  assert.deepEqual(await code(), [409, "not-running"]);

  applyFeatureFlagIntent({ kind: "flag", id: PLUGINS_FLAG_ID, enabled: false });
  assert.equal((await app.request(`/api/plugins/${plugin.id}/operations`, { method: "POST", headers: DASHBOARD, body: "{}" })).status, 404);
  assert.deepEqual(seen, []);
  assert.deepEqual(db.openDb().prepare("SELECT * FROM ui_plugin_activity").all(), []);
});

test("only the dashboard can ask, and nothing in the request can claim a plugin or a person", async () => {
  const { origin: _origin, "sec-fetch-site": _site, ...bare } = DASHBOARD;
  for (const headers of [
    bare,
    { ...DASHBOARD, [AGENT_HEADER]: "anything" },
    { ...DASHBOARD, "x-mission-operation-actor": "agent" },
    { ...DASHBOARD, "sec-fetch-site": "cross-site", origin: "https://example.com" },
    { ...DASHBOARD, "sec-fetch-site": "cross-site", origin: "null" },
  ]) {
    assert.equal((await operate(app, plugin, "send-message", { sessionId: "s1", text: "hi" }, { headers })).status, 403, JSON.stringify(headers));
    assert.equal((await app.request(`/api/plugins/${plugin.id}/activity`, { headers })).status, 403);
  }
  for (const extra of [{ viaPlugin: { id: "x", name: "Other" } }, { by: "human" }, { operation: "merge-pull-request" }, { requestId: "again" }]) {
    assert.equal((await operate(app, plugin, "send-message", { sessionId: "s1", text: "hi" }, { extra })).status, 400, JSON.stringify(extra));
  }
  for (const input of [{}, { sessionId: "s1" }, { sessionId: "s1", text: "" }, { sessionId: "s1", text: "hi", by: "foreman" }]) {
    assert.deepEqual((await operate(app, plugin, "send-message", input)).status, 400, JSON.stringify(input));
  }
  assert.equal((await operate(app, plugin, "edit-task", { taskId: "t1" })).status, 400, "an edit that changes nothing");
  assert.deepEqual(seen, []);

  // The headers the daemon adds to its own request are not what marks it.
  const forged = { host: "localhost", "content-type": "application/json", "x-mission-operation-surface": "plugin", "x-mission-operation-actor": "human", "x-mission-operation-id": randomUUID().replaceAll("-", "") };
  await app.request("/api/sessions/s1/send", { method: "POST", headers: forged, body: "{}" });
  assert.deepEqual(seen.map(({ plugin: claimed, dashboard }) => [claimed, dashboard]), [[undefined, false]]);
});
