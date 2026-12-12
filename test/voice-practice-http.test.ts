import assert from "node:assert/strict";
import test from "node:test";
import { act, app, cards, home, name, queued, readHeard, registry, roster, say } from "./helpers/voice-http.ts";
import { answers, question } from "./helpers/voice-question.ts";
import { mkSession, mkTask, mkTaskSummary } from "./helpers/session-fixture.ts";
import { TOUR_DEMO_LABEL } from "../src/shared/protocol.ts";
import { VOICE_PRACTICE_LABEL, VOICE_PRACTICE_TITLES, voicePracticeIntent } from "../src/shared/voice-practice.ts";
import type { HeardEntry } from "../src/shared/voice-routing.ts";

// Voice practice's typed fallback (docs/voice.md, "Voice practice"): a typed line goes through the
// daemon's own router, marked typed in Recently heard, and reaches the practice agents only. The
// hello fixture's Steve, Will and Bill stand in for the operator's real agents.

const { computeVoiceRoster } = await import("../src/server/voice/names.ts");

const echo = { ...name("Echo") };
const practiceTask = mkTask({
  id: "Echo", title: VOICE_PRACTICE_TITLES.agent, intent: voicePracticeIntent("agent", "Echo"),
  labels: [TOUR_DEMO_LABEL, VOICE_PRACTICE_LABEL], callSign: "Echo", status: "running", sessionId: echo.sessionId, kind: "chat",
});
registry.upsertTask(practiceTask);
registry.registerSdkSession({ id: echo.sessionId!, agent: "claude", name: "Echo", cwd: home, agentSessionId: echo.key });

const typeLine = (text: string) => app.request("/api/voice/practice/utterance", {
  method: "POST", headers: { host: "localhost", "content-type": "application/json" }, body: JSON.stringify({ text }),
});

async function newestTyped(text: string): Promise<HeardEntry> {
  const entry = (await readHeard()).find((heard) => heard.typed && heard.text === text);
  assert.ok(entry, `"${text}" is in Recently heard`);
  return entry;
}

test("with no practice agent on the roster, a typed line is refused", async () => {
  const response = await typeLine("Echo, hello");
  assert.equal(response.status, 409);
  assert.match((await response.json()).error, /No practice agent is running/);
});

test("a typed line routes like speech among the practice agents, and is marked typed", async (t) => {
  roster.push(echo);
  t.after(() => { roster.splice(roster.indexOf(echo), 1); });

  const sent = await typeLine("Echo, hello");
  assert.equal(sent.status, 200);
  assert.deepEqual(await sent.json(), { accepted: true });
  const hello = await newestTyped("Echo, hello");
  assert.deepEqual([hello.matchedName, hello.rule, hello.typed], ["Echo", "exact", true]);
  await act(hello.id, "send-now");
  assert.ok(queued("Echo").includes("hello"), "the words reach the practice agent's outbox");

  // A real agent's name is not on the practice roster: nothing reaches Steve.
  const before = queued("Steve").length;
  assert.equal((await typeLine("Steve, check the build")).status, 200);
  const elsewhere = await newestTyped("Steve, check the build");
  assert.equal(elsewhere.outcome, "ignored");
  assert.equal(elsewhere.matchedKey, undefined);
  assert.equal(queued("Steve").length, before);
});

test("a typed cancel cancels a practice message, never a real agent's", async (t) => {
  roster.push(echo);
  t.after(() => { roster.splice(roster.indexOf(echo), 1); });

  await say("Steve, check the build", "real");
  assert.equal(cards.findLast((card) => card.id === "real")?.state, "pending");
  const refused = await typeLine("cancel");
  assert.equal(refused.status, 409);
  assert.match((await refused.json()).error, /practice agents' own messages/);
  assert.equal(cards.findLast((card) => card.id === "real")?.state, "pending", "the real message still counts down");
  await act("real", "cancel");

  await typeLine("Echo, check the build");
  const practice = await newestTyped("Echo, check the build");
  assert.equal((await typeLine("cancel")).status, 200);
  assert.equal(cards.findLast((card) => card.id === practice.id)?.state, "cancelled");
  const cancel = await newestTyped("cancel");
  assert.deepEqual([cancel.rule, cancel.outcome], ["cancel", "control"]);
});

test("a typed split line that opens with cancel leaves a real agent's pending message alone", async (t) => {
  roster.push(echo);
  t.after(() => { roster.splice(roster.indexOf(echo), 1); });
  await say("Steve, check the build", "real-split");
  assert.equal((await typeLine("cancel, bagel, Echo, second message")).status, 200);
  assert.equal(cards.findLast((card) => card.id === "real-split")?.state, "pending", "the real message still counts down");
  const second = await newestTyped("Echo, second message");
  assert.equal(cards.findLast((card) => card.id === second.id)?.state, "pending");
  await act(second.id, "cancel");
  await act("real-split", "cancel");
});

test("a typed name never picks the recipient of a real agent's unsure message", async (t) => {
  roster.push(echo);
  t.after(() => { roster.splice(roster.indexOf(echo), 1); });
  await say("Steven ask Will about the build", "real-picker");
  await registry.voiceRouter!.resolution("real-picker");
  const picker = cards.findLast((card) => card.id === "real-picker");
  assert.equal(picker?.state, "unsure");
  assert.ok(picker.candidates.some((candidate) => candidate.title === "Will"), "the picker offers Will");
  const before = [queued("Steve").length, queued("Will").length];
  assert.equal((await typeLine("Will")).status, 200);
  assert.equal(cards.findLast((card) => card.id === "real-picker")?.state, "unsure", "the real picker still waits");
  assert.deepEqual([queued("Steve").length, queued("Will").length], before);
  await act("real-picker", "cancel");
});

test("a typed resend never sends on a real agent's message, only the practice agents' own", async (t) => {
  roster.push(echo);
  // Two real agents answer to Steve, so a message for Steve asks "Who is this for?".
  const will = roster.find((row) => row.name === "Will")!;
  will.name = "Steve";
  t.after(() => { roster.splice(roster.indexOf(echo), 1); will.name = "Will"; });
  await say("Steve, check the build", "real-resend");
  await registry.voiceRouter!.resolution("real-resend");
  assert.equal(cards.findLast((card) => card.id === "real-resend")?.state, "unsure");
  assert.equal((await typeLine("send that to Echo")).status, 200);
  const refused = (await readHeard()).find((heard) => heard.typed && heard.text === "send that to Echo");
  assert.equal(refused?.resendOf, undefined, "the real message is not the typed resend's source");
  assert.equal(cards.findLast((card) => card.id === "real-resend")?.state, "unsure", "the real recipient card still asks");
  await act("real-resend", "cancel");

  // A typed line nobody received is the practice's own, and a typed resend sends it on.
  await typeLine("Nova, check the build");
  const lost = await newestTyped("Nova, check the build");
  await typeLine("send that to Echo, please");
  const resend = await newestTyped("send that to Echo, please");
  assert.equal(resend.resendOf?.id, lost.id);
  await act(resend.id, "cancel");
});

test("a typed correction never changes a real agent's answer", async (t) => {
  roster.push(echo);
  t.after(() => { roster.splice(roster.indexOf(echo), 1); });
  question();
  await say("Steve, option B", "real-answer");
  assert.equal(answers()[0]?.text, "Postgres");
  assert.equal((await typeLine("no, A")).status, 200);
  assert.equal(answers()[0]?.text, "Postgres", "the real answer keeps its choice");
  await act("real-answer", "cancel");
  assert.deepEqual(answers(), []);
});

test("a typed focus and a typed separator on its own are marked typed", async (t) => {
  roster.push(echo);
  t.after(() => { roster.splice(roster.indexOf(echo), 1); });
  await typeLine("focus Echo");
  assert.equal((await newestTyped("focus Echo")).matchedName, "Echo");
  await typeLine("bagel");
  assert.equal((await newestTyped("bagel")).rule, "separator-only");
});

test("voice practice owns its agents' tasks: an edit is refused", async () => {
  const edit = await app.request(`/api/tasks/${practiceTask.id}/update`, {
    method: "POST", headers: { host: "localhost", "content-type": "application/json" }, body: JSON.stringify({ labels: [] }),
  });
  assert.equal(edit.status, 409);
  assert.match((await edit.json()).error, /Voice practice manages this task/);
  assert.deepEqual(registry.getTask(practiceTask.id)?.labels, [TOUR_DEMO_LABEL, VOICE_PRACTICE_LABEL]);
});

test("a typed line split at the separator word sends two practice messages", async (t) => {
  roster.push(echo);
  t.after(() => { roster.splice(roster.indexOf(echo), 1); });
  assert.equal((await typeLine("Echo, first message, bagel, Echo, second message")).status, 200);
  const parts = (await readHeard()).filter((heard) => heard.typed && /:\d+$/u.test(heard.id) && heard.matchedName === "Echo");
  assert.equal(new Set(parts.map((heard) => heard.id.replace(/:\d+$/u, ""))).size, 1, "both parts come from one capture");
  assert.deepEqual(parts.map((heard) => heard.id.slice(-2)).sort(), [":1", ":2"]);
});

test("a practice agent the practice closed leaves the roster at once, unlike a finished task", () => {
  const done = { ...practiceTask, status: "done" as const, completedAt: 1_000, sessionId: null };
  const ordinary = mkTask({ id: "t-done", callSign: "Otto", status: "done", completedAt: 1_000, dispatchedAt: 10, sessionId: null });
  const { roster: listed } = computeVoiceRoster({
    profiles: [], runs: [], tasks: [done, ordinary], liveSessions: [], now: 2_000, stoppedAt: () => 0,
  });
  assert.deepEqual(listed.map((entry) => entry.name), ["Otto"]);
  // While it is open, a stopped practice agent stays listed as not running: the resend step needs it.
  const stopped = { ...practiceTask, id: "Nova", callSign: "Nova", status: "running" as const, dispatchedAt: 10, sessionId: "sdk:Nova" };
  const live = computeVoiceRoster({
    profiles: [], runs: [], tasks: [stopped],
    liveSessions: [mkSession({ id: "sdk:Echo", state: "idle", task: mkTaskSummary({ id: "Echo" }) })],
    now: 2_000, stoppedAt: () => 1_500,
  });
  assert.deepEqual(live.roster.map((entry) => [entry.name, entry.state]), [["Nova", "not-running"]]);
  // A session that ended settles its chat as failed. The practice has not closed it, so it stays.
  const ended = { ...stopped, status: "failed" as const, completedAt: 1_500 };
  const gone = computeVoiceRoster({ profiles: [], runs: [], tasks: [ended], liveSessions: [], now: 2_000, stoppedAt: () => 1_500 });
  assert.deepEqual(gone.roster.map((entry) => [entry.name, entry.state]), [["Nova", "not-running"]]);
  const cancelled = { ...stopped, status: "cancelled" as const, completedAt: 1_500 };
  const closed = computeVoiceRoster({ profiles: [], runs: [], tasks: [cancelled], liveSessions: [], now: 2_000, stoppedAt: () => 1_500 });
  assert.deepEqual(closed.roster, []);
});

test("only a practice agent's roster row is marked practice, the one flag the router and the inbox hint read", () => {
  const echo = { ...practiceTask, status: "running" as const, dispatchedAt: 10, sessionId: "sdk:Echo" };
  const ordinary = mkTask({ id: "t-otto", callSign: "Otto", status: "running", dispatchedAt: 10, sessionId: "sdk:Otto" });
  const { roster } = computeVoiceRoster({ profiles: [], runs: [], tasks: [echo, ordinary], liveSessions: [], now: 2_000, stoppedAt: () => 1_500 });
  assert.deepEqual(roster.map((entry) => [entry.name, entry.practice ?? false]), [["Echo", true], ["Otto", false]]);
});
