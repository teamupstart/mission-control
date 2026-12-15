import assert from "node:assert/strict";
import test, { beforeEach } from "node:test";
import { act, app, applyFeatureFlagIntent, cards, name, pending, queued, readHeard, registry, reviews, roster, say, sdk } from "./helpers/voice-http.ts";
import { HibernationManager } from "../src/server/hibernation/manager.ts";
import { mkTask } from "./helpers/session-fixture.ts";
import { voiceClockTime } from "../src/shared/voice-resend.ts";

// Resending a lost voice message through the daemon's routes and the ordinary spoken delivery path
// (docs/voice.md#resending-a-lost-message), with the hello fixture's running sessions Steve, Will and Bill.

// These tests check the delivered words exactly. Spoken inbox announcements is on by default and
// would add its spoken-reply request line, so every test here runs with it switched off.
beforeEach(() => { applyFeatureFlagIntent({ kind: "flag", id: "voice-spoken-replies", enabled: false }); });

const card = (id: string) => cards.findLast(published => published.id === id);
const entry = async (id: string) => (await readHeard()).find(heard => heard.id === id);
const config = (body: unknown) => app.request("/api/voice/config", { method: "PUT",
  headers: { host: "localhost", "content-type": "application/json" }, body: JSON.stringify(body) });

test("a message for a stopped resident is resent to a running agent with exactly its words, and only once", async t => {
  const resident = { ...name("Rex"), kind: "resident" as const, state: "not-running" as const, sessionId: null, taskId: null };
  roster.push(resident);
  t.after(() => { roster.splice(roster.indexOf(resident), 1); });
  await say("Rex, check the build", "lost");
  await act("lost", "send-now");
  assert.equal(card("lost")?.state, "not-running");
  registry.applyDriverEvent("sdk:Steve", { kind: "state", state: "working", activity: null });
  await say("send that to Steve", "resend");
  const pendingCard = card("resend")!;
  assert.deepEqual([pendingCard.state, pendingCard.reason, pendingCard.parts[0]?.target?.name, pendingCard.parts[0]?.text],
    ["pending", "resend", "Steve", "check the build"]);
  assert.deepEqual(pendingCard.resend && { ...pendingCard.resend, heardAt: 0 },
    { sourceId: "lost", heardAt: 0, firstRecipient: "Rex", firstOutcome: "not-running" });
  // A retried POST of the command reuses its capture: one card, one outbox row.
  assert.deepEqual(await (await say("send that to Steve", "resend")).json(), { accepted: true });
  await act("resend", "send-now");
  assert.equal(card("resend")?.state, "queued");
  assert.deepEqual(queued("Steve").filter(text => text === "check the build"), ["check the build"]);
  const turns = registry.getSession("sdk:Steve")!.pendingTurns.filter(turn => turn.id === "voice:resend");
  assert.deepEqual(turns.map(turn => turn.spokenWords), ["check the build"]);
  const [source, command] = [await entry("lost"), await entry("resend")];
  assert.deepEqual(source?.resentBy && { ...source.resentBy, at: 0 }, { id: "resend", recipient: "Steve", state: "delivered", at: 0 });
  assert.deepEqual([command?.rule, command?.matchedName, command?.outcome, command?.resendOf?.words], ["resend", "Steve", "queued", "check the build"]);
  await say("send that to Will", "again");
  assert.match(card("again")!.detail!, /^Already resent\. That message was resent to Steve \d+ seconds? ago\.$/u);
  assert.equal((await entry("again"))?.rule, "resend-duplicate");
  assert.equal(queued("Will").length, 0);
});

test("the agent receives the words and the ordinary open-questions note, nothing that says they were resent", async t => {
  const sessionId = "sdk:Will";
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  const send = t.mock.method(sdk, "sendWhenIdle", async () => "started" as const);
  registry.applyDriverEvent(sessionId, { kind: "state", state: "idle", activity: null });
  const question = reviews.create(sessionId, "input", "Which build?", "Choose", null, { snoozable: true });
  t.after(() => reviews.resolve(question.id, "dismiss", null));
  const poll = reviews.wait(question.id, 5000, undefined, true);
  await say("inspect the build", "unaddressed");
  assert.equal((await entry("unaddressed"))?.rule, "no-name");
  await say("send that to Will", "resend-to-will");
  await act("resend-to-will", "send-now");
  assert.ok((await poll)?.converted);
  t.mock.timers.tick(60_001);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(send.mock.callCount(), 1);
  const text = send.mock.calls[0]!.arguments[1]!.text;
  assert.equal(text, `inspect the build\n\nYour open questions:\n- ${question.id}: Which build?\nWithdraw any question this message settles, with a reason.`);
  assert.doesNotMatch(text, /resen/iu);
});

test("a hibernated agent resumes, and a resend held behind a question and recalled frees its source", async t => {
  const sleeping = { ...name("Ada"), state: "hibernated" as const, sessionId: null };
  roster.push(sleeping);
  t.after(() => { roster.splice(roster.indexOf(sleeping), 1); });
  const sessionId = "sdk:Bill";
  const ask = reviews.create(sessionId, "input", "Which target?", "Choose one.", null, { snoozable: true });
  t.after(() => reviews.resolve(ask.id, "dismiss", null));
  const resume = t.mock.method(HibernationManager.prototype, "resume", async (id: string) => ({
    ok: true as const, task: mkTask({ id, sessionId, status: "running" }),
  }));
  await say("check the release", "source");
  await say("send that to Ada", "held-resend");
  await act("held-resend", "send-now");
  assert.equal(resume.mock.callCount(), 1);
  assert.equal(card("held-resend")?.state, "held");
  assert.equal((await entry("source"))?.resentBy?.state, "delivered");
  const turn = registry.getSession(sessionId)!.pendingTurns.find(row => row.id === "voice:held-resend")!;
  assert.equal(turn.spokenWords, "check the release");
  assert.ok(pending.recall(sessionId, turn.id, turn.revision));
  assert.equal(card("held-resend")?.state, "cancelled");
  assert.equal((await entry("source"))?.resentBy, undefined);
  await say("send that to Steve", "after-recall");
  assert.equal(card("after-recall")?.state, "pending");
});

test("the Cancel window Off still counts down four seconds, and a spoken cancel stops the resend", async () => {
  assert.equal((await config({ cancelWindow: { enabled: false } })).status, 200);
  await say("check the window", "window-source");
  await say("send that to Steve", "window-resend");
  const resend = card("window-resend")!;
  assert.deepEqual([resend.state, resend.windowMs], ["pending", 4000]);
  assert.ok(resend.deadline! > Date.now());
  assert.equal(queued("Steve").includes("check the window"), false);
  await say("cancel", "window-cancel");
  assert.equal(card("window-resend")?.state, "cancelled");
  assert.equal((await entry("window-source"))?.resentBy, undefined);
});

test("Clear leaves a pending resend to deliver, Voice off cancels it, and restart, Voice off and Clear each say where the list began", async () => {
  const nothing = async (id: string) => {
    await say("send that to Steve", id);
    return card(id)?.detail;
  };
  assert.equal(await nothing("fresh"), "Nothing to resend. No unsent voice message since Mission Control started.");
  await say("check the clear", "clear-source");
  await say("send that to Steve", "clear-resend");
  assert.equal((await app.request("/api/voice/heard", { method: "DELETE", headers: { host: "localhost" } })).status, 204);
  const cleared = registry.voiceRouter!.heard.historyStart.at;
  await act("clear-resend", "send-now");
  assert.equal(card("clear-resend")?.state, "queued");
  assert.ok(queued("Steve").includes("check the clear"));
  assert.equal(await nothing("after-clear"), `Nothing to resend. No unsent voice message since Recently heard was cleared at ${voiceClockTime(cleared)}.`);
  await say("check the voice off", "off-source");
  await say("send that to Steve", "off-resend");
  applyFeatureFlagIntent({ kind: "flag", id: "voice", enabled: false });
  applyFeatureFlagIntent({ kind: "flag", id: "voice", enabled: true });
  assert.equal(registry.voiceRouter!.activeCards().some(open => open.id === "off-resend"), false);
  assert.equal(queued("Steve").includes("check the voice off"), false);
  assert.equal(await nothing("after-voice-off"), "Nothing to resend. No unsent voice message since Voice was turned on.");
});

test("an utterance the grammar does not match routes exactly as it does without it", async () => {
  await say("send that to Steve and tell him to hurry", "outside");
  assert.deepEqual([(await entry("outside"))?.rule, (await entry("outside"))?.outcome], ["no-name", "ignored"]);
  await say("Steve, send that last message to Will", "to-steve");
  assert.deepEqual([card("to-steve")?.parts[0]?.target?.name, card("to-steve")?.parts[0]?.text, card("to-steve")?.reason],
    ["Steve", "send that last message to Will", "exact"]);
});

test("a spoken row whose session refresh throws is still drained, so its queued card is not stranded", async t => {
  const sessionId = "sdk:Steve";
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: Date.now() });
  const send = t.mock.method(sdk, "sendWhenIdle", async () => "started" as const);
  registry.applyDriverEvent(sessionId, { kind: "state", state: "idle", activity: null });
  // An observer of the refreshed session throws once, after the registry already holds the row. It is
  // registered ahead of the pending-turn manager's own observer, so that observer never sees the update.
  let thrown = false;
  const observer = (event: import("../src/shared/types.ts").ServerEvent) => {
    if (thrown || event.type !== "session_upsert" || event.session.id !== sessionId) return;
    if (!event.session.pendingTurns.some(turn => turn.id === "voice:refresh-throws")) return;
    thrown = true;
    throw new Error("observer failed");
  };
  registry.prependListener("event", observer);
  t.after(() => { registry.off("event", observer); });
  await say("Steve, check the drain", "refresh-throws");
  await act("refresh-throws", "send-now");
  assert.equal(thrown, true);
  assert.equal(card("refresh-throws")?.state, "queued");
  t.mock.timers.tick(60_001);
  await new Promise<void>(resolve => setImmediate(resolve));
  assert.equal(send.mock.callCount(), 1);
  assert.equal(send.mock.calls[0]!.arguments[1]!.text, "check the drain");
});
