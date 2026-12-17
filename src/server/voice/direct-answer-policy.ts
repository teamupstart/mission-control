import {
  directAnswerEligible, directAnswerPolicy, effectiveAnswerLevel, inDetailCommand, longAnswerLevel, withRequestLine,
  type DirectAnswerPolicy, type SpokenAnswerLevel, type SpokenReplyKind,
} from "@shared/voice-direct-answers.ts";
import { FOCUSED_INBOX_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { VOICE_ANSWER_LENGTH_FLAG, VOICE_SPOKEN_REPLIES_FLAG } from "@shared/voice-announcements.ts";
import { VOICE_INBOX_REPLIES_FLAG } from "@shared/voice-replies.ts";
import { featureEnabled } from "../feature-flags/index.ts";
import { getVoiceConfig } from "./config.ts";
import { voiceStateStore } from "./state.ts";

export function operatorAnswerPolicy(text: string, channel: "typed" | "voice", choice?: boolean) {
  if (!featureEnabled("voice") || !featureEnabled(VOICE_SPOKEN_REPLIES_FLAG)) return null;
  const config = getVoiceConfig();
  const replies = config.spokenReplies;
  return config.speech.playback && replies.directAnswers
    ? directAnswerPolicy(text, channel, choice, replies.scope, replies.intent) : null;
}

/**
 * Whether an operator turn carries its spoken-reply request line: Voice addressing and Spoken inbox
 * announcements on, and a session voice able to speak on this machine
 * (`VoiceStateStore.spokenAnswersUnavailable`). An install that cannot speak an answer, because it
 * has no listener that plays audio or no Mission Control voice, sends the operator's words alone,
 * so its agents make no `spoken_reply` call.
 */
export function operatorRequestsMarked(): boolean {
  return featureEnabled("voice") && featureEnabled(VOICE_SPOKEN_REPLIES_FLAG) && voiceStateStore.spokenAnswersUnavailable() === null;
}

/** Whether Spoken answer length is effective: its flag and the two it builds on. */
export function answerLengthEnabled(): boolean {
  return featureEnabled("voice") && featureEnabled(VOICE_SPOKEN_REPLIES_FLAG) && featureEnabled(VOICE_ANSWER_LENGTH_FLAG);
}

/**
 * The answer length a direct-answer candidate is given when it is queued, recorded with its policy:
 * the setting, raised to Detailed by "in detail" in command position. Null while the preview is off
 * or the message is not a candidate, so "in detail" never makes a message eligible by itself.
 */
export function operatorAnswerLevel(text: string, policy: string | null | undefined): SpokenAnswerLevel | null {
  if (!policy || !answerLengthEnabled()) return null;
  return effectiveAnswerLevel(getVoiceConfig().spokenReplies.answerLength, inDetailCommand(text));
}

export function markOperatorRequest(text: string, requestId: string, policy: string | null | undefined, level?: string | null): string {
  // While replies are filed in the inbox, a candidate is also asked whether its spoken version
  // carries the whole reply (decision O1). With the flag off the line is unchanged. While answer
  // length is on, a Detailed or Extended candidate is also asked for a spoken answer (D9).
  if (policy === "conversation") return withRequestLine(text, requestId, null);
  const covers = featureEnabled(VOICE_INBOX_REPLIES_FLAG)
    ? (featureEnabled(FOCUSED_INBOX_FLAG_ID) ? "strict" as const : true)
    : undefined;
  const long = answerLengthEnabled() ? longAnswerLevel(level) : null;
  return withRequestLine(text, requestId, policy ? { explicit: policy === "explicit", ...(covers && { covers }), ...(long && { level: long }) } : null,
    getVoiceConfig().spokenReplies.workStarted);
}

/** Staging preserves the send-time answer grant even if the operator pauses direct playback. */
export function spokenFinalEligibility(policy: DirectAnswerPolicy | null, kind: SpokenReplyKind) {
  return {
    directAnswers: directAnswerEligible(policy, kind),
    completionAcknowledgment: kind === "work" && getVoiceConfig().spokenReplies.completionAcknowledgment,
  };
}
