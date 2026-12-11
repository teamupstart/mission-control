import test from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { VoiceCard } from "../src/shared/voice-routing.ts";
import type { SpokenName } from "../src/shared/voice-names.ts";
import type { ReviewItem } from "../src/shared/types.ts";
import { VoiceCardView, type VoiceCardActions } from "../src/web/components/VoiceCardView.tsx";
import { mkSession } from "./helpers/session-fixture.ts";
import type { DashboardVoiceCard } from "../src/web/lib/voice-card-clock.ts";

const target: SpokenName = { name: "Steve", key: "resident:build", kind: "resident", sessionId: "s", taskId: "t", role: "Maintains CI", colorId: "cyan", agent: "claude", state: "running" };
const actions = {
  sessions: [], roster: [target], reviews: [], setVoiceCardRetention() {}, openQuestion() {}, relaunch: async () => ({ ok: true }), followUp: () => ({ ok: true }),
};
const operation = { busy: false, feedback: "", run: async () => {} };
const copy = {
  pending: "Send now", resolving: "Working out who this is for", unsure: "Who is this for?",
  sent: "Sent to", queued: "Queued for", held: "Held for", "not-running": "Relaunch Steve",
  cancelled: "Cancelled", failed: "Failed to send",
} satisfies Record<VoiceCard["state"], string>;
for (const state of Object.keys(copy) as VoiceCard["state"][]) {
  test("voice confirmation renders " + state, (t) => {
    const allocate = t.mock.method(crypto, "randomUUID", () => { throw new Error("Request id allocated during render"); });
    const card: VoiceCard = { id: "one", state, reason: "exact", deadline: Date.now() + 4000,
      parts: [{ target, text: "check CI" }], candidates: [{ kind: "agent", title: target.name, detail: target.role, id: target.key }], openQuestions: 3 };
    const html = renderToStaticMarkup(createElement(VoiceCardView, { card, actions, operation }));
    assert.ok(html.includes(copy[state]));
    assert.equal(allocate.mock.callCount(), 0);
    assert.match(html, /role="status"/);
    assert.doesNotMatch(html, /data-spoken-action/);
    if (state === "sent" || state === "queued") assert.match(html, /3 open questions/);
  });
}

test("a failed immediate stop shows its reason alongside the pending message controls", () => {
  const card: VoiceCard = { id: "mixed", state: "pending", reason: "split", deadline: Date.now() + 4000,
    parts: [{ target, text: "check CI" }, { target: { ...target, name: "Will" }, text: "stop",
      immediateStop: true, outcome: "failed", detail: "The interrupt was refused." }], candidates: [], openQuestions: 0 };
  const html = renderToStaticMarkup(createElement(VoiceCardView, { card, actions, operation }));
  assert.match(html, /stop failed/);
  assert.match(html, /The interrupt was refused\./);
  assert.match(html, /Send to Steve now/);
  assert.match(html, />Cancel</);
});

test("only the ready or speaking ask for this unsure card shows the question and Stop", () => {
  const card: VoiceCard = { id: "one", state: "unsure", reason: "", parts: [{ target, text: "check CI" }],
    candidates: ["Steve", "Will"].map(name => ({ kind: "agent", id: name, title: name, detail: "" })), openQuestions: 0, deadline: null };
  for (const state of ["ready", "speaking", "stopping"] as const) {
    for (const cardId of ["one", "other"]) {
      const html = renderToStaticMarkup(createElement(VoiceCardView, { card, operation, actions: {
        ...actions,
        speechJob: { id: "job", purpose: "ask", state, cardId },
      } }));
      const asking = cardId === card.id && state !== "stopping";
      assert.equal(html.includes("Asking aloud"), asking);
      assert.equal(html.includes(">Stop</button>"), asking);
      assert.equal(html.includes("Steve or Will?"), asking);
    }
  }
});

test("a held card names the outstanding call even when an earlier filed plan still gates the task", () => {
  const question: ReviewItem = { id: "call", sessionId: "s", kind: "input", title: "Which build?", body: "",
    status: "pending", response: null, createdAt: 1, resolvedAt: null };
  const plan: ReviewItem = { ...question, id: "plan", kind: "plan-decisions", title: "Filed rollout plan", waitMode: "message" };
  const card: VoiceCard = { id: "held", state: "held", reason: "outbox", deadline: null, candidates: [], openQuestions: 2,
    parts: [{ target, text: "check the build", outcome: "held", turnId: "voice:held" }] };
  const html = renderToStaticMarkup(createElement(VoiceCardView, { card, operation,
    actions: { ...actions, sessions: [mkSession({ id: "s" })], reviews: [plan, question] } }));
  assert.match(html, /Asked: Which build\?/);
  assert.doesNotMatch(html, /Filed rollout plan|older session|predates/);
});

test("the floating pill stacks every open countdown oldest first and drops the selector", async () => {
  const { VoiceCardHost } = await import("../src/web/components/VoiceCardHost.tsx");
  const now = performance.now();
  const pending = (id: string, name: string, text: string, opened: number): DashboardVoiceCard => ({
    id, state: "pending", reason: "exact", deadline: performance.timeOrigin + opened + 30_000, windowMs: 30_000,
    localDeadline: now + opened + 30_000, firstReceivedAt: now + opened, candidates: [], openQuestions: 0,
    parts: [{ target: { ...target, name, key: "resident:" + name }, text }],
  });
  // Insertion order differs from opening order: the stack follows when each window opened.
  const cards = new Map([
    ["later", pending("later", "Will", "run the release checklist", 3000)],
    ["split:2", pending("split:2", "Carol", "give me a report", 0)],
    ["split:1", pending("split:1", "Steve", "check the build", 0)],
    ["sent", { ...pending("sent", "Steve", "an earlier message", -9000), state: "sent" as const, deadline: null, localDeadline: undefined }],
  ]);
  const render = (surface?: "pill" | "popover") => renderToStaticMarkup(createElement(VoiceCardHost, {
    cards, fadingCards: new Set<string>(), actions, surface, sound: false, notifications: false }));
  const pill = render("pill");
  const order = [...pill.matchAll(/aria-label="To ([^:"]+):/g)].map(match => match[1]);
  assert.deepEqual(order, ["Steve", "Carol", "Will"]);
  assert.equal(pill.match(/>Cancel</g)?.length, 3);
  assert.equal(pill.match(/class="vc-ring"/g)?.length, 3);
  assert.doesNotMatch(pill, /an earlier message/, "an outcome waits until the countdowns close");
  assert.doesNotMatch(pill, /Voice message/);
  assert.equal(pill.match(/This card opened with/g)?.length, 3);
  // The popover keeps one card at a time, the newest window first, with the selector.
  const popover = render("popover");
  assert.equal(popover.match(/>Cancel</g)?.length, 1);
  assert.match(popover, /run the release checklist/);
  assert.match(popover, /Voice message/);
});

test("only a delivered, queued or cancelled receipt with per-recipient rows renders the Dismiss control", () => {
  const withDismiss: VoiceCardActions = { ...actions, dismiss() {} };
  const render = (card: VoiceCard, cardActions: VoiceCardActions = withDismiss) => renderToStaticMarkup(createElement(VoiceCardView, { card, actions: cardActions, operation }));
  const base = { reason: "exact", deadline: null, candidates: [], openQuestions: 0 } satisfies Partial<VoiceCard>;
  const will = { ...target, name: "Will", key: "resident:will" };
  const split: VoiceCard = { ...base, id: "split", state: "sent", parts: [{ target, text: "check CI", outcome: "sent" },
    { target: will, text: "stop", command: "stop", outcome: "sent" }] };
  assert.match(render(split), /aria-label="Dismiss: Sent to Steve, Stop sent to Will"/);
  assert.match(render(split), /class="vc-dismiss"/);
  for (const state of ["pending", "resolving", "unsure", "held", "not-running", "failed"] as const) {
    assert.doesNotMatch(render({ ...base, id: state, state, deadline: state === "pending" ? Date.now() + 4000 : null,
      parts: [{ target, text: "check CI" }] }), /vc-dismiss/, state);
  }
  // A queued receipt dismisses too, and names what it said in the control's label.
  const queued = render({ ...base, id: "queued", state: "queued", parts: [{ target, text: "check CI" }] });
  assert.match(queued, /class="vc-dismiss"/);
  assert.match(queued, /aria-label="Dismiss: Queued for Steve"/);
  // A cancelled card is a receipt too: the "Who is this for?" card a push-to-talk hold opened,
  // and the one a resend closed, which says where its words went.
  const cancelled = render({ ...base, id: "cancelled", state: "cancelled", reason: "unaddressed-hold",
    candidates: [{ kind: "agent", id: target.key, title: "Steve", detail: "", target }], parts: [{ target: null, text: "Thank you." }] });
  assert.match(cancelled, /aria-label="Dismiss: Cancelled"/);
  assert.match(render({ ...base, id: "resent", state: "cancelled", reason: "ambiguous-name", detail: "Resent to Luna",
    parts: [{ target, text: "check CI" }] }), /aria-label="Dismiss: Cancelled · Resent to Luna"/);
  assert.match(render({ ...base, id: "held-resent", state: "cancelled", reason: "unaddressed-hold", detail: "Resent to Luna",
    candidates: [{ kind: "agent", id: target.key, title: "Steve", detail: "", target }], parts: [{ target: null, text: "Thank you." }] }),
  /aria-label="Dismiss: Cancelled · Resent to Luna"/);
  assert.match(render({ ...split, id: "split-cancelled", state: "cancelled", parts: [{ target, text: "check CI", outcome: "cancelled" },
    { target: will, text: "stop", command: "stop", outcome: "sent" }] }), /aria-label="Dismiss: Steve · Cancelled, Stop sent to Will"/);
  // A hold nobody could be offered keeps its words on screen, and a stop still in flight has not settled.
  assert.doesNotMatch(render({ ...base, id: "notice", state: "cancelled", reason: "unaddressed-hold",
    detail: "Not sent. No recipients are running.", parts: [{ target: null, text: "Thank you." }] }), /vc-dismiss/);
  assert.doesNotMatch(render({ ...split, id: "stopping", state: "cancelled", parts: [{ target, text: "check CI", outcome: "cancelled" },
    { target: will, text: "stop", command: "stop", immediateStop: true }] }), /vc-dismiss/);
  // A submitted voice answer shows the daemon's sentence, not a Sent to row.
  assert.doesNotMatch(render({ ...base, id: "answer", state: "sent", reason: "voice-answer", detail: "Answer submitted.", parts: [{ target, text: "yes" }] }), /vc-dismiss/);
  // A surface without the action renders the receipt without a control.
  assert.doesNotMatch(render({ ...split, id: "plain" }, actions), /vc-dismiss/);
});

test("a resend card names its recipient, its words and where they came from, on the card, the pill and the receipt", (t) => {
  const now = Date.now();
  t.mock.method(Date, "now", () => now);
  const resend = { sourceId: "source", heardAt: now - 40_000, firstRecipient: "Rex", firstOutcome: "not-running" as const };
  const pendingCard: VoiceCard = { id: "resend", state: "pending", reason: "resend", deadline: now + 4000, windowMs: 4000,
    parts: [{ target, text: "check the build" }], candidates: [], openQuestions: 0, resend };
  const render = (card: VoiceCard, surface?: "pill") => renderToStaticMarkup(createElement(VoiceCardView, { card, actions, operation, surface }));
  const html = render(pendingCard);
  assert.match(html, /Resend to <strong[^>]*>Steve<\/strong>/u);
  assert.match(html, /check the build/);
  assert.match(html, /Heard 40 s ago · first for Rex, who isn(’|'|&#x27;)t running/u);
  assert.match(html, />Send now</);
  const pill = render(pendingCard, "pill");
  assert.match(pill, /aria-label="Resend to Steve: check the build"/);
  assert.match(pill, /Resend to /);
  const sent = render({ ...pendingCard, state: "sent", deadline: null, parts: [{ target, text: "check the build", outcome: "sent" }] });
  assert.match(sent, /Sent to .*<span class="vc-tag">resent<\/span>/u);
  // An ordinary receipt carries no tag.
  assert.doesNotMatch(render({ ...pendingCard, resend: undefined, reason: "exact", state: "sent", deadline: null }), /vc-tag/);
  const unsure = render({ ...pendingCard, state: "unsure", reason: "resend-recipient", deadline: null, parts: [{ target: null, text: "check the build" }],
    candidates: ["Steve", "Stevie"].map(name => ({ kind: "agent" as const, id: name, title: name, detail: "" })) });
  assert.match(unsure, /Who is this for\?/);
  assert.match(unsure, /Resending your last message/);
  assert.doesNotMatch(unsure, /<u>/, "the resent words are not an address with a misheard first word");
});

test("each resend notice shows its sentence, a too-old one keeps its words, and a closed source card says where its words went", () => {
  const render = (card: VoiceCard) => renderToStaticMarkup(createElement(VoiceCardView, { card, actions, operation }));
  const notice = (reason: string, detail: string, parts: VoiceCard["parts"] = []): VoiceCard =>
    ({ id: reason, state: "cancelled", reason, detail, parts, candidates: [], openQuestions: 0, deadline: null });
  for (const reason of ["resend-nothing", "resend-stop", "resend-in-flight", "resend-duplicate", "resend-delivered", "resend-two-parts", "resend-no-recipient"]) {
    const html = render(notice(reason, "Sentence for " + reason + "."));
    assert.match(html, new RegExp("<b>Sentence for " + reason + "\\.</b>"), reason);
    assert.doesNotMatch(html, />Cancelled</, reason);
  }
  const expired = render(notice("resend-expired", "Nothing to resend. Your last unsent message is from 3 minutes ago. Say it again.",
    [{ target: null, text: "check the build" }]));
  assert.match(expired, /<b>Nothing to resend\. Your last unsent message is from 3 minutes ago\. Say it again\.<\/b>/);
  assert.match(expired, /check the build/);
  const closed = render({ ...notice("suggested-prefix", "Resent to Luna", [{ target: null, text: "Um, check the build" }]) });
  assert.match(closed, /Cancelled<\/b><span class="vc-meta">Resent to Luna<\/span>/);
  // Any other cancelled card keeps its plain receipt, whatever routing detail it carries.
  assert.doesNotMatch(render({ ...notice("picked", "scripted: mention", [{ target, text: "check CI" }]) }), /scripted/);
});
