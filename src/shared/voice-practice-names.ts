// The voice practice agents' call signs, and the rule that keeps them for those agents alone.
//
// Browser-safe and light: it imports only `voice-names.ts`, so the card naming
// (`display-name.ts`) and the resident marker can read it without pulling the practice module's
// protocol imports into every bundle. `voice-practice.ts` re-exports all of it.

import { normalizeSpokenName } from "./voice-names.ts";

/** Each practice agent's call sign, by role: the names the practice copy is written for. */
export const VOICE_PRACTICE_CALL_SIGNS: Readonly<{ agent: string; absent: string }> = {
  agent: "Echo",
  absent: "Nova",
};

/**
 * The practice call signs, kept for the practice agents alone. The one source the automatic
 * allocator (`chooseAutoCallSign`), a name set by hand (`callSignReservationRefusal`, and a
 * resident's reference name), the roster (`computeVoiceRoster`), a name ordinary work kept from
 * before (`heldPracticeCallSign`) and the practice start read. No other agent is given one or
 * answers to one, so each practice agent always takes its own name.
 */
export const VOICE_PRACTICE_RESERVED_CALL_SIGNS: readonly string[] = [VOICE_PRACTICE_CALL_SIGNS.agent, VOICE_PRACTICE_CALL_SIGNS.absent];

const RESERVED_CALL_SIGNS = new Set(VOICE_PRACTICE_RESERVED_CALL_SIGNS.map(normalizeSpokenName));

/** Whether `name` is a practice call sign, compared the way the roster compares names. */
export function isReservedCallSign(name: string): boolean {
  return RESERVED_CALL_SIGNS.has(normalizeSpokenName(name));
}

/**
 * A resident's reference name as voice uses it: trimmed, or null when blank or a practice call
 * sign. One saved before the names were reserved is kept on the profile but names nothing, so the
 * roster and the cards fall back to the profile name.
 */
export function activeReferenceName(referenceName: string | null | undefined): string | null {
  const trimmed = referenceName?.trim();
  return trimmed && !isReservedCallSign(trimmed) ? trimmed : null;
}

/** Why a task that is not a practice agent cannot be given `name`. */
export function reservedCallSignRefusal(name: string): string {
  return `${name.trim()} is reserved for the voice practice agents, so no other agent can take it. Choose another call sign.`;
}

/** Why a resident cannot be given `name` as its reference name. */
export function reservedReferenceNameRefusal(name: string): string {
  return `${name.trim()} is reserved for the voice practice agents, so no other agent can take it. Choose another reference name.`;
}
