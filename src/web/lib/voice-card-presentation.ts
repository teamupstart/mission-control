import { voiceCardSurfaceCategory } from "@shared/voice.ts";
import {
  VOICE_SESSION_UNAVAILABLE_DETAIL,
  voiceCardCanExpire,
  type VoiceCard,
} from "@shared/voice-routing.ts";

export type VoiceCardPresentation = "pill" | "compact-notice" | "wide" | "standard";

/** True when a not-running part represents a gone session with no Relaunch or follow-up offer. */
export function isUnavailableVoicePart(
  part: Pick<VoiceCard["parts"][number], "target" | "detail" | "unavailable"> | undefined,
): boolean {
  if (!part?.target) return true;
  return part.unavailable === true || part.detail === VOICE_SESSION_UNAVAILABLE_DETAIL;
}

/** Single-part card with no mentions or expanded inbox/answer/question chrome. */
export function isSimpleVoiceCard(
  card: Pick<VoiceCard, "parts" | "mentions" | "reason">,
): boolean {
  return card.parts.length <= 1
    && !(card.mentions?.length)
    && !["voice-answer", "question-notice", "inbox-action"].includes(card.reason);
}

/**
 * Pure predicate deciding whether a settled error/notice card renders in the compact horizontal
 * pill/bar shape at Top center (`surface === "pill"` or in-window `zone === "top-center"`),
 * vs. expanding to a full card for preserved transcript words, Relaunch/follow-up offers, or splits.
 */
export function isCompactTopCenterNotice(
  card: Pick<VoiceCard, "state" | "reason" | "parts" | "candidates" | "detail" | "mentions">,
): boolean {
  if (voiceCardSurfaceCategory(card) !== "notices") return false;
  if (!voiceCardCanExpire(card)) return false;
  if (card.parts.length > 1 || (card.mentions?.length ?? 0) > 0) return false;
  const first = card.parts[0];
  if (card.state === "not-running") {
    return isUnavailableVoicePart(first);
  }
  if (card.reason === "resend-expired" && first) return false;
  if (card.reason === "unaddressed-hold" && card.detail && first?.text) return false;
  if (card.reason === "not-sent" && card.detail && first?.text) return false;
  if (card.reason === "focus-notice" && card.detail) {
    if (first?.text) return false;
    if (first?.target?.kind === "resident" && first.target.state === "not-running") return false;
  }
  return true;
}

export function isWideVoiceCard(
  card: Pick<VoiceCard, "state" | "parts" | "mentions">,
): boolean {
  return card.state === "held"
    || card.state === "not-running"
    || card.state === "unsure"
    || card.parts.length > 1
    || (card.mentions?.length ?? 0) > 0;
}

/**
 * Single presentation classification shared by `VoiceCardView` rendering and
 * `voice-stack-collisions` width/geometry estimation.
 */
export function classifyVoiceCardPresentation(
  card: Pick<VoiceCard, "state" | "reason" | "parts" | "candidates" | "detail" | "mentions">,
): VoiceCardPresentation {
  if (isSimpleVoiceCard(card) && (card.state === "pending" || card.state === "sent" || card.state === "queued")) {
    return "pill";
  }
  if (isCompactTopCenterNotice(card)) return "compact-notice";
  if (isWideVoiceCard(card)) return "wide";
  return "standard";
}

export function isTopCenterPillCard(
  card: Pick<VoiceCard, "state" | "reason" | "parts" | "candidates" | "detail" | "mentions">,
): boolean {
  const presentation = classifyVoiceCardPresentation(card);
  return presentation === "pill" || presentation === "compact-notice";
}
