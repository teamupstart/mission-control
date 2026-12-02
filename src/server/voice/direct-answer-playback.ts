import { directAnswerEligible, type DirectAnswerPolicy, type SpokenReplyKind } from "@shared/voice-direct-answers.ts";
import { VOICE_FLAG } from "@shared/voice.ts";
import { ANNOUNCEMENT_FRESH_MS, announcementKey, VOICE_SPOKEN_REPLIES_FLAG } from "@shared/voice-announcements.ts";
import { openDb } from "../db.ts";
import type { Registry } from "../registry.ts";
import { featureEnabled } from "../feature-flags/index.ts";
import { resolveSpeaker } from "./announcements.ts";
import { getVoiceConfig } from "./config.ts";
import { takeWrittenAnswerLine } from "./direct-answer-records.ts";
import { speakerStore } from "./speakers.ts";
import { voiceStateStore } from "./state.ts";

/** Called once, after the transcript owner consumes the verified native final. */
export function admitWrittenAnswer(registry: Registry, sessionId: string, requestId: string): void {
  const row = openDb().prepare(`SELECT answer_policy, reply_kind, caller_identity, resident_run_id, staged_at FROM operator_request_deliveries
    WHERE session_id = ? AND request_id = ? AND final_record_id IS NOT NULL`).get(sessionId, requestId) as {
      answer_policy: DirectAnswerPolicy | null; reply_kind: SpokenReplyKind; caller_identity: string; resident_run_id: string | null; staged_at: number;
    } | undefined;
  const line = takeWrittenAnswerLine(requestId);
  if (!row || !directAnswerEligible(row.answer_policy, row.reply_kind)) return;
  const speaker = resolveSpeaker(registry, speakerStore, { sessionId });
  const valid = () => {
    const config = getVoiceConfig();
    return featureEnabled(VOICE_FLAG) && featureEnabled(VOICE_SPOKEN_REPLIES_FLAG)
      && config.speech.playback && !config.muted && config.spokenReplies.directAnswers
      && (!row.resident_run_id || registry.listResidentRuns().some(run => run.id === row.resident_run_id))
      && registry.operatorReplyIdentity(sessionId) === row.caller_identity
      && Date.now() - row.staged_at < ANNOUNCEMENT_FRESH_MS && !speakerStore.muted(speaker.sourceKey)
      && voiceStateStore.speakerUnavailable(speaker.voiceId, undefined, true) === null;
  };
  if (!valid()) return;
  voiceStateStore.speech.open("announcement", "", null, {
    eventKey: announcementKey.final(speaker.sourceKey, requestId), priority: "interactive",
    voice: { engine: "neural", id: speaker.voiceId }, valid, render: () => line,
  });
}
