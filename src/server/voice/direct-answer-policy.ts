import { directAnswerPolicy, withRequestLine } from "@shared/voice-direct-answers.ts";
import { VOICE_SPOKEN_REPLIES_FLAG } from "@shared/voice-announcements.ts";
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
  return withRequestLine(text, requestId, policy ? { explicit: policy === "explicit" } : null);
}
