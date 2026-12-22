import { after, test } from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { tempDir } from "./temp-root.mjs";

const home = tempDir("mission-pending-turn-db-");
process.env.MISSION_HOME = home;

// Open a database containing the previous outbox schema, as an upgrade would.
const legacy = new DatabaseSync(join(home, "harness.db"));
legacy.exec(`CREATE TABLE pending_turns (
  id TEXT PRIMARY KEY, note_key TEXT NOT NULL, seq INTEGER NOT NULL, text TEXT NOT NULL,
  state TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL, claimed_at INTEGER, last_error TEXT
);
INSERT INTO pending_turns VALUES ('legacy', 'legacy', 0, 'keep waiting', 'queued', 0, 1, 1, NULL, NULL);`);
legacy.close();

const {
  claimNextPendingTurn,
  closeDb,
  clearPendingTurns,
  createPendingTurn,
  deleteClaimedPendingTurn,
  expeditePendingTurn,
  listPendingTurns,
  markPendingTurnUncertain,
  recallPendingTurn,
  recoverSendingPendingTurns,
  rekeyPendingTurns,
  releasePendingTurn,
  resolveUncertainPendingTurn,
  retryPendingTurn,
  retireDeliveredPendingTurnKey,
  openDb,
} = await import("../src/server/db.ts");

after(() => {
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

function add(noteKey: string, id: string, text = id, now = 10) {
  return createPendingTurn({ id, noteKey, text, now });
}

test("upgrading the existing outbox keeps old messages on next-turn delivery", () => {
  const row = listPendingTurns("legacy")[0]!;
  assert.equal(row.text, "keep waiting");
  assert.equal(row.deliveryMode, "after-turn");
  assert.equal(row.deadlineAt, null);
  assert.equal(row.interruptAttemptedAt, null);
  clearPendingTurns("legacy");
});

test("the upgrade remembers live and retired spoken IDs across subsequent opens", () => {
  const live = { id: "voice:live", noteKey: "upgrade", spokenSessionId: "sdk:upgrade", text: "go", spokenWords: "go", now: 10 };
  const queued = createPendingTurn(live);
  openDb().exec(`INSERT INTO session_spoken_turns
    (id, note_key, fingerprint, spoken_words, received, delivered_at, outbox_turn_id)
    VALUES ('receipt', 'upgrade', 'print', 'done', 'done', 1, 'voice:retired');
    DROP TABLE spoken_outbox_ids;
    PRAGMA user_version = 60`);
  closeDb();
  assert.deepEqual(createPendingTurn(live), queued);
  assert.ok(recallPendingTurn(live.noteKey, live.id, queued.revision));
  closeDb();
  for (const id of [live.id, "voice:retired"]) {
    assert.throws(() => createPendingTurn({ ...live, id }), /already queued/);
  }
  assert.deepEqual(listPendingTurns(live.noteKey), []);
});

test("an unknown stored delivery mode blocks selection of another row", () => {
  const key = "unknown-mode";
  add(key, "unknown-mode-first");
  const next = add(key, "unknown-mode-second");
  openDb().prepare("UPDATE pending_turns SET delivery_mode = 'future-mode' WHERE id = ?").run("unknown-mode-first");
  assert.equal(listPendingTurns(key)[0]?.state, "uncertain");
  assert.equal(claimNextPendingTurn(key, 20, next), null);
  clearPendingTurns(key);
});

test("pending turns receive durable FIFO sequence numbers", () => {
  const key = "fifo";
  assert.equal(add(key, "fifo-a", "first").seq, 0);
  assert.equal(add(key, "fifo-b", "second").seq, 1);
  assert.equal(add(key, "fifo-c", "third").seq, 2);
  assert.deepEqual(
    listPendingTurns(key).map((turn) => [turn.id, turn.text, turn.state, turn.revision]),
    [
      ["fifo-a", "first", "queued", 0],
      ["fifo-b", "second", "queued", 0],
      ["fifo-c", "third", "queued", 0],
    ],
  );
  clearPendingTurns(key);
});

test("recall is newest-only and protected by the projected revision", () => {
  const key = "recall";
  const first = add(key, "recall-a");
  const second = add(key, "recall-b");
  assert.equal(recallPendingTurn(key, first.id, first.revision), null, "an older row cannot jump the stack");
  assert.equal(recallPendingTurn(key, second.id, second.revision + 1), null, "a stale UI cannot delete it");
  assert.equal(recallPendingTurn(key, second.id, second.revision)?.text, "recall-b");
  assert.deepEqual(listPendingTurns(key).map((turn) => turn.id), [first.id]);
  clearPendingTurns(key);
});

test("claim is FIFO, single-flight, and completion is revision guarded", () => {
  const key = "claim";
  add(key, "claim-a");
  add(key, "claim-b");
  const first = claimNextPendingTurn(key, 20);
  assert.equal(first?.id, "claim-a");
  assert.equal(first?.state, "sending");
  assert.equal(first?.revision, 1);
  assert.equal(claimNextPendingTurn(key, 21), null, "a second delivery cannot overlap");
  assert.equal(deleteClaimedPendingTurn(first!.id, 0), false);
  assert.equal(deleteClaimedPendingTurn(first!.id, first!.revision), true);
  assert.equal(claimNextPendingTurn(key, 22)?.id, "claim-b");
  clearPendingTurns(key);
});

test("positive refusal requeues while ambiguity blocks automatic delivery", () => {
  const key = "transitions";
  add(key, "transition-a");
  const claimed = claimNextPendingTurn(key, 20)!;
  const released = releasePendingTurn(claimed.id, claimed.revision, "driver was busy", 21)!;
  assert.equal(released.state, "queued");
  assert.equal(released.claimedAt, null);
  assert.equal(released.lastError, "driver was busy");

  const claimedAgain = claimNextPendingTurn(key, 22)!;
  const uncertain = markPendingTurnUncertain(
    claimedAgain.id,
    claimedAgain.revision,
    "paste may have landed",
    23,
  )!;
  assert.equal(uncertain.state, "uncertain");
  assert.equal(claimNextPendingTurn(key, 24), null);
  assert.equal(retryPendingTurn(uncertain.id, uncertain.revision + 1, 25), null, "stale retry is refused");
  const retried = retryPendingTurn(uncertain.id, uncertain.revision, 25)!;
  assert.equal(retried.state, "queued");
  assert.equal(retried.lastError, null);
  clearPendingTurns(key);
});

test("an uncertain row can be marked sent only with its current revision", () => {
  const key = "resolve";
  add(key, "resolve-a");
  const claim = claimNextPendingTurn(key, 20)!;
  const uncertain = markPendingTurnUncertain(claim.id, claim.revision, "unknown", 21)!;
  assert.equal(resolveUncertainPendingTurn(uncertain.id, uncertain.revision - 1), false);
  assert.equal(resolveUncertainPendingTurn(uncertain.id, uncertain.revision), true);
  assert.deepEqual(listPendingTurns(key), []);
});

test("startup recovery never resends a row claimed by the previous daemon", () => {
  const key = "recovery";
  add(key, "recovery-a");
  const claim = claimNextPendingTurn(key, 20)!;
  assert.equal(recoverSendingPendingTurns(30), 1);
  const recovered = listPendingTurns(key)[0]!;
  assert.equal(recovered.state, "uncertain");
  assert.equal(recovered.revision, claim.revision + 1);
  assert.match(recovered.lastError ?? "", /restarted during delivery/);
  clearPendingTurns(key);
});

test("binding a real conversation key appends synthetic-key rows without reordering", () => {
  const from = "sdk:synthetic";
  const to = "agent:real";
  add(to, "real-a", "older durable row", 1);
  add(from, "synthetic-a", "first pre-bind row", 2);
  add(from, "synthetic-b", "second pre-bind row", 3);
  assert.equal(rekeyPendingTurns(from, to, 4), true);
  assert.deepEqual(listPendingTurns(from), []);
  assert.deepEqual(
    listPendingTurns(to).map((turn) => [turn.id, turn.seq, turn.noteKey]),
    [
      ["real-a", 0, to],
      ["synthetic-a", 1, to],
      ["synthetic-b", 2, to],
    ],
  );
  clearPendingTurns(to);
});

test("reset cleanup can preserve only an ambiguous claimed row", () => {
  const key = "reset-preserve";
  add(key, "reset-preserve-claimed", "possibly delivered");
  add(key, "reset-preserve-queued", "safe to discard");
  const claimed = claimNextPendingTurn(key, 20)!;
  const uncertain = markPendingTurnUncertain(
    claimed.id,
    claimed.revision,
    "reset crossed the delivery boundary",
    21,
  )!;

  assert.deepEqual(clearPendingTurns(key, [uncertain.id]), { count: 1, spokenIds: [] });
  assert.deepEqual(
    listPendingTurns(key).map((turn) => [turn.id, turn.state]),
    [[uncertain.id, "uncertain"]],
  );
  clearPendingTurns(key);
});

test("an expedited row survives persistence, uses CAS, and unresolved sends block bypass", () => {
  const key = "delivery-modes";
  const earlier = add(key, "mode-earlier");
  const queued = createPendingTurn({ id: "mode-steer", noteKey: key, text: "correction", now: 100 });
  // Enqueued on the standard policy, like every message: the escalation is derived from
  // `createdAt`, and only an operator's explicit action writes a mode and an instant.
  assert.equal(queued.deliveryMode, "after-turn");
  assert.equal(queued.deadlineAt, null);
  assert.equal(expeditePendingTurn(key, queued.id, 99, "steer", 150), null);
  const steer = expeditePendingTurn(key, queued.id, queued.revision, "steer", 150)!;
  assert.equal(steer.deliveryMode, "steer");
  assert.equal(steer.deadlineAt, 150);
  assert.equal(listPendingTurns(key)[1]?.deliveryMode, "steer");
  assert.equal(listPendingTurns(key)[0]?.deliveryMode, "after-turn");
  assert.equal(claimNextPendingTurn(key, 200, { id: steer.id, revision: 99 }), null);
  const claimed = claimNextPendingTurn(key, 200, { id: steer.id, revision: steer.revision })!;
  assert.equal(claimed.id, steer.id);
  assert.equal(claimNextPendingTurn(key, 201), null);
  assert.equal(recallPendingTurn(key, steer.id, steer.revision), null);
  markPendingTurnUncertain(claimed.id, claimed.revision, "lost receipt", 202);
  assert.equal(claimNextPendingTurn(key, 203, { id: earlier.id, revision: earlier.revision }), null);
  clearPendingTurns(key);
});

test("identical operator messages retain separate confirmed recipient bindings through retry and reopen", async () => {
  const noteKey = "operator-confirmed";
  const operatorTarget = { sessionId: "sdk:recipient" };
  for (const id of ["operator-a", "operator-b", "operator-foreign"]) {
    const input = { noteKey, id, text: "Fix CI", now: 10, operatorTarget: { ...operatorTarget, answerChoice: false, answerCommand: true } };
    const queued = createPendingTurn(input);
    assert.equal(queued.answerChoice, false);
    assert.equal(queued.answerCommand, true);
    assert.deepEqual(listPendingTurns(noteKey).find(turn => turn.id === id), queued);
  }
  const claim = claimNextPendingTurn(noteKey, 20)!;
  assert.ok(releasePendingTurn(claim.id, claim.revision, "refused", 21));
  closeDb();
  for (const id of ["operator-a", "operator-b", "operator-foreign"]) {
    const row = claimNextPendingTurn(noteKey, 22)!;
    assert.equal(row.id, id);
    const sessionId = id === "operator-foreign" ? "sdk:another" : operatorTarget.sessionId;
    assert.equal(retireDeliveredPendingTurnKey(id, row.revision, 23, null, sessionId, "original-episode"), noteKey);
    assert.equal(retireDeliveredPendingTurnKey(id, row.revision, 24, null, sessionId), null);
  }
  closeDb();
  const { stageWrittenReply, bindWrittenReply } = await import("../src/server/voice/direct-answer-records.ts");
  const { toMessage } = await import("../src/server/harness/claude/transcript.ts");
  for (const requestId of ["operator-b", "operator-a"]) {
    const receipt = stageWrittenReply(operatorTarget.sessionId, "original-episode", { requestId, kind: "work", final: true })?.receipt;
    assert.ok(receipt);
    const text = "Fixed.\n\n[mission-control:final receipt=" + receipt + "]";
    const final = toMessage({ type: "assistant", uuid: "final-" + requestId,
      message: { role: "assistant", stop_reason: "end_turn", content: text } })!;
    assert.equal(bindWrittenReply("original-episode", final), requestId);
  }
  closeDb();
  const rows = openDb().prepare("SELECT * FROM operator_request_deliveries ORDER BY request_id").all();
  assert.deepEqual(rows.map(row => [row.request_id, row.session_id, row.channel, row.final_record_id, row.answer_policy]), [
    ["operator-a", operatorTarget.sessionId, "typed", "final-operator-a", null],
    ["operator-b", operatorTarget.sessionId, "typed", "final-operator-b", null],
  ]);
});

test("a queued message keeps its screenshots through listing, claiming and recall", () => {
  const images = [{ uploadId: "shot-1a2b3c4d.png", name: "Screenshot.png" }];
  const created = createPendingTurn({ id: "with-images", noteKey: "images", text: "see this", now: 10, images });
  assert.deepEqual(created.images, images);
  assert.deepEqual(listPendingTurns("images")[0]!.images, images);
  const claimed = claimNextPendingTurn("images", 20)!;
  assert.deepEqual(claimed.images, images);
  releasePendingTurn(claimed.id, claimed.revision, "refused", 30);
  const queued = listPendingTurns("images")[0]!;
  assert.deepEqual(queued.images, images);
  const recalled = recallPendingTurn("images", queued.id, queued.revision)!;
  assert.deepEqual(recalled.images, images);
  assert.equal(listPendingTurns("images").length, 0);
});

test("a message without screenshots carries no images field", () => {
  const created = createPendingTurn({ id: "plain", noteKey: "plain-images", text: "words", now: 10 });
  assert.equal("images" in created, false);
  assert.equal("images" in listPendingTurns("plain-images")[0]!, false);
  clearPendingTurns("plain-images");
});
