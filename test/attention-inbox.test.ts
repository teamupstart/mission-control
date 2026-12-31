import { ladderDetail } from "./helpers/workflow-ladder.ts";
/**
 * What is at stake: ONE place to drain everything that needs a person.
 *
 * Before this fold there was a chip that opened the first answerable review's session modal.
 * Everything else the operator owed - a run parked on a decision, a second blocked session, a
 * finalization stuck mid-promotion - was found by noticing
 * it. A queue that quietly drops one of those is worse than no queue: it says "you are clear"
 * over work that is stopped.
 *
 * So what is pinned here is what the fold PROMISES. Its sections are fixed and never
 * interleave, because they are different kinds of obligation. Its order inside a section is
 * total, so the same state cannot render two ways. A member's question carries the run context
 * an answerer would otherwise have to go and find - the gap that let someone nudge one
 * competitor of a comparison without knowing it was one. Its total is ANSWERS, not rows. And
 * every review appears exactly once, which is what keeps two agents' option menus in one
 * document from sharing a radio group.
 *
 * The component itself remains covered by source scan rather than rendering because the fold
 * above it is where the ordering and counting decisions live. ReviewCard's vendor stylesheet is
 * now loaded at the browser entry, so server-rendered lane tests can exercise the shared card
 * without teaching the Node runner about CSS.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import type { ReviewItem, Session, Task } from "../src/shared/types.ts";
import { attentionDismissalKeys, foldAttention, foldWhileDismissalsUnknown, ensembleRunContext, INBOX_SECTION_ORDER } from "../src/web/lib/attention.ts";
import type { PipelineCommission, PipelineRun } from "../src/shared/pipeline.ts";
import type { Stall } from "../src/shared/stall.ts";
import { OVERLAY_IDS } from "../src/web/components/Overlay.tsx";
import { mkReport, mkReportControls, reportCardProps } from "./helpers/report-fixture.ts";
import {
  mkEnsembleLink,
  mkEnsembleSummary,
  mkMemberSession,
  mkSession,
  mkTask,
  mkTaskSummary,
} from "./helpers/session-fixture.ts";

function review(over: Partial<ReviewItem> & { id: string; sessionId: string }): ReviewItem {
  return {
    kind: "input",
    title: "Which parser?",
    body: "Which parser should I use?",
    status: "pending",
    response: null,
    createdAt: 1000,
    resolvedAt: null,
    ...over,
  };
}

/** A stall as the daemon serves it: an idle session with an open task, by default. */
function stall(sessionId: string, over: Partial<Stall> = {}): Stall {
  return {
    sessionId,
    kind: "unfinished-work",
    forMs: 21 * 60_000,
    reason: "idle 21m with work unfinished",
    facts: { kind: "unfinished-work", task: { id: "t-1", title: "Fix it" }, queueOpen: 0 },
    fingerprint: '{"kind":"unfinished-work","task":{"id":"t-1","title":"Fix it"},"queueOpen":0}',
    ...over,
  };
}

function fold(over: {
  sessions?: Session[];
  reviews?: ReviewItem[];
  ensembles?: ReturnType<typeof mkEnsembleSummary>[];
}) {
  return foldAttention({
    sessions: over.sessions ?? [],
    reviews: over.reviews ?? [],
    ensembles: over.ensembles ?? [],
  });
}

test("the sections are fixed in order: questions, parked menus, decisions, then the rest", () => {
  const member = mkMemberSession({
    id: "s-member",
    paneDialog: { options: [], highlighted: 0, prompt: "Allow rm -rf?" } as Session["paneDialog"],
    link: { ordinal: 2 },
  });
  const asking = mkSession({ id: "s-ask", name: "Asking" });
  const result = fold({
    sessions: [member, asking],
    reviews: [review({ id: "r-1", sessionId: "s-ask" })],
    ensembles: [
      mkEnsembleSummary({ id: "run-decide", status: "awaiting_decision" }),
      mkEnsembleSummary({ id: "run-stuck", status: "finalizing", error: "ref vanished" }),
      // A healthy run needs nobody and must not appear at all.
      mkEnsembleSummary({ id: "run-fine", status: "running" }),
    ],
  });

  assert.deepEqual(
    result.items.map((item) => item.kind),
    [
      "session_reviews",
      "session_dialog",
      "ensemble_decision",
      "parked_finalization",
    ],
  );
  assert.equal(result.items.filter((i) => i.kind === "ensemble_decision").length, 1);
});

test("nothing that needs nobody is listed, and an empty fleet folds to an empty queue", () => {
  const quiet = fold({
    sessions: [mkSession({ id: "s-1" })],
    ensembles: [mkEnsembleSummary({ status: "running" }), mkEnsembleSummary({ id: "b", status: "completed" })],
  });
  assert.deepEqual(quiet.items, []);
  assert.equal(quiet.total, 0);
});

test("the total counts ANSWERS owed, not rows, so a second question raises it", () => {
  // The chip counted `answerableReviews.length` before this existed. Counting rows instead
  // would make the figure DROP when a session already listed raised a second question.
  const asking = mkSession({ id: "s-ask" });
  const one = fold({ sessions: [asking], reviews: [review({ id: "r-1", sessionId: "s-ask" })] });
  const two = fold({
    sessions: [asking],
    reviews: [
      review({ id: "r-1", sessionId: "s-ask" }),
      review({ id: "r-2", sessionId: "s-ask", createdAt: 2000 }),
    ],
  });
  assert.equal(one.items.length, 1);
  assert.equal(one.total, 1);
  assert.equal(two.items.length, 1, "one session is one row, however many questions it holds");
  assert.equal(two.total, 2);
});

test("a review whose session is gone is not listed", () => {
  const result = fold({
    sessions: [mkSession({ id: "s-live" })],
    reviews: [
      review({ id: "r-live", sessionId: "s-live" }),
      review({ id: "r-dead", sessionId: "s-vanished" }),
    ],
  });
  assert.equal(result.items.length, 1);
  assert.equal(result.total, 1, "the count and the list agree, which is the whole property");
  const item = result.items[0];
  assert.equal(item?.kind === "session_reviews" && item.reviews.length, 1);
});

test("the Inbox joins questions beyond the visible fleet and honors each review's dismissal", () => {
  const ordinary = mkSession({ id: "s-ordinary" });
  const copilot = mkSession({ id: "s-copilot", name: "Copilot", pendingReviews: 3 });
  const original = review({ id: "original", sessionId: copilot.id, waitMode: "message" });
  const replacement = review({ id: "replacement", sessionId: copilot.id, waitMode: "message" });
  const input = {
    sessions: [ordinary],
    reviewSessions: [ordinary, copilot],
    ensembles: [],
    reviews: [
      original,
      replacement,
      { ...original, id: "withdrawn", status: "withdrawn" as const },
      review({ id: "ordinary", sessionId: ordinary.id }),
    ],
    categories: { waitingOnYou: false },
  };
  const result = foldAttention(input);
  const copilotRow = result.items.find((item) => item.kind === "session_reviews" && item.session.id === copilot.id);
  assert.ok(copilotRow?.kind === "session_reviews");
  assert.equal(result.items.length, 2);
  assert.equal(result.total, 3);
  assert.deepEqual(copilotRow.reviews.map((item) => item.id), [original.id, replacement.id]);

  const [key] = attentionDismissalKeys(copilotRow);
  const dismissed = new Map([[key!.itemId, key!.occurrence]]);
  const after = foldAttention({ ...input, dismissed });
  assert.equal(after.total, 2);
  assert.deepEqual(after.items.flatMap((item) => item.kind === "session_reviews" ? item.reviews.map((review) => review.id) : []),
    ["ordinary", "replacement"]);
  assert.equal(foldAttention({ ...input, reviews: [], categories: undefined }).items.length, 0);
});

test("an ensemble member's question carries the run context that answering it needs", () => {
  // G13: the answer surfaces say nothing about the run, so the operator steering candidate 3
  // could not tell they were tilting a comparison.
  const member = mkMemberSession({ id: "s-m", link: { ordinal: 3, maxMembers: 5 } });
  const ordinary = mkSession({ id: "s-o" });
  const result = fold({
    sessions: [member, ordinary],
    reviews: [
      review({ id: "r-m", sessionId: "s-m", createdAt: 1000 }),
      review({ id: "r-o", sessionId: "s-o", createdAt: 2000 }),
    ],
    ensembles: [mkEnsembleSummary({ id: "run-1", title: "Fix the parser" })],
  });
  const [memberItem, ordinaryItem] = result.items;
  assert.equal(
    memberItem?.kind === "session_reviews" && memberItem.context,
    'Best of N "Fix the parser" - candidate 3 of 5',
  );
  assert.equal(
    ordinaryItem?.kind === "session_reviews" && ordinaryItem.context,
    null,
    "an ordinary session gets no run clause invented for it",
  );
});

test("the run context reads off the link before the summary lands, and never says 3 of 3", () => {
  // The denominator is the roster the operator CHOSE. `launchedMembers` climbs wave by wave,
  // so "candidate 3 of 3" on a five-lane run is a sentence that changes meaning while nothing
  // about the member does. And a member exists before its run's SSE summary does.
  const link = mkEnsembleLink({ ordinal: 3, launchedMembers: 3, maxMembers: 5 });
  assert.equal(ensembleRunContext(link, null), "Best of N - candidate 3 of 5");
  assert.equal(
    ensembleRunContext(link, mkEnsembleSummary({ title: "Fix the parser" })),
    'Best of N "Fix the parser" - candidate 3 of 5',
  );
});

test("the oldest wait leads its section, and the order is total", () => {
  const a = mkSession({ id: "s-a", name: "A" });
  const b = mkSession({ id: "s-b", name: "B" });
  const result = fold({
    sessions: [a, b],
    reviews: [
      review({ id: "r-new", sessionId: "s-a", createdAt: 9000 }),
      review({ id: "r-old", sessionId: "s-b", createdAt: 1000 }),
    ],
    ensembles: [
      mkEnsembleSummary({ id: "run-new", status: "awaiting_decision", updatedAt: 9000 }),
      mkEnsembleSummary({ id: "run-old", status: "awaiting_decision", updatedAt: 1000 }),
    ],
  });
  assert.deepEqual(
    result.items.map((item) => item.id),
    ["reviews:s-b", "reviews:s-a", "ensemble-decision:run-old", "ensemble-decision:run-new"],
  );
  // Same state in, same list out: two renders of one fleet must not reshuffle the queue.
  assert.deepEqual(
    fold({
      sessions: [b, a],
      reviews: [
        review({ id: "r-old", sessionId: "s-b", createdAt: 1000 }),
        review({ id: "r-new", sessionId: "s-a", createdAt: 9000 }),
      ],
      ensembles: [
        mkEnsembleSummary({ id: "run-old", status: "awaiting_decision", updatedAt: 1000 }),
        mkEnsembleSummary({ id: "run-new", status: "awaiting_decision", updatedAt: 9000 }),
      ],
    }).items.map((item) => item.id),
    result.items.map((item) => item.id),
  );
});

test("every item id is unique, so no review can be drawn into the document twice", () => {
  // Two option-carrying `input` reviews in one document share a radio group unless each names
  // its own, which `ReviewCard` does by review id. Drawing a review twice defeats that by
  // putting the SAME name on screen twice, and answering one clears the other.
  const member = mkMemberSession({
    id: "s-both",
    // A session can hold both a question and a menu; they are two asks, and both are listed.
    paneDialog: { options: [], highlighted: 0, prompt: "Allow?" } as Session["paneDialog"],
  });
  const result = fold({
    sessions: [member],
    reviews: [
      review({ id: "r-1", sessionId: "s-both" }),
      review({ id: "r-2", sessionId: "s-both", createdAt: 2000 }),
    ],
    ensembles: [mkEnsembleSummary()],
  });
  const ids = result.items.map((item) => item.id);
  assert.equal(new Set(ids).size, ids.length);
  const reviewIds = result.items.flatMap((item) =>
    item.kind === "session_reviews" ? item.reviews.map((r) => r.id) : [],
  );
  assert.deepEqual(reviewIds, ["r-1", "r-2"]);
});

test("permission prompts survive menu filters, previous dismissals and an unavailable dismissal store", () => {
  const options = [{ number: 1, label: "Yes" }, { number: 2, label: "No" }];
  const menu = { prompt: "Allow this command?", options, highlighted: 1 };
  const categories = { parkedMenus: false, waitingOnYou: false };
  const base = { reviews: [], ensembles: [] };
  const question = mkSession({ id: "asking", paneDialog: { ...menu, kind: "question", source: "driver" } });
  const ordinary = foldAttention({ ...base, sessions: [question] }).items[0]!;
  const dismissed = new Map(attentionDismissalKeys(ordinary).map(key => [key.itemId, key.occurrence]));
  assert.equal(foldAttention({ ...base, sessions: [question], categories }).total, 0);
  for (const paneDialog of [
    ...(["permission", "approval", "trust", "plan"] as const).map(kind =>
      ({ ...menu, kind, source: "driver" as const, requestId: "pending" })),
    { ...menu, kind: "question" as const, operatorInboxOnly: true as const },
    menu, // A numbered terminal menu has no reliable kind.
  ]) {
    const session = mkSession({ id: "asking", state: "awaiting_input", paneDialog });
    const input = { ...base, sessions: [session], categories, dismissed };
    const fold = foldAttention(input);
    assert.deepEqual(fold.items.map(row => row.kind), ["session_dialog"]);
    assert.equal(fold.total, 1);
    assert.deepEqual(attentionDismissalKeys(fold.items[0]!), []);
    assert.deepEqual(foldWhileDismissalsUnknown([], [session], undefined, { categories }).items, fold.items);
    assert.deepEqual(foldAttention({ ...input, sessions: [], reviewSessions: [session] }).items, fold.items);
    for (const state of ["exited", "stopping"] as const) {
      assert.equal(foldAttention({ ...input, sessions: [{ ...session, state }] }).total, 0);
    }
  }
});

test("only a nonempty single-choice terminal menu survives filtering and cannot be dismissed", () => {
  const option = { number: 1, label: "Continue" };
  for (const { name, paneDialog, required } of [
    { name: "empty", paneDialog: { options: [], highlighted: 0 }, required: false },
    { name: "one choice", paneDialog: { options: [option], highlighted: 1 }, required: true },
    { name: "multi-select", paneDialog: {
      options: [{ ...option, checked: false }, { number: 2, label: "Retry", checked: true }],
      highlighted: 1, multiSelect: true as const,
    }, required: false },
  ]) {
    const session = mkSession({ id: "terminal", state: "awaiting_input", paneDialog });
    const input = { sessions: [session], reviews: [], ensembles: [] };
    const initial = foldAttention(input);
    assert.deepEqual(initial.items.map(row => row.kind), ["session_dialog"], name);
    const keys = attentionDismissalKeys(initial.items[0]!);
    assert.equal(keys.length, required ? 0 : 1, name);
    const dismissed = new Map(keys.map(key => [key.itemId, key.occurrence]));
    const expected = required ? initial.items : [];
    assert.deepEqual(foldAttention({ ...input, categories: { parkedMenus: false } }).items, expected, name);
    assert.deepEqual(foldAttention({ ...input, dismissed }).items, expected, name);
  }
});

test("EVERY session parked on a pane dialog is listed, and a dead session's menu is not", () => {
  // Reverses phase-4 5.1(c), which listed only ensemble members on the reasoning that an
  // ordinary session parked on a menu "is already amber on the fleet and is not duplicated
  // here". That left the most definitively blocked thing the board can show - a session
  // sitting on a permission prompt - counted by `need you` and absent from the list `to
  // answer` opens, so the header said one thing was stuck and the inbox said nothing was.
  const dialog = { options: [], highlighted: 0, prompt: "Allow?" } as Session["paneDialog"];
  const result = fold({
    sessions: [
      mkMemberSession({ id: "s-member", paneDialog: dialog }),
      mkSession({ id: "s-plain", name: "App Bugfixes", paneDialog: dialog }),
      // `paneDialog` outlives the pane: an exited session carries its last menu for the whole
      // linger window, and nothing can be typed at it.
      mkMemberSession({ id: "s-exited", state: "exited", paneDialog: dialog }),
    ],
  });
  assert.deepEqual(
    result.items.map((item) => item.id),
    ["dialog:s-plain", "dialog:s-member"],
    "ordered by name then id, and the exited session's stale menu is dropped",
  );
  const plain = result.items[0];
  assert.equal(
    plain?.kind === "session_dialog" && plain.context,
    null,
    "an ordinary session gets no run clause invented for it",
  );
  const member = result.items[1];
  assert.equal(
    member?.kind === "session_dialog" && member.context,
    // No summary was folded in, so the clause reads off the link alone - which is what it must
    // do in the seconds after a restart, before the run's SSE summary lands.
    "Best of N - candidate 1 of 3",
    "a member still carries the run context that answering it needs",
  );
});

test("a session amber for a bare lifecycle state gets a row, so the inbox is never empty under a count", () => {
  // The gap that motivated `session_blocked`. `awaiting_input` has exactly two writers - the
  // Claude `Notification` and Codex `PermissionRequest` hook translators - and NEITHER files a
  // review, so these sessions counted in `need you` and produced nothing to open.
  const waiting = mkSession({
    id: "s-wait",
    state: "awaiting_input",
    activity: "Needs approval: Bash",
  });
  const result = fold({ sessions: [waiting] });
  assert.deepEqual(
    result.items.map((item) => item.id),
    ["blocked:s-wait"],
  );
  assert.equal(result.total, 1);
  const item = result.items[0];
  assert.equal(item?.kind === "session_blocked" && item.activity, "Needs approval: Bash");
});

test("the backstop never double-counts a session another section already claimed", () => {
  // `session_blocked` is derived from what sections 2 and 3 did NOT claim. A session that is
  // awaiting_input AND holding a review must be one row, not two, or the inbox inflates.
  const both = mkSession({ id: "s-both", state: "awaiting_input", pendingReviews: 1 });
  const result = fold({ sessions: [both], reviews: [review({ id: "r-1", sessionId: "s-both" })] });
  assert.deepEqual(
    result.items.map((item) => item.kind),
    ["session_reviews"],
  );
  assert.equal(result.total, 1);
});

test("an unconfirmed state is not amber, so it earns no row", () => {
  // `stateDisplay` returns a neutral "running" for a session whose lifecycle reading is not
  // trusted. The fold reads the same predicate, so the two cannot disagree about it.
  const unsure = mkSession({ id: "s-unsure", state: "awaiting_input", stateConfirmed: false });
  assert.deepEqual(fold({ sessions: [unsure] }).items, []);
});

test("a settling session's questions are dropped - nobody is there to hear the answer", () => {
  // `stateDisplay` returns on exited/stopping ABOVE its pendingReviews check, so these were
  // counted by `to answer` and not by `need you`. An exited session holds its reviews for the
  // whole 8s eviction linger, and a `stopping` session whose driver hangs holds them forever.
  for (const state of ["exited", "stopping"] as const) {
    const dying = mkSession({ id: "s-dying", state, pendingReviews: 1 });
    const result = fold({
      sessions: [dying],
      reviews: [review({ id: "r-1", sessionId: "s-dying" })],
    });
    assert.deepEqual(result.items, [], `a ${state} session's reviews are not answerable`);
    assert.equal(result.total, 0);
  }
});

test("a finalization is parked only when it FAILED, not merely because it is promoting", () => {
  const healthy = fold({ ensembles: [mkEnsembleSummary({ status: "finalizing", error: null })] });
  assert.deepEqual(healthy.items, []);
  const stuck = fold({
    ensembles: [mkEnsembleSummary({ status: "finalizing", error: "winner ref missing" })],
  });
  assert.equal(stuck.items[0]?.kind, "parked_finalization");
  assert.equal(
    stuck.items[0]?.kind === "parked_finalization" && stuck.items[0].error,
    "winner ref missing",
  );
});

test("a task with no ensemble link takes the ordinary path", () => {
  const plain = mkSession({ id: "s-1", task: mkTaskSummary({ ensemble: null }) });
  const result = fold({ sessions: [plain], reviews: [review({ id: "r", sessionId: "s-1" })] });
  const item = result.items[0];
  assert.equal(item?.kind === "session_reviews" && item.context, null);
});

// ---- the component, from source (the fold above is the behavioural unit) ----

const inbox = readFileSync(
  fileURLToPath(new URL("../src/web/components/AttentionInbox.tsx", import.meta.url)),
  "utf8",
);

test("the inbox announces itself as a dialog, like every other overlay", () => {
  // `Overlay` leaves `role` undefined unless a caller sets it, and an `aria-label` on a
  // role-less div is dropped by most screen readers. This one carried the label without the
  // role - alone among the modals - so it announced as nothing.
  assert.match(inbox, /role="dialog"/);
  assert.match(inbox, /ariaLabel="Attention inbox"/);
});

test("the two-tone inbox line is actually two tones", () => {
  // The rows end with a `.dim` aside inside `.inbox-line`. When that line was itself --dim the
  // span was a no-op and the sentence rendered as one flat run-on.
  const css = readFileSync(new URL("../src/web/styles.css", import.meta.url), "utf8");
  const rule = css.slice(css.indexOf(".inbox-line {"), css.indexOf("}", css.indexOf(".inbox-line {")));
  assert.match(rule, /color: var\(--muted\)/);
  assert.doesNotMatch(rule, /color: var\(--dim\)/, "the aside inside it is --dim; they must differ");
});

test("the inbox is a registered overlay and draws the shared review card", () => {
  assert.ok(OVERLAY_IDS.attention, "the inbox needs its own id, or onlyOpen() cannot match it");
  assert.match(inbox, /<Overlay\s*\n?\s*id=\{OVERLAY_IDS\.attention\}/);
  // Reused, never re-implemented: a second answering surface is a second thing to keep in
  // step with `api.resolveReview` and with the radio-group rule.
  assert.match(inbox, /import \{ ReviewCard \} from "\.\/ReviewModal\.tsx"/);
  assert.match(inbox, /<ReviewCard\s+key=\{review\.id\}\s+review=\{review\}/);
  // The session's note has to ride along with the review. Without it this copy of the shared
  // card is the one surface where Foreman's recommendation silently never appears - the
  // control simply would not render, which looks like the note was never written.
  assert.match(inbox, /<ReviewCard[^/]*note=\{session\.note\}/);
  // So do the checkout listing and the way to open a file. Without them a question opened from
  // the inbox printed its paths as plain text while the same question in the session's own
  // review modal linked them.
  assert.match(inbox, /<ReviewCard[^/]*checkoutPaths=\{checkoutPaths\}\s+onOpenPath=\{openPath\}/);
  assert.match(inbox, /useWorkspacePaths\(files, session\.id, Boolean\(session\.cwd && onOpenPath\)\)/);
  // And the progress rendering is Phase 3's one leaf, not a second row of squares.
  assert.match(inbox, /<EnsembleProgressDots key="progress" summary=\{item\.summary\} \/>/);
});

test("the inbox renders every item kind the fold can produce", () => {
  // A fold that grows a kind the component cannot draw is a silent hole in the queue: the
  // count goes up and nothing appears. `SECTION_TITLES` is a total Record over the union, so
  // the compiler catches the heading - this catches the case arm.
  for (const kind of [
    "ensemble_decision",
    "session_reviews",
    "session_dialog",
    "pipeline_halt",
    "session_blocked",
    "session_stuck",
    "parked_finalization",
    "launch_failure",
    "agent_reports",
  ]) {
    assert.match(inbox, new RegExp(`case "${kind}":`), `${kind} has no arm in the inbox`);
  }
});

test("the inbox heads with the same words as the segment that opens it", () => {
  // It read "N need you" - the OTHER pulse segment's label - so clicking `3 to answer` landed
  // on a panel headed `3 need you` and the operator had to reconcile two labels for one figure
  // at the moment they were trying to drain it.
  // Scoped to the rendered heading, not the file: the comment above it explains what it is
  // deliberately NOT saying, and has to be free to say the words to do that.
  const heading = inbox.slice(inbox.indexOf("<strong>{fold.total"), inbox.indexOf("</strong>"));
  assert.match(heading, /\$\{fold\.total\} to answer/);
  assert.match(heading, /"Nothing to answer"/);
  assert.doesNotMatch(heading, /need you/);
});

test("a deep link closes the inbox; answering in place does not", () => {
  // The item's home is elsewhere - an inbox still covering it hides the thing the click asked
  // for. A review is answered right here, so the modal must NOT close under the operator.
  assert.match(inbox, /const leave = \(go: \(\) => void\) => \(\) => \{\s*onClose\(\);/);
  assert.match(inbox, /onOpenEnsemble=\{\(runId\) => leave\(\(\) => onOpenEnsemble\(runId\)\)\(\)\}/);
  const reviews = inbox.slice(inbox.indexOf('case "session_reviews":'), inbox.indexOf('case "session_dialog":'));
  assert.doesNotMatch(reviews, /onClose/);
});

test("every class the inbox renders has a rule in the stylesheet", () => {
  // There is no linter for a className that lost its rule, so this is it.
  const css = readFileSync(new URL("../src/web/styles.css", import.meta.url), "utf8");
  for (const cls of [
    "attention-inbox",
    "inbox-item",
    "inbox-decision",
    "inbox-reviews",
    "inbox-dialog",
    "inbox-blocked",
    "inbox-halt",
    "inbox-runbook",
    "inbox-parked",
    "inbox-launch-failure",
    "inbox-overflow",
    "inbox-gate",
    "inbox-head",
    "inbox-spacer",
    "inbox-glyph",
    "inbox-meta",
    "inbox-context",
    "inbox-line",
    "inbox-error",
    "inbox-empty",
    "inbox-reports",
    "agent-report-card",
    "agent-report-head",
    "agent-report-toggle",
    "agent-report-meta",
    "agent-report-body",
    "agent-report-link",
    "agent-report-actions",
    // The Stuck card's own classes (`StuckCard.tsx`).
    "inbox-stuck",
    "inbox-stuck-reason",
    "inbox-actions",
    "inbox-message",
    "inbox-message-input",
  ]) {
    assert.ok(css.includes(`.${cls}`), `${cls} has no rule in styles.css`);
  }
});

test("the fold emits its sections in INBOX_SECTION_ORDER, whatever order they are derived in", () => {
  // R24: Questions from agents, Session control requests, Workflow cards, Workflow runs, Parked on a menu, Decisions, Pipeline lifecycle, Pipeline halts,
  // Waiting on you, Stuck, Did not fit, Stuck finalizations, Worktree cleanup, System alerts, Did not start, Replies, Reports.
  assert.deepEqual([...INBOX_SECTION_ORDER], [
    "session_reviews",
    "session_control_request",
    "authoring_card",
    "workflow_run",
    "session_dialog",
    "ensemble_decision",
    "pipeline_commission",
    "pipeline_halt",
    "session_blocked",
    "session_stuck",
    "session_context",
    "parked_finalization",
    "worktree_cleanup",
    "system_alert",
    "launch_failure",
    "voice_replies",
    "agent_reports",
  ]);
  const commission: PipelineCommission = {
    id: "commission-1", taskId: "pipeline-task", provider: "ai-conductor", repoRoot: "/repo",
    correlationId: "commission-1", lifecycle: "authoring", attempts: [], activeAttempt: 1, steps: [],
    currentStep: null, tier: null, track: null, project: null, authoringWorktree: null,
    authoringBranch: null, planSlug: null, handoff: null, linkedRun: null, blocker: null, error: null,
    createdAt: 1, updatedAt: 1, readinessRequired: true,
    readiness: {
      status: "blocked", code: "authentication_required", summary: "GitHub authentication is required",
      checkedCapabilities: ["gh"], retryable: true, remedy: "Authenticate GitHub", diagnostic: null,
      fingerprint: "blocked", permitted: false, checkedAt: "2026-09-04T12:00:00.000Z",
    },
  };
  const halted: PipelineRun = {
    provider: "ai-conductor", repoRoot: "/repo", slug: "fix-the-thing", worktree: "/repo/.worktrees/fix",
    tier: "L", track: "technical", steps: [], lastStep: null,
    halt: { class: "needs-human", reason: "the build review found two blocking defects" },
    group: "halted", prUrl: null, costTokens: null, updatedAt: 5,
  };
  const result = foldAttention({
    sessions: [
      mkSession({ id: "s-control", sessionControlRequest: { id: "control", reason: "Help another session", requestedAt: 1 } }),
      mkSession({ id: "s-ask", name: "Asking" }),
      mkSession({
        id: "s-menu", name: "Menu",
        paneDialog: { options: [], highlighted: 0, prompt: "Allow?" } as Session["paneDialog"],
      }),
      mkSession({ id: "s-amber", name: "Amber", state: "awaiting_input" }),
      mkSession({ id: "s-pipe", name: "Pipe", task: mkTaskSummary({ id: "pipeline-task", kind: "pipeline" }) }),
      mkSession({ id: "s-quiet", name: "Quiet", state: "idle" }),
      mkSession({ id: "s-full", name: "Full", state: "idle", contextNotice: { kind: "turn_overflow", message: "This turn stopped.", at: 2 } }),
    ],
    reviews: [
      review({ id: "r-1", sessionId: "s-ask" }),
      // A workflow authoring card whose requester has gone keeps its own row.
      review({ id: "card-1", sessionId: "s-gone", decisions: [{ id: "workflow-authoring", question: "Publish version 1?", options: [
        { id: "apply", label: "Publish v1" }, { id: "decline", label: "Don't publish" },
      ] }] }),
    ],
    workflowRuns: [{ ...ladderDetail("changes").summary, id: "wf", sessionId: "s-ask",
      attention: { need: "owed", cause: "waiting", since: 1000, stopKey: "wf:owed:review:2" } }],
    stalls: [stall("s-quiet")],
    ensembles: [
      mkEnsembleSummary({ id: "run-stuck", status: "finalizing", error: "ref vanished" }),
      mkEnsembleSummary({ id: "run-decide", status: "awaiting_decision" }),
    ],
    pipelineCommissions: [commission],
    pipelineRuns: [halted],
    reports: [mkReport({ id: "r-1" })],
    voiceReplies: [{
      id: "req-1", sessionId: "s-ask", taskId: null, repository: null, author: { key: "session:s-ask", name: "Asking", residentProfileId: null },
      voiceId: "supertonic-3/F1", channel: "voice", text: "CI is green.", truncated: false, playable: true, filedAt: 1, followUpTaskId: null,
    }],
    tasks: [failedLaunch("t-failed", 1)],
    launchFailures: true,
    worktreeCleanupAttention: {
      issues: [{
        id: "task:dirty", targetKind: "task-checkout", sweepClass: "task-checkout",
        ownership: {
          kind: "task", taskId: "dirty", taskTitle: "Dirty", taskStatus: "done",
          completed: true, active: false, terminal: true, sessionId: null,
          prUrl: null, prNumber: null, prState: null,
        },
        label: "Dirty", repoName: "app", repoRoot: "/repo", branch: "feat/x", path: "/tmp/dirty",
        slotOrdinal: null, checkoutCount: 1, diskBytes: 1024, reason: "dirty checkout",
        risks: ["local-changes"], blockingFiles: [], blockingFilesTotal: 0,
        unpushedCommits: [], unpushedCommitsTotal: 0, cleanable: true, defaultSelected: true, detectedAt: 1,
      }],
      pendingQuestion: null, qaHistory: [], savedSelectedIds: null, resurfaceRevision: 0, lastSweepAt: 1,
    },
    systemNotifications: [{
      id: "backup:scheduled", source: "backup", key: "scheduled", sourceLabel: "Backup", title: "Backup failed",
      summary: "Not writable.", details: null, fingerprint: "EACCES", occurrenceRevision: 1, occurrenceCount: 1,
      firstSeenAt: 1, lastSeenAt: 1, settingsLink: null, canFix: true, canRetry: false, remediationTaskId: null,
      remediationSessionId: null,
    }],
  });
  assert.deepEqual(result.items.map((item) => item.kind), [...INBOX_SECTION_ORDER]);
});

// ---- Stuck rows ----

test("a stall becomes one Stuck row, counted once, directly between Waiting on you and Stuck finalizations", () => {
  const order = [...INBOX_SECTION_ORDER] as string[];
  // Placed by its neighbours, which is how the plan fixes it.
  assert.equal(order.indexOf("session_stuck"), order.indexOf("session_blocked") + 1);
  // A turn that did not fit sits between Stuck and Stuck finalizations.
  assert.equal(order.indexOf("session_context"), order.indexOf("session_stuck") + 1);
  assert.equal(order.indexOf("parked_finalization"), order.indexOf("session_context") + 1);
  const result = foldAttention({
    sessions: [
      mkSession({ id: "s-amber", name: "Amber", state: "awaiting_input" }),
      mkSession({ id: "s-quiet", name: "Quiet", state: "idle" }),
    ],
    reviews: [],
    ensembles: [mkEnsembleSummary({ id: "run-stuck", status: "finalizing", error: "ref vanished" })],
    stalls: [stall("s-quiet")],
  });
  assert.deepEqual(result.items.map((item) => item.id), ["blocked:s-amber", "stuck:s-quiet", "finalization:run-stuck"]);
  assert.equal(result.total, 3);
});

test("without stalls, the fold draws no Stuck rows", () => {
  const sessions = [mkSession({ id: "s-quiet", state: "idle" })];
  assert.deepEqual(foldAttention({ sessions, reviews: [], ensembles: [] }).items, []);
  assert.deepEqual(foldAttention({ sessions, reviews: [], ensembles: [], stalls: [] }).items, []);
});

test("a stuck session that is also amber is drawn under Stuck and not again under Waiting on you", () => {
  const result = foldAttention({
    sessions: [mkSession({ id: "s-1", state: "awaiting_input" })],
    reviews: [],
    ensembles: [],
    stalls: [stall("s-1", { kind: "escalated", reason: "escalated to you 6m ago, still unanswered", facts: { kind: "escalated", text: "Approve?" }, fingerprint: "e" })],
  });
  assert.deepEqual(result.items.map((item) => item.kind), ["session_stuck"]);
  assert.equal(result.total, 1);
});

test("a session with questions keeps its question row beside its Stuck row", () => {
  const result = foldAttention({
    sessions: [mkSession({ id: "s-1", state: "idle" })],
    reviews: [review({ id: "r-1", sessionId: "s-1" })],
    ensembles: [],
    stalls: [stall("s-1")],
  });
  assert.deepEqual(result.items.map((item) => item.kind), ["session_reviews", "session_stuck"]);
  assert.equal(result.total, 2);
});

test("a stall for a session that is gone, leaving, or working draws no row and preserves non-nudge items", () => {
  const working = mkSession({ id: "s-work", name: "Worker", state: "working", openQuestions: 1 });
  const result = foldAttention({
    sessions: [mkSession({ id: "s-exit", state: "exited" }), working],
    reviews: [
      review({ id: "q-work", sessionId: "s-work", waitMode: "message" }),
      review({ id: "plan-work", sessionId: "s-work", kind: "plan-decisions", waitMode: "message", createdAt: 2 }),
    ],
    ensembles: [],
    reports: [mkReport({ id: "r-work", sessionId: "s-work" })],
    stalls: [
      stall("s-exit"),
      stall("s-missing"),
      stall("s-work", { kind: "unfinished-work" }),
      stall("s-work", { kind: "workflow-parked" }),
      stall("s-work", { kind: "escalated" }),
      stall("s-work", { kind: "silent-working" }),
    ],
    inboxRules: true,
    snoozes: new Map([["stuck:s-work", { rule: "escalated", until: 999_999 }]]),
    now: 1,
  });
  assert.deepEqual(result.items.map((item) => item.kind), ["session_reviews", "agent_reports"]);
  assert.equal(result.total, 2, "explicit questions and plan decisions remain counted while nudges are dropped");
  assert.equal(result.toRead, 1, "unread reports remain counted");
  assert.deepEqual(result.snoozedStuck, [], "snoozed Stuck rows are also withdrawn while working");
});

test("a dismissed Stuck row stays dismissed while minutes pass and returns when its facts change", () => {
  const sessions = [mkSession({ id: "s-1", state: "idle" })];
  const first = foldAttention({ sessions, reviews: [], ensembles: [], stalls: [stall("s-1")] });
  const keys = attentionDismissalKeys(first.items[0]!);
  assert.equal(keys.length, 1);
  assert.equal(keys[0]!.itemId, "stuck:s-1");
  const dismissed = new Map(keys.map((key) => [key.itemId, key.occurrence]));
  const later = stall("s-1", { forMs: 55 * 60_000, reason: "idle 55m with work unfinished" });
  const held = foldAttention({ sessions, reviews: [], ensembles: [], stalls: [later], dismissed });
  assert.deepEqual(held.items, []);
  assert.equal(held.total, 0);
  // Dismissed while the session is not amber, nothing else draws it either.
  // Dismissed and then amber (a permission prompt after a dismissed escalation, say): the stall
  // no longer claims it, so the backstop draws it under Waiting on you and to answer counts it.
  const amber = [mkSession({ id: "s-1", state: "awaiting_input" })];
  const amberFold = foldAttention({ sessions: amber, reviews: [], ensembles: [], stalls: [later], dismissed });
  assert.deepEqual(amberFold.items.map((item) => item.id), ["blocked:s-1"]);
  assert.equal(amberFold.total, 1);
  const changed = stall("s-1", { facts: { kind: "unfinished-work", task: { id: "t-2", title: "Other" }, queueOpen: 0 }, fingerprint: "other" });
  assert.deepEqual(
    foldAttention({ sessions, reviews: [], ensembles: [], stalls: [changed], dismissed }).items.map((item) => item.id),
    ["stuck:s-1"],
  );
});

test("Stuck rows lead with the longest stuck", () => {
  const result = foldAttention({
    sessions: [mkSession({ id: "a", state: "idle" }), mkSession({ id: "b", state: "idle" })],
    reviews: [],
    ensembles: [],
    stalls: [stall("a", { forMs: 21 * 60_000 }), stall("b", { forMs: 40 * 60_000 })],
  });
  assert.deepEqual(result.items.map((item) => item.id), ["stuck:b", "stuck:a"]);
});

// ---- agent reports ----

test("reports fold into one row per author, authors ordered by their oldest report", () => {
  const steve = { key: "resident:steve", name: "Steve", residentProfileId: "steve" };
  const carol = { key: "session:s-carol", name: "Carol", residentProfileId: null };
  const result = foldAttention({
    sessions: [],
    reviews: [],
    ensembles: [],
    reports: [
      mkReport({ id: "r-3", author: steve, createdAt: 30 }),
      mkReport({ id: "r-1", author: carol, createdAt: 10 }),
      mkReport({ id: "r-2", author: steve, createdAt: 20 }),
    ],
  });
  assert.deepEqual(result.items.map((item) => item.id), ["agent-reports:session:s-carol", "agent-reports:resident:steve"]);
  const steveRow = result.items[1]!;
  assert.equal(steveRow.kind, "agent_reports");
  if (steveRow.kind === "agent_reports") {
    assert.deepEqual(steveRow.reports.map((r) => r.id), ["r-2", "r-3"]);
    assert.equal(steveRow.authorName, "Steve");
  }
  assert.equal(result.toRead, 3);
  assert.equal(result.total, 0, "a report is never something to answer");
});

test("a replacing report keeps its chain's place in the queue, and read or replaced reports are left out", () => {
  const author = { key: "session:s1", name: "Fix the parser", residentProfileId: null };
  const other = { key: "session:s2", name: "Other", residentProfileId: null };
  const result = foldAttention({
    sessions: [],
    reviews: [],
    ensembles: [],
    reports: [
      mkReport({ id: "r-1", author, createdAt: 10, supersededBy: "r-4" }),
      mkReport({ id: "r-2", author: other, createdAt: 20 }),
      mkReport({ id: "r-3", author: other, createdAt: 25, readAt: 26, readBy: "mark-read" }),
      // r-4 replaced r-1: posted last, but it keeps r-1's place ahead of r-2.
      mkReport({ id: "r-4", author, createdAt: 40, rootId: "r-1", rootCreatedAt: 10, version: 2 }),
    ],
  });
  assert.deepEqual(result.items.map((item) => item.id), ["agent-reports:session:s1", "agent-reports:session:s2"]);
  assert.equal(result.toRead, 2);
  const first = result.items[0]!;
  if (first.kind === "agent_reports") assert.deepEqual(first.reports.map((r) => r.id), ["r-4"]);
});

test("opening a report changes neither to read nor to answer", () => {
  const unopened = foldAttention({ sessions: [], reviews: [], ensembles: [], reports: [mkReport({ id: "r-1" })] });
  const opened = foldAttention({ sessions: [], reviews: [], ensembles: [], reports: [mkReport({ id: "r-1", openedAt: 5 })] });
  assert.deepEqual([opened.toRead, opened.total], [unopened.toRead, unopened.total]);
  assert.equal(opened.toRead, 1);
});

test("a report claims no session: an amber session with a report is still Waiting on you", () => {
  const result = foldAttention({
    sessions: [mkSession({ id: "s1", name: "Amber", state: "awaiting_input" })],
    reviews: [],
    ensembles: [],
    reports: [mkReport({ id: "r-1", sessionId: "s1" })],
  });
  assert.deepEqual(result.items.map((item) => item.kind), ["session_blocked", "agent_reports"]);
  assert.equal(result.total, 1);
  assert.equal(result.toRead, 1);
});

test("agent_reports is the final fold kind, after Replies, Did not start, System alerts, and Worktree cleanup, which follows parked_finalization", () => {
  const order: readonly string[] = INBOX_SECTION_ORDER;
  assert.equal(order.at(-1), "agent_reports");
  // Replies sit directly before Reports: both are something to read.
  assert.equal(order[order.indexOf("agent_reports") - 1], "voice_replies");
  assert.equal(order[order.indexOf("voice_replies") - 1], "launch_failure");
  assert.equal(order[order.indexOf("launch_failure") - 1], "system_alert");
  assert.equal(order[order.indexOf("system_alert") - 1], "worktree_cleanup");
  assert.equal(order[order.indexOf("worktree_cleanup") - 1], "parked_finalization");
  // Whether or not a later phase's `session_stuck` is present, nothing follows Reports in the
  // fold, so the inbox's own Snoozed heading is always the next one.
  assert.ok(!order.slice(order.indexOf("agent_reports") + 1).length);
});

test("a dismissal of an unrelated row leaves the Reports row and the to read figure in place", () => {
  const amber = mkSession({ id: "s-amber", name: "Amber", state: "awaiting_input" });
  const withoutDismissal = foldAttention({ sessions: [amber], reviews: [], ensembles: [], reports: [mkReport({ id: "r-1" })] });
  const blocked = withoutDismissal.items.find((item) => item.kind === "session_blocked")!;
  const dismissed = new Map(attentionDismissalKeys(blocked).map((key) => [key.itemId, key.occurrence]));
  assert.ok(dismissed.size > 0, "precondition: a real, non-empty dismissal");
  const result = foldAttention({ sessions: [amber], reviews: [], ensembles: [], reports: [mkReport({ id: "r-1" })], dismissed });
  assert.deepEqual(result.items.map((item) => item.kind), ["agent_reports"], "the dismissed row left, the report stayed");
  assert.equal(result.toRead, 1);
  assert.equal(result.total, 0);
  // Even a dismissal recorded under the report row's own id does not hide it: Mark read is how it leaves.
  const ownId = foldAttention({
    sessions: [], reviews: [], ensembles: [], reports: [mkReport({ id: "r-1" })],
    dismissed: new Map([["agent-reports:session:s1", ""]]),
  });
  assert.equal(ownId.toRead, 1);
});

test("a pending control request leaves the inbox and answer count when granted, stopping, or exited", () => {
  const asker = mkSession({
    state: "idle",
    sessionControlEnabled: false,
    sessionControlRequest: { id: "request", requestedAt: 1, reason: "Help another session" },
  });
  const fold = (session: Session) =>
    foldAttention({ sessions: [session], reviews: [], ensembles: [] });

  const pending = fold(asker);
  assert.deepEqual(pending.items.map((item) => item.kind), ["session_control_request"]);
  assert.equal(pending.total, 1);

  // Keep the same pending request on every snapshot so each suppression condition stands alone.
  for (const session of [
    { ...asker, sessionControlEnabled: true },
    { ...asker, state: "stopping" },
    { ...asker, state: "exited" },
  ] as const) {
    const result = fold(session);
    assert.deepEqual(result.items, [], `rows for ${session.state} with control=${session.sessionControlEnabled}`);
    assert.equal(result.total, 0, `answers for ${session.state} with control=${session.sessionControlEnabled}`);
  }
});

test("while dismissals are unknown, control requests and unread reports remain actionable", () => {
  const asker = mkSession({ id: "asker", state: "awaiting_input",
    sessionControlRequest: { id: "request", requestedAt: 1, reason: "Help another session" } });
  const held = foldWhileDismissalsUnknown(
    [mkReport({ id: "r-1" }), mkReport({ id: "r-2", readAt: 3, readBy: "mark-read" })],
    [asker, mkSession({ id: "other", state: "awaiting_input" })],
  );
  assert.deepEqual(held.items.map((item) => item.kind), ["session_control_request", "agent_reports"]);
  assert.equal(held.toRead, 1);
  assert.equal(held.total, 1);
  // With no reports passed ("Agent reports are listed in the inbox" off), the held fold is empty.
  assert.deepEqual(foldWhileDismissalsUnknown(undefined), { items: [], total: 0, toRead: 0 });
});

test("a held inbox says its answers are held rather than that there is nothing to answer", async () => {
  const { createElement } = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { AttentionInbox } = await import("../src/web/components/AttentionInbox.tsx");
  const { withOverlayHost } = await import("./helpers/overlay-host.ts");
  const draw = (held: boolean) => renderToStaticMarkup(withOverlayHost(createElement(AttentionInbox, {
    fold: foldWhileDismissalsUnknown([mkReport({ id: "r-1" })]),
    onClose: () => {},
    onDismiss: async () => null,
    onOpenEnsemble: () => {},
    onOpenSession: () => {},
    reports: mkReportControls().controls,
    held,
  })));
  const heldHtml = draw(true);
  assert.match(heldHtml, /<strong>Answers held<\/strong>/);
  assert.match(heldHtml, /once your inbox dismissals can be read/);
  assert.doesNotMatch(heldHtml, /Nothing to answer/);
  assert.match(heldHtml, /<div class="inbox-split-heading"><span aria-hidden="true">Reports<\/span>/);
  assert.match(draw(false), /<strong>Nothing to answer<\/strong>/);
});

test("with no reports passed the fold is the one every older caller gets", () => {
  const result = foldAttention({ sessions: [], reviews: [], ensembles: [] });
  assert.deepEqual(result, { items: [], total: 0, toRead: 0 });
});

test("the inbox lists Stuck finalizations under Opens elsewhere, then Reports, then Snoozed", async () => {
  const { createElement } = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { AttentionInbox } = await import("../src/web/components/AttentionInbox.tsx");
  const { withOverlayHost } = await import("./helpers/overlay-host.ts");
  const snoozedSession = mkSession({ id: "s-snooze", name: "Snoozer" });
  const report = mkReport({
    id: "r-7", title: "Build failure diagnosed", version: 2, rootId: "r-6",
    author: { key: "resident:steve", name: "Steve", residentProfileId: "steve" },
  });
  const result = foldAttention({
    sessions: [snoozedSession],
    reviews: [],
    ensembles: [mkEnsembleSummary({ id: "run-stuck", status: "finalizing", error: "ref vanished" })],
    reports: [report],
  });
  const draw = (fold: ReturnType<typeof foldAttention>, openReportId: string | null) => renderToStaticMarkup(
    withOverlayHost(createElement(AttentionInbox, {
      fold,
      snoozed: [{ review: review({ id: "q-snoozed", sessionId: "s-snooze" }), session: snoozedSession }],
      onClose: () => {},
      onDismiss: async () => null,
      onOpenEnsemble: () => {},
      onOpenSession: () => {},
      reports: mkReportControls(openReportId).controls,
    })),
  );
  const html = draw(result, null);
  const groups = [...html.matchAll(/role="group" aria-label="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(groups, ["Opens elsewhere", "Reports", "Snoozed"]);
  // The report selected but not open: the title is the toggle, with the author, and the chain's
  // note; no body, no Mark read.
  const collapsed = draw(foldAttention({ sessions: [], reviews: [], ensembles: [], reports: [report] }), null);
  assert.match(collapsed, /aria-expanded="false"[^>]*data-inbox-action="toggle"[^>]*>Build failure diagnosed<\/button>/);
  assert.match(collapsed, /updated 1 time</);
  assert.doesNotMatch(collapsed, /data-inbox-action="mark-read"/);
  // A report row has no Dismiss: Mark read is how it leaves.
  assert.match(collapsed, /aria-label="Reports from Steve"/);
  assert.doesNotMatch(collapsed, /Dismiss Steve from the inbox/);
  assert.match(collapsed, /1 to read/);
  // The open card is the one the dashboard's `openReportId` names, and only that one has Mark read.
  const open = draw(result, "r-7");
  assert.match(open, /aria-expanded="true"[^>]*data-inbox-action="toggle"[^>]*>Build failure diagnosed<\/button>/);
  assert.match(open, /data-inbox-action="mark-read"[^>]*>Mark read<\/button>/);
});

test("a report opened from a notification that no section lists is listed alone above the sections", async () => {
  const { createElement } = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { AttentionInbox } = await import("../src/web/components/AttentionInbox.tsx");
  const { withOverlayHost } = await import("./helpers/overlay-host.ts");
  const read = mkReport({ id: "r-9", title: "Old news", body: "Already **read**.", readAt: 5, readBy: "mark-read" });
  const fold = foldAttention({ sessions: [], reviews: [], ensembles: [mkEnsembleSummary({ id: "run-stuck", status: "finalizing", error: "ref vanished" })] });
  const draw = (pinned: Parameters<typeof AttentionInbox>[0]["pinned"]) => renderToStaticMarkup(
    withOverlayHost(createElement(AttentionInbox, {
      fold,
      onClose: () => {},
      onDismiss: async () => null,
      onOpenEnsemble: () => {},
      onOpenSession: () => {},
      reports: mkReportControls("r-9").controls,
      pinned,
    })),
  );
  const html = draw({ status: "ready", report: read });
  const groups = [...html.matchAll(/role="group" aria-label="([^"]+)"/g)].map((m) => m[1]);
  // Above every section, and outside the fold: no Reports heading, no to read figure.
  assert.deepEqual(groups, ["Opened from a notification", "Opens elsewhere"]);
  assert.match(html, /role="option" aria-selected="true"[^>]*data-entry-key="pinned:r-9"/);
  assert.match(html, /<strong>read<\/strong>/);
  assert.doesNotMatch(html, /\d+ to read/);
  // A read report has nothing left to mark.
  assert.doesNotMatch(html, /data-inbox-action="mark-read"/);
  assert.match(draw({ status: "failed" }), /role="alert">This report could not be loaded\.</);
});

test("an open report shows its body, its link and Mark read", async () => {
  const { createElement } = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { ReportCard } = await import("../src/web/components/ReportCard.tsx");
  const html = renderToStaticMarkup(createElement(ReportCard, {
    report: mkReport({ id: "r-1", body: "The **cache** was stale.", url: "https://github.com/o/r/pull/1",
      document: { name: "report.html", kind: "html" } }),
    open: true,
    ...reportCardProps(),
    now: 1,
  }));
  assert.match(html, /aria-expanded="true"/);
  assert.match(html, /<strong>cache<\/strong>/);
  assert.match(html, /href="https:\/\/github.com\/o\/r\/pull\/1"/);
  assert.match(html, /Attached: report.html/);
  assert.match(html, /data-inbox-action="mark-read"[^>]*>Mark read<\/button>/);
  assert.doesNotMatch(html, /updated \d+ time/, "a first report replaced nothing");
});

// ---- report noise controls (Phase 7): mutes and Mark all read ----

test("a muted author's reports leave the Reports section and to read, unread, and come back when unmuted", () => {
  const loud = { key: "session:s-loud", name: "Loud", residentProfileId: null };
  const reports = [mkReport({ id: "r-1", author: loud }), mkReport({ id: "r-2", author: loud }), mkReport({ id: "r-3" })];
  const muted = foldAttention({ sessions: [], reviews: [], ensembles: [], reports, mutedAuthors: new Set([loud.key]) });
  assert.deepEqual(muted.items.map((item) => item.id), ["agent-reports:session:s1"]);
  assert.equal(muted.toRead, 1);
  assert.equal(muted.total, 0);
  assert.ok(reports.every((report) => report.readAt === null), "hidden, not read");
  const unmuted = foldAttention({ sessions: [], reviews: [], ensembles: [], reports, mutedAuthors: new Set() });
  assert.equal(unmuted.toRead, 3);
  // The held fold applies the same mute.
  assert.equal(foldWhileDismissalsUnknown(reports, [], new Set([loud.key])).toRead, 1);
  assert.equal(foldWhileDismissalsUnknown(reports).toRead, 3);
});

async function drawInbox(
  fold: ReturnType<typeof foldAttention>,
  controls: ReturnType<typeof mkReportControls>["controls"],
  pinned: import("../src/web/components/AttentionInbox.tsx").PinnedReport | null = null,
): Promise<string> {
  const { createElement } = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { AttentionInbox } = await import("../src/web/components/AttentionInbox.tsx");
  const { withOverlayHost } = await import("./helpers/overlay-host.ts");
  return renderToStaticMarkup(
    withOverlayHost(createElement(AttentionInbox, {
      fold,
      onClose: () => {},
      onDismiss: async () => null,
      onOpenEnsemble: () => {},
      onOpenSession: () => {},
      reports: controls,
      pinned,
    })),
  );
}

test("the Reports heading carries Mark all read, click-only, once however many authors are listed", async () => {
  const reports = [
    mkReport({ id: "r-1", author: { key: "session:a", name: "Ada", residentProfileId: null } }),
    mkReport({ id: "r-2", author: { key: "session:b", name: "Bea", residentProfileId: null } }),
  ];
  const html = await drawInbox(foldAttention({ sessions: [], reviews: [], ensembles: [], reports }), mkReportControls().controls);
  assert.equal((html.match(/data-inbox-action="mark-all-read"/g) ?? []).length, 1);
  assert.match(html, /<div class="inbox-split-heading"><span aria-hidden="true">Reports<\/span>(?:<span[^>]*>)?<button[^>]*data-inbox-action="mark-all-read"[^>]*>Mark all read<\/button>/);
  assert.match(html, /Mark the 2 listed reports read/);
  // No Reports section, no Mark all read.
  const none = await drawInbox(foldAttention({ sessions: [], reviews: [], ensembles: [] }), mkReportControls().controls);
  assert.doesNotMatch(none, /mark-all-read/);
});

test("a listed report offers Mute; a muted author's report opened from its notification says it is muted instead", async () => {
  const loud = { key: "session:s-loud", name: "Loud", residentProfileId: null };
  const report = mkReport({ id: "r-1", author: loud, title: "Too many words" });
  // Listed and open: Mute, named for the author.
  const listed = await drawInbox(
    foldAttention({ sessions: [], reviews: [], ensembles: [], reports: [report] }),
    mkReportControls("r-1").controls,
  );
  assert.match(listed, /data-inbox-action="mute"[^>]*>Mute Loud&#x27;s reports<\/button>/);
  assert.doesNotMatch(listed, /reports are muted/);
  // Muted since the notification arrived: no Reports row for it, no to read figure, the card on its
  // own in the band, readable, with no Mute and a line saying where Unmute is.
  const muted = new Set([loud.key]);
  const fold = foldAttention({ sessions: [], reviews: [], ensembles: [], reports: [report], mutedAuthors: muted });
  const band = await drawInbox(fold, mkReportControls("r-1", undefined, muted).controls, { status: "ready", report });
  const groups = [...band.matchAll(/role="group" aria-label="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(groups, ["Opened from a notification"]);
  assert.doesNotMatch(band, /Reports from Loud/);
  assert.doesNotMatch(band, /\d+ to read/, "no to read figure");
  assert.match(band, /What I found\./, "its body is readable");
  assert.doesNotMatch(band, /data-inbox-action="mute"/);
  assert.match(band, /Loud&#x27;s reports are muted, so they raise no notification and are not listed in the\s+inbox\. Unmute in Settings &gt; Reports\./);
  // Still unread, so Mark read is still there.
  assert.match(band, /data-inbox-action="mark-read"/);
});

test("with voice on, a Stuck row drawn by the inbox is headed by the title with the quoted call sign, named by the title, and hinted by the call sign", async () => {
  const { createElement } = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { AttentionInbox } = await import("../src/web/components/AttentionInbox.tsx");
  const { FeatureFlagsContext } = await import("../src/web/useFeatureFlag.ts");
  const { VoiceHintsContext } = await import("../src/web/lib/agent-names.ts");
  const { withOverlayHost } = await import("./helpers/overlay-host.ts");
  const session = mkSession({
    id: "s-granite", name: "fix-parser", state: "idle",
    task: mkTaskSummary({ id: "t-granite", title: "Fix the parser", callSign: "Granite" }),
  });
  const result = foldAttention({
    sessions: [session], reviews: [], ensembles: [],
    stalls: [stall("s-granite", {
      kind: "unfinished-work",
      reason: "idle 21m with work unfinished",
      facts: { kind: "unfinished-work", task: { id: "t-granite", title: "Fix the parser" }, queueOpen: 0 },
      fingerprint: "g",
    })],
  });
  assert.deepEqual(result.items.map((item) => item.kind), ["session_stuck"]);
  const draw = (voice: boolean) => renderToStaticMarkup(
    createElement(FeatureFlagsContext.Provider, { value: { enableAll: false, overrides: { voice } } },
      createElement(VoiceHintsContext.Provider, { value: true },
        withOverlayHost(createElement(AttentionInbox, {
          fold: result,
          onClose: () => {},
          onDismiss: async () => null,
          onOpenEnsemble: () => {},
          onOpenSession: () => {},
          reports: mkReportControls(null).controls,
        })))),
  );
  const html = draw(true);
  const stuck = html.match(/<section[^>]*class="inbox-item inbox-stuck"[\s\S]*?<\/section>/)![0];
  const head = stuck.match(/<header class="inbox-head">([\s\S]*?)<\/header>/)![1]!;
  // The header: the title on its own line, then the call sign in quotes on the line below, never
  // the call sign alone.
  assert.match(head, /<strong class="inbox-head-name">Fix the parser<\/strong>/);
  assert.match(head, /<div class="inbox-head-facts"><span class="cs-mark cs-inline">[\s\S]*?<span class="sr-only">Call sign <\/span>&quot;Granite&quot;<\/span>/);
  assert.doesNotMatch(head, />Granite<\/strong>/);
  // Accessible names follow the visible title.
  assert.match(stuck, /aria-label="Fix the parser is stuck"/);
  assert.match(stuck, /aria-label="Dismiss Fix the parser from the inbox"/);
  assert.match(stuck, /<textarea[^>]*aria-label="Message Fix the parser"/);
  // Spoken hints address the call sign, which is what the operator says.
  assert.match(stuck, /Granite, continue/i);
  assert.doesNotMatch(stuck, /Fix the parser, continue/i);

  // Voice off: the title alone, with no pill.
  const off = draw(false).match(/<section[^>]*class="inbox-item inbox-stuck"[\s\S]*?<\/section>/)![0];
  assert.match(off, /<header class="inbox-head">[\s\S]*?<strong class="inbox-head-name">Fix the parser<\/strong>/);
  assert.doesNotMatch(off, /cs-mark/);
  assert.match(off, /aria-label="Fix the parser is stuck"/);
});

test("with voice on, an inbox row whose call sign reads the same as its title still draws the quoted call sign", async () => {
  const { createElement } = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { AttentionInbox } = await import("../src/web/components/AttentionInbox.tsx");
  const { FeatureFlagsContext } = await import("../src/web/useFeatureFlag.ts");
  const { withOverlayHost } = await import("./helpers/overlay-host.ts");
  const session = mkSession({
    id: "s-same", name: "granite-session", state: "idle",
    task: mkTaskSummary({ id: "t-same", title: "Granite", callSign: "Granite" }),
  });
  const result = foldAttention({ sessions: [session], reviews: [review({ id: "q-same", sessionId: "s-same" })], ensembles: [] });
  const draw = (overrides: Record<string, boolean>) => renderToStaticMarkup(
    createElement(FeatureFlagsContext.Provider, { value: { enableAll: false, overrides } },
      withOverlayHost(createElement(AttentionInbox, {
        fold: result,
        onClose: () => {},
        onDismiss: async () => null,
        onOpenEnsemble: () => {},
        onOpenSession: () => {},
        reports: mkReportControls(null).controls,
      }))),
  );
  // The list row leads with the call sign chip, then the title.
  const split = draw({ voice: true });
  assert.match(split, /<span class="inbox-subject"><span class="cs-mark cs-chip">[\s\S]*?&quot;Granite&quot;<\/span><strong class="inbox-subject-name" aria-describedby="[^"]+">Granite<\/strong><span id="[^"]+" class="tt-desc">Granite<\/span>/);
  // The pane header: the title on its own line, the call sign on the line below.
  assert.match(split, /<strong class="inbox-head-name">Granite<\/strong>[\s\S]*?<div class="inbox-head-facts"><span class="cs-mark cs-inline">[\s\S]*?&quot;Granite&quot;<\/span>/);
  // Voice off: the title alone.
  assert.doesNotMatch(draw({ voice: false }), /cs-mark/);
});

// ---- Did not start (`inbox-launch-failures` flag) ----

function failedLaunch(id: string, at: number, over: Partial<Task> = {}): Task {
  return mkTask({
    id,
    kind: "chat",
    title: "Plan the CSS skins work",
    intent: "Plan the CSS skins work, then report back.",
    status: "failed",
    sessionId: null,
    error: "git fetch origin failed: no such repository",
    launchFailure: { at, phase: "prepare", dismissedAt: null, reportTaskId: null, residentProfileId: null, sessionKept: false },
    ...over,
  });
}

async function drawLaunchFailures(tasks: Task[], props: Record<string, unknown> = {}): Promise<string> {
  const { createElement } = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { AttentionInbox } = await import("../src/web/components/AttentionInbox.tsx");
  const { LaunchFailureProvider } = await import("../src/web/components/LaunchFailures.tsx");
  const { withOverlayHost } = await import("./helpers/overlay-host.ts");
  const controls = { tasks, openReport: () => {}, launchResident: () => {}, openProfile: () => {}, openSession: () => {} };
  return renderToStaticMarkup(createElement(LaunchFailureProvider, { value: controls }, withOverlayHost(createElement(AttentionInbox, {
    fold: foldAttention({ sessions: [], reviews: [], ensembles: [], tasks, launchFailures: true }),
    onClose: () => {},
    onDismiss: async () => null,
    onOpenEnsemble: () => {},
    onOpenSession: () => {},
    onShowLaunchFailure: () => {},
    reports: mkReportControls().controls,
    ...props,
  }))));
}

test("a Did not start row says what failed, why, how often, and what Mission Control does next", async () => {
  const tasks = [failedLaunch("a1", Date.now() - 120_000), failedLaunch("a2", Date.now() - 90_000)];
  const html = await drawLaunchFailures(tasks);
  assert.match(html, /<strong>Nothing to answer<\/strong>/, "never counted as an answer owed");
  assert.match(html, / · 1 did not start/);
  assert.match(html, /<div class="inbox-split-heading"><span aria-hidden="true">Did not start<\/span>/);
  assert.match(html, /aria-label="Plan the CSS skins work did not start"/);
  assert.match(html, /chat · stopped while provisioning/);
  assert.match(html, /git fetch origin failed: no such repository/);
  assert.match(html, /2 attempts failed the same way, the last 1m ago\./);
  assert.match(html, /Nothing will retry it until you press Retry\./);
  // The launch failure's own actions: Dismiss is the failure's, never the inbox's.
  assert.match(html, />Show<\/button>/);
  assert.match(html, />Retry<\/button>/);
  assert.match(html, />Report bug<\/button>/);
  assert.match(html, />Dismiss<\/button>/);
  assert.doesNotMatch(html, /from the inbox"/);
});

test("each outcome's Did not start row says what Mission Control will do next", async () => {
  const returned = await drawLaunchFailures([failedLaunch("r", 1, { kind: "ship", status: "backlog" })]);
  assert.match(returned, /It is back in the Backlog and starts again on its next dispatch\./);
  assert.doesNotMatch(returned, />Retry<\/button>/);
  const kept = await drawLaunchFailures([failedLaunch("k", 1, { sessionId: "s-kept" })]);
  assert.match(kept, /Its session was kept, so nothing will retry it/);
  assert.match(kept, />Open<\/button>/);
  // Kept with no bound session: no Open button, so the next step must not ask for one.
  const unbound = await drawLaunchFailures([failedLaunch("u", 1, {
    launchFailure: { at: 1, phase: "launch", dismissedAt: null, reportTaskId: null, residentProfileId: null, sessionKept: true },
  })]);
  assert.match(unbound, /Wait for its session to appear on the board, or dismiss this/);
  assert.doesNotMatch(unbound, /Open the session/);
  assert.doesNotMatch(unbound, />Open<\/button>/);
  assert.doesNotMatch(unbound, />Retry<\/button>/);
  const resident = await drawLaunchFailures([failedLaunch("w", 1, {
    kind: "resident", workspaceKind: "resident-workspace", title: "Agent Wrangler",
    launchFailure: { at: 1, phase: "launch", dismissedAt: null, reportTaskId: null, residentProfileId: "p1", sessionKept: false },
  })]);
  assert.match(resident, /Nothing will launch it again until you press Launch again or launch its profile\./);
  assert.match(resident, />Launch again<\/button>/);
});

test("the inbox opens on the Did not start row an entry point asks for", async () => {
  const { launchFailureItemId } = await import("../src/web/lib/attention.ts");
  const tasks = [failedLaunch("old", 1), failedLaunch("new", 2, { title: "Rename the helper", error: "worktree add failed" })];
  const newest = foldAttention({ sessions: [], reviews: [], ensembles: [], tasks, launchFailures: true }).items.at(-1)!;
  assert.equal(newest.kind, "launch_failure");
  const key = launchFailureItemId((newest as Extract<typeof newest, { kind: "launch_failure" }>).group);
  const html = await drawLaunchFailures(tasks, { focusEntryKey: key });
  const selected = /role="option" aria-selected="true"[^>]*data-entry-key="([^"]*)"/.exec(html)?.[1] ?? "";
  assert.match(selected, /^launch-failure:/);
  assert.match(selected, /Rename the helper/);
  assert.doesNotMatch(selected, /Plan the CSS skins work/);
  assert.match(html, /aria-label="Rename the helper did not start"/);
});

// ---- Did not fit rows ----

test("a turn refused as too long is one Did not fit row per session, replaced by each refusal, claiming its paused resident from the backstop", () => {
  const notice = { kind: "turn_overflow" as const, message: "This turn stopped: the request was about 1,080,117 tokens.", at: 5 };
  const session = mkSession({ id: "s-full", name: "Full", state: "idle", task: mkTaskSummary({ id: "t-full", kind: "resident" }), contextNotice: notice });
  const run = { taskId: "t-full", loopState: "paused", pauseReason: "Paused: its last turn did not fit the model's context window" };
  const fold = (over: Partial<Session> = {}, dismissed?: Map<string, string>) => foldAttention({
    sessions: [{ ...session, ...over }],
    reviews: [],
    ensembles: [],
    residentRuns: [run as never],
    ...(dismissed ? { dismissed } : {}),
  });
  const first = fold();
  assert.deepEqual(first.items.map((item) => item.id), ["context:s-full"], "never drawn again under Waiting on you");
  assert.equal(first.items[0]!.kind === "session_context" && first.items[0]!.notice.message, notice.message);
  // A dropped-connectors notice is the console's and the Residents page's, not the inbox's.
  const dropped = fold({ contextNotice: { kind: "connectors_dropped", message: "Copilot started with Mission Control's tools only.", at: 1 } });
  assert.deepEqual(dropped.items.map((item) => item.kind), ["session_blocked"]);
  // Dismissed, it stays away until the next refusal.
  const [key] = attentionDismissalKeys(first.items[0]!);
  const dismissed = new Map([[key!.itemId, key!.occurrence]]);
  assert.deepEqual(fold({}, dismissed).items.map((item) => item.id), []);
  assert.deepEqual(fold({ contextNotice: { ...notice, at: 6 } }, dismissed).items.map((item) => item.id), ["context:s-full"]);
});

// ---- Worktree cleanup rows ----

test("worktree_cleanup folds as 1 To answer item, hides while a question is pending, and resurfaces on change or Q&A answer", () => {
  const issue = (id: string, over: Record<string, unknown> = {}) => ({
    id,
    targetKind: "task-checkout" as const,
    sweepClass: "task-checkout" as const,
    ownership: {
      kind: "task" as const,
      taskId: id.replace(/^task:/, ""),
      taskTitle: id,
      taskStatus: "done" as const,
      completed: true,
      active: false,
      terminal: true,
      sessionId: null,
      prUrl: null,
      prNumber: null,
      prState: null,
    },
    label: id,
    repoName: "app",
    repoRoot: "/repo/app",
    branch: "feat/demo",
    path: `/tmp/${id}`,
    slotOrdinal: null,
    checkoutCount: 1,
    diskBytes: 1024,
    reason: "checkout has uncommitted changes",
    risks: ["local-changes" as const],
    blockingFiles: [],
    blockingFilesTotal: 0,
    unpushedCommits: [],
    unpushedCommitsTotal: 0,
    cleanable: true,
    defaultSelected: true,
    detectedAt: 1000,
    ...over,
  });

  const baseState = {
    issues: [issue("task:a"), issue("task:b")],
    pendingQuestion: null,
    qaHistory: [],
    savedSelectedIds: null,
    resurfaceRevision: 0,
    lastSweepAt: 2000,
  };

  const open = foldAttention({
    sessions: [],
    reviews: [],
    ensembles: [],
    worktreeCleanupAttention: baseState,
  });
  assert.deepEqual(open.items.map((item) => [item.kind, item.id]), [["worktree_cleanup", "worktree-cleanup"]]);
  assert.equal(open.total, 1);
  assert.equal(open.toRead, 0);

  const asking = foldAttention({
    sessions: [],
    reviews: [],
    ensembles: [],
    worktreeCleanupAttention: {
      ...baseState,
      pendingQuestion: { id: "q-1", question: "Safe to remove?", askedAt: 2500 },
    },
  });
  assert.equal(asking.items.length, 0);
  assert.equal(asking.total, 0);

  const muted = foldAttention({
    sessions: [],
    reviews: [],
    ensembles: [],
    categories: { worktreeCleanup: false },
    worktreeCleanupAttention: baseState,
  });
  assert.equal(muted.items.length, 0);
  assert.equal(muted.total, 0);

  const [key] = attentionDismissalKeys(open.items[0]!);
  assert.equal(key?.itemId, "worktree-cleanup");
  const dismissed = new Map([[key!.itemId, key!.occurrence]]);
  assert.equal(
    foldAttention({ sessions: [], reviews: [], ensembles: [], dismissed, worktreeCleanupAttention: baseState }).total,
    0,
  );
  // Occurrence hashes sorted issue ids so array order does not defeat dismissal.
  assert.equal(
    foldAttention({
      sessions: [],
      reviews: [],
      ensembles: [],
      dismissed,
      worktreeCleanupAttention: { ...baseState, issues: [issue("task:b"), issue("task:a")] },
    }).total,
    0,
  );
  assert.equal(
    foldAttention({
      sessions: [],
      reviews: [],
      ensembles: [],
      dismissed,
      worktreeCleanupAttention: { ...baseState, resurfaceRevision: 1 },
    }).total,
    1,
  );
  assert.equal(
    foldAttention({
      sessions: [],
      reviews: [],
      ensembles: [],
      dismissed,
      worktreeCleanupAttention: { ...baseState, issues: [issue("task:a", { reason: "new reason" }), issue("task:b")] },
    }).total,
    1,
  );
  assert.equal(
    foldAttention({
      sessions: [],
      reviews: [],
      ensembles: [],
      worktreeCleanupAttention: { ...baseState, issues: [] },
    }).total,
    0,
  );
});

test("a workflow authoring card whose requester is settling or gone keeps its own answerable row", () => {
  const decisions = [{ id: "workflow-authoring", question: "Publish version 2?", options: [
    { id: "apply", label: "Publish v2" }, { id: "decline", label: "Don't publish" },
  ] }];
  const live = mkSession({ id: "s-live", name: "Live" });
  const stopping = mkSession({ id: "s-stopping", name: "Stopping", state: "exited" });
  const result = fold({
    sessions: [live, stopping],
    reviews: [
      review({ id: "card-live", sessionId: "s-live", decisions, createdAt: 3000 }),
      review({ id: "card-stopping", sessionId: "s-stopping", decisions, createdAt: 2000 }),
      review({ id: "card-gone", sessionId: "s-gone", decisions, createdAt: 1000 }),
      // An ordinary question of a gone session is still dropped.
      review({ id: "plain-gone", sessionId: "s-gone" }),
    ],
  });
  assert.deepEqual(result.items.map((item) => item.kind), ["session_reviews", "authoring_card", "authoring_card"]);
  const [group, oldest, next] = result.items;
  assert.ok(group?.kind === "session_reviews");
  assert.deepEqual(group.reviews.map((r) => r.id), ["card-live"], "a live requester's card stays in its session group");
  assert.ok(oldest?.kind === "authoring_card" && next?.kind === "authoring_card");
  assert.deepEqual([oldest.review.id, oldest.requester], ["card-gone", null], "oldest first, and a gone requester is null");
  assert.deepEqual([next.review.id, next.requester?.id], ["card-stopping", "s-stopping"]);
  assert.equal(result.total, 3, "each card is one answer owed");

  // Dismissed, it leaves the list and the total, by the same key a question uses.
  const dismissed = new Map(attentionDismissalKeys(oldest).map((key) => [key.itemId, key.occurrence]));
  const after = foldAttention({ sessions: [live, stopping], reviews: [review({ id: "card-gone", sessionId: "s-gone", decisions })], ensembles: [], dismissed });
  assert.deepEqual(after.items, []);
  assert.equal(after.total, 0);
  assert.equal(INBOX_SECTION_ORDER.indexOf("session_control_request"), INBOX_SECTION_ORDER.indexOf("session_reviews") + 1);
  assert.equal(INBOX_SECTION_ORDER.indexOf("authoring_card"), INBOX_SECTION_ORDER.indexOf("session_control_request") + 1);
  assert.equal(INBOX_SECTION_ORDER.indexOf("workflow_run"), INBOX_SECTION_ORDER.indexOf("authoring_card") + 1);
});

test("session control requests rank directly below questions from agents and above workflow runs, with or without questions", () => {
  const asker = mkSession({ id: "s-ask", name: "Asking" });
  const requester = mkSession({
    id: "s-control",
    name: "Shepherd",
    sessionControlRequest: { id: "ctrl-1", reason: "Steer a blocked worker", requestedAt: 500 },
  });
  const runner = mkSession({ id: "s-run", name: "Runner", state: "idle" });
  const run = {
    ...ladderDetail("changes").summary,
    id: "wf-1",
    sessionId: runner.id,
    attention: { need: "hard" as const, since: 100, cause: "out of rounds", stopKey: "wf-1:hard" },
  };
  const withQuestion = foldAttention({
    sessions: [runner, requester, asker],
    reviews: [review({ id: "q-1", sessionId: asker.id, createdAt: 2000 })],
    workflowRuns: [run],
    ensembles: [mkEnsembleSummary({ id: "ens-1", status: "awaiting_decision" })],
  });
  assert.deepEqual(
    withQuestion.items.map((item) => item.kind),
    ["session_reviews", "session_control_request", "workflow_run", "ensemble_decision"],
  );
  assert.equal(withQuestion.total, 4);

  const withoutQuestion = foldAttention({
    sessions: [runner, requester],
    reviews: [],
    workflowRuns: [run],
    ensembles: [mkEnsembleSummary({ id: "ens-1", status: "awaiting_decision" })],
  });
  assert.deepEqual(
    withoutQuestion.items.map((item) => item.kind),
    ["session_control_request", "workflow_run", "ensemble_decision"],
  );
  assert.equal(withoutQuestion.total, 3);
});

test("workflow rows lead with the cause under Needs you then Stalled, in the fold's own order", async () => {
  const { createElement } = await import("react");
  const { renderToStaticMarkup } = await import("react-dom/server");
  const { AttentionInbox } = await import("../src/web/components/AttentionInbox.tsx");
  const { withOverlayHost } = await import("./helpers/overlay-host.ts");
  const run = (id: string, need: "hard" | "owed" | "stall", since: number, cause: string) => ({
    ...ladderDetail("changes").summary, id, sessionId: `s-${id}`, repoRoot: `/work/${id}`,
    attention: { need, since, cause, stopKey: id },
  });
  const runs = [
    run("docs", "stall", 1, "waiting for Inspector"),
    run("api", "owed", 3, "waiting for resubmission"),
    run("billing", "hard", 2, "out of rounds"),
    run("search", "stall", 4, "waiting for evidence"),
  ];
  const fold = foldAttention({
    sessions: runs.map(({ sessionId }) => mkSession({ id: sessionId, name: sessionId, state: "idle" })),
    reviews: [], ensembles: [], workflowRuns: runs,
  });
  const order = fold.items.flatMap((item) => (item.kind === "workflow_run" ? [item.run.id] : []));
  assert.deepEqual(order, ["billing", "api", "docs", "search"], "oldest first, stalls last");
  const html = renderToStaticMarkup(withOverlayHost(createElement(AttentionInbox, {
    fold, onClose: () => {}, onDismiss: async () => null, onOpenEnsemble: () => {}, onOpenSession: () => {},
    reports: mkReportControls().controls,
  })));
  const groups = [...html.matchAll(/role="group" aria-label="([^"]+)"/g)].map((m) => m[1]);
  assert.deepEqual(groups.filter((name) => name!.startsWith("Workflow runs")),
    ["Workflow runs · Needs you", "Workflow runs · Stalled"]);
  // Drawn in the same order, each row reading cause, repository, then workflow.
  const { workflowName } = runs[0]!;
  const list = html.slice(html.indexOf('role="listbox"'), html.indexOf('aria-label="Selected item"'));
  const at = [
    "Workflow runs · Needs you", `Out of rounds · billing · ${workflowName}`, `Waiting for resubmission · api · ${workflowName}`,
    "Workflow runs · Stalled", `Waiting for Inspector · docs · ${workflowName}`, `Waiting for evidence · search · ${workflowName}`,
  ].map((text) => list.indexOf(text));
  assert.ok(at.every((index) => index >= 0), JSON.stringify(at));
  assert.deepEqual(at, [...at].sort((a, b) => a - b));
});
