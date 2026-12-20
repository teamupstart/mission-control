import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { FeatureFlagsConfig } from "../src/shared/feature-flags.ts";
import {
  announcedSkills, currentShaping, shapingCountsLabel, shapingView, taskShapingRead, withCurrentShaping, type TaskShaping,
} from "../src/shared/shaping.ts";
import type { Session, TaskSummary, TranscriptMessage } from "../src/shared/types.ts";
import { FeatureFlagsContext } from "../src/web/useFeatureFlag.ts";
import {
  RoutedSkills, ShapingChip, ShapingRailMark, ShapingTileFlag, afterWorkPromptWords, deliveredState, shapingChipLabel,
} from "../src/web/components/ShapingChip.tsx";
import {
  shapedTurnFor, ShapingTurnCard, shapingTurnLine, useDeliveredShaping, type ShapedTurn,
} from "../src/web/components/ShapingTurnCard.tsx";
import type { ShapingSkillSummary, TaskSkillPrompt } from "../src/shared/shaping.ts";
import { mkSession } from "./helpers/session-fixture.ts";

// The reader rule and the session surfaces that apply it: the chip's two states, the board and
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

test("the chip reads Context: N entries, or an amber Context degraded", () => {
  const ok = render(on, createElement(ShapingChip, { session: session(record("s1", "ok")) }));
  assert.match(ok, />Context: 2 entries</);
  assert.doesNotMatch(ok, /is-degraded/);
  const one = render(on, createElement(ShapingChip, { session: session(record("s1", "ok", 1)) }));
  assert.match(one, />Context: 1 entry</);
  const degraded = render(on, createElement(ShapingChip, { session: session(record("s1", "degraded")) }));
  assert.match(degraded, />Context degraded</);
  assert.match(degraded, /task-context-chip is-degraded/);
  assert.match(degraded, /Timed out after 5 s\./, "the reason is in its tooltip");
});

test("a record that names another session renders no chip, no tile marker and no rail marker", () => {
  const other = session(record("s0", "degraded"), "s1");
  assert.equal(render(on, createElement(ShapingChip, { session: other })), "");
  assert.equal(render(on, createElement(ShapingTileFlag, { session: other })), "");
  assert.equal(render(on, createElement(ShapingRailMark, { session: other })), "");
});

test("a card whose task is bound under a later delivery to the same session renders no chip, tile marker or rail marker", () => {
  // The record names this session, but the task's binding carries a later delivery's id.
  const stale = session(record("s1", "degraded"), "s1", "d-later");
  assert.equal(render(on, createElement(ShapingChip, { session: stale })), "");
  assert.equal(render(on, createElement(ShapingTileFlag, { session: stale })), "");
  assert.equal(render(on, createElement(ShapingRailMark, { session: stale })), "");
  // A card that carries no binding at all shows nothing either: the record cannot vouch for itself.
  const unbound = mkSession({ id: "s1", task: { id: "t1", title: "Task", shaping: record("s1", "degraded") } as unknown as TaskSummary });
  assert.equal(render(on, createElement(ShapingChip, { session: unbound })), "");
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
  for (const component of [ShapingChip, ShapingTileFlag, ShapingRailMark]) {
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

test("the chip counts announced skills beside entries, or reads Skills: N when only skills were added", () => {
  const skills = [skill("ship", "announced"), skill("retro", "announced", "after-work"), skill("odd", "unsupported")];
  assert.equal(shapingChipLabel(record("s1", "ok", 3)), "Context: 3 entries", "no router, as before");
  assert.equal(shapingChipLabel({ ...record("s1", "ok", 3), skills }), "Context: 3 entries, 2 skills");
  assert.equal(shapingChipLabel({ ...record("s1", "ok", 1), skills: skills.slice(0, 1) }), "Context: 1 entry, 1 skill");
  assert.equal(shapingChipLabel({ ...record("s1", "ok", 0), skills }), "Skills: 2");
  assert.equal(shapingChipLabel({ ...record("s1", "ok", 0), skills: [skill("odd", "dropped")] }), "Context: 0 entries");
  const html = render(on, createElement(ShapingChip, { session: session({ ...record("s1", "ok", 0), skills }) }));
  assert.match(html, />Skills: 2</);
  assert.match(render(on, createElement(ShapingChip, { session: session({ ...record("s1", "degraded", 0), skills }) })), />Context degraded</,
    "degraded wins over the counts");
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

test("the card's collapsed line uses the chip's counts and the section's size", () => {
  const skills = [skill("lint-fix", "announced"), skill("wrap-notes", "announced", "after-work"), skill("odd", "dropped")];
  assert.equal(shapingTurnLine({ ...record("s1", "ok", 4), bytes: 2048 }), "Task context added by Mission Control · 4 entries · 2.0 KiB");
  assert.equal(shapingTurnLine({ ...record("s1", "ok", 1), skills: skills.slice(0, 1) }), "Task context added by Mission Control · 1 entry, 1 skill · 120 B");
  assert.equal(shapingTurnLine({ ...record("s1", "ok", 0), skills: skills.slice(0, 1) }), "Task context added by Mission Control · 1 skill · 120 B");
  assert.equal(shapingTurnLine({ ...record("s1", "ok", 2), truncated: true }), "Task context added by Mission Control · 2 entries · 120 B · truncated");
  // The chip words the same counts, so the two cannot disagree.
  assert.equal(shapingChipLabel(record("s1", "ok", 3)), "Context: " + shapingCountsLabel(record("s1", "ok", 3)));
  assert.equal(shapingChipLabel({ ...record("s1", "ok", 3), skills }), "Context: " + shapingCountsLabel({ ...record("s1", "ok", 3), skills }));
  assert.equal(shapingCountsLabel({ ...record("s1", "ok", 0), skills }), announcedSkills({ skills }).length + " skills");

  const html = card(shapedTurn({ ...record("s1", "ok", 2), skills }));
  assert.match(html, /^<details class="task-context-turn" aria-label="Task context">/, "a disclosure that starts closed");
  assert.match(html, /<summary aria-describedby="[^"]+">Task context added by Mission Control · 2 entries, 2 skills · 120 B<\/summary>/);
  assert.match(html, /class="tt-desc">Show the task context Mission Control added to this turn, exactly as the agent received it</, "the line says what opening it shows");
  assert.match(html, /class="task-context-turn-skills">Skills: lint-fix, wrap-notes</);
  assert.match(html, /aria-label="Task context as delivered"[^>]*>## Task context\n\n### Acme guidance: A\nbody</, "the text whole and literal");
  assert.match(html, /<button type="button" class="task-context-turn-open" aria-describedby="[^"]+">Open details<\/button>/);
  assert.match(html, /class="tt-desc">See each shaper&#x27;s answer and the full record of the context this session received</);
  assert.doesNotMatch(card(shapedTurn(record("s1", "ok"))), /Skills:/, "no skills line without announced skills");
});

test("a shaper body is drawn as text, never as markup or markdown", () => {
  const html = card(shapedTurn(record("s1", "ok"), { kind: "text", text: "## Task context\n\n### X: <img src=x onerror=alert(1)> **bold**" }));
  assert.match(html, /### X: &lt;img src=x onerror=alert\(1\)&gt; \*\*bold\*\*/);
  assert.doesNotMatch(html, /<img|<strong>|<h3>/);
});

test("a degraded card says why, and a degraded launch that delivered nothing cannot be opened", () => {
  const degraded = card(shapedTurn(record("s1", "degraded")));
  assert.match(degraded, /<details class="task-context-turn is-degraded"/);
  assert.match(degraded, /<summary aria-describedby="[^"]+">Task context degraded · Acme guidance: Timed out after 5 s\.<\/summary>/);
  assert.equal(card(shapedTurn(record("s1", "degraded", 0), { kind: "none" })),
    '<p class="task-context-turn is-degraded" role="note">Task context degraded · nothing was added to this turn</p>');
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
