import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { VoiceRouter } from "../src/server/voice/router.ts";
import type { VoiceQuestions, VoiceFocusSessionEvent } from "../src/server/voice/questions.ts";
import type { VoiceCard } from "../src/shared/voice-routing.ts";
import type { SpokenName } from "../src/shared/voice-names.ts";
import type { VoiceDecider } from "../src/server/voice/decide.ts";
import { VOICE_FOCUS_REQUEST_TIMEOUT_MS } from "../src/shared/voice-commands.ts";
import { voiceHostTimeUs } from "../src/server/voice/host-clock.ts";
import type { VoiceMode } from "../src/shared/voice.ts";

const agent = (name: string, extra: Partial<SpokenName> = {}): SpokenName => ({ name, key: "task:" + name, kind: "session",
  taskId: name, sessionId: "s:" + name, role: "Builds " + name, colorId: null, agent: "claude", state: "running", ...extra });

const NEVER_ASK: VoiceDecider = { ask: async () => { throw new Error("a focus never asks a model"); } };

function harness(options: { roster?: SpokenName[]; separatorWord?: string | null; windows?: string[]; focusBringsForward?: boolean;
  hostNowUs?: () => number; prefixRecovery?: boolean } = {}) {
  const roster = options.roster ?? [agent("Steve"), agent("Luna"), agent("Stevie")];
  const cards: VoiceCard[] = [];
  const events: VoiceFocusSessionEvent[] = [];
  const inboxEvents: Parameters<NonNullable<VoiceQuestions["openInbox"]>>[0][] = [];
  const dictated: { windowId: string; target: string; text: string; capture: string; interim: boolean }[] = [];
  const spoken: { name: string; background: boolean }[] = [];
  const delivered: string[] = [];
  const removed: string[] = [];
  const state = { mode: "listening" as VoiceMode, roster, backend: "fluidaudio" as const, separatorWord: options.separatorWord ?? null,
    focusBringsForward: options.focusBringsForward ?? false, prefixRecovery: options.prefixRecovery };
  const questions: VoiceQuestions = {
    pending: () => [], forSession: () => [], resolve: async () => false, publish() {}, removeCompanion: id => removed.push(id), open() {}, confirmFocus() {},
    dictate: (windowId, target, text, capture, interim) => dictated.push({ windowId, target, text, capture, interim }),
    focusSession: event => events.push(event), openInbox: event => inboxEvents.push(event),
  };
  const router = new VoiceRouter(() => state, () => ({ enabled: true, seconds: 30 }),
    { deliver: async target => { delivered.push(target.name); return "queued"; } }, card => cards.push(card), NEVER_ASK,
    options.hostNowUs, questions, { unsure() {}, stop() {}, focused: (target, background) => spoken.push({ name: target.name, background }) });
  const disconnect = new Map<string, () => void>();
  for (const windowId of options.windows ?? ["w1"]) disconnect.set(windowId, router.openCards.connect(windowId));
  const focus = (windowId: string, dictationTarget?: string) =>
    router.openCards.report({ windowId, focused: true, cards: [], ...(dictationTarget && { dictationTarget }) });
  if (options.windows?.length !== 0) focus((options.windows ?? ["w1"])[0]!);
  let id = 0;
  const say = async (text: string, timing: Parameters<VoiceRouter["accept"]>[1] = {}) => {
    const key = "u" + ++id;
    const accepted = await router.accept({ id: key, text, capturedAt: Date.now(), backend: "fluidaudio", words: [] }, { dictation: null, ...timing });
    return { key, accepted };
  };
  const entry = (key: string) => router.heard.list().find(item => item.id === key)!;
  return { router, cards, events, inboxEvents, dictated, spoken, delivered, removed, state, say, entry, focus, disconnect };
}

const inField = { dictation: { windowId: "w1", target: "field-1" }, captureKey: "cap-1" };

test("Inbox uses the same capture gate as Cancel and focus and never opens a voice card", async () => {
  for (const [mode, timing, accepted] of [
    ["listening", {}, true],
    ["push-to-talk", { localHold: true }, true],
    ["waiting-for-key", {}, false],
    ["waiting-for-key", { localHold: true, heldBeforeRelease: true }, true],
    ["auto-muted", {}, false],
    ["auto-muted", { localHold: true, heldBeforeRelease: true }, true],
    ["muted", {}, false],
  ] as const) {
    const h = harness({ separatorWord: "inbox" });
    h.state.mode = mode;
    const said = await h.say("Um, inbox!", timing);
    assert.equal(said.accepted, accepted, mode);
    assert.deepEqual(h.inboxEvents, accepted ? [{ type: "voice_open_inbox", windowId: "w1" }] : []);
    assert.deepEqual(h.cards, []);
    assert.deepEqual(h.delivered, []);
  }
});

test("Bzz, inbox opens the Inbox only when Bzz is absent from the roster", async () => {
  const utterance = "Bzz, inbox";
  const absent = harness({ roster: [agent("Buzz")] });
  assert.equal((await absent.say(utterance)).accepted, true);
  assert.deepEqual(absent.inboxEvents, [{ type: "voice_open_inbox", windowId: "w1" }]);
  assert.deepEqual(absent.cards, []);

  const present = harness({ roster: [agent("Bzz")] });
  const { key, accepted } = await present.say(utterance);
  assert.equal(accepted, true);
  assert.deepEqual(present.inboxEvents, []);
  assert.equal(present.entry(key).matchedName, "Bzz");
  assert.equal(present.cards[0]?.parts[0]?.target?.name, "Bzz");
  assert.equal(present.cards[0]?.parts[0]?.text, "inbox");

  const recovered = harness({ roster: [agent("Bzz")], prefixRecovery: true });
  const { key: recoveredKey } = await recovered.say("Uh, Bzz, inbox");
  assert.deepEqual(recovered.inboxEvents, []);
  assert.equal(recovered.entry(recoveredKey).rule, "recovered-prefix");
  assert.equal(recovered.cards[0]?.parts[0]?.target?.name, "Bzz");
});

test("an unclaimed automatic Inbox capture opens at the seven-minute cutoff and is refused when one microsecond older", async () => {
  const nowUs = 8 * 60 * 1_000_000;
  const cutoffUs = nowUs - 7 * 60 * 1_000_000;
  const h = harness({ hostNowUs: () => nowUs });
  const boundary = await h.say("Inbox", { speechStartHostUs: cutoffUs });
  assert.equal(boundary.accepted, true);
  assert.deepEqual(h.inboxEvents, [{ type: "voice_open_inbox", windowId: "w1" }]);

  const stale = await h.say("Inbox", { speechStartHostUs: cutoffUs - 1 });
  assert.equal(stale.accepted, false);
  assert.equal(h.inboxEvents.length, 1);
  assert.deepEqual(h.router.heard.list().map(entry => entry.id), [boundary.key]);
});

test("Inbox from an editor requests preview retraction while a sentence routes to its agent", async () => {
  const h = harness();
  const { key } = await h.say("Inbox", inField);
  assert.deepEqual(h.inboxEvents, [{ type: "voice_open_inbox", windowId: "w1", dictation: { target: "field-1", capture: "cap-1" } }]);
  assert.deepEqual(h.dictated, []);
  assert.equal(h.entry(key).outcome, "control");
  assert.equal(h.cards.length, 0);
  await h.say("Steve, check the inbox");
  assert.equal(h.inboxEvents.length, 1);
  assert.equal(h.cards.at(-1)?.parts[0]?.text, "check the inbox");
});

test("Inbox targets the editor that owns the capture, or the focused dashboard when no editor owns it", async () => {
  const h = harness({ windows: ["w1", "w2"] });
  const captureKey = "cap-1";
  h.focus("w1", "field-1");
  h.router.speechStarted(captureKey, voiceHostTimeUs());
  try {
    assert.equal(await h.router.probeDictationCapture(captureKey, () => true, "Um,"), true);
    assert.deepEqual(h.dictated, [{ windowId: "w1", target: "field-1", text: "Um,", capture: captureKey, interim: true }]);
    h.focus("w2");
    assert.equal(h.router.openCards.focusWindow(), "w2");

    const { accepted } = await h.say("Um, inbox", { captureKey });
    assert.equal(accepted, true);
    assert.deepEqual(h.inboxEvents, [{
      type: "voice_open_inbox",
      windowId: "w1",
      dictation: { target: "field-1", capture: captureKey },
    }]);
  } finally {
    h.router.speechFinished(captureKey);
  }

  const previousEvents = h.inboxEvents.length;
  assert.equal((await h.say("Inbox")).accepted, true);
  assert.deepEqual(h.inboxEvents.slice(previousEvents), [{ type: "voice_open_inbox", windowId: "w2" }]);
});

test("Inbox without a dashboard consumes the capture and records only a Recently heard failure", async () => {
  const h = harness({ windows: [] });
  const { key, accepted } = await h.say("Inbox", { localHold: true });
  assert.equal(accepted, true);
  const { rule, outcome, detail } = h.entry(key);
  assert.deepEqual({ rule, outcome, detail }, {
    rule: "open-inbox",
    outcome: "failed",
    detail: "Open the Mission Control dashboard, then say Inbox again.",
  });
  assert.deepEqual(h.inboxEvents, []);
  assert.deepEqual(h.cards, []);
  assert.deepEqual(h.delivered, []);
});

test("an Inbox command is withheld from an editor preview while a sentence about the inbox is typed", async () => {
  const h = harness({ roster: [agent("Bzz")] });
  h.focus("w1", "field-1");
  h.router.speechStarted("cap-1", voiceHostTimeUs());
  try {
    assert.equal(await h.router.probeDictationCapture("cap-1", () => true, "Zzzt. Inbox."), true);
    assert.equal(h.dictated.length, 0);
    const ordinary = ["Check the inbox", "Bzz, inbox"];
    for (const text of ordinary) assert.equal(await h.router.probeDictationCapture("cap-1", () => true, text), true);
    assert.deepEqual(h.dictated, ordinary.map(text => ({ windowId: "w1", target: "field-1", capture: "cap-1", text, interim: true })));
    assert.deepEqual(h.inboxEvents, [], "previews never open the Inbox");
    assert.equal((await h.say("Bzz, inbox", { captureKey: "cap-1" })).accepted, true);
    assert.deepEqual(h.dictated.at(-1), { windowId: "w1", target: "field-1", capture: "cap-1", text: "Bzz, inbox", interim: false });
    assert.deepEqual(h.inboxEvents, []);
    assert.deepEqual(h.cards, []);
  } finally {
    h.router.speechFinished("cap-1");
  }
});

test("focus Steve sends the focused window a request; a completed focus shows no card and says who", async () => {
  const h = harness();
  const { key } = await h.say("Um, focus Steve.");
  assert.equal(h.events.length, 1);
  const [event] = h.events;
  assert.deepEqual({ ...event, requestId: "" }, { type: "voice_focus_session", windowId: "w1", requestId: "", sessionId: "s:Steve", resident: false, activate: false });
  assert.equal(h.entry(key).rule, "focus");
  assert.equal(h.entry(key).prefix, "Um, ");
  assert.equal(h.entry(key).matchedName, "Steve");
  assert.equal(h.router.claimFocus(event!.requestId), true);
  assert.equal(h.router.claimFocus(event!.requestId), true, "a repeated claim succeeds, so a window whose answer was lost can retry");
  assert.equal(h.router.completeFocus(event!.requestId, "focused"), true);
  assert.equal(h.router.completeFocus(event!.requestId, "focused"), false, "settled once");
  assert.deepEqual(h.cards, [], "no card on success");
  assert.equal(h.entry(key).outcome, "control");
  assert.equal(h.entry(key).detail, "Focused Steve");
  assert.deepEqual(h.spoken, [{ name: "Steve", background: false }]);
  assert.deepEqual(h.delivered, [], "nothing is sent");
});

test("activate carries Bring Mission Control forward, and a resident is marked", async () => {
  const h = harness({ roster: [agent("Sage", { kind: "resident", key: "resident:sage" })], focusBringsForward: true });
  await h.say("focus Sage");
  assert.equal(h.events[0]!.activate, true);
  assert.equal(h.events[0]!.resident, true);
});

test("each result the window reports gives its notice and Recently heard entry", async () => {
  const cases = [
    ["background", "Steve is ready in Mission Control. Switch to it to type.", "control", "Focused Steve in the background"],
    ["dialog-open", "Close the open dialog, then say it again.", "failed"],
    ["stayed", "Mission Control stayed on this page. Say it again after you leave it.", "failed"],
    ["box-unavailable", "Steve’s conversation is open. Its message box is unavailable: Waiting on a menu.", "failed"],
    ["unavailable", "Mission Control could not find Steve’s conversation. Say it again.", "failed"],
  ] as const;
  for (const [result, notice, outcome, detail] of cases) {
    const h = harness();
    const { key } = await h.say("focus Steve");
    const { requestId } = h.events[0]!;
    h.router.claimFocus(requestId);
    h.router.completeFocus(requestId, result, result === "box-unavailable" ? "Waiting on a menu." : undefined);
    assert.equal(h.cards.length, 1, result);
    assert.equal(h.cards[0]!.reason, "focus-notice");
    assert.equal(h.cards[0]!.state, "cancelled");
    assert.equal(h.cards[0]!.detail, notice);
    assert.equal(h.entry(key).outcome, outcome);
    assert.equal(h.entry(key).detail, detail ?? notice);
    assert.deepEqual(h.spoken, result === "background" ? [{ name: "Steve", background: true }] : [], result);
  }
});

test("a sound-alike focuses by sound; a name in doubt asks on Focus which?, and a spoken pick focuses it", async () => {
  const solo = harness({ roster: [agent("Steve"), agent("Luna")] });
  const { key: steven } = await solo.say("focus Steven");
  solo.router.claimFocus(solo.events[0]!.requestId);
  solo.router.completeFocus(solo.events[0]!.requestId, "focused");
  assert.equal(solo.entry(steven).detail, "Focused Steve, by sound");

  const h = harness();
  const { key } = await h.say("focus Steven");
  assert.equal(h.events.length, 0);
  const card = h.cards.at(-1)!;
  assert.equal(card.state, "unsure");
  assert.equal(card.reason, "focus-unsure");
  assert.deepEqual(card.candidates.map(c => c.title), ["Steve", "Stevie"]);
  assert.equal(h.entry(key).rule, "focus-unsure");
  assert.deepEqual(h.entry(key).suggested, ["Steve", "Stevie"]);
  await h.say("Stevie");
  assert.deepEqual(h.removed, [key], "the picked card is withdrawn");
  assert.equal(h.events.length, 1);
  assert.equal(h.events[0]!.sessionId, "s:Stevie");
  h.router.claimFocus(h.events[0]!.requestId);
  h.router.completeFocus(h.events[0]!.requestId, "focused");
  assert.equal(h.entry(key).detail, "picked");
  assert.deepEqual(h.delivered, [], "a pick sends nothing");
});

test("agents that are not running and names nobody answers to show notices and send no request", async () => {
  const h = harness({ roster: [
    agent("Steve", { state: "hibernated" }),
    agent("Sage", { kind: "resident", key: "resident:sage", state: "not-running", sessionId: null, taskId: null }),
    agent("Luna", { state: "not-running" }),
  ] });
  await h.say("focus Steve");
  await h.say("focus Sage");
  await h.say("focus Luna");
  await h.say("focus Orion");
  assert.deepEqual(h.cards.map(card => card.detail), [
    "Steve is hibernated. Resume it in the Backlog, then say it again.",
    "Sage isn’t running. Relaunch, then say it again.",
    "Luna isn’t running. Nothing to focus.",
    "Not focused. No agent answers to “Orion”.",
  ]);
  assert.equal(h.events.length, 0);
});

test("an unknown name is a notice in a hold, and in Always-on only for one uncommon word", async () => {
  const h = harness();
  const { key } = await h.say("We should focus on testing.");
  await h.say("Focus on it.");
  assert.equal(h.cards.length, 0);
  assert.equal(h.entry(key).rule, "focus");
  assert.equal(h.entry(key).outcome, "ignored");
  h.state.mode = "push-to-talk";
  await h.say("Focus on it.", { heldBeforeRelease: true, localHold: true });
  assert.equal(h.cards.at(-1)!.detail, "Not focused. No agent answers to “it”.");
});

test("no dashboard to move gives a notice", async () => {
  const h = harness({ windows: [] });
  await h.say("focus Steve");
  assert.equal(h.events.length, 0);
  assert.equal(h.cards[0]!.detail, "Open the Mission Control dashboard, then say it again.");
});

test("a request unclaimed or unanswered in time settles as unconfirmed, and a late claim is refused", async (t: TestContext) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const h = harness();
  await h.say("focus Steve");
  t.mock.timers.tick(VOICE_FOCUS_REQUEST_TIMEOUT_MS);
  assert.equal(h.cards.at(-1)!.detail, "Mission Control could not confirm Steve’s message box opened.");
  assert.equal(h.router.claimFocus(h.events[0]!.requestId), false);
  await h.say("focus Luna");
  assert.equal(h.router.claimFocus(h.events[1]!.requestId), true);
  t.mock.timers.tick(VOICE_FOCUS_REQUEST_TIMEOUT_MS - 1);
  assert.equal(h.cards.length, 1);
  t.mock.timers.tick(1);
  assert.equal(h.cards.at(-1)!.detail, "Mission Control could not confirm Luna’s message box opened.");
  assert.equal(h.router.completeFocus(h.events[1]!.requestId, "focused"), false);
});

test("one live request per window: a newer focus replaces the older one quietly", async () => {
  const h = harness();
  const { key } = await h.say("focus Steve");
  await h.say("focus Luna");
  assert.equal(h.events.length, 2);
  assert.equal(h.entry(key).detail, "Replaced by a later focus");
  assert.equal(h.router.claimFocus(h.events[0]!.requestId), false);
  assert.equal(h.router.claimFocus(h.events[1]!.requestId), true);
  assert.deepEqual(h.cards, []);
});

test("a separated capture focuses its first part and opens the second part's card", async () => {
  const h = harness({ separatorWord: "bagel" });
  await h.say("focus Steve bagel Luna, run the tests");
  assert.equal(h.events.length, 1);
  assert.equal(h.events[0]!.sessionId, "s:Steve");
  const card = h.cards.at(-1)!;
  assert.equal(card.state, "pending");
  assert.equal(card.parts[0]!.target?.name, "Luna");
  h.router.clearActionsAndHistory();
});

test("a push-to-talk hold focuses at release", async () => {
  const h = harness();
  h.state.mode = "waiting-for-key";
  await h.say("focus Steve", { heldBeforeRelease: true, localHold: true });
  assert.equal(h.events[0]!.sessionId, "s:Steve");
});

test("the dictation exception: a focus heard in a field carries its phrase, every other outcome types it", async () => {
  const h = harness();
  h.focus("w1", "field-1");
  await h.say("Focus Luna.", inField);
  assert.deepEqual(h.dictated, [], "held back from the field");
  assert.deepEqual(h.events[0]!.dictation, { capture: "cap-1", target: "field-1", text: "Focus Luna." });
  assert.equal(h.events[0]!.windowId, "w1");
  h.router.claimFocus(h.events[0]!.requestId);
  h.router.completeFocus(h.events[0]!.requestId, "focused");
  assert.deepEqual(h.dictated, [], "the window owns the phrase once it claims");

  const others = harness({ roster: [agent("Steve"), agent("Stevie"), agent("Luna", { state: "hibernated" })] });
  others.focus("w1", "field-1");
  for (const text of ["focus Orion", "focus Steven", "focus Luna", "We need to focus Steve on the build."]) {
    await others.say(text, inField);
  }
  assert.deepEqual(others.dictated.map(d => d.text), ["focus Orion", "focus Steven", "focus Luna", "We need to focus Steve on the build."]);
  assert.equal(others.events.length, 0);
  assert.deepEqual(others.cards.map(card => card.reason), ["focus-notice", "focus-unsure", "focus-notice"]);
});

test("the router types the phrase back when its request is never claimed: timed out, replaced or its window gone", async (t: TestContext) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const timedOut = harness();
  await timedOut.say("Focus Luna.", inField);
  t.mock.timers.tick(VOICE_FOCUS_REQUEST_TIMEOUT_MS);
  assert.deepEqual(timedOut.dictated, [{ windowId: "w1", target: "field-1", text: "Focus Luna.", capture: "cap-1", interim: false }]);
  assert.equal(timedOut.router.claimFocus(timedOut.events[0]!.requestId), false);

  const replaced = harness();
  await replaced.say("Focus Luna.", inField);
  await replaced.say("focus Steve");
  assert.deepEqual(replaced.dictated.map(d => d.text), ["Focus Luna."]);

  const gone = harness();
  await gone.say("Focus Luna.", inField);
  gone.disconnect.get("w1")!();
  assert.deepEqual(gone.dictated.map(d => d.text), ["Focus Luna."]);
  assert.equal(gone.cards.at(-1)!.detail, "Mission Control could not confirm Luna’s message box opened.");

  const claimed = harness();
  await claimed.say("Focus Luna.", inField);
  claimed.router.claimFocus(claimed.events[0]!.requestId);
  t.mock.timers.tick(VOICE_FOCUS_REQUEST_TIMEOUT_MS);
  assert.deepEqual(claimed.dictated, [], "after the claim the window settles the phrase");
});

test("turning Voice off drops a request and its phrase", async () => {
  const h = harness();
  await h.say("Focus Luna.", inField);
  h.router.clearActionsAndHistory();
  assert.equal(h.router.claimFocus(h.events[0]!.requestId), false);
  assert.deepEqual(h.dictated, []);
});

test("the live preview of a phrase that could still be a focus is not typed", async () => {
  const h = harness({ roster: [agent("Steve"), agent("Release Captain")] });
  h.focus("w1", "field-1");
  h.router.speechStarted("cap-1", voiceHostTimeUs());
  const previews = ["Um,", "Um, focus", "Um, focus Release", "Um, focus Release Captain, thank", "Um, focus Release Captain, thank you",
    "focus one two three four thank you seven"];
  for (const preview of previews) assert.equal(await h.router.probeDictationCapture("cap-1", () => true, preview), true);
  assert.deepEqual(h.dictated.map(d => d.text), ["Um,", "focus one two three four thank you seven"]);
  h.router.speechFinished("cap-1");
});

test("with two dashboards, a focus goes to the one holding focus, else the one focused last whose stream is live", async () => {
  const h = harness({ windows: ["w1", "w2"] });
  const unfocus = (windowId: string) => h.router.openCards.report({ windowId, focused: false, cards: [] });
  h.focus("w2");
  await h.say("focus Steve");
  assert.equal(h.events.at(-1)!.windowId, "w2", "the later-focused window holds focus");
  h.focus("w1");
  await h.say("focus Steve");
  assert.equal(h.events.at(-1)!.windowId, "w1", "focus moved to w1");
  unfocus("w1");
  h.focus("w2");
  unfocus("w2");
  await h.say("focus Steve");
  assert.equal(h.events.at(-1)!.windowId, "w2", "neither holds focus: the one focused most recently");
  h.disconnect.get("w2")!();
  await h.say("focus Luna");
  assert.equal(h.events.at(-1)!.windowId, "w1", "a closed stream is never chosen");
  h.disconnect.get("w1")!();
  await h.say("focus Luna");
  assert.equal(h.cards.at(-1)!.detail, "Open the Mission Control dashboard, then say it again.");
});

test("a focus heard in a field goes to that field's window even while another dashboard holds focus", async () => {
  const h = harness({ windows: ["w1", "w2"] });
  h.focus("w2");
  await h.say("Focus Luna.", inField);
  assert.equal(h.events.at(-1)!.windowId, "w1");
  assert.deepEqual(h.events.at(-1)!.dictation, { capture: "cap-1", target: "field-1", text: "Focus Luna." });
});

test("switch to and swap to focus as focus does; a non-name after them routes and dictates as before", async () => {
  const h = harness();
  const { key } = await h.say("Hey, switch to Steve, please.");
  assert.equal(h.events.length, 1);
  assert.equal(h.events[0]!.sessionId, "s:Steve");
  assert.deepEqual([h.entry(key).rule, h.entry(key).prefix, h.entry(key).matchedName], ["focus", "Hey, ", "Steve"]);
  h.router.claimFocus(h.events[0]!.requestId);
  h.router.completeFocus(h.events[0]!.requestId, "focused");
  assert.equal(h.entry(key).detail, "Focused Steve");
  await h.say("um, swap two Steven");
  assert.equal(h.cards.at(-1)!.reason, "focus-unsure");

  // Not a name: today's routing, with no notice and no focus entry, in Always-on and in a hold.
  const other = harness();
  const branch = await other.say("switch to the main branch");
  const orion = await other.say("swap to Orion", { heldBeforeRelease: true, localHold: true });
  assert.equal(other.events.length, 0);
  assert.notEqual(other.entry(branch.key)?.rule, "focus");
  assert.notEqual(other.entry(orion.key)?.rule, "focus");
  assert.equal(other.cards.some(card => card.reason === "focus-notice"), false);

  // In a field, a focus carries its phrase; anything else after the verb is typed as dictation.
  const field = harness();
  field.focus("w1", "field-1");
  await field.say("Switch to Luna.", inField);
  assert.deepEqual(field.dictated, []);
  assert.equal(field.events[0]!.dictation?.text, "Switch to Luna.");
  const typed = harness();
  typed.focus("w1", "field-1");
  await typed.say("switch to the main branch", inField);
  await typed.say("Steve, switch to the other branch.", inField);
  assert.deepEqual(typed.dictated.map(d => d.text), ["switch to the main branch", "Steve, switch to the other branch."]);
  assert.equal(typed.events.length, 0);
});

test("the live preview of a phrase that could still be switch to or swap to is not typed", async () => {
  const h = harness();
  h.focus("w1", "field-1");
  h.router.speechStarted("cap-1", voiceHostTimeUs());
  const previews = ["Um,", "Um, switch", "Um, switch to", "Um, switch to Luna", "switch the", "swap two Steve", "switch the build to main"];
  for (const preview of previews) assert.equal(await h.router.probeDictationCapture("cap-1", () => true, preview), true);
  assert.deepEqual(h.dictated.map(d => d.text), ["Um,", "switch the", "switch the build to main"]);
  h.router.speechFinished("cap-1");
});

test("a typed practice focus never replaces a real agent's Focus which? card", async () => {
  const h = harness({ roster: [agent("Steve"), agent("Luna"), agent("Stevie"), agent("Echo")] });
  const { key } = await h.say("focus Steven");
  assert.equal(h.cards.at(-1)!.reason, "focus-unsure");
  const typed = { id: "typed:focus", text: "focus Echo", capturedAt: Date.now(), backend: "fluidaudio" as const, words: [] };
  assert.equal(await h.router.acceptTyped(typed, [agent("Echo")]), "accepted");
  assert.equal(h.events.at(-1)?.sessionId, "s:Echo", "the practice agent is focused");
  assert.equal(h.cards.findLast(card => card.id === key)?.state, "unsure", "the real Focus which? still asks");
});

test("a typed practice focus leaves a real agent's pending focus request alone, and replaces only a practice agent's", async () => {
  const practice = [agent("Echo"), agent("Pixel")];
  const h = harness({ roster: [agent("Steve"), agent("Luna"), ...practice] });
  const { key } = await h.say("focus Steve");
  const typed = (id: string, text: string) => ({ id: `typed:${id}`, text, capturedAt: Date.now(), backend: "fluidaudio" as const, words: [] });
  assert.equal(await h.router.acceptTyped(typed("echo", "focus Echo"), practice), "accepted");
  assert.equal(h.events.length, 2);
  assert.notEqual(h.entry(key).detail, "Replaced by a later focus");
  assert.equal(h.router.claimFocus(h.events[0]!.requestId), true, "Steve's window can still claim his focus");
  assert.equal(await h.router.acceptTyped(typed("pixel", "focus Pixel"), practice), "accepted");
  assert.equal(h.router.claimFocus(h.events[1]!.requestId), false, "the later practice focus replaced Echo's");
  assert.equal(h.router.claimFocus(h.events[2]!.requestId), true);
  assert.equal(h.router.completeFocus(h.events[0]!.requestId, "focused"), true, "Steve's focus still completes");
});
