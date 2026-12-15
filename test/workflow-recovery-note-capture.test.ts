import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";
import type { TranscriptMessage } from "../src/shared/types.ts";
import { isRecoveryNoteText, recoveryNoteText, type RecoveryChoices } from "../src/shared/workflow-recovery-moves.ts";
import { forgetInjections, recordInjection } from "../src/server/injections.ts";
import { attributeWorkflowContextTranscript, humanTranscriptDecisions } from "../src/server/workflows/context.ts";

// The note reads only the run, the round and how many moves are offered.
function choices(count: number): RecoveryChoices {
  return { runId: "run-1", round: 7, choices: Array.from({ length: count }, () => ({})) } as unknown as RecoveryChoices;
}

const NOTE = recoveryNoteText(choices(1), "Publication \"review\"");
const PACKET = "Workflow review failed. This is a repair round; address the review packet below.";
const HUMAN = "Fix the queue and publish the reviewed change.";

function user(id: string, text: string, ts: number): TranscriptMessage {
  return { id, role: "user", text, ts } as TranscriptMessage;
}

beforeEach(() => forgetInjections());

test("a recovery note is recognised by its fixed words, whatever the run is called", () => {
  assert.equal(isRecoveryNoteText(NOTE), true);
  assert.equal(isRecoveryNoteText(recoveryNoteText(choices(2), "No-Mistakes Codex")), true);
  assert.equal(isRecoveryNoteText(`\n${NOTE}\n`), true, "surrounding whitespace is not the operator's");
  assert.equal(isRecoveryNoteText(PACKET), false);
  assert.equal(isRecoveryNoteText(`${NOTE} Also rename the branch.`), false, "words added after it are a person's");
  assert.equal(isRecoveryNoteText(`Please: ${NOTE}`), false);
});

test("a delivered recovery note never becomes a human decision in workflow context capture", () => {
  recordInjection("s1", NOTE, "workflow");
  recordInjection("s1", PACKET, "workflow");
  const attributed = attributeWorkflowContextTranscript("s1", [
    user("user-1", HUMAN, 1),
    user("user-7", NOTE, 7),
    user("user-9", PACKET, 9),
  ], []);

  assert.equal(attributed.find((message) => message.id === "user-7")?.origin, "workflow");
  // A packet's text-keyed label is still dropped: only a delivery receipt may name its turn.
  assert.equal(attributed.find((message) => message.id === "user-9")?.origin, undefined);
  assert.deepEqual(humanTranscriptDecisions(attributed).map((decision) => decision.source.id), ["user-1", "user-9"]);
});

test("the note's words typed by a person, with no record of a delivery, stay the person's", () => {
  const attributed = attributeWorkflowContextTranscript("s1", [user("user-2", NOTE, 2)], []);
  assert.deepEqual(humanTranscriptDecisions(attributed).map((decision) => decision.source.id), ["user-2"]);
});
