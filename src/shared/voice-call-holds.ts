import { z } from "zod";
import type { LongAnswerLevel } from "./voice-direct-answers.ts";

// Spoken replies held during a call (`docs/voice.md#holding-spoken-replies-during-a-call-preview`).
// While a call is detected, every line a session or resident would speak is kept here instead of
// playing, and the operator plays it after the call from the tray popover or Settings > Voice >
// Recently heard. Browser-safe: the daemon's queue (`src/server/voice/call-holds.ts`) and the
// dashboard's panel (`src/web/components/HeldReplies.tsx`) share these shapes.

/** What a held line was, as its chip says. Persisted: append only, never renamed. */
export const HELD_LINE_KINDS = ["done", "update", "reply", "needs-you"] as const;
export type HeldLineKind = (typeof HELD_LINE_KINDS)[number];

export const HELD_LINE_KIND_LABELS: Record<HeldLineKind, string> = {
  done: "Done", update: "Update", reply: "Reply", "needs-you": "Needs you",
};

/**
 * The most lines the queue keeps. A line held past it drops the oldest line: one already played
 * or marked read first, otherwise the oldest unread line, which the panel then counts in its note.
 */
export const CALL_HOLD_LIMIT = 50;

export interface HeldLine {
  id: string;
  /** Wall-clock milliseconds when the line would have played. */
  heldAt: number;
  /** Who speaks it: `session:<id>` or `resident:<profile id>`. */
  speaker: string;
  /** The name the panel shows: the speaker's call sign, else its display name. */
  name: string;
  /** The speaker's own Mission Control voice, used again when the line is played. */
  voiceId: string;
  kind: HeldLineKind;
  /** The line as it would have been spoken, before any call sign. */
  text: string;
  /** The original budget for a multi-part answer. Absent for brief and pre-upgrade lines. */
  level?: LongAnswerLevel;
  /** About how long it takes to say (`estimatedSpeechMs`). */
  estimatedMs: number;
  /** When it was played to the end or marked read; null while it still waits. */
  readAt: number | null;
}

/** What the voice state carries about the queue: enough for the tray and to know when to re-read. */
export interface CallHoldSummary {
  /** A call is detected and lines are being held now. */
  active: boolean;
  /** When the current hold began, or null outside a call. */
  since: number | null;
  /**
   * A call is detected and spoken replies are muted now, whether or not lines are held. Set only on
   * the voice state's summary, where it tells the held list that Play would be refused. Absent
   * elsewhere, and absent means not known to be muting.
   */
  muting?: boolean;
  /** A call is detected now, whatever it does to spoken replies. Set only on the voice state's summary. */
  call?: boolean;
  /** Lines still waiting to be played: the tray's count. */
  unread: number;
  /** Every line the list shows, read or not. */
  total: number;
  /** Unread lines dropped to keep the list within `CALL_HOLD_LIMIT`, since the list was last emptied. */
  dropped: number;
  /** The line playing now, or queued to play next in a Play all. */
  playing: string | null;
  /** Why the last Play stopped early, until the next Play, Mark read or Clear all. */
  playError: string | null;
  /** Advances on every change to the list, so a reader knows to fetch it again. */
  revision: number;
  /**
   * Which queue the revision counts in: a new one each time the daemon starts, when the revision
   * starts again from zero. Revisions are comparable only within one source.
   */
  source: string;
}

export interface CallHoldList {
  summary: CallHoldSummary;
  /** Oldest first, the order Play all uses. */
  lines: HeldLine[];
}

export const HeldIdsSchema = z.object({ ids: z.array(z.string().uuid()).min(1).max(CALL_HOLD_LIMIT).optional() }).strict();

const WORD = /[\p{L}\p{N}]+(?:['’-][\p{L}\p{N}]+)*/gu;

/**
 * About how long a line takes to say: 150 words a minute, a short pause after each sentence, and
 * at least one second. An estimate for the panel, never a playback deadline.
 */
export function estimatedSpeechMs(text: string): number {
  const words = text.match(WORD)?.length ?? 0;
  const sentences = text.split(/[.!?]+(?:\s|$)/u).filter(part => part.trim()).length;
  return Math.max(1000, words * 400 + Math.max(0, sentences - 1) * 300);
}

/** "0:28", "1:05", "12:00": a play length as the panel prints it, rounded up to the second. */
export function playLength(ms: number): string {
  const seconds = Math.ceil(Math.max(0, ms) / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
}
