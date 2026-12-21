import test from "node:test";
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { VoiceCard } from "../src/shared/voice-routing.ts";
import type { SpokenName } from "../src/shared/voice-names.ts";
import type { ReviewItem } from "../src/shared/types.ts";
import { CountdownAnnouncement, VoiceCardView, type VoiceCardActions } from "../src/web/components/VoiceCardView.tsx";
import { VoiceAnswerFooter } from "../src/web/components/VoiceAnswerFooter.tsx";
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

test("every settled card that needs no action is a status notice with one Dismiss control, and every card that needs the operator has none", () => {
  const withDismiss: VoiceCardActions = { ...actions, dismiss() {}, openRecentlyHeard() {} };
  const render = (card: VoiceCard, cardActions: VoiceCardActions = withDismiss) => renderToStaticMarkup(createElement(VoiceCardView, { card, actions: cardActions, operation }));
  const base = { reason: "exact", deadline: null, candidates: [], openQuestions: 0 } satisfies Partial<VoiceCard>;
  const will = { ...target, name: "Will", key: "resident:will" };
  const words = [{ target: null, text: "Thank you." }];
  const picker = [{ kind: "agent" as const, id: target.key, title: "Steve", detail: "", target }];
  const sentence = (reason: string, detail: string, parts: VoiceCard["parts"] = []): VoiceCard =>
    ({ ...base, id: reason, state: "cancelled", reason, detail, parts });
  const split: VoiceCard = { ...base, id: "split", state: "sent", parts: [{ target, text: "check CI", outcome: "sent" },
    { target: will, text: "stop", command: "stop", outcome: "sent" }] };
  // Each status notice, with the name its Dismiss button reads.
  const notices: [string, VoiceCard][] = [
    ["Sent to Steve, Stop sent to Will", split],
    ["Queued for Steve", { ...base, id: "queued", state: "queued", parts: [{ target, text: "check CI" }] }],
    ["Cancelled", { ...base, id: "cancelled", state: "cancelled", reason: "unaddressed-hold", candidates: picker, parts: words }],
    ["Cancelled · Resent to Luna", { ...base, id: "resent", state: "cancelled", reason: "ambiguous-name", detail: "Resent to Luna", parts: [{ target, text: "check CI" }] }],
    ["Cancelled · Resent to Luna", { ...base, id: "held-resent", state: "cancelled", reason: "unaddressed-hold", detail: "Resent to Luna", candidates: picker, parts: words }],
    ["Steve · Cancelled, Stop sent to Will", { ...split, id: "split-cancelled", state: "cancelled", parts: [{ target, text: "check CI", outcome: "cancelled" },
      { target: will, text: "stop", command: "stop", outcome: "sent" }] }],
    ["Failed to send to Steve", { ...base, id: "failed", state: "failed", detail: "Find your words in Recently heard.", parts: [{ target, text: "check CI" }] }],
    ["Steve is unavailable", { ...base, id: "gone", state: "not-running", parts: [{ target, text: "check CI", detail: "The selected session is unavailable." }] }],
    ["agent is unavailable", { ...base, id: "nobody", state: "not-running", parts: [{ target: null, text: "check CI" }] }],
    // A stopped recipient's Relaunch or Start a follow-up task is an offer: the card still hides on a click.
    ["Steve isn't running", { ...base, id: "relaunch", state: "not-running", parts: [{ target, text: "check CI" }] }],
    ["Steve has finished", { ...base, id: "follow-up", state: "not-running", parts: [{ target: { ...target, kind: "session", key: "task:t" }, text: "check CI" }] }],
    ["Sent to Will, Steve isn't running", { ...base, id: "split-relaunch", state: "sent", parts: [{ target: will, text: "check CI", outcome: "sent" }, { target, text: "run it", outcome: "not-running" }] }],
    ["Steve isn’t running. Relaunch, then say it again.", sentence("focus-notice", "Steve isn’t running. Relaunch, then say it again.", [{ target: { ...target, state: "not-running" }, text: "focus Steve" }])],
    ...["Not sent. No recipients are running.", "Not sent. The voice cards are full.", "Not sent. Say a message after the name."].map(detail =>
      [detail, sentence("unaddressed-hold", detail, words)] as [string, VoiceCard]),
    ["Not sent: no speech was heard during this hold. Say it again.", sentence("not-sent", "Not sent: no speech was heard during this hold. Say it again.", words)],
    ["Not sent: a spoken reply started during this hold. Say it again.", sentence("not-sent", "Not sent: a spoken reply started during this hold. Say it again.")],
    ["Voice capture exceeded 60 seconds. Repeat the message in shorter parts.", sentence("capture-limit", "Voice capture exceeded 60 seconds. Repeat the message in shorter parts.")],
    ...["resend-nothing", "resend-stop", "resend-in-flight", "resend-duplicate", "resend-delivered", "resend-two-parts", "resend-no-recipient",
      "question-notice", "form-not-open", "form-incomplete"].map(reason => ["Sentence for " + reason + ".", sentence(reason, "Sentence for " + reason + ".")] as [string, VoiceCard]),
    ["Nothing to resend. Say it again.", sentence("resend-expired", "Nothing to resend. Say it again.", [{ target: null, text: "check the build" }])],
    ["Steve is already focused.", sentence("focus-notice", "Steve is already focused.", [{ target, text: "focus Steve" }])],
    ["Answer submitted.", { ...base, id: "answer", state: "sent", reason: "voice-answer", detail: "Answer submitted.", parts: [{ target, text: "yes" }] }],
    ["The question could not be answered.", { ...base, id: "unanswered", state: "failed", reason: "voice-answer", detail: "The question could not be answered.", parts: [{ target, text: "yes" }] }],
    ["Inbox action ran.", { ...base, id: "inbox", state: "sent", reason: "inbox-action", detail: "Inbox action ran.", parts: [{ target, text: "approve" }] }],
  ];
  for (const [label, card] of notices) {
    const html = render(card);
    assert.equal(html.match(/class="vc-dismiss"/g)?.length, 1, card.id + ": " + label);
    assert.ok(html.includes(`aria-label="Dismiss: ${label.replaceAll("'", "&#x27;")}"`), card.id + ": " + html);
  }
  // A not-sent notice keeps its way to Recently heard as a link, and still dismisses.
  assert.match(render(notices.find(([, card]) => card.id === "not-sent")![1]), />Recently heard</);
  // A stopped recipient's card keeps its offer beside the Dismiss control.
  const offers = { relaunch: "Relaunch Steve", "follow-up": "Start a follow-up task", "split-relaunch": "Relaunch Steve", "focus-notice": "Relaunch Steve" };
  for (const [id, label] of Object.entries(offers)) assert.ok(render(notices.find(([, card]) => card.id === id)![1]).includes(">" + label + "</button>"), id);
  // Cards still counting down, choosing a recipient, held or stopping need the operator.
  const interactive: VoiceCard[] = [
    { ...base, id: "pending", state: "pending", deadline: Date.now() + 4000, parts: [{ target, text: "check CI" }] },
    { ...base, id: "sending", state: "pending", reason: "delivering", parts: [{ target, text: "check CI" }] },
    { ...base, id: "resolving", state: "resolving", parts: [{ target, text: "check CI" }] },
    { ...base, id: "unsure", state: "unsure", reason: "unaddressed-hold", candidates: picker, parts: words },
    { ...base, id: "focus-unsure", state: "unsure", reason: "focus-unsure", candidates: picker, parts: [{ target: null, text: "focus Steve" }] },
    { ...base, id: "held", state: "held", parts: [{ target, text: "check CI" }] },
    { ...base, id: "held-part", state: "sent", parts: [{ target, text: "check CI", outcome: "sent" }, { target: will, text: "run it", outcome: "held" }] },
    { ...split, id: "stopping", state: "cancelled", parts: [{ target, text: "check CI", outcome: "cancelled" }, { target: will, text: "stop", command: "stop", immediateStop: true }] },
  ];
  for (const card of interactive) assert.doesNotMatch(render(card), /vc-dismiss/, card.id);
  // A surface without the action renders the notice without a control.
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

test("every candidate card puts its rows in one capped list, with the heading, hint and Cancel outside it", () => {
  const agents = Array.from({ length: 20 }, (_, i) => ({ kind: "agent" as const, id: "a" + i, title: "Agent " + i, detail: "" }));
  const questions = agents.map(row => ({ ...row, kind: "question" as const }));
  for (const [reason, candidates, heading] of [["unaddressed-hold", agents, "Who is this for?"], ["focus-unsure", agents, "Focus which?"],
    ["", questions, "Which question?"]] as const) {
    const card: VoiceCard = { id: "many", state: "unsure", reason, deadline: null, openQuestions: 0,
      parts: [{ target: null, text: "check the deploy logs" }], candidates: [...candidates] };
    const html = renderToStaticMarkup(createElement(VoiceCardView, { card, actions, operation }));
    const list = html.match(new RegExp(`<div class="vc-candidates" role="group" aria-label="${heading.replace("?", "\\?")}">(.*?)</div><div class="vc-row">`))?.[1];
    assert.ok(list, heading + " wraps its rows in the capped list");
    assert.equal(list.match(/<button [^>]*class="vc-roster"/g)?.length, 20);
    assert.doesNotMatch(list, />Cancel</);
    assert.match(html, new RegExp(`<b>${heading.replace("?", "\\?")}</b>`));
  }
});

test("half-second and one-second cancel windows render and announce their configured durations", () => {
  const now = performance.now();
  const pending = (windowMs: number, provisionalDeadline = false): DashboardVoiceCard => ({
    id: `window-${windowMs}`, state: "pending", reason: "exact",
    deadline: Date.now() + windowMs, windowMs, localDeadline: now + windowMs, provisionalDeadline,
    parts: [{ target, text: "check CI" }], candidates: [], openQuestions: 0,
  });

  const halfToast = renderToStaticMarkup(createElement(VoiceCardView, { card: pending(500), actions, operation }));
  assert.match(halfToast, /class="vc-seconds"[^>]*>0\.5s<\/span>/);
  const halfProvisional = renderToStaticMarkup(createElement(VoiceCardView, { card: pending(500, true), actions, operation }));
  assert.match(halfProvisional, /class="vc-seconds"[^>]*>≤0\.5s<\/span>/);
  const halfPill = renderToStaticMarkup(createElement(VoiceCardView, { card: pending(500), actions, operation, surface: "pill" }));
  assert.match(halfPill, /class="vc-ring"[^>]*data-fractional=""/);
  assert.match(halfPill, /<span>0\.5<\/span>/);
  const halfAnnouncement = renderToStaticMarkup(createElement(CountdownAnnouncement, { card: pending(500), deadline: now + 500 }));
  assert.match(halfAnnouncement, /This card opened with 0\.5 seconds to cancel or send now\./);

  const oneToast = renderToStaticMarkup(createElement(VoiceCardView, { card: pending(1000), actions, operation }));
  assert.match(oneToast, /class="vc-seconds"[^>]*>1s<\/span>/);
  const onePill = renderToStaticMarkup(createElement(VoiceCardView, { card: pending(1000), actions, operation, surface: "pill" }));
  assert.doesNotMatch(onePill, /data-fractional/);
  assert.match(onePill, /<span>1<\/span>/);
  const oneAnnouncement = renderToStaticMarkup(createElement(CountdownAnnouncement, { card: pending(1000), deadline: now + 1000 }));
  assert.match(oneAnnouncement, /This card opened with 1 second to cancel or send now\./);

  const halfFooter = renderToStaticMarkup(createElement(VoiceAnswerFooter, {
    answer: { id: "a-half", reviewId: "r", selections: null, text: "yes", label: "A · Yes", deadline: Date.now() + 500,
      windowMs: 500, localDeadline: now + 500, switched: false },
    canSubmit: true, act: async () => {},
  }));
  assert.match(halfFooter, /submits in <b>0\.5s<\/b>/);
  const oneFooter = renderToStaticMarkup(createElement(VoiceAnswerFooter, {
    answer: { id: "a-one", reviewId: "r", selections: null, text: "yes", label: "A · Yes", deadline: Date.now() + 1000,
      windowMs: 1000, localDeadline: now + 1000, switched: false },
    canSubmit: true, act: async () => {},
  }));
  assert.match(oneFooter, /submits in <b>1s<\/b>/);
});
