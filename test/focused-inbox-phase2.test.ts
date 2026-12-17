import assert from "node:assert/strict";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { APP_CONFIG_ENTRIES } from "../src/shared/app-config-entries.ts";
import { FOCUSED_INBOX_FLAG_ID, INBOX_TITLE_BAR_FLAG_ID } from "../src/shared/feature-flag-registry.ts";
import { FEATURE_FLAGS_DEFAULTS, type FeatureFlagsConfig } from "../src/shared/feature-flags.ts";
import {
  boundedReplyText,
  evaluateReplyCoverage,
  MAX_REPLY_DELIVERY_FAILURES,
  REPLY_DAY_MS,
  REPLY_DELIVERY_REASON_LABELS,
  REPLY_IN_CONVERSATION,
  REPLY_IN_INBOX,
  REPLY_MORE_IN_INBOX,
  replyComplete,
  replyHoldsUnspokenContent,
  type VoiceReplyItem,
} from "../src/shared/voice-replies.ts";
import { parseRequestLine, requestLine, withRequestLine } from "../src/shared/voice-direct-answers.ts";
import { VoiceShellReportSchema, voiceStateOff } from "../src/shared/voice.ts";
import { VoiceUtteranceSchema } from "../src/shared/voice-routing.ts";
import { claimNextPendingTurn, createPendingTurn, getAppConfig, openDb, retireDeliveredPendingTurnKey } from "../src/server/db.ts";
import { applyFeatureFlagIntent } from "../src/server/feature-flags/index.ts";
import { setUiConfig } from "../src/server/ui-config.ts";
import { VoiceConversationCoordinator } from "../src/server/voice/conversation.ts";
import { conversationBlock, conversationGuidance, stripValidatedConversationBlock } from "../src/server/voice/conversation-answer.ts";
import { setVoiceConfig } from "../src/server/voice/config.ts";
import { markOperatorRequest } from "../src/server/voice/direct-answer-policy.ts";
import { bindWrittenReply, stageWrittenReply } from "../src/server/voice/direct-answer-records.ts";
import { admitWrittenAnswer } from "../src/server/voice/direct-answer-playback.ts";
import { CallHoldQueue, databaseCallHoldStore, heldRenderFingerprint, type HeldLinePlayer, type HeldPlaybackOutcome } from "../src/server/voice/call-holds.ts";
import { readProofEpochFenceStrict, recordPendingSaveFailureFence, writeProofEpochFence } from "../src/server/voice/reply-durability.ts";
import { voiceStateStore } from "../src/server/voice/state.ts";
import { ReplyManager } from "../src/server/voice-replies.ts";
import { ReportManager } from "../src/server/reports.ts";
import { Registry } from "../src/server/registry.ts";
import { toMessage } from "../src/server/harness/claude/transcript.ts";
import { FeatureFlagsContext } from "../src/web/useFeatureFlag.ts";
import { ReplyCard, replyDraftKey, type InboxReplyControls } from "../src/web/components/ReplyCard.tsx";
import {
  clearAllPreservedReplyDrafts,
  clearReportDraft,
  preserveReplyDraftIfActive,
  reconcilePreservedReplyDrafts,
  rememberReplyDraftSource,
  reportDraft,
  setReportDraft,
  usePreservedReplyDrafts,
  hasPreservedReplyDraft,
  dismissPreservedReplyDraft,
  restorePreservedReplyDraftIfReturned,
} from "../src/web/lib/reportDrafts.ts";
import { fixture, play, request, state } from "./helpers/voice-reply-filing.ts";
import { mkTask } from "./helpers/session-fixture.ts";

// Focused Inbox Phase 2: verified speech coverage, D1 fallback preservation guard, opaque
// conversation continuity identity, server-only held playback proof, bounded storage-failure
// retry, delivery diagnostics, and UI reason/draft preservation.

function withFocusedInbox(t: test.TestContext, enabled = true): void {
  applyFeatureFlagIntent({ kind: "flag", id: FOCUSED_INBOX_FLAG_ID, enabled });
  t.after(() => applyFeatureFlagIntent({ kind: "flag", id: FOCUSED_INBOX_FLAG_ID, enabled: false }));
}

function diagnosticFor(requestId: string): string | null {
  const row = openDb().prepare("SELECT reply_outcome FROM operator_request_deliveries WHERE request_id = ?")
    .get(requestId) as { reply_outcome: string | null } | undefined;
  return row?.reply_outcome ?? null;
}

test("strict coverage predicate narrows standalone and/or, keeps unfamiliar slash tokens, and vetoes caveats, numbers, polarity and paraphrases in linear time", () => {
  const covering = (takeaway: string) => ({ covers: true, takeaway, spokenAnswer: null });

  // Exact match and incidental Markdown formatting pass.
  assert.equal(replyComplete(covering("CI passed on the branch."), "takeaway", "**CI passed** on the branch!", { strict: true }), true);
  assert.equal(replyComplete(covering("Three checks passed."), "takeaway", "3 checks passed.", { strict: true }), true);
  assert.equal(replyComplete(covering("Tests and or lint passed."), "takeaway", "Tests and/or lint passed.", { strict: true }), true);
  assert.equal(replyHoldsUnspokenContent("Tests and/or lint passed.", { narrowAndOr: true }), false);

  // Unfamiliar slash tokens and path-like tokens remain vetoed.
  for (const slashed of ["src/and/or/file", "/and/or", "and/or.ts", "Check foo/bar now.", "Mode is read/write."]) {
    assert.equal(replyHoldsUnspokenContent(slashed, { narrowAndOr: true }), true, slashed);
    assert.equal(replyComplete(covering(slashed), "takeaway", slashed, { strict: true }), false, slashed);
  }

  // Material written additions, caveats, numbers, contradictions, actions, verification refs and paraphrases veto.
  assert.deepEqual(
    evaluateReplyCoverage(covering("CI passed."), "takeaway", "CI passed on PR 42.", { strict: true }),
    { complete: false, reason: "unmatched-number" },
  );
  assert.deepEqual(
    evaluateReplyCoverage(covering("Four checks passed."), "takeaway", "3 checks passed.", { strict: true }),
    { complete: false, reason: "unmatched-number" },
  );
  // Signed numbers and sign flips must never collide with unsigned or opposite-sign values.
  assert.deepEqual(
    evaluateReplyCoverage(covering("The balance is 5 dollars."), "takeaway", "The balance is -5 dollars.", { strict: true }),
    { complete: false, reason: "unmatched-number" },
  );
  // Unicode digits with leading signs, leading-dot decimals, and colons stay distinct.
  assert.deepEqual(
    evaluateReplyCoverage(covering("\uFF15 volts is the limit."), "takeaway", "- \uFF15 volts is the limit.", { strict: true }),
    { complete: false, reason: "unmatched-number" },
  );
  assert.equal(
    replyComplete(covering("- \uFF15 volts is the limit."), "takeaway", "-\uFF15 volts is the limit.", { strict: true }),
    true,
  );
  assert.deepEqual(
    evaluateReplyCoverage(covering("5 volts is the limit."), "takeaway", ".5 volts is the limit.", { strict: true }),
    { complete: false, reason: "unmatched-number" },
  );
  assert.equal(
    replyComplete(covering(".5 volts is the limit."), "takeaway", ".5 volts is the limit.", { strict: true }),
    true,
  );
  assert.equal(
    replyComplete(covering("Do not. Restart the workers."), "takeaway", "Do not: Restart the workers.", { strict: true }),
    false,
  );
  assert.equal(
    replyComplete(covering("Do not: Restart the workers."), "takeaway", "Do not: Restart the workers.", { strict: true }),
    true,
  );
  // Nonbreaking spaces after a sign, escaped quotes inside literals, per-mille units, and factorials stay distinct.
  assert.deepEqual(
    evaluateReplyCoverage(covering("5 volts is the limit."), "takeaway", "- \u00A05 volts is the limit.", { strict: true }),
    { complete: false, reason: "unmatched-number" },
  );
  assert.deepEqual(
    evaluateReplyCoverage(covering("The adjustment is $5."), "takeaway", "The adjustment is - $\u00A05.", { strict: true }),
    { complete: false, reason: "unmatched-number" },
  );
  assert.equal(
    replyComplete(covering("Pass \"a\\\"dry run\\\"b\" to the tool."), "takeaway", "Pass \"a\\\"dry  run\\\"b\" to the tool.", { strict: true }),
    false,
  );
  assert.equal(
    replyComplete(covering("Pass \"a\\\"dry  run\\\"b\" to the tool."), "takeaway", "Pass \"a\\\"dry  run\\\"b\" to the tool.", { strict: true }),
    true,
  );
  assert.deepEqual(
    evaluateReplyCoverage(covering("The defect rate is 5."), "takeaway", "The defect rate is 5\u2030.", { strict: true }),
    { complete: false, reason: "unmatched-number" },
  );
  assert.equal(
    replyComplete(covering("The defect rate is 5\u2030."), "takeaway", "The defect rate is 5\u2030.", { strict: true }),
    true,
  );
  assert.equal(
    replyComplete(covering("The result is 5."), "takeaway", "The result is 5!.", { strict: true }),
    false,
  );
  assert.equal(
    replyComplete(covering("The result is 5!."), "takeaway", "The result is 5!.", { strict: true }),
    true,
  );
  assert.equal(
    replyComplete(covering("CI passed."), "takeaway", "CI passed!", { strict: true }),
    true,
  );
  assert.equal(
    replyComplete(covering("Use std:vector."), "takeaway", "Use std::vector.", { strict: true }),
    false,
  );
  assert.equal(
    replyComplete(covering("Use std::vector."), "takeaway", "Use std::vector.", { strict: true }),
    true,
  );
  assert.deepEqual(
    evaluateReplyCoverage(covering("The balance is 5 dollars."), "takeaway", "The balance is \u2212 5 dollars.", { strict: true }),
    { complete: false, reason: "unmatched-number" },
  );
  assert.deepEqual(
    evaluateReplyCoverage(covering("The balance is 5 dollars."), "takeaway", "The balance is - 5 dollars.", { strict: true }),
    { complete: false, reason: "unmatched-number" },
  );
  assert.deepEqual(
    evaluateReplyCoverage(covering("The balance is 5 dollars."), "takeaway", "The balance is + 5 dollars.", { strict: true }),
    { complete: false, reason: "unmatched-number" },
  );
  assert.deepEqual(
    evaluateReplyCoverage(covering("The balance is $5."), "takeaway", "The balance is -$5.", { strict: true }),
    { complete: false, reason: "unmatched-number" },
  );
  assert.deepEqual(
    evaluateReplyCoverage(covering("The balance is $5."), "takeaway", "The balance is $ \u2212 5.", { strict: true }),
    { complete: false, reason: "unmatched-number" },
  );
  assert.deepEqual(
    evaluateReplyCoverage(covering("The balance is five dollars."), "takeaway", "The balance is \u2212 five dollars.", { strict: true }),
    { complete: false, reason: "polarity-mismatch" },
  );
  // Leading signed values ("- 5 dollars", "+ 5 dollars", "- $5", "- five dollars") must stay
  // distinct from Markdown bullet markers while ordinary prose bullets still normalize cleanly.
  assert.deepEqual(
    evaluateReplyCoverage(covering("5 dollars is the adjustment."), "takeaway", "- 5 dollars is the adjustment.", { strict: true }),
    { complete: false, reason: "unmatched-number" },
  );
  assert.deepEqual(
    evaluateReplyCoverage(covering("5 dollars is the adjustment."), "takeaway", "-  5 dollars is the adjustment.", { strict: true }),
    { complete: false, reason: "unmatched-number" },
  );
  assert.deepEqual(
    evaluateReplyCoverage(covering("5 dollars is the adjustment."), "takeaway", "-\t 5 dollars is the adjustment.", { strict: true }),
    { complete: false, reason: "unmatched-number" },
  );
  assert.deepEqual(
    evaluateReplyCoverage(covering("5 dollars is the adjustment."), "takeaway", "+   5 dollars is the adjustment.", { strict: true }),
    { complete: false, reason: "unmatched-number" },
  );
  assert.deepEqual(
    evaluateReplyCoverage(covering("$5 is the adjustment."), "takeaway", "-  $5 is the adjustment.", { strict: true }),
    { complete: false, reason: "unmatched-number" },
  );
  assert.equal(
    replyComplete(covering("five dollars is the adjustment."), "takeaway", "-  five dollars is the adjustment.", { strict: true }),
    false,
  );
  assert.equal(
    replyComplete(covering("All checks passed."), "takeaway", "-  **All checks passed.**", { strict: true }),
    true,
  );
  assert.deepEqual(
    evaluateReplyCoverage(covering("5 dollars is the adjustment."), "takeaway", "+ 5 dollars is the adjustment.", { strict: true }),
    { complete: false, reason: "unmatched-number" },
  );
  assert.deepEqual(
    evaluateReplyCoverage(covering("$5 is the adjustment."), "takeaway", "- $5 is the adjustment.", { strict: true }),
    { complete: false, reason: "unmatched-number" },
  );
  assert.equal(
    replyComplete(covering("five dollars is the adjustment."), "takeaway", "- five dollars is the adjustment.", { strict: true }),
    false,
  );
  assert.equal(
    replyComplete(covering("All checks passed."), "takeaway", "- **All checks passed.**", { strict: true }),
    true,
  );
  // Quoted literals are captured verbatim BEFORE prose normalization so internal whitespace,
  // formatting characters, and words inside quotes are compared exact-for-exact.
  assert.equal(
    replyComplete(covering("Set the label to \"dry run\"."), "takeaway", "Set the label to \"dry  run\".", { strict: true }),
    false,
  );
  assert.equal(
    replyComplete(covering("Set the label to \"dry  run\"."), "takeaway", "Set the label to \"dry  run\".", { strict: true }),
    true,
  );
  assert.equal(
    replyComplete(covering("Pass \"use beta\" to the tool."), "takeaway", "Pass \"use *beta*\" to the tool.", { strict: true }),
    false,
  );
  assert.equal(
    replyComplete(covering("Pass 'use *beta*' to the tool."), "takeaway", "Pass 'use  *beta*' to the tool.", { strict: true }),
    false,
  );
  assert.equal(
    replyComplete(covering("Pass 'do not' to the tool."), "takeaway", "Pass 'don't' to the tool.", { strict: true }),
    false,
  );
  // Unicode combining marks (e.g. decomposed "cafe\u0301" vs "cafe") must be preserved in comparison,
  // while NFC-equivalent forms ("cafe\u0301" vs "café") still match.
  assert.equal(
    replyComplete(covering("Use cafe as the label."), "takeaway", "Use cafe\u0301 as the label.", { strict: true }),
    false,
  );
  assert.equal(
    replyComplete(covering("Use caf\u00e9 as the label."), "takeaway", "Use cafe\u0301 as the label.", { strict: true }),
    true,
  );
  assert.equal(
    replyComplete(covering("Use a as the label."), "takeaway", "Use a\u0308\u0323 as the label.", { strict: true }),
    false,
  );
  assert.equal(replyComplete(covering("The balance is -5 dollars."), "takeaway", "The balance is \u2212 5 dollars.", { strict: true }), true);
  assert.deepEqual(
    evaluateReplyCoverage(covering("Delta is 3.5%."), "takeaway", "Delta is \u22123.5%.", { strict: true }),
    { complete: false, reason: "unmatched-number" },
  );
  assert.deepEqual(
    evaluateReplyCoverage(covering("Delta is +3.5%."), "takeaway", "Delta is -3.5%.", { strict: true }),
    { complete: false, reason: "unmatched-number" },
  );
  assert.deepEqual(
    evaluateReplyCoverage(covering("The balance is minus 5 dollars."), "takeaway", "The balance is 5 dollars.", { strict: true }),
    { complete: false, reason: "polarity-mismatch" },
  );
  assert.equal(replyComplete(covering("The balance is -5 dollars."), "takeaway", "The balance is \u22125 dollars.", { strict: true }), true);
  assert.equal(replyComplete(covering("Phase-2 passed."), "takeaway", "Phase-2 passed.", { strict: true }), true);
  // Hyphens/subtraction between letter operands ("x-y") and exponentiation ("2**3") must not drop.
  assert.equal(replyComplete(covering("The formula is x y."), "takeaway", "The formula is x-y.", { strict: true }), false);
  assert.equal(replyComplete(covering("The formula is x-y."), "takeaway", "The formula is x-y.", { strict: true }), true);
  assert.equal(replyComplete(covering("The result is 2 3."), "takeaway", "The result is 2**3.", { strict: true }), false);
  assert.equal(replyComplete(covering("The result is 2**3."), "takeaway", "The result is 2**3.", { strict: true }), true);
  // En-dash numeric ranges must not collapse into comma- or space-separated endpoints.
  assert.equal(replyComplete(covering("Open ports 8000, 8005."), "takeaway", "Open ports 8000\u20138005.", { strict: true }), false);
  assert.equal(replyComplete(covering("Ports 8000 8002 are reserved."), "takeaway", "Ports 8000\u20138002 are reserved.", { strict: true }), false);
  assert.equal(replyComplete(covering("Open ports 8000\u20138005."), "takeaway", "Open ports 8000\u20138005.", { strict: true }), true);
  // Comparison operators and limit symbols must not be dropped or changed.
  assert.equal(replyComplete(covering("Target latency is 50 milliseconds."), "takeaway", "Target latency is \u2264 50 milliseconds.", { strict: true }), false);
  assert.equal(replyComplete(covering("Target latency is 50 milliseconds."), "takeaway", "Target latency is <= 50 milliseconds.", { strict: true }), false);
  assert.equal(replyComplete(covering("Target latency is < 50 milliseconds."), "takeaway", "Target latency is \u2264 50 milliseconds.", { strict: true }), false);
  assert.equal(replyComplete(covering("Target latency is 50 milliseconds."), "takeaway", "Target latency is ~50 milliseconds.", { strict: true }), false);
  assert.equal(replyComplete(covering("Tolerance is 5 milliseconds."), "takeaway", "Tolerance is \u00b1 5 milliseconds.", { strict: true }), false);
  assert.equal(replyComplete(covering("Latency is 50 milliseconds."), "takeaway", "Latency is \u2248 50 milliseconds.", { strict: true }), false);
  assert.equal(replyComplete(covering("Target latency is <= 50 milliseconds."), "takeaway", "Target latency is \u2264 50 milliseconds.", { strict: true }), true);
  // Case-sensitive technical values ("Set MODE to Prod." vs "Set mode to prod.") and argument
  // quotation boundaries ("Pass \"dry run\" to the tool." vs "Pass dry run to the tool.") must NOT collide.
  assert.equal(replyComplete(covering("Set mode to prod."), "takeaway", "Set MODE to Prod.", { strict: true }), false);
  assert.equal(replyComplete(covering("Set MODE to Prod."), "takeaway", "Set MODE to Prod.", { strict: true }), true);
  assert.equal(replyComplete(covering("prod is ready."), "takeaway", "Prod is ready.", { strict: true }), false);
  assert.equal(replyComplete(covering("Prod is ready."), "takeaway", "Prod is ready.", { strict: true }), true);
  assert.equal(replyComplete(covering("mode is ready."), "takeaway", "MODE is ready.", { strict: true }), false);
  assert.equal(replyComplete(covering("Set a to b."), "takeaway", "Set A to B.", { strict: true }), false);
  assert.equal(replyComplete(covering("Do not deploy restart the workers."), "takeaway", "Do not deploy, restart the workers.", { strict: true }), false);
  assert.equal(replyComplete(covering("Do not deploy, restart the workers."), "takeaway", "Do not deploy, restart the workers.", { strict: true }), true);
  assert.equal(replyComplete(covering("Pass dry run to the tool."), "takeaway", "Pass \"dry run\" to the tool.", { strict: true }), false);
  assert.equal(replyComplete(covering("Pass \"dry run\" to the tool."), "takeaway", "Pass \"dry run\" to the tool.", { strict: true }), true);
  assert.equal(replyComplete(covering("Pass dry run to the tool."), "takeaway", "Pass 'dry run' to the tool.", { strict: true }), false);
  // Quoted literal arguments must not strip articles or apply prose normalization inside quotes.
  assert.equal(replyComplete(covering("Pass \"build\" to the tool."), "takeaway", "Pass \"the build\" to the tool.", { strict: true }), false);
  assert.equal(replyComplete(covering("Pass \"the build\" to the tool."), "takeaway", "Pass \"the build\" to the tool.", { strict: true }), true);
  assert.equal(replyComplete(covering("Pass 'build' to the tool."), "takeaway", "Pass 'the build' to the tool.", { strict: true }), false);
  assert.equal(replyComplete(covering("Pass \"3\" to the tool."), "takeaway", "Pass \"three\" to the tool.", { strict: true }), false);
  assert.equal(replyComplete(covering("Pass \"do not\" to the tool."), "takeaway", "Pass \"don't\" to the tool.", { strict: true }), false);
  assert.equal(replyHoldsUnspokenContent("Pass \"and/or\" to the tool.", { narrowAndOr: true }), true);

  // Ordinary prototype property names ("constructor", "toString", "valueOf", "__proto__") must
  // pass through as ordinary words and never throw.
  assert.equal(replyComplete(covering("The constructor changed."), "takeaway", "The constructor changed.", { strict: true }), true);
  assert.equal(replyComplete(covering("Check toString and valueOf."), "takeaway", "Check toString and valueOf.", { strict: true }), true);

  // Written question vs spoken instruction ("Deploy to production?" vs "Deploy to production.") must NOT collide.
  assert.equal(replyComplete(covering("Deploy to production."), "takeaway", "Deploy to production?", { strict: true }), false);
  assert.equal(replyComplete(covering("Deploy to production!"), "takeaway", "Deploy to production?", { strict: true }), false);
  assert.equal(replyComplete(covering("Deploy to production?"), "takeaway", "Deploy to production.", { strict: true }), false);
  assert.equal(replyComplete(covering("Deploy to production?"), "takeaway", "Deploy to production?", { strict: true }), true);
  assert.equal(replyComplete(covering("Deploy to production. Only after CI passes."), "takeaway", "Deploy to production? Only after CI passes.", { strict: true }), false);
  assert.equal(replyComplete(covering("Deploy to production? Only after CI passes."), "takeaway", "Deploy to production?\nOnly after CI passes.", { strict: true }), true);

  // Strikethrough marks withdrawn instructions and must never be stripped into active text.
  assert.deepEqual(
    evaluateReplyCoverage(covering("Deploy to production. Deploy to staging."), "takeaway", "~~Deploy to production.~~ Deploy to staging.", { strict: true }),
    { complete: false, reason: "unspoken-structure" },
  );
  // Subtraction without surrounding spaces ("8-3") must not collide with "8 3".
  assert.equal(replyComplete(covering("8 3 equals 5."), "takeaway", "8-3 equals 5.", { strict: true }), false);
  assert.equal(replyComplete(covering("8-3 equals 5."), "takeaway", "8-3 equals 5.", { strict: true }), true);
  // Spoken version must not shift negation scope by inserting words or splitting clauses/sentences.
  assert.deepEqual(
    evaluateReplyCoverage(covering("Do not wait. Deploy to production."), "takeaway", "Do not deploy to production.", { strict: true }),
    { complete: false, reason: "polarity-mismatch" },
  );
  assert.deepEqual(
    evaluateReplyCoverage(covering("Do not. Deploy to production."), "takeaway", "Do not deploy to production.", { strict: true }),
    { complete: false, reason: "polarity-mismatch" },
  );
  assert.deepEqual(
    evaluateReplyCoverage(covering("No, deploy to production."), "takeaway", "No deploy to production.", { strict: true }),
    { complete: false, reason: "polarity-mismatch" },
  );
  assert.deepEqual(
    evaluateReplyCoverage(covering("CI passed."), "takeaway", "CI did not pass.", { strict: true }),
    { complete: false, reason: "polarity-mismatch" },
  );
  assert.deepEqual(
    evaluateReplyCoverage(covering("CI passed."), "takeaway", "CI passed, except lint was skipped.", { strict: true }),
    { complete: false, reason: "polarity-mismatch" },
  );
  assert.deepEqual(
    evaluateReplyCoverage(covering("CI passed."), "takeaway", "CI passed, however performance is still partial.", { strict: true }),
    { complete: false, reason: "unspoken-qualification" },
  );
  assert.deepEqual(
    evaluateReplyCoverage(covering("CI passed."), "takeaway", "CI passed. Please review and merge.", { strict: true }),
    { complete: false, reason: "unspoken-action" },
  );
  assert.deepEqual(
    evaluateReplyCoverage(covering("All good."), "takeaway", "All good on the canary branch.", { strict: true }),
    { complete: false, reason: "unspoken-verification" },
  );
  assert.deepEqual(
    evaluateReplyCoverage(covering("All done."), "takeaway", "Updated the workspace configuration.", { strict: true }),
    { complete: false, reason: "uncertain-paraphrase" },
  );
  assert.deepEqual(
    evaluateReplyCoverage(covering("CI passed."), "takeaway", "CI passed.<details>More</details>", { strict: true }),
    { complete: false, reason: "unspoken-structure" },
  );

  // Adversarial 64 KiB inputs (unclosed emphasis, malformed HTML tags, malformed footnotes) must return conservative false verdicts.
  const large = "CI passed on the branch. ".repeat(2800) + "Except one caveat remained.";
  const unclosedEmphasis = "**a ".repeat(16_000) + "CI passed.";
  const malformedHtml = "<x ".repeat(20_000) + "CI passed.";
  const malformedFootnote = "[^a".repeat(20_000) + "CI passed.";
  const verdict = evaluateReplyCoverage(covering("CI passed on the branch."), "takeaway", large, { strict: true });
  const verdictEmphasis = evaluateReplyCoverage(covering("CI passed."), "takeaway", unclosedEmphasis, { strict: true });
  const verdictMalformedHtml = evaluateReplyCoverage(covering("CI passed."), "takeaway", malformedHtml, { strict: true });
  const verdictMalformedFootnote = evaluateReplyCoverage(covering("CI passed."), "takeaway", malformedFootnote, { strict: true });
  assert.equal(verdict.complete, false);
  assert.equal(verdictEmphasis.complete, false);
  assert.equal(verdictMalformedHtml.complete, false);
  assert.equal(verdictMalformedFootnote.complete, false);
});

test("request markers and conversation guidance align with focused-inbox while keeping legacy markers readable and stripping only validated spoken blocks", t => {
  applyFeatureFlagIntent({ kind: "flag", id: "voice-inbox-replies", enabled: true });
  t.after(() => applyFeatureFlagIntent({ kind: "flag", id: "voice-inbox-replies", enabled: false }));
  applyFeatureFlagIntent({ kind: "flag", id: FOCUSED_INBOX_FLAG_ID, enabled: false });
  const legacyMarked = markOperatorRequest("Did CI pass?", "req-legacy", "explicit");
  assert.match(legacyMarked, /Set covers to true only if your spoken version carries the whole reply\./u);
  assert.equal(parseRequestLine(legacyMarked)?.requestId, "req-legacy");

  withFocusedInbox(t, true);
  const strictMarked = markOperatorRequest("Did CI pass?", "req-strict", "explicit");
  assert.match(strictMarked, /carries every result, exception, remaining action and verification detail/u);
  assert.equal(parseRequestLine(strictMarked)?.requestId, "req-strict");
  // Old markers remain readable even while focused-inbox is on.
  assert.equal(parseRequestLine(legacyMarked)?.requestId, "req-legacy");
  assert.equal(parseRequestLine(withRequestLine("Hi", "req-old", { explicit: false, covers: true }))?.requestId, "req-old");
  assert.match(requestLine("req-s", { explicit: false, covers: "strict" }), /every result, exception/u);

  // Conversation guidance explicitly requests coverage when enabled.
  assert.doesNotMatch(conversationGuidance("Jordan"), /Set covers to true/u);
  assert.match(conversationGuidance("Jordan", { covers: true }), /Set covers to true on spoken_reply only if your <spoken> paragraph/u);

  // Strip ONLY a single validated <spoken> paragraph, leaving ordinary prose and fenced examples intact.
  const validFinal = "All checks passed on the branch.\n\n<spoken>All checks passed on the branch.</spoken>";
  assert.equal(conversationBlock(validFinal), "All checks passed on the branch.");
  assert.equal(stripValidatedConversationBlock(validFinal), "All checks passed on the branch.");

  const fencedExample = "Example:\n```\n<spoken>Not a transport block.</spoken>\n```";
  assert.equal(conversationBlock(fencedExample), null);
  assert.equal(stripValidatedConversationBlock(fencedExample), fencedExample);
});

test("A1: under focused-inbox, complete speech suppresses under unspoken, caveats file with safe reasons, always keeps one original, and diagnostics record playback-finished never heard", async t => {
  const f = await fixture(t);
  withFocusedInbox(t, true);

  // Complete exact speech -> 0 unread Replies under unspoken, diagnostic records playback-finished.
  request(f, "exact-ok", { takeaway: "CI passed on the branch.", covers: true, written: "CI passed on the branch." });
  assert.equal(play(f.jobs[0]!, "finished"), "CI passed on the branch.");
  assert.equal(state("exact-ok"), undefined);
  assert.equal(diagnosticFor("exact-ok"), "playback-finished");

  // Prototype property word ("The constructor changed.") must never throw and suppresses when exact.
  request(f, "constructor-word", {
    takeaway: "The constructor changed.",
    covers: true,
    written: "The constructor changed.",
  });
  assert.equal(play(f.jobs.at(-1)!, "finished"), "The constructor changed.");
  assert.equal(state("constructor-word"), undefined);

  // Case-sensitive value ("Set MODE to Prod." vs "Set mode to prod.") and quoted argument ("Pass \"dry run\" to the tool.") must NOT suppress.
  request(f, "case-sensitive-drop", {
    takeaway: "Set mode to prod.",
    covers: true,
    written: "Set MODE to Prod.",
  });
  assert.equal(play(f.jobs.at(-1)!, "finished"), "Set mode to prod. " + REPLY_MORE_IN_INBOX);
  assert.equal(state("case-sensitive-drop"), "filed");
  assert.equal(f.replies.get("case-sensitive-drop")?.deliveryReason, "incomplete-coverage");

  request(f, "quote-boundary-drop", {
    takeaway: "Pass dry run to the tool.",
    covers: true,
    written: "Pass \"dry run\" to the tool.",
  });
  assert.equal(play(f.jobs.at(-1)!, "finished"), "Pass dry run to the tool. " + REPLY_MORE_IN_INBOX);
  assert.equal(state("quote-boundary-drop"), "filed");
  assert.equal(f.replies.get("quote-boundary-drop")?.deliveryReason, "incomplete-coverage");

  // Dropping an article inside a quoted literal argument ("Pass \"the build\"" vs "Pass \"build\"") must NOT suppress.
  request(f, "quoted-article-drop", {
    takeaway: "Pass \"build\" to the tool.",
    covers: true,
    written: "Pass \"the build\" to the tool.",
  });
  assert.equal(play(f.jobs.at(-1)!, "finished"), "Pass \"build\" to the tool. " + REPLY_MORE_IN_INBOX);
  assert.equal(state("quoted-article-drop"), "filed");
  assert.equal(f.replies.get("quoted-article-drop")?.deliveryReason, "incomplete-coverage");

  // Quoted literal internal whitespace, formatting characters, and leading signed values must NOT suppress.
  request(f, "quoted-double-space-drop", {
    takeaway: "Set the label to \"dry run\".",
    covers: true,
    written: "Set the label to \"dry  run\".",
  });
  assert.equal(play(f.jobs.at(-1)!, "finished"), "Set the label to \"dry run\". " + REPLY_MORE_IN_INBOX);
  assert.equal(state("quoted-double-space-drop"), "filed");
  assert.equal(f.replies.get("quoted-double-space-drop")?.deliveryReason, "incomplete-coverage");

  request(f, "quoted-emphasis-drop", {
    takeaway: "Pass \"use beta\" to the tool.",
    covers: true,
    written: "Pass \"use *beta*\" to the tool.",
  });
  assert.equal(play(f.jobs.at(-1)!, "finished"), "Pass \"use beta\" to the tool. " + REPLY_MORE_IN_INBOX);
  assert.equal(state("quoted-emphasis-drop"), "filed");
  assert.equal(f.replies.get("quoted-emphasis-drop")?.deliveryReason, "incomplete-coverage");

  request(f, "leading-signed-value-drop", {
    takeaway: "5 dollars is the adjustment.",
    covers: true,
    written: "- 5 dollars is the adjustment.",
  });
  assert.equal(play(f.jobs.at(-1)!, "finished"), "5 dollars is the adjustment. " + REPLY_MORE_IN_INBOX);
  assert.equal(state("leading-signed-value-drop"), "filed");
  assert.equal(f.replies.get("leading-signed-value-drop")?.deliveryReason, "incomplete-coverage");

  request(f, "leading-multi-space-sign-drop", {
    takeaway: "5 dollars is the adjustment.",
    covers: true,
    written: "-  5 dollars is the adjustment.",
  });
  assert.equal(play(f.jobs.at(-1)!, "finished"), "5 dollars is the adjustment. " + REPLY_MORE_IN_INBOX);
  assert.equal(state("leading-multi-space-sign-drop"), "filed");
  assert.equal(f.replies.get("leading-multi-space-sign-drop")?.deliveryReason, "incomplete-coverage");

  request(f, "combining-mark-drop", {
    takeaway: "Use cafe as the label.",
    covers: true,
    written: "Use cafe\u0301 as the label.",
  });
  assert.equal(play(f.jobs.at(-1)!, "finished"), "Use cafe as the label. " + REPLY_MORE_IN_INBOX);
  assert.equal(state("combining-mark-drop"), "filed");
  assert.equal(f.replies.get("combining-mark-drop")?.deliveryReason, "incomplete-coverage");

  // Turning Focused Inbox off AFTER handoff of an already-admitted strict Reply must keep strict
  // coverage through settlement so a written caveat is never dropped by legacy attestation-only logic.
  request(f, "inflight-strict-rollback", {
    takeaway: "CI passed.",
    covers: true,
    written: "CI passed, except the voice spec was skipped.",
  });
  const inflightStrictJob = f.jobs.at(-1)!;
  inflightStrictJob.render();
  inflightStrictJob.handedOff?.();
  applyFeatureFlagIntent({ kind: "flag", id: FOCUSED_INBOX_FLAG_ID, enabled: false });
  inflightStrictJob.settled?.("finished");
  applyFeatureFlagIntent({ kind: "flag", id: FOCUSED_INBOX_FLAG_ID, enabled: true });
  assert.equal(state("inflight-strict-rollback"), "filed", "rolling back focused-inbox after handoff must preserve strict coverage and file the caveat");
  assert.equal(f.replies.get("inflight-strict-rollback")?.deliveryReason, "incomplete-coverage");

  // Sentence-initial case distinction ("Prod is ready." vs "prod is ready.") and comma boundary
  // before affirmative instruction ("Do not deploy, restart the workers.") must NOT suppress.
  request(f, "initial-case-drop", {
    takeaway: "prod is ready.",
    covers: true,
    written: "Prod is ready.",
  });
  assert.equal(play(f.jobs.at(-1)!, "finished"), "prod is ready. " + REPLY_MORE_IN_INBOX);
  assert.equal(state("initial-case-drop"), "filed");
  assert.equal(f.replies.get("initial-case-drop")?.deliveryReason, "incomplete-coverage");

  request(f, "comma-negation-drop", {
    takeaway: "Do not deploy restart the workers.",
    covers: true,
    written: "Do not deploy, restart the workers.",
  });
  assert.equal(play(f.jobs.at(-1)!, "finished"), "Do not deploy restart the workers. " + REPLY_MORE_IN_INBOX);
  assert.equal(state("comma-negation-drop"), "filed");
  assert.equal(f.replies.get("comma-negation-drop")?.deliveryReason, "incomplete-coverage");

  // Written question turned into a spoken instruction ("Deploy to production?" vs "Deploy to production.") must NOT suppress;
  // matching spoken question ("Deploy to production?") suppresses cleanly under unspoken.
  request(f, "question-as-instruction", {
    takeaway: "Deploy to production.",
    covers: true,
    written: "Deploy to production?",
  });
  assert.equal(play(f.jobs.at(-1)!, "finished"), "Deploy to production. " + REPLY_MORE_IN_INBOX);
  assert.equal(state("question-as-instruction"), "filed");
  assert.equal(f.replies.get("question-as-instruction")?.deliveryReason, "incomplete-coverage");

  request(f, "question-preserved", {
    takeaway: "Deploy to production?",
    covers: true,
    written: "Deploy to production?",
  });
  assert.equal(play(f.jobs.at(-1)!, "finished"), "Deploy to production?");
  assert.equal(state("question-preserved"), undefined);
  assert.equal(diagnosticFor("question-preserved"), "playback-finished");

  // Sign flip in spoken takeaway ("5" vs written "-5") must NOT suppress under unspoken.
  request(f, "sign-flip", { takeaway: "The balance is 5 dollars.", covers: true, written: "The balance is -5 dollars." });
  assert.equal(play(f.jobs.at(-1)!, "finished"), "The balance is 5 dollars. " + REPLY_MORE_IN_INBOX);
  assert.equal(state("sign-flip"), "filed");
  assert.equal(f.replies.get("sign-flip")?.deliveryReason, "incomplete-coverage");

  // Negation scope reversal ("Do not wait. Deploy to production." vs "Do not deploy to production.") must NOT suppress.
  request(f, "negation-shift", {
    takeaway: "Do not wait. Deploy to production.",
    covers: true,
    written: "Do not deploy to production.",
  });
  assert.equal(play(f.jobs.at(-1)!, "finished"), "Do not wait. Deploy to production. " + REPLY_MORE_IN_INBOX);
  assert.equal(state("negation-shift"), "filed");
  assert.equal(f.replies.get("negation-shift")?.deliveryReason, "incomplete-coverage");

  // Omitted comparison operator ("Target latency is 50 milliseconds." vs "Target latency is ≤ 50 milliseconds.") must NOT suppress.
  request(f, "limit-drop", {
    takeaway: "Target latency is 50 milliseconds.",
    covers: true,
    written: "Target latency is \u2264 50 milliseconds.",
  });
  assert.equal(play(f.jobs.at(-1)!, "finished"), "Target latency is 50 milliseconds. " + REPLY_MORE_IN_INBOX);
  assert.equal(state("limit-drop"), "filed");
  assert.equal(f.replies.get("limit-drop")?.deliveryReason, "incomplete-coverage");

  // Strikethrough withdrawn instruction must NOT suppress under unspoken.
  request(f, "strikethrough-drop", {
    takeaway: "Deploy to production. Deploy to staging.",
    covers: true,
    written: "~~Deploy to production.~~ Deploy to staging.",
  });
  assert.equal(play(f.jobs.at(-1)!, "finished"), "Deploy to production. Deploy to staging. " + REPLY_MORE_IN_INBOX);
  assert.equal(state("strikethrough-drop"), "filed");
  assert.equal(f.replies.get("strikethrough-drop")?.deliveryReason, "incomplete-coverage");

  // Subtraction without surrounding spaces ("8-3" vs spoken "8 3") must NOT suppress under unspoken.
  request(f, "sub-no-space", {
    takeaway: "8 3 equals 5.",
    covers: true,
    written: "8-3 equals 5.",
  });
  assert.equal(play(f.jobs.at(-1)!, "finished"), "8 3 equals 5. " + REPLY_MORE_IN_INBOX);
  assert.equal(state("sub-no-space"), "filed");
  assert.equal(f.replies.get("sub-no-space")?.deliveryReason, "incomplete-coverage");

  // Formula subtraction between letters ("x-y" vs "x y") and exponentiation ("2**3" vs "2 3") must NOT suppress.
  request(f, "formula-sub", {
    takeaway: "The formula is x y.",
    covers: true,
    written: "The formula is x-y.",
  });
  assert.equal(play(f.jobs.at(-1)!, "finished"), "The formula is x y. " + REPLY_MORE_IN_INBOX);
  assert.equal(state("formula-sub"), "filed");
  assert.equal(f.replies.get("formula-sub")?.deliveryReason, "incomplete-coverage");

  request(f, "formula-exp", {
    takeaway: "The result is 2 3.",
    covers: true,
    written: "The result is 2**3.",
  });
  assert.equal(play(f.jobs.at(-1)!, "finished"), "The result is 2 3. " + REPLY_MORE_IN_INBOX);
  assert.equal(state("formula-exp"), "filed");
  assert.equal(f.replies.get("formula-exp")?.deliveryReason, "incomplete-coverage");

  // En-dash numeric range omitted ("Ports 80 82 are reserved." / "Open ports 80, 85.") must NOT suppress.
  request(f, "range-space-drop", {
    takeaway: "Ports 80 82 are reserved.",
    covers: true,
    written: "Ports 80\u201382 are reserved.",
  });
  assert.equal(play(f.jobs.at(-1)!, "finished"), "Ports 80 82 are reserved. " + REPLY_MORE_IN_INBOX);
  assert.equal(state("range-space-drop"), "filed");
  assert.equal(f.replies.get("range-space-drop")?.deliveryReason, "incomplete-coverage");

  request(f, "range-comma-drop", {
    takeaway: "Open ports 80, 85.",
    covers: true,
    written: "Open ports 80\u201385.",
  });
  assert.equal(play(f.jobs.at(-1)!, "finished"), "Open ports 80, 85. " + REPLY_MORE_IN_INBOX);
  assert.equal(state("range-comma-drop"), "filed");
  assert.equal(f.replies.get("range-comma-drop")?.deliveryReason, "incomplete-coverage");

  // 4-digit range ("Ports 8000–8002 are reserved.") also stays filed when spoken omits the range.
  request(f, "range-8000-drop", {
    takeaway: "Ports 8000 8002 are reserved.",
    covers: true,
    written: "Ports 8000\u20138002 are reserved.",
  });
  play(f.jobs.at(-1)!, "finished");
  assert.equal(state("range-8000-drop"), "filed");

  // Pre- vs post-64 KiB truncation pair: both finals have byte-for-byte identical 64 KiB stored
  // prefixes that pass strict coverage; only the second adds a caveat beyond byte 65,536.
  const pad64k = " ".repeat(65_600);
  const cleanOver64k = "CI passed on the branch." + pad64k;
  const caveatOver64k = "CI passed on the branch." + pad64k + " Except the voice spec was skipped.";
  assert.equal(boundedReplyText(cleanOver64k).text, boundedReplyText(caveatOver64k).text);

  request(f, "over64k-clean", { takeaway: "CI passed on the branch.", covers: true, written: cleanOver64k });
  assert.equal(play(f.jobs.at(-1)!, "finished"), "CI passed on the branch.");
  assert.equal(state("over64k-clean"), undefined, "fully covered >64 KiB final suppresses under unspoken");
  assert.equal(diagnosticFor("over64k-clean"), "playback-finished");

  request(f, "caveat-64k", { takeaway: "CI passed on the branch.", covers: true, written: caveatOver64k });
  assert.equal(play(f.jobs.at(-1)!, "finished"), "CI passed on the branch. " + REPLY_MORE_IN_INBOX);
  assert.equal(state("caveat-64k"), "filed");
  const caveatItem = f.replies.get("caveat-64k")!;
  assert.equal(caveatItem.deliveryReason, "incomplete-coverage");
  assert.equal(caveatItem.truncated, true);
  assert.ok(caveatItem.conversationKey?.startsWith("conv:"));
  assert.equal(diagnosticFor("caveat-64k"), "filed");

  // Failed playback -> files once with playback-failed reason.
  request(f, "synth-fail", { takeaway: "CI passed on the branch.", covers: true, written: "CI passed on the branch." });
  play(f.jobs.at(-1)!, "failed");
  assert.equal(f.replies.get("synth-fail")?.deliveryReason, "playback-failed");

  // Under always -> complete speech still retains exactly one original with policy-always reason.
  setVoiceConfig({ spokenReplies: { replyFiling: "always" } });
  request(f, "always-ok", { takeaway: "CI passed on the branch.", covers: true, written: "CI passed on the branch." });
  assert.equal(play(f.jobs.at(-1)!, "finished"), "CI passed on the branch.");
  assert.equal(f.replies.get("always-ok")?.deliveryReason, "policy-always");

  // Category visibility rechecked at render/handoff: hiding Replies switches cue to conversation
  // when no bound Report is visible, points to the Inbox while a bound Report is visible, and
  // switches back to the conversation once that Report is hidden before render.
  applyFeatureFlagIntent({ kind: "flag", id: INBOX_TITLE_BAR_FLAG_ID, enabled: true });
  setUiConfig({ inbox: { categories: { replies: false, reports: true } } });
  t.after(() => setUiConfig({ inbox: { categories: { replies: true, reports: true } } }));
  request(f, "hidden-cat", { kind: "work", written: "Work finished with one warning." });
  assert.equal(play(f.jobs.at(-1)!, "finished"), REPLY_IN_CONVERSATION);
  assert.equal(state("hidden-cat"), "filed");

  const reports = new ReportManager(f.registry, { now: () => f.clock.now, replies: f.replies });
  t.after(() => reports.stop());
  const settleHiddenWithReport = request(f, "hidden-with-report", { kind: "work", written: "Work finished cleanly.", confirm: false });
  const boundReport = await reports.post(f.registry.getSession(f.sessionId)!, { title: "Bound work report", body: "Summary." });
  openDb().prepare("UPDATE reports SET request_id = 'hidden-with-report' WHERE id = ?").run(boundReport.id);
  settleHiddenWithReport();
  const reportCueJob = f.jobs.at(-1)!;
  assert.equal(reportCueJob.render(), REPLY_IN_INBOX, "visible bound Report directs cue to Inbox even when Replies are hidden");
  setUiConfig({ inbox: { categories: { replies: false, reports: false } } });
  assert.equal(reportCueJob.render(), REPLY_IN_CONVERSATION, "hiding bound Report switches cue back to conversation");
  assert.equal(play(reportCueJob, "finished"), REPLY_IN_CONVERSATION);
  assert.equal(state("hidden-with-report"), "filed");
});

test("D1 preservation guard: under focused-inbox, a bound Report never discards or clears a Reply across binding before final, awaiting restart, and after filing; off restores legacy substitution", async t => {
  for (const policy of ["unspoken", "always"] as const) {
    const f = await fixture(t, { replyFiling: policy });
    withFocusedInbox(t, true);
    const reports = new ReportManager(f.registry, { now: () => f.clock.now, replies: f.replies });
    t.after(() => reports.stop());

    // 1. Report bound BEFORE verified final adds a material caveat and synthesis fails.
    const settleBefore = request(f, `before-${policy}`, {
      takeaway: "CI passed.",
      covers: true,
      written: "CI passed, except the voice migration test still needs a rerun.",
      confirm: false,
    });
    const session = f.registry.getSession(f.sessionId)!;
    const reportBefore = await reports.post(session, { title: "CI summary", body: "Summary report." });
    assert.equal(
      (openDb().prepare("SELECT request_id FROM reports WHERE id = ?").get(reportBefore.id) as { request_id: string | null }).request_id,
      `before-${policy}`,
      "candidate binding stays recorded on the Report for Phase 4",
    );
    settleBefore();
    play(f.jobs.at(-1)!, "failed");
    assert.equal(state(`before-${policy}`), "filed", `bound before final + failed synthesis preserves Reply under ${policy}`);
    assert.match(f.replies.get(`before-${policy}`)!.text, /voice migration test still needs a rerun/u);

    // Restart preserves the exact same unread request ID and caveat.
    f.replies.stop();
    const restarted = new ReplyManager(f.registry, { now: () => f.clock.now });
    t.after(() => restarted.stop());
    assert.equal(restarted.get(`before-${policy}`)?.id, `before-${policy}`);
    assert.match(restarted.get(`before-${policy}`)!.text, /voice migration test still needs a rerun/u);
  }

  // 2. Report bound WHILE awaiting playback + restart recovery, and bound AFTER filing.
  const f = await fixture(t, { replyFiling: "unspoken" });
  withFocusedInbox(t, true);
  const reports = new ReportManager(f.registry, { now: () => f.clock.now, replies: f.replies });
  t.after(() => reports.stop());
  const session = f.registry.getSession(f.sessionId)!;

  request(f, "awaiting-bound", { takeaway: "CI passed.", covers: true, written: "CI passed with one caveat." });
  assert.equal(state("awaiting-bound"), "awaiting-outcome");
  const rAwaiting = await reports.post(session, { title: "Mid-flight report", body: "Body." });
  openDb().prepare("UPDATE reports SET request_id = 'awaiting-bound' WHERE id = ?").run(rAwaiting.id);
  f.replies.stop();
  const recovered = new ReplyManager(f.registry, { now: () => f.clock.now });
  t.after(() => recovered.stop());
  assert.equal(state("awaiting-bound"), "filed", "startup recovery still files an awaiting Reply with a bound Report under focused-inbox");

  // Bound AFTER filing: reportPosted does not handle the Reply.
  recovered.reportPosted("awaiting-bound");
  assert.equal(state("awaiting-bound"), "filed");
  assert.equal(recovered.get("awaiting-bound")?.deliveryReason, "restart-recovery");

  // A standalone Report alone never creates a Reply.
  const beforeCount = recovered.list().length;
  await reports.post(session, { title: "Standalone report", body: "Independent finding." });
  assert.equal(recovered.list().length, beforeCount);

  // 3. Preview OFF restores legacy D1 substitution.
  applyFeatureFlagIntent({ kind: "flag", id: FOCUSED_INBOX_FLAG_ID, enabled: false });
  recovered.reportPosted("awaiting-bound");
  assert.equal(state("awaiting-bound"), "handled");
});

test("conversation identity stays opaque and stable across SDK resume and terminal transfer, resolves legacy rows locally, and splits on reset, fork, new task or uncertain rebind", async t => {
  const f = await fixture(t, { replyFiling: "always" });
  withFocusedInbox(t, true);

  request(f, "c-1", { takeaway: "First answer.", covers: true, written: "First answer." });
  play(f.jobs.at(-1)!, "finished");
  request(f, "c-2", { takeaway: "Second answer.", covers: true, written: "Second answer." });
  play(f.jobs.at(-1)!, "finished");
  const k1 = f.replies.get("c-1")!.conversationKey!;
  const k2 = f.replies.get("c-2")!.conversationKey!;
  assert.equal(k1, k2, "same conversation shares one opaque key");
  assert.ok(k1.startsWith("conv:"));
  assert.ok(!k1.includes("/test") && !k1.includes(f.sessionId), "never exposes raw cwd or session id");

  // Genuine SDK resume (new Registry after restart with different PID and cwd, same native session and episode) keeps the same key.
  const currentSession = f.registry.getSession(f.sessionId)!;
  const resumedRegistry = new Registry();
  resumedRegistry.registerSdkSession({
    id: f.sessionId,
    name: "Finch",
    cwd: "/moved-worktree",
    agent: "claude",
    agentSessionId: currentSession.agentSessionId!,
    pid: 99999,
  });
  const resumedReplies = new ReplyManager(resumedRegistry, { now: () => f.clock.now });
  t.after(() => resumedReplies.stop());
  const resumedIdentity = resumedRegistry.operatorReplyIdentity(f.sessionId)!;
  const resumeNow = f.clock.now;
  createPendingTurn({ noteKey: f.sessionId, id: "c-resumed", text: "Status?", now: resumeNow, operatorTarget: { sessionId: f.sessionId, answerPolicy: "questions" } });
  const rTurn = claimNextPendingTurn(f.sessionId, resumeNow)!;
  retireDeliveredPendingTurnKey("c-resumed", rTurn.revision, resumeNow, null, f.sessionId, resumedIdentity);
  openDb().prepare("UPDATE operator_request_deliveries SET channel = 'voice' WHERE request_id = 'c-resumed'").run();
  const rReceipt = stageWrittenReply(f.sessionId, resumedIdentity, { requestId: "c-resumed", kind: "information", final: true, takeaway: "Resumed answer.", covers: true })?.receipt;
  resumedReplies.stage(f.sessionId, "c-resumed", { takeaway: "Resumed answer.", covers: true });
  const rNative = toMessage({ type: "assistant", uuid: "c-resumed-final", message: { role: "assistant", content: "Resumed answer.\n\n[mission-control:final receipt=" + rReceipt + "]", stop_reason: "end_turn" } })!;
  assert.equal(bindWrittenReply(resumedIdentity, rNative), "c-resumed");
  admitWrittenAnswer(resumedRegistry, f.sessionId, "c-resumed", "receipt", { recordId: "c-resumed-final", text: "Resumed answer." }, resumedReplies);
  play(f.jobs.at(-1)!, "finished");
  assert.equal(resumedReplies.get("c-resumed")!.conversationKey, k1, "PID and cwd changes on resume keep continuity");

  // Genuine terminal transfer (adopted session_runtime_transfers row matching nativeId and adopted
  // successor episode) keeps the same key, while a reset 500 ms after adoption splits cleanly.
  const sourceEpisode = f.registry.workEpisodeForSession(f.sessionId)!;
  const terminalId = "sdk:transferred-1";
  f.registry.registerSdkSession({
    id: terminalId,
    name: "Finch",
    cwd: "/test",
    agent: "claude",
    agentSessionId: currentSession.agentSessionId!,
    pid: 77777,
  });
  const terminalEpisode = f.registry.workEpisodeForSession(terminalId)!;
  const now = f.clock.now;
  const adoptedAt = Math.max(now, terminalEpisode.startedAt) + 100;
  openDb().prepare(`INSERT INTO session_runtime_transfers (
      id, source_session_id, successor_session_id, note_key, task_id, state, reason, facts_json, revision, created_at, updated_at
    ) VALUES ('tr-1', ?, ?, ?, NULL, 'adopted', 'Transferred', ?, 1, ?, ?)`)
    .run(
      f.sessionId,
      terminalId,
      currentSession.agentSessionId!,
      JSON.stringify({
        nativeId: currentSession.agentSessionId!,
        sourceEpisodeId: sourceEpisode.episodeId,
        successorEpisodeId: terminalEpisode.episodeId,
      }),
      adoptedAt - 50,
      adoptedAt,
    );
  const terminalIdentity = f.registry.operatorReplyIdentity(terminalId)!;
  createPendingTurn({ noteKey: terminalId, id: "c-transfer", text: "Status?", now, operatorTarget: { sessionId: terminalId, answerPolicy: "questions" } });
  const turn = claimNextPendingTurn(terminalId, now)!;
  retireDeliveredPendingTurnKey("c-transfer", turn.revision, now, null, terminalId, terminalIdentity);
  openDb().prepare("UPDATE operator_request_deliveries SET channel = 'voice' WHERE request_id = 'c-transfer'").run();
  const receipt = stageWrittenReply(terminalId, terminalIdentity, { requestId: "c-transfer", kind: "information", final: true, takeaway: "Transferred.", covers: true })?.receipt;
  f.replies.stage(terminalId, "c-transfer", { takeaway: "Transferred.", covers: true });
  const native = toMessage({ type: "assistant", uuid: "c-transfer-final", message: { role: "assistant", content: "Transferred.\n\n[mission-control:final receipt=" + receipt + "]", stop_reason: "end_turn" } })!;
  assert.equal(bindWrittenReply(terminalIdentity, native), "c-transfer");
  admitWrittenAnswer(f.registry, terminalId, "c-transfer", "receipt", { recordId: "c-transfer-final", text: "Transferred." }, f.replies);
  play(f.jobs.at(-1)!, "finished");
  assert.equal(f.replies.get("c-transfer")!.conversationKey, k1, "adopted terminal transfer preserves conversation key");

  // Resetting the work episode 500 ms after adoption (same native ID, task, and resident run) MUST split.
  const postTransferReset = f.registry.resetWorkEpisode(terminalId, { at: adoptedAt + 500 });
  assert.ok(postTransferReset && postTransferReset.episodeId !== terminalEpisode.episodeId);
  const postTransferIdentity = f.registry.operatorReplyIdentity(terminalId)!;
  createPendingTurn({ noteKey: terminalId, id: "c-transfer-reset-500ms", text: "Status?", now: adoptedAt + 500, operatorTarget: { sessionId: terminalId, answerPolicy: "questions" } });
  const ptTurn = claimNextPendingTurn(terminalId, adoptedAt + 500)!;
  retireDeliveredPendingTurnKey("c-transfer-reset-500ms", ptTurn.revision, adoptedAt + 500, null, terminalId, postTransferIdentity);
  openDb().prepare("UPDATE operator_request_deliveries SET channel = 'voice' WHERE request_id = 'c-transfer-reset-500ms'").run();
  const ptReceipt = stageWrittenReply(terminalId, postTransferIdentity, { requestId: "c-transfer-reset-500ms", kind: "information", final: true, takeaway: "Reset after transfer.", covers: true })?.receipt;
  f.replies.stage(terminalId, "c-transfer-reset-500ms", { takeaway: "Reset after transfer.", covers: true });
  const ptNative = toMessage({ type: "assistant", uuid: "c-transfer-reset-500ms-final", message: { role: "assistant", content: "Reset after transfer.\n\n[mission-control:final receipt=" + ptReceipt + "]", stop_reason: "end_turn" } })!;
  assert.equal(bindWrittenReply(postTransferIdentity, ptNative), "c-transfer-reset-500ms");
  admitWrittenAnswer(f.registry, terminalId, "c-transfer-reset-500ms", "receipt", { recordId: "c-transfer-reset-500ms-final", text: "Reset after transfer." }, f.replies);
  play(f.jobs.at(-1)!, "finished");
  assert.notEqual(f.replies.get("c-transfer-reset-500ms")!.conversationKey, k1, "episode reset 500ms after adoption splits conversation key");

  // Legacy transfer row WITHOUT successorEpisodeId also splits an episode started 500 ms after adoption.
  const legacyTermId = "sdk:transferred-legacy-1";
  f.registry.registerSdkSession({
    id: legacyTermId,
    name: "Finch",
    cwd: "/test",
    agent: "claude",
    agentSessionId: currentSession.agentSessionId!,
    pid: 77778,
  });
  const legacyTermEp = f.registry.workEpisodeForSession(legacyTermId)!;
  const legacyAdoptedAt = Math.max(now, legacyTermEp.startedAt) + 100;
  openDb().prepare(`INSERT INTO session_runtime_transfers (
      id, source_session_id, successor_session_id, note_key, task_id, state, reason, facts_json, revision, created_at, updated_at
    ) VALUES ('tr-legacy-1', ?, ?, ?, NULL, 'adopted', 'Transferred', ?, 1, ?, ?)`)
    .run(
      f.sessionId,
      legacyTermId,
      currentSession.agentSessionId!,
      JSON.stringify({ nativeId: currentSession.agentSessionId!, sourceEpisodeId: sourceEpisode.episodeId }),
      legacyAdoptedAt - 50,
      legacyAdoptedAt,
    );
  const legacyTermIdentity = f.registry.operatorReplyIdentity(legacyTermId)!;
  createPendingTurn({ noteKey: legacyTermId, id: "c-transfer-legacy-ok", text: "Status?", now: legacyAdoptedAt, operatorTarget: { sessionId: legacyTermId, answerPolicy: "questions" } });
  const ltTurn = claimNextPendingTurn(legacyTermId, legacyAdoptedAt)!;
  retireDeliveredPendingTurnKey("c-transfer-legacy-ok", ltTurn.revision, legacyAdoptedAt, null, legacyTermId, legacyTermIdentity);
  openDb().prepare("UPDATE operator_request_deliveries SET channel = 'voice' WHERE request_id = 'c-transfer-legacy-ok'").run();
  const ltReceipt = stageWrittenReply(legacyTermId, legacyTermIdentity, { requestId: "c-transfer-legacy-ok", kind: "information", final: true, takeaway: "Legacy ok.", covers: true })?.receipt;
  f.replies.stage(legacyTermId, "c-transfer-legacy-ok", { takeaway: "Legacy ok.", covers: true });
  const ltNative = toMessage({ type: "assistant", uuid: "c-transfer-legacy-ok-final", message: { role: "assistant", content: "Legacy ok.\n\n[mission-control:final receipt=" + ltReceipt + "]", stop_reason: "end_turn" } })!;
  assert.equal(bindWrittenReply(legacyTermIdentity, ltNative), "c-transfer-legacy-ok");
  admitWrittenAnswer(f.registry, legacyTermId, "c-transfer-legacy-ok", "receipt", { recordId: "c-transfer-legacy-ok-final", text: "Legacy ok." }, f.replies);
  play(f.jobs.at(-1)!, "finished");
  assert.equal(f.replies.get("c-transfer-legacy-ok")!.conversationKey, k1, "legacy adopted transfer preserves key for pre-adoption episode");

  const legacyReset = f.registry.resetWorkEpisode(legacyTermId, { at: legacyAdoptedAt + 500 });
  assert.ok(legacyReset && legacyReset.episodeId !== legacyTermEp.episodeId);
  const legacyResetIdentity = f.registry.operatorReplyIdentity(legacyTermId)!;
  createPendingTurn({ noteKey: legacyTermId, id: "c-transfer-legacy-reset-500ms", text: "Status?", now: legacyAdoptedAt + 500, operatorTarget: { sessionId: legacyTermId, answerPolicy: "questions" } });
  const lrTurn = claimNextPendingTurn(legacyTermId, legacyAdoptedAt + 500)!;
  retireDeliveredPendingTurnKey("c-transfer-legacy-reset-500ms", lrTurn.revision, legacyAdoptedAt + 500, null, legacyTermId, legacyResetIdentity);
  openDb().prepare("UPDATE operator_request_deliveries SET channel = 'voice' WHERE request_id = 'c-transfer-legacy-reset-500ms'").run();
  const lrReceipt = stageWrittenReply(legacyTermId, legacyResetIdentity, { requestId: "c-transfer-legacy-reset-500ms", kind: "information", final: true, takeaway: "Legacy reset.", covers: true })?.receipt;
  f.replies.stage(legacyTermId, "c-transfer-legacy-reset-500ms", { takeaway: "Legacy reset.", covers: true });
  const lrNative = toMessage({ type: "assistant", uuid: "c-transfer-legacy-reset-500ms-final", message: { role: "assistant", content: "Legacy reset.\n\n[mission-control:final receipt=" + lrReceipt + "]", stop_reason: "end_turn" } })!;
  assert.equal(bindWrittenReply(legacyResetIdentity, lrNative), "c-transfer-legacy-reset-500ms");
  admitWrittenAnswer(f.registry, legacyTermId, "c-transfer-legacy-reset-500ms", "receipt", { recordId: "c-transfer-legacy-reset-500ms-final", text: "Legacy reset." }, f.replies);
  play(f.jobs.at(-1)!, "finished");
  assert.notEqual(f.replies.get("c-transfer-legacy-reset-500ms")!.conversationKey, k1, "legacy transfer splits episode started 500ms after adoption");

  // Fork / new native session gets a distinct key.
  const forkId = "sdk:fork-1";
  f.registry.registerSdkSession({ id: forkId, name: "Finch", cwd: "/test", agent: "claude", agentSessionId: "fork-native-99" });
  const forkIdentity = f.registry.operatorReplyIdentity(forkId)!;
  createPendingTurn({ noteKey: forkId, id: "c-fork", text: "Status?", now, operatorTarget: { sessionId: forkId, answerPolicy: "questions" } });
  const fTurn = claimNextPendingTurn(forkId, now)!;
  retireDeliveredPendingTurnKey("c-fork", fTurn.revision, now, null, forkId, forkIdentity);
  openDb().prepare("UPDATE operator_request_deliveries SET channel = 'voice' WHERE request_id = 'c-fork'").run();
  const fReceipt = stageWrittenReply(forkId, forkIdentity, { requestId: "c-fork", kind: "information", final: true, takeaway: "Forked.", covers: true })?.receipt;
  f.replies.stage(forkId, "c-fork", { takeaway: "Forked.", covers: true });
  const fNative = toMessage({ type: "assistant", uuid: "c-fork-final", message: { role: "assistant", content: "Forked.\n\n[mission-control:final receipt=" + fReceipt + "]", stop_reason: "end_turn" } })!;
  assert.equal(bindWrittenReply(forkIdentity, fNative), "c-fork");
  admitWrittenAnswer(f.registry, forkId, "c-fork", "receipt", { recordId: "c-fork-final", text: "Forked." }, f.replies);
  play(f.jobs.at(-1)!, "finished");
  assert.notEqual(f.replies.get("c-fork")!.conversationKey, k1, "fork gets a fresh conversation key");

  // Work episode reset with the SAME native session ID splits conversation identity.
  const resetEpisode = f.registry.resetWorkEpisode(f.sessionId, { at: ++f.clock.now });
  assert.ok(resetEpisode && resetEpisode.episodeId !== sourceEpisode.episodeId);
  assert.equal(f.registry.getSession(f.sessionId)?.agentSessionId, currentSession.agentSessionId);
  const resetIdentity = f.registry.operatorReplyIdentity(f.sessionId)!;
  assert.ok(resetIdentity);
  createPendingTurn({ noteKey: f.sessionId, id: "c-reset", text: "Status?", now: ++f.clock.now, operatorTarget: { sessionId: f.sessionId, answerPolicy: "questions" } });
  const resetTurn = claimNextPendingTurn(f.sessionId, f.clock.now)!;
  retireDeliveredPendingTurnKey("c-reset", resetTurn.revision, f.clock.now, null, f.sessionId, resetIdentity);
  openDb().prepare("UPDATE operator_request_deliveries SET channel = 'voice' WHERE request_id = 'c-reset'").run();
  const resetReceipt = stageWrittenReply(f.sessionId, resetIdentity, { requestId: "c-reset", kind: "information", final: true, takeaway: "After reset.", covers: true })?.receipt;
  f.replies.stage(f.sessionId, "c-reset", { takeaway: "After reset.", covers: true });
  const resetNative = toMessage({ type: "assistant", uuid: "c-reset-final", message: { role: "assistant", content: "After reset.\n\n[mission-control:final receipt=" + resetReceipt + "]", stop_reason: "end_turn" } })!;
  assert.equal(bindWrittenReply(resetIdentity, resetNative), "c-reset");
  admitWrittenAnswer(f.registry, f.sessionId, "c-reset", "receipt", { recordId: "c-reset-final", text: "After reset." }, f.replies);
  play(f.jobs.at(-1)!, "finished");
  const resetKey = f.replies.get("c-reset")!.conversationKey!;
  assert.ok(resetKey.startsWith("conv:"));
  assert.notEqual(resetKey, k1, "work episode reset with same native ID splits conversation key");

  // Task reassignment with the SAME native session ID and SAME episode splits conversation identity.
  f.registry.upsertTask(mkTask({
    id: "task-reassigned-2",
    title: "Reassigned task",
    status: "running",
    sessionId: f.sessionId,
    worktreePath: null,
  }));
  f.registry.bindTaskToWorkEpisode("task-reassigned-2", f.sessionId);
  const taskIdentity = f.registry.operatorReplyIdentity(f.sessionId)!;
  assert.ok(taskIdentity && taskIdentity.includes("task-reassigned-2"));
  createPendingTurn({ noteKey: f.sessionId, id: "c-task", text: "Status?", now: ++f.clock.now, operatorTarget: { sessionId: f.sessionId, answerPolicy: "questions" } });
  const taskTurn = claimNextPendingTurn(f.sessionId, f.clock.now)!;
  retireDeliveredPendingTurnKey("c-task", taskTurn.revision, f.clock.now, null, f.sessionId, taskIdentity);
  openDb().prepare("UPDATE operator_request_deliveries SET channel = 'voice' WHERE request_id = 'c-task'").run();
  const taskReceipt = stageWrittenReply(f.sessionId, taskIdentity, { requestId: "c-task", kind: "information", final: true, takeaway: "New task.", covers: true })?.receipt;
  f.replies.stage(f.sessionId, "c-task", { takeaway: "New task.", covers: true });
  const taskNative = toMessage({ type: "assistant", uuid: "c-task-final", message: { role: "assistant", content: "New task.\n\n[mission-control:final receipt=" + taskReceipt + "]", stop_reason: "end_turn" } })!;
  assert.equal(bindWrittenReply(taskIdentity, taskNative), "c-task");
  admitWrittenAnswer(f.registry, f.sessionId, "c-task", "receipt", { recordId: "c-task-final", text: "New task." }, f.replies);
  play(f.jobs.at(-1)!, "finished");
  const taskKey = f.replies.get("c-task")!.conversationKey!;
  assert.ok(taskKey.startsWith("conv:"));
  assert.notEqual(taskKey, resetKey, "task reassignment with same native ID and episode splits conversation key");
  assert.notEqual(taskKey, k1);

  // Uncertain live rebind (`awaitingAgentRebind`) yields null live identity and isolates the new Reply under `req:`.
  const rebindEpisode = f.registry.resetWorkEpisode(f.sessionId, {
    awaitingAgentRebind: true,
    previousAgentSessionId: currentSession.agentSessionId,
    at: ++f.clock.now,
  });
  assert.equal(rebindEpisode?.awaitingAgentRebind, true);
  assert.equal(f.registry.operatorReplyIdentity(f.sessionId), null, "uncertain live rebind withholds verified identity");
  createPendingTurn({ noteKey: f.sessionId, id: "c-rebind", text: "Status?", now: ++f.clock.now, operatorTarget: { sessionId: f.sessionId, answerPolicy: "questions" } });
  const rebindTurn = claimNextPendingTurn(f.sessionId, f.clock.now)!;
  retireDeliveredPendingTurnKey("c-rebind", rebindTurn.revision, f.clock.now, null, f.sessionId, null);
  openDb().prepare("UPDATE operator_request_deliveries SET channel = 'voice' WHERE request_id = 'c-rebind'").run();
  const rebindFiling = f.replies.confirm(f.sessionId, "c-rebind", { recordId: "c-rebind-final", text: "Uncertain rebind reply." }, "unstaged-single-input", "", null);
  rebindFiling?.file("unstaged");
  const rebindKey = f.replies.get("c-rebind")!.conversationKey!;
  assert.ok(rebindKey.startsWith("req:"), "uncertain live rebind gets isolated per-request key");
  assert.notEqual(rebindKey, k1);
  assert.notEqual(rebindKey, resetKey);
  assert.notEqual(rebindKey, taskKey);

  // Resident-run boundary: keep native ID, episode, and task fixed for a resident author.
  const resTaskId = "resident-task-iso";
  const resSessionId = "sdk:resident-iso";
  f.registry.registerSdkSession({
    id: resSessionId,
    name: "ResidentFinch",
    cwd: "/test",
    agent: "claude",
    agentSessionId: "resident-native-fixed",
  });
  f.registry.upsertTask(mkTask({
    id: resTaskId,
    title: "Resident loop",
    status: "running",
    sessionId: resSessionId,
    worktreePath: null,
  }));
  f.registry.bindTaskToWorkEpisode(resTaskId, resSessionId);
  const resIdentity = f.registry.operatorReplyIdentity(resSessionId)!;
  assert.ok(resIdentity && resIdentity.includes(resTaskId));
  const resRunsMock = t.mock.method(f.registry, "listResidentRuns", () => [
    {
      id: "run-a",
      taskId: resTaskId,
      profileId: "resident-profile-1",
      name: "ResidentFinch",
      settings: { identity: { voice: "supertonic-3/F1", name: "ResidentFinch" }, board: { colorId: "blue" } },
    },
    {
      id: "run-b",
      taskId: resTaskId,
      profileId: "resident-profile-1",
      name: "ResidentFinch",
      settings: { identity: { voice: "supertonic-3/F1", name: "ResidentFinch" }, board: { colorId: "blue" } },
    },
  ] as unknown as import("../src/shared/residents.ts").ResidentRunSummary[]);
  t.after(() => resRunsMock.mock.restore());

  const fileResidentReply = (reqId: string, runId: string | null) => {
    createPendingTurn({ noteKey: resSessionId, id: reqId, text: "Status?", now: ++f.clock.now, operatorTarget: { sessionId: resSessionId, answerPolicy: "questions" } });
    const pending = claimNextPendingTurn(resSessionId, f.clock.now)!;
    retireDeliveredPendingTurnKey(reqId, pending.revision, f.clock.now, null, resSessionId, resIdentity);
    openDb().prepare("UPDATE operator_request_deliveries SET channel = 'voice' WHERE request_id = ?").run(reqId);
    const rec = stageWrittenReply(resSessionId, resIdentity, { requestId: reqId, kind: "information", final: true, takeaway: "Resident ok.", covers: true })?.receipt;
    f.replies.stage(resSessionId, reqId, { takeaway: "Resident ok.", covers: true });
    const msg = toMessage({ type: "assistant", uuid: reqId + "-final", message: { role: "assistant", content: "Resident ok.\n\n[mission-control:final receipt=" + rec + "]", stop_reason: "end_turn" } })!;
    assert.equal(bindWrittenReply(resIdentity, msg), reqId);
    openDb().prepare("UPDATE operator_request_deliveries SET resident_run_id = ? WHERE request_id = ?").run(runId, reqId);
    admitWrittenAnswer(f.registry, resSessionId, reqId, "receipt", { recordId: reqId + "-final", text: "Resident ok." }, f.replies);
    play(f.jobs.at(-1)!, "finished");
    return f.replies.get(reqId)!.conversationKey!;
  };

  const resKeyA1 = fileResidentReply("c-res-a1", "run-a");
  const resKeyA2 = fileResidentReply("c-res-a2", "run-a");
  const resKeyB = fileResidentReply("c-res-b", "run-b");
  const resKeyNone1 = fileResidentReply("c-res-none-1", null);
  const resKeyNone2 = fileResidentReply("c-res-none-2", null);
  assert.ok(resKeyA1.startsWith("conv:"));
  assert.equal(resKeyA1, resKeyA2, "same resident run shares one conversation key");
  assert.ok(resKeyB.startsWith("conv:"));
  assert.notEqual(resKeyB, resKeyA1, "different resident run with same native ID, episode and task splits key");
  assert.ok(resKeyNone1.startsWith("req:"), "resident reply without verified run gets per-request key");
  assert.ok(resKeyNone2.startsWith("req:"));
  assert.notEqual(resKeyNone1, resKeyNone2, "resident replies without verified run never merge");

  // Legacy unread rows resolve locally without rewriting SQLite; unknown legacy gets per-request key.
  openDb().prepare(`INSERT INTO voice_replies (request_id, session_id, caller_identity, speaker_key, voice_id, author_name, channel, written_text, state, filed_at)
    VALUES ('legacy-known', ?, ?, 'session:legacy', 'supertonic-3/F1', 'Finch', 'voice', 'Legacy known.', 'filed', ?),
           ('legacy-unknown', ?, NULL, 'session:legacy', 'supertonic-3/F1', 'Finch', 'voice', 'Legacy unknown.', 'filed', ?)`)
    .run(f.sessionId, f.identity, now, f.sessionId, now);
  assert.equal(f.replies.get("legacy-known")!.conversationKey, k1, "legacy row with valid caller_identity resolves to matching conv key");
  assert.ok(f.replies.get("legacy-unknown")!.conversationKey!.startsWith("req:"), "legacy row without identity gets isolated per-request key");
  assert.equal(
    (openDb().prepare("SELECT conversation_key FROM voice_replies WHERE request_id = 'legacy-known'").get() as { conversation_key: string | null }).conversation_key,
    null,
    "resolving legacy rows never rewrites history",
  );
});

test("A2: held playback clears only its own proven duplicate under unspoken at both points, rejects damaged/stale/always/incomplete/conflict cases, and never leaks proof to HeldLine", async t => {
  for (const id of ["voice", "voice-spoken-replies", "voice-inbox-replies", FOCUSED_INBOX_FLAG_ID] as const) {
    applyFeatureFlagIntent({ kind: "flag", id, enabled: true });
    t.after(() => applyFeatureFlagIntent({ kind: "flag", id, enabled: false }));
  }
  setVoiceConfig({
    muted: false,
    speech: { playback: true },
    spokenReplies: { directAnswers: true, holdDuringCalls: true, replyFiling: "unspoken", replyScope: "voice", replyRetentionDays: 7 },
  });
  t.mock.method(voiceStateStore, "speakerUnavailable", () => null);
  t.after(() => voiceStateStore.reset());
  openDb().exec("DELETE FROM voice_call_holds; DELETE FROM voice_call_hold_state; DELETE FROM voice_replies; DELETE FROM reply_mutes; DELETE FROM voice_announcements;");

  const registry = new Registry();
  const sessionId = "sdk:held-proof-session";
  registry.registerSdkSession({ id: sessionId, name: "Finch", cwd: "/test", agent: "claude", agentSessionId: "held-proof-native" });
  const identity = registry.operatorReplyIdentity(sessionId)!;
  const events: Array<{ type: string; id?: string; reason?: string }> = [];
  t.after(registry.subscribe(event => {
    if (event.type === "voice_reply_remove") events.push({ type: event.type, id: event.id, reason: event.reason });
  }));

  let now = Date.now();
  const finishes: Array<(outcome: HeldPlaybackOutcome) => void> = [];
  const fakePlayer: HeldLinePlayer = {
    play(_line, done) {
      finishes.push(done);
      return null;
    },
    stop() {},
  };
  const holdQueue = new CallHoldQueue({
    store: databaseCallHoldStore(),
    wallNow: () => now,
    changed() {},
    player: fakePlayer,
  });
  const replies = new ReplyManager(registry, {
    now: () => now,
    callHolds: () => holdQueue,
    speakerUnavailable: () => null,
  });
  t.after(() => replies.stop());

  function confirmHeldReply(
    id: string,
    takeaway: string,
    written: string,
    covers: boolean,
    queue: CallHoldQueue = holdQueue,
    manager: ReplyManager = replies,
    long?: { spokenAnswer: string; level: "detailed" | "extended" },
  ) {
    createPendingTurn({ noteKey: sessionId, id, text: "Status?", now: ++now, operatorTarget: { sessionId, answerPolicy: "explicit" } });
    const turn = claimNextPendingTurn(sessionId, ++now)!;
    retireDeliveredPendingTurnKey(id, turn.revision, now, null, sessionId, identity);
    openDb().prepare("UPDATE operator_request_deliveries SET channel = 'voice', answer_level = ? WHERE request_id = ?")
      .run(long?.level ?? "brief", id);
    const receipt = stageWrittenReply(sessionId, identity, {
      requestId: id,
      kind: "information",
      final: true,
      takeaway,
      covers,
      ...(long && { spokenAnswer: long.spokenAnswer }),
    })?.receipt;
    assert.ok(receipt);
    manager.stage(sessionId, id, {
      takeaway,
      covers,
      ...(long && { spokenAnswer: long.spokenAnswer, level: long.level }),
    });
    const msg = toMessage({ type: "assistant", uuid: id + "-final", message: { role: "assistant", content: written + "\n\n[mission-control:final receipt=" + receipt + "]", stop_reason: "end_turn" } })!;
    assert.equal(bindWrittenReply(identity, msg), id);

    // Intercept speech.open to divert through the real holdQueue with announcement.heldProof / onHeld.
    let divertedJob: import("../src/server/voice/speech.ts").AnnouncementJob | null = null;
    const mockOpen = t.mock.method(voiceStateStore.speech, "open", (_p: string, _t: string, _c: null, job: import("../src/server/voice/speech.ts").AnnouncementJob) => {
      divertedJob = job;
      const rendered = { text: job.render(), level: job.budget?.() ?? null };
      const proof = job.heldProof?.(rendered) ?? null;
      const held = queue.hold(
        { speaker: job.speaker, name: job.speakerName ?? "Finch", voiceId: job.voice.id, kind: job.kind, text: rendered.text, ...(rendered.level && { level: rendered.level }) },
        proof ?? undefined,
      );
      job.onHeld?.(held.id, queue.hasProof(held.id));
      return null;
    });
    try {
      admitWrittenAnswer(registry, sessionId, id, "receipt", { recordId: id + "-final", text: written }, manager);
    } finally {
      mockOpen.mock.restore();
    }
    assert.ok(divertedJob);
    return queue.list().lines.at(-1)!;
  }

  // 1. Exact duplicate held under unspoken -> filed immediately, proof never leaks to HeldLine, Play all clears ONLY it.
  const exactHold = confirmHeldReply("held-exact", "CI passed on the branch.", "CI passed on the branch.", true);
  const caveatHold = confirmHeldReply("held-caveat", "CI passed.", "CI passed, except the voice spec was skipped.", true);
  // Neighboring Reply with no held match must never suffer collateral clearance.
  const alwaysHold = (() => {
    setVoiceConfig({ spokenReplies: { replyFiling: "always" } });
    const held = confirmHeldReply("held-always", "Build green.", "Build green.", true);
    setVoiceConfig({ spokenReplies: { replyFiling: "unspoken" } });
    return held;
  })();

  assert.equal(state("held-exact"), "filed");
  assert.equal(replies.get("held-exact")?.deliveryReason, "held-during-call");
  assert.equal(state("held-caveat"), "filed");
  assert.equal(state("held-always"), "filed");

  // Browser-facing HeldLine must carry NO proof fields.
  for (const line of holdQueue.list().lines) {
    assert.deepEqual(
      Object.keys(line).filter(k => k.includes("proof") || k.includes("request") || k.includes("fingerprint") || k.includes("conversation") || k.includes("filing") || k.includes("coverage")),
      [],
      "HeldLine sent to the browser must never expose proof fields",
    );
  }

  // Audio Mark read never clears written text.
  holdQueue.markRead([exactHold.id]);
  assert.equal(state("held-exact"), "filed", "marking held audio read never clears written Reply");

  // Interrupted replay leaves text unread.
  assert.equal(holdQueue.play([exactHold.id]), null);
  finishes.pop()!("stopped");
  assert.equal(state("held-exact"), "filed", "stopped held replay never clears written Reply");

  // Complete Play of exactHold clears ONLY held-exact with distinct handled_by = 'held-playback'.
  assert.equal(holdQueue.play([exactHold.id]), null);
  finishes.pop()!("finished");
  assert.equal(state("held-exact"), "handled");
  assert.equal(
    (openDb().prepare("SELECT handled_by FROM voice_replies WHERE request_id = 'held-exact'").get() as { handled_by: string }).handled_by,
    "held-playback",
  );
  assert.equal(diagnosticFor("held-exact"), "handled-held-playback");
  assert.ok(events.some(e => e.type === "voice_reply_remove" && e.id === "held-exact" && e.reason === "held-playback"));
  assert.equal(state("held-caveat"), "filed", "incomplete caveat Reply survives");
  assert.equal(state("held-always"), "filed", "originally-always Reply survives");

  // Play all finishes caveatHold and alwaysHold: neither clears written text!
  assert.equal(holdQueue.play([caveatHold.id, alwaysHold.id]), null);
  finishes.pop()!("finished");
  finishes.pop()!("finished");
  assert.equal(state("held-caveat"), "filed", "incomplete coverage held replay never clears text");
  assert.equal(state("held-always"), "filed", "held reply filed under always never clears even when current policy is unspoken");

  // Mid-line policy switch to always refuses clearance.
  const midSwitch = confirmHeldReply("held-mid-switch", "Tests passed.", "Tests passed.", true);
  assert.equal(holdQueue.play([midSwitch.id]), null);
  setVoiceConfig({ spokenReplies: { replyFiling: "always" } });
  finishes.pop()!("finished");
  assert.equal(state("held-mid-switch"), "filed", "switching to always mid-replay blocks clearance");
  setVoiceConfig({ spokenReplies: { replyFiling: "unspoken" } });

  // Active follow-up task conflict refuses clearance.
  const conflictHold = confirmHeldReply("held-conflict", "Deploy done.", "Deploy done.", true);
  openDb().prepare("UPDATE voice_replies SET follow_up_task_id = 'task-99' WHERE request_id = 'held-conflict'").run();
  assert.equal(holdQueue.play([conflictHold.id]), null);
  finishes.pop()!("finished");
  assert.equal(state("held-conflict"), "filed", "active follow-up task prevents held-playback clearance");

  // Damaged proof fingerprint after restart refuses clearance without throwing; intact persisted proof after restart succeeds.
  const damagedHold = confirmHeldReply("held-damaged", "Lint clean.", "Lint clean.", true);
  const restartOkHold = confirmHeldReply("held-restart-ok", "Build passed.", "Build passed.", true);
  openDb().prepare("UPDATE voice_call_holds SET reply_render_fingerprint = ? WHERE id = ?")
    .run("0".repeat(64), damagedHold.id);

  // Simulate daemon restart by loading fresh CallHoldQueue + ReplyManager from SQLite.
  replies.stop();
  const restartedQueue = new CallHoldQueue({
    store: databaseCallHoldStore(),
    wallNow: () => now,
    changed() {},
    player: fakePlayer,
  });
  const restartedReplies = new ReplyManager(registry, {
    now: () => now,
    callHolds: () => restartedQueue,
    speakerUnavailable: () => null,
  });
  t.after(() => restartedReplies.stop());

  assert.equal(restartedQueue.play([damagedHold.id, restartOkHold.id]), null);
  finishes.pop()!("finished");
  finishes.pop()!("finished");
  assert.equal(state("held-damaged"), "filed", "damaged fingerprint refuses clearance");
  assert.equal(state("held-restart-ok"), "handled", "intact persisted proof clears matching duplicate after restart");

  // Preview invalidation clears persisted proof while keeping audio playable without authority.
  const invalidatedHold = confirmHeldReply("held-invalidated", "Ready now.", "Ready now.", true, restartedQueue, restartedReplies);
  applyFeatureFlagIntent({ kind: "flag", id: FOCUSED_INBOX_FLAG_ID, enabled: false });
  assert.equal(restartedQueue.hasProof(invalidatedHold.id), false);
  applyFeatureFlagIntent({ kind: "flag", id: FOCUSED_INBOX_FLAG_ID, enabled: true });
  assert.equal(restartedQueue.play([invalidatedHold.id]), null);
  finishes.pop()!("finished");
  assert.equal(state("held-invalidated"), "filed", "preview invalidation strips proof permanently even after re-enable");

  // Preview rollback WHILE held playback is in flight: disabling and re-enabling focused-inbox
  // after playback started and captured startingProof must still refuse clearance when finished arrives,
  // while persisting the held audio line's read timestamp.
  const inflightRollbackHold = confirmHeldReply("held-inflight-rollback", "Checks clean.", "Checks clean.", true, restartedQueue, restartedReplies);
  const eventsBeforeInflightRollback = events.length;
  assert.equal(restartedQueue.play([inflightRollbackHold.id]), null);
  const inflightFinish = finishes.pop()!;
  applyFeatureFlagIntent({ kind: "flag", id: FOCUSED_INBOX_FLAG_ID, enabled: false });
  applyFeatureFlagIntent({ kind: "flag", id: FOCUSED_INBOX_FLAG_ID, enabled: true });
  inflightFinish("finished");
  assert.notEqual(
    (openDb().prepare("SELECT read_at FROM voice_call_holds WHERE id = ?").get(inflightRollbackHold.id) as { read_at: number | null } | undefined)?.read_at ?? null,
    null,
    "in-flight preview rollback still persists the completed held line's audio read mark",
  );
  assert.notEqual(restartedQueue.list().lines.find(l => l.id === inflightRollbackHold.id)?.readAt, null);
  assert.equal(state("held-inflight-rollback"), "filed", "preview rollback while held playback is in flight refuses clearance");
  assert.equal(events.length, eventsBeforeInflightRollback, "in-flight rollback emits no removal event");

  // Real VoiceShellReport call during held playback stops it unread, and a stale late `finished`
  // callback arriving after the new call started must leave the held audio unread in SQLite and
  // neither clear the Reply nor emit removal.
  const callInterrupted = confirmHeldReply("held-call-interrupt", "All green.", "All green.", true, restartedQueue, restartedReplies);
  const eventsBeforeCallInterrupt = events.length;
  assert.equal(restartedQueue.play([callInterrupted.id]), null);
  const staleCallFinish = finishes.pop()!;
  restartedQueue.callStarted();
  staleCallFinish("finished");
  assert.equal(
    (openDb().prepare("SELECT read_at FROM voice_call_holds WHERE id = ?").get(callInterrupted.id) as { read_at: number | null } | undefined)?.read_at ?? null,
    null,
    "stale completion after callStarted must leave held audio unread in SQLite",
  );
  assert.equal(restartedQueue.list().lines.find(l => l.id === callInterrupted.id)?.readAt, null);
  assert.equal(state("held-call-interrupt"), "filed", "stale completion after callStarted must not clear written Reply");
  assert.equal(events.length, eventsBeforeCallInterrupt, "stale completion after callStarted emits no removal event");
  assert.ok(VoiceShellReportSchema.parse({ callActive: true }).callActive);

  // Expiry clears held proof so a stale hold cannot act on an expired Reply.
  const expiringHold = confirmHeldReply("held-expiring", "Done today.", "Done today.", true, restartedQueue, restartedReplies);
  assert.equal(restartedQueue.hasProof(expiringHold.id), true);
  now += 8 * REPLY_DAY_MS;
  restartedReplies.sweep();
  assert.equal(state("held-expiring"), undefined);
  assert.equal(restartedQueue.hasProof(expiringHold.id), false);
  assert.equal(heldRenderFingerprint("takeaway", null, "Done today.").length, 64);

  // markRead and insert persistence failures both fail closed without clearing the written Reply.
  const baseStore = databaseCallHoldStore();
  let failInsert = false;
  let failMarkRead = true;
  const flakyQueue = new CallHoldQueue({
    store: {
      ...baseStore,
      insert(line, proof, proofEpoch) {
        if (failInsert) throw new Error("insert disk error");
        baseStore.insert(line, proof, proofEpoch);
      },
      markRead(ids, readAt) {
        if (failMarkRead) throw new Error("markRead disk error");
        baseStore.markRead(ids, readAt);
      },
      markPlayedRead(id, readAt, verifiedProof) {
        if (failMarkRead) throw new Error("markRead disk error");
        return baseStore.markPlayedRead?.(id, readAt, verifiedProof) ?? false;
      },
    },
    wallNow: () => now,
    changed() {},
    player: fakePlayer,
  });
  restartedReplies.stop();
  const flakyReplies = new ReplyManager(registry, {
    now: () => now,
    callHolds: () => flakyQueue,
    speakerUnavailable: () => null,
  });
  t.after(() => flakyReplies.stop());
  const warnMock = t.mock.method(console, "warn", () => {});
  t.after(() => warnMock.mock.restore());

  // Failed hold insert keeps the line in memory without proof; completing playback never clears the Reply.
  failInsert = true;
  failMarkRead = false;
  const insertFailHold = confirmHeldReply("held-insert-fail", "Checks passed.", "Checks passed.", true, flakyQueue, flakyReplies);
  const eventsBeforeInsertFail = events.length;
  assert.equal(flakyQueue.hasProof(insertFailHold.id), false, "failed hold insert must withhold proof");
  assert.equal(state("held-insert-fail"), "filed");
  assert.equal(flakyQueue.play([insertFailHold.id]), null);
  finishes.pop()!("finished");
  assert.equal(state("held-insert-fail"), "filed", "completing playback of unpersisted hold never clears written Reply");
  assert.equal(events.slice(eventsBeforeInsertFail).some(e => e.id === "held-insert-fail"), false);
  failInsert = false;

  // Negation scope reversal held reply must never clear on complete held playback.
  const negShiftHold = confirmHeldReply(
    "held-neg-shift",
    "Do not wait. Deploy to production.",
    "Do not deploy to production.",
    true,
    flakyQueue,
    flakyReplies,
  );
  assert.equal(flakyQueue.play([negShiftHold.id]), null);
  finishes.pop()!("finished");
  assert.equal(state("held-neg-shift"), "filed", "negation scope shift must not clear held duplicate");

  // Case-sensitive values and quoted argument boundaries must NOT clear on held playback.
  const caseHold = confirmHeldReply(
    "held-case-sensitive",
    "Set mode to prod.",
    "Set MODE to Prod.",
    true,
    flakyQueue,
    flakyReplies,
  );
  assert.equal(flakyQueue.play([caseHold.id]), null);
  finishes.pop()!("finished");
  assert.equal(state("held-case-sensitive"), "filed", "case change in technical value must not clear held duplicate");

  const quoteHold = confirmHeldReply(
    "held-quote-boundary",
    "Pass dry run to the tool.",
    "Pass \"dry run\" to the tool.",
    true,
    flakyQueue,
    flakyReplies,
  );
  assert.equal(flakyQueue.play([quoteHold.id]), null);
  finishes.pop()!("finished");
  assert.equal(state("held-quote-boundary"), "filed", "dropped argument quotes must not clear held duplicate");

  const quotedArticleHold = confirmHeldReply(
    "held-quoted-article",
    "Pass \"build\" to the tool.",
    "Pass \"the build\" to the tool.",
    true,
    flakyQueue,
    flakyReplies,
  );
  assert.equal(flakyQueue.play([quotedArticleHold.id]), null);
  finishes.pop()!("finished");
  assert.equal(state("held-quoted-article"), "filed", "dropped article inside quoted argument must not clear held duplicate");

  const initialCaseHold = confirmHeldReply(
    "held-initial-case",
    "prod is ready.",
    "Prod is ready.",
    true,
    flakyQueue,
    flakyReplies,
  );
  assert.equal(flakyQueue.play([initialCaseHold.id]), null);
  finishes.pop()!("finished");
  assert.equal(state("held-initial-case"), "filed", "sentence-initial case change must not clear held duplicate");

  const commaNegHold = confirmHeldReply(
    "held-comma-negation",
    "Do not deploy restart the workers.",
    "Do not deploy, restart the workers.",
    true,
    flakyQueue,
    flakyReplies,
  );
  assert.equal(flakyQueue.play([commaNegHold.id]), null);
  finishes.pop()!("finished");
  assert.equal(state("held-comma-negation"), "filed", "omitted comma before affirmative clause must not clear held duplicate");

  // Written question turned into a spoken instruction ("Deploy to production?" vs "Deploy to production.") must NOT clear on held playback.
  const questionHold = confirmHeldReply(
    "held-question-as-instruction",
    "Deploy to production.",
    "Deploy to production?",
    true,
    flakyQueue,
    flakyReplies,
  );
  assert.equal(flakyQueue.play([questionHold.id]), null);
  finishes.pop()!("finished");
  assert.equal(state("held-question-as-instruction"), "filed", "written question spoken as an instruction must not clear held duplicate");

  // Quoted literal spacing/formatting and leading signed values must NOT clear on held playback.
  const literalSpaceHold = confirmHeldReply(
    "held-literal-space",
    "Set the label to \"dry run\".",
    "Set the label to \"dry  run\".",
    true,
    flakyQueue,
    flakyReplies,
  );
  assert.equal(flakyQueue.play([literalSpaceHold.id]), null);
  finishes.pop()!("finished");
  assert.equal(state("held-literal-space"), "filed", "quoted literal double-space mismatch must not clear held duplicate");

  const literalStarHold = confirmHeldReply(
    "held-literal-star",
    "Pass \"use beta\" to the tool.",
    "Pass \"use *beta*\" to the tool.",
    true,
    flakyQueue,
    flakyReplies,
  );
  assert.equal(flakyQueue.play([literalStarHold.id]), null);
  finishes.pop()!("finished");
  assert.equal(state("held-literal-star"), "filed", "quoted literal emphasis mismatch must not clear held duplicate");

  const leadingSignHold = confirmHeldReply(
    "held-leading-sign",
    "5 dollars is the adjustment.",
    "- 5 dollars is the adjustment.",
    true,
    flakyQueue,
    flakyReplies,
  );
  assert.equal(flakyQueue.play([leadingSignHold.id]), null);
  finishes.pop()!("finished");
  assert.equal(state("held-leading-sign"), "filed", "leading signed value must not be stripped as a bullet or clear held duplicate");

  const leadingMultiSpaceSignHold = confirmHeldReply(
    "held-leading-multi-space-sign",
    "5 dollars is the adjustment.",
    "-  5 dollars is the adjustment.",
    true,
    flakyQueue,
    flakyReplies,
  );
  assert.equal(flakyQueue.play([leadingMultiSpaceSignHold.id]), null);
  finishes.pop()!("finished");
  assert.equal(state("held-leading-multi-space-sign"), "filed", "leading signed value with multiple spaces must not clear held duplicate");

  const combiningMarkHold = confirmHeldReply(
    "held-combining-mark-drop",
    "Use cafe as the label.",
    "Use cafe\u0301 as the label.",
    true,
    flakyQueue,
    flakyReplies,
  );
  assert.equal(flakyQueue.play([combiningMarkHold.id]), null);
  finishes.pop()!("finished");
  assert.equal(state("held-combining-mark-drop"), "filed", "omitted Unicode combining mark must not clear held duplicate");

  // En-dash numeric range omitted ("Open ports 80, 85." vs "Open ports 80–85.") must NOT clear on held playback.
  const rangeHold = confirmHeldReply(
    "held-range-drop",
    "Open ports 80, 85.",
    "Open ports 80\u201385.",
    true,
    flakyQueue,
    flakyReplies,
  );
  assert.equal(rangeHold.text, "Open ports 80, 85.");
  assert.equal(flakyQueue.play([rangeHold.id]), null);
  finishes.pop()!("finished");
  assert.equal(state("held-range-drop"), "filed", "omitted en-dash range must not clear held duplicate");

  // Formula subtraction between letters ("x-y" vs "x y") must NOT clear on held playback.
  const formulaSubHold = confirmHeldReply(
    "held-formula-sub",
    "The formula is x y.",
    "The formula is x-y.",
    true,
    flakyQueue,
    flakyReplies,
  );
  assert.equal(flakyQueue.play([formulaSubHold.id]), null);
  finishes.pop()!("finished");
  assert.equal(state("held-formula-sub"), "filed", "omitted formula subtraction operator must not clear held duplicate");

  // Strikethrough withdrawn instruction must NOT clear on held playback.
  const strikeHold = confirmHeldReply(
    "held-strikethrough",
    "Deploy to production. Deploy to staging.",
    "~~Deploy to production.~~ Deploy to staging.",
    true,
    flakyQueue,
    flakyReplies,
  );
  assert.equal(flakyQueue.play([strikeHold.id]), null);
  finishes.pop()!("finished");
  assert.equal(state("held-strikethrough"), "filed", "strikethrough withdrawal must not clear held duplicate");

  // Omitted comparison operator ("Target latency is 50 milliseconds." vs "Target latency is ≤ 50 milliseconds.") must NOT clear on held playback.
  const limitHold = confirmHeldReply(
    "held-limit-drop",
    "Target latency is 50 milliseconds.",
    "Target latency is \u2264 50 milliseconds.",
    true,
    flakyQueue,
    flakyReplies,
  );
  assert.equal(flakyQueue.play([limitHold.id]), null);
  finishes.pop()!("finished");
  assert.equal(state("held-limit-drop"), "filed", "omitted comparison operator must not clear held duplicate");

  // Longest supplied spoken version (`spoken-answer`): completed held playback of the matching
  // Detailed answer clears its Reply, while completed playback of the shorter takeaway fallback
  // leaves the written Reply filed.
  applyFeatureFlagIntent({ kind: "flag", id: "voice-answer-length", enabled: true });
  t.after(() => applyFeatureFlagIntent({ kind: "flag", id: "voice-answer-length", enabled: false }));
  const detailedAnswer = "The build passed. Every unit check finished cleanly. Nothing is blocked.";
  const partsMock = t.mock.method(voiceStateStore, "speechParts", () => true);
  let longMatchHold: import("../src/shared/voice-call-holds.ts").HeldLine;
  try {
    longMatchHold = confirmHeldReply(
      "held-long-match",
      "The build passed.",
      detailedAnswer,
      true,
      flakyQueue,
      flakyReplies,
      { spokenAnswer: detailedAnswer, level: "detailed" },
    );
  } finally {
    partsMock.mock.restore();
  }
  assert.equal(longMatchHold.level, "detailed");
  assert.equal(longMatchHold.text, detailedAnswer);
  assert.equal(flakyQueue.hasProof(longMatchHold.id), true);
  assert.equal(flakyQueue.play([longMatchHold.id]), null);
  finishes.pop()!("finished");
  assert.equal(state("held-long-match"), "handled", "matching longest spoken-answer held playback clears its Reply");
  assert.equal(
    (openDb().prepare("SELECT handled_by FROM voice_replies WHERE request_id = 'held-long-match'").get() as { handled_by: string }).handled_by,
    "held-playback",
  );

  // Shorter fallback (takeaway played when speechParts is false, even though spokenAnswer was supplied) must NOT clear.
  const noPartsMock = t.mock.method(voiceStateStore, "speechParts", () => false);
  let shortFallbackHold: import("../src/shared/voice-call-holds.ts").HeldLine;
  try {
    shortFallbackHold = confirmHeldReply(
      "held-short-fallback",
      "The build passed.",
      "The build passed.",
      true,
      flakyQueue,
      flakyReplies,
      { spokenAnswer: detailedAnswer, level: "detailed" },
    );
  } finally {
    noPartsMock.mock.restore();
  }
  assert.equal(shortFallbackHold.level, undefined);
  assert.equal(shortFallbackHold.text, "The build passed.");
  const eventsBeforeShortFallback = events.length;
  assert.equal(flakyQueue.play([shortFallbackHold.id]), null);
  finishes.pop()!("finished");
  assert.equal(state("held-short-fallback"), "filed", "shorter takeaway fallback must not clear Reply when spoken-answer was supplied");
  assert.equal(events.length, eventsBeforeShortFallback);

  // Separated negative sign ("The balance is − 5 dollars." vs spoken "The balance is 5 dollars.") must NOT clear on held playback.
  const sepSignHold = confirmHeldReply(
    "held-sep-sign",
    "The balance is 5 dollars.",
    "The balance is \u2212 5 dollars.",
    true,
    flakyQueue,
    flakyReplies,
  );
  assert.equal(flakyQueue.play([sepSignHold.id]), null);
  finishes.pop()!("finished");
  assert.equal(state("held-sep-sign"), "filed", "separated sign flip must not clear held duplicate");

  // Failure to persist held-playback clearance AFTER markRead succeeds: audio read mark persists,
  // written Reply stays filed, and no removal event is emitted.
  failInsert = false;
  failMarkRead = false;
  const clearWriteFailHold = confirmHeldReply("held-clear-write-fail", "Deploy green.", "Deploy green.", true, flakyQueue, flakyReplies);
  openDb().exec(`CREATE TEMP TRIGGER fail_voice_replies_held_clear BEFORE UPDATE ON voice_replies
    WHEN NEW.handled_by = 'held-playback'
    BEGIN SELECT RAISE(ABORT, 'disk busy on held clear'); END;`);
  t.after(() => { try { openDb().exec("DROP TRIGGER IF EXISTS temp.fail_voice_replies_held_clear"); } catch {} });
  const eventsBeforeClearWriteFail = events.length;
  assert.equal(flakyQueue.play([clearWriteFailHold.id]), null);
  finishes.pop()!("finished");
  assert.notEqual(
    (openDb().prepare("SELECT read_at FROM voice_call_holds WHERE id = ?").get(clearWriteFailHold.id) as { read_at: number | null } | undefined)?.read_at ?? null,
    null,
    "audio read mark must persist in SQLite even when Reply clearance UPDATE fails",
  );
  assert.notEqual(flakyQueue.list().lines.find(l => l.id === clearWriteFailHold.id)?.readAt, null);
  assert.equal(state("held-clear-write-fail"), "filed", "failed held-clearance UPDATE must leave Reply filed");
  assert.equal(events.length, eventsBeforeClearWriteFail, "failed held-clearance UPDATE must emit no removal event");
  openDb().exec("DROP TRIGGER IF EXISTS temp.fail_voice_replies_held_clear");

  failMarkRead = true;
  const flakyHold = confirmHeldReply("held-markread-fail", "Checks passed.", "Checks passed.", true, flakyQueue, flakyReplies);
  const eventsBefore = events.length;
  // First attempt: markRead throws -> Reply stays filed, no removal event, held line stays unread in memory.
  assert.equal(flakyQueue.play([flakyHold.id]), null);
  finishes.pop()!("finished");
  assert.equal(state("held-markread-fail"), "filed");
  assert.equal(events.length, eventsBefore);
  assert.equal(flakyQueue.list().lines.find(l => l.id === flakyHold.id)?.readAt, null);

  // Second attempt while markRead STILL fails -> must still fail closed and not emit removal.
  assert.equal(flakyQueue.play([flakyHold.id]), null);
  finishes.pop()!("finished");
  assert.equal(state("held-markread-fail"), "filed");
  assert.equal(events.length, eventsBefore);
  assert.equal(flakyQueue.list().lines.find(l => l.id === flakyHold.id)?.readAt, null);

  // Once markRead succeeds, a complete replay persists readAt and clears the duplicate once.
  failMarkRead = false;
  assert.equal(flakyQueue.play([flakyHold.id]), null);
  finishes.pop()!("finished");
  assert.equal(state("held-markread-fail"), "handled");
  assert.ok(events.slice(eventsBefore).some(e => e.type === "voice_reply_remove" && e.id === "held-markread-fail" && e.reason === "held-playback"));

  // Reconcile completed held playback with a pending Reply filing UPDATE retry:
  // 1) When ALL UPDATEs on voice_replies fail during hold AND during held playback, completing
  //    playback records verified settlement so when storage recovers and the retry runs, the row
  //    settles as handled-by-held-playback instead of creating an unread duplicate.
  // 2) When only filing UPDATE (NEW.state = 'filed') fails, completed held playback settles
  //    immediately and cancels the pending retry.
  // 3) If policy switches to 'always' before playback finishes, the retry still files the Reply.
  const retryTimers: Array<{ fn: () => void; ms: number; cleared: boolean }> = [];
  const retryQueue = new CallHoldQueue({
    store: databaseCallHoldStore(),
    wallNow: () => now,
    changed() {},
    player: fakePlayer,
  });
  flakyReplies.stop();
  const retryReplies = new ReplyManager(registry, {
    now: () => now,
    timers: {
      set(fn, ms) {
        const entry = { fn, ms, cleared: false };
        retryTimers.push(entry);
        return entry;
      },
      clear(handle) { (handle as { cleared: boolean }).cleared = true; },
    },
    callHolds: () => retryQueue,
    speakerUnavailable: () => null,
  });
  t.after(() => retryReplies.stop());

  const upserts: string[] = [];
  const stopUpsertSub = registry.subscribe(event => {
    if (event.type === "voice_reply_upsert") upserts.push(event.reply.id);
  });
  t.after(() => stopUpsertSub());

  // Case 1: Full UPDATE outage after confirmation (across wait, hold filing, and held playback),
  // followed by storage recovery before the pending retry runs.
  openDb().exec(`CREATE TEMP TRIGGER fail_all_voice_replies_update BEFORE UPDATE ON voice_replies
    WHEN OLD.confirmed_at IS NOT NULL
    BEGIN SELECT RAISE(ABORT, 'disk busy all updates'); END;`);
  t.after(() => { try { openDb().exec("DROP TRIGGER IF EXISTS temp.fail_all_voice_replies_update"); } catch {} });
  const pendingRetryHold = confirmHeldReply(
    "held-retry-reconcile",
    "All checks passed.",
    "All checks passed.",
    true,
    retryQueue,
    retryReplies,
  );
  assert.equal(state("held-retry-reconcile"), "staged", "initial filing UPDATE failure leaves confirmed row unfiled");
  assert.equal(retryQueue.hasProof(pendingRetryHold.id), true);
  assert.equal(retryQueue.play([pendingRetryHold.id]), null);
  finishes.pop()!("finished");
  assert.notEqual(
    (openDb().prepare("SELECT read_at FROM voice_call_holds WHERE id = ?").get(pendingRetryHold.id) as { read_at: number | null } | undefined)?.read_at ?? null,
    null,
    "held audio read mark persists even while voice_replies UPDATE is blocked",
  );
  // Storage recovers before the 2s filing retry fires.
  openDb().exec("DROP TRIGGER IF EXISTS temp.fail_all_voice_replies_update");
  const heldRetryTimer = retryTimers.find(timer => !timer.cleared && timer.ms === 2_000);
  assert.ok(heldRetryTimer, "failed held filing must have a pending 2s retry");
  heldRetryTimer.cleared = true;
  now += heldRetryTimer.ms;
  heldRetryTimer.fn();
  assert.equal(state("held-retry-reconcile"), "handled", "recovery after verified held playback settles row as handled");
  assert.equal(
    (openDb().prepare("SELECT handled_by FROM voice_replies WHERE request_id = 'held-retry-reconcile'").get() as { handled_by: string }).handled_by,
    "held-playback",
  );
  assert.equal(diagnosticFor("held-retry-reconcile"), "handled-held-playback");
  assert.equal(retryReplies.get("held-retry-reconcile"), null, "no unread duplicate Reply is created");
  assert.equal(upserts.includes("held-retry-reconcile"), false, "no voice_reply_upsert emitted for already-spoken held reply");
  assert.equal(registry.voiceReplyDeliveryFailuresNow().some(item => item.id === "held-retry-reconcile"), false);

  // Case 2: Filing-only UPDATE fails; held playback finishes while 'handled' UPDATE works -> settles immediately and cancels retry.
  openDb().exec(`CREATE TEMP TRIGGER fail_filing_only_update BEFORE UPDATE ON voice_replies
    WHEN NEW.state = 'filed'
    BEGIN SELECT RAISE(ABORT, 'disk busy filing'); END;`);
  t.after(() => { try { openDb().exec("DROP TRIGGER IF EXISTS temp.fail_filing_only_update"); } catch {} });
  const immediateReconcileHold = confirmHeldReply(
    "held-retry-immediate",
    "Deployment complete.",
    "Deployment complete.",
    true,
    retryQueue,
    retryReplies,
  );
  assert.equal(state("held-retry-immediate"), "awaiting-outcome");
  const pendingImmediateTimer = retryTimers.find(timer => !timer.cleared && timer.ms === 2_000);
  assert.ok(pendingImmediateTimer);
  assert.equal(retryQueue.play([immediateReconcileHold.id]), null);
  finishes.pop()!("finished");
  assert.equal(state("held-retry-immediate"), "handled", "held playback settles pending unfiled row immediately");
  assert.equal(pendingImmediateTimer.cleared, true, "immediate settlement cancels the pending filing retry");
  assert.equal(upserts.includes("held-retry-immediate"), false);

  // Case 3: Policy changes to 'always' before held playback completes -> retry MUST still file the Reply.
  const alwaysRetryHold = confirmHeldReply(
    "held-retry-always-switch",
    "Release tagged.",
    "Release tagged.",
    true,
    retryQueue,
    retryReplies,
  );
  assert.equal(state("held-retry-always-switch"), "awaiting-outcome");
  setVoiceConfig({ spokenReplies: { replyFiling: "always" } });
  assert.equal(retryQueue.play([alwaysRetryHold.id]), null);
  finishes.pop()!("finished");
  setVoiceConfig({ spokenReplies: { replyFiling: "unspoken" } });
  openDb().exec("DROP TRIGGER IF EXISTS temp.fail_filing_only_update");
  const alwaysRetryTimer = retryTimers.find(timer => !timer.cleared && timer.ms === 2_000);
  assert.ok(alwaysRetryTimer);
  alwaysRetryTimer.cleared = true;
  now += alwaysRetryTimer.ms;
  alwaysRetryTimer.fn();
  assert.equal(state("held-retry-always-switch"), "filed", "policy switch to always before held playback keeps written Reply filed on retry");
  assert.equal(retryReplies.get("held-retry-always-switch")?.deliveryReason, "held-during-call");

  // Case 4: Restart during filing retry AFTER verified held playback finished while voice_replies
  // UPDATEs were failing: persisted verified completion reconciles the Reply to handled at startup,
  // while a sibling held line marked read MANUALLY (not played) is still recovered and filed unread.
  openDb().exec(`CREATE TEMP TRIGGER fail_all_voice_replies_update BEFORE UPDATE ON voice_replies
    WHEN OLD.confirmed_at IS NOT NULL
    BEGIN SELECT RAISE(ABORT, 'disk busy across restart'); END;`);
  const restartPlayedHold = confirmHeldReply(
    "held-restart-verified",
    "Migration verified.",
    "Migration verified.",
    true,
    retryQueue,
    retryReplies,
  );
  const restartManualHold = confirmHeldReply(
    "held-restart-manual-read",
    "Lint passed.",
    "Lint passed.",
    true,
    retryQueue,
    retryReplies,
  );
  assert.equal(state("held-restart-verified"), "staged");
  assert.equal(state("held-restart-manual-read"), "staged");
  // Complete playback on restartPlayedHold (sets read_at AND reply_playback_finished_at in SQLite).
  assert.equal(retryQueue.play([restartPlayedHold.id]), null);
  finishes.pop()!("finished");
  // Manually mark read on restartManualHold (sets read_at ONLY; reply_playback_finished_at stays NULL).
  retryQueue.markRead([restartManualHold.id]);
  assert.notEqual(
    (openDb().prepare("SELECT reply_playback_finished_at FROM voice_call_holds WHERE id = ?").get(restartPlayedHold.id) as { reply_playback_finished_at: number | null }).reply_playback_finished_at,
    null,
    "verified playback persists reply_playback_finished_at",
  );
  assert.equal(
    (openDb().prepare("SELECT reply_playback_finished_at FROM voice_call_holds WHERE id = ?").get(restartManualHold.id) as { reply_playback_finished_at: number | null }).reply_playback_finished_at,
    null,
    "manual Mark read must leave reply_playback_finished_at NULL",
  );

  // Drop trigger and simulate daemon restart BEFORE any retry timer fires (all in-memory state lost).
  openDb().exec("DROP TRIGGER IF EXISTS temp.fail_all_voice_replies_update");
  retryReplies.stop();
  const afterHeldRestartQueue = new CallHoldQueue({
    store: databaseCallHoldStore(),
    wallNow: () => now,
    changed() {},
    player: fakePlayer,
  });
  const afterHeldRestartReplies = new ReplyManager(registry, {
    now: () => now,
    callHolds: () => afterHeldRestartQueue,
    speakerUnavailable: () => null,
  });
  t.after(() => afterHeldRestartReplies.stop());

  assert.equal(state("held-restart-verified"), "handled", "startup reconciles verified held playback across restart");
  assert.equal(
    (openDb().prepare("SELECT handled_by FROM voice_replies WHERE request_id = 'held-restart-verified'").get() as { handled_by: string }).handled_by,
    "held-playback",
  );
  assert.equal(diagnosticFor("held-restart-verified"), "handled-held-playback");
  assert.equal(afterHeldRestartReplies.get("held-restart-verified"), null, "no unread duplicate after restart");
  assert.equal(afterHeldRestartQueue.hasProof(restartPlayedHold.id), false, "reconciled proof is cleared");

  assert.equal(state("held-restart-manual-read"), "filed", "manual audio Mark read still recovers and files written Reply on restart");
  assert.equal(afterHeldRestartReplies.get("held-restart-manual-read")?.deliveryReason, "held-during-call");

  // Case 5 (Item 2A): Hold insert succeeds, Reply filing UPDATE fails, daemon restarts BEFORE
  // playback: startup recovers the exact durable hold linkage (held_line_id + coverage_complete)
  // so later playback clears the filed duplicate cleanly.
  const prePlayTimers: Array<{ fn: () => void; ms: number; cleared: boolean }> = [];
  const prePlayQueue = new CallHoldQueue({
    store: databaseCallHoldStore(),
    wallNow: () => now,
    changed() {},
    player: fakePlayer,
  });
  afterHeldRestartReplies.stop();
  const prePlayReplies = new ReplyManager(registry, {
    now: () => now,
    timers: {
      set(fn, ms) {
        const entry = { fn, ms, cleared: false };
        prePlayTimers.push(entry);
        return entry;
      },
      clear(handle) { (handle as { cleared: boolean }).cleared = true; },
    },
    callHolds: () => prePlayQueue,
    speakerUnavailable: () => null,
  });
  t.after(() => prePlayReplies.stop());
  openDb().exec(`CREATE TEMP TRIGGER fail_preplay_file BEFORE UPDATE ON voice_replies
    WHEN OLD.confirmed_at IS NOT NULL
    BEGIN SELECT RAISE(ABORT, 'disk busy pre-play'); END;`);
  t.after(() => { try { openDb().exec("DROP TRIGGER IF EXISTS temp.fail_preplay_file"); } catch {} });
  const prePlayHold = confirmHeldReply(
    "held-restart-before-play",
    "Canary green.",
    "Canary green.",
    true,
    prePlayQueue,
    prePlayReplies,
  );
  assert.equal(state("held-restart-before-play"), "staged");
  openDb().exec("DROP TRIGGER IF EXISTS temp.fail_preplay_file");
  prePlayReplies.stop();

  const postPrePlayQueue = new CallHoldQueue({
    store: databaseCallHoldStore(),
    wallNow: () => now,
    changed() {},
    player: fakePlayer,
  });
  const postPrePlayTimers: Array<{ fn: () => void; ms: number; cleared: boolean }> = [];
  const postPrePlayReplies = new ReplyManager(registry, {
    now: () => now,
    timers: {
      set(fn, ms) {
        const entry = { fn, ms, cleared: false };
        postPrePlayTimers.push(entry);
        return entry;
      },
      clear(handle) { (handle as { cleared: boolean }).cleared = true; },
    },
    callHolds: () => postPrePlayQueue,
    speakerUnavailable: () => null,
  });
  t.after(() => postPrePlayReplies.stop());
  assert.equal(state("held-restart-before-play"), "filed", "startup files unfiled held Reply with restored linkage");
  assert.equal(postPrePlayReplies.get("held-restart-before-play")?.deliveryReason, "held-during-call");
  assert.equal(postPrePlayQueue.play([prePlayHold.id]), null);
  finishes.pop()!("finished");
  assert.equal(state("held-restart-before-play"), "handled", "post-restart playback clears Reply via recovered hold linkage");

  // Case 6 (Item 2B): Already-filed Reply whose clearance UPDATE fails after markRead succeeds
  // recovers both in-process via scheduled retry AND across restart via reply_playback_finished_at.
  const filedRetryHold = confirmHeldReply(
    "held-filed-clear-retry",
    "Tests green.",
    "Tests green.",
    true,
    postPrePlayQueue,
    postPrePlayReplies,
  );
  const filedRestartClearHold = confirmHeldReply(
    "held-filed-clear-restart",
    "Build clean.",
    "Build clean.",
    true,
    postPrePlayQueue,
    postPrePlayReplies,
  );
  assert.equal(state("held-filed-clear-retry"), "filed");
  assert.equal(state("held-filed-clear-restart"), "filed");
  openDb().exec(`CREATE TEMP TRIGGER fail_filed_clear BEFORE UPDATE ON voice_replies
    WHEN NEW.handled_by = 'held-playback'
    BEGIN SELECT RAISE(ABORT, 'disk busy filed clear'); END;`);
  t.after(() => { try { openDb().exec("DROP TRIGGER IF EXISTS temp.fail_filed_clear"); } catch {} });
  const eventsBeforeFiledClear = events.length;
  assert.equal(postPrePlayQueue.play([filedRetryHold.id, filedRestartClearHold.id]), null);
  finishes.pop()!("finished");
  finishes.pop()!("finished");
  assert.equal(state("held-filed-clear-retry"), "filed", "failed clearance leaves Reply filed before retry");
  assert.equal(state("held-filed-clear-restart"), "filed");
  assert.equal(events.length, eventsBeforeFiledClear, "no removal event emitted before clearance persists");
  openDb().exec("DROP TRIGGER IF EXISTS temp.fail_filed_clear");

  // Fire ONLY the first scheduled 2s clearance retry -> clears held-filed-clear-retry in-process.
  const filedClearTimer = postPrePlayTimers.find(timer => !timer.cleared && timer.ms === 2_000);
  assert.ok(filedClearTimer, "failed filed-Reply clearance must schedule 2s retry");
  filedClearTimer.cleared = true;
  now += filedClearTimer.ms;
  filedClearTimer.fn();
  assert.equal(state("held-filed-clear-retry"), "handled", "in-process retry clears filed Reply once DB recovers");
  assert.ok(events.slice(eventsBeforeFiledClear).some(e => e.type === "voice_reply_remove" && e.id === "held-filed-clear-retry" && e.reason === "held-playback"));

  // Restart BEFORE the second retry fires -> startup reconciles held-filed-clear-restart to handled!
  assert.equal(state("held-filed-clear-restart"), "filed");
  postPrePlayReplies.stop();
  const afterFiledClearQueue = new CallHoldQueue({
    store: databaseCallHoldStore(),
    wallNow: () => now,
    changed() {},
    player: fakePlayer,
  });
  const afterFiledClearReplies = new ReplyManager(registry, {
    now: () => now,
    timers: {
      set(fn, ms) {
        const entry = { fn, ms, cleared: false };
        postPrePlayTimers.push(entry);
        return entry;
      },
      clear(handle) { (handle as { cleared: boolean }).cleared = true; },
    },
    callHolds: () => afterFiledClearQueue,
    speakerUnavailable: () => null,
  });
  t.after(() => afterFiledClearReplies.stop());
  assert.equal(state("held-filed-clear-restart"), "handled", "restart reconciles verified playback for already-filed Reply");
  assert.equal(afterFiledClearReplies.get("held-filed-clear-restart"), null);

  // Case 7 (Item 3A): Preview rollback when SQLite rejects proof cleanup on voice_call_holds AND
  // voice_replies: durable proof_epoch in voice_call_hold_state still fences the stored proof across
  // re-enable + restart so old held playback cannot clear the Reply.
  const rollbackCleanupHold = confirmHeldReply(
    "held-rollback-cleanup-fail",
    "Ready to ship.",
    "Ready to ship.",
    true,
    afterFiledClearQueue,
    afterFiledClearReplies,
  );
  assert.equal(state("held-rollback-cleanup-fail"), "filed");
  openDb().exec(`CREATE TEMP TRIGGER fail_holds_clear_proof BEFORE UPDATE ON voice_call_holds
    BEGIN SELECT RAISE(ABORT, 'holds table busy'); END;`);
  openDb().exec(`CREATE TEMP TRIGGER fail_replies_clear_link BEFORE UPDATE ON voice_replies
    BEGIN SELECT RAISE(ABORT, 'replies table busy'); END;`);
  t.after(() => {
    try { openDb().exec("DROP TRIGGER IF EXISTS temp.fail_holds_clear_proof"); } catch {}
    try { openDb().exec("DROP TRIGGER IF EXISTS temp.fail_replies_clear_link"); } catch {}
  });
  applyFeatureFlagIntent({ kind: "flag", id: FOCUSED_INBOX_FLAG_ID, enabled: false });
  applyFeatureFlagIntent({ kind: "flag", id: FOCUSED_INBOX_FLAG_ID, enabled: true });
  openDb().exec("DROP TRIGGER IF EXISTS temp.fail_holds_clear_proof");
  openDb().exec("DROP TRIGGER IF EXISTS temp.fail_replies_clear_link");
  afterFiledClearReplies.stop();

  const afterRollbackRestartQueue = new CallHoldQueue({
    store: databaseCallHoldStore(),
    wallNow: () => now,
    changed() {},
    player: fakePlayer,
  });
  const afterRollbackTimers: Array<{ fn: () => void; ms: number; cleared: boolean }> = [];
  const afterRollbackRestartReplies = new ReplyManager(registry, {
    now: () => now,
    timers: {
      set(fn, ms) {
        const entry = { fn, ms, cleared: false };
        afterRollbackTimers.push(entry);
        return entry;
      },
      clear(handle) { (handle as { cleared: boolean }).cleared = true; },
    },
    callHolds: () => afterRollbackRestartQueue,
    speakerUnavailable: () => null,
  });
  t.after(() => afterRollbackRestartReplies.stop());
  assert.equal(afterRollbackRestartQueue.hasProof(rollbackCleanupHold.id), false, "proof_epoch fences stale proof after failed cleanup + restart");
  assert.equal(afterRollbackRestartQueue.play([rollbackCleanupHold.id]), null);
  finishes.pop()!("finished");
  assert.equal(state("held-rollback-cleanup-fail"), "filed", "stale proof surviving failed cleanup must never clear Reply after restart");

  // Case 8 (Item 3B): Pending filing retry recorded verified playback, THEN Focused Inbox rolled back
  // before the retry ran -> retry MUST honor rollback and file the Reply instead of settling it as handled.
  openDb().exec(`CREATE TEMP TRIGGER fail_pending_rollback BEFORE UPDATE ON voice_replies
    WHEN OLD.confirmed_at IS NOT NULL
    BEGIN SELECT RAISE(ABORT, 'disk busy pending rollback'); END;`);
  t.after(() => { try { openDb().exec("DROP TRIGGER IF EXISTS temp.fail_pending_rollback"); } catch {} });
  const pendingRollbackHold = confirmHeldReply(
    "held-pending-rollback",
    "Checks ok.",
    "Checks ok.",
    true,
    afterRollbackRestartQueue,
    afterRollbackRestartReplies,
  );
  assert.equal(state("held-pending-rollback"), "staged");
  assert.equal(afterRollbackRestartQueue.play([pendingRollbackHold.id]), null);
  finishes.pop()!("finished");
  // Roll back preview (off and back on) BEFORE storage recovers and retry runs.
  applyFeatureFlagIntent({ kind: "flag", id: FOCUSED_INBOX_FLAG_ID, enabled: false });
  applyFeatureFlagIntent({ kind: "flag", id: FOCUSED_INBOX_FLAG_ID, enabled: true });
  openDb().exec("DROP TRIGGER IF EXISTS temp.fail_pending_rollback");
  const pendingRollbackTimer = afterRollbackTimers.find(timer => !timer.cleared && timer.ms === 2_000);
  assert.ok(pendingRollbackTimer, "pending filing retry stays scheduled to file written fallback after rollback");
  pendingRollbackTimer.cleared = true;
  now += pendingRollbackTimer.ms;
  pendingRollbackTimer.fn();
  assert.equal(state("held-pending-rollback"), "filed", "preview rollback fences pending completion so retry files the Reply instead of clearing it");

  // Case 9 (Item 4): Deferred rollback cleanup is restricted to the invalidated epoch and links;
  // a fresh hold created AFTER re-enable and BEFORE the deferred cleanup timer fires keeps its proof
  // and Reply link intact and clears cleanly on playback.
  const staleForScopedCleanup = confirmHeldReply(
    "held-scoped-cleanup-old",
    "Old check ok.",
    "Old check ok.",
    true,
    afterRollbackRestartQueue,
    afterRollbackRestartReplies,
  );
  openDb().exec(`CREATE TEMP TRIGGER fail_scoped_holds BEFORE UPDATE ON voice_call_holds
    BEGIN SELECT RAISE(ABORT, 'holds busy at rollback'); END;`);
  openDb().exec(`CREATE TEMP TRIGGER fail_scoped_replies BEFORE UPDATE ON voice_replies
    BEGIN SELECT RAISE(ABORT, 'replies busy at rollback'); END;`);
  t.after(() => {
    try { openDb().exec("DROP TRIGGER IF EXISTS temp.fail_scoped_holds"); } catch {}
    try { openDb().exec("DROP TRIGGER IF EXISTS temp.fail_scoped_replies"); } catch {}
  });
  // Roll back Focused Inbox while both tables fail cleanup -> schedules a 2s scoped cleanup retry.
  applyFeatureFlagIntent({ kind: "flag", id: FOCUSED_INBOX_FLAG_ID, enabled: false });
  const scopedCleanupTimer = afterRollbackTimers.findLast(timer => !timer.cleared && timer.ms === 2_000);
  assert.ok(scopedCleanupTimer, "failed rollback cleanup schedules a 2s scoped cleanup retry");
  // Re-enable Focused Inbox and restore DB writes BEFORE the cleanup retry fires.
  openDb().exec("DROP TRIGGER IF EXISTS temp.fail_scoped_holds");
  openDb().exec("DROP TRIGGER IF EXISTS temp.fail_scoped_replies");
  applyFeatureFlagIntent({ kind: "flag", id: FOCUSED_INBOX_FLAG_ID, enabled: true });
  // Create a brand new hold at the new epoch BEFORE the deferred cleanup timer runs.
  const freshAfterReenable = confirmHeldReply(
    "held-scoped-cleanup-fresh",
    "Fresh check ok.",
    "Fresh check ok.",
    true,
    afterRollbackRestartQueue,
    afterRollbackRestartReplies,
  );
  assert.equal(afterRollbackRestartQueue.hasProof(freshAfterReenable.id), true);
  // Fire the deferred rollback cleanup timer now.
  scopedCleanupTimer.cleared = true;
  now += scopedCleanupTimer.ms;
  scopedCleanupTimer.fn();
  assert.equal(
    (openDb().prepare("SELECT held_line_id FROM voice_replies WHERE request_id = 'held-scoped-cleanup-old'").get() as { held_line_id: string | null }).held_line_id,
    null,
    "deferred cleanup clears stale pre-rollback Reply link",
  );
  assert.equal(
    (openDb().prepare("SELECT reply_request_id FROM voice_call_holds WHERE id = ?").get(staleForScopedCleanup.id) as { reply_request_id: string | null }).reply_request_id,
    null,
    "deferred cleanup clears stale pre-rollback hold proof",
  );
  assert.equal(
    (openDb().prepare("SELECT held_line_id FROM voice_replies WHERE request_id = 'held-scoped-cleanup-fresh'").get() as { held_line_id: string | null }).held_line_id,
    freshAfterReenable.id,
    "deferred cleanup must NOT erase fresh post-reenable Reply link",
  );
  assert.equal(afterRollbackRestartQueue.hasProof(freshAfterReenable.id), true, "fresh post-reenable hold proof survives deferred cleanup");
  assert.equal(afterRollbackRestartQueue.play([freshAfterReenable.id]), null);
  finishes.pop()!("finished");
  assert.equal(state("held-scoped-cleanup-fresh"), "handled", "fresh post-reenable held answer still clears its duplicate after deferred cleanup");

  // Case 10 (Item 5): Hold-boundary filing policy governs clearance eligibility.
  // Confirm under unspoken, switch to always BEFORE the call diverts the queued answer, then switch
  // back to unspoken before replay -> written Reply MUST remain filed!
  const holdBoundaryId = "held-policy-at-hold-boundary";
  createPendingTurn({ noteKey: sessionId, id: holdBoundaryId, text: "Status?", now: ++now, operatorTarget: { sessionId, answerPolicy: "explicit" } });
  const hbTurn = claimNextPendingTurn(sessionId, ++now)!;
  retireDeliveredPendingTurnKey(holdBoundaryId, hbTurn.revision, now, null, sessionId, identity);
  openDb().prepare("UPDATE operator_request_deliveries SET channel = 'voice', answer_level = 'brief' WHERE request_id = ?").run(holdBoundaryId);
  const hbReceipt = stageWrittenReply(sessionId, identity, {
    requestId: holdBoundaryId,
    kind: "information",
    final: true,
    takeaway: "All builds green.",
    covers: true,
  })?.receipt;
  assert.ok(hbReceipt);
  afterRollbackRestartReplies.stage(sessionId, holdBoundaryId, { takeaway: "All builds green.", covers: true });
  const hbMsg = toMessage({ type: "assistant", uuid: holdBoundaryId + "-final", message: { role: "assistant", content: "All builds green.\n\n[mission-control:final receipt=" + hbReceipt + "]", stop_reason: "end_turn" } })!;
  assert.equal(bindWrittenReply(identity, hbMsg), holdBoundaryId);
  let capturedHbJob: import("../src/server/voice/speech.ts").AnnouncementJob | null = null;
  const hbMockOpen = t.mock.method(voiceStateStore.speech, "open", (_p: string, _t: string, _c: null, job: import("../src/server/voice/speech.ts").AnnouncementJob) => {
    capturedHbJob = job;
    return { id: "hb-job" } as unknown as ReturnType<typeof voiceStateStore.speech.open>;
  });
  try {
    setVoiceConfig({ spokenReplies: { replyFiling: "unspoken" } });
    admitWrittenAnswer(registry, sessionId, holdBoundaryId, "receipt", { recordId: holdBoundaryId + "-final", text: "All builds green." }, afterRollbackRestartReplies);
  } finally {
    hbMockOpen.mock.restore();
  }
  assert.ok(capturedHbJob);
  // Switch to `always` AFTER confirmation, BEFORE the call diverts the queued line!
  setVoiceConfig({ spokenReplies: { replyFiling: "always" } });
  const hbJob = capturedHbJob as import("../src/server/voice/speech.ts").AnnouncementJob;
  const hbRendered = { text: hbJob.render(), level: hbJob.budget?.() ?? null };
  const hbProof = hbJob.heldProof?.(hbRendered) ?? null;
  assert.equal(hbProof?.filingPolicy, "always", "heldProof must capture the policy in effect at the hold boundary");
  const hbHeld = afterRollbackRestartQueue.hold(
    { speaker: hbJob.speaker, name: hbJob.speakerName ?? "Finch", voiceId: hbJob.voice.id, kind: hbJob.kind, text: hbRendered.text },
    hbProof ?? undefined,
  );
  hbJob.onHeld?.(hbHeld.id, afterRollbackRestartQueue.hasProof(hbHeld.id));
  assert.equal(state(holdBoundaryId), "filed");
  // Switch back to `unspoken` before replay: must STILL refuse clearance!
  setVoiceConfig({ spokenReplies: { replyFiling: "unspoken" } });
  assert.equal(afterRollbackRestartQueue.play([hbHeld.id]), null);
  finishes.pop()!("finished");
  assert.equal(state(holdBoundaryId), "filed", "answer held while Every reply was active must never clear even after switching back to unspoken");

  // Case 11 (Item 3): Startup reconciliation fails to write state='handled' (while state='filed'
  // WOULD succeed!) -> unfiled row is NOT refiled by ordinary startup recovery and retries to handled,
  // and already-filed row schedules its own clearance retry and clears once SQLite recovers.
  openDb().exec(`CREATE TEMP TRIGGER fail_item3_unfiled BEFORE UPDATE ON voice_replies
    WHEN OLD.confirmed_at IS NOT NULL
    BEGIN SELECT RAISE(ABORT, 'disk busy unfiled'); END;`);
  t.after(() => { try { openDb().exec("DROP TRIGGER IF EXISTS temp.fail_item3_unfiled"); } catch {} });
  const startupRecUnfiledHold = confirmHeldReply(
    "held-startup-reconcile-unfiled",
    "Deploy ok.",
    "Deploy ok.",
    true,
    afterRollbackRestartQueue,
    afterRollbackRestartReplies,
  );
  assert.equal(state("held-startup-reconcile-unfiled"), "staged");
  assert.equal(afterRollbackRestartQueue.play([startupRecUnfiledHold.id]), null);
  finishes.pop()!("finished");
  openDb().exec("DROP TRIGGER IF EXISTS temp.fail_item3_unfiled");

  const startupRecFiledHold = confirmHeldReply(
    "held-startup-reconcile-filed",
    "Checks ok.",
    "Checks ok.",
    true,
    afterRollbackRestartQueue,
    afterRollbackRestartReplies,
  );
  assert.equal(state("held-startup-reconcile-filed"), "filed");
  openDb().exec(`CREATE TEMP TRIGGER fail_item3_handled BEFORE UPDATE ON voice_replies
    WHEN NEW.state = 'handled'
    BEGIN SELECT RAISE(ABORT, 'handled transition blocked'); END;`);
  t.after(() => { try { openDb().exec("DROP TRIGGER IF EXISTS temp.fail_item3_handled"); } catch {} });
  assert.equal(afterRollbackRestartQueue.play([startupRecFiledHold.id]), null);
  finishes.pop()!("finished");
  assert.equal(state("held-startup-reconcile-filed"), "filed");

  // Restart while ONLY `NEW.state = 'handled'` is blocked (so ordinary filing to 'filed' WOULD succeed if not deferred!).
  afterRollbackRestartReplies.stop();
  const item3Queue = new CallHoldQueue({
    store: databaseCallHoldStore(),
    wallNow: () => now,
    changed() {},
    player: fakePlayer,
  });
  const item3Timers: Array<{ fn: () => void; ms: number; cleared: boolean }> = [];
  const item3Replies = new ReplyManager(registry, {
    now: () => now,
    timers: {
      set(fn, ms) {
        const entry = { fn, ms, cleared: false };
        item3Timers.push(entry);
        return entry;
      },
      clear(handle) { (handle as { cleared: boolean }).cleared = true; },
    },
    callHolds: () => item3Queue,
    speakerUnavailable: () => null,
  });
  t.after(() => item3Replies.stop());
  assert.equal(state("held-startup-reconcile-unfiled"), "staged", "ordinary startup filing must NOT refile a row awaiting verified held reconciliation");
  assert.equal(state("held-startup-reconcile-filed"), "filed", "already-filed row waits for its scheduled clearance retry");

  // Drop the trigger and fire all 2s retries -> BOTH settle to handled with zero unread duplicates!
  openDb().exec("DROP TRIGGER IF EXISTS temp.fail_item3_handled");
  const item3Retries = item3Timers.filter(timer => !timer.cleared && timer.ms === 2_000);
  assert.equal(item3Retries.length, 2, "startup reconciliation must schedule retries for both unfiled and already-filed rows");
  for (const timer of item3Retries) {
    timer.cleared = true;
    now += timer.ms;
    timer.fn();
  }
  assert.equal(state("held-startup-reconcile-unfiled"), "handled", "deferred unfiled reconciliation retry settles to handled");
  assert.equal(state("held-startup-reconcile-filed"), "handled", "deferred already-filed clearance retry settles to handled");
  assert.equal(item3Replies.get("held-startup-reconcile-unfiled"), null);
  assert.equal(item3Replies.get("held-startup-reconcile-filed"), null);
});

test("storage failure stops promising inbox delivery, runs bounded retries without logging content, recovers on filing UPDATE retry, and surfaces failures on queue eviction", async t => {
  const f = await fixture(t);
  withFocusedInbox(t, true);

  const secretText = "SUPER_SECRET_FINAL_TOKEN_XYZ_987";
  const warnings: string[] = [];
  const warnMock = t.mock.method(console, "warn", (...args: unknown[]) => { warnings.push(args.map(String).join(" ")); });
  t.after(() => warnMock.mock.restore());

  // 1. Confirm-time INSERT failure: assert exact 3 bounded retry delays [2s, 5s, 10s] before exhaustion.
  const id = "storage-fail-req";
  createPendingTurn({ noteKey: f.sessionId, id, text: "Did CI pass?", now: f.clock.now, operatorTarget: { sessionId: f.sessionId, answerPolicy: "questions" } });
  const turn = claimNextPendingTurn(f.sessionId, f.clock.now)!;
  retireDeliveredPendingTurnKey(id, turn.revision, f.clock.now, null, f.sessionId, f.identity);
  openDb().prepare("UPDATE operator_request_deliveries SET channel = 'voice' WHERE request_id = ?").run(id);
  openDb().exec(`CREATE TEMP TRIGGER fail_voice_replies_insert BEFORE INSERT ON voice_replies
    BEGIN SELECT RAISE(ABORT, 'disk full'); END;`);
  t.after(() => { try { openDb().exec("DROP TRIGGER IF EXISTS temp.fail_voice_replies_insert"); } catch {} });

  const filing = f.replies.confirm(f.sessionId, id, { recordId: "rec-fail", text: secretText }, "receipt", "CI passed.", null)!;
  assert.equal(filing.cue, REPLY_IN_CONVERSATION, "must stop promising inbox delivery when storage fails");
  assert.equal(filing.tail("takeaway"), null);

  const retryDelays: number[] = [];
  for (let i = 0; i < 5; i++) {
    const retry = f.timers.find(timer => !timer.cleared && timer.ms <= 10_000 && timer.ms >= 2_000);
    if (!retry) break;
    retryDelays.push(retry.ms);
    retry.cleared = true;
    f.clock.now += retry.ms;
    retry.fn();
  }
  assert.deepEqual(retryDelays, [2_000, 5_000, 10_000], "must run all three bounded retries before exhaustion");

  assert.equal(diagnosticFor(id), "storage-failed");
  const failures = f.registry.voiceReplyDeliveryFailuresNow();
  assert.equal(failures.length, 1);
  assert.equal(failures[0]!.id, id);
  assert.equal(failures[0]!.sessionId, f.sessionId);
  assert.equal(failures[0]!.reason, "storage-failed");
  assert.ok(!JSON.stringify(failures).includes(secretText), "failure notice must be content-free");
  assert.ok(warnings.every(line => !line.includes(secretText)), "logs must never contain reply text");

  // Dismiss clears the failure notice in memory and persists dismissal in SQLite.
  // First verify that an undismissed failure notice is restored across a daemon restart.
  const restartedReg1 = new Registry();
  const restartedReplies1 = new ReplyManager(restartedReg1, { now: () => f.clock.now, speakerUnavailable: () => null });
  try {
    const restored = restartedReg1.voiceReplyDeliveryFailuresNow();
    assert.equal(restored.length, 1, "undismissed delivery failure notice must be restored on restart");
    assert.equal(restored[0]!.id, id);
    assert.equal(restored[0]!.sessionId, f.sessionId);
    assert.equal(restored[0]!.reason, "storage-failed");
    assert.equal(restored[0]!.authorName, failures[0]!.authorName);
    assert.ok(!JSON.stringify(restored).includes(secretText), "restored failure notice must remain content-free");
  } finally {
    restartedReplies1.stop();
  }

  // Dismiss clears the failure notice and persists dismissal across a subsequent restart.
  assert.equal(f.replies.dismissFailure(id), true);
  assert.equal(f.registry.voiceReplyDeliveryFailuresNow().length, 0);
  const restartedReg2 = new Registry();
  const restartedReplies2 = new ReplyManager(restartedReg2, { now: () => f.clock.now, speakerUnavailable: () => null });
  try {
    assert.equal(restartedReg2.voiceReplyDeliveryFailuresNow().length, 0, "dismissed delivery failure notice must not return after restart");
  } finally {
    restartedReplies2.stop();
  }

  // 2. Confirm-time INSERT failure recovers on first retry when storage comes back, creating and publishing the Reply.
  const insertRecoverId = "insert-recover-req";
  const recoveredText = "Recovered initial written reply with all details.";
  createPendingTurn({ noteKey: f.sessionId, id: insertRecoverId, text: "Did CI pass?", now: ++f.clock.now, operatorTarget: { sessionId: f.sessionId, answerPolicy: "questions" } });
  const insertRecoverTurn = claimNextPendingTurn(f.sessionId, f.clock.now)!;
  retireDeliveredPendingTurnKey(insertRecoverId, insertRecoverTurn.revision, f.clock.now, null, f.sessionId, f.identity);
  openDb().prepare("UPDATE operator_request_deliveries SET channel = 'voice' WHERE request_id = ?").run(insertRecoverId);

  const insertRecoverFiling = f.replies.confirm(f.sessionId, insertRecoverId, { recordId: "rec-insert-recover", text: recoveredText }, "receipt", "CI passed.", null)!;
  assert.equal(insertRecoverFiling.cue, REPLY_IN_CONVERSATION);
  assert.equal(state(insertRecoverId), undefined);

  // Restore writes BEFORE the first 2s retry fires.
  openDb().exec("DROP TRIGGER IF EXISTS temp.fail_voice_replies_insert");
  const insertRetry = f.timers.find(timer => !timer.cleared && timer.ms === 2_000);
  assert.ok(insertRetry, "initial confirm INSERT failure schedules 2s retry");
  insertRetry.cleared = true;
  f.clock.now += insertRetry.ms;
  insertRetry.fn();

  assert.equal(state(insertRecoverId), "filed");
  assert.equal(diagnosticFor(insertRecoverId), "filed", "successful initial INSERT recovery resolves pending save-failure marker");
  assert.equal(f.replies.list().filter(item => item.id === insertRecoverId).length, 1);
  assert.equal(f.replies.get(insertRecoverId)?.text, recoveredText);
  assert.equal(f.registry.voiceReplyDeliveryFailuresNow().length, 0);

  // 3. Filing-time UPDATE failure recovers cleanly on retry with original delivery reason and no failure notice.
  const recoverId = "update-recover-req";
  request(f, recoverId, { takeaway: "CI passed.", covers: true, written: "CI passed." });
  assert.equal(state(recoverId), "awaiting-outcome");
  openDb().exec(`CREATE TEMP TRIGGER fail_voice_replies_update BEFORE UPDATE ON voice_replies
    WHEN NEW.state = 'filed'
    BEGIN SELECT RAISE(ABORT, 'disk busy'); END;`);
  t.after(() => { try { openDb().exec("DROP TRIGGER IF EXISTS temp.fail_voice_replies_update"); } catch {} });

  play(f.jobs.at(-1)!, "failed");
  assert.equal(state(recoverId), "awaiting-outcome", "initial filing UPDATE failure leaves row awaiting retry");
  assert.equal(f.registry.voiceReplyDeliveryFailuresNow().length, 0, "no failure notice before retries exhaust");

  openDb().exec("DROP TRIGGER IF EXISTS temp.fail_voice_replies_update");
  const updateRetry = f.timers.find(timer => !timer.cleared && timer.ms === 2_000);
  assert.ok(updateRetry, "filing UPDATE failure schedules 2s retry");
  updateRetry.cleared = true;
  f.clock.now += updateRetry.ms;
  updateRetry.fn();

  assert.equal(state(recoverId), "filed");
  assert.equal(f.replies.list().filter(item => item.id === recoverId).length, 1);
  assert.equal(f.replies.get(recoverId)?.deliveryReason, "playback-failed");
  assert.equal(f.registry.voiceReplyDeliveryFailuresNow().length, 0);

  // 3. Retry queue overflow: filling past MAX_REPLY_DELIVERY_FAILURES evicts oldest and surfaces its failure notice immediately.
  const overflowReplies = new ReplyManager(f.registry, {
    now: () => f.clock.now,
    timers: { set: () => ({}), clear() {} },
    speakerUnavailable: () => null,
  });
  try {
    openDb().exec(`CREATE TEMP TRIGGER fail_voice_replies_insert BEFORE INSERT ON voice_replies
      BEGIN SELECT RAISE(ABORT, 'disk full'); END;`);
    for (let n = 0; n <= MAX_REPLY_DELIVERY_FAILURES; n++) {
      const reqId = `overflow-req-${n}`;
      createPendingTurn({ noteKey: f.sessionId, id: reqId, text: "Status?", now: ++f.clock.now, operatorTarget: { sessionId: f.sessionId, answerPolicy: "questions" } });
      const pending = claimNextPendingTurn(f.sessionId, f.clock.now)!;
      retireDeliveredPendingTurnKey(reqId, pending.revision, f.clock.now, null, f.sessionId, f.identity);
      openDb().prepare("UPDATE operator_request_deliveries SET channel = 'voice' WHERE request_id = ?").run(reqId);
      overflowReplies.confirm(f.sessionId, reqId, { recordId: `rec-ov-${n}`, text: `Secret ${n}` }, "receipt", "Done.", null);
    }
    assert.equal(diagnosticFor("overflow-req-0"), "storage-failed", "evicted retry must record storage-failed diagnostic");
    const overflowNotices = f.registry.voiceReplyDeliveryFailuresNow();
    assert.ok(overflowNotices.some(item => item.id === "overflow-req-0" && item.reason === "storage-failed"), "evicted retry must publish a failure notice");
    for (const item of overflowNotices) overflowReplies.dismissFailure(item.id);
    // Clean up pending initial-save markers from the remaining synthetic overflow requests so later sub-tests start clean.
    for (let n = 1; n <= MAX_REPLY_DELIVERY_FAILURES; n++) overflowReplies.dismissFailure(`overflow-req-${n}`);
  } finally {
    try { openDb().exec("DROP TRIGGER IF EXISTS temp.fail_voice_replies_insert"); } catch {}
    overflowReplies.stop();
  }

  // 4. Session ends while confirm-time storage retry is pending: retry cannot reconstruct session
  // metadata, so it must surface a content-free failure notice instead of silently clearing it.
  openDb().exec(`CREATE TEMP TRIGGER fail_voice_replies_insert BEFORE INSERT ON voice_replies
    BEGIN SELECT RAISE(ABORT, 'disk full'); END;`);
  t.after(() => { try { openDb().exec("DROP TRIGGER IF EXISTS temp.fail_voice_replies_insert"); } catch {} });
  const goneReqId = "session-gone-retry-req";
  createPendingTurn({ noteKey: f.sessionId, id: goneReqId, text: "Did CI pass?", now: ++f.clock.now, operatorTarget: { sessionId: f.sessionId, answerPolicy: "questions" } });
  const goneTurn = claimNextPendingTurn(f.sessionId, f.clock.now)!;
  retireDeliveredPendingTurnKey(goneReqId, goneTurn.revision, f.clock.now, null, f.sessionId, f.identity);
  openDb().prepare("UPDATE operator_request_deliveries SET channel = 'voice' WHERE request_id = ?").run(goneReqId);

  const goneFiling = f.replies.confirm(f.sessionId, goneReqId, { recordId: "rec-gone", text: secretText }, "receipt", "CI passed.", null)!;
  assert.equal(goneFiling.cue, REPLY_IN_CONVERSATION);
  assert.equal(state(goneReqId), undefined);

  // Restore DB writes, but remove the session from the registry before the 2s retry fires.
  openDb().exec("DROP TRIGGER IF EXISTS temp.fail_voice_replies_insert");
  const origGetSession = f.registry.getSession.bind(f.registry);
  const goneSessionMock = t.mock.method(f.registry, "getSession", (sid: string) => sid === f.sessionId ? undefined : origGetSession(sid));
  try {
    const goneRetry = f.timers.find(timer => !timer.cleared && timer.ms === 2_000);
    assert.ok(goneRetry, "session-gone confirm failure schedules 2s retry");
    goneRetry.cleared = true;
    f.clock.now += goneRetry.ms;
    goneRetry.fn();
  } finally {
    goneSessionMock.mock.restore();
  }

  assert.equal(state(goneReqId), undefined);
  assert.equal(diagnosticFor(goneReqId), "storage-failed");
  const goneFailures = f.registry.voiceReplyDeliveryFailuresNow();
  assert.ok(goneFailures.some(item => item.id === goneReqId && item.reason === "storage-failed"), "retry after session departure must surface a failure notice");
  assert.ok(!JSON.stringify(goneFailures).includes(secretText));
  assert.equal(f.replies.dismissFailure(goneReqId), true);

  // 5. Recover confirmed staged Replies on restart when wait()'s awaiting-outcome UPDATE failed,
  //    while leaving unconfirmed staged rows untouched.
  const unconfirmedStagedId = "unconfirmed-staged-req";
  createPendingTurn({ noteKey: f.sessionId, id: unconfirmedStagedId, text: "Working?", now: ++f.clock.now, operatorTarget: { sessionId: f.sessionId, answerPolicy: "questions" } });
  const unconfirmedTurn = claimNextPendingTurn(f.sessionId, f.clock.now)!;
  retireDeliveredPendingTurnKey(unconfirmedStagedId, unconfirmedTurn.revision, f.clock.now, null, f.sessionId, f.identity);
  openDb().prepare("UPDATE operator_request_deliveries SET channel = 'voice' WHERE request_id = ?").run(unconfirmedStagedId);
  f.replies.stage(f.sessionId, unconfirmedStagedId, { takeaway: "Still running.", covers: false });

  const waitFailId = "wait-update-fail-req";
  createPendingTurn({ noteKey: f.sessionId, id: waitFailId, text: "Did CI pass?", now: ++f.clock.now, operatorTarget: { sessionId: f.sessionId, answerPolicy: "questions" } });
  const waitFailTurn = claimNextPendingTurn(f.sessionId, f.clock.now)!;
  retireDeliveredPendingTurnKey(waitFailId, waitFailTurn.revision, f.clock.now, null, f.sessionId, f.identity);
  openDb().prepare("UPDATE operator_request_deliveries SET channel = 'voice' WHERE request_id = ?").run(waitFailId);
  f.replies.stage(f.sessionId, waitFailId, { takeaway: "CI passed.", covers: true });
  const waitFailFiling = f.replies.confirm(f.sessionId, waitFailId, { recordId: "rec-wait-fail", text: "CI passed with detailed logs." }, "receipt", "CI passed.", null)!;
  assert.equal(state(waitFailId), "staged");

  // Inject failure specifically on wait()'s transition to awaiting-outcome.
  openDb().exec(`CREATE TEMP TRIGGER fail_wait_awaiting BEFORE UPDATE ON voice_replies
    WHEN NEW.state = 'awaiting-outcome'
    BEGIN SELECT RAISE(ABORT, 'disk busy on wait'); END;`);
  t.after(() => { try { openDb().exec("DROP TRIGGER IF EXISTS temp.fail_wait_awaiting"); } catch {} });
  waitFailFiling.wait();
  assert.equal(state(waitFailId), "staged", "failed wait() UPDATE leaves confirmed final in staged state");
  openDb().exec("DROP TRIGGER IF EXISTS temp.fail_wait_awaiting");

  // Restart before the in-memory deadline fires: confirmed staged row must recover and file,
  // while unconfirmed staged row (confirmed_at IS NULL) must remain staged.
  const waitRestartReg = new Registry();
  const waitRestartReplies = new ReplyManager(waitRestartReg, { now: () => ++f.clock.now, speakerUnavailable: () => null });
  try {
    assert.equal(state(waitFailId), "filed", "restart recovers confirmed staged Reply when wait() failed");
    assert.equal(waitRestartReplies.get(waitFailId)?.deliveryReason, "restart-recovery");
    assert.equal(waitRestartReplies.get(waitFailId)?.text, "CI passed with detailed logs.");
    assert.equal(state(unconfirmedStagedId), "staged", "unconfirmed staged row must stay untouched at startup");
    assert.equal(waitRestartReplies.get(unconfirmedStagedId), null);
  } finally {
    waitRestartReplies.stop();
  }

  // 6. Deadline-triggered filing gets a bounded storage recovery window after the playback deadline.
  const deadlineRecoverId = "deadline-recover-req";
  request(f, deadlineRecoverId, { takeaway: "Build green.", covers: true, written: "Build green." });
  assert.equal(state(deadlineRecoverId), "awaiting-outcome");
  const deadlineTimer = f.timers.at(-1);
  assert.ok(deadlineTimer && !deadlineTimer.cleared && deadlineTimer.ms > 60_000 && deadlineTimer.ms < 600_000, "awaiting-outcome row schedules an outcome deadline timer");
  openDb().exec(`CREATE TEMP TRIGGER fail_deadline_file BEFORE UPDATE ON voice_replies
    WHEN NEW.state = 'filed'
    BEGIN SELECT RAISE(ABORT, 'disk busy at deadline'); END;`);
  t.after(() => { try { openDb().exec("DROP TRIGGER IF EXISTS temp.fail_deadline_file"); } catch {} });
  f.clock.now += deadlineTimer.ms;
  deadlineTimer.cleared = true;
  deadlineTimer.fn();
  assert.equal(state(deadlineRecoverId), "awaiting-outcome", "failed deadline filing leaves row awaiting retry");
  assert.equal(f.registry.voiceReplyDeliveryFailuresNow().length, 0, "deadline filing failure must not exhaust before trying recovery");

  openDb().exec("DROP TRIGGER IF EXISTS temp.fail_deadline_file");
  const deadlineRetry = f.timers.find(timer => !timer.cleared && timer.ms === 2_000);
  assert.ok(deadlineRetry, "deadline filing failure must schedule a 2s storage retry past the playback deadline");
  deadlineRetry.cleared = true;
  f.clock.now += deadlineRetry.ms;
  deadlineRetry.fn();
  assert.equal(state(deadlineRecoverId), "filed");
  assert.equal(f.replies.get(deadlineRecoverId)?.deliveryReason, "deadline-expired");
  assert.equal(f.registry.voiceReplyDeliveryFailuresNow().length, 0);

  // 7. Database-wide write outage blocking BOTH voice_replies INSERT and operator_request_deliveries
  //    UPDATE: failure notice persists once SQLite recovers, and dismissal refuses to succeed while
  //    the durable dismissal UPDATE fails.
  const dbWideId = "db-wide-failure-req";
  createPendingTurn({ noteKey: f.sessionId, id: dbWideId, text: "Did CI pass?", now: ++f.clock.now, operatorTarget: { sessionId: f.sessionId, answerPolicy: "questions" } });
  const dbWideTurn = claimNextPendingTurn(f.sessionId, f.clock.now)!;
  retireDeliveredPendingTurnKey(dbWideId, dbWideTurn.revision, f.clock.now, null, f.sessionId, f.identity);
  openDb().prepare("UPDATE operator_request_deliveries SET channel = 'voice' WHERE request_id = ?").run(dbWideId);

  openDb().exec(`CREATE TEMP TRIGGER fail_db_wide_insert BEFORE INSERT ON voice_replies
    BEGIN SELECT RAISE(ABORT, 'db read-only'); END;`);
  openDb().exec(`CREATE TEMP TRIGGER fail_db_wide_delivery BEFORE UPDATE ON operator_request_deliveries
    BEGIN SELECT RAISE(ABORT, 'db read-only'); END;`);
  t.after(() => {
    try { openDb().exec("DROP TRIGGER IF EXISTS temp.fail_db_wide_insert"); } catch {}
    try { openDb().exec("DROP TRIGGER IF EXISTS temp.fail_db_wide_delivery"); } catch {}
  });

  f.replies.confirm(f.sessionId, dbWideId, { recordId: "rec-db-wide", text: secretText }, "receipt", "CI passed.", null);
  for (let i = 0; i < 3; i++) {
    const retry = f.timers.find(timer => !timer.cleared && timer.ms >= 2_000 && timer.ms <= 10_000);
    if (!retry) break;
    retry.cleared = true;
    f.clock.now += retry.ms;
    retry.fn();
  }
  assert.equal(f.registry.voiceReplyDeliveryFailuresNow().some(item => item.id === dbWideId), true, "live notice shown even during db-wide outage");
  assert.equal(diagnosticFor(dbWideId), null, "diagnostic could not be written during db-wide outage");

  // SQLite recovers -> the scheduled failure-record persistence retry writes the durable failure row.
  openDb().exec("DROP TRIGGER IF EXISTS temp.fail_db_wide_insert");
  openDb().exec("DROP TRIGGER IF EXISTS temp.fail_db_wide_delivery");
  const persistRetry = f.timers.findLast(timer => !timer.cleared && timer.ms === 2_000);
  assert.ok(persistRetry, "failed failure-record save must schedule a durable persistence retry");
  persistRetry.cleared = true;
  f.clock.now += persistRetry.ms;
  persistRetry.fn();
  assert.equal(diagnosticFor(dbWideId), "storage-failed", "failure record persists durably once SQLite recovers");

  // Restart restores the durably persisted failure notice.
  const dbWideReg = new Registry();
  const dbWideReplies = new ReplyManager(dbWideReg, { now: () => f.clock.now, speakerUnavailable: () => null });
  try {
    assert.equal(dbWideReg.voiceReplyDeliveryFailuresNow().some(item => item.id === dbWideId), true, "recovered failure record survives restart");

    // Failing the durable dismissal UPDATE must throw and keep the live notice intact.
    openDb().exec(`CREATE TEMP TRIGGER fail_dismiss_write BEFORE UPDATE ON operator_request_deliveries
      WHEN NEW.reply_failure_dismissed_at IS NOT NULL
      BEGIN SELECT RAISE(ABORT, 'disk busy on dismiss'); END;`);
    t.after(() => { try { openDb().exec("DROP TRIGGER IF EXISTS temp.fail_dismiss_write"); } catch {} });
    assert.throws(() => dbWideReplies.dismissFailure(dbWideId), /disk busy on dismiss/u);
    assert.equal(dbWideReg.voiceReplyDeliveryFailuresNow().some(item => item.id === dbWideId), true, "failed dismissal must keep live notice visible");

    // Once writable, dismissal succeeds and survives restart.
    openDb().exec("DROP TRIGGER IF EXISTS temp.fail_dismiss_write");
    assert.equal(dbWideReplies.dismissFailure(dbWideId), true);
    assert.equal(dbWideReg.voiceReplyDeliveryFailuresNow().some(item => item.id === dbWideId), false);
  } finally {
    dbWideReplies.stop();
  }
  const dbWideRegAfter = new Registry();
  const dbWideRepliesAfter = new ReplyManager(dbWideRegAfter, { now: () => f.clock.now, speakerUnavailable: () => null });
  try {
    assert.equal(dbWideRegAfter.voiceReplyDeliveryFailuresNow().some(item => item.id === dbWideId), false, "durable dismissal stays gone after restart");
  } finally {
    dbWideRepliesAfter.stop();
  }

  // 8 (Item 4): Startup filing UPDATE failure routes through bounded retries, recovering when
  // SQLite returns and publishing a failure notice when retries exhaust.
  const startupRecoverId = "startup-retry-recover-req";
  const startupExhaustId = "startup-retry-exhaust-req";
  request(f, startupRecoverId, { takeaway: "All green.", covers: true, written: "All green with logs." });
  request(f, startupExhaustId, { takeaway: "Done.", covers: true, written: "Done with caveat." });
  assert.equal(state(startupRecoverId), "awaiting-outcome");
  assert.equal(state(startupExhaustId), "awaiting-outcome");

  openDb().exec(`CREATE TEMP TRIGGER fail_startup_file BEFORE UPDATE ON voice_replies
    WHEN NEW.state = 'filed'
    BEGIN SELECT RAISE(ABORT, 'disk busy at startup'); END;`);
  t.after(() => { try { openDb().exec("DROP TRIGGER IF EXISTS temp.fail_startup_file"); } catch {} });
  const startupTimers: Array<{ fn: () => void; ms: number; cleared: boolean }> = [];
  const startupReg = new Registry();
  const startupReplies = new ReplyManager(startupReg, {
    now: () => f.clock.now,
    timers: {
      set(fn, ms) {
        const entry = { fn, ms, cleared: false };
        startupTimers.push(entry);
        return entry;
      },
      clear(handle) { (handle as { cleared: boolean }).cleared = true; },
    },
    speakerUnavailable: () => null,
  });
  try {
    assert.equal(state(startupRecoverId), "awaiting-outcome");
    assert.equal(state(startupExhaustId), "awaiting-outcome");
    assert.equal(startupReg.voiceReplyDeliveryFailuresNow().length, 0, "startup failure schedules retries before publishing exhaustion");

    // Exhaust retries on startupExhaustId while trigger stays active, then recover startupRecoverId.
    const exhaustTimers = () => startupTimers.filter(timer => !timer.cleared && timer.ms >= 2_000 && timer.ms <= 10_000);
    // Fire attempt 0 (2s) for startupRecoverId AFTER dropping trigger; first let startupExhaustId fail all 3!
    // Drop trigger only for startupRecoverId by replacing trigger with request-specific filter.
    openDb().exec("DROP TRIGGER IF EXISTS temp.fail_startup_file");
    openDb().exec(`CREATE TEMP TRIGGER fail_startup_file BEFORE UPDATE ON voice_replies
      WHEN NEW.state = 'filed' AND NEW.request_id = '${startupExhaustId}'
      BEGIN SELECT RAISE(ABORT, 'disk busy permanently'); END;`);
    for (let round = 0; round < 5; round++) {
      const pending = exhaustTimers();
      if (!pending.length) break;
      for (const timer of pending) {
        timer.cleared = true;
        f.clock.now += timer.ms;
        timer.fn();
      }
    }
    assert.equal(state(startupRecoverId), "filed", "startup filing recovers on bounded retry");
    assert.equal(startupReplies.get(startupRecoverId)?.deliveryReason, "restart-recovery");
    assert.equal(state(startupExhaustId), "awaiting-outcome", "permanently blocked startup filing stays unfiled");
    assert.equal(diagnosticFor(startupExhaustId), "storage-failed");
    assert.equal(startupReg.voiceReplyDeliveryFailuresNow().some(item => item.id === startupExhaustId), true, "exhausted startup retry surfaces delivery failure notice");
    assert.equal(startupReg.voiceReplyDeliveryFailuresNow().some(item => item.id === startupRecoverId), false);
    startupReplies.dismissFailure(startupExhaustId);
  } finally {
    openDb().exec("DROP TRIGGER IF EXISTS temp.fail_startup_file");
    startupReplies.stop();
  }

  // 9 (Item 5): Dismissing an earlier failure notice must NOT cancel an active Reply storage retry
  // started by a later confirmation attempt for the same request.
  const indepId = "dismiss-independent-retry-req";
  createPendingTurn({ noteKey: f.sessionId, id: indepId, text: "Did CI pass?", now: ++f.clock.now, operatorTarget: { sessionId: f.sessionId, answerPolicy: "questions" } });
  const indepTurn = claimNextPendingTurn(f.sessionId, f.clock.now)!;
  retireDeliveredPendingTurnKey(indepId, indepTurn.revision, f.clock.now, null, f.sessionId, f.identity);
  openDb().prepare("UPDATE operator_request_deliveries SET channel = 'voice' WHERE request_id = ?").run(indepId);
  openDb().exec(`CREATE TEMP TRIGGER fail_indep_insert BEFORE INSERT ON voice_replies
    BEGIN SELECT RAISE(ABORT, 'disk full'); END;`);
  t.after(() => { try { openDb().exec("DROP TRIGGER IF EXISTS temp.fail_indep_insert"); } catch {} });

  // First confirmation attempt exhausts retries and publishes a visible failure notice.
  f.replies.confirm(f.sessionId, indepId, { recordId: "rec-indep-1", text: "Important written details." }, "receipt", "CI passed.", null);
  for (let i = 0; i < 3; i++) {
    const retry = f.timers.findLast(timer => !timer.cleared && timer.ms >= 2_000 && timer.ms <= 10_000);
    if (!retry) break;
    retry.cleared = true;
    f.clock.now += retry.ms;
    retry.fn();
  }
  assert.equal(f.registry.voiceReplyDeliveryFailuresNow().some(item => item.id === indepId), true);

  // Second confirmation attempt starts a fresh storage retry while the notice is still visible.
  f.replies.confirm(f.sessionId, indepId, { recordId: "rec-indep-2", text: "Important written details." }, "receipt", "CI passed.", null);
  const activeIndepRetry = f.timers.findLast(timer => !timer.cleared && timer.ms === 2_000);
  assert.ok(activeIndepRetry);

  // Dismissing the earlier notice removes the notice WITHOUT clearing the active storage retry!
  assert.equal(f.replies.dismissFailure(indepId), true);
  assert.equal(f.registry.voiceReplyDeliveryFailuresNow().some(item => item.id === indepId), false);
  assert.equal(activeIndepRetry.cleared, false, "dismissing notice must not cancel an active Reply storage retry");

  openDb().exec("DROP TRIGGER IF EXISTS temp.fail_indep_insert");
  activeIndepRetry.cleared = true;
  f.clock.now += activeIndepRetry.ms;
  activeIndepRetry.fn();
  assert.equal(state(indepId), "filed", "active storage retry still recovers and files the Reply after notice dismissal");
  assert.equal(f.replies.get(indepId)?.text, "Important written details.");

  // 10 (Item 6): Complete immediate playback whose discard DELETE fails transiently must NOT turn
  // into a filed Reply either on retry recovery or after daemon restart.
  const discardRetryId = "discard-retry-req";
  const discardRestartId = "discard-restart-req";
  request(f, discardRetryId, { takeaway: "All checks green.", covers: true, written: "All checks green." });
  request(f, discardRestartId, { takeaway: "All specs green.", covers: true, written: "All specs green." });
  const discardRetryJob = f.jobs.at(-2)!;
  const discardRestartJob = f.jobs.at(-1)!;
  openDb().exec(`CREATE TEMP TRIGGER fail_discard_delete BEFORE DELETE ON voice_replies
    BEGIN SELECT RAISE(ABORT, 'disk busy on delete'); END;`);
  t.after(() => { try { openDb().exec("DROP TRIGGER IF EXISTS temp.fail_discard_delete"); } catch {} });

  assert.equal(play(discardRetryJob, "finished"), "All checks green.");
  assert.equal(play(discardRestartJob, "finished"), "All specs green.");
  assert.equal(diagnosticFor(discardRetryId), "playback-finished");
  assert.equal(diagnosticFor(discardRestartId), "playback-finished");
  assert.equal(state(discardRetryId), "awaiting-outcome", "failed DELETE leaves row awaiting retry");
  assert.equal(state(discardRestartId), "awaiting-outcome");

  // Drop trigger: fire ONLY discardRetryId's 2s retry -> deleted in-process!
  openDb().exec("DROP TRIGGER IF EXISTS temp.fail_discard_delete");
  const discardTimers = f.timers.filter(timer => !timer.cleared && timer.ms === 2_000);
  assert.ok(discardTimers.length >= 2, "failed discard must schedule 2s retry for each suppressed row");
  const firstDiscardTimer = discardTimers.at(-2)!;
  firstDiscardTimer.cleared = true;
  f.clock.now += firstDiscardTimer.ms;
  firstDiscardTimer.fn();
  assert.equal(state(discardRetryId), undefined, "discard retry deletes suppressed row in-process");

  // Restart BEFORE discardRestartId's retry fires -> startup sees reply_outcome='playback-finished'
  // and deletes it instead of filing an unread duplicate Reply!
  const discardRestartReg = new Registry();
  const discardRestartReplies = new ReplyManager(discardRestartReg, { now: () => ++f.clock.now, speakerUnavailable: () => null });
  try {
    assert.equal(state(discardRestartId), undefined, "startup deletes already-spoken row instead of filing a duplicate Reply");
    assert.equal(discardRestartReplies.get(discardRestartId), null);
  } finally {
    discardRestartReplies.stop();
  }

  // 11 (Round 12 Item 5): Complete immediate playback during a database-wide write outage where
  // BOTH operator_request_deliveries UPDATE and voice_replies DELETE fail must persist completion
  // in the content-free fence so restart deletes the row instead of filing an unread duplicate.
  const combinedOutageId = "discard-combined-outage-req";
  request(f, combinedOutageId, { takeaway: "All checks green.", covers: true, written: "All checks green." });
  const combinedOutageJob = f.jobs.at(-1)!;
  openDb().exec(`CREATE TEMP TRIGGER fail_combined_delete BEFORE DELETE ON voice_replies
    BEGIN SELECT RAISE(ABORT, 'db readonly delete'); END;`);
  openDb().exec(`CREATE TEMP TRIGGER fail_combined_diag BEFORE UPDATE ON operator_request_deliveries
    BEGIN SELECT RAISE(ABORT, 'db readonly diag'); END;`);
  t.after(() => {
    try { openDb().exec("DROP TRIGGER IF EXISTS temp.fail_combined_delete"); } catch {}
    try { openDb().exec("DROP TRIGGER IF EXISTS temp.fail_combined_diag"); } catch {}
  });
  assert.equal(play(combinedOutageJob, "finished"), "All checks green.");
  assert.equal(diagnosticFor(combinedOutageId), null, "diagnostic UPDATE failed during db-wide outage");
  assert.equal(state(combinedOutageId), "awaiting-outcome", "DELETE failed during db-wide outage");

  // Drop triggers and restart BEFORE the in-memory discard retry fires.
  openDb().exec("DROP TRIGGER IF EXISTS temp.fail_combined_delete");
  openDb().exec("DROP TRIGGER IF EXISTS temp.fail_combined_diag");
  const combinedRestartReg = new Registry();
  const combinedRestartReplies = new ReplyManager(combinedRestartReg, { now: () => ++f.clock.now, speakerUnavailable: () => null });
  try {
    assert.equal(state(combinedOutageId), undefined, "startup deletes suppressed row via completion fence after combined write outage");
    assert.equal(combinedRestartReplies.get(combinedOutageId), null);
    assert.equal(diagnosticFor(combinedOutageId), "playback-finished", "startup backfills playback-finished diagnostic once SQLite recovers");
  } finally {
    combinedRestartReplies.stop();
  }
});

test("Round 12 recovery: hold-time policy on unfiled rows, post-exhaustion held settlement, and rollback fence across outages", async t => {
  const f = await fixture(t);
  withFocusedInbox(t, true);
  setVoiceConfig({ spokenReplies: { replyFiling: "unspoken" } });
  t.after(() => setVoiceConfig({ spokenReplies: { replyFiling: "unspoken" } }));

  let now = f.clock.now;
  const finishes: Array<(outcome: HeldPlaybackOutcome) => void> = [];
  const fakePlayer: HeldLinePlayer = {
    play(_line, done) {
      finishes.push(done);
      return null;
    },
    stop() {},
  };

  const confirmAndHoldWithPolicy = (
    reqId: string,
    confirmPolicy: "always" | "unspoken",
    holdPolicy: "always" | "unspoken",
    text: string,
    queue: CallHoldQueue,
    manager: ReplyManager,
    beforeHold?: () => void,
  ) => {
    setVoiceConfig({ spokenReplies: { replyFiling: confirmPolicy } });
    createPendingTurn({ noteKey: f.sessionId, id: reqId, text: "Status?", now: ++now, operatorTarget: { sessionId: f.sessionId, answerPolicy: "questions" } });
    const turn = claimNextPendingTurn(f.sessionId, now)!;
    retireDeliveredPendingTurnKey(reqId, turn.revision, now, null, f.sessionId, f.identity);
    openDb().prepare("UPDATE operator_request_deliveries SET channel = 'voice' WHERE request_id = ?").run(reqId);
    manager.stage(f.sessionId, reqId, { takeaway: text, covers: true });
    const filing = manager.confirm(f.sessionId, reqId, { recordId: "rec-" + reqId, text }, "receipt", text, null)!;
    filing.wait();
    setVoiceConfig({ spokenReplies: { replyFiling: holdPolicy } });
    beforeHold?.();
    const speakerKey = (openDb().prepare("SELECT speaker_key FROM voice_replies WHERE request_id = ?").get(reqId) as { speaker_key: string }).speaker_key;
    const proof = filing.heldProof!("takeaway", { text, level: null }) ?? undefined;
    const held = queue.hold({
      speaker: speakerKey,
      name: "Finch",
      voiceId: "supertonic-3/F1",
      kind: "reply",
      text,
    }, proof);
    filing.held!(held.id, queue.hasProof(held.id));
    return held;
  };

  // 1 (Item 3A): Confirm under 'always', switch to 'unspoken', hold succeeds while filing UPDATE fails ->
  // (a) live held playback clears the pending unfiled row cleanly despite stale confirmation-time 'always' on the row;
  // (b) restart before playback recovers hold-time 'unspoken' + linkage so subsequent playback clears it!
  const timersA: Array<{ fn: () => void; ms: number; cleared: boolean }> = [];
  f.replies.stop();
  const queueA = new CallHoldQueue({ store: databaseCallHoldStore(), wallNow: () => now, changed() {}, player: fakePlayer });
  const repliesA = new ReplyManager(f.registry, {
    now: () => now,
    timers: {
      set(fn, ms) {
        const entry = { fn, ms, cleared: false };
        timersA.push(entry);
        return entry;
      },
      clear(handle) { (handle as { cleared: boolean }).cleared = true; },
    },
    callHolds: () => queueA,
    speakerUnavailable: () => null,
  });
  t.after(() => repliesA.stop());

  openDb().exec(`CREATE TEMP TRIGGER fail_r12_file_only BEFORE UPDATE ON voice_replies
    WHEN NEW.state = 'filed'
    BEGIN SELECT RAISE(ABORT, 'disk busy filing'); END;`);
  t.after(() => { try { openDb().exec("DROP TRIGGER IF EXISTS temp.fail_r12_file_only"); } catch {} });

  // 1a: Live playback clears pending unfiled row confirmed under 'always' and held under 'unspoken'.
  const livePolicyHold = confirmAndHoldWithPolicy("r12-always-to-unspoken-live", "always", "unspoken", "All tests green.", queueA, repliesA);
  assert.equal(state("r12-always-to-unspoken-live"), "awaiting-outcome");
  assert.equal(
    (openDb().prepare("SELECT filing_policy FROM voice_replies WHERE request_id = 'r12-always-to-unspoken-live'").get() as { filing_policy: string }).filing_policy,
    "always",
    "unfiled row still holds confirmation-time policy before filing",
  );
  assert.equal(queueA.play([livePolicyHold.id]), null);
  finishes.pop()!("finished");
  assert.equal(state("r12-always-to-unspoken-live"), "handled", "live held playback honors hold-time unspoken policy");
  assert.equal(diagnosticFor("r12-always-to-unspoken-live"), "handled-held-playback");

  // 1b: Restart before playback for BOTH policy transitions through a failed filing UPDATE:
  //   - always -> unspoken: recovers filing_policy='unspoken' + held_line_id, playback clears Reply
  //   - unspoken -> always: recovers filing_policy='always', switching back to unspoken still keeps Reply filed!
  const restartToUnspokenHold = confirmAndHoldWithPolicy("r12-always-to-unspoken-restart", "always", "unspoken", "Build green.", queueA, repliesA);
  const restartToAlwaysHold = confirmAndHoldWithPolicy("r12-unspoken-to-always-restart", "unspoken", "always", "Lint green.", queueA, repliesA);
  assert.equal(state("r12-always-to-unspoken-restart"), "awaiting-outcome");
  assert.equal(state("r12-unspoken-to-always-restart"), "awaiting-outcome");

  openDb().exec("DROP TRIGGER IF EXISTS temp.fail_r12_file_only");
  repliesA.stop();
  setVoiceConfig({ spokenReplies: { replyFiling: "unspoken" } });
  const queueB = new CallHoldQueue({ store: databaseCallHoldStore(), wallNow: () => now, changed() {}, player: fakePlayer });
  const timersB: Array<{ fn: () => void; ms: number; cleared: boolean }> = [];
  const repliesB = new ReplyManager(f.registry, {
    now: () => now,
    timers: {
      set(fn, ms) {
        const entry = { fn, ms, cleared: false };
        timersB.push(entry);
        return entry;
      },
      clear(handle) { (handle as { cleared: boolean }).cleared = true; },
    },
    callHolds: () => queueB,
    speakerUnavailable: () => null,
  });
  t.after(() => repliesB.stop());

  assert.equal(state("r12-always-to-unspoken-restart"), "filed");
  assert.equal(
    (openDb().prepare("SELECT filing_policy, held_line_id FROM voice_replies WHERE request_id = 'r12-always-to-unspoken-restart'").get() as { filing_policy: string; held_line_id: string | null }).filing_policy,
    "unspoken",
    "startup recovers hold-time unspoken policy for unfiled held Reply",
  );
  assert.equal(state("r12-unspoken-to-always-restart"), "filed");
  assert.equal(
    (openDb().prepare("SELECT filing_policy FROM voice_replies WHERE request_id = 'r12-unspoken-to-always-restart'").get() as { filing_policy: string }).filing_policy,
    "always",
    "startup recovers hold-time always policy instead of stale confirmation-time unspoken",
  );

  // Playback under unspoken clears always->unspoken, but keeps unspoken->always filed!
  assert.equal(queueB.play([restartToUnspokenHold.id, restartToAlwaysHold.id]), null);
  finishes.pop()!("finished");
  finishes.pop()!("finished");
  assert.equal(state("r12-always-to-unspoken-restart"), "handled", "always->unspoken recovered Reply clears after held playback");
  assert.equal(state("r12-unspoken-to-always-restart"), "filed", "unspoken->always recovered Reply refuses clearance even after switching back to unspoken");

  // 2 (Item 4): Recover verified held completion AFTER filing retries have already exhausted:
  //   (a) DB writable at playback -> settles immediately to handled-held-playback and removes failure notice.
  //   (b) DB still failing on voice_replies at playback -> persists verified completion so restart reconciles to handled with zero duplicate.
  openDb().exec(`CREATE TEMP TRIGGER fail_r12_exhaust BEFORE UPDATE ON voice_replies
    WHEN OLD.confirmed_at IS NOT NULL
    BEGIN SELECT RAISE(ABORT, 'disk busy exhaust'); END;`);
  t.after(() => { try { openDb().exec("DROP TRIGGER IF EXISTS temp.fail_r12_exhaust"); } catch {} });

  const exhaustLiveHold = confirmAndHoldWithPolicy("r12-exhaust-live", "unspoken", "unspoken", "Deploy passed.", queueB, repliesB);
  const exhaustRestartHold = confirmAndHoldWithPolicy("r12-exhaust-restart", "unspoken", "unspoken", "Canary passed.", queueB, repliesB);
  // Drain all 3 bounded filing retries so both entries leave storageRetries and publish failure notices.
  for (let round = 0; round < 5; round++) {
    const pending = timersB.filter(timer => !timer.cleared && timer.ms >= 2_000 && timer.ms <= 10_000);
    if (!pending.length) break;
    for (const timer of pending) {
      timer.cleared = true;
      now += timer.ms;
      timer.fn();
    }
  }
  assert.equal(state("r12-exhaust-live"), "staged");
  assert.equal(state("r12-exhaust-restart"), "staged");
  assert.equal(f.registry.voiceReplyDeliveryFailuresNow().some(item => item.id === "r12-exhaust-live"), true);
  assert.equal(f.registry.voiceReplyDeliveryFailuresNow().some(item => item.id === "r12-exhaust-restart"), true);

  // 2b: Play exhaustRestartHold while voice_replies is STILL blocked -> markPlaybackVerified persists on voice_call_holds.
  assert.equal(queueB.play([exhaustRestartHold.id]), null);
  finishes.pop()!("finished");
  assert.notEqual(
    (openDb().prepare("SELECT reply_playback_finished_at FROM voice_call_holds WHERE id = ?").get(exhaustRestartHold.id) as { reply_playback_finished_at: number | null }).reply_playback_finished_at,
    null,
    "post-exhaustion held playback persists verified completion even when voice_replies UPDATE fails",
  );

  // 2a: DB recovers -> play exhaustLiveHold -> settles immediately and clears its failure notice!
  openDb().exec("DROP TRIGGER IF EXISTS temp.fail_r12_exhaust");
  assert.equal(queueB.play([exhaustLiveHold.id]), null);
  finishes.pop()!("finished");
  assert.equal(state("r12-exhaust-live"), "handled", "post-exhaustion held playback settles confirmed unfiled row immediately");
  assert.equal(diagnosticFor("r12-exhaust-live"), "handled-held-playback");
  assert.equal(f.registry.voiceReplyDeliveryFailuresNow().some(item => item.id === "r12-exhaust-live"), false, "post-exhaustion settlement clears delivery failure notice");

  // Restart BEFORE exhaustRestartHold's settlement retry runs -> startup reconciles it to handled with zero duplicate and no failure notice!
  repliesB.stop();
  f.registry.clearVoiceReplyFailures();
  const queueC = new CallHoldQueue({ store: databaseCallHoldStore(), wallNow: () => now, changed() {}, player: fakePlayer });
  const repliesC = new ReplyManager(f.registry, { now: () => now, callHolds: () => queueC, speakerUnavailable: () => null });
  t.after(() => repliesC.stop());
  assert.equal(state("r12-exhaust-restart"), "handled", "startup reconciles post-exhaustion verified held playback without filing duplicate");
  assert.equal(repliesC.get("r12-exhaust-restart"), null);
  assert.equal(f.registry.voiceReplyDeliveryFailuresNow().some(item => item.id === "r12-exhaust-restart"), false);

  // 3 (Item 6A): Rollback during a SQLite write outage blocking BOTH voice_call_hold_state AND
  // voice_call_holds AND voice_replies still persists the rollback epoch fence beside the DB, so
  // re-enabling Focused Inbox and restarting BEFORE cleanup fires rejects old proofs.
  const preOutageRollbackHold = confirmAndHoldWithPolicy("r12-rollback-outage", "unspoken", "unspoken", "Smoke passed.", queueC, repliesC);
  assert.equal(state("r12-rollback-outage"), "filed");
  assert.equal(queueC.hasProof(preOutageRollbackHold.id), true);

  openDb().exec(`CREATE TEMP TRIGGER fail_r12_rb_state BEFORE UPDATE ON voice_call_hold_state
    BEGIN SELECT RAISE(ABORT, 'readonly hold state'); END;`);
  openDb().exec(`CREATE TEMP TRIGGER fail_r12_rb_state_ins BEFORE INSERT ON voice_call_hold_state
    BEGIN SELECT RAISE(ABORT, 'readonly hold state'); END;`);
  openDb().exec(`CREATE TEMP TRIGGER fail_r12_rb_holds BEFORE UPDATE ON voice_call_holds
    BEGIN SELECT RAISE(ABORT, 'readonly holds'); END;`);
  openDb().exec(`CREATE TEMP TRIGGER fail_r12_rb_replies BEFORE UPDATE ON voice_replies
    BEGIN SELECT RAISE(ABORT, 'readonly replies'); END;`);
  t.after(() => {
    try { openDb().exec("DROP TRIGGER IF EXISTS temp.fail_r12_rb_state"); } catch {}
    try { openDb().exec("DROP TRIGGER IF EXISTS temp.fail_r12_rb_state_ins"); } catch {}
    try { openDb().exec("DROP TRIGGER IF EXISTS temp.fail_r12_rb_holds"); } catch {}
    try { openDb().exec("DROP TRIGGER IF EXISTS temp.fail_r12_rb_replies"); } catch {}
  });

  // Turn Focused Inbox OFF during DB outage -> SQLite epoch & row cleanup fail, but out-of-band fence succeeds.
  applyFeatureFlagIntent({ kind: "flag", id: FOCUSED_INBOX_FLAG_ID, enabled: false });
  assert.equal(queueC.hasProof(preOutageRollbackHold.id), false);
  // Re-enable Focused Inbox and restart BEFORE any cleanup timer runs.
  applyFeatureFlagIntent({ kind: "flag", id: FOCUSED_INBOX_FLAG_ID, enabled: true });
  openDb().exec("DROP TRIGGER IF EXISTS temp.fail_r12_rb_state");
  openDb().exec("DROP TRIGGER IF EXISTS temp.fail_r12_rb_state_ins");
  openDb().exec("DROP TRIGGER IF EXISTS temp.fail_r12_rb_holds");
  openDb().exec("DROP TRIGGER IF EXISTS temp.fail_r12_rb_replies");
  repliesC.stop();

  const queueD = new CallHoldQueue({ store: databaseCallHoldStore(), wallNow: () => now, changed() {}, player: fakePlayer });
  const repliesD = new ReplyManager(f.registry, { now: () => now, callHolds: () => queueD, speakerUnavailable: () => null });
  t.after(() => repliesD.stop());
  assert.equal(queueD.hasProof(preOutageRollbackHold.id), false, "out-of-band rollback fence prevents old proof from reloading after restart");
  assert.equal(queueD.play([preOutageRollbackHold.id]), null);
  finishes.pop()!("finished");
  assert.equal(state("r12-rollback-outage"), "filed", "old held line invalidated during SQLite outage must not clear Reply after restart");

  // A new post-restart hold uses the fenced epoch and clears its own Reply normally.
  const postOutageHold = confirmAndHoldWithPolicy("r12-post-outage-fresh", "unspoken", "unspoken", "Fresh check passed.", queueD, repliesD);
  assert.equal(queueD.hasProof(postOutageHold.id), true);
  assert.equal(queueD.play([postOutageHold.id]), null);
  finishes.pop()!("finished");
  assert.equal(state("r12-post-outage-fresh"), "handled", "fresh post-restart hold under new epoch clears its own Reply");
  repliesD.stop();

  // 4 (Round 13 Item 3A): Real preview rollback via applyFeatureFlagIntent when voice_call_hold_state,
  // voice_call_holds, AND the file fence ALL fail: app_config['voice.replyFence'].proofEpoch commits
  // atomically with the flag change, so re-enabling and restarting BEFORE cleanup still fences old proofs!
  let fenceWritable = false;
  let fakeFenceEpoch = 0;
  const flakyFence = {
    read: () => fakeFenceEpoch,
    write: (epoch: number) => {
      if (!fenceWritable) return false;
      fakeFenceEpoch = Math.max(fakeFenceEpoch, epoch);
      return true;
    },
  };
  const timersE: Array<{ fn: () => void; ms: number; cleared: boolean }> = [];
  const queueE = new CallHoldQueue({
    store: databaseCallHoldStore({ proofFence: flakyFence }),
    wallNow: () => now,
    changed() {},
    player: fakePlayer,
  });
  const repliesE = new ReplyManager(f.registry, {
    now: () => now,
    timers: {
      set(fn, ms) {
        const entry = { fn, ms, cleared: false };
        timersE.push(entry);
        return entry;
      },
      clear(handle) { (handle as { cleared: boolean }).cleared = true; },
    },
    callHolds: () => queueE,
    speakerUnavailable: () => null,
  });
  t.after(() => repliesE.stop());

  const preAllFailRollbackHold = confirmAndHoldWithPolicy("r13-rollback-all-fail", "unspoken", "unspoken", "Checks green.", queueE, repliesE);
  assert.equal(state("r13-rollback-all-fail"), "filed");
  assert.equal(queueE.hasProof(preAllFailRollbackHold.id), true);

  openDb().exec(`CREATE TEMP TRIGGER fail_r12_nofence_state BEFORE UPDATE ON voice_call_hold_state
    BEGIN SELECT RAISE(ABORT, 'readonly state'); END;`);
  openDb().exec(`CREATE TEMP TRIGGER fail_r12_nofence_holds BEFORE UPDATE ON voice_call_holds
    BEGIN SELECT RAISE(ABORT, 'readonly holds'); END;`);
  t.after(() => {
    try { openDb().exec("DROP TRIGGER IF EXISTS temp.fail_r12_nofence_state"); } catch {}
    try { openDb().exec("DROP TRIGGER IF EXISTS temp.fail_r12_nofence_holds"); } catch {}
  });

  applyFeatureFlagIntent({ kind: "flag", id: FOCUSED_INBOX_FLAG_ID, enabled: false });
  applyFeatureFlagIntent({ kind: "flag", id: FOCUSED_INBOX_FLAG_ID, enabled: true });
  // Restart BEFORE cleanup succeeds and while the file fence is still unwritable.
  repliesE.stop();
  openDb().exec("DROP TRIGGER IF EXISTS temp.fail_r12_nofence_state");
  openDb().exec("DROP TRIGGER IF EXISTS temp.fail_r12_nofence_holds");

  const queueAfterAllFail = new CallHoldQueue({
    store: databaseCallHoldStore({ proofFence: flakyFence }),
    wallNow: () => now,
    changed() {},
    player: fakePlayer,
  });
  const repliesAfterAllFail = new ReplyManager(f.registry, {
    now: () => now,
    callHolds: () => queueAfterAllFail,
    speakerUnavailable: () => null,
  });
  t.after(() => repliesAfterAllFail.stop());
  assert.equal(queueAfterAllFail.hasProof(preAllFailRollbackHold.id), false, "atomic app_config fence prevents stale proof reload across restart even when state/holds/file fence failed");
  assert.equal(queueAfterAllFail.play([preAllFailRollbackHold.id]), null);
  finishes.pop()!("finished");
  assert.equal(state("r13-rollback-all-fail"), "filed", "restarted old held line invalidated during outage cannot clear Reply");

  // 4B (Round 13 Item 3B): When EVERY durable store (voice_call_hold_state, voice_call_holds,
  // app_config['voice.replyFence'], AND file fence) fails on clearAllProof(), proof use stays
  // disabled until durable invalidation succeeds.
  openDb().exec(`CREATE TEMP TRIGGER fail_r13_every_state BEFORE UPDATE ON voice_call_hold_state
    BEGIN SELECT RAISE(ABORT, 'readonly state'); END;`);
  openDb().exec(`CREATE TEMP TRIGGER fail_r13_every_holds BEFORE UPDATE ON voice_call_holds
    BEGIN SELECT RAISE(ABORT, 'readonly holds'); END;`);
  openDb().exec(`CREATE TEMP TRIGGER fail_r13_every_appcfg BEFORE UPDATE ON app_config
    WHEN NEW.key = 'voice.replyFence'
    BEGIN SELECT RAISE(ABORT, 'readonly app_config fence'); END;`);
  t.after(() => {
    try { openDb().exec("DROP TRIGGER IF EXISTS temp.fail_r13_every_state"); } catch {}
    try { openDb().exec("DROP TRIGGER IF EXISTS temp.fail_r13_every_holds"); } catch {}
    try { openDb().exec("DROP TRIGGER IF EXISTS temp.fail_r13_every_appcfg"); } catch {}
  });
  const blockedRollback = queueAfterAllFail.clearAllProof();
  assert.equal(blockedRollback.fenceEstablished, false);
  assert.equal(queueAfterAllFail.proofDisabled, true, "proof use stays disabled when no durable fence can be written");
  const disabledProofHold = confirmAndHoldWithPolicy("r12-proof-disabled", "unspoken", "unspoken", "Checks green.", queueAfterAllFail, repliesAfterAllFail);
  assert.equal(queueAfterAllFail.hasProof(disabledProofHold.id), false);
  assert.equal(queueAfterAllFail.play([disabledProofHold.id]), null);
  finishes.pop()!("finished");
  assert.equal(state("r12-proof-disabled"), "filed");

  // Once durable storage recovers and cleanup runs, proof use re-enables cleanly.
  fenceWritable = true;
  openDb().exec("DROP TRIGGER IF EXISTS temp.fail_r13_every_state");
  openDb().exec("DROP TRIGGER IF EXISTS temp.fail_r13_every_holds");
  openDb().exec("DROP TRIGGER IF EXISTS temp.fail_r13_every_appcfg");
  assert.equal(queueAfterAllFail.retryPendingProofCleanup(blockedRollback.epoch), true);
  assert.equal(queueAfterAllFail.proofDisabled, false, "proof use re-enables once durable rollback fence persists");
  const recoveredHold = confirmAndHoldWithPolicy("r12-proof-reenabled", "unspoken", "unspoken", "All green now.", queueAfterAllFail, repliesAfterAllFail);
  assert.equal(queueAfterAllFail.hasProof(recoveredHold.id), true);
  assert.equal(queueAfterAllFail.play([recoveredHold.id]), null);
  finishes.pop()!("finished");
  assert.equal(state("r12-proof-reenabled"), "handled");

  // 5 (Round 13 Item 2): Held audio acknowledgment atomicity & verification persistence.
  // 5A: If saving reply_playback_finished_at fails at the audio acknowledgment boundary, the atomic
  // UPDATE rolls back read_at too so the held audio stays unread and eligible for replay (never
  // stranding a read line with no durable clearance proof).
  const atomicHold = confirmAndHoldWithPolicy("r13-atomic-read-proof", "unspoken", "unspoken", "Suite green.", queueAfterAllFail, repliesAfterAllFail);
  assert.equal(state("r13-atomic-read-proof"), "filed");
  openDb().exec(`CREATE TEMP TRIGGER fail_r13_verified_col BEFORE UPDATE ON voice_call_holds
    WHEN NEW.reply_playback_finished_at IS NOT NULL
    BEGIN SELECT RAISE(ABORT, 'disk busy verified col'); END;`);
  openDb().exec(`CREATE TEMP TRIGGER fail_r13_reply_clear BEFORE UPDATE ON voice_replies
    WHEN NEW.handled_by = 'held-playback'
    BEGIN SELECT RAISE(ABORT, 'disk busy reply clear'); END;`);
  t.after(() => {
    try { openDb().exec("DROP TRIGGER IF EXISTS temp.fail_r13_verified_col"); } catch {}
    try { openDb().exec("DROP TRIGGER IF EXISTS temp.fail_r13_reply_clear"); } catch {}
  });
  assert.equal(queueAfterAllFail.play([atomicHold.id]), null);
  finishes.pop()!("finished");
  assert.equal(
    (openDb().prepare("SELECT read_at FROM voice_call_holds WHERE id = ?").get(atomicHold.id) as { read_at: number | null }).read_at,
    null,
    "failing reply_playback_finished_at keeps held audio unread in SQLite so it stays replayable",
  );
  assert.equal(queueAfterAllFail.list().lines.find(l => l.id === atomicHold.id)?.readAt, null);
  assert.equal(state("r13-atomic-read-proof"), "filed");

  // Once writable, replaying the still-unread audio line marks it read and clears the Reply.
  openDb().exec("DROP TRIGGER IF EXISTS temp.fail_r13_verified_col");
  openDb().exec("DROP TRIGGER IF EXISTS temp.fail_r13_reply_clear");
  assert.equal(queueAfterAllFail.play([atomicHold.id]), null);
  finishes.pop()!("finished");
  assert.equal(state("r13-atomic-read-proof"), "handled", "replaying previously failed audio line clears Reply cleanly");

  // 5B: Manually marked-read held line (read_at set, reply_playback_finished_at NULL) never clears
  // on its own; when later played to completion while BOTH voice_replies AND voice_call_holds
  // reply_playback_finished_at fail, the out-of-band completedHeld fence reconciles it on restart.
  const manualThenPlayHold = confirmAndHoldWithPolicy("r13-manual-then-play", "unspoken", "unspoken", "Checks ok.", queueAfterAllFail, repliesAfterAllFail);
  queueAfterAllFail.markRead([manualThenPlayHold.id]);
  assert.equal(state("r13-manual-then-play"), "filed", "manual Mark read alone never clears Reply");
  openDb().exec(`CREATE TEMP TRIGGER fail_r13_verified_col BEFORE UPDATE ON voice_call_holds
    WHEN NEW.reply_playback_finished_at IS NOT NULL
    BEGIN SELECT RAISE(ABORT, 'disk busy verified col'); END;`);
  openDb().exec(`CREATE TEMP TRIGGER fail_r13_reply_clear BEFORE UPDATE ON voice_replies
    WHEN NEW.handled_by = 'held-playback'
    BEGIN SELECT RAISE(ABORT, 'disk busy reply clear'); END;`);
  assert.equal(queueAfterAllFail.play([manualThenPlayHold.id]), null);
  finishes.pop()!("finished");
  assert.equal(state("r13-manual-then-play"), "filed", "Reply stays filed while clearance write is blocked");
  openDb().exec("DROP TRIGGER IF EXISTS temp.fail_r13_verified_col");
  openDb().exec("DROP TRIGGER IF EXISTS temp.fail_r13_reply_clear");
  repliesAfterAllFail.stop();

  const queueReconcileManual = new CallHoldQueue({ store: databaseCallHoldStore(), wallNow: () => now, changed() {}, player: fakePlayer });
  const repliesReconcileManual = new ReplyManager(f.registry, {
    now: () => now,
    callHolds: () => queueReconcileManual,
    speakerUnavailable: () => null,
  });
  t.after(() => repliesReconcileManual.stop());
  assert.equal(state("r13-manual-then-play"), "handled", "restart reconciles verified playback via completedHeld fence even when SQLite rejected reply_playback_finished_at");
  repliesReconcileManual.stop();

  // 6 (Round 13 Item 4): Disabling voice-inbox-replies when DELETE ON voice_replies fails must
  // NEVER file pre-toggle confirmed rows after re-enable and restart, while leaving post-reenable
  // confirmed rows eligible for filing.
  const toggleTimers: Array<{ fn: () => void; ms: number; cleared: boolean }> = [];
  const toggleQueue = new CallHoldQueue({ store: databaseCallHoldStore(), wallNow: () => now, changed() {}, player: fakePlayer });
  const toggleReplies = new ReplyManager(f.registry, {
    now: () => now,
    timers: {
      set(fn, ms) {
        const entry = { fn, ms, cleared: false };
        toggleTimers.push(entry);
        return entry;
      },
      clear(handle) { (handle as { cleared: boolean }).cleared = true; },
    },
    callHolds: () => toggleQueue,
    speakerUnavailable: () => null,
  });
  t.after(() => toggleReplies.stop());

  const createAwaiting = (reqId: string, text: string) => {
    createPendingTurn({ noteKey: f.sessionId, id: reqId, text: "Status?", now: ++now, operatorTarget: { sessionId: f.sessionId, answerPolicy: "questions" } });
    const turn = claimNextPendingTurn(f.sessionId, now)!;
    retireDeliveredPendingTurnKey(reqId, turn.revision, now, null, f.sessionId, f.identity);
    openDb().prepare("UPDATE operator_request_deliveries SET channel = 'voice' WHERE request_id = ?").run(reqId);
    toggleReplies.stage(f.sessionId, reqId, { takeaway: text, covers: false });
    const filing = toggleReplies.confirm(f.sessionId, reqId, { recordId: "rec-" + reqId, text }, "receipt", text, null)!;
    filing.wait();
  };

  createAwaiting("r13-pre-toggle-old", "Before disable.");
  assert.equal(state("r13-pre-toggle-old"), "awaiting-outcome");

  openDb().exec(`CREATE TEMP TRIGGER fail_r13_disable_delete BEFORE DELETE ON voice_replies
    BEGIN SELECT RAISE(ABORT, 'disk busy on disable delete'); END;`);
  t.after(() => { try { openDb().exec("DROP TRIGGER IF EXISTS temp.fail_r13_disable_delete"); } catch {} });

  // Disable voice-inbox-replies while DELETE fails, then re-enable and confirm a fresh Reply.
  applyFeatureFlagIntent({ kind: "flag", id: "voice-inbox-replies", enabled: false });
  assert.equal(state("r13-pre-toggle-old"), "awaiting-outcome", "failed DELETE leaves row on disk temporarily");
  applyFeatureFlagIntent({ kind: "flag", id: "voice-inbox-replies", enabled: true });
  createAwaiting("r13-post-toggle-new", "After re-enable.");
  assert.equal(state("r13-post-toggle-new"), "awaiting-outcome");

  // Drop trigger and restart BEFORE the deferred cleanup timer runs.
  openDb().exec("DROP TRIGGER IF EXISTS temp.fail_r13_disable_delete");
  toggleReplies.stop();
  const postToggleQueue = new CallHoldQueue({ store: databaseCallHoldStore(), wallNow: () => now, changed() {}, player: fakePlayer });
  const postToggleReplies = new ReplyManager(f.registry, {
    now: () => now,
    callHolds: () => postToggleQueue,
    speakerUnavailable: () => null,
  });
  t.after(() => postToggleReplies.stop());

  assert.equal(state("r13-pre-toggle-old"), undefined, "pre-toggle invalidated Reply is deleted at startup and never filed");
  assert.equal(postToggleReplies.get("r13-pre-toggle-old"), null);
  assert.equal(state("r13-post-toggle-new"), "filed", "post-reenable confirmed Reply remains eligible and files on restart");
  assert.equal(postToggleReplies.get("r13-post-toggle-new")?.text, "After re-enable.");
  postToggleReplies.stop();

  // 7 (Round 14 Item 1): Starting a new call BEFORE a failed held-playback clearance retry runs
  // removes the played audio from the held list while preserving the verified completion and its
  // exact Reply linkage for BOTH in-process retry recovery and daemon restart recovery.
  const nextCallTimers: Array<{ fn: () => void; ms: number; cleared: boolean }> = [];
  const nextCallEvents: Array<{ type: string; id?: string; reason?: string }> = [];
  const stopNextCallSub = f.registry.subscribe(ev => {
    if (ev.type === "voice_reply_remove") nextCallEvents.push({ type: ev.type, id: ev.id, reason: ev.reason });
  });
  t.after(() => stopNextCallSub());
  const nextCallQueue = new CallHoldQueue({ store: databaseCallHoldStore(), wallNow: () => now, changed() {}, player: fakePlayer });
  const nextCallReplies = new ReplyManager(f.registry, {
    now: () => now,
    timers: {
      set(fn, ms) {
        const entry = { fn, ms, cleared: false };
        nextCallTimers.push(entry);
        return entry;
      },
      clear(handle) { (handle as { cleared: boolean }).cleared = true; },
    },
    callHolds: () => nextCallQueue,
    speakerUnavailable: () => null,
  });
  t.after(() => nextCallReplies.stop());

  const retryAfterCallHold = confirmAndHoldWithPolicy("r14-nextcall-retry", "unspoken", "unspoken", "Build ok.", nextCallQueue, nextCallReplies);
  const restartAfterCallHold = confirmAndHoldWithPolicy("r14-nextcall-restart", "unspoken", "unspoken", "Tests ok.", nextCallQueue, nextCallReplies);
  const manualBeforeCallHold = confirmAndHoldWithPolicy("r14-nextcall-manual", "unspoken", "unspoken", "Lint ok.", nextCallQueue, nextCallReplies);
  assert.equal(state("r14-nextcall-retry"), "filed");
  assert.equal(state("r14-nextcall-restart"), "filed");
  assert.equal(state("r14-nextcall-manual"), "filed");

  // Manually mark manualBeforeCallHold read (must NEVER clear its Reply across callStarted or restart).
  nextCallQueue.markRead([manualBeforeCallHold.id]);

  // Block Reply clearance UPDATE transiently while both played held lines finish.
  openDb().exec(`CREATE TEMP TRIGGER fail_r14_clear_before_call BEFORE UPDATE ON voice_replies
    WHEN NEW.handled_by = 'held-playback'
    BEGIN SELECT RAISE(ABORT, 'disk busy before next call'); END;`);
  t.after(() => { try { openDb().exec("DROP TRIGGER IF EXISTS temp.fail_r14_clear_before_call"); } catch {} });
  assert.equal(nextCallQueue.play([retryAfterCallHold.id, restartAfterCallHold.id]), null);
  finishes.pop()!("finished");
  finishes.pop()!("finished");
  assert.equal(state("r14-nextcall-retry"), "filed");
  assert.equal(state("r14-nextcall-restart"), "filed");

  // A new call starts BEFORE either clearance retry runs -> played audio leaves the held list,
  // while both verified Reply links stay intact and the manually-read sibling drops its link.
  nextCallQueue.callStarted();
  assert.equal(nextCallQueue.list().lines.some(l => l.id === retryAfterCallHold.id), false, "played audio leaves held list on callStarted");
  assert.equal(nextCallQueue.list().lines.some(l => l.id === restartAfterCallHold.id), false);
  assert.equal(nextCallQueue.list().lines.some(l => l.id === manualBeforeCallHold.id), false);
  assert.equal(
    (openDb().prepare("SELECT held_line_id FROM voice_replies WHERE request_id = 'r14-nextcall-retry'").get() as { held_line_id: string | null }).held_line_id,
    retryAfterCallHold.id,
    "verified pending clearance keeps held_line_id intact across callStarted",
  );
  assert.equal(
    (openDb().prepare("SELECT held_line_id FROM voice_replies WHERE request_id = 'r14-nextcall-restart'").get() as { held_line_id: string | null }).held_line_id,
    restartAfterCallHold.id,
  );
  assert.equal(
    (openDb().prepare("SELECT held_line_id FROM voice_replies WHERE request_id = 'r14-nextcall-manual'").get() as { held_line_id: string | null }).held_line_id,
    null,
    "manually marked-read line still drops its link on callStarted",
  );

  // Storage recovers: fire ONLY the first 2s retry -> r14-nextcall-retry clears in-process!
  openDb().exec("DROP TRIGGER IF EXISTS temp.fail_r14_clear_before_call");
  const retryTimer = nextCallTimers.find(timer => !timer.cleared && timer.ms === 2_000);
  assert.ok(retryTimer, "failed clearance must have a pending 2s retry");
  retryTimer.cleared = true;
  now += retryTimer.ms;
  retryTimer.fn();
  assert.equal(state("r14-nextcall-retry"), "handled", "in-process clearance retry succeeds even after callStarted removed the held row");
  assert.ok(nextCallEvents.some(e => e.id === "r14-nextcall-retry" && e.reason === "held-playback"));

  // Restart BEFORE the second retry runs -> startup reconciles r14-nextcall-restart via preserved
  // detached completion while keeping r14-nextcall-manual filed!
  assert.equal(state("r14-nextcall-restart"), "filed");
  nextCallReplies.stop();
  const afterNextCallQueue = new CallHoldQueue({ store: databaseCallHoldStore(), wallNow: () => now, changed() {}, player: fakePlayer });
  const afterNextCallReplies = new ReplyManager(f.registry, {
    now: () => now,
    callHolds: () => afterNextCallQueue,
    speakerUnavailable: () => null,
  });
  t.after(() => afterNextCallReplies.stop());
  assert.equal(state("r14-nextcall-restart"), "handled", "restart reconciles verified held completion even after callStarted deleted the held row");
  assert.equal(afterNextCallReplies.get("r14-nextcall-restart"), null);
  assert.equal(state("r14-nextcall-manual"), "filed", "manual Mark read before callStarted still keeps written Reply filed after restart");
  afterNextCallReplies.stop();

  // 8 (Round 14 Item 3): Rejecting initial voice_replies INSERT and restarting BEFORE the first
  // retry fires must still surface a content-free delivery-failure notice on restart (both when
  // operator_request_deliveries is writable AND during a DB-wide write outage).
  const preRetrySqlId = "r14-restart-before-retry-sql";
  const preRetryDbWideId = "r14-restart-before-retry-dbwide";
  for (const reqId of [preRetrySqlId, preRetryDbWideId]) {
    createPendingTurn({ noteKey: f.sessionId, id: reqId, text: "Status?", now: ++now, operatorTarget: { sessionId: f.sessionId, answerPolicy: "questions" } });
    const turn = claimNextPendingTurn(f.sessionId, now)!;
    retireDeliveredPendingTurnKey(reqId, turn.revision, now, null, f.sessionId, f.identity);
    openDb().prepare("UPDATE operator_request_deliveries SET channel = 'voice' WHERE request_id = ?").run(reqId);
  }
  const initFailTimers: Array<{ fn: () => void; ms: number; cleared: boolean }> = [];
  const initFailReplies = new ReplyManager(f.registry, {
    now: () => now,
    timers: {
      set(fn, ms) {
        const entry = { fn, ms, cleared: false };
        initFailTimers.push(entry);
        return entry;
      },
      clear(handle) { (handle as { cleared: boolean }).cleared = true; },
    },
    speakerUnavailable: () => null,
  });
  t.after(() => initFailReplies.stop());

  openDb().exec(`CREATE TEMP TRIGGER fail_r14_init_insert BEFORE INSERT ON voice_replies
    BEGIN SELECT RAISE(ABORT, 'disk full initial insert'); END;`);
  t.after(() => { try { openDb().exec("DROP TRIGGER IF EXISTS temp.fail_r14_init_insert"); } catch {} });
  initFailReplies.confirm(f.sessionId, preRetrySqlId, { recordId: "rec-r14-1", text: "SECRET_PRE_RETRY_SQL" }, "receipt", "Done.", null);

  openDb().exec(`CREATE TEMP TRIGGER fail_r14_init_diag BEFORE UPDATE ON operator_request_deliveries
    BEGIN SELECT RAISE(ABORT, 'db wide readonly'); END;`);
  t.after(() => { try { openDb().exec("DROP TRIGGER IF EXISTS temp.fail_r14_init_diag"); } catch {} });
  initFailReplies.confirm(f.sessionId, preRetryDbWideId, { recordId: "rec-r14-2", text: "SECRET_PRE_RETRY_DBWIDE" }, "receipt", "Done.", null);

  // Neither retry has fired yet, and no live notice has been published in-process yet.
  assert.equal(f.registry.voiceReplyDeliveryFailuresNow().some(item => item.id === preRetrySqlId), false);
  assert.equal(f.registry.voiceReplyDeliveryFailuresNow().some(item => item.id === preRetryDbWideId), false);

  // Drop triggers and restart BEFORE the first 2s retry fires!
  openDb().exec("DROP TRIGGER IF EXISTS temp.fail_r14_init_insert");
  openDb().exec("DROP TRIGGER IF EXISTS temp.fail_r14_init_diag");
  initFailReplies.stop();
  const afterInitFailReg = new Registry();
  const afterInitFailReplies = new ReplyManager(afterInitFailReg, { now: () => now, speakerUnavailable: () => null });
  t.after(() => afterInitFailReplies.stop());
  const restoredInitFailures = afterInitFailReg.voiceReplyDeliveryFailuresNow();
  assert.equal(restoredInitFailures.some(item => item.id === preRetrySqlId), true, "initial INSERT failure surfaces delivery failure notice after restart before first retry");
  assert.equal(restoredInitFailures.some(item => item.id === preRetryDbWideId), true, "db-wide initial save failure surfaces delivery failure notice via fence after restart before first retry");
  assert.ok(!JSON.stringify(restoredInitFailures).includes("SECRET_PRE_RETRY"), "restored failure notices stay content-free");
  assert.equal(afterInitFailReplies.dismissFailure(preRetrySqlId), true);
  assert.equal(afterInitFailReplies.dismissFailure(preRetryDbWideId), true);
});

test("held playback preserves durable completion across callStarted, Clear all, policy change, and restart when Reply clearance and sidecar writes fail", async t => {
  const f = await fixture(t);
  withFocusedInbox(t, true);
  setVoiceConfig({ spokenReplies: { replyFiling: "unspoken" } });
  t.after(() => setVoiceConfig({ spokenReplies: { replyFiling: "unspoken" } }));

  let now = f.clock.now;
  let sidecarAttempts = 0;
  const finishes: Array<(outcome: HeldPlaybackOutcome) => void> = [];
  const fakePlayer: HeldLinePlayer = {
    play(_line, done) {
      finishes.push(done);
      return null;
    },
    stop() {},
  };

  f.replies.stop();
  const queue = new CallHoldQueue({
    store: databaseCallHoldStore({
      heldCompletionFence: () => {
        sidecarAttempts++;
        return false;
      },
    }),
    wallNow: () => now,
    changed() {},
    player: fakePlayer,
  });
  const pendingTimers: Array<{ fn: () => void; ms: number; cleared: boolean }> = [];
  const replies = new ReplyManager(f.registry, {
    now: () => now,
    timers: {
      set(fn, ms) {
        const entry = { fn, ms, cleared: false };
        pendingTimers.push(entry);
        return entry;
      },
      clear(handle) { (handle as { cleared: boolean }).cleared = true; },
    },
    callHolds: () => queue,
    speakerUnavailable: () => null,
  });
  t.after(() => replies.stop());

  const holdOne = (reqId: string, text: string) => {
    createPendingTurn({ noteKey: f.sessionId, id: reqId, text: "Status?", now: ++now, operatorTarget: { sessionId: f.sessionId, answerPolicy: "questions" } });
    const turn = claimNextPendingTurn(f.sessionId, now)!;
    retireDeliveredPendingTurnKey(reqId, turn.revision, now, null, f.sessionId, f.identity);
    openDb().prepare("UPDATE operator_request_deliveries SET channel = 'voice' WHERE request_id = ?").run(reqId);
    replies.stage(f.sessionId, reqId, { takeaway: text, covers: true });
    const filing = replies.confirm(f.sessionId, reqId, { recordId: "rec-" + reqId, text }, "receipt", text, null)!;
    filing.wait();
    const speakerKey = (openDb().prepare("SELECT speaker_key FROM voice_replies WHERE request_id = ?").get(reqId) as { speaker_key: string }).speaker_key;
    const proof = filing.heldProof!("takeaway", { text, level: null }) ?? undefined;
    const held = queue.hold({
      speaker: speakerKey,
      name: "Finch",
      voiceId: "supertonic-3/F1",
      kind: "reply",
      text,
    }, proof);
    filing.held!(held.id, queue.hasProof(held.id));
    return held;
  };

  const retryFlipHold = holdOne("r17-retry-policy-flip", "Unit checks passed.");
  const playedHold = holdOne("r15-sidecar-fail-clear", "Release checks passed.");
  const hiddenRowHold = holdOne("r16-hidden-row-clear", "Smoke checks passed.");
  const manualHold = holdOne("r15-sidecar-fail-manual", "Docs checks passed.");
  const playedAfterFlipHold = holdOne("r17-played-after-flip", "Lint checks passed.");
  assert.equal(state("r17-retry-policy-flip"), "filed");
  assert.equal(state("r15-sidecar-fail-clear"), "filed");
  assert.equal(state("r16-hidden-row-clear"), "filed");
  assert.equal(state("r15-sidecar-fail-manual"), "filed");
  assert.equal(state("r17-played-after-flip"), "filed");

  // Manually mark manualHold read (must never clear its Reply).
  queue.markRead([manualHold.id]);

  // Fail BOTH the Reply clearance UPDATE AND the sidecar fence write during playback + callStarted.
  openDb().exec(`CREATE TEMP TRIGGER fail_r15_reply_clear BEFORE UPDATE ON voice_replies
    WHEN NEW.handled_by = 'held-playback'
    BEGIN SELECT RAISE(ABORT, 'disk busy on clearance'); END;`);
  t.after(() => { try { openDb().exec("DROP TRIGGER IF EXISTS temp.fail_r15_reply_clear"); } catch {} });

  // Verified playback whose in-process clearance retry fires AFTER the operator switches to Every reply.
  assert.equal(queue.play([retryFlipHold.id]), null);
  finishes.pop()!("finished");
  assert.equal(state("r17-retry-policy-flip"), "filed");
  const retryFlipTimer = pendingTimers.findLast(timer => !timer.cleared && timer.ms === 2_000)!;
  assert.ok(retryFlipTimer, "clearance retry scheduled for r17-retry-policy-flip");

  // Switch to Every reply AFTER verification: playing playedAfterFlipHold under Every reply must NOT
  // clear its Reply, while firing retryFlipTimer MUST still settle r17-retry-policy-flip.
  setVoiceConfig({ spokenReplies: { replyFiling: "always" } });
  openDb().exec("DROP TRIGGER IF EXISTS temp.fail_r15_reply_clear");
  assert.equal(queue.play([playedAfterFlipHold.id]), null);
  finishes.pop()!("finished");
  assert.equal(state("r17-played-after-flip"), "filed", "playback finished under Every reply must not clear its Reply");
  retryFlipTimer.cleared = true;
  now += retryFlipTimer.ms;
  retryFlipTimer.fn();
  assert.equal(state("r17-retry-policy-flip"), "handled", "in-process retry honors playback-time unspoken even after switching to Every reply");
  assert.equal(
    (openDb().prepare("SELECT handled_by FROM voice_replies WHERE request_id = 'r17-retry-policy-flip'").get() as { handled_by: string }).handled_by,
    "held-playback",
  );
  assert.equal(diagnosticFor("r17-retry-policy-flip"), "handled-held-playback");

  // Switch back to unspoken and re-install clearance failure for the callStarted + Clear all + restart cases.
  setVoiceConfig({ spokenReplies: { replyFiling: "unspoken" } });
  openDb().exec(`CREATE TEMP TRIGGER fail_r15_reply_clear BEFORE UPDATE ON voice_replies
    WHEN NEW.handled_by = 'held-playback'
    BEGIN SELECT RAISE(ABORT, 'disk busy on clearance'); END;`);

  // First verified playback: sidecar fails, app_config['voice.replyFence'].completedHeld stays writable.
  assert.equal(queue.play([playedHold.id]), null);
  finishes.pop()!("finished");
  assert.equal(state("r15-sidecar-fail-clear"), "filed", "clearance failure leaves Reply filed before retry");
  assert.ok(pendingTimers.some(timer => !timer.cleared && timer.ms === 2_000), "clearance retry scheduled");

  // Start another call BEFORE the clearance retry runs while the sidecar write fails.
  queue.callStarted();
  assert.ok(sidecarAttempts >= 1, "sidecar write was attempted and rejected");
  assert.equal(queue.list().lines.some(l => l.id === playedHold.id), false, "played audio leaves active held list");
  assert.equal(
    openDb().prepare("SELECT id FROM voice_call_holds WHERE id = ?").get(playedHold.id),
    undefined,
    "played audio row is purged once app_config preserves the content-free completion",
  );
  assert.equal(
    openDb().prepare("SELECT id FROM voice_call_holds WHERE id = ?").get(manualHold.id),
    undefined,
    "manually marked-read row is removed on callStarted",
  );
  assert.equal(
    (openDb().prepare("SELECT held_line_id FROM voice_replies WHERE request_id = 'r15-sidecar-fail-clear'").get() as { held_line_id: string | null }).held_line_id,
    playedHold.id,
    "Reply keeps exact held_line_id linkage until settlement",
  );

  // Second verified playback: ALSO block app_config during callStarted so the hidden SQLite held
  // row remains the only durable proof, then prove Clear all fails closed while app_config is
  // blocked and atomically migrates the hidden row before purging voice_call_holds once writable.
  openDb().exec(`CREATE TEMP TRIGGER fail_r16_app_config BEFORE INSERT ON app_config
    WHEN NEW.key = 'voice.replyFence'
    BEGIN SELECT RAISE(ABORT, 'app_config busy insert'); END;`);
  openDb().exec(`CREATE TEMP TRIGGER fail_r16_app_config_upd BEFORE UPDATE ON app_config
    WHEN NEW.key = 'voice.replyFence'
    BEGIN SELECT RAISE(ABORT, 'app_config busy update'); END;`);
  t.after(() => {
    try { openDb().exec("DROP TRIGGER IF EXISTS temp.fail_r16_app_config"); } catch {}
    try { openDb().exec("DROP TRIGGER IF EXISTS temp.fail_r16_app_config_upd"); } catch {}
  });

  assert.equal(queue.play([hiddenRowHold.id]), null);
  finishes.pop()!("finished");
  queue.callStarted();
  assert.equal(queue.list().lines.some(l => l.id === hiddenRowHold.id), false, "hidden played audio leaves active held list");
  assert.notEqual(
    (openDb().prepare("SELECT reply_playback_finished_at FROM voice_call_holds WHERE id = ?").get(hiddenRowHold.id) as { reply_playback_finished_at: number | null } | undefined)?.reply_playback_finished_at ?? null,
    null,
    "SQLite held row stays hidden in voice_call_holds when both app_config and sidecar fail",
  );
  // While both durable fences fail, Clear all fails closed instead of erasing the only proof.
  assert.equal(queue.clear(), false, "Clear all refuses to delete the last durable completion proof when all fence writes fail");
  assert.notEqual(openDb().prepare("SELECT id FROM voice_call_holds WHERE id = ?").get(hiddenRowHold.id), undefined);

  // Recover app_config (keep Reply clearance AND sidecar failing) and run Clear all before restart.
  openDb().exec("DROP TRIGGER IF EXISTS temp.fail_r16_app_config");
  openDb().exec("DROP TRIGGER IF EXISTS temp.fail_r16_app_config_upd");
  assert.equal(queue.clear(), true, "Clear all succeeds once app_config can preserve pending completion");
  assert.equal(
    (openDb().prepare("SELECT COUNT(*) AS n FROM voice_call_holds").get() as { n: number }).n,
    0,
    "Clear all purges every held audio row from voice_call_holds",
  );
  assert.equal(
    (openDb().prepare("SELECT held_line_id FROM voice_replies WHERE request_id = 'r15-sidecar-fail-clear'").get() as { held_line_id: string | null }).held_line_id,
    playedHold.id,
  );
  assert.equal(
    (openDb().prepare("SELECT held_line_id FROM voice_replies WHERE request_id = 'r16-hidden-row-clear'").get() as { held_line_id: string | null }).held_line_id,
    hiddenRowHold.id,
  );

  // Switch filing preference to Every reply AFTER verified playback and BEFORE restart recovery.
  setVoiceConfig({ spokenReplies: { replyFiling: "always" } });

  // Recover SQLite Reply writes and restart BEFORE any clearance retry fires.
  openDb().exec("DROP TRIGGER IF EXISTS temp.fail_r15_reply_clear");
  replies.stop();

  const restartedQueue = new CallHoldQueue({
    store: databaseCallHoldStore(),
    wallNow: () => now,
    changed() {},
    player: fakePlayer,
  });
  const restartedReplies = new ReplyManager(f.registry, {
    now: () => now,
    callHolds: () => restartedQueue,
    speakerUnavailable: () => null,
  });
  t.after(() => restartedReplies.stop());

  assert.equal(state("r15-sidecar-fail-clear"), "handled", "exact Reply clears on startup after callStarted + Clear all even under Every reply");
  assert.equal(
    (openDb().prepare("SELECT handled_by FROM voice_replies WHERE request_id = 'r15-sidecar-fail-clear'").get() as { handled_by: string }).handled_by,
    "held-playback",
  );
  assert.equal(diagnosticFor("r15-sidecar-fail-clear"), "handled-held-playback");
  assert.equal(restartedReplies.get("r15-sidecar-fail-clear"), null, "no unread duplicate remains for playedHold");

  assert.equal(state("r16-hidden-row-clear"), "handled", "hidden-row Reply clears on startup after Clear all migrated its proof even under Every reply");
  assert.equal(
    (openDb().prepare("SELECT handled_by FROM voice_replies WHERE request_id = 'r16-hidden-row-clear'").get() as { handled_by: string }).handled_by,
    "held-playback",
  );
  assert.equal(diagnosticFor("r16-hidden-row-clear"), "handled-held-playback");
  assert.equal(restartedReplies.get("r16-hidden-row-clear"), null, "no unread duplicate remains for hiddenRowHold");

  assert.equal(state("r15-sidecar-fail-manual"), "filed", "manual Mark read sibling still leaves written Reply filed");
  assert.equal(state("r17-played-after-flip"), "filed", "line played under Every reply stays filed across restart");
  assert.deepEqual(restartedQueue.detachedVerifiedCompletions(), [], "settled completions are pruned from durable fence");
});

test("filing failure notice survives restart in Inbox snapshot when SQLite rejects both filing and notice persistence", async t => {
  const f = await fixture(t);
  withFocusedInbox(t, true);
  setVoiceConfig({ spokenReplies: { replyFiling: "unspoken" } });
  t.after(() => setVoiceConfig({ spokenReplies: { replyFiling: "unspoken" } }));

  const reqId = "r18-filing-and-notice-fail";
  request(f, reqId, {
    takeaway: "All green.",
    covers: true,
    written: "All green. SECRET_FILING_FAILURE_TEXT must never appear in notices.",
  });
  const job = f.jobs.at(-1)!;
  assert.equal(state(reqId), "awaiting-outcome", "initial confirm INSERT succeeded");

  // Block BOTH Reply filing UPDATE and operator_request_deliveries notice persistence.
  openDb().exec(`CREATE TEMP TRIGGER fail_r18_filing BEFORE UPDATE ON voice_replies
    WHEN NEW.state = 'filed'
    BEGIN SELECT RAISE(ABORT, 'disk busy filing'); END;`);
  openDb().exec(`CREATE TEMP TRIGGER fail_r18_notice BEFORE UPDATE ON operator_request_deliveries
    WHEN NEW.reply_outcome = 'storage-failed'
    BEGIN SELECT RAISE(ABORT, 'disk busy notice'); END;`);
  t.after(() => {
    try { openDb().exec("DROP TRIGGER IF EXISTS temp.fail_r18_filing"); } catch {}
    try { openDb().exec("DROP TRIGGER IF EXISTS temp.fail_r18_notice"); } catch {}
  });

  // Trigger filing failure (interrupted playback) and exhaust bounded filing retries.
  assert.equal(play(job, "stopped"), "All green. More is in your inbox.");
  for (let i = 0; i < 4; i++) {
    const retry = f.timers.findLast(timer => !timer.cleared && timer.ms >= 2_000 && timer.ms <= 10_000);
    if (!retry) break;
    retry.cleared = true;
    f.clock.now += retry.ms;
    retry.fn();
  }
  assert.equal(state(reqId), "awaiting-outcome", "Reply remained unfiled after retry exhaustion");
  assert.equal(diagnosticFor(reqId), null, "SQLite rejected the storage-failed notice write");
  assert.equal(
    f.registry.snapshot().voiceReplyDeliveryFailures?.some(item => item.id === reqId),
    true,
    "live Inbox snapshot surfaces failure notice after retry exhaustion",
  );
  // Confirm an in-process notice-persistence retry was scheduled, then restart BEFORE it runs
  // while BOTH filing and notice persistence are still blocked.
  assert.ok(f.timers.some(timer => !timer.cleared && timer.ms === 5_000), "notice-persistence retry is still pending");
  f.replies.stop();

  const restartedTimers: Array<{ fn: () => void; ms: number; cleared: boolean }> = [];
  const restartedReg = new Registry();
  const restartedReplies = new ReplyManager(restartedReg, {
    now: () => f.clock.now,
    timers: {
      set(fn, ms) {
        const entry = { fn, ms, cleared: false };
        restartedTimers.push(entry);
        return entry;
      },
      clear(handle) { (handle as { cleared: boolean }).cleared = true; },
    },
    speakerUnavailable: () => null,
  });
  t.after(() => restartedReplies.stop());

  const restartedSnapshotFailures = restartedReg.snapshot().voiceReplyDeliveryFailures ?? [];
  const restored = restartedSnapshotFailures.find(item => item.id === reqId);
  assert.ok(restored, "restarted daemon Inbox snapshot restores the filing failure notice from the content-free fallback");
  assert.equal(restored.reason, "storage-failed");
  assert.equal(restored.sessionId, f.sessionId);
  assert.equal(restored.authorName, "Finch");
  assert.ok(!JSON.stringify(restartedSnapshotFailures).includes("SECRET_FILING_FAILURE_TEXT"), "restored failure notice stays content-free");
  assert.equal(state(reqId), "awaiting-outcome", "Reply is still unfiled while filing trigger stays active");

  // Fail reading AND fail updating the fallback file during dismissal while no SQLite notice row
  // exists: dismissFailure must throw (route returns retryable 503) and keep the notice visible.
  const dbRows = openDb().prepare("PRAGMA database_list").all() as Array<{ name: string; file: string }>;
  const fenceDir = dirname(dbRows.find(row => row.name === "main")!.file);
  const fenceFile = join(fenceDir, "voice-reply-fence.json");
  t.after(() => {
    try { chmodSync(fenceDir, 0o700); } catch {}
    try { chmodSync(fenceFile, 0o600); } catch {}
  });
  chmodSync(fenceFile, 0o000);
  try {
    assert.throws(
      () => restartedReplies.dismissFailure(reqId),
      /Could not persist delivery failure dismissal/u,
      "unreadable fallback file rejects dismissal instead of treating it as absent",
    );
    assert.equal(
      restartedReg.snapshot().voiceReplyDeliveryFailures?.some(item => item.id === reqId) ?? false,
      true,
      "notice remains visible in Inbox snapshot when fallback file cannot be read",
    );
    // While the fallback file is unreadable (even though its directory allows replacement),
    // attempting a second fallback write must refuse to overwrite the file and erase reqId.
    assert.equal(
      recordPendingSaveFailureFence({
        requestId: "r21-second-failure-while-unreadable",
        sessionId: f.sessionId,
        authorName: "Finch",
        failedAt: f.clock.now,
      }),
      false,
      "fallback write refuses to clobber an unreadable existing fallback file",
    );
  } finally {
    chmodSync(fenceFile, 0o600);
  }

  // Verify the first notice still survives a restart after the failed second write and restored read access.
  restartedReplies.stop();
  const afterUnreadableReg = new Registry();
  const afterUnreadableReplies = new ReplyManager(afterUnreadableReg, {
    now: () => f.clock.now,
    timers: {
      set(fn, ms) {
        const entry = { fn, ms, cleared: false };
        restartedTimers.push(entry);
        return entry;
      },
      clear(handle) { (handle as { cleared: boolean }).cleared = true; },
    },
    speakerUnavailable: () => null,
  });
  t.after(() => afterUnreadableReplies.stop());
  assert.equal(
    afterUnreadableReg.snapshot().voiceReplyDeliveryFailures?.some(item => item.id === reqId) ?? false,
    true,
    "first notice survives restart after a later fallback write attempted while the file was unreadable",
  );

  chmodSync(fenceDir, 0o500);
  try {
    assert.throws(
      () => afterUnreadableReplies.dismissFailure(reqId),
      /Could not persist delivery failure dismissal/u,
      "failed fallback update rejects dismissal instead of reporting false success",
    );
    assert.equal(
      afterUnreadableReg.snapshot().voiceReplyDeliveryFailures?.some(item => item.id === reqId) ?? false,
      true,
      "notice remains visible in Inbox snapshot when fallback dismissal fails",
    );
  } finally {
    chmodSync(fenceDir, 0o700);
  }

  // Once the fallback file is writable again (while SQLite notice writes are still blocked),
  // retrying dismissal succeeds and keeps the notice gone across another restart.
  assert.equal(afterUnreadableReplies.dismissFailure(reqId), true, "retried fallback dismissal succeeds");
  assert.equal(
    afterUnreadableReg.snapshot().voiceReplyDeliveryFailures?.some(item => item.id === reqId) ?? false,
    false,
    "successful dismissal removes the notice from the live Inbox snapshot",
  );
  afterUnreadableReplies.stop();

  const afterDismissTimers: Array<{ fn: () => void; ms: number; cleared: boolean }> = [];
  const afterDismissReg = new Registry();
  const afterDismissReplies = new ReplyManager(afterDismissReg, {
    now: () => f.clock.now,
    timers: {
      set(fn, ms) {
        const entry = { fn, ms, cleared: false };
        afterDismissTimers.push(entry);
        return entry;
      },
      clear(handle) { (handle as { cleared: boolean }).cleared = true; },
    },
    speakerUnavailable: () => null,
  });
  t.after(() => afterDismissReplies.stop());
  assert.equal(
    afterDismissReg.snapshot().voiceReplyDeliveryFailures?.some(item => item.id === reqId) ?? false,
    false,
    "durably dismissed fallback notice stays gone after another restart",
  );

  // Once SQLite writes recover, startup's scheduled filing retry still files the Reply cleanly.
  openDb().exec("DROP TRIGGER IF EXISTS temp.fail_r18_filing");
  openDb().exec("DROP TRIGGER IF EXISTS temp.fail_r18_notice");
  const recoveryTimer = afterDismissTimers.find(timer => !timer.cleared && timer.ms === 2_000);
  assert.ok(recoveryTimer, "restarted daemon scheduled startup filing retry");
  recoveryTimer.cleared = true;
  f.clock.now += recoveryTimer.ms;
  recoveryTimer.fn();

  assert.equal(state(reqId), "filed", "Reply files cleanly once SQLite recovers");
  assert.equal(
    afterDismissReg.snapshot().voiceReplyDeliveryFailures?.some(item => item.id === reqId) ?? false,
    false,
    "recovered filing leaves no delivery failure notice in the Inbox snapshot",
  );
});

test("conversation final path strips validated <spoken> block for coverage: complete speech suppresses and written-only caveat files", async t => {
  const f = await fixture(t);
  withFocusedInbox(t, true);
  applyFeatureFlagIntent({ kind: "flag", id: "voice-conversation", enabled: true });
  t.after(() => applyFeatureFlagIntent({ kind: "flag", id: "voice-conversation", enabled: false }));

  let hostUs = 100;
  const convJobs: Array<import("../src/server/voice/speech.ts").AnnouncementJob> = [];
  const call: VoiceConversationCoordinator = new VoiceConversationCoordinator({
    registry: f.registry,
    state: (): import("../src/shared/voice.ts").VoiceState => ({
      ...voiceStateOff(),
      mode: "waiting-for-key",
      roster: [{
        key: "task:" + f.sessionId,
        name: "Finch",
        sessionId: f.sessionId,
        taskId: f.sessionId,
        role: "test",
        agent: "claude",
        kind: "session",
        colorId: null,
        state: "running",
      }],
      conversation: call.projection(null),
    }),
    listener: () => "mic-1",
    hostNowUs: () => ++hostUs,
    operatorName: () => "Jordan",
    unavailable: () => null,
    publish() {},
    retract() {},
    speech: () => ({
      open: ((_purpose: string, _words: string, _card: null, job: import("../src/server/voice/speech.ts").AnnouncementJob) => {
        convJobs.push(job);
        return { id: `conv-job-${convJobs.length}` };
      }) as import("../src/server/voice/speech.ts").VoiceSpeechManager["open"],
      stopAll() {},
    }),
    submit(turn, queued) {
      const reqId = turn.utterance.id;
      createPendingTurn({
        noteKey: f.sessionId,
        id: reqId,
        text: turn.utterance.text,
        now: ++f.clock.now,
        operatorTarget: { sessionId: f.sessionId, answerPolicy: "conversation" },
      });
      const claimed = claimNextPendingTurn(f.sessionId, f.clock.now)!;
      retireDeliveredPendingTurnKey(reqId, claimed.revision, f.clock.now, null, f.sessionId, f.identity);
      openDb().prepare("UPDATE operator_request_deliveries SET channel = 'voice' WHERE request_id = ?").run(reqId);
      queued(reqId);
      return "accepted";
    },
  });
  t.after(() => call.dispose());
  call.availability(true);
  assert.equal(call.change({ action: "start", generation: call.epoch, sessionId: f.sessionId }), null);

  const driveConversationFinal = (reqId: string, writtenBody: string, spoken: string) => {
    const startIdx = convJobs.length;
    const result = call.input.complete(
      ++hostUs,
      hostUs,
      VoiceUtteranceSchema.parse({ id: reqId, text: "Did the checks pass?", backend: "sherpa-onnx", capturedAt: 20 }),
      "mic-1",
      call.epoch,
      call.current,
    );
    assert.ok(result && call.accept(result, null));
    assert.match(call.guidance(f.sessionId, reqId) ?? "", /Set covers to true on spoken_reply/u);
    const fullText = `${writtenBody}\n\n<spoken>${spoken}</spoken>`;
    const receipt = stageWrittenReply(f.sessionId, f.identity, {
      requestId: reqId,
      kind: "information",
      final: true,
      writtenAnswer: fullText,
      takeaway: spoken,
      covers: true,
    }, null, null, call)?.receipt;
    assert.ok(receipt);
    f.replies.stage(f.sessionId, reqId, { takeaway: spoken, covers: true });
    const native = toMessage({
      type: "assistant",
      uuid: reqId + "-final",
      message: { role: "assistant", content: fullText + "\n\n[mission-control:final receipt=" + receipt + "]", stop_reason: "end_turn" },
    })!;
    assert.equal(bindWrittenReply(f.identity, native), reqId);
    admitWrittenAnswer(f.registry, f.sessionId, reqId, "receipt", { recordId: reqId + "-final", text: fullText }, f.replies, () => call);
    const job = convJobs.slice(startIdx).at(-1);
    assert.ok(job, "conversation final admitted a spoken job");
    assert.equal(job.render(), spoken);
    job.handedOff?.();
    job.settled?.("finished");
  };

  // Complete conversation final suppresses Reply under unspoken.
  driveConversationFinal("conv-complete", "All checks passed on the branch.", "All checks passed on the branch.");
  assert.equal(state("conv-complete"), undefined);
  assert.equal(diagnosticFor("conv-complete"), "playback-finished");

  // Identical spoken block with a written-only caveat files with incomplete-coverage.
  driveConversationFinal(
    "conv-caveat",
    "All checks passed on the branch, except the voice spec was skipped.",
    "All checks passed on the branch.",
  );
  assert.equal(state("conv-caveat"), "filed");
  assert.equal(f.replies.get("conv-caveat")?.deliveryReason, "incomplete-coverage");
});

test("ReplyCard renders safe delivery reason under focused-inbox only, and reportDrafts preserves vanished reply drafts without retargeting another reply", () => {
  clearAllPreservedReplyDrafts();
  const reply: VoiceReplyItem = {
    id: "r-reason",
    sessionId: "sdk:finch",
    taskId: null,
    repository: null,
    author: { key: "session:sdk:finch", name: "Finch", residentProfileId: null },
    voiceId: "supertonic-3/F1",
    channel: "voice",
    text: "CI passed on the branch.",
    truncated: false,
    playable: true,
    filedAt: Date.now(),
    followUpTaskId: null,
    conversationKey: "conv:abc",
    deliveryReason: "held-during-call",
  };
  const controls: InboxReplyControls = {
    targetFor: () => ({ kind: "live", sessionId: "sdk:finch" }),
    onReply: async () => null,
    onFollowUp: async () => null,
    onMarkRead: async () => null,
    onPlay: async () => null,
    onMute: async () => null,
    playing: () => null,
    voiceRevision: 0,
    playUnavailable: async () => null,
  };
  const flagsOff: FeatureFlagsConfig = { ...FEATURE_FLAGS_DEFAULTS, overrides: { [FOCUSED_INBOX_FLAG_ID]: false } };
  const flagsOn: FeatureFlagsConfig = { ...FEATURE_FLAGS_DEFAULTS, overrides: { [FOCUSED_INBOX_FLAG_ID]: true } };

  const htmlOff = renderToStaticMarkup(createElement(FeatureFlagsContext.Provider, { value: flagsOff }, createElement(ReplyCard, { reply, controls })));
  const htmlOn = renderToStaticMarkup(createElement(FeatureFlagsContext.Provider, { value: flagsOn }, createElement(ReplyCard, { reply, controls })));
  assert.doesNotMatch(htmlOff, /Held during a call/u);
  assert.match(htmlOn, new RegExp(REPLY_DELIVERY_REASON_LABELS["held-during-call"].replace(".", "\\."), "u"));

  // Active draft on reply-1 is preserved separately when reply-1 vanishes via held-playback,
  // leaving reply-2's draft completely untouched.
  rememberReplyDraftSource({ replyId: "r-1", sessionId: "sdk:finch", authorName: "Finch", title: "CI status" });
  setReportDraft(replyDraftKey({ id: "r-1" }), "Please rerun the voice test.");
  setReportDraft(replyDraftKey({ id: "r-2" }), "Unrelated draft.");
  assert.equal(preserveReplyDraftIfActive("r-1", "held-playback"), true);
  assert.equal(reportDraft(replyDraftKey({ id: "r-1" })), "");
  assert.equal(reportDraft(replyDraftKey({ id: "r-2" })), "Unrelated draft.");
  assert.equal(hasPreservedReplyDraft("r-1"), true);
  dismissPreservedReplyDraft("r-1");
  assert.equal(hasPreservedReplyDraft("r-1"), false);

  // Accepted send clears its own draft and creates no preserved draft when removal follows.
  rememberReplyDraftSource({ replyId: "r-sent", sessionId: "sdk:finch", authorName: "Finch", title: "CI" });
  setReportDraft(replyDraftKey({ id: "r-sent" }), "Thanks!");
  clearReportDraft(replyDraftKey({ id: "r-sent" }), "Thanks!");
  assert.equal(preserveReplyDraftIfActive("r-sent", "reply"), false);
  assert.equal(hasPreservedReplyDraft("r-sent"), false);

  // Racing SSE removal arriving BEFORE the accepted send's HTTP response resolves must still clear
  // the preserved draft once clearReportDraft runs with the sent text, while preserving different words.
  rememberReplyDraftSource({ replyId: "r-sent-race", sessionId: "sdk:finch", authorName: "Finch", title: "CI" });
  setReportDraft(replyDraftKey({ id: "r-sent-race" }), "Ship it now.");
  assert.equal(preserveReplyDraftIfActive("r-sent-race", "reply"), true);
  assert.equal(hasPreservedReplyDraft("r-sent-race"), true);
  clearReportDraft(replyDraftKey({ id: "r-sent-race" }), "Different dictated words.");
  assert.equal(hasPreservedReplyDraft("r-sent-race"), true, "different sent text must keep the unsent typed draft preserved");
  clearReportDraft(replyDraftKey({ id: "r-sent-race" }), "Ship it now.");
  assert.equal(hasPreservedReplyDraft("r-sent-race"), false, "accepted send clears a matching draft preserved by a racing SSE removal");
  // Reconnect replacement snapshot omitting one drafted Reply preserves its exact draft while
  // keeping the surviving Reply's own active draft untouched.
  rememberReplyDraftSource({ replyId: "r-missing", sessionId: "sdk:finch", authorName: "Finch", title: "Missing after reconnect" });
  rememberReplyDraftSource({ replyId: "r-surviving", sessionId: "sdk:finch", authorName: "Finch", title: "Surviving reply" });
  setReportDraft(replyDraftKey({ id: "r-missing" }), "Keep this draft across reconnect.");
  setReportDraft(replyDraftKey({ id: "r-surviving" }), "Still active on surviving reply.");
  reconcilePreservedReplyDrafts(new Set(["r-surviving"]));
  assert.equal(reportDraft(replyDraftKey({ id: "r-missing" })), "");
  assert.equal(reportDraft(replyDraftKey({ id: "r-surviving" })), "Still active on surviving reply.");
  assert.equal(hasPreservedReplyDraft("r-missing"), true);
  assert.equal(hasPreservedReplyDraft("r-surviving"), false);
  const SavedList = () => createElement("div", null, usePreservedReplyDrafts().map(d => `${d.replyId}:${d.text}`).join("|"));
  assert.match(renderToStaticMarkup(createElement(SavedList)), /r-missing:Keep this draft across reconnect\./u);
  dismissPreservedReplyDraft("r-missing");
  clearReportDraft(replyDraftKey({ id: "r-surviving" }));
  clearReportDraft(replyDraftKey({ id: "r-2" }));

  // Feature-toggle round-trip (voice-inbox-replies off -> voice_reply_remove('disabled') ->
  // voice-inbox-replies back on -> voice_reply_upsert or reconnect snapshot) reattaches the live
  // draft back to its Reply composer without detaching it into Saved reply drafts.
  rememberReplyDraftSource({ replyId: "r-toggle", sessionId: "sdk:finch", authorName: "Finch", title: "Toggle test" });
  setReportDraft(replyDraftKey({ id: "r-toggle" }), "Keep attached across flag toggle.");
  assert.equal(preserveReplyDraftIfActive("r-toggle", "disabled"), true);
  assert.equal(reportDraft(replyDraftKey({ id: "r-toggle" })), "");
  assert.equal(hasPreservedReplyDraft("r-toggle"), true);
  assert.equal(restorePreservedReplyDraftIfReturned("r-toggle"), true);
  assert.equal(reportDraft(replyDraftKey({ id: "r-toggle" })), "Keep attached across flag toggle.");
  assert.equal(hasPreservedReplyDraft("r-toggle"), false);

  // Reconnect snapshot bringing a disabled Reply back live also reattaches its preserved draft,
  // while never overwriting newer words typed in the composer.
  assert.equal(preserveReplyDraftIfActive("r-toggle", "disabled"), true);
  assert.equal(hasPreservedReplyDraft("r-toggle"), true);
  reconcilePreservedReplyDrafts(new Set(["r-toggle"]));
  assert.equal(reportDraft(replyDraftKey({ id: "r-toggle" })), "Keep attached across flag toggle.");
  assert.equal(hasPreservedReplyDraft("r-toggle"), false);

  assert.equal(preserveReplyDraftIfActive("r-toggle", "disabled"), true);
  setReportDraft(replyDraftKey({ id: "r-toggle" }), "Newer draft words.");
  assert.equal(restorePreservedReplyDraftIfReturned("r-toggle"), false);
  assert.equal(reportDraft(replyDraftKey({ id: "r-toggle" })), "Newer draft words.");
  dismissPreservedReplyDraft("r-toggle");
  clearReportDraft(replyDraftKey({ id: "r-toggle" }));
});

test("unreadable rollback sidecar withholds proofs while keeping audio playable, toggle fence advances past sidecar epoch and surfaces unexpected SQL errors, and held-playback retries transient readRow failures", async t => {
  withFocusedInbox(t, true);
  let now = 20_000_000;
  const f = await fixture(t, { replyFiling: "unspoken" });
  f.replies.stop();
  const finishes: Array<(outcome: HeldPlaybackOutcome) => void> = [];
  const fakePlayer: HeldLinePlayer = {
    play(_line, done) { finishes.push(done); return null; },
    stop() {},
  };

  // 1. Toggle-off fence advances strictly past a sidecar-only rollback epoch, and malformed proofEpoch rejects as error.
  const fencePath = join(dirname(openDb().location()!), "voice-reply-fence.json");
  assert.equal(writeProofEpochFence(42), true);
  assert.deepEqual(readProofEpochFenceStrict(), { kind: "ok", epoch: 42 });
  const savedFenceJson = readFileSync(fencePath, "utf8");
  writeFileSync(fencePath, "{\"proofEpoch\":\"8\"}\n", "utf8");
  assert.deepEqual(readProofEpochFenceStrict(), { kind: "error" });
  writeFileSync(fencePath, savedFenceJson, "utf8");
  assert.deepEqual(readProofEpochFenceStrict(), { kind: "ok", epoch: 42 });
  applyFeatureFlagIntent({ kind: "flag", id: FOCUSED_INBOX_FLAG_ID, enabled: false });
  const afterToggleFence = getAppConfig(APP_CONFIG_ENTRIES.voiceReplyFence);
  assert.ok(afterToggleFence && afterToggleFence.proofEpoch > 42, `expected toggle fence epoch > 42, got ${afterToggleFence?.proofEpoch}`);
  applyFeatureFlagIntent({ kind: "flag", id: FOCUSED_INBOX_FLAG_ID, enabled: true });

  // 2. Unexpected SQL errors (not 'no such table') during toggle-off abort the flag transaction
  // instead of committing an incomplete disable fence.
  openDb().exec("CREATE TEMP VIEW voice_call_hold_state AS SELECT 1 AS wrong_col");
  t.after(() => { try { openDb().exec("DROP VIEW IF EXISTS temp.voice_call_hold_state"); } catch {} });
  assert.throws(
    () => applyFeatureFlagIntent({ kind: "flag", id: FOCUSED_INBOX_FLAG_ID, enabled: false }),
    /no such column/i,
  );
  openDb().exec("DROP VIEW IF EXISTS temp.voice_call_hold_state");

  const confirmAndHold = (reqId: string, text: string, queue: CallHoldQueue, manager: ReplyManager) => {
    createPendingTurn({ noteKey: f.sessionId, id: reqId, text: "Status?", now: ++now, operatorTarget: { sessionId: f.sessionId, answerPolicy: "questions" } });
    const turn = claimNextPendingTurn(f.sessionId, now)!;
    retireDeliveredPendingTurnKey(reqId, turn.revision, now, null, f.sessionId, f.identity);
    openDb().prepare("UPDATE operator_request_deliveries SET channel = 'voice' WHERE request_id = ?").run(reqId);
    manager.stage(f.sessionId, reqId, { takeaway: text, covers: true });
    const filing = manager.confirm(f.sessionId, reqId, { recordId: "rec-" + reqId, text }, "receipt", text, null)!;
    filing.wait();
    const speakerKey = (openDb().prepare("SELECT speaker_key FROM voice_replies WHERE request_id = ?").get(reqId) as { speaker_key: string }).speaker_key;
    const proof = filing.heldProof!("takeaway", { text, level: null }) ?? undefined;
    const held = queue.hold({
      speaker: speakerKey,
      name: "Finch",
      voiceId: "supertonic-3/F1",
      kind: "reply",
      text,
    }, proof);
    filing.held!(held.id, queue.hasProof(held.id));
    return held;
  };

  // 3. Unreadable rollback sidecar on reload keeps held audio playable while withholding proofs.
  const queueSetup = new CallHoldQueue({ store: databaseCallHoldStore(), wallNow: () => now, changed() {}, player: fakePlayer });
  const repliesSetup = new ReplyManager(f.registry, { now: () => now, callHolds: () => queueSetup, speakerUnavailable: () => null });
  t.after(() => repliesSetup.stop());

  const reqUnreadable = "r-sidecar-unreadable";
  queueSetup.callStarted();
  const heldLineA = confirmAndHold(reqUnreadable, "Deploy verified cleanly.", queueSetup, repliesSetup);
  queueSetup.callEnded();
  assert.equal(state(reqUnreadable), "filed");
  assert.equal(queueSetup.hasProof(heldLineA.id), true);
  repliesSetup.stop();

  chmodSync(fencePath, 0o000);
  t.after(() => { try { chmodSync(fencePath, 0o600); } catch {} });
  assert.deepEqual(readProofEpochFenceStrict(), { kind: "error" });
  // Toggling Focused Inbox off while the rollback sidecar is unreadable aborts instead of
  // committing an epoch derived from an unknown sidecar value.
  assert.throws(
    () => applyFeatureFlagIntent({ kind: "flag", id: FOCUSED_INBOX_FLAG_ID, enabled: false }),
    /rollback fence sidecar/i,
  );

  const queueBlocked = new CallHoldQueue({ store: databaseCallHoldStore(), wallNow: () => now, changed() {}, player: fakePlayer });
  const repliesBlocked = new ReplyManager(f.registry, { now: () => now, callHolds: () => queueBlocked, speakerUnavailable: () => null });
  t.after(() => repliesBlocked.stop());
  assert.equal(queueBlocked.list().lines.some(line => line.id === heldLineA.id), true, "held audio stays listed and playable");
  assert.equal(queueBlocked.proofDisabled, true, "unreadable sidecar disables proof use");
  assert.equal(queueBlocked.hasProof(heldLineA.id), false, "proofs are withheld while sidecar is unreadable");
  assert.equal(queueBlocked.play([heldLineA.id]), null);
  finishes.pop()!("finished");
  assert.equal(state(reqUnreadable), "filed", "playback while sidecar is unreadable must not clear the written Reply");
  repliesBlocked.stop();
  chmodSync(fencePath, 0o600);

  // 4. Transient readRow failure during held-playback settlement schedules a bounded retry that
  // clears the exact matching Reply once reads recover.
  const timers: Array<{ fn: () => void; ms: number; cleared: boolean }> = [];
  const queueRetry = new CallHoldQueue({ store: databaseCallHoldStore(), wallNow: () => now, changed() {}, player: fakePlayer });
  const repliesRetry = new ReplyManager(f.registry, {
    now: () => now,
    timers: {
      set(fn, ms) {
        const entry = { fn, ms, cleared: false };
        timers.push(entry);
        return entry;
      },
      clear(handle) { (handle as { cleared: boolean }).cleared = true; },
    },
    callHolds: () => queueRetry,
    speakerUnavailable: () => null,
  });
  t.after(() => repliesRetry.stop());

  const reqReadErr = "r-held-read-retry";
  queueRetry.callStarted();
  const heldLineB = confirmAndHold(reqReadErr, "All checks passed cleanly.", queueRetry, repliesRetry);
  queueRetry.callEnded();
  assert.equal(state(reqReadErr), "filed");

  // Shadow voice_replies with a failing view so readRow throws during handleHeldPlayback.
  openDb().exec("CREATE TEMP VIEW voice_replies AS SELECT 1 AS wrong_col");
  t.after(() => { try { openDb().exec("DROP VIEW IF EXISTS temp.voice_replies"); } catch {} });
  assert.equal(queueRetry.play([heldLineB.id]), null);
  finishes.pop()!("finished");

  // Restore reads: the row is still filed until the scheduled retry runs, then clears cleanly.
  openDb().exec("DROP VIEW IF EXISTS temp.voice_replies");
  assert.equal(state(reqReadErr), "filed");
  const pendingTimers = timers.filter(entry => !entry.cleared);
  assert.ok(pendingTimers.length > 0, "transient readRow failure must schedule a held-playback settlement retry");
  for (const entry of pendingTimers) entry.fn();
  assert.equal(state(reqReadErr), "handled", "scheduled retry clears the matching Reply once reads recover");
  assert.equal(diagnosticFor(reqReadErr), "handled-held-playback");
});
