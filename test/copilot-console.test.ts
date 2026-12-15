import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import {
  COPILOT_CONSOLE_DEFAULTS,
  COPILOT_GREETING,
  COPILOT_STARTERS,
  copilotPrivacyNote,
  type CopilotConsoleConfig,
} from "../src/shared/copilot-console.ts";
import { COPILOT_SHOW_NOT_FOUND, type CopilotShowOutcome } from "../src/shared/copilot-show.ts";
import { FEATURE_FLAGS_DEFAULTS } from "../src/shared/feature-flags.ts";
import { UiConfigPatchSchema, UiConfigSchema } from "../src/shared/protocol.ts";
import { ACTIONS } from "../src/shared/keyboard-settings.ts";
import {
  COPILOT_SESSION_INITIAL,
  copilotLayoutReducer,
  copilotSessionReducer,
  effectiveCopilotLayout,
} from "../src/web/copilot/store.ts";
import { copilotRouteResolves, runCopilotShow, type CopilotShowDeps, type CopilotShowEvent } from "../src/web/copilot/show.ts";
import { COPILOT_PAGE_TARGETS } from "../src/shared/copilot-show.ts";
import { CopilotMemoryView } from "../src/web/copilot/CopilotMemory.tsx";
import {
  CopilotGreeting,
  copilotAskNotRunning,
  copilotMentionsSidekick,
  copilotModelChip,
  copilotSendFailed,
  lastReplyText,
  copilotSpendLabel,
  humanTurn,
  transcriptShowsConversation,
} from "../src/web/copilot/CopilotConsole.tsx";
import { missionRouteHash, parseMissionRoute } from "../src/web/workflows/useWorkflowRoute.ts";
import { searchPalette, type PaletteStores } from "../src/web/lib/palette-index.ts";
import { runVoiceFocus, type VoiceFocusActions, type VoiceFocusEvent } from "../src/web/lib/voice-focus.ts";

const base: CopilotConsoleConfig = { ...COPILOT_CONSOLE_DEFAULTS };

test("the UI config carries the console's layout, with defaults an older config parses to", () => {
  assert.deepEqual(UiConfigSchema.parse({}).copilot, {
    dock: "bottom", size: "half", open: false, leftWidth: 380, heightPercent: null,
  });
  // A damaged field falls back alone; the rest of the record survives.
  const parsed = UiConfigSchema.parse({ copilot: { dock: "top", size: "tall", open: true, leftWidth: 9_999 } }).copilot;
  assert.equal(parsed.dock, "bottom");
  assert.equal(parsed.size, "tall");
  assert.equal(parsed.open, true);
  assert.equal(parsed.leftWidth, 600);
  // A patch writes the whole record, and a malformed one is refused.
  assert.ok(UiConfigPatchSchema.safeParse({ copilot: { ...base, open: true } }).success);
  assert.equal(UiConfigPatchSchema.safeParse({ copilot: { ...base, size: "huge" } }).success, false);
});

test("Shift+C is a rebindable global action behind the Copilot flag", () => {
  const action = ACTIONS.find((entry) => entry.id === "copilotConsole");
  assert.ok(action);
  assert.equal(action.defaultBinding, "shift+c");
  assert.equal(action.featureFlag, "copilot");
});

test("the layout reducer: open, size, dock, drag and arrow-key steps", () => {
  assert.equal(copilotLayoutReducer(base, { type: "open" }).open, true);
  assert.equal(copilotLayoutReducer({ ...base, open: true }, { type: "toggle" }).open, false);
  const dragged = copilotLayoutReducer(base, { type: "height", percent: 70.4 });
  assert.deepEqual([dragged.size, dragged.heightPercent], ["tall", 70]);
  // A size button drops a dragged height.
  assert.equal(copilotLayoutReducer(dragged, { type: "size", size: "half" }).heightPercent, null);
  // Dragged below the smallest share folds to Peek; above the largest clamps.
  assert.equal(copilotLayoutReducer(base, { type: "height", percent: 12 }).size, "peek");
  assert.equal(copilotLayoutReducer(base, { type: "height", percent: 99 }).heightPercent, 85);
  // Arrow keys: 5% steps from Half's 40%, and up from Peek opens at 20%.
  assert.equal(copilotLayoutReducer(base, { type: "nudge", direction: 1 }).heightPercent, 45);
  assert.equal(copilotLayoutReducer(base, { type: "nudge", direction: -1 }).heightPercent, 35);
  const peek = { ...base, size: "peek" as const };
  assert.deepEqual(copilotLayoutReducer(peek, { type: "nudge", direction: 1 }), { ...peek, size: "half", heightPercent: 20 });
  assert.equal(copilotLayoutReducer(peek, { type: "nudge", direction: -1 }), peek);
  // The left dock steps 20px and clamps to 300..600.
  const left = { ...base, dock: "left" as const };
  assert.equal(copilotLayoutReducer(left, { type: "nudge", direction: 1 }).leftWidth, 400);
  assert.equal(copilotLayoutReducer(left, { type: "left-width", width: 120 }).leftWidth, 300);
  assert.equal(copilotLayoutReducer(left, { type: "left-width", width: 900 }).leftWidth, 600);
});

test("narrow windows: the left dock falls back below 900px, and below 760px the sheet has no Half", () => {
  const left = { ...base, dock: "left" as const };
  assert.equal(effectiveCopilotLayout(left, 1200).dock, "left");
  assert.equal(effectiveCopilotLayout(left, 899).dock, "bottom");
  const sheet = effectiveCopilotLayout(base, 700);
  assert.deepEqual([sheet.sheet, sheet.size, sheet.heightPercent], [true, "tall", 85]);
  assert.equal(effectiveCopilotLayout({ ...base, size: "peek" }, 700).size, "peek");
  assert.equal(effectiveCopilotLayout({ ...base, heightPercent: 55 }, 1200).heightPercent, 55);
});

test("unread replies count only while the console is closed, and opening reads them", () => {
  let state = copilotSessionReducer(COPILOT_SESSION_INITIAL, { type: "reply-finished", open: false });
  state = copilotSessionReducer(state, { type: "reply-finished", open: false });
  assert.equal(state.unread, 2);
  assert.equal(copilotSessionReducer(state, { type: "reply-finished", open: true }).unread, 2);
  assert.equal(copilotSessionReducer(state, { type: "read" }).unread, 0);
  assert.equal(state.pendingTip, null);
});

test("a settings anchor route parses, round-trips, and drops an anchor from another category", () => {
  const route = parseMissionRoute("#/settings/voice?anchor=voice%2Fmode");
  assert.deepEqual(route, { page: "settings", category: "voice", anchor: "voice/mode" });
  assert.equal(missionRouteHash(route), "#/settings/voice?anchor=voice%2Fmode");
  assert.deepEqual(parseMissionRoute("#/settings/voice?anchor=trust%2Fmatrix"), { page: "settings", category: "voice" });
  assert.equal(missionRouteHash({ page: "settings", category: "voice" }), "#/settings/voice");
});

test("the palette offers Ask Copilot for a typed query only while Copilot is on", () => {
  const stores = {
    workflows: [], runs: [], ensembles: [], personas: [], sessionActions: [], schedules: [],
    sessionNames: new Map(), residents: [], settingsBindings: new Map(), featureFlags: FEATURE_FLAGS_DEFAULTS,
  } satisfies PaletteStores;
  const ask = (copilot: boolean, query: string) =>
    searchPalette(query, { ...stores, copilot }).rows.find((row) => row.kind === "copilot-ask");
  const row = ask(true, "  how do I dispatch?  ");
  assert.equal(row?.title, "Ask Copilot: how do I dispatch?");
  assert.deepEqual(row?.target, { kind: "ask-copilot", query: "how do I dispatch?" });
  assert.equal(ask(false, "how do I dispatch?"), undefined);
  assert.equal(ask(true, ""), undefined);
});

test("a voice focus on Copilot opens the console where it is, without moving to the fleet", async () => {
  const calls: string[] = [];
  const actions: VoiceFocusActions = {
    overlayOpen: () => false,
    session: () => ({ canMessage: true, blockReason: null }),
    navigateToFleet: () => { calls.push("navigate"); return true; },
    open: () => calls.push("open"),
    isCopilot: (id) => id === "copilot",
    openCopilot: () => calls.push("console"),
    focusComposer: async (id) => { calls.push(`composer:${id}`); return { result: "focused" }; },
    reveal: () => {},
    pageInFront: () => true,
    frontAfterReveal: async () => true,
    retract: () => {},
    typeBack: () => {},
    receipt: async () => true,
  };
  const event = (sessionId: string): VoiceFocusEvent => ({
    type: "voice_focus_session", windowId: "w", requestId: "r", sessionId, resident: true, activate: false,
  });
  assert.deepEqual(await runVoiceFocus(event("copilot"), actions), { result: "focused" });
  assert.deepEqual(calls, ["console", "composer:copilot"]);
  calls.length = 0;
  await runVoiceFocus(event("luna"), actions);
  assert.deepEqual(calls, ["navigate", "open", "composer:luna"]);
});

test("the first-run greeting is static: the greeting, the privacy line and three starters", () => {
  // createElement, not JSX: the runner's glob matches only .test.ts.
  const note = copilotPrivacyNote({ dailyWake: true, spendCapUsd: 10 });
  const html = renderToStaticMarkup(createElement(CopilotGreeting, { disabled: false, note, onSend: () => {} }));
  assert.ok(html.includes(COPILOT_GREETING.replace("'", "&#x27;")));
  assert.ok(html.includes(note.replace(/'/g, "&#x27;")));
  for (const starter of COPILOT_STARTERS) assert.ok(html.includes(starter), starter);
  assert.equal(COPILOT_STARTERS.length, 3);
  assert.match(html, /aria-label="Message Copilot"/);
});

test("the privacy note states the run's own cap and wake, and no cadence it cannot vouch for", () => {
  const reads = "Copilot reads Mission Control's own records, never the content of your sessions.";
  assert.equal(copilotPrivacyNote({ dailyWake: true, spendCapUsd: 10 }),
    `${reads} It starts with Mission Control and checks in once a day, within a $10 cap per rolling 24 hours.`);
  assert.equal(copilotPrivacyNote({ dailyWake: true, spendCapUsd: 2.5 }),
    `${reads} It starts with Mission Control and checks in once a day, within a $2.50 cap per rolling 24 hours.`);
  assert.equal(copilotPrivacyNote({ dailyWake: true, spendCapUsd: null }), `${reads} It starts with Mission Control and checks in once a day.`);
  assert.equal(copilotPrivacyNote({ dailyWake: false, spendCapUsd: 10 }), `${reads} It starts with Mission Control, then waits for you.`);
  assert.equal(copilotPrivacyNote({ dailyWake: null, spendCapUsd: 10 }), `${reads} It starts with Mission Control.`);
});

test("only a person's own message ends the first run", () => {
  assert.equal(humanTurn({ role: "user", text: "What can you do?" }), true);
  assert.equal(humanTurn({ role: "user", text: "Begin your standing task." }), false);
  assert.equal(humanTurn({ role: "user", text: "[mission-resident:run-1:2]\nwake" }), false);
  assert.equal(humanTurn({ role: "user", text: "From Foreman", origin: "foreman" }), false);
  assert.equal(humanTurn({ role: "assistant", text: "Hello" }), false);
});

test("the spend chip reads spent of cap", () => {
  assert.equal(copilotSpendLabel(0.84, 10), "$0.84 of $10.00");
  assert.equal(copilotSpendLabel(null, 10), "$0.00 of $10.00");
  assert.equal(copilotSpendLabel(1.5, null), "$1.50");
  assert.equal(copilotSpendLabel(undefined, null), null);
});

function showDeps(overrides: Partial<CopilotShowDeps> = {}) {
  const calls: string[] = [];
  const reports: CopilotShowOutcome[] = [];
  const deps: CopilotShowDeps = {
    openConsole: () => calls.push("console"),
    notice: (text) => calls.push(`notice:${text}`),
    navigate: (hash) => { calls.push(`navigate:${hash}`); return true; },
    openSettingsAnchor: (category, anchor) => calls.push(`settings:${category}:${anchor}`),
    startTour: (tour) => { calls.push(`tour:${tour}`); return true; },
    tourTarget: (id) => ({ id } as unknown as HTMLElement),
    highlight: (_element, label) => calls.push(`highlight:${label}`),
    waitFor: async (find) => find(),
    report: (_id, outcome) => reports.push(outcome),
    ...overrides,
  };
  return { deps, calls, reports };
}
const show = (fields: Partial<CopilotShowEvent>): CopilotShowEvent => ({
  type: "copilot_show", requestId: "q", route: null, target: null, tour: null, unknown: false, ...fields,
});

test("copilot_show in the window: navigate, point, start a tour, or say it found nothing", async () => {
  const page = showDeps();
  assert.equal(await runCopilotShow(show({ target: "dispatch-button" }), page.deps), "shown");
  assert.deepEqual(page.calls, ["console", "notice:null", "navigate:#/fleet", "highlight:the Dispatch button"]);
  assert.deepEqual(page.reports, ["shown"]);

  const route = showDeps();
  assert.equal(await runCopilotShow(show({ route: "#/library" }), route.deps), "navigated");

  const tour = showDeps();
  assert.equal(await runCopilotShow(show({ tour: "library" }), tour.deps), "tour_started");
  assert.ok(tour.calls.includes("tour:library"));

  const unmounted = showDeps({ tourTarget: () => null });
  assert.equal(await runCopilotShow(show({ target: "board" }), unmounted.deps), "not_found");
  assert.ok(unmounted.calls.includes(`notice:${COPILOT_SHOW_NOT_FOUND}`));
  assert.deepEqual(unmounted.reports, ["not_found"]);

  // An id the daemon already refused is shown as not found and never reported again.
  const unknown = showDeps();
  assert.equal(await runCopilotShow(show({ target: "nowhere", unknown: true }), unknown.deps), "not_found");
  assert.deepEqual(unknown.reports, []);
  assert.ok(unknown.calls.includes(`notice:${COPILOT_SHOW_NOT_FOUND}`));
});

test("a long conversation whose human turns left the transcript window still counts as conversed", () => {
  const opening = { role: "user" as const, text: "[mission-resident:opening] Begin your standing task." };
  const reply = { role: "assistant" as const, text: "Ready." };
  assert.equal(transcriptShowsConversation(null), false);
  assert.equal(transcriptShowsConversation({ messages: [opening, reply], truncated: false }), false);
  assert.equal(transcriptShowsConversation({ messages: [opening, reply, { role: "user", text: "Hi" }, reply] }), true);
  // The window elides its middle only past head plus tail turns: far beyond an opening turn.
  assert.equal(transcriptShowsConversation({ messages: [opening, reply, reply], truncated: true }), true);
});

test("a failed send and an ask with Copilot not running both say what happened to the words", () => {
  assert.match(copilotSendFailed(new Error("503 busy")), /didn't get that message \(503 busy\)\. It is back in the box/);
  assert.match(copilotSendFailed("x"), /^Copilot didn't get that message\. It is back in the box/);
  assert.equal(copilotAskNotRunning("How do I dispatch?"),
    "Copilot isn't running yet, so \"How do I dispatch?\" wasn't sent. Ask again once it has started.");
});

test("copilot_show opens only a route the dashboard has, and reports a made-up one as not found", async () => {
  // Every screen a route can name round-trips, including a section named without its default page.
  for (const hash of ["#/", "#/fleet", "#/library", "#/library/personas", "#/runs", "#/runs/abc", "#/residents",
    "#/residents/builtin%3Acopilot", "#/scouts", "#/settings", "#/settings/voice", "#/settings/voice?anchor=voice%2Fmode"]) {
    assert.equal(copilotRouteResolves(hash), true, hash);
  }
  for (const spec of Object.values(COPILOT_PAGE_TARGETS)) {
    if (spec.route) assert.equal(copilotRouteResolves(spec.route), true, spec.route);
  }
  // The router would land these on the fleet or on Settings' first page.
  for (const hash of ["#/billing", "#/settings/wizard", "#/fleet/nowhere", "#/library/attic"]) {
    assert.equal(copilotRouteResolves(hash), false, hash);
  }

  const invented = showDeps();
  assert.equal(await runCopilotShow(show({ route: "#/settings/wizard" }), invented.deps), "not_found");
  assert.ok(!invented.calls.some((call) => call.startsWith("navigate:")), "the window does not move");
  assert.ok(invented.calls.includes(`notice:${COPILOT_SHOW_NOT_FOUND}`));
  assert.deepEqual(invented.reports, ["not_found"]);

  // A made-up route named beside a real target is refused too, rather than pointing on the wrong page.
  const beside = showDeps();
  assert.equal(await runCopilotShow(show({ target: "board", route: "#/billing" }), beside.deps), "not_found");
  assert.ok(!beside.calls.some((call) => call.startsWith("navigate:") || call.startsWith("highlight:")));
});

test("a copilot_tip event bumps the tip version, so an older learner read cannot restore a cleared tip", () => {
  const state = copilotSessionReducer(COPILOT_SESSION_INITIAL, { type: "tip-event", tip: null });
  assert.equal(state.tipVersion, COPILOT_SESSION_INITIAL.tipVersion + 1);
  assert.equal(copilotSessionReducer(state, { type: "tip", tip: null }).tipVersion, state.tipVersion, "a read's own answer does not bump it");
});

test("a reconnect marks the learner stale so the console reads it again", () => {
  const state = copilotSessionReducer(COPILOT_SESSION_INITIAL, { type: "learner-stale" });
  assert.equal(state.learnerNonce, COPILOT_SESSION_INITIAL.learnerNonce + 1);
});

test("a failed memory read says so and offers Try again, instead of loading forever", () => {
  const failed = renderToStaticMarkup(createElement(CopilotMemoryView, { view: null, loadError: "network down", onChanged: () => {}, onBack: () => {} }));
  assert.match(failed, /role="alert"/);
  assert.match(failed, /Copilot&#x27;s memory could not be read/);
  assert.match(failed, /Try again/);
  assert.doesNotMatch(failed, /Loading…/);
  const loading = renderToStaticMarkup(createElement(CopilotMemoryView, { view: null, onChanged: () => {}, onBack: () => {} }));
  assert.match(loading, /Loading…/);
  // A failed refresh shows beside the memory already read, with Try again.
  const cached = { status: "ok", learner: { lessons: [], tips: [], preferences: {}, featuresUsed: {} } } as unknown as Parameters<typeof CopilotMemoryView>[0]["view"];
  const stale = renderToStaticMarkup(createElement(CopilotMemoryView, { view: cached, loadError: "network down", onChanged: () => {}, onBack: () => {} }));
  assert.match(stale, /could not be refreshed/);
  assert.match(stale, /Try again/);
  assert.match(stale, /Lessons/);
});

test("the model chip names the fallback model and why while Copilot runs on it", () => {
  assert.deepEqual(copilotModelChip(null, "Sonnet 5.5"), { text: "Sonnet 5.5", fallback: false, tooltip: "The model Copilot runs on" });
  assert.equal(copilotModelChip({ fallback: null }, null), null);
  const chip = copilotModelChip({ fallback: { agent: "codex", model: "gpt-5.6-terra", reason: "Claude Code reached its usage limit." } }, "Sonnet 5.5");
  assert.equal(chip?.text, "GPT-5.6 Terra (fallback)");
  assert.equal(chip?.fallback, true);
  assert.match(chip?.tooltip ?? "", /because of: Claude Code reached its usage limit\./);
  // A fallback with no catalog model is named by its harness.
  assert.equal(copilotModelChip({ fallback: { agent: "codex", model: null, reason: null } }, null)?.text, "Codex (fallback)");
});

test("the Sidekick footer follows Copilot's latest reply, not the person's message", () => {
  assert.equal(copilotMentionsSidekick("Watching CI all week is Sidekick's job."), true);
  assert.equal(copilotMentionsSidekick("Your sidekicks are fine."), false);
  assert.equal(copilotMentionsSidekick(null), false);
  assert.equal(lastReplyText([
    { role: "assistant", text: "Ask Sidekick." },
    { role: "user", text: "What about Sidekick?" },
  ]), "Ask Sidekick.");
  assert.equal(lastReplyText([{ role: "user", text: "Sidekick?" }, { role: "assistant", text: "  " }]), null);
});
