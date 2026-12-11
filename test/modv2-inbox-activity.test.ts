import assert from "node:assert/strict";
import test from "node:test";
import type { HomeDispatchSubagentLine, HomeDispatchTranscript } from "../src/shared/home-dispatch.ts";
import { TASK_STATUSES } from "../src/shared/types.ts";
import { spansText } from "../src/mod/pane/roles.ts";
import { activityLine, activityTurns, followedActivity, type ChatLive } from "../src/modv2/hooks/inbox-activity.ts";
import { resident } from "./helpers/modv2-inbox-fixtures.ts";

type Message = HomeDispatchTranscript["messages"][number];

const prompt: Message = { id: "u1", role: "user", text: "fix the failing auth tests", tools: [], ts: 1 };
const reply: Message = { id: "a1", role: "assistant", text: "Done: the TTL was in seconds.", tools: [], ts: 2 };
const bash: Message = { id: "a2", role: "assistant", text: "", tools: [{ name: "Bash", input: '{"command":"npm test"}' }], ts: 3 };

const live = (overrides: Partial<ChatLive> = {}): ChatLive => ({ state: "running", elapsedMs: 12 * 60_000, subagents: [], ...overrides });
const subagent = (type: string, state: HomeDispatchSubagentLine["state"] = "running"): HomeDispatchSubagentLine => ({ type, state, elapsedMs: 1_000, description: null });

/** The live line as a person reads it, at a width wide enough for all of it. */
function lineFor(input: Partial<Parameters<typeof followedActivity>[0]> = {}, columns = 120): string | null {
  const activity = followedActivity({ live: live(), ended: false, messages: [], resident: null, needsYou: false, ...input });
  return activity ? spansText(activityLine(activity, columns)) : null;
}

test("A running session whose latest turn ends in a tool call is working, and names the tool", () => {
  assert.equal(lineFor({ messages: [prompt, bash] }), "✻ Working · Bash npm test · 12m");
  const activity = followedActivity({ live: live(), ended: false, messages: [prompt, bash], resident: null, needsYou: false });
  assert.ok(activity && activityTurns(activity), "the glyph turns while a turn is under way");
});

test("A running session that has the person's turn and no answer yet is working, with no tool", () => {
  assert.equal(lineFor({ messages: [reply, prompt] }), "✻ Working · 12m");
});

test("A running session whose latest turn is the agent's words is idle", () => {
  assert.equal(lineFor({ messages: [prompt, reply] }), "◌ Idle, waiting for a message · 12m");
  assert.equal(lineFor({ messages: [] }), "◌ Idle, waiting for a message · 12m", "no turns yet reads idle, not working");
  const activity = followedActivity({ live: live(), ended: false, messages: [prompt, reply], resident: null, needsYou: false });
  assert.ok(activity && !activityTurns(activity), "only work in progress turns");
});

test("A tool call followed by another turn has finished: it is not named as running", () => {
  assert.equal(lineFor({ messages: [prompt, bash, reply] }), "◌ Idle, waiting for a message · 12m");
});

test("Running subagents keep the session working and are counted and named; finished ones are not", () => {
  const subagents = [subagent("Explore"), subagent("code-reviewer"), subagent("Plan", "finished")];
  assert.equal(lineFor({ live: live({ subagents }), messages: [prompt, reply] }), "✻ Working · 12m · 2 subagents (Explore, code-reviewer)");
  assert.equal(lineFor({ live: live({ subagents: [subagent("Explore")] }), messages: [prompt, bash] }), "✻ Working · Bash npm test · 12m · 1 subagent (Explore)");
  assert.equal(lineFor({ live: live({ subagents: [subagent("Plan", "finished")] }), messages: [prompt, reply] }), "◌ Idle, waiting for a message · 12m");
});

test("A task that waits on the person says so, whatever its transcript shows", () => {
  assert.equal(lineFor({ messages: [prompt, bash], needsYou: true }), "▲ Waiting on you · 12m");
});

test("Every task status has a line, or none where there is no session to speak of", () => {
  const byStatus = Object.fromEntries(TASK_STATUSES.map((state) => [state, lineFor({ live: live({ state }), messages: [prompt, reply] })]));
  assert.deepEqual(byStatus, {
    backlog: null,
    dispatching: "◌ Starting · 12m",
    running: "◌ Idle, waiting for a message · 12m",
    done: "✓ Done · 12m",
    cancelled: "○ Cancelled · 12m",
    failed: "✗ Failed · 12m",
    hibernated: "‖ Hibernated · 12m",
  });
  assert.equal(lineFor({ live: live({ state: "rebasing\u001b[31m" }) }), "◌ rebasing · 12m", "a status this build has not met is said plainly, made safe");
});

test("A followed resident's line follows its loop state, so it agrees with the status on its card", () => {
  const as = (loopState: Parameters<typeof resident>[0]["loopState"]) => lineFor({ resident: resident({ runId: "r1", loopState }), messages: [prompt, reply] });
  assert.equal(as("working"), "✻ Working · 12m", "a resident at work is working even between tool calls");
  assert.equal(as("waiting"), "◌ Waiting for its next run · 12m");
  assert.equal(as("compacting"), "↻ Compacting · 12m");
  assert.equal(as("paused"), "‖ Paused · 12m");
  assert.equal(as("ended"), "○ Ended · 12m");
  assert.equal(lineFor({ resident: resident({ runId: "r1", loopState: "working" }), messages: [prompt, bash] }), "✻ Working · Bash npm test · 12m");
});

test("Nothing is drawn before the first read answers, or once the session has ended", () => {
  assert.equal(lineFor({ live: null }), null);
  assert.equal(lineFor({ ended: true, messages: [prompt, bash] }), null);
});

test("Cost is never part of the line", () => {
  const activity = followedActivity({ live: { ...live(), costUsd: 4.2 } as ChatLive, ended: false, messages: [prompt, bash], resident: null, needsYou: false });
  assert.ok(activity && !spansText(activityLine(activity, 200)).includes("$"));
});

test("The elapsed time reads in the pane's own duration words", () => {
  assert.equal(lineFor({ live: live({ elapsedMs: 30_000 }), messages: [prompt] }), "✻ Working · <1m");
  assert.equal(lineFor({ live: live({ elapsedMs: 125 * 60_000 }), messages: [prompt] }), "✻ Working · 2h 5m");
});

test("A narrow pane drops the subagents' names first, then cuts the tool's target, and never runs past its columns", () => {
  const long: Message = { ...bash, tools: [{ name: "Bash", input: JSON.stringify({ command: "npm run test:e2e -- --grep followed-session-activity" }) }] };
  const subagents = [subagent("Explore"), subagent("code-reviewer")];
  const at = (columns: number) => {
    const activity = followedActivity({ live: live({ subagents }), ended: false, messages: [prompt, long], resident: null, needsYou: false });
    assert.ok(activity);
    return spansText(activityLine(activity, columns));
  };
  assert.equal(at(48), "✻ Working · Bash npm run te… · 12m · 2 subagents");
  for (const columns of [10, 20, 30, 40, 48, 60]) assert.ok(at(columns).length <= columns, `${at(columns)} fits ${columns}`);
  assert.ok(at(10).startsWith("✻"), "the glyph is kept however narrow");
});
