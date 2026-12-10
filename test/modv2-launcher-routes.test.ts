import assert from "node:assert/strict";
import test from "node:test";
import type { FlowSession } from "../src/mod/flows/routes.ts";
import type { DaemonFetcher } from "../src/modv2/hooks/daemon.ts";
import type { TaskProposal } from "../src/modv2/hooks/launcher-model.ts";
import { NEEDS_REPO_LINE, NEEDS_REPO_TOOL_LINE, NO_FACTS, fetchChipFacts, fileTask, loadChipFacts, progressLine } from "../src/modv2/hooks/launcher-routes.ts";

const SESSION: FlowSession = { sessionId: "s-1", cwd: "/tmp/outside" };
const TASK: TaskProposal = { kind: "ship", repo: null, afterWork: null, when: "now" };

const summary = (draftId: string, repoRoot: string) => ({
  draftId, repoRoot, kind: "ship", kindLabel: "Ship", afterWork: "None", afterWorkApplies: false,
  words: "add a flag", context: null, needs: [], brief: "", text: "",
});

/** A daemon that answers each path from a queue, recording every call in order. */
function daemon(answers: Record<string, { status: number; body: unknown }[]>) {
  const calls: { path: string; body: Record<string, unknown> }[] = [];
  const fetcher: DaemonFetcher = {
    baseUrl: "http://127.0.0.1:0",
    fetch: async (path, init) => {
      calls.push({ path, body: (init?.body ?? {}) as Record<string, unknown> });
      const key = path.endsWith("/confirm") ? "confirm" : path === "/dispatch/drafts" ? "create" : "update";
      const next = answers[key]?.shift();
      if (!next) throw new Error(`no answer for ${path}`);
      return { status: next.status, text: JSON.stringify(next.body), headers: {} } as Awaited<ReturnType<DaemonFetcher["fetch"]>>;
    },
  };
  return { fetcher, calls };
}

test("a draft refused for its missing repo is kept, and the retry updates it in place", async () => {
  const { fetcher, calls } = daemon({
    create: [{ status: 200, body: summary("d-1", "") }],
    confirm: [{ status: 400, body: { error: "the task needs a repo" } }, { status: 200, body: { choice: "start", taskId: "t-1", started: true } }],
    update: [{ status: 200, body: summary("d-1", "/code/web") }],
  });
  const first = await fileTask(fetcher, SESSION, TASK, "add a flag");
  assert.deepEqual(first, { ok: false, line: NEEDS_REPO_LINE, draftId: "d-1" });
  assert.ok(!calls.some((call) => call.body.choice === "cancel"), "the kept draft is not cancelled");
  const second = await fileTask(fetcher, SESSION, { ...TASK, repo: "web" }, "add a flag", "d-1");
  assert.deepEqual(second, { ok: true, line: "Started: Ship a change in web." });
  const update = calls.find((call) => call.path === "/dispatch/drafts/d-1")!;
  assert.equal(update.body.repo, "web");
  assert.equal(calls.filter((call) => call.path === "/dispatch/drafts").length, 1, "no second draft is created");
});

test("an unknown repository on the retry keeps the draft and asks for another", async () => {
  const { fetcher } = daemon({ update: [{ status: 400, body: { error: "unknown repository nope" } }] });
  assert.deepEqual(await fileTask(fetcher, SESSION, { ...TASK, repo: "nope" }, "add a flag", "d-1"), {
    ok: false,
    line: "unknown repository nope. Press Tab to type another repo.",
    draftId: "d-1",
  });
});

test("a kind's choices the daemon could not give are unknown to a proposal, and empty on the chip", async () => {
  // The helper answers any other path from its `update` queue: here, the options route.
  const down = daemon({ update: [{ status: 500, body: { error: "boom" } }, { status: 500, body: { error: "boom" } }] });
  assert.equal(await fetchChipFacts(down.fetcher, SESSION, "ship"), null, "a summary without the choices would name the wrong After work");
  assert.deepEqual(await loadChipFacts(down.fetcher, SESSION, "ship"), NO_FACTS);
  assert.match(down.calls[0]!.path, /dispatch-options/);
});

test("a refusal for Claude says what to ask the person, never which key to press", async () => {
  const missing = daemon({
    create: [{ status: 200, body: summary("d-2", "") }],
    confirm: [{ status: 400, body: { error: "the task needs a repo" } }],
  });
  assert.deepEqual(await fileTask(missing.fetcher, SESSION, TASK, "add a flag", undefined, () => undefined, "tool"), { ok: false, line: NEEDS_REPO_TOOL_LINE, draftId: "d-2" });
  const unknown = daemon({ create: [{ status: 400, body: { error: "unknown repository nope" } }] });
  const refused = await fileTask(unknown.fetcher, SESSION, { ...TASK, repo: "nope" }, "add a flag", undefined, () => undefined, "tool");
  assert.equal(refused.ok, false);
  assert.equal(refused.line, "unknown repository nope. Nothing was created. Ask the person which repository, then make the first call again with `repo`.");
  assert.doesNotMatch(refused.line, /Tab/);
});

test("filing says what it is starting once the daemon holds the draft, before it confirms", async () => {
  const { fetcher, calls } = daemon({
    create: [{ status: 200, body: summary("d-3", "/code/web") }],
    confirm: [{ status: 200, body: { choice: "start", taskId: "t-3", started: true } }],
  });
  const heard: { line: string; callsSoFar: number }[] = [];
  const filed = await fileTask(fetcher, SESSION, TASK, "add a flag", undefined, (line) => heard.push({ line, callsSoFar: calls.length }));
  assert.deepEqual(heard, [{ line: "Starting Ship a change in web…", callsSoFar: 1 }], "heard after the draft, before the confirm");
  assert.equal(filed.ok, true);
  const refused = daemon({ create: [{ status: 400, body: { error: "the task needs a repo" } }] });
  const quiet: string[] = [];
  await fileTask(refused.fetcher, SESSION, TASK, "add a flag", undefined, (line) => quiet.push(line));
  assert.deepEqual(quiet, [], "a refused draft starts nothing");
});

test("the progress line names the task as the receipt will, never by its id", () => {
  assert.equal(progressLine("now", { kind: "bugfix", repoRoot: "/work/mission-control" }), "Starting Fix a bug in mission-control…");
  assert.equal(progressLine("backlog", { kind: "ship", repoRoot: "/code/web" }), "Saving Ship a change in web to the backlog…");
  assert.equal(progressLine("now", { title: "Fix flaky retry test", kind: "bugfix", repoRoot: "/code/web" }), `Starting "Fix flaky retry test"…`);
});

test("a kept draft the daemon has let go is created afresh", async () => {
  const { fetcher, calls } = daemon({
    update: [{ status: 404, body: { error: "no such draft" } }],
    create: [{ status: 200, body: summary("d-2", "/code/web") }],
    confirm: [{ status: 200, body: { choice: "start", taskId: "t-2", started: true } }],
  });
  assert.equal((await fileTask(fetcher, SESSION, { ...TASK, repo: "web" }, "add a flag", "d-1")).ok, true);
  assert.deepEqual(calls.map((call) => call.path), ["/dispatch/drafts/d-1", "/dispatch/drafts", "/dispatch/drafts/d-2/confirm"]);
});

test("filing sends the pinned agent and model, and nothing for the defaults", async () => {
  const pinned = daemon({
    create: [{ status: 200, body: summary("d-9", "/code/web") }],
    confirm: [{ status: 200, body: { choice: "start", taskId: "t-9", started: true } }],
  });
  await fileTask(pinned.fetcher, SESSION, { ...TASK, agent: "codex", model: "gpt-6.2-astra" }, "add a flag");
  const created = pinned.calls.find((call) => call.path === "/dispatch/drafts")!;
  assert.equal(created.body.agent, "codex");
  assert.equal(created.body.model, "gpt-6.2-astra");

  const defaults = daemon({
    create: [{ status: 200, body: summary("d-10", "/code/web") }],
    confirm: [{ status: 200, body: { choice: "start", taskId: "t-10", started: true } }],
  });
  await fileTask(defaults.fetcher, SESSION, TASK, "add a flag");
  const plain = defaults.calls.find((call) => call.path === "/dispatch/drafts")!;
  assert.ok(!("agent" in plain.body) && !("model" in plain.body), "the daemon resolves the kind's agent and the launch model");
});

test("the retry's update carries the agent and model too", async () => {
  const { fetcher, calls } = daemon({
    update: [{ status: 200, body: summary("d-1", "/code/web") }],
    confirm: [{ status: 200, body: { choice: "start", taskId: "t-1", started: true } }],
  });
  await fileTask(fetcher, SESSION, { ...TASK, repo: "web", agent: "codex", model: "gpt-6.2-astra" }, "add a flag", "d-1");
  const update = calls.find((call) => call.path === "/dispatch/drafts/d-1")!;
  assert.equal(update.body.agent, "codex");
  assert.equal(update.body.model, "gpt-6.2-astra");
});

test("a pinned agent's models are asked for by that agent", async () => {
  const { fetcher, calls } = daemon({ update: [{ status: 200, body: { questions: [] } }, { status: 200, body: { questions: [] } }] });
  await fetchChipFacts(fetcher, SESSION, "ship", "codex");
  assert.equal(calls[0]!.body.agent, "codex");
  await fetchChipFacts(fetcher, SESSION, "ship");
  assert.ok(!("agent" in calls[1]!.body), "no pin: the daemon lists the kind's agent's models");
});
