import assert from "node:assert/strict";
import test from "node:test";
import { FactoryInbox } from "../src/server/factory-droid/inbox.ts";
import type { SdkEvent, SessionRequest } from "../src/server/harness/types.ts";

const execution = {
  toolUse: { type: "tool_use", name: "Execute", id: "tool1", input: { command: "npm test" } },
  confirmationType: "exec", details: { type: "exec", command: "npm", fullCommand: "npm test" },
};
const create = {
  toolUse: { type: "tool_use", name: "Create", id: "tool2", input: { file_path: "README.md" } },
  confirmationType: "create", details: { type: "create", fileName: "README.md", filePath: "README.md", content: "Hi" },
};
const permission = {
  toolUses: [execution, create],
  options: [
    { label: "Always", value: "proceed_always" },
    { label: "Yes", value: "proceed_once" },
    { label: "No", value: "cancel" },
  ],
};
const question = { index: 4, topic: "Test", question: "Which files?", options: ["A", "B"], multiSelect: true };
const ask = {
  toolCallId: "call",
  questions: [question, { index: 9, topic: "Test", question: "Name?", options: [] }],
};

function fixture() {
  const events: SdkEvent[] = [];
  const requests: SessionRequest[] = [];
  const responses: unknown[] = [];
  const inbox = new FactoryInbox();
  inbox.accept((e) => {
    events.push(e);
    if (e.kind === "request") requests.push(e.request);
  });
  const receive = (id: string, method: string, params: unknown) =>
    inbox.receive(id, method, params, (result) => { responses.push([id, result]); });
  return { events, requests, responses, receive, inbox };
}

test("one-time consent covers every displayed action and cannot select a persistent permission", () => {
  const { inbox, receive, requests, responses, events } = fixture();
  receive("native", "droid.request_permission", permission);
  const request = requests[0]!;
  assert.notEqual(request.id, "native");
  assert.equal(request.operatorInboxOnly, true);
  assert.match(request.prompt, /npm test.*README.md.*Hi/s);
  assert.deepEqual(request.options.map((o) => o.label), ["Allow once", "Deny"]);
  for (const [number, label] of [[1, "Always"], [2, "Allow once"], [3, "Deny"]] as const)
    assert.throws(() => inbox.answer(request.id, { kind: "option", number, label }));
  assert.throws(() => inbox.answer("native", { kind: "option", ...request.options[0]! }));
  assert.equal(responses.length, 0);
  inbox.answer(request.id, { kind: "option", ...request.options[0]! });
  assert.deepEqual(responses, [["native", { selectedOption: "proceed_once" }]]);
  assert.throws(() => inbox.answer(request.id, { kind: "option", ...request.options[0]! }));
  assert.deepEqual(events[1], { kind: "request_resolved", requestId: request.id });
});

test("an MCP permission reaches the operator only for the launch's own server and approved tools", () => {
  const mission = { serverName: "mission-control", tools: new Set(["report_status"]) };
  const call = (serverName: string | undefined, actualToolName: string | undefined) => ({
    toolUses: [{
      toolUse: { type: "tool_use", name: "mission-control___report_status", id: "m1", input: { activity: "testing" } },
      confirmationType: "mcp_tool",
      details: { type: "mcp_tool", toolName: "mission-control___report_status", impactLevel: "low", serverName, actualToolName },
    }],
    options: permission.options,
  });
  const run = (inbox: FactoryInbox, params: unknown) => {
    const seen: SessionRequest[] = [];
    const responses: unknown[] = [];
    inbox.accept((event) => { if (event.kind === "request") seen.push(event.request); });
    inbox.receive("native", "droid.request_permission", params, (result) => responses.push(result));
    return { seen, responses };
  };
  const allowed = run(new FactoryInbox(mission), call("mission-control", "report_status"));
  assert.equal(allowed.seen[0]?.operatorInboxOnly, true);
  assert.match(allowed.seen[0]!.prompt, /Call Mission Control tool report_status\n\{"activity":"testing"\}/);
  for (const params of [call("mission-control", "control_session"), call("other", "report_status"), call(undefined, undefined)]) {
    const denied = run(new FactoryInbox(mission), params);
    assert.deepEqual([denied.seen.length, denied.responses], [0, [{ selectedOption: "cancel" }]]);
  }
  // A launch that registered no Mission server never asks about one.
  const bare = run(new FactoryInbox(), call("mission-control", "report_status"));
  assert.deepEqual([bare.seen.length, bare.responses], [0, [{ selectedOption: "cancel" }]]);
});

test("unsupported or ambiguous permission and AskUser payloads cancel without a dialog", () => {
  const { receive, events, responses } = fixture();
  for (const patch of [
    { options: permission.options.slice(2) }, { toolUses: [] }, { workerSessionId: "other" },
    { toolUses: [execution, { ...create, confirmationType: "exec" }] },
    { toolUses: [{ ...execution, details: { ...execution.details, fullCommand: "x".repeat(4001) } }] },
  ]) receive("tool", "droid.request_permission", { ...permission, ...patch });
  for (const patch of [
    { blocking: false }, { questions: [] }, { questions: [question, question] },
    { questions: [question, { ...question, index: 3 }] }, { questions: [{ ...question, options: ["A", "A"] }] },
  ]) receive("ask", "droid.ask_user", { ...ask, ...patch });
  assert.deepEqual(events, []);
  assert.deepEqual(responses, [
    ...Array(5).fill(["tool", { selectedOption: "cancel" }]),
    ...Array(5).fill(["ask", { cancelled: true, answers: [] }]),
  ]);
});

test("AskUser submits exactly one answer per native question, even for reordered replies", () => {
  const { receive, inbox, requests, responses } = fixture();
  receive("ask", "droid.ask_user", ask);
  const id = requests[0]!.id;
  const one = { question: "Which files?", labels: ["A", "B"] };
  const two = { question: "Name?", labels: [], text: "demo" };
  for (const answers of [[one], [one, one], [one, { ...two, labels: ["unknown"] }], [{ ...one, labels: ["B", "B"] }, two]])
    assert.throws(() => inbox.answer(id, { kind: "form", answers }));
  assert.equal(responses.length, 0);
  inbox.answer(id, { kind: "form", answers: [two, one] });
  assert.deepEqual(responses, [["ask", { answers: [
    { index: 4, question: "Which files?", answer: "A, B" },
    { index: 9, question: "Name?", answer: "demo" },
  ] }]]);
});

test("a single selection preserves a zero-based question index", () => {
  const { receive, requests, inbox, responses } = fixture();
  receive("zero", "droid.ask_user", {
    toolCallId: "q", questions: [{ ...question, index: 0, multiSelect: false }],
  });
  inbox.answer(requests[0]!.id, { kind: "option", number: 2, label: "B" });
  assert.deepEqual(responses, [["zero", { answers: [{ index: 0, question: question.question, answer: "B" }] }]]);
});

test("native resolution removes one request, interruption cancels the rest exactly once", () => {
  const { receive, inbox, requests, responses, events } = fixture();
  receive("first", "droid.request_permission", permission);
  receive("second", "droid.ask_user", ask);
  receive("third", "droid.request_permission", permission);
  const answer = { kind: "option" as const, number: 1, label: "Allow once" };
  assert.throws(() => inbox.answer(requests[2]!.id, answer));
  inbox.resolve("first");
  assert.throws(() => inbox.answer(requests[0]!.id, answer));
  inbox.close(true);
  inbox.close(true);
  assert.deepEqual(responses, [
    ["second", { cancelled: true, answers: [] }], ["third", { selectedOption: "cancel" }],
  ]);
  assert.deepEqual(events.slice(3), requests.map((r) => ({ kind: "request_resolved", requestId: r.id })));
  receive("late", "droid.ask_user", ask);
  assert.equal(requests.length, 3);
  assert.equal(responses.length, 3);
});
