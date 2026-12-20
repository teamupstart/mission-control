import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { FeatureFlagsConfig } from "../src/shared/feature-flags.ts";
import {
  currentShaping, formatShapingDuration, shapingTeaser, shapingTeaserDetail, shapingView, taskShapingRead, withCurrentShaping, type TaskShaping,
} from "../src/shared/shaping.ts";
import type { Session, TaskSummary, TranscriptMessage } from "../src/shared/types.ts";
import { FeatureFlagsContext } from "../src/web/useFeatureFlag.ts";
import {
  RoutedSkills, ShapingHeadMark, ShapingViewer, ShapingRailMark, ShapingTileFlag, afterWorkPromptWords, deliveredState, reviewIsOpen, shapingLaunchKey, shapingRevealKey,
} from "../src/web/components/ShapingChip.tsx";
import {
  pendingRevealAction, shapedTurnFor, ShapingTurnCard, ShapingTurnCardView, shapingTurnLine, useDeliveredShaping, type ShapedTurn,
} from "../src/web/components/ShapingTurnCard.tsx";
import type { ShapingSkillSummary, TaskSkillPrompt } from "../src/shared/shaping.ts";
import { mkSession } from "./helpers/session-fixture.ts";

// The reader rule and the session surfaces that apply it: the header's degraded mark, the board and
// rail markers, and nothing at all for a record that names another session or with the flag off.

const on: FeatureFlagsConfig = { enableAll: false, overrides: { "task-shaping": true } };
const off: FeatureFlagsConfig = { enableAll: false, overrides: {} };

function record(sessionId: string, state: TaskShaping["state"], entries = 2): TaskShaping {
  return {
    state, at: 1, sessionId, deliveryId: `d-${sessionId}`, durationMs: 40, entries, bytes: 120, truncated: false,
    shapers: [{
      id: "acme", label: "Acme guidance", stage: "select", origin: "registered", sha256: null,
      outcome: state === "ok" ? "ok" : "timed_out", reason: state === "ok" ? null : "Timed out after 5 s.",
      durationMs: 40, entries, bytes: 120, truncated: false, redacted: false, version: "v1.4.0",
    }],
  };
}

/** A task bound to `sessionId` under the delivery `record(sessionId, …)` describes. */
function bound(sessionId: string): { sessionId: string; shapingDelivery: string } {
  return { sessionId, shapingDelivery: `d-${sessionId}` };
}

/** A card for session `id`, its task bound under `delivery`: by default the one `record(id, ...)` describes. */
function session(shaping: TaskShaping | undefined, id = "s1", delivery = `d-${id}`): Session {
  return mkSession({ id, task: { id: "t1", title: "Task", ...(shaping ? { shaping, shapingDelivery: delivery } : {}) } as unknown as TaskSummary });
}

/** The header mark for `card`, with a reveal that does nothing: the markup is what these tests read. */
function headMark(flags: FeatureFlagsConfig, card: Session): string {
  return render(flags, createElement(ShapingHeadMark, { session: card, reveal: () => {} }));
}

function render(flags: FeatureFlagsConfig, element: React.ReactElement): string {
  return renderToStaticMarkup(createElement(FeatureFlagsContext.Provider, { value: flags }, element));
}

test("currentShaping shows a record only while it describes the task's current session and delivery", () => {
  assert.deepEqual(currentShaping({ shaping: record("s1", "ok"), ...bound("s1") }), record("s1", "ok"));
  assert.equal(currentShaping({ shaping: record("s0", "degraded"), ...bound("s1") }), null, "an earlier launch's record");
  assert.equal(currentShaping({ shaping: record("s1", "ok"), sessionId: null }), null, "no current session");
  assert.equal(currentShaping({ shaping: { ...record("s1", "ok"), sessionId: undefined }, ...bound("s1") }), null, "an unstamped record");
  assert.equal(currentShaping({ shaping: record("s1", "ok"), sessionId: "s1", shapingDelivery: "d-later" }), null,
    "an earlier delivery to the same session");
  assert.equal(currentShaping({ shaping: null, ...bound("s1") }), null);
});

test("shapingView reports shaping while the mark is set, and the current record otherwise", () => {
  assert.deepEqual(shapingView({ sessionId: null, shapingContext: { startedAt: 7 } }), { state: "shaping", startedAt: 7 });
  // The wait wins over an earlier launch's record, which is what the launch in progress replaces.
  assert.equal(shapingView({ ...bound("s1"), shaping: record("s1", "ok"), shapingContext: { startedAt: 7 } })?.state, "shaping");
  assert.deepEqual(shapingView({ ...bound("s1"), shaping: record("s1", "degraded") }), record("s1", "degraded"));
  assert.equal(shapingView({ ...bound("s1"), shaping: record("s0", "degraded") }), null, "never another session's record");
  assert.equal(shapingView({ sessionId: "s1", shapingContext: null }), null);
});

test("task reads drop a record that names another session and keep the current one", () => {
  const stale = withCurrentShaping({ id: "t", ...bound("s1"), shaping: record("s0", "degraded") });
  assert.equal("shaping" in stale, false);
  const kept = withCurrentShaping({ id: "t", ...bound("s1"), shaping: record("s1", "ok") });
  assert.deepEqual(kept.shaping, record("s1", "ok"));
  const plain = { id: "t", sessionId: "s1" };
  assert.equal(withCurrentShaping(plain), plain, "an unshaped task is returned untouched");
  assert.deepEqual(taskShapingRead({ ...bound("s1"), shaping: record("s1", "degraded") }), {
    state: "degraded", sessionId: "s1", summary: "degraded: acme timed out; 2 entries",
  });
  assert.equal(taskShapingRead({ ...bound("s1"), shaping: record("s0", "degraded") }), null);
});

test("the header draws one amber mark for a degraded launch and nothing for an OK one", () => {
  assert.equal(headMark(on, session(record("s1", "ok"))), "", "an OK launch draws nothing in the header");
  assert.equal(headMark(on, session(record("s1", "ok", 0))), "", "an OK launch that added nothing draws nothing either");
  const degraded = headMark(on, session(record("s1", "degraded")));
  assert.match(degraded, /<button type="button" class="shaping-head-mark"[^>]*aria-label="Context degraded"[^>]*>◬<\/button>/);
  assert.match(degraded, /Context degraded\. Acme guidance: Timed out after 5 s\./, "the reason is in its tooltip");
  assert.doesNotMatch(degraded, /Context: |task-context-chip/, "the chip is gone");
});

test("a record that names another session renders no header mark, no tile marker and no rail marker", () => {
  const other = session(record("s0", "degraded"), "s1");
  assert.equal(render(on, createElement(ShapingHeadMark, { session: other, reveal: () => {} })), "");
  assert.equal(render(on, createElement(ShapingTileFlag, { session: other })), "");
  assert.equal(render(on, createElement(ShapingRailMark, { session: other })), "");
});

test("a card whose task is bound under a later delivery to the same session renders no header mark, tile marker or rail marker", () => {
  // The record names this session, but the task's binding carries a later delivery's id.
  const stale = session(record("s1", "degraded"), "s1", "d-later");
  assert.equal(render(on, createElement(ShapingHeadMark, { session: stale, reveal: () => {} })), "");
  assert.equal(render(on, createElement(ShapingTileFlag, { session: stale })), "");
  assert.equal(render(on, createElement(ShapingRailMark, { session: stale })), "");
  // A card that carries no binding at all shows nothing either: the record cannot vouch for itself.
  const unbound = mkSession({ id: "s1", task: { id: "t1", title: "Task", shaping: record("s1", "degraded") } as unknown as TaskSummary });
  assert.equal(render(on, createElement(ShapingHeadMark, { session: unbound, reveal: () => {} })), "");
});

test("the board and rail markers appear only for this session's degraded launch", () => {
  const degraded = session(record("s1", "degraded"));
  assert.match(render(on, createElement(ShapingTileFlag, { session: degraded })), /tile-flag tf-shaping[^>]*>context degraded</);
  assert.match(render(on, createElement(ShapingRailMark, { session: degraded })), /aria-label="Context degraded"/);
  const ok = session(record("s1", "ok"));
  assert.equal(render(on, createElement(ShapingTileFlag, { session: ok })), "");
  assert.equal(render(on, createElement(ShapingRailMark, { session: ok })), "");
  assert.equal(render(on, createElement(ShapingTileFlag, { session: session(undefined) })), "");
});

test("with the flag off nothing renders, whatever the record says", () => {
  const degraded = session(record("s1", "degraded"));
  assert.equal(headMark(off, degraded), "");
  for (const component of [ShapingTileFlag, ShapingRailMark]) {
    assert.equal(render(off, createElement(component, { session: degraded })), "");
  }
});

test("the viewer tells an unavailable delivery apart from a launch that added nothing", () => {
  const delivered = record("s1", "ok");
  assert.deepEqual(deliveredState("loading", delivered), { kind: "loading" });
  assert.deepEqual(deliveredState({ summary: delivered, text: "## Task context" }, delivered), { kind: "text", text: "## Task context" });
  // The route's 404, or a reply that describes a newer launch: the text is not this launch's to show.
  assert.deepEqual(deliveredState(null, delivered), { kind: "unavailable" });
  assert.deepEqual(deliveredState({ summary: { ...delivered, at: 99 }, text: "newer" }, delivered), { kind: "unavailable" });
  // Only a matching reply with no text, or a record that counts no entries and no announced
  // skills, says nothing was added.
  assert.deepEqual(deliveredState({ summary: delivered, text: null }, delivered), { kind: "none" });
  assert.deepEqual(deliveredState(null, record("s1", "degraded", 0)), { kind: "none" });
  assert.deepEqual(deliveredState(null, { ...record("s1", "ok", 0), skills: [skill("odd", "dropped")] }), { kind: "none" }, "a dropped skill was never delivered");
  // A skills-only launch delivered its skills section, so a failed read of it is unavailable.
  assert.deepEqual(deliveredState(null, { ...record("s1", "ok", 0), skills: [skill("lint-fix", "announced")] }), { kind: "unavailable" });
});

function skill(name: string, state: ShapingSkillSummary["state"], lifecyclePoint = "during", extra: Partial<ShapingSkillSummary> = {}): ShapingSkillSummary {
  return { name, lifecyclePoint, reasonId: `route/${name}`, shaper: "router", repositories: [], state, verified: false, reason: null, ...extra };
}

/** A shaper row for `record`, with a label and version of its own. */
function shaper(id: string, label: string, version: string | null, entries: number, extra: Partial<TaskShaping["shapers"][number]> = {}): TaskShaping["shapers"][number] {
  return { ...record("s1", "ok").shapers[0]!, id, label, version, entries, ...extra };
}

function shaped(shapers: TaskShaping["shapers"], extra: Partial<TaskShaping> = {}): TaskShaping {
  return { ...record("s1", "ok", shapers.reduce((sum, row) => sum + row.entries, 0)), shapers, bytes: 3277, durationMs: 900, ...extra };
}

test("the teaser says who answered and what came back, from the record alone", () => {
  const one = shaped([shaper("ctx", "Shared context (sign-in)", "v0.3.0", 4)]);
  const teaser = shapingTeaser(one);
  assert.deepEqual({ ...teaser, text: undefined }, {
    reason: null, who: "Shared context (sign-in) v0.3.0", verb: "added", counts: "4 entries", size: "3.2 KiB", duration: "900 ms", truncated: false, text: undefined,
  });
  assert.equal(teaser.text, "Shared context (sign-in) v0.3.0 added 4 entries · 3.2 KiB · 900 ms");
  // The version is as written: never prefixed, and a shaper with none is just its label.
  assert.equal(shapingTeaser(shaped([shaper("a", "Acme", "0.3.0", 1)])).who, "Acme 0.3.0");
  assert.equal(shapingTeaser(shaped([shaper("a", "Acme", null, 1)])).text, "Acme added 1 entry · 3.2 KiB · 900 ms");
  assert.equal(shapingTeaser(shaped([shaper("a", "Acme", "v1", 4)], { durationMs: 1234 })).duration, "1.2 s");
  assert.equal(shapingTeaser({ ...one, truncated: true }).text, "Shared context (sign-in) v0.3.0 added 4 entries · 3.2 KiB · 900 ms · truncated");
});

test("the teaser names at most two shapers that kept entries, then how many more", () => {
  const a = shaper("a", "Alpha", "v1", 2);
  const b = shaper("b", "Beta", "v2", 1);
  const c = shaper("c", "Gamma", "v3", 3);
  const none = shaper("n", "Silent", "v9", 0);
  assert.equal(shapingTeaser(shaped([a, none, b])).who, "Alpha v1 and Beta v2", "a shaper that kept nothing is not named");
  assert.equal(shapingTeaser(shaped([a, b, c])).who, "Alpha v1, Beta v2 and 1 more");
  assert.equal(shapingTeaser(shaped([a, b, c, shaper("d", "Delta", null, 1)])).who, "Alpha v1, Beta v2 and 2 more");
  assert.equal(shapingTeaser(shaped([a, b, c])).counts, "6 entries");
});

test("long labels and versions are clipped so one free-text value cannot take over the line", () => {
  const who = shapingTeaser(shaped([shaper("a", "L".repeat(80), "v".repeat(80), 1)])).who;
  assert.equal(who, `${"L".repeat(47)}… ${"v".repeat(31)}…`);
});

test("the teaser names announced skills, and a skills-only launch is led by its router", () => {
  const ctx = shaper("ctx", "Shared context", "v1", 2);
  const router = shaper("router", "Skill router", null, 0);
  const skills = [skill("ship", "announced"), skill("retro", "announced", "after-work"), skill("odd", "unsupported")];
  assert.equal(shapingTeaser(shaped([ctx, router], { skills })).text,
    "Shared context v1 added 2 entries, 2 skills (ship, retro) · 3.2 KiB · 900 ms");
  const only = shapingTeaser(shaped([router], { skills, entries: 0 }));
  assert.equal(only.who, "Skill router");
  assert.equal(only.verb, "routed");
  assert.equal(only.counts, "2 skills (ship, retro)");
  assert.equal(only.text, "Skill router routed 2 skills (ship, retro) · 3.2 KiB · 900 ms");
  // A router the record no longer lists is named by its id rather than dropped.
  assert.equal(shapingTeaser(shaped([], { skills, entries: 0 })).who, "router");
  // A skill that was dropped or unsupported was never delivered, so it is not claimed.
  assert.equal(shapingTeaser(shaped([ctx], { skills: [skill("odd", "dropped")] })).counts, "2 entries");
});

test("a degraded teaser leads with the reason, then the shapers that still added entries", () => {
  const failed = shaper("bad", "Acme guidance", null, 0, { outcome: "timed_out", reason: "Timed out after 5 s." });
  const nothing = shapingTeaser({ ...record("s1", "degraded", 0), shapers: [failed], bytes: 0 });
  assert.equal(nothing.reason, "Acme guidance: Timed out after 5 s.");
  assert.deepEqual([nothing.who, nothing.verb, nothing.counts], [null, null, null], "nothing added: no clause");
  assert.equal(nothing.text, "Acme guidance: Timed out after 5 s.", "no size or time for a launch that added nothing");
  const partial = shapingTeaser({ ...record("s1", "degraded", 2), shapers: [failed, shaper("ok", "Shared context", "v1", 2)], bytes: 3277, durationMs: 900 });
  assert.equal(partial.text, "Acme guidance: Timed out after 5 s. · Shared context v1 added 2 entries · 3.2 KiB · 900 ms");
});

test("the pane's detail is the teaser's counts then lead, without the size or time", () => {
  const ctx = shaper("ctx", "Shared context", "v1", 2);
  assert.equal(shapingTeaserDetail(shaped([ctx])), "2 entries · Shared context v1", "the counts lead, so a narrow dock clips the name and not the count");
  const failed = shaper("bad", "guidance", null, 0, { outcome: "timed_out", reason: null });
  assert.equal(shapingTeaserDetail({ ...record("s1", "degraded", 0), shapers: [failed] }), "degraded · guidance: Timed out");
  assert.equal(shapingTeaserDetail({ ...record("s1", "degraded", 2), shapers: [failed, ctx] }), "degraded · guidance: Timed out · Shared context v1 added 2 entries");
});

test("durations read as milliseconds below a second and tenths of a second above", () => {
  assert.equal(formatShapingDuration(812), "812 ms");
  assert.equal(formatShapingDuration(900), "900 ms");
  assert.equal(formatShapingDuration(999), "999 ms");
  assert.equal(formatShapingDuration(1000), "1 s");
  assert.equal(formatShapingDuration(1234), "1.2 s");
});

test("the viewer lists each skill with when, its reason id, its router, whether it was verified, and its state", () => {
  const html = renderToStaticMarkup(createElement(RoutedSkills, {
    skills: [
      skill("ship", "announced", "task-start", { verified: true, repositories: ["billing-api"] }),
      skill("retro", "unavailable", "after-work", { reason: "Enable Skills and the retro skill before sending this instruction." }),
      skill("odd", "unsupported", "before-merge", { reason: 'This build does not know the lifecycle point "before-merge".' }),
    ],
    // A router of its own, named for what it does.
    shapers: [{ ...record("s1", "ok").shapers[0]!, id: "router", label: "Skill router", stage: "route" }],
    afterWork: null,
  }));
  assert.match(html, /aria-label="Skills for this task"/);
  assert.match(html, /aria-label="ship: Announced"/);
  assert.match(html, /at the start · routed by Skill router · verified in the skill catalog · billing-api/);
  assert.match(html, /<code>route\/ship<\/code>/);
  assert.match(html, /aria-label="retro: Unavailable"[\s\S]*Enable Skills and the retro skill/);
  assert.match(html, /aria-label="odd: Unsupported"[\s\S]*before-merge · routed by Skill router · not verified/);
  assert.equal(html.includes("Not prompted yet"), false, "an after-work skill that was not announced has no prompt line");
});

test("an announced after-work skill says whether, and when, it was prompted", () => {
  const prompt = (state: TaskSkillPrompt["state"], extra: Partial<TaskSkillPrompt> = {}): TaskSkillPrompt =>
    ({ sessionId: "s1", state, reason: null, skills: ["retro"], createdAt: 1, deliveredAt: null, ...extra });
  assert.match(afterWorkPromptWords(prompt("delivered", { deliveredAt: Date.UTC(2026, 0, 1, 9, 30) }), "retro", false), /^Prompted at /);
  assert.equal(afterWorkPromptWords(prompt("delivered"), "retro", false), "Prompted.");
  assert.match(afterWorkPromptWords(prompt("delivered", { skills: ["notes"] }), "retro", false), /^Not prompted: /);
  assert.match(afterWorkPromptWords(prompt("queued"), "retro", false), /^Prompt queued/);
  assert.equal(afterWorkPromptWords(prompt("held"), "retro", false), "Prompt held until Foreman's wrap-up is answered.");
  assert.equal(afterWorkPromptWords(prompt("not_delivered", { reason: "The session ended before the prompt was delivered." }), "retro", false),
    "Not delivered: The session ended before the prompt was delivered.");
  assert.match(afterWorkPromptWords(null, "retro", false), /^Not prompted yet/);
  assert.match(afterWorkPromptWords(null, "retro", true), /^Checking/);
  const html = renderToStaticMarkup(createElement(RoutedSkills, {
    skills: [skill("retro", "announced", "after-work")], shapers: [], afterWork: prompt("delivered"),
  }));
  assert.match(html, /role="note">Prompted\.</);
  const dryRun = renderToStaticMarkup(createElement(RoutedSkills, { skills: [skill("retro", "announced", "after-work")], shapers: [], afterWork: undefined }));
  assert.equal(dryRun.includes("role=\"note\""), false, "a dry run prompts nothing, so it says nothing about prompting");
});

test("a lifecycle point named after an object property renders as text", () => {
  const html = renderToStaticMarkup(createElement(RoutedSkills, {
    skills: [skill("odd", "unsupported", "__proto__"), skill("odd2", "unsupported", "toString")],
    shapers: [], afterWork: null,
  }));
  assert.match(html, /__proto__ · routed by router/);
  assert.match(html, /toString · routed by router/);
});

// ---------------------------------------------------------------------------------------------
// The conversation card (`ShapingTurnCard`): its line, its states, and the turn it is drawn on.

const DELIVERED = "## Task context\n\n### Acme guidance: A\nbody";

function shapedTurn(record: TaskShaping, delivered: ShapedTurn["delivered"] = { kind: "text", text: DELIVERED }): ShapedTurn {
  return { taskId: "t1", record, delivered, id: "m1", split: null };
}

function userTurn(id: string, text: string, presentation?: TranscriptMessage["presentation"]): TranscriptMessage {
  return { id, role: "user", text, ts: 1, tools: [], ...(presentation ? { presentation } : {}) } as TranscriptMessage;
}

function card(shaped: ShapedTurn): string {
  return renderToStaticMarkup(createElement(ShapingTurnCard, { shaped }));
}

test("an open review closes when the launch record changes, and not before", () => {
  const opened = shapingLaunchKey(record("s1", "ok"));
  assert.equal(reviewIsOpen(opened, shapingLaunchKey(record("s1", "ok"))), true, "the same launch keeps it open");
  assert.equal(reviewIsOpen(null, opened), false, "nothing was opened");
  // A redispatch writes a new record time; a handover moves the record to another session.
  assert.equal(reviewIsOpen(opened, shapingLaunchKey({ ...record("s1", "ok"), at: 2 })), false, "a later launch");
  assert.equal(reviewIsOpen(opened, shapingLaunchKey(record("s2", "ok"))), false, "another session's record");
  // The header mark also scopes by the session and task it was drawn for.
  const marked = shapingLaunchKey(record("s1", "degraded"), "s1", "t1");
  assert.equal(reviewIsOpen(marked, shapingLaunchKey(record("s1", "degraded"), "s1", "t1")), true);
  assert.equal(reviewIsOpen(marked, shapingLaunchKey(record("s1", "degraded"), "s1", "t2")), false, "another task on the session");
  assert.equal(reviewIsOpen(marked, shapingLaunchKey(record("s1", "degraded"), "s9", "t1")), false, "another session");
  assert.equal(reviewIsOpen(marked, null), false, "the record went away");
});

/** Every element in `node`'s tree, depth first, whatever fragment or array holds it. */
function elementsOf(node: unknown): Array<{ type: unknown; props: Record<string, unknown> }> {
  if (Array.isArray(node)) return node.flatMap(elementsOf);
  if (node === null || typeof node !== "object" || !("props" in node)) return [];
  const element = node as { type: unknown; props: Record<string, unknown> };
  return [element, ...elementsOf(element.props.children)];
}

test("the conversation card draws its review only for the launch it was opened under", () => {
  const key = shapingLaunchKey(record("s1", "ok"));
  const draw = (shaped: ShapedTurn, openedFor: string | null) =>
    elementsOf(ShapingTurnCardView({ shaped, openedFor, onOpen: () => undefined, onClose: () => undefined }));
  const viewers = (shaped: ShapedTurn, openedFor: string | null) => draw(shaped, openedFor).filter((el) => el.type === ShapingViewer);

  // Not opened: no review. Opened for this launch: the review, handed the task and its record.
  assert.equal(viewers(shapedTurn(record("s1", "ok")), null).length, 0);
  const open = viewers(shapedTurn(record("s1", "ok")), key);
  assert.equal(open.length, 1, "the review is drawn for the launch it was opened under");
  assert.equal(open[0]!.props.taskId, "t1");
  assert.deepEqual(open[0]!.props.record, record("s1", "ok"));
  // The same launch, redrawn (a session update that left the record alone): still open.
  assert.equal(viewers(shapedTurn({ ...record("s1", "ok") }), key).length, 1);

  // The record changes under the same card: a later launch, then another session's.
  assert.equal(viewers(shapedTurn({ ...record("s1", "ok"), at: 2 }), key).length, 0, "a later launch closes it");
  assert.equal(viewers(shapedTurn(record("s2", "ok")), key).length, 0, "another session's record closes it");
  // And the same for a degraded launch that delivered nothing, which has the same details button.
  const none = shapedTurn(record("s1", "degraded", 0), { kind: "none" });
  const noneKey = shapingLaunchKey(none.record);
  assert.equal(viewers(none, noneKey).length, 1);
  assert.equal(viewers({ ...none, record: { ...none.record, at: 2 } }, noneKey).length, 0);

  // The button opens it for the launch it was drawn on.
  const opened: string[] = [];
  const button = elementsOf(ShapingTurnCardView({
    shaped: shapedTurn(record("s1", "ok")), openedFor: null, onOpen: (launchKey) => opened.push(launchKey), onClose: () => undefined,
  })).find((el) => el.type === "button" && el.props.className === "task-context-turn-details");
  (button!.props.onClick as () => void)();
  assert.deepEqual(opened, [key]);
});

test("the key a reveal is bound to names the launch by its record and task, not by the mark's session", () => {
  const degraded = record("s1", "degraded");
  assert.notEqual(shapingRevealKey(degraded, "t1"), shapingRevealKey(degraded, "t2"), "another task");
  assert.notEqual(shapingRevealKey(degraded, "t1"), shapingRevealKey({ ...degraded, at: 2 }, "t1"), "another launch");
  assert.notEqual(shapingRevealKey(degraded, "t1"), shapingRevealKey(record("s2", "degraded"), "t1"), "another session's record");
  // The mark's own open state is scoped by the session it is drawn in too; a reveal must not carry that key.
  assert.notEqual(shapingRevealKey(degraded, "t1"), shapingLaunchKey(degraded, "s1", "t1"));
  // A click is honoured only while the conversation still shows the launch it was made for.
  assert.equal(pendingRevealAction(shapingRevealKey(degraded, "t1"), shapingRevealKey(degraded, "t1"), false), "run");
  assert.equal(pendingRevealAction(shapingRevealKey(degraded, "t1"), shapingRevealKey({ ...degraded, at: 2 }, "t1"), false), "discard");
});

test("a reveal that waited for the text belongs to the launch whose mark was clicked", () => {
  const a = shapingLaunchKey(record("s1", "degraded"), "t1");
  const b = shapingLaunchKey({ ...record("s1", "degraded"), at: 2 }, "t1");
  assert.equal(pendingRevealAction(a, a, true), "wait", "still loading the same launch's text");
  assert.equal(pendingRevealAction(a, a, false), "run", "loaded: reveal that launch's card");
  // The session took another launch while the read was held: the click is dropped, loading or not.
  assert.equal(pendingRevealAction(a, b, true), "discard");
  assert.equal(pendingRevealAction(a, b, false), "discard", "never reveals the new launch's card");
  assert.equal(pendingRevealAction(a, shapingLaunchKey(record("s1", "degraded"), "t2"), false), "discard", "another task on the session");
  assert.equal(pendingRevealAction(a, null, false), "discard", "the record went away");
});

test("the card's collapsed line is the teaser, and its details button sits beside the summary", () => {
  const skills = [skill("lint-fix", "announced"), skill("wrap-notes", "announced", "after-work"), skill("odd", "dropped")];
  const one = shaped([shaper("ctx", "Shared context (sign-in)", "v0.3.0", 4)]);
  assert.equal(shapingTurnLine(one), "Task context · Shared context (sign-in) v0.3.0 added 4 entries · 3.2 KiB · 900 ms");
  assert.equal(shapingTurnLine({ ...one, truncated: true }), "Task context · Shared context (sign-in) v0.3.0 added 4 entries · 3.2 KiB · 900 ms · truncated");
  // This fixture's failed shaper still kept entries, so the line says so after the reason.
  assert.equal(shapingTurnLine(record("s1", "degraded")),
    "Task context degraded · Acme guidance: Timed out after 5 s. · Acme guidance v1.4.0 added 2 entries · 120 B · 40 ms");
  const nothingKept = { ...record("s1", "degraded", 0), bytes: 0, shapers: [{ ...record("s1", "degraded").shapers[0]!, entries: 0, bytes: 0 }] };
  assert.equal(shapingTurnLine(nothingKept), "Task context degraded · Acme guidance: Timed out after 5 s.");

  const html = card(shapedTurn({ ...one, skills }));
  assert.match(html, /^<div class="task-context-turn-line"><details class="task-context-turn" aria-label="Task context">/, "a disclosure that starts closed");
  assert.match(html, /<summary aria-describedby="[^"]+">Task context · Shared context \(sign-in\) v0\.3\.0 added 4 entries, 2 skills \(lint-fix, wrap-notes\) · 3\.2 KiB · 900 ms<\/summary>/,
    "the summary's text is the teaser");
  assert.match(html, /class="tt-desc">Show the task context Mission Control added to this turn, exactly as the agent received it</, "the line says what opening it shows");
  assert.match(html, /class="task-context-turn-skills">Skills: lint-fix, wrap-notes</);
  assert.match(html, /aria-label="Task context as delivered"[^>]*>## Task context\n\n### Acme guidance: A\nbody</, "the text whole and literal");
  // The button is a sibling of the disclosure, never inside the summary, and Open details is gone.
  assert.match(html, /<\/details><button type="button" class="task-context-turn-details" aria-describedby="[^"]+">details<\/button>(<span id="[^"]+" class="tt-desc">[^<]*<\/span>)?<\/div>/);
  assert.doesNotMatch(html, /<summary[^>]*>(?:(?!<\/summary>)[\s\S])*<button/, "no control inside the summary");
  assert.doesNotMatch(html, /Open details|task-context-turn-open/);
  assert.match(html, /class="tt-desc">See each shaper&#x27;s answer and the full record of the context this session received</);
  assert.doesNotMatch(card(shapedTurn(record("s1", "ok"))), /Skills:/, "no skills line without announced skills");
});

test("a shaper body is drawn as text, never as markup or markdown", () => {
  const html = card(shapedTurn(record("s1", "ok"), { kind: "text", text: "## Task context\n\n### X: <img src=x onerror=alert(1)> **bold**" }));
  assert.match(html, /### X: &lt;img src=x onerror=alert\(1\)&gt; \*\*bold\*\*/);
  assert.doesNotMatch(html, /<img|<strong>|<h3>/);
});

test("a degraded card says why, and a degraded launch that delivered nothing is still a card with details", () => {
  const degraded = card(shapedTurn(record("s1", "degraded")));
  assert.match(degraded, /<details class="task-context-turn is-degraded"/);
  assert.match(degraded, /<summary aria-describedby="[^"]+">Task context degraded · Acme guidance: Timed out after 5 s\. · Acme guidance v1\.4\.0 added 2 entries · 120 B · 40 ms<\/summary>/);
  // Nothing was delivered: the card is still a disclosure, so the header's mark has something to
  // open, and its body says so beside the same details button.
  const none = card(shapedTurn(record("s1", "degraded", 0), { kind: "none" }));
  assert.match(none, /^<div class="task-context-turn-line"><details class="task-context-turn is-degraded" aria-label="Task context">/);
  assert.match(none, /<summary aria-describedby="[^"]+">Task context degraded · Acme guidance: Timed out after 5 s\.[^<]* · nothing was added to this turn<\/summary>/);
  assert.match(none, /role="note">Nothing was added to this turn\./);
  assert.doesNotMatch(none, /task-context-delivered-text/);
  assert.match(none, /<\/details><button type="button" class="task-context-turn-details"[^>]*>details<\/button>/);
  assert.match(card(shapedTurn(record("s1", "ok"), { kind: "unavailable" })),
    /role="note">The delivered text could not be loaded for this launch\.</);
});

test("a cut section says so and why, with nothing more to show", () => {
  const cut = { ...record("s1", "ok"), truncated: true, limit: { bytes: 900, reason: "the pane paste had to fit the argument limit" } };
  const html = card(shapedTurn(cut));
  assert.match(html, /role="note">Cut to fit: some context did not fit and was cut or left out \(the pane paste had to fit the argument limit\)\.</);
  assert.doesNotMatch(html, /show more/i);
  assert.match(card(shapedTurn({ ...record("s1", "ok"), truncated: true })),
    /role="note">Cut to fit: some context did not fit and was cut or left out\.</);
});

/** What `useDeliveredShaping` hands the panel for this session card, rendered to a string. */
function deliveredFor(flags: FeatureFlagsConfig, sessionCard: Session): string {
  function Probe(): React.ReactElement {
    const shaping = useDeliveredShaping(sessionCard);
    return createElement("i", null, shaping ? [shaping.record.sessionId, shaping.delivered.kind].join(" ") : "none");
  }
  return render(flags, createElement(Probe));
}

test("the card has a record only with the flag on and for this session's current delivery", () => {
  assert.equal(deliveredFor(on, session(record("s1", "ok"))), "<i>s1 loading</i>", "the text is fetched after mount");
  assert.equal(deliveredFor(off, session(record("s1", "ok"))), "<i>none</i>", "the flag off");
  assert.equal(deliveredFor(on, session(record("s0", "ok"), "s1")), "<i>none</i>", "a record naming another session");
  assert.equal(deliveredFor(on, session(record("s1", "ok"), "s1", "d-later")), "<i>none</i>", "a record from an earlier delivery");
  assert.equal(deliveredFor(on, session(undefined)), "<i>none</i>");
});

test("a comparison with no text to match goes on the launch this delivery produced, never on an earlier one", () => {
  const overlap = { repositories: ["billing-api", "ledger"], kept: 0, leftOut: 2, left: [], scopes: [{ repositories: ["billing-api", "ledger"], kept: 0, leftOut: 2 }], uncounted: [] };
  const compared = { ...record("s1", "ok", 0), at: 5_000, overlap };
  const none = { taskId: "t1", record: compared, delivered: { kind: "none" } as const };
  const launched = (id: string, ts: number) => ({ ...userTurn(id, "Rename the field.", { kind: "launch", displayText: "Rename the field." }), ts });
  // A launch typed before shaping began is an earlier delivery's, so the card is not drawn on it.
  assert.equal(shapedTurnFor([launched("earlier", 1_000)], none), null);
  assert.equal(shapedTurnFor([launched("current", 6_000)], none)?.id, "current");
  // Both, in order: it is the one typed after shaping began.
  assert.equal(shapedTurnFor([launched("earlier", 1_000), launched("current", 6_000)], none)?.id, "current");
  // A turn the transcript did not time is still this launch's: nothing says otherwise.
  assert.equal(shapedTurnFor([launched("untimed", 0)], none)?.id, "untimed");
  // A comparison that left nothing out, with nothing delivered, says no more than a launch that added nothing: no card.
  const nothingLeftOut = { ...compared, overlap: { ...overlap, leftOut: 0, left: [], scopes: [{ repositories: ["billing-api", "ledger"], kept: 0, leftOut: 0 }] } };
  assert.equal(shapedTurnFor([launched("current", 6_000)], { taskId: "t1", record: nothingLeftOut, delivered: { kind: "none" } as const }), null);
  // A skill left out is enough to have something to say.
  const skillLeftOut = { ...nothingLeftOut, overlap: { ...nothingLeftOut.overlap, skills: { kept: 0, leftOut: 1, left: [{ name: "lint-fix", routedFor: ["billing-api"] }] } } };
  assert.equal(shapedTurnFor([launched("current", 6_000)], { taskId: "t1", record: skillLeftOut, delivered: { kind: "none" } as const })?.id, "current");
  // Drawn open only when something was left out, so the comparison is seen rather than folded away.
  const drawn = (record: TaskShaping) => card({ id: "current", split: null, taskId: "t1", record, delivered: { kind: "none" } });
  assert.match(drawn(compared), /<details[^>]* open=""/);
  assert.doesNotMatch(drawn({ ...nothingLeftOut, state: "degraded" }), /<details[^>]* open=""/, "a degraded launch with nothing left out stays folded");
  // Text that is delivered still places by the text, whatever a launch's time.
  const text = { taskId: "t1", record: compared, delivered: { kind: "text", text: DELIVERED } as const };
  assert.equal(shapedTurnFor([launched("earlier", 1_000)], text)?.id, "earlier", "unchanged: the launch fallback for delivered text");
});

test("the card goes on the handover turn that carried the text exactly, else on the launch turn", () => {
  const shaping = (delivered: ShapedTurn["delivered"] | { kind: "loading" }, state: TaskShaping["state"] = "ok") =>
    ({ taskId: "t1", record: record("s1", state), delivered });
  const text = { kind: "text", text: DELIVERED } as const;
  const launch = userTurn("launch", "Make charging idempotent.", { kind: "launch", displayText: "Make charging idempotent." });
  const handover = userTurn("handover", "Cap the retries.\n\n" + DELIVERED);
  const spoken = userTurn("spoken", "See:\n\n" + DELIVERED, { kind: "spoken", displayText: "See:", received: "See:" });
  assert.equal(shapedTurnFor([launch], null), null);
  assert.equal(shapedTurnFor([launch], shaping({ kind: "loading" })), null, "nothing is placed until the text is in hand");
  assert.equal(shapedTurnFor([launch], shaping(text))?.id, "launch");
  assert.equal(shapedTurnFor([launch], shaping(text))?.split, null, "a launch turn's drawn text is not cut");
  const handed = shapedTurnFor([launch, handover, spoken], shaping(text));
  assert.equal(handed?.id, "handover", "the turn that carries the text wins, and a turn with a presentation is never cut");
  assert.deepEqual(handed?.split, { before: "Cap the retries.", section: DELIVERED, after: "" });
  assert.equal(shapedTurnFor([handover], shaping({ kind: "text", text: "## Task context\n\nother" })), null, "no exact match and no launch turn");
  assert.equal(shapedTurnFor([launch], shaping({ kind: "none" })), null, "a launch that added nothing and was not degraded");
  assert.equal(shapedTurnFor([launch], shaping({ kind: "none" }, "degraded"))?.id, "launch");
  assert.equal(shapedTurnFor([launch], shaping({ kind: "unavailable" }))?.id, "launch");
  // A skills-only launch whose read failed keeps its card and says the text is unavailable,
  // rather than being taken for a launch that added nothing.
  const skillsOnly = { ...record("s1", "ok", 0), skills: [skill("lint-fix", "announced")] };
  const failed = shapedTurnFor([launch], { taskId: "t1", record: skillsOnly, delivered: deliveredState(null, skillsOnly) });
  assert.equal(failed?.id, "launch");
  assert.match(card(failed!), /The delivered text could not be loaded for this launch\./);
});
