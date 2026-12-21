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
const BACKTICK_FENCE = /^`{3,}[^`]*$/u;
const TILDE_FENCE = /^~{3,}/u;
// A GFM table delimiter row: one or more alignment/hyphen cells separated by pipes, or a
// single-column pipe-bounded delimiter cell (e.g. `| --- | --- |`, `- | -`, `:-|-:`, `| - |`).
const TABLE_DELIMITER = /^(?:\|?(?:[ \t]*:?-+:?[ \t]*\|)+(?:[ \t]*:?-+:?[ \t]*)?|\|[ \t]*:?-+:?[ \t]*)$/u;
const ATX_HEADING = /^#{1,6}(?:[ \t]|$)/u;
const SETEXT_UNDERLINE = /^(?:=+|-+)[ \t]*$/u;
const THEMATIC_BREAK = /^(?:(?:-[ \t]*){3,}|(?:\*[ \t]*){3,}|(?:_[ \t]*){3,})$/u;
const LIST_ITEM_START = /^(?:[-*+]|\d{1,9}[.)])(?:[ \t]|$)/u;
const HTML_IMAGE = /<img\b/iu;
const ANGLE_AUTOLINK = /<[a-z][a-z0-9+.-]*:[^\s<>]*>/giu;
const REF_DEF_WITH_DEST = /^\[([^\][\n]+)\]:[ \t]*\S/u;
const REF_DEF_EMPTY_LINE = /^\[([^\][\n]+)\]:[ \t]*$/u;
// CommonMark Section 4.7: a link label can have at most 999 characters inside the brackets.
const MAX_REF_LABEL_LEN = 999;
const UNICODE_PUNCT = /[\p{P}\p{S}]/u;
const WHITESPACE = /\s/u;

/** Parse nested Markdown container prefixes (blockquotes and list markers) in O(n). */
function parseLineContainer(line: string): { quoteDepth: number; rest: string } {
  let i = 0;
  let quoteDepth = 0;
  const len = line.length;
  while (i < len) {
    while (i < len && (line[i] === " " || line[i] === "\t")) i++;
    if (i >= len) break;
    const ch = line[i]!;
    if (ch === ">") {
      quoteDepth++;
      i++;
      if (i < len && (line[i] === " " || line[i] === "\t")) i++;
      continue;
    }
    // Stop before interpreting `- ` as a list marker when the remainder is a GFM table delimiter
    // row (e.g. `- | -` or `> - | -`).
    if (TABLE_DELIMITER.test(line.slice(i))) break;
    if ((ch === "-" || ch === "*" || ch === "+") && i + 1 < len && (line[i + 1] === " " || line[i + 1] === "\t")) {
      i += 2;
      continue;
    }
    if (ch >= "0" && ch <= "9") {
      let j = i;
      while (j < len && j - i < 9 && line[j]! >= "0" && line[j]! <= "9") j++;
      if (j < len && (line[j] === "." || line[j] === ")") && j + 1 < len && (line[j + 1] === " " || line[j + 1] === "\t")) {
        i = j + 2;
        continue;
      }
    }
    break;
  }
  return { quoteDepth, rest: line.slice(i) };
}

/** Count GFM table cells in a row (ignoring escaped `\|`), returning 0 for empty/pipe-only rows. */
function countTableCells(row: string): number {
  const trimmed = row.trim();
  if (!trimmed) return 0;
  let start = 0;
  let end = trimmed.length;
  if (trimmed[start] === "|") start++;
  if (end > start && trimmed[end - 1] === "|") {
    let slashes = 0;
    for (let k = end - 2; k >= start && trimmed[k] === "\\"; k--) slashes++;
    if (slashes % 2 === 0) end--;
  }
  if (start >= end) return 0;
  let pipes = 0;
  for (let i = start; i < end; i++) {
    if (trimmed[i] === "\\" && i + 1 < end) {
      i++;
      continue;
    }
    if (trimmed[i] === "|") pipes++;
  }
  return pipes + 1;
}

function normalizeRefLabel(label: string): string {
  return label.trim().replace(/\s+/gu, " ").toLowerCase();
}

/**
 * Inspect leading blockquote markers, nested list markers, and block-boundary tokens on a line.
 * Strips nested list markers before testing ATX/Setext headings and thematic breaks so a heading
 * nested inside a list item (e.g. `- # Heading with \``) still closes its own block cleanly.
 */
function inspectBlockBoundary(line: string): {
  quoteDepth: number;
  startsListItem: boolean;
  isAtxHeading: boolean;
  isThematicBreak: boolean;
  isSetextUnderline: boolean;
} {
  let i = 0;
  let quoteDepth = 0;
  let startsListItem = false;
  const len = line.length;
  while (i < len) {
    while (i < len && (line[i] === " " || line[i] === "\t")) i++;
    if (i >= len) break;
    const ch = line[i]!;
    if (ch === ">") {
      quoteDepth++;
      i++;
      if (i < len && (line[i] === " " || line[i] === "\t")) i++;
      continue;
    }
    const rest = line.slice(i);
    if (ATX_HEADING.test(rest) || THEMATIC_BREAK.test(rest) || SETEXT_UNDERLINE.test(rest)) break;
    if (LIST_ITEM_START.test(rest)) {
      startsListItem = true;
      if (ch === "-" || ch === "*" || ch === "+") {
        i += i + 1 < len ? 2 : 1;
      } else {
        let j = i;
        while (j < len && j - i < 9 && line[j]! >= "0" && line[j]! <= "9") j++;
        i = j + 1 < len ? j + 2 : len;
      }
      continue;
    }
    break;
  }
  const inner = line.slice(i);
  const isAtxHeading = ATX_HEADING.test(inner);
  const isSetextUnderline = SETEXT_UNDERLINE.test(inner);
  const isThematicBreak = THEMATIC_BREAK.test(inner);
  return { quoteDepth, startsListItem, isAtxHeading, isThematicBreak, isSetextUnderline };
}

/**
 * Partition lines into inline-eligible Markdown blocks (separated by blank lines, ATX headings
 * including inside lists/blockquotes, Setext heading underlines, thematic breaks, new/deeper
 * blockquotes, list-item starts, and link reference definition lines) in strict O(n) time.
 * Preserves CommonMark lazy blockquote continuations (`> ~~old\nsetting~~`) within the same block.
 */
function splitInlineBlocks(lines: string[], refDefLines: Set<number>): string[] {
  const blocks: string[] = [];
  let chunkLines: string[] = [];
  let chunkQuoteDepth = -1;
  const flush = (): void => {
    if (chunkLines.length === 0) return;
    blocks.push(chunkLines.join("\n"));
    chunkLines = [];
    chunkQuoteDepth = -1;
  };
  for (let idx = 0; idx < lines.length; idx++) {
    const line = lines[idx]!;
    if (refDefLines.has(idx) || line.trim() === "") {
      flush();
      continue;
    }
    const { quoteDepth, startsListItem, isAtxHeading, isThematicBreak, isSetextUnderline } = inspectBlockBoundary(line);
    if (isSetextUnderline && chunkLines.length > 0 && quoteDepth === chunkQuoteDepth && !startsListItem) {
      // Setext underline closes the preceding heading block; following lines start a fresh block.
      flush();
      continue;
    }
    if (isAtxHeading) {
      flush();
      blocks.push(line);
      continue;
    }
    if (isThematicBreak) {
      flush();
      continue;
    }
    if (startsListItem || (chunkQuoteDepth !== -1 && quoteDepth > chunkQuoteDepth)) {
      flush();
    }
    chunkLines.push(line);
    if (chunkQuoteDepth === -1) chunkQuoteDepth = quoteDepth;
  }
  flush();
  return blocks;
}

/**
 * Match a CommonMark inline link/image destination and optional quoted/parenthesized title
 * starting at `(` (`openParen`), returning the index of the closing `)` or -1 if invalid.
 * Runs in amortized O(n) time across a block using precomputed non-whitespace `matchingParen`.
 */
function matchInlineDestinationEnd(para: string, openParen: number, matchingParen: Map<number, number>): number {
  const len = para.length;
  let p = openParen + 1;
  const skipWs = (): boolean => {
    const start = p;
    while (p < len && (para[p] === " " || para[p] === "\t" || para[p] === "\n")) p++;
    return p > start;
  };
  skipWs();
  if (p >= len) return -1;
  if (para[p] === ")") return p;
  if (para[p] === "<") {
    p++;
    while (p < len && para[p] !== ">" && para[p] !== "\n" && para[p] !== "<") {
      p += para[p] === "\\" && p + 1 < len ? 2 : 1;
    }
    if (p >= len || para[p] !== ">") return -1;
    p++;
  } else {
    while (p < len && para[p] !== " " && para[p] !== "\t" && para[p] !== "\n") {
      if (para[p] === "\\" && p + 1 < len) {
        p += 2;
        continue;
      }
      if (para[p] === "(") {
        const close = matchingParen.get(p);
        if (close === undefined) return -1;
        p = close + 1;
        continue;
      }
      if (para[p] === ")") return p;
      p++;
    }
  }
  const hadWs = skipWs();
  if (p >= len) return -1;
  if (para[p] === ")") return p;
  if (!hadWs) return -1;
  const opener = para[p]!;
  if (opener === '"' || opener === "'") {
    p++;
    while (p < len && para[p] !== opener) {
      p += para[p] === "\\" && p + 1 < len ? 2 : 1;
    }
    if (p >= len || para[p] !== opener) return -1;
    p++;
  } else if (opener === "(") {
    p++;
    while (p < len && para[p] !== ")" && para[p] !== "(") {
      p += para[p] === "\\" && p + 1 < len ? 2 : 1;
    }
    if (p >= len || para[p] !== ")") return -1;
    p++;
  } else {
    return -1;
  }
  skipWs();
  return p < len && para[p] === ")" ? p : -1;
}

/**
 * Scan one inline-eligible block left-to-right in strict O(n) time, respecting CommonMark inline
 * code span, link destination/title, and image boundaries together:
 * - Balanced inline code spans are masked and skipped so `![...]`, `<img>`, and `~~` inside code
 *   do not veto while preserving flanking delimiters around code (e.g. `` ~~`old_setting`~~ ``).
 * - Matched image destinations/titles (including titles containing backticks or unmatched parens)
 *   return `hasImage: true` immediately without being corrupted by later backticks.
 * - Matched ordinary link destinations/titles are masked and skipped so literal `![...]`, `<img>`,
 *   or `~~` inside a link URL or title never trigger false vetoes.
 */
function scanInlineBlock(
  rawBlock: string,
  refDefs: Set<string>,
): { hasImage: boolean; prose: string } {
  const runsByLen = new Map<number, number[]>();
  if (rawBlock.includes("`")) {
    for (let i = 0; i < rawBlock.length;) {
      if (rawBlock[i] !== "`") {
        i++;
        continue;
      }
      const start = i;
      while (i < rawBlock.length && rawBlock[i] === "`") i++;
      const len = i - start;
      const list = runsByLen.get(len);
      if (list) list.push(start);
      else runsByLen.set(len, [start]);
    }
  }
  const cursorByLen = new Map<number, number>();

  const matchingParen = new Map<number, number>();
  if (rawBlock.includes("(")) {
    const parenStack: number[] = [];
    for (let i = 0; i < rawBlock.length; i++) {
      const ch = rawBlock[i]!;
      if (ch === "\\" && i + 1 < rawBlock.length) {
        i++;
        continue;
      }
      if (ch === " " || ch === "\t" || ch === "\n") {
        parenStack.length = 0;
        continue;
      }
      if (ch === "(") parenStack.push(i);
      else if (ch === ")" && parenStack.length > 0) matchingParen.set(parenStack.pop()!, i);
    }
  }

  const maskedRanges: { start: number; end: number }[] = [];
  const bracketStack: { pos: number; isImage: boolean; hasNestedBracket: boolean }[] = [];
  const pushBracket = (pos: number, isImage: boolean): void => {
    if (bracketStack.length > 0) bracketStack[bracketStack.length - 1]!.hasNestedBracket = true;
    bracketStack.push({ pos, isImage, hasNestedBracket: false });
  };
  for (let i = 0; i < rawBlock.length; i++) {
    const ch = rawBlock[i]!;
    if (ch === "\\" && i + 1 < rawBlock.length) {
      i++;
      continue;
    }
    if (ch === "`") {
      let openEnd = i;
      while (openEnd < rawBlock.length && rawBlock[openEnd] === "`") openEnd++;
      const tickCount = openEnd - i;
      const positions = runsByLen.get(tickCount);
      if (positions) {
        let idx = cursorByLen.get(tickCount) ?? 0;
        while (idx < positions.length && positions[idx]! < openEnd) idx++;
        cursorByLen.set(tickCount, idx);
        if (idx < positions.length) {
          const closeStart = positions[idx]!;
          cursorByLen.set(tickCount, idx + 1);
          const spanEnd = closeStart + tickCount;
          maskedRanges.push({ start: i, end: spanEnd });
          i = spanEnd - 1;
          continue;
        }
      }
      i = openEnd - 1;
      continue;
    }
    if (ch === "!" && rawBlock[i + 1] === "[") {
      pushBracket(i, true);
      i++;
      continue;
    }
    if (ch === "[") {
      pushBracket(i, false);
      continue;
    }
    if (ch !== "]" || bracketStack.length === 0) continue;
    const open = bracketStack.pop()!;
    if (!open.isImage) {
      if (rawBlock[i + 1] === "(") {
        const end = matchInlineDestinationEnd(rawBlock, i + 1, matchingParen);
        if (end !== -1) {
          maskedRanges.push({ start: i + 1, end: end + 1 });
          i = end;
        }
      }
      continue;
    }
    if (rawBlock[i + 1] === "(") {
      if (matchInlineDestinationEnd(rawBlock, i + 1, matchingParen) !== -1) {
        return { hasImage: true, prose: "" };
      }
    }
    if (refDefs.size === 0) continue;
    if (rawBlock[i + 1] === "[") {
      let j = i + 2;
      while (j < rawBlock.length) {
        if (rawBlock[j] === "\\" && j + 1 < rawBlock.length) {
          j += 2;
          continue;
        }
        if (rawBlock[j] === "[") {
          j = -1;
          break;
        }
        if (rawBlock[j] === "]") break;
        j++;
      }
      if (j !== -1 && j < rawBlock.length && rawBlock[j] === "]") {
        const refLen = j - (i + 2);
        if (refLen === 0) {
          const altLen = i - (open.pos + 2);
          if (!open.hasNestedBracket && altLen > 0 && altLen <= MAX_REF_LABEL_LEN) {
            const alt = rawBlock.slice(open.pos + 2, i);
            if (alt.trim() && refDefs.has(normalizeRefLabel(alt))) return { hasImage: true, prose: "" };
          }
        } else if (refLen <= MAX_REF_LABEL_LEN) {
          const ref = rawBlock.slice(i + 2, j);
          if (ref.trim() && refDefs.has(normalizeRefLabel(ref))) return { hasImage: true, prose: "" };
        }
      }
    } else {
      const altLen = i - (open.pos + 2);
      if (!open.hasNestedBracket && altLen > 0 && altLen <= MAX_REF_LABEL_LEN) {
        const alt = rawBlock.slice(open.pos + 2, i);
        if (alt.trim() && refDefs.has(normalizeRefLabel(alt))) return { hasImage: true, prose: "" };
      }
    }
  }

  let prose = rawBlock;
  if (maskedRanges.length > 0) {
    let out = "";
    let cursor = 0;
    for (const range of maskedRanges) {
      if (range.start > cursor) out += rawBlock.slice(cursor, range.start);
      for (let k = range.start; k < range.end; k++) out += rawBlock[k] === "\n" ? "\n" : "x";
      cursor = range.end;
    }
    if (cursor < rawBlock.length) out += rawBlock.slice(cursor);
    prose = out;
  }
  if (prose.includes("<")) {
    prose = prose.replace(ANGLE_AUTOLINK, match => "x".repeat(match.length));
  }
  return { hasImage: false, prose };
}

function isWsOrEdge(ch: string | undefined): boolean {
  return ch === undefined || WHITESPACE.test(ch);
}

function isPunct(ch: string | undefined): boolean {
  return ch !== undefined && UNICODE_PUNCT.test(ch);
}

/**
 * Whether a single inline-eligible block (with inline code, link destinations, and autolinks
 * masked) contains paired GFM strikethrough (`~~...~~`), following CommonMark/GFM flanking
 * delimiter rules so literal double tildes (`~~mask`, `/tmp/~~backup`, `\~~text\~~`) do not veto.
 */
function hasStrikethroughInBlock(block: string): boolean {
  if (!block.includes("~~")) return false;
  let hasOpen = false;
  let i = 0;
  while (i < block.length) {
    if (block[i] === "\\" && i + 1 < block.length) {
      i += 2;
      continue;
    }
    if (block[i] !== "~") {
      i++;
      continue;
    }
    let end = i;
    while (end < block.length && block[end] === "~") end++;
    if (end - i === 2) {
      const prev = i > 0 ? block[i - 1] : undefined;
      const next = end < block.length ? block[end] : undefined;
      const leftFlanking = !isWsOrEdge(next) && (!isPunct(next) || isWsOrEdge(prev) || isPunct(prev));
      const rightFlanking = !isWsOrEdge(prev) && (!isPunct(prev) || isWsOrEdge(next) || isPunct(next));
      if (hasOpen && rightFlanking) return true;
      if (leftFlanking) hasOpen = true;
    }
    i = end;
  }
  return false;
}

/**
 * Whether the written reply holds a non-speakable visual block that speech cannot convey: a
 * fenced code block (top-level or nested inside blockquotes/lists), a Markdown table, an image
 * (inline, reference-style, or HTML `<img>`), or paired GFM strikethrough (`~~...~~`). Incidental
 * written formatting (inline code, filenames, file paths, headings, lists, links, and literal
 * double tildes such as `~~mask` or `/tmp/~~backup`) does not veto `covers: true`, so natural
 * spoken replies paired with formatted written replies can suppress under `replyFiling: "unspoken"`.
 * Decided from the written text alone in linear time so a restarted daemon decides the same way.
 */
export function replyHoldsUnspokenContent(text: string): boolean {
  const normalized = text.replace(/\r\n/gu, "\n");
  const refDefs = new Set<string>();
  const refDefLines = new Set<number>();
  const lines = normalized.split("\n");
  let prevCells = 0;
  let prevQuoteDepth = -1;
  for (let idx = 0; idx < lines.length; idx++) {
    const { quoteDepth, rest } = parseLineContainer(lines[idx]!);
    if (BACKTICK_FENCE.test(rest) || TILDE_FENCE.test(rest)) return true;
    if (prevCells > 0 && prevQuoteDepth === quoteDepth && TABLE_DELIMITER.test(rest)) {
      if (countTableCells(rest) === prevCells) return true;
    }
    prevCells = rest.trim().length > 0 ? countTableCells(rest) : 0;
    prevQuoteDepth = quoteDepth;
    const withDest = REF_DEF_WITH_DEST.exec(rest);
    if (withDest) {
      if (withDest[1]!.length <= MAX_REF_LABEL_LEN) {
        refDefs.add(normalizeRefLabel(withDest[1]!));
        refDefLines.add(idx);
      }
      continue;
    }
    const emptyDest = REF_DEF_EMPTY_LINE.exec(rest);
    if (emptyDest && emptyDest[1]!.length <= MAX_REF_LABEL_LEN && idx + 1 < lines.length) {
      const next = parseLineContainer(lines[idx + 1]!);
      if (/\S/u.test(next.rest)) {
        refDefs.add(normalizeRefLabel(emptyDest[1]!));
        refDefLines.add(idx);
        refDefLines.add(idx + 1);
      }
    }
  }
  for (const rawBlock of splitInlineBlocks(lines, refDefLines)) {
    if (!rawBlock.includes("![") && !rawBlock.includes("~~") && !HTML_IMAGE.test(rawBlock)) continue;
    const { hasImage, prose } = scanInlineBlock(rawBlock, refDefs);
    if (hasImage || HTML_IMAGE.test(prose) || hasStrikethroughInBlock(prose)) return true;
  }
  return false;
}

/** The longest spoken version the agent supplied, which `covers` describes. */
export function longestSuppliedVersion(versions: { takeaway: string | null; spokenAnswer: string | null }): ReplySpokenVersion | null {
  if (versions.spokenAnswer?.trim()) return "spoken-answer";
  if (versions.takeaway?.trim()) return "takeaway";
  return null;
}

/** Why `evaluateReplyCoverage` refused to treat a spoken version as covering the written final. */
export type ReplyCoverageReason =
  | "covers-absent"
  | "cue-only"
  | "shortened-version"
  | "missing-spoken-text"
  | "unspoken-structure";

/**
 * Pure coverage decision shared by immediate playback, destination cues and held replay.
 *
 * Trusts the agent's `covers: true` attestation once the longest supplied spoken version (not a
 * generic cue or shorter fallback) is selected and non-empty, vetoing only when the full written
 * final (before truncation) contains a non-speakable visual block (`replyHoldsUnspokenContent`:
 * fenced code block, Markdown table, image, or strikethrough). No spoken-vs-written text
 * comparison or tokenization runs here; playback completion, muting, and interruptions are
 * enforced by the speech and Reply managers.
 */
export function evaluateReplyCoverage(
  reply: { covers: boolean; takeaway: string | null; spokenAnswer: string | null },
  spoken: ReplySpokenVersion,
  writtenText: string,
): { complete: boolean; reason: ReplyCoverageReason | null } {
  if (!reply.covers) return { complete: false, reason: "covers-absent" };
  if (spoken === "cue") return { complete: false, reason: "cue-only" };
  if (spoken !== longestSuppliedVersion(reply)) return { complete: false, reason: "shortened-version" };
  const spokenText = (spoken === "spoken-answer" ? reply.spokenAnswer : reply.takeaway)?.trim() ?? "";
  if (!spokenText) return { complete: false, reason: "missing-spoken-text" };
  if (replyHoldsUnspokenContent(writtenText)) {
    return { complete: false, reason: "unspoken-structure" };
  }
  return { complete: true, reason: null };
}

/**
 * O1 option A: a reply is fully spoken only when the agent attested `covers: true`, the line that
 * played was the longest version it supplied (not a shorter fallback, and never the generic cue),
 * and the written reply holds no non-speakable visual block. Whether the line played unmuted to
 * its end is the caller's half: a line that did not is never complete.
 */
export function replyComplete(
  reply: { covers: boolean; takeaway: string | null; spokenAnswer: string | null },
  spoken: ReplySpokenVersion,
  writtenText: string,
): boolean {
  return evaluateReplyCoverage(reply, spoken, writtenText).complete;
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
 * Bounded, content-free reason why a written Reply was filed in the inbox.
 * Append-only: stored in `voice_replies.delivery_reason` and rendered via safe labels.
 */
export const REPLY_DELIVERY_REASONS = [
  "held-during-call",
  "interrupted",
  "playback-failed",
  "playback-timed-out",
  "not-admitted",
  "incomplete-coverage",
  "policy-always",
  "cue-only",
  "restart-recovery",
  "deadline-expired",
  "unstaged",
] as const;
export type ReplyDeliveryReason = (typeof REPLY_DELIVERY_REASONS)[number];

/** Safe UI copy for each filing reason. Never claims the operator heard speech. */
export const REPLY_DELIVERY_REASON_LABELS: Record<ReplyDeliveryReason, string> = {
  "held-during-call": "Held during a call. Written reply saved here.",
  "interrupted": "Spoken playback stopped before finishing.",
  "playback-failed": "Spoken playback failed before finishing.",
  "playback-timed-out": "Spoken playback timed out before finishing.",
  "not-admitted": "Spoken playback did not start.",
  "incomplete-coverage": "Written reply includes details that were not spoken.",
  "policy-always": "Saved because Reply filing is set to Every reply.",
  "cue-only": "Only a short spoken cue played.",
  "restart-recovery": "Saved after Mission Control restarted during playback.",
  "deadline-expired": "Saved because spoken playback did not finish in time.",
  "unstaged": "Saved from the written reply with no spoken version.",
};

/**
 * Content-free delivery diagnostic outcomes recorded on `operator_request_deliveries.reply_outcome`,
 * including outcomes with no retained Reply row. Records "playback-finished", never "heard".
 * Append-only.
 */
export const REPLY_DIAGNOSTIC_OUTCOMES = [
  "playback-finished",
  "filed",
  "filed-held",
  "out-of-scope",
  "report-bound",
  "storage-failed",
  "preview-disabled",
  "handled-held-playback",
] as const;
export type ReplyDiagnosticOutcome = (typeof REPLY_DIAGNOSTIC_OUTCOMES)[number];

/** Upper bound on in-memory content-free reply storage failures published to dashboards. */
export const MAX_REPLY_DELIVERY_FAILURES = 32;

/**
 * Content-free failure notice when a confirmed final could not be saved to `voice_replies`
 * after bounded retries. Never holds written or spoken reply text.
 */
export interface VoiceReplyDeliveryFailure {
  id: string;
  sessionId: string;
  authorName: string;
  reason: "storage-failed";
  failedAt: number;
}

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
  /**
   * Stable opaque conversation key derived from verified native binding, work episode and
   * resident run continuity. Never exposes raw `caller_identity`, PID or cwd.
   */
  conversationKey?: string;
  /** Bounded safe reason why this Reply was filed, when known under Focused Inbox. */
  deliveryReason?: ReplyDeliveryReason | null;
}

/** A speaker whose Replies are muted: hidden from the section and the figure, never marked read. */
export interface ReplyMute {
  sourceKey: string;
  authorName: string;
  mutedAt: number;
}

/**
 * How a Reply left the inbox: Mark read, a report bound to its request, a sent reply, a
 * dispatched follow-up task, or proven complete playback of its matching held audio line.
 * Append-only: stored in `voice_replies.handled_by`.
 */
export const REPLY_HANDLED_BY = ["read", "report", "reply", "follow-up", "held-playback"] as const;
export type ReplyHandledBy = (typeof REPLY_HANDLED_BY)[number];

/** Why a Reply was removed from the live inbox list (`voice_reply_remove`). */
export const REPLY_REMOVAL_REASONS = [...REPLY_HANDLED_BY, "expired", "disabled"] as const;
export type ReplyRemovalReason = (typeof REPLY_REMOVAL_REASONS)[number];

/** Safe UI copy for why a Reply vanished while the operator had a draft open. */
export const REPLY_REMOVAL_REASON_LABELS: Record<ReplyRemovalReason, string> = {
  read: "Marked read.",
  report: "Replaced by a report.",
  reply: "Answered in another window.",
  "follow-up": "Follow-up task started.",
  "held-playback": "Cleared after held spoken playback finished.",
  expired: "Expired past reply retention.",
  disabled: "Inbox replies were turned off.",
};

export const ReplyMuteRequestSchema = z.object({ sourceKey: SpeakerSourceKeySchema }).strict();

/** Maximum number of distinct Reply IDs accepted per `POST /api/voice/replies/read-batch` transaction. */
export const VOICE_REPLY_READ_BATCH_LIMIT = 1000;

/** Bounded format for deterministic snapshot tokens (`v1:<64 lowercase hex>`). */
export const VOICE_REPLY_SNAPSHOT_TOKEN_RE = /^v1:[0-9a-f]{64}$/;

/**
 * `POST /api/voice/replies/read-batch`: mark an explicit captured subset of unread Replies in one
 * conversation group read. Rejects duplicate IDs, oversized batches, missing group keys, or
 * malformed snapshot tokens before touching storage.
 */
export const VoiceReplyReadBatchSchema = z.object({
  ids: z.array(z.string().trim().min(1, "reply id cannot be empty").max(200))
    .min(1, "at least one reply id is required")
    .max(VOICE_REPLY_READ_BATCH_LIMIT, `at most ${VOICE_REPLY_READ_BATCH_LIMIT} replies can be marked read per request`)
    .refine(ids => new Set(ids).size === ids.length, "duplicate reply ids are not allowed"),
  groupKey: z.string().trim().min(1, "groupKey is required").max(256),
  snapshotToken: z.string().regex(VOICE_REPLY_SNAPSHOT_TOKEN_RE, "snapshotToken is invalid"),
}).strict();
export type VoiceReplyReadBatchRequest = z.infer<typeof VoiceReplyReadBatchSchema>;
