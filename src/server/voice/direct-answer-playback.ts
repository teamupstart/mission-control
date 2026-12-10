import { DIRECT_ANSWER_FALLBACK } from "@shared/voice-direct-answers.ts";
import type { HeldLineKind } from "@shared/voice-call-holds.ts";
import { VOICE_FLAG, type VoiceConfig } from "@shared/voice.ts";
import { ANNOUNCEMENT_FRESH_MS, announcementKey, VOICE_SPOKEN_REPLIES_FLAG } from "@shared/voice-announcements.ts";
import type { Registry } from "../registry.ts";
import { featureEnabled } from "../feature-flags/index.ts";
import { resolveSpeaker } from "./announcements.ts";
import { getVoiceConfig } from "./config.ts";
import { spokenFinalEligibility } from "./direct-answer-policy.ts";
import { recordWorkStart, takeWrittenAnswerLine, verifiedAnswerDelivery, workStartCurrent, workStartHandoffReady, type WrittenFinal, type WrittenFinalEvidence } from "./direct-answer-records.ts";
import { speakerStore } from "./speakers.ts";
import { voiceStateStore } from "./state.ts";

function enqueue(registry: Registry, sessionId: string, requestId: string,
  row: { resident_run_id: string | null; caller_identity: string }, at: number,
  event: "start" | "final", kind: HeldLineKind, currentLine: (settings: VoiceConfig["spokenReplies"]) => string | null,
  refreshPolicy?: () => void) {
  const speaker = resolveSpeaker(registry, speakerStore, { sessionId });
  const valid = (alreadyDelivered = false) => {
    const config = getVoiceConfig();
    return featureEnabled(VOICE_FLAG) && featureEnabled(VOICE_SPOKEN_REPLIES_FLAG)
      && config.speech.playback && !config.muted && currentLine(config.spokenReplies) !== null
      && (!row.resident_run_id || registry.listResidentRuns().some(run => run.id === row.resident_run_id))
      && registry.operatorReplyIdentity(sessionId) === row.caller_identity
      && (event !== "start" || workStartCurrent(requestId, alreadyDelivered))
      && Date.now() - at < ANNOUNCEMENT_FRESH_MS && !speakerStore.muted(speaker.sourceKey)
      && voiceStateStore.speakerUnavailable(speaker.voiceId, undefined, true) === null;
  };
  refreshPolicy?.();
  if (!valid()) return;
  voiceStateStore.speech.open("announcement", "", null, {
    eventKey: announcementKey[event](speaker.sourceKey, requestId),
    checkHandoff: event === "start" ? () => {
      const session = registry.getSession(sessionId);
      return !!session && workStartHandoffReady(session, row.caller_identity, requestId);
    } : undefined,
    priority: event === "start" ? "background" : "interactive",
    voice: { engine: "neural", id: speaker.voiceId }, speaker: speaker.sourceKey, speakerName: speaker.name, kind: () => kind,
    refreshPolicy, valid, render: () => currentLine(getVoiceConfig().spokenReplies) ?? "",
  });
}

export function admitWorkStart(registry: Registry, sessionId: string, identity: string, requestId: string): boolean | "pending" {
  const session = registry.getSession(sessionId);
  const receipt = session && recordWorkStart(session, identity, requestId);
  if (receipt === "pending") return "pending";
  if (receipt && receipt !== "duplicate") enqueue(registry, sessionId, requestId, receipt, Date.now(), "start", "update",
    settings => settings.workStarted ? "I’m on it." : null);
  return !!receipt;
}

/**
 * Called once, after the transcript owner consumes the verified native final. `final` carries
 * the confirmed text for the inbox phase; nothing here reads, logs or stores it.
 */
export function admitWrittenAnswer(registry: Registry, sessionId: string, requestId: string, evidence: WrittenFinalEvidence,
  _final: WrittenFinal): void {
  const row = verifiedAnswerDelivery(sessionId, requestId);
  const line = takeWrittenAnswerLine(requestId);
  if (!row) return;
  // An ordinary single-input final settles the written reply and supersedes a queued start.
  // Enabling completion after staging cannot turn that ownership check into a prose verification.
  // An unstaged request has no reply kind, so its final speaks nothing either.
  if (evidence !== "turn-only" && evidence !== "unstaged-single-input" && row.staged_at !== null && row.reply_kind) {
    const eligible = spokenFinalEligibility(row.answer_policy, row.reply_kind);
    const refreshPolicy = () => {
      // Opting out retires that category for this final, even if its sibling keeps the job queued.
      const settings = getVoiceConfig().spokenReplies;
      eligible.directAnswers &&= settings.directAnswers;
      eligible.completionAcknowledgment &&= settings.completionAcknowledgment;
    };
    // The written final starts the completion window. The answer keeps its proposal's deadline.
    const verifiedAt = Date.now();
    const answerExpiresAt = row.staged_at + ANNOUNCEMENT_FRESH_MS;
    // Held for a call, the final of a task reads as done; an answer to anything else, as a reply.
    enqueue(registry, sessionId, requestId, row, verifiedAt, "final", row.reply_kind === "work" ? "done" : "reply", () => {
      if (eligible.directAnswers && Date.now() < answerExpiresAt) return line;
      return eligible.completionAcknowledgment ? DIRECT_ANSWER_FALLBACK : null;
    }, refreshPolicy);
  }
  // Withdrawing the active start promotes the next job immediately. Queue the interactive final first.
  if (row.work_started_at !== null) {
    const speaker = resolveSpeaker(registry, speakerStore, { sessionId });
    voiceStateStore.speech.withdrawUnplayed(announcementKey.start(speaker.sourceKey, requestId));
  }
}
