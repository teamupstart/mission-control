import { directAnswerEligible, directAnswerPolicy, withRequestLine, type DirectAnswerPolicy, type SpokenReplyKind } from "@shared/voice-direct-answers.ts";
import { VOICE_SPOKEN_REPLIES_FLAG } from "@shared/voice-announcements.ts";
import { VOICE_INBOX_REPLIES_FLAG } from "@shared/voice-replies.ts";
import { featureEnabled } from "../feature-flags/index.ts";
import { getVoiceConfig } from "./config.ts";

export function operatorAnswerPolicy(text: string, channel: "typed" | "voice", choice?: boolean) {
  if (!featureEnabled("voice") || !featureEnabled(VOICE_SPOKEN_REPLIES_FLAG)) return null;
  const config = getVoiceConfig();
  const replies = config.spokenReplies;
  return config.speech.playback && !config.muted && replies.directAnswers
    ? directAnswerPolicy(text, channel, choice, replies.scope, replies.intent) : null;
}

export function markOperatorRequest(text: string, requestId: string, policy: string | null | undefined): string {
  // While replies are filed in the inbox, a candidate is also asked whether its spoken version
  // carries the whole reply (decision O1). With the flag off the line is unchanged.
  const covers = featureEnabled(VOICE_INBOX_REPLIES_FLAG) || undefined;
  return withRequestLine(text, requestId, policy ? { explicit: policy === "explicit", ...(covers && { covers }) } : null,
    getVoiceConfig().spokenReplies.workStarted);
}

/** Staging preserves the send-time answer grant even if the operator pauses direct playback. */
export function spokenFinalEligibility(policy: DirectAnswerPolicy | null, kind: SpokenReplyKind) {
  return {
    directAnswers: directAnswerEligible(policy, kind),
    completionAcknowledgment: kind === "work" && getVoiceConfig().spokenReplies.completionAcknowledgment,
  };
}
