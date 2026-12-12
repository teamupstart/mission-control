import assert from "node:assert/strict";
import test from "node:test";
import { createElement as h } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  NewResidentProfileSettingsSchema, RESIDENT_LOOP_OFF_NOTICE, RESIDENT_OPENING_TURN, ResidentProfileRevisionSchema,
  residentCadenceLabel, residentLaunchSummary, residentLoops, residentOpeningTurn, type ResidentRun, type ResidentRunSummary,
} from "../src/shared/residents.ts";
import { BUILTIN_RESIDENTS } from "../src/server/residents/builtin-residents.ts";
import { RESIDENT_LOOP_OFF_SECTION, composeResidentLaunch } from "../src/server/residents/launch.ts";
import { residentLoopActions, residentLoopPresentation } from "../src/web/residents/loop-presentation.ts";
import { ResidentLoopControls, ResidentLoopStatusLine } from "../src/web/residents/ResidentLoopControls.tsx";
import { ResidentModeChip } from "../src/web/residents/ResidentModeChip.tsx";
import { ResidentModeConfirm } from "../src/web/residents/ResidentModeConfirm.tsx";
import { RESIDENT_EDITOR_SECTIONS } from "../src/web/residents/editor-sections.tsx";
import { withOverlayHost } from "./helpers/overlay-host.ts";
import { blankResidentDraft, saveAndRestartResidentRuns } from "../src/web/residents/ResidentProfileEditor.tsx";
import type { ResidentSessionMark } from "../src/web/residents/marker.ts";

const revision = (loop: Record<string, unknown> = {}) =>
  ResidentProfileRevisionSchema.parse({ identity: { name: "Desk" }, persona: { personaId: "p" }, loop });

test("a stored revision without the switch loops; a new profile without one is on call", () => {
  assert.equal(revision().loop.enabled, true);
  assert.equal(residentLoops(revision().loop), true);
  assert.equal(residentLoops(revision({ enabled: false }).loop), false);
  const fresh = NewResidentProfileSettingsSchema.parse({ identity: { name: "Desk" }, persona: { personaId: "p" } });
  assert.equal(fresh.loop.enabled, false);
  assert.equal(NewResidentProfileSettingsSchema.parse({ identity: { name: "Desk" }, persona: { personaId: "p" }, loop: { enabled: true } }).loop.enabled, true);
  assert.equal(blankResidentDraft().loop.enabled, false, "the editor's blank profile starts on call");
});

test("Sidekick ships on call, while Agent Shepherd and Bug Fix Inspector keep looping", () => {
  const loopOf = (slug: string) => BUILTIN_RESIDENTS.find((builtin) => builtin.id === `builtin:${slug}`)!.settings.loop.enabled;
  assert.equal(loopOf("sidekick"), false);
  assert.equal(loopOf("agent-shepherd"), true);
  assert.equal(loopOf("bug-fix-inspector"), true);
});

function run(loop: Record<string, unknown>, schedule: Record<string, unknown> = {}): ResidentRun {
  const settings = ResidentProfileRevisionSchema.parse({ identity: { name: "Desk" }, persona: { personaId: "" }, instructions: { markdown: "Check in every hour." }, loop, schedule });
  return {
    id: "run", profileId: "profile", profileRevision: 1, taskId: "task", launchRequestId: "req", launchState: "launched", launchError: null,
    persona: null, runInstructions: "", settings, control: { authorizedAt: null, conversationId: null, cwd: null, episodeId: null },
    createdAt: 0, endedAt: null, workspaceDir: null, loopState: "waiting", iteration: 1, lastSeq: 1, nextWakeAt: null,
    consumedGeneration: null, pauseReason: null, wakeReason: null, runRequestedAt: null, executionSlot: "primary" as const, fallbackReason: null, usageExhaustedAt: null,
  };
}

test("an on-call launch is told its loop is off after its role, in its standing instructions and its opening turn, and never told active hours", () => {
  const none = { text: "", mechanism: "none" as const, sources: [] };
  const hours = { enabled: true, days: [1, 2, 3, 4, 5], start: "09:00", end: "17:00", timeZone: "UTC" };
  const off = composeResidentLaunch({ run: run({ enabled: false }, hours), agent: "claude", runtime: "sdk" }, none).standing.text;
  assert.ok(off.includes(RESIDENT_LOOP_OFF_SECTION));
  assert.ok(off.indexOf("### Loop off") > off.indexOf("Check in every hour."), "it overrides the role that comes before it");
  assert.ok(!off.includes("### Active hours"));
  const on = composeResidentLaunch({ run: run({}, hours), agent: "claude", runtime: "sdk" }, none).standing.text;
  assert.ok(!on.includes("### Loop off"));
  assert.ok(on.includes("### Active hours"));
  assert.equal(residentOpeningTurn({ enabled: true }), RESIDENT_OPENING_TURN);
  assert.equal(residentOpeningTurn({ enabled: false }), `${RESIDENT_OPENING_TURN} ${RESIDENT_LOOP_OFF_NOTICE}`);
});

function summary(enabled: boolean, overrides: Partial<ResidentRunSummary> = {}): ResidentRunSummary {
  return {
    id: "run", profileId: "profile", profileRevision: 1, taskId: "task", launchState: "launched", personaName: null,
    compaction: { betweenIterations: true, nativeBackstop: false },
    settings: { ...revision({ enabled }), schedule: { ...revision().schedule, timeZone: "UTC" } },
    loopState: "waiting", iteration: 3, lastSeq: 3, nextWakeAt: null, consumedGeneration: 1, pauseReason: null, wakeReason: null,
    runRequestedAt: null, createdAt: 0, ...overrides,
  } as ResidentRunSummary;
}
const mark = (loop: ResidentRunSummary): ResidentSessionMark => ({
  runId: "run", taskId: "task", profileId: "profile", name: "Desk", personaName: null, colorId: "cyan", label: "DE", pin: true,
  revision: 1, changedTo: null, controlOtherSessions: false, loop,
});

test("an on-call run reads standing by, with no iteration, next wake or run controls, and offers Talk to it", () => {
  const idle = residentLoopPresentation(summary(false), null, 0);
  assert.equal(idle.label, "standing by");
  assert.equal(idle.tone, "standing-by");
  assert.equal(idle.iteration, null);
  assert.equal(idle.next, null);
  assert.equal(idle.summary, "standing by");
  assert.equal(residentLoopPresentation(summary(false, { loopState: "working" }), null, 0).label, "working");
  assert.equal(residentLoopPresentation(summary(false, { wakeReason: "Compaction failed: x" }), null, 0).summary, "standing by · Compaction failed: x");
  assert.deepEqual(residentLoopActions(mark(summary(false))), []);
  assert.deepEqual(residentLoopActions(mark(summary(true))).map(({ label }) => label), ["Pause", "Run now"]);
  const tags = renderToStaticMarkup(h(ResidentLoopStatusLine, { loop: summary(false), tags: true }));
  assert.match(tags, /is-standing-by">standing by</);
  assert.doesNotMatch(tags, /iteration/);
  const controls = renderToStaticMarkup(h(ResidentLoopControls, { mark: mark(summary(false)), sessionId: "s" }));
  assert.match(controls, />Talk to it</);
  assert.doesNotMatch(controls, /Run now|Pause/);
  assert.doesNotMatch(renderToStaticMarkup(h(ResidentLoopControls, { mark: mark(summary(true)), sessionId: "s" })), /Talk to it/);
});

test("the mode chip, the launch summary and the editor's Mode card name the mode", () => {
  assert.match(renderToStaticMarkup(h(ResidentModeChip, { loop: { enabled: false } })), /is-on-call[^>]*>on call</);
  assert.match(renderToStaticMarkup(h(ResidentModeChip, { loop: {} })), /is-loop[^>]*>loop</);
  assert.match(residentLaunchSummary(revision({ enabled: false }), null, "Claude Code"), /on call: acts only when you message it/);
  assert.match(residentLaunchSummary(revision(), null, "Claude Code"), /loop every 5m/);
  const mode = RESIDENT_EDITOR_SECTIONS.find((section) => section.id === "mode")!;
  const html = renderToStaticMarkup(h(mode.Body, { draft: revision({ enabled: false }), update: () => {}, changeHarness: () => {}, personas: [], disabled: false }));
  assert.match(html, /Keeps working on a loop/);
  assert.match(html, /Wakes only when I talk to it/);
  assert.match(html, /told at launch that its loop is off/);
  const loopSection = RESIDENT_EDITOR_SECTIONS.find((section) => section.id === "loop")!;
  assert.equal(typeof loopSection.title === "function" && loopSection.title(revision({ enabled: false })), "Compaction");
  assert.equal(RESIDENT_EDITOR_SECTIONS.find((section) => section.id === "schedule")!.hidden?.(revision({ enabled: false })), true);
  const onCall = renderToStaticMarkup(h(loopSection.Body, { draft: revision({ enabled: false }), update: () => {}, changeHarness: () => {}, personas: [], disabled: false }));
  assert.doesNotMatch(onCall, /Loop prompt|Wake cadence|Spend per 24 hours/);
  assert.match(onCall, /Compact at context/);
});

test("the mode confirmation offers to restart live runs, and says a save alone applies at the next launch", () => {
  const withRuns = renderToStaticMarkup(withOverlayHost(h(ResidentModeConfirm, { name: "Desk", loops: true, cadence: "5m", liveRuns: 2, onSave: () => {}, onSaveAndRestart: () => {}, onClose: () => {} })));
  assert.match(withRuns, /Switch Desk to a loop\?/);
  assert.match(withRuns, /Save and restart 2 runs/);
  assert.match(withRuns, /Save only/);
  const none = renderToStaticMarkup(withOverlayHost(h(ResidentModeConfirm, { name: "Desk", loops: false, cadence: "5m", liveRuns: 0, onSave: () => {}, onSaveAndRestart: () => {}, onClose: () => {} })));
  assert.match(none, /Save Desk as on call\?/);
  assert.match(none, /applies at the next launch/);
  assert.doesNotMatch(none, /restart/i);
});

test("one cadence rule names a cadence in its largest whole unit, short for summaries and long for the editor", () => {
  const cases: Array<[number, string, string]> = [
    [300, "5m", "5 minutes"], [60, "1m", "minute"], [3600, "1h", "hour"], [7200, "2h", "2 hours"],
    [2700, "45m", "45 minutes"], [90, "90s", "90 seconds"], [1, "1s", "second"],
  ];
  for (const [seconds, short, long] of cases) {
    assert.equal(residentCadenceLabel(seconds), short, `${seconds}s short`);
    assert.equal(residentCadenceLabel(seconds, "long"), long, `${seconds}s long`);
  }
});

test("on call, a hidden loop field that would block Save stays shown, marked invalid, until it is corrected", () => {
  const loopSection = RESIDENT_EDITOR_SECTIONS.find((section) => section.id === "loop")!;
  const render = (loop: Record<string, unknown>) => {
    const draft = revision({ enabled: false });
    return renderToStaticMarkup(h(loopSection.Body, { draft: { ...draft, loop: { ...draft.loop, ...loop } }, update: () => {}, changeHarness: () => {}, personas: [], disabled: false }));
  };
  const emptyPrompt = render({ prompt: "  " });
  assert.match(emptyPrompt, /Loop prompt/);
  assert.match(emptyPrompt, /<textarea[^>]*aria-invalid="true"/);
  assert.doesNotMatch(emptyPrompt, /Wake cadence|Spend per 24 hours/, "valid loop fields stay hidden");
  const outOfOrder = render({ minDelaySeconds: 600, maxDelaySeconds: 60 });
  assert.match(outOfOrder, /Minimum requested delay/);
  assert.match(outOfOrder, /Maximum requested delay/);
  assert.doesNotMatch(outOfOrder, /Loop prompt/);
  assert.doesNotMatch(render({}), /Loop prompt|requested delay/, "nothing extra once it is valid");
});

test("Save and restart arms every replacement within the click, before the save is awaited, and names the revision the save writes", async () => {
  const events: string[] = [];
  let finishSave: (value: { id: string; revision: number }) => void = () => {};
  const pending = saveAndRestartResidentRuns({
    profile: { id: "desk", revision: 3 },
    runs: [{ id: "r1", taskId: "t1" }, { id: "r2", taskId: "t2" }],
    save: () => { events.push("save"); return new Promise((resolve) => { finishSave = resolve; }); },
    authorize: (input) => { events.push(`authorize ${input.requestId} ${input.profileId}@${input.revision}`); return true; },
    canAuthorize: true,
    restart: async (runId, revision) => { events.push(`restart ${runId}@${revision}`); },
  });
  // Synchronously, still inside the click: both armed for revision 4, then the save started.
  assert.deepEqual(events, ["authorize resident-restart:r1 desk@4", "authorize resident-restart:r2 desk@4", "save"]);
  finishSave({ id: "desk", revision: 4 });
  assert.deepEqual(await pending, { kind: "restarted", runs: [{ id: "r1", taskId: "t1" }, { id: "r2", taskId: "t2" }] });
  assert.deepEqual(events.slice(3), ["restart r1@4", "restart r2@4"], "each restart is bound to the revision this save wrote");
});

test("Save and restart never restarts on authority the click no longer holds", async () => {
  const never = async () => { throw new Error("restarted without authority"); };
  const base = { profile: { id: "desk", revision: 3 }, runs: [{ id: "r1", taskId: "t1" }] };
  // A save that lands on another revision.
  assert.equal((await saveAndRestartResidentRuns({ ...base, save: async () => ({ id: "desk", revision: 5 }),
    authorize: () => true, canAuthorize: true, restart: never })).kind, "failed");
  // An unsaved draft.
  assert.deepEqual(await saveAndRestartResidentRuns({ ...base, save: async () => null,
    authorize: () => true, canAuthorize: true, restart: never }), { kind: "not-saved" });
  // The shell refused to arm (an earlier grant for this run is still pending): saved, nothing restarted.
  const refused = await saveAndRestartResidentRuns({ ...base, save: async () => ({ id: "desk", revision: 4 }),
    authorize: () => false, canAuthorize: true, restart: never });
  assert.equal(refused.kind, "failed");
  assert.match(refused.kind === "failed" ? refused.message : "", /could not authorize every restart/);
  // A save slower than the click's lifetime allows: the restart is not sent on an expiring grant.
  let clock = 0;
  const slow = await saveAndRestartResidentRuns({ ...base, now: () => clock,
    save: async () => { clock += 13_000; return { id: "desk", revision: 4 }; },
    authorize: () => true, canAuthorize: true, restart: never });
  assert.match(slow.kind === "failed" ? slow.message : "", /took too long/);
  // In a browser there is no click authority to hold: the restarts go ahead, bound to the revision.
  const sent: string[] = [];
  const browser = await saveAndRestartResidentRuns({ ...base, now: () => clock,
    save: async () => { clock += 60_000; return { id: "desk", revision: 4 }; },
    authorize: () => false, canAuthorize: false, restart: async (id, revision) => { sent.push(`${id}@${revision}`); } });
  assert.equal(browser.kind, "restarted");
  assert.deepEqual(sent, ["r1@4"]);
});
