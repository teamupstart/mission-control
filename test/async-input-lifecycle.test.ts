import { after, test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { asyncInputAnswer } from "../src/shared/async-input.ts";
import { parseReviewEnvelope } from "../src/shared/review-message-envelope.ts";
import { requestInputReview } from "../src/shared/request-input.ts";
import { reviewToolResult, formatResponse } from "../src/shared/review-item.ts";
import type { ReviewItem } from "../src/shared/types.ts";
import { tempDir } from "./temp-root.mjs";

const home = tempDir("async-lifecycle-");
process.env.MISSION_HOME = home;
const { openDb, closeDb, insertReview, updateReviewStatus, createReviewContinuationPendingTurn,
  createPendingTurn, loadReviewContinuationCandidates, listPendingTurns, claimNextPendingTurn, MESSAGE_ANSWER_TURN_PREFIX } = await import("../src/server/db.ts");
after(() => { closeDb(); rmSync(home, { recursive: true, force: true }); });

function question(id: string): ReviewItem {
  return { ...requestInputReview({ question: "What should we call the new setting?", context: "The current label is provisional." }),
    id, sessionId: `s-${id}`, status: "answered", response: "Use Archive", resolvedBy: "human",
    createdAt: 1000, resolvedAt: 61000, meanwhile: "I will prepare the reversible migration.", waitMode: "message", snoozable: true };
}

for (const shape of ["open-ended", "answered", "dismissed", "chat"] as const) {
  test(`self-contained answer: ${shape}`, () => {
    const r = question(shape);
    if (shape !== "open-ended") Object.assign(r, requestInputReview({ question: "Which setting name?", options: [{ label: "Archive" }] }));
    if (shape === "dismissed") Object.assign(r, { status: "dismissed", response: null });
    if (shape === "chat") Object.assign(r, { selections: [{ decisionId: "q", selected: [], chat: true, other: null }] });
    if (shape === "chat") r.response = formatResponse(r.decisions!, r.selections!, "Answered:");
    const text = asyncInputAnswer(r, 61000);
    assert.ok(text.includes(r.body));
    assert.ok(text.includes(r.meanwhile!));
    assert.ok(text.includes(reviewToolResult(r).text));
    assert.match(text, /asked 60 seconds ago/);
    assert.match(text, /Resume anything/);
    assert.match(text, shape === "dismissed" ? /Keep the choice/ : /Reconcile/);
    if (shape === "chat") assert.match(text, /Chat about it/);
  });
}

test("self-contained answer explains when no meanwhile plan was supplied", () => {
  const review = question("no-meanwhile");
  delete review.meanwhile;

  const text = asyncInputAnswer(review, 61000);
  assert.ok(text.includes("You said you would do meanwhile: No meanwhile plan was supplied."));
  assert.ok(text.includes("What should we call the new setting?"));
  assert.ok(text.includes("The current label is provisional."));
  assert.ok(text.includes("Use Archive"));
});

for (const count of [2, 5]) test(`${count} answers coalesce durably, without duplicate replay or a reset escalation clock`, () => {
  const key = `batch-${count}`;
  // Real review ids: an answer folds only into a row whose marker it can extend.
  const reviews = Array.from({ length: count }, () => question(randomUUID()));
  for (const r of reviews) {
    insertReview({ ...r, status: "pending" });
    updateReviewStatus(r.id, "answered", r.response, 61000, null, "human");
    const row = createReviewContinuationPendingTurn({ reviewId: r.id, noteKey: key, text: asyncInputAnswer(r, 61000), now: 61000 + reviews.indexOf(r) });
    assert.ok(row);
    closeDb(); openDb(); // No in-memory group or idempotency state survives.
  }
  const rows = listPendingTurns(key);
  assert.equal(rows.length, 1);
  assert.equal(rows[0]!.id, `${MESSAGE_ANSWER_TURN_PREFIX}${reviews[0]!.id}`);
  assert.equal(rows[0]!.createdAt, 61000);
  for (const r of reviews) {
    assert.ok(rows[0]!.text.includes(asyncInputAnswer(r, 61000)));
    assert.deepEqual(loadReviewContinuationCandidates(r.id), []);
    assert.equal(createReviewContinuationPendingTurn({ reviewId: r.id, noteKey: key, text: "duplicate", now: 99999 }), null);
  }
  assert.equal(listPendingTurns(key)[0]!.text, rows[0]!.text);
});

test("a claimed answer is immutable; later answers form a second message, isolated from call-mode rows", () => {
  const key = "claimed";
  const ids = new Map<string, string>();
  const queue = (name: string, waitMode: "message" | null = "message") => {
    const id = randomUUID();
    ids.set(name, id);
    const r = { ...question(id), waitMode: waitMode ?? undefined };
    insertReview({ ...r, status: "pending" });
    if (!waitMode) openDb().prepare("UPDATE reviews SET mcp_wait_detached_at = 1 WHERE id = ?").run(id);
    updateReviewStatus(id, "answered", r.response, 61000, null, "human");
    return createReviewContinuationPendingTurn({ reviewId: id, noteKey: key, text: name, now: 61000 })!;
  };
  const first = queue("first");
  assert.ok(claimNextPendingTurn(key, 62000));
  queue("second"); queue("third"); queue("blocking", null);
  const rows = listPendingTurns(key);
  assert.equal(rows.length, 3);
  assert.equal(parseReviewEnvelope(rows.find((r) => r.id === first.id)!.text)?.rest, "first");
  assert.deepEqual(parseReviewEnvelope(rows[1]!.text), {
    kind: "answer", reviewIds: [ids.get("second"), ids.get("third")], rest: "second\n\n---\n\nthird",
  });
  assert.equal(rows[2]!.id, `review-continuation:${ids.get("blocking")}`);
});


test("answers coalesce only at the queue tail without passing an intervening operator message", () => {
  const noteKey = "answer-message-answer";
  const ids: string[] = [];
  const queueAnswer = (text: string) => {
    const id = randomUUID();
    ids.push(id);
    const review = question(id);
    insertReview({ ...review, status: "pending" });
    updateReviewStatus(id, "answered", review.response, 61000, null, "human");
    return createReviewContinuationPendingTurn({ reviewId: id, noteKey, text, now: 61000 })!;
  };
  const first = queueAnswer("fifo-answer-A");
  const message = createPendingTurn({ id: "fifo-operator", noteKey, text: "Operator instruction between answers", now: 62000 });
  const second = queueAnswer("fifo-answer-B");
  closeDb(); openDb();
  const third = queueAnswer("fifo-answer-C");
  const rows = listPendingTurns(noteKey);
  assert.deepEqual(rows.map((r) => r.id), [first.id, message.id, second.id]);
  assert.equal(third.id, second.id, "the contiguous answer tail still combines");
  assert.deepEqual(rows.map((r) => parseReviewEnvelope(r.text)?.rest ?? r.text),
    ["fifo-answer-A", message.text, "fifo-answer-B\n\n---\n\nfifo-answer-C"]);
  assert.deepEqual(parseReviewEnvelope(rows[2]!.text)?.reviewIds, [ids[1], ids[2]]);
  for (const id of ids) {
    assert.deepEqual(loadReviewContinuationCandidates(id), [], "each review was stamped atomically");
    assert.equal(createReviewContinuationPendingTurn({ reviewId: id, noteKey, text: "duplicate", now: 63000 }), null);
  }
});

test("a marked answer never folds into an unmarked answer row queued before the marker existed", () => {
  const noteKey = "legacy-unmarked-tail";
  const legacyId = "0f1e2d3c-4b5a-4968-8776-655443322110";
  const newId = "1b0c9f4e-2a8d-4a43-9d3e-0f6c2b7e5a10";
  // An answer row a pre-marker daemon queued and nothing has claimed yet: its text has no marker.
  const legacy = createPendingTurn({ id: `${MESSAGE_ANSWER_TURN_PREFIX}${legacyId}`, noteKey, text: "Legacy answer", now: 60000 });
  const review = question(newId);
  insertReview({ ...review, status: "pending" });
  updateReviewStatus(newId, "answered", review.response, 61000, null, "human");
  const queued = createReviewContinuationPendingTurn({ reviewId: newId, noteKey, text: "New answer", now: 61000 })!;
  const rows = listPendingTurns(noteKey);
  assert.equal(rows.length, 2, "queued as its own row, not folded into the legacy one");
  assert.equal(rows[0]!.id, legacy.id);
  assert.equal(rows[0]!.text, "Legacy answer", "the legacy row is left exactly as it was");
  assert.equal(queued.id, `${MESSAGE_ANSWER_TURN_PREFIX}${newId}`);
  assert.deepEqual(parseReviewEnvelope(rows[1]!.text)?.reviewIds, [newId], "the new answer keeps its marker, so its delivery is recorded");
});
