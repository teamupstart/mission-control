import assert from "node:assert/strict";
import test from "node:test";
import { currentFocusActions, runVoiceFocus, voiceFocusQueue, voiceFocusAfter, voiceFocusBefore, voiceFocusKeepsPhrase, type VoiceFocusActions, type VoiceFocusAppActions,
  type VoiceFocusEvent, type VoiceFocusOutcome } from "../src/web/lib/voice-focus.ts";
import { requestComposerFocus, takeComposerFocus } from "../src/web/lib/composer-focus.ts";
import { COMPOSER_UNAVAILABLE_TEXT, composerUnavailableSentence } from "../src/shared/pane.ts";

const runnable = { canMessage: true, blockReason: null };

test("before moving: an open dialog, a missing session and a box that cannot take a message refuse", () => {
  assert.deepEqual(voiceFocusBefore({ overlayOpen: true, session: runnable }), { result: "dialog-open" });
  assert.deepEqual(voiceFocusBefore({ overlayOpen: false, session: null }), { result: "unavailable" });
  assert.deepEqual(voiceFocusBefore({ overlayOpen: false, session: { canMessage: false, blockReason: "A pipeline drives this session." } }),
    { result: "box-unavailable", reason: "A pipeline drives this session." });
  assert.equal(voiceFocusBefore({ overlayOpen: false, session: runnable }), null);
});

test("after moving: the box's report and whether the page is in front", () => {
  assert.deepEqual(voiceFocusAfter({ result: "focused" }, true), { result: "focused" });
  assert.deepEqual(voiceFocusAfter({ result: "focused" }, false), { result: "background" });
  assert.deepEqual(voiceFocusAfter({ result: "box-unavailable", reason: "Waiting on a menu." }, true), { result: "box-unavailable", reason: "Waiting on a menu." });
  assert.deepEqual(voiceFocusAfter(null, true), { result: "unavailable" });
  assert.equal(voiceFocusKeepsPhrase({ result: "focused" }), false);
  assert.equal(voiceFocusKeepsPhrase({ result: "background" }), false);
  for (const result of ["dialog-open", "stayed", "box-unavailable", "unavailable"] as const) assert.equal(voiceFocusKeepsPhrase({ result }), true);
});

const event = (extra: Partial<VoiceFocusEvent> = {}): VoiceFocusEvent => ({ type: "voice_focus_session", windowId: "w1", requestId: "r1",
  sessionId: "s1", resident: false, activate: false, ...extra });
const phrase = { capture: "c1", target: "t1", text: "Focus Luna." };

function fake(options: { claim?: boolean | "unknown" | (boolean | "unknown")[]; overlay?: boolean; session?: VoiceFocusActions["session"]; allowed?: boolean;
  composer?: Awaited<ReturnType<VoiceFocusActions["focusComposer"]>>; front?: boolean; frontAfterReveal?: boolean } = {}) {
  const calls: string[] = [];
  const completed: VoiceFocusOutcome[] = [];
  const actions: VoiceFocusActions = {
    overlayOpen: () => options.overlay ?? false,
    session: options.session ?? (() => runnable),
    navigateToFleet: () => { calls.push("navigate"); return options.allowed ?? true; },
    open: (id, resident) => calls.push(`open:${id}:${resident}`),
    focusComposer: async id => { calls.push(`composer:${id}`); return options.composer === undefined ? { result: "focused" } : options.composer; },
    reveal: activate => calls.push(`reveal:${activate}`),
    pageInFront: () => options.front ?? true,
    frontAfterReveal: async () => { calls.push("await-front"); return options.frontAfterReveal ?? true; },
    retract: d => calls.push(`retract:${d.capture}`),
    typeBack: d => calls.push(`type:${d.text}`),
    receipt: async (_id, stage, outcome) => {
      calls.push(stage);
      if (outcome) completed.push(outcome);
      if (stage === "complete") return true;
      const claim = options.claim ?? true;
      return Array.isArray(claim) ? claim.shift() ?? "unknown" : claim;
    },
  };
  return { actions, calls, completed };
}

test("a claimed request opens the session, focuses its box and completes with the result", async () => {
  const f = fake();
  assert.deepEqual(await runVoiceFocus(event({ resident: true }), f.actions), { result: "focused" });
  assert.deepEqual(f.calls, ["claim", "navigate", "open:s1:true", "composer:s1", "complete"]);
});

test("only activate raises the app", async () => {
  const f = fake();
  await runVoiceFocus(event({ activate: true }), f.actions);
  assert.ok(f.calls.includes("reveal:true"));
  const g = fake();
  await runVoiceFocus(event(), g.actions);
  assert.ok(!g.calls.some(call => call.startsWith("reveal")));
});

test("with Bring Mission Control forward, the window waits for the reveal before deciding it is in the background", async () => {
  // Sampled the moment the box reports, the other app can still be in front: the reveal is asynchronous.
  const raised = fake({ front: false, frontAfterReveal: true });
  assert.deepEqual(await runVoiceFocus(event({ activate: true }), raised.actions), { result: "focused" });
  assert.deepEqual(raised.calls, ["claim", "reveal:true", "navigate", "open:s1:false", "composer:s1", "await-front", "complete"]);
  // A reveal that never comes in front, such as one the OS refused, still reports background.
  const refused = fake({ front: false, frontAfterReveal: false });
  assert.deepEqual(await runVoiceFocus(event({ activate: true }), refused.actions), { result: "background" });
  // Without activate nothing waits: the page is sampled as it is.
  const behind = fake({ front: false });
  assert.deepEqual(await runVoiceFocus(event(), behind.actions), { result: "background" });
  assert.ok(!behind.calls.includes("await-front"));
  // A box that could not take the caret does not wait for the window either.
  const disabled = fake({ composer: { result: "box-unavailable", reason: "Waiting on a menu." } });
  await runVoiceFocus(event({ activate: true }), disabled.actions);
  assert.ok(!disabled.calls.includes("await-front"));
});

test("a box's unavailable reason is the composer's own text, as one sentence", () => {
  assert.equal(composerUnavailableSentence("no-pane"), COMPOSER_UNAVAILABLE_TEXT["no-pane"] + ".");
  assert.equal(composerUnavailableSentence("pipeline"), "A pipeline drives this session.");
  assert.equal(composerUnavailableSentence("menu"), "Waiting on a menu.");
  assert.deepEqual(voiceFocusBefore({ overlayOpen: false, session: { canMessage: false, blockReason: null } }),
    { result: "box-unavailable", reason: composerUnavailableSentence("no-pane") });
});

test("a claim whose answer was lost is asked again, and an unanswerable one types the phrase back here", async () => {
  const retried = fake({ claim: ["unknown", true] });
  assert.deepEqual(await runVoiceFocus(event({ dictation: phrase }), retried.actions), { result: "focused" });
  assert.deepEqual(retried.calls.slice(0, 3), ["claim", "claim", "retract:c1"]);
  const lost = fake({ claim: ["unknown", "unknown", "unknown"] });
  assert.equal(await runVoiceFocus(event({ dictation: phrase }), lost.actions), null);
  // Three attempts, then the phrase is typed back: if the daemon never saw the claim it types it
  // back too, and the editor applies a phrase's final once.
  assert.deepEqual(lost.calls, ["claim", "claim", "claim", "type:Focus Luna."]);
  // The lost answer may have been a claim the daemon took before a newer focus replaced the request:
  // the daemon then leaves the phrase to this window, so the window types it back.
  const refusedAfterRetry = fake({ claim: ["unknown", false] });
  assert.equal(await runVoiceFocus(event({ dictation: phrase }), refusedAfterRetry.actions), null);
  assert.deepEqual(refusedAfterRetry.calls, ["claim", "claim", "type:Focus Luna."]);
  // A plain refusal, with every answer heard, is the daemon's: it kept the phrase and typed it back.
  const refused = fake({ claim: false });
  assert.equal(await runVoiceFocus(event({ dictation: phrase }), refused.actions), null);
  assert.deepEqual(refused.calls, ["claim"]);
});

test("App's steps are read when they run, not when the event arrived", () => {
  let app: VoiceFocusAppActions = { overlayOpen: () => false, session: () => runnable, navigateToFleet: () => true, open() {}, reveal() {} };
  const live = currentFocusActions(() => app);
  assert.equal(live.overlayOpen(), false);
  // A dialog opened while the claim was in flight: App re-rendered with new steps.
  app = { ...app, overlayOpen: () => true, session: () => null };
  assert.equal(live.overlayOpen(), true);
  assert.equal(live.session("s1"), null);
  assert.deepEqual(voiceFocusBefore({ overlayOpen: live.overlayOpen(), session: live.session("s1") }), { result: "dialog-open" });
});

test("a refused claim does nothing, not even with the phrase", async () => {
  const f = fake({ claim: false });
  assert.equal(await runVoiceFocus(event({ dictation: phrase }), f.actions), null);
  assert.deepEqual(f.calls, ["claim"]);
});

test("a phrase is retracted when the caret moves, and typed back into its field when it cannot", async () => {
  const moved = fake();
  await runVoiceFocus(event({ dictation: phrase }), moved.actions);
  assert.deepEqual(moved.calls, ["claim", "retract:c1", "navigate", "open:s1:false", "composer:s1", "complete"]);

  const background = fake({ front: false });
  assert.deepEqual(await runVoiceFocus(event({ dictation: phrase }), background.actions), { result: "background" });
  assert.ok(!background.calls.some(call => call.startsWith("type:")));

  const dialog = fake({ overlay: true });
  assert.deepEqual(await runVoiceFocus(event({ dictation: phrase }), dialog.actions), { result: "dialog-open" });
  assert.deepEqual(dialog.calls, ["claim", "type:Focus Luna.", "complete"], "nothing moved: the words land where they were said");

  const missing = fake({ session: () => null });
  assert.deepEqual(await runVoiceFocus(event({ dictation: phrase }), missing.actions), { result: "unavailable" });
  assert.deepEqual(missing.calls, ["claim", "type:Focus Luna.", "complete"]);

  const stayed = fake({ allowed: false });
  assert.deepEqual(await runVoiceFocus(event({ dictation: phrase }), stayed.actions), { result: "stayed" });
  assert.deepEqual(stayed.calls, ["claim", "retract:c1", "navigate", "type:Focus Luna.", "complete"]);

  const disabled = fake({ composer: { result: "box-unavailable", reason: "Waiting on a menu." } });
  assert.deepEqual(await runVoiceFocus(event({ dictation: phrase }), disabled.actions), { result: "box-unavailable", reason: "Waiting on a menu." });
  assert.ok(disabled.calls.includes("type:Focus Luna."));
});

test("a newer request for the window waits until the older one's phrase is settled", async () => {
  const order: string[] = [];
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const first = fake();
  first.actions.focusComposer = async () => { await gate; return { result: "box-unavailable", reason: "Waiting on a menu." }; };
  first.actions.typeBack = d => order.push("first typed " + d.text);
  const second = fake();
  second.actions.receipt = async (_id, stage) => { if (stage === "claim") order.push("second claimed"); return true; };
  // The production queue the hook runs each window's requests through.
  const actionsFor = new Map([["r1", first.actions], ["r2", second.actions]]);
  const queue = voiceFocusQueue(request => runVoiceFocus(request, actionsFor.get(request.requestId)!));
  void queue.push(event({ dictation: phrase }));
  const done = queue.push(event({ requestId: "r2" }));
  await new Promise(resolve => setTimeout(resolve, 5));
  assert.deepEqual(order, []);
  release();
  await done;
  assert.deepEqual(order, ["first typed Focus Luna.", "second claimed"]);
});

test("a slow completion acknowledgement does not hold the next request behind it", async () => {
  const order: string[] = [];
  const first = fake();
  // The completion POST hangs, as one can for its whole timeout under load.
  first.actions.receipt = async (_id, stage) => {
    if (stage === "claim") return true;
    order.push("first completing");
    return new Promise<boolean>(() => {});
  };
  const second = fake();
  second.actions.receipt = async (_id, stage) => { order.push("second " + stage); return true; };
  const actionsFor = new Map([["r1", first.actions], ["r2", second.actions]]);
  const queue = voiceFocusQueue(request => runVoiceFocus(request, actionsFor.get(request.requestId)!));
  void queue.push(event());
  await queue.push(event({ requestId: "r2" }));
  assert.deepEqual(order, ["first completing", "second claim", "second complete"]);
});

test("the queue keeps going past a request that throws, and runs nothing once stopped", async t => {
  t.mock.method(console, "warn", () => {});
  const ran: string[] = [];
  const queue = voiceFocusQueue(async request => {
    ran.push(request.requestId);
    if (request.requestId === "bad") throw new Error("boom");
  });
  void queue.push(event({ requestId: "bad" }));
  await queue.push(event({ requestId: "next" }));
  assert.deepEqual(ran, ["bad", "next"]);
  queue.stop();
  await queue.push(event({ requestId: "late" }));
  assert.deepEqual(ran, ["bad", "next"], "a window that left voice runs nothing more");
});

test("a composer focus request carries its report to the view that takes it", () => {
  const reports: string[] = [];
  requestComposerFocus("s9", 1_000, outcome => reports.push(outcome.result));
  const taken = takeComposerFocus("s9", 1_500);
  assert.equal(typeof taken, "function");
  if (typeof taken === "function") taken({ result: "focused" });
  assert.deepEqual(reports, ["focused"]);
  requestComposerFocus("s9", 1_000);
  assert.equal(takeComposerFocus("s9", 1_500), true, "a caller without a report is unchanged");
});
