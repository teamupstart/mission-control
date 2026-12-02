import { directAnswerEligible } from "@shared/voice-direct-answers.ts";
import { VOICE_FLAG } from "@shared/voice.ts";
import { ANNOUNCEMENT_FRESH_MS, announcementKey, VOICE_SPOKEN_REPLIES_FLAG } from "@shared/voice-announcements.ts";
import type { Registry } from "../registry.ts";
import { featureEnabled } from "../feature-flags/index.ts";
import { resolveSpeaker } from "./announcements.ts";
import { getVoiceConfig } from "./config.ts";
import { takeWrittenAnswerLine, verifiedAnswerDelivery } from "./direct-answer-records.ts";
import { speakerStore } from "./speakers.ts";
import { voiceStateStore } from "./state.ts";

/** Called once, after the transcript owner consumes the verified native final. */
export function admitWrittenAnswer(registry: Registry, sessionId: string, requestId: string): void {
  const row = verifiedAnswerDelivery(sessionId, requestId);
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
