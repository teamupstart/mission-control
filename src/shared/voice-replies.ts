// Voice replies in the inbox (`voice-inbox-replies` preview), Phase 2 of
// `docs/plans/spoken-replies-inbox-and-answer-length/phased-plan.md`: the written reply to a voice
// request is filed in the inbox's Replies section whenever it was not fully spoken.
//
// Browser-safe: no `node:` import may reach this module. It owns the two rules every side reads
// the same way: when a reply counts as fully spoken (`replyComplete`, decision O1 option A: the
// agent attests `covers`, the daemon vetoes from the written text alone), and which stored
// version Play speaks (`replyPlaybackVersion`). The daemon decides filing with them and the
// dashboard draws with the same answers, so a restart or a second window cannot disagree.

import { z } from "zod";
import type { ReportAuthor } from "./reports.ts";
import { DIRECT_ANSWER_FALLBACK, directAnswerLine, longAnswerLevel, spokenAnswerLine, type LongAnswerLevel } from "./voice-direct-answers.ts";
import { SpeakerSourceKeySchema } from "./voice-announcements.ts";
import { plainLinkText } from "./inbox-links.ts";
export { REPLY_FILING_MODES, REPLY_RETENTION_DAYS, REPLY_SCOPES, type ReplyFilingMode, type ReplyScope } from "./voice.ts";

/** The preview flag. Off by default; effective only while `voice` and `voice-spoken-replies` are on. */
export const VOICE_INBOX_REPLIES_FLAG = "voice-inbox-replies" as const;

/** The most of a written final a Reply stores, in UTF-8 bytes. A longer final keeps its start. */
export const REPLY_TEXT_LIMIT_BYTES = 64 * 1024;

/** One day, the unit of `replyRetentionDays`. */
export const REPLY_DAY_MS = 24 * 60 * 60_000;

// ---- what the speaker says about where the reply is ----

/** The generic cue, while filing is on, when the reply will be in the speaker's Replies. */
export const REPLY_IN_INBOX = "My reply is in your inbox.";
/** The generic cue, while filing is on, when it will not: out of scope, a report stands in, or muted. */
export const REPLY_IN_CONVERSATION = "My reply is in the conversation.";
/** Appended after a takeaway that does not carry the whole reply, when the rest is filed. */
export const REPLY_MORE_IN_INBOX = "More is in your inbox.";

// ---- O1: when a reply is fully spoken ----

/**
 * Which version a final line spoke: the agent's brief takeaway, its longer spoken answer (Phase 3),
 * or the generic cue that names no content.
 */
export type ReplySpokenVersion = "takeaway" | "spoken-answer" | "cue";

// Every rule runs in time linear in the text: a written final is up to 64 KiB and the check runs
// on the daemon thread, so no rule may retry a long run from each position.
// A scheme is short (RFC 3986 names are well under 32 characters), so its run is bounded.
const SCHEME_LINK = /\b[a-z][a-z0-9+.-]{0,31}:\/\/\S|\bmailto:\S/iu;
// A destination may hold balanced parentheses one level deep, as CommonMark allows ("(#a(b))").
// Each part stops at the next parenthesis, so a failed attempt never rescans the line.
const DESTINATION = String.raw`\((?:[^()\n]|\([^()\n]*\))*\)`;
const MARKDOWN_LINK = new RegExp(String.raw`\[[^\][\n]+\]` + DESTINATION, "u");
// A path: a slash between two names (src/app, and/or), a leading /, ./, ../ or ~/ before a name
// (/etc, ./build), or a drive letter.
const PATH = /[\p{L}\p{N}_.-]\/[\p{L}\p{N}_.-]|(?:^|[\s("'])(?:\.{1,2}|~)?\/[\p{L}\p{N}_.~-]|\b[A-Za-z]:\\/u;
const INLINE_CODE = /`[^`\n]+`/u;
const FENCE = /^ {0,3}(?:`{3,}|~{3,})/mu;
// A Markdown table's delimiter row: dashes between pipes, with optional alignment colons. The
// indentation is read once; a second whitespace run is allowed only after a leading pipe.
const TABLE = /^[ \t]*(?:\|[ \t]*)?:?-{3,}:?[ \t]*\|/mu;
const IMAGE = new RegExp(String.raw`!\[[^\][\n]*\]` + DESTINATION + "|<img\\b", "iu");
const LABEL = /^[\p{L}\p{N}-]+$/u;
const TOP_LABEL = /^\p{L}{2,}$/u;

/**
 * A link without its scheme: dotted labels ending in a name of two or more letters
 * ("docs.example.com", "README.md"). Version numbers such as 2.3, and "e.g.", do not count.
 * Each run of label and dot characters is split once, so a long run costs one pass.
 */
function holdsBareLink(text: string): boolean {
  for (const run of text.split(/[^\p{L}\p{N}.-]+/u)) {
    if (!run.includes(".")) continue;
    const labels = run.split(".");
    while (labels.length && labels.at(-1) === "") labels.pop();
    for (let end = labels.length - 1; end >= 1; end--) {
      if (!TOP_LABEL.test(labels[end]!)) continue;
      if (LABEL.test(labels[end - 1]!)) return true;
    }
  }
  return false;
}

/**
 * Whether the written reply holds something no spoken version can carry: a link (with or without
 * a scheme), a path, inline code, a fenced block, a Markdown table or an image. Decided from the
 * written text alone, so a restarted daemon decides the same way. Deliberately conservative: a
 * false veto files a reply that did not need filing, never the reverse.
 */
export function replyHoldsUnspokenContent(text: string): boolean {
  return [SCHEME_LINK, MARKDOWN_LINK, IMAGE, FENCE, INLINE_CODE, TABLE, PATH].some(rule => rule.test(text)) || holdsBareLink(text);
}

/** The longest spoken version the agent supplied, which `covers` describes. */
export function longestSuppliedVersion(versions: { takeaway: string | null; spokenAnswer: string | null }): ReplySpokenVersion | null {
  if (versions.spokenAnswer?.trim()) return "spoken-answer";
  if (versions.takeaway?.trim()) return "takeaway";
  return null;
}

/**
 * O1 option A: a reply is fully spoken only when the agent attested `covers: true`, the line that
 * played was the longest version it supplied (not a shorter fallback, and never the generic cue),
 * and the written reply holds nothing a spoken version cannot carry. Whether the line played to
 * its end is the caller's half: a line that did not is never complete.
 */
export function replyComplete(reply: { covers: boolean; takeaway: string | null; spokenAnswer: string | null },
  spoken: ReplySpokenVersion, writtenText: string): boolean {
  if (!reply.covers || spoken === "cue") return false;
  return spoken === longestSuppliedVersion(reply) && !replyHoldsUnspokenContent(writtenText);
}

/**
 * The text Play speaks for a stored Reply, which version it is, and the longer budget it is held to,
 * or null when no spoken version was written or none may be said. With `long` (Spoken answer length
 * on, and a listener that plays parts) the stored spoken answer is preferred at the level it was
 * written for, through the same checks a final line uses; otherwise, and whenever that answer may
 * not be said, the brief takeaway through the same plain-text filter.
 */
export function replyPlaybackVersion(reply: { takeaway: string | null; spokenAnswer: string | null; spokenLevel?: string | null },
  options: { long?: boolean } = {}):
  { text: string; version: Exclude<ReplySpokenVersion, "cue">; level: LongAnswerLevel | null } | null {
  const level = longAnswerLevel(reply.spokenLevel);
  const answer = options.long ? spokenAnswerLine(reply.spokenAnswer, level) : null;
  if (answer && level) return { text: answer, version: "spoken-answer", level };
  const line = directAnswerLine(reply.takeaway);
  return line === DIRECT_ANSWER_FALLBACK ? null : { text: line, version: "takeaway", level: null };
}

/** The disabled Play's reason when no stored version can be spoken. */
export const NO_SPOKEN_VERSION = "No spoken version was written.";

// ---- storage shape ----

/**
 * A written final as a Reply stores it: at most `REPLY_TEXT_LIMIT_BYTES` of UTF-8, cut at a
 * character boundary, and whether anything was left out (the card then says the rest is in the
 * conversation).
 */
export function boundedReplyText(text: string): { text: string; truncated: boolean } {
  const bytes = new TextEncoder().encode(text);
  if (bytes.byteLength <= REPLY_TEXT_LIMIT_BYTES) return { text, truncated: false };
  // A fatal-free decode of a cut buffer drops a split trailing character as U+FFFD; trim it.
  const cut = new TextDecoder().decode(bytes.subarray(0, REPLY_TEXT_LIMIT_BYTES)).replace(/�+$/u, "");
  return { text: cut, truncated: true };
}

/** The one line a collapsed Reply shows: its first line of prose, plain and at most 120 characters. */
export function replyTitle(text: string): string {
  const line = plainLinkText(text).split(/\r?\n/u).map(raw => raw.replace(/^\s{0,3}(?:#{1,6}\s+|>\s*|[-*+]\s+|\d+[.)]\s+)/u, "")
    .replace(/[*_`]/gu, "").replace(/\s+/gu, " ").trim()).find(Boolean) ?? "Reply";
  return line.length <= 120 ? line : line.slice(0, 119).trimEnd() + "…";
}

// ---- what the dashboard is sent ----

/**
 * A Reply waiting in the inbox, as the snapshot and `voice_reply_upsert` carry it. The written text
 * is drawn like a report body; the spoken versions are never sent to a dashboard, only whether one
 * exists, because they pass only through synthesis.
 */
export interface VoiceReplyItem {
  /** The originating request id, unique per delivered operator request. */
  id: string;
  sessionId: string;
  taskId: string | null;
  repository: string | null;
  /** Who answered, copied at filing like a report's author. `author.key` is the speaker source key. */
  author: ReportAuthor;
  /** The built-in voice recorded at filing, which Play speaks in. */
  voiceId: string;
  /** How the request was sent. */
  channel: "voice" | "typed";
  text: string;
  /** The written final was longer than the stored text; the rest is in the conversation. */
  truncated: boolean;
  /** Whether a spoken version was stored, so Play can be offered. */
  playable: boolean;
  filedAt: number;
  /**
   * The follow-up task Start a follow-up task created, while the Reply still waits: its dispatch
   * failed or is held, so the card offers Retry, which dispatches that same task. Null otherwise.
   */
  followUpTaskId: string | null;
}

/** A speaker whose Replies are muted: hidden from the section and the figure, never marked read. */
export interface ReplyMute {
  sourceKey: string;
  authorName: string;
  mutedAt: number;
}

/** How a Reply left the inbox: Mark read, a report bound to its request, a sent reply, or a dispatched follow-up task. */
export const REPLY_HANDLED_BY = ["read", "report", "reply", "follow-up"] as const;
export type ReplyHandledBy = (typeof REPLY_HANDLED_BY)[number];

export const ReplyMuteRequestSchema = z.object({ sourceKey: SpeakerSourceKeySchema }).strict();
