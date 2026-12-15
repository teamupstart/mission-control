import assert from "node:assert/strict";
import test from "node:test";
import type { FlowSession } from "../src/mod/flows/routes.ts";
import type { DaemonFetcher } from "../src/modv2/hooks/daemon.ts";
import type { TaskProposal } from "../src/modv2/hooks/launcher-model.ts";
import { CONFIRM_LOST_LINE, NEEDS_REPO_LINE, NEEDS_REPO_TOOL_LINE, NO_FACTS, chipFactsFrom, fetchChipFacts, fileTask, loadChipFacts, progressLine } from "../src/modv2/hooks/launcher-routes.ts";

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
  assert.deepEqual(first, { ok: false, line: NEEDS_REPO_LINE, draftId: "d-1", repo: true });
  assert.ok(!calls.some((call) => call.body.choice === "cancel"), "the kept draft is not cancelled");
  const second = await fileTask(fetcher, SESSION, { ...TASK, repo: "web" }, "add a flag", "d-1");
  assert.deepEqual(second, { ok: true, line: "Started: Ship a change in web.", started: true });
  const update = calls.find((call) => call.path === "/dispatch/drafts/d-1")!;
  assert.equal(update.body.repo, "web");
  assert.equal(calls.filter((call) => call.path === "/dispatch/drafts").length, 1, "no second draft is created");
});

test("an unknown repository on the retry keeps the draft and asks for another", async () => {
  const { fetcher } = daemon({ update: [{ status: 400, body: { error: "unknown repository nope" } }] });
  assert.deepEqual(await fileTask(fetcher, SESSION, { ...TASK, repo: "nope" }, "add a flag", "d-1"), {
    ok: false,
    line: "unknown repository nope. Type another repo in Task details.",
    draftId: "d-1",
    repo: true,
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
  assert.deepEqual(await fileTask(missing.fetcher, SESSION, TASK, "add a flag", undefined, () => undefined, "tool"), { ok: false, line: NEEDS_REPO_TOOL_LINE, draftId: "d-2", repo: true });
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

test("a task the daemon filed but could not start is a receipt, not a refusal, and is not cancelled", async () => {
  const { fetcher, calls } = daemon({
    create: [{ status: 200, body: summary("d-4", "/code/web") }],
    confirm: [{ status: 409, body: { error: "no free session slot", taskId: "t-9", started: false } }],
  });
  const filed = await fileTask(fetcher, SESSION, TASK, "add a flag");
  assert.equal(filed.ok, true);
  assert.ok(filed.line.includes("It did not start: no free session slot"));
  assert.ok(!calls.some((call) => call.body.choice === "cancel"), "the filed task keeps its draft");
});

test("a refusal that is not about the repository drops the draft, so a retry starts clean", async () => {
  const { fetcher, calls } = daemon({
    create: [{ status: 200, body: summary("d-5", "/code/web") }],
    confirm: [{ status: 500, body: { error: "the store is read only" } }, { status: 200, body: { choice: "cancel" } }],
  });
  const filed = await fileTask(fetcher, SESSION, TASK, "add a flag");
  assert.equal(filed.ok, false);
  assert.equal("draftId" in filed, false, "nothing is kept to retry against");
  const confirms = calls.filter((call) => call.path.endsWith("/confirm"));
  assert.deepEqual(confirms.map((call) => call.body.choice), ["start", "cancel"]);
});

test("a session that ends while the draft is being created never confirms it", async () => {
  let live = true;
  const { fetcher, calls } = daemon({ create: [{ status: 200, body: summary("d-6", "/code/web") }] });
  const original = fetcher.fetch;
  fetcher.fetch = async (path, init) => {
    const reply = await original(path, init);
    live = false;
    return reply;
  };
  const filed = await fileTask(fetcher, { ...SESSION, live: () => live }, TASK, "add a flag");
  assert.equal(filed.ok, false);
  assert.ok(!calls.some((call) => call.path.endsWith("/confirm") && call.body.choice !== "cancel"), "nothing is started for a session that has gone");
});

test("the agent and model on the chip are filed with the draft, and only when they are set", async () => {
  const picked = daemon({ create: [{ status: 200, body: summary("d-3", "/code/web") }], confirm: [{ status: 200, body: { choice: "start", taskId: "t1", started: true } }] });
  await fileTask(picked.fetcher, SESSION, { ...TASK, agent: "codex", model: "gpt-6.2-sol" }, "add a flag");
  const create = picked.calls.find((call) => call.path === "/dispatch/drafts")!;
  assert.equal(create.body.agent, "codex");
  assert.equal(create.body.model, "gpt-6.2-sol");
  const plain = daemon({ create: [{ status: 200, body: summary("d-4", "/code/web") }], confirm: [{ status: 200, body: { choice: "start", taskId: "t2", started: true } }] });
  await fileTask(plain.fetcher, SESSION, TASK, "add a flag");
  const bare = plain.calls.find((call) => call.path === "/dispatch/drafts")!;
  assert.equal("agent" in bare.body, false, "omitting both is today's request");
  assert.equal("model" in bare.body, false);
});

test("the options answer carries the agents that can run the kind, which the chip reads", () => {
  const facts = chipFactsFrom({ questions: [], agents: [{ value: "claude", label: "Claude Code", defaultModel: "Opus 5.5" }] });
  assert.deepEqual(facts.agents, [{ value: "claude", label: "Claude Code", defaultModel: "Opus 5.5" }]);
  assert.equal("agents" in chipFactsFrom({ questions: [] }), false, "a daemon that predates the slot sends none");
});

test("a kept draft's retry says Default explicitly, so an earlier model cannot survive the update", async () => {
  const retry = daemon({ update: [{ status: 200, body: summary("d-1", "/code/web") }], confirm: [{ status: 200, body: { choice: "start", taskId: "t", started: true } }] });
  await fileTask(retry.fetcher, SESSION, { ...TASK, repo: "web" }, "add a flag", "d-1");
  assert.equal(retry.calls.find((call) => call.path === "/dispatch/drafts/d-1")!.body.model, "");
});

test("the facts carry the kind's own agent and say the daemon has answered", () => {
  const facts = chipFactsFrom({ questions: [], agents: [{ value: "claude", label: "Claude Code", defaultModel: null }], kindAgent: "pi" });
  assert.equal(facts.kindAgent, "pi");
  assert.equal(facts.loaded, true);
});

type Reply = { status: number; body: unknown } | "lost";

/**
 * A daemon whose first confirm takes effect but whose reply is lost, and which answers each later
 * confirm of the same draft from `replays` (a reply, or "lost" when it cannot be reached).
 */
function lostConfirm(replays: Reply[]) {
  const calls: { path: string; body: Record<string, unknown> }[] = [];
  let confirms = 0;
  const fetcher: DaemonFetcher = {
    baseUrl: "http://127.0.0.1:0",
    fetch: async (path, init) => {
      calls.push({ path, body: (init?.body ?? {}) as Record<string, unknown> });
      if (path === "/dispatch/drafts") return { status: 200, text: JSON.stringify(summary("d-9", "/code/web")), headers: {} } as Awaited<ReturnType<DaemonFetcher["fetch"]>>;
      confirms += 1;
      const reply = confirms === 1 ? "lost" : replays.shift();
      if (reply === undefined || reply === "lost") throw new Error("connection reset");
      return { status: reply.status, text: JSON.stringify(reply.body), headers: {} } as Awaited<ReturnType<DaemonFetcher["fetch"]>>;
    },
  };
  const confirmsSent = () => calls.filter((call) => call.path.endsWith("/confirm"));
  return { fetcher, calls, confirmsSent };
}

const cancels = (calls: { body: Record<string, unknown> }[]) => calls.filter((call) => call.body.choice === "cancel").length;
const original = (choice: string, started: boolean) => ({ status: 200, body: { choice, taskId: "t-9", started } });

test("a lost confirm is asked again, and the daemon's original result is the receipt, with no cancel", async () => {
  const { fetcher, calls, confirmsSent } = lostConfirm([original("start", true)]);
  assert.deepEqual(await fileTask(fetcher, SESSION, TASK, "add a flag"), { ok: true, line: "Started: Ship a change in web.", started: true });
  assert.equal(cancels(calls), 0, "a draft that became a task is not cancelled");
  assert.deepEqual(confirmsSent().map((call) => call.body.choice), ["start", "start"], "the same confirm is replayed, never a new draft");
  assert.equal(calls.filter((call) => call.path === "/dispatch/drafts").length, 1);
});

test("a lost confirm for a backlog task replays as a backlog receipt, not a start", async () => {
  const { fetcher, calls } = lostConfirm([original("backlog", false)]);
  assert.deepEqual(await fileTask(fetcher, SESSION, { ...TASK, when: "backlog" }, "add a flag"), { ok: true, line: "Saved to the backlog: Ship a change in web.", started: false });
  assert.equal(cancels(calls), 0);
});

test("a lost confirm whose task the daemon filed but could not start is never reported as started", async () => {
  const { fetcher, calls } = lostConfirm([{ status: 409, body: { error: "launches are held", taskId: "t-9", started: false } }]);
  const filed = await fileTask(fetcher, SESSION, TASK, "add a flag");
  assert.deepEqual(filed, { ok: true, line: 'Saved to the backlog: Ship a change in web. It did not start: launches are held', started: false });
  assert.equal(cancels(calls), 0);
});

test("a lost confirm the daemon cannot recover says so, without 'not running', 'none was filed', or a cancel", async () => {
  for (const reply of [{ status: 404, body: { error: "no such draft" } }, { status: 409, body: { error: "this draft is being confirmed" } }] as Reply[]) {
    const { fetcher, calls } = lostConfirm([reply]);
    const filed = await fileTask(fetcher, SESSION, TASK, "add a flag");
    assert.equal(filed.ok, false);
    assert.equal(filed.line, CONFIRM_LOST_LINE);
    assert.doesNotMatch(filed.line, /not running|none was filed/);
    assert.equal(cancels(calls), 0);
  }
});

test("a draft still being confirmed is kept for the replay, a spent one is not offered for a retry", async () => {
  const pending = lostConfirm([{ status: 409, body: { error: "this draft is being confirmed" } }]);
  assert.deepEqual(await fileTask(pending.fetcher, SESSION, TASK, "add a flag"), { ok: false, line: CONFIRM_LOST_LINE, draftId: "d-9" });
  const spent = lostConfirm([{ status: 404, body: { error: "no such draft" } }]);
  assert.deepEqual(await fileTask(spent.fetcher, SESSION, TASK, "add a flag"), { ok: false, line: CONFIRM_LOST_LINE });
});

test("a daemon that cannot be reached for the replay either is not running, and nothing is cancelled", async () => {
  const { fetcher, calls } = lostConfirm(["lost"]);
  const filed = await fileTask(fetcher, SESSION, TASK, "add a flag");
  assert.equal(filed.ok, false);
  assert.match(filed.line, /not running/);
  assert.equal(cancels(calls), 0, "the draft may already be a task, and the daemon could not be asked");
});
