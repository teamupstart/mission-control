// The spoken-reply request line Mission Control appends to an operator turn is its own text, never
// the operator's. The conversation hides it from the first draw: a delivery still awaiting its
// native record carries `pendingRequestId`, a confirmed one `verifiedRequestId`, and a line nobody
// delivered stays visible, so a copied line cannot hide what was typed.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { after, test } from "node:test";
import { tempDir } from "./temp-root.mjs";
import type { TranscriptMessage } from "../src/shared/types.ts";

process.env.MISSION_HOME = tempDir("mission-request-line-");
const { openDb, closeDb } = await import("../src/server/db.ts");
const { attributeTranscriptPage } = await import("../src/server/transcript-attribution.ts");
const { injectionFingerprint } = await import("../src/server/injections.ts");
const { withRequestLine, withoutRequestLine } = await import("../src/shared/voice-direct-answers.ts");
after(closeDb);

const SESSION = "sdk:request-line";

function delivered(requestId: string, text: string, recordId: string | null): void {
  openDb().prepare(`INSERT INTO operator_request_deliveries
    (request_id, session_id, channel, delivered_at, request_fingerprints) VALUES (?, ?, 'typed', ?, ?)`)
    .run(requestId, SESSION, Date.now(), JSON.stringify([injectionFingerprint(text)]));
  if (recordId) openDb().prepare("UPDATE operator_request_deliveries SET request_record_id = ? WHERE request_id = ?").run(recordId, requestId);
}

async function attributed(text: string, id: string) {
  const messages: TranscriptMessage[] = [{ id, role: "user", text, tools: [], ts: 1 }];
  const page = await attributeTranscriptPage(SESSION, messages, null, () => {}, null, { version: undefined, end: 0, reread: () => messages });
  return { message: page.messages[0]!, deferred: page.spokenDeferred };
}

test("a delivery awaiting its native record hides its request line from the first draw and keeps the page deferred", async () => {
  const requestId = randomUUID();
  const text = withRequestLine("check the build", requestId, null);
  delivered(requestId, text, null);
  const { message, deferred } = await attributed(text, "record-pending");
  assert.equal(message.pendingRequestId, requestId);
  assert.equal(message.verifiedRequestId, undefined, "pending is not verified");
  assert.equal(deferred, true, "a later read still confirms the record");
  assert.equal(withoutRequestLine(message.text, message.pendingRequestId!), "check the build");
});

test("a confirmed delivery is verified, and a line nobody delivered stays visible", async () => {
  const requestId = randomUUID();
  const text = withRequestLine("did CI pass?", requestId, { explicit: false });
  delivered(requestId, text, "record-confirmed");
  const confirmed = (await attributed(text, "record-confirmed")).message;
  assert.equal(confirmed.verifiedRequestId, requestId);
  assert.equal(confirmed.pendingRequestId, undefined);

  const copied = withRequestLine("pasted words", randomUUID(), null);
  const stranger = await attributed(copied, "record-copied");
  assert.equal(stranger.message.pendingRequestId, undefined);
  assert.equal(stranger.message.verifiedRequestId, undefined);
  assert.equal(stranger.message.text, copied, "an undelivered line is shown as typed");
});

test("an untouched install, with spoken replies on by default but no listener or voice, sends the operator's words alone", async () => {
  const { operatorRequestsMarked } = await import("../src/server/voice/direct-answer-policy.ts");
  const { voiceStateStore } = await import("../src/server/voice/state.ts");
  const { featureEnabled } = await import("../src/server/feature-flags/index.ts");
  assert.equal(featureEnabled("voice"), true);
  assert.equal(featureEnabled("voice-spoken-replies"), true);
  assert.equal(typeof voiceStateStore.spokenAnswersUnavailable(), "string", "no listener can play a session voice");
  assert.equal(operatorRequestsMarked(), false);
});
