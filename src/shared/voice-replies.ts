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
// A path: a slash between two names (src/app, foo/bar), a leading /, ./, ../ or ~/ before a name
// (/etc, ./build), or a drive letter.
const PATH = /[\p{L}\p{N}_.-]\/[\p{L}\p{N}_.-]|(?:^|[\s("'])(?:\.{1,2}|~)?\/[\p{L}\p{N}_.~-]|\b[A-Za-z]:\\/u;
// Only the standalone English conjunction "and/or" is exempted under strict coverage. Any slash
// bordered by path, quote or word characters (src/and/or/file, /and/or, "and/or", foo/bar) stays vetoed.
const STANDALONE_AND_OR = /(?<![\p{L}\p{N}_./\-"'])and\/or(?![\p{L}\p{N}_./\-"'])/giu;
const RAW_HTML_TAG = /<\/?[a-z][a-z0-9-]*(?:\s[^<>\n]*)?\/?>/iu;
const FOOTNOTE_REF = /\[\^[^[\]\s]+\]/u;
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
 *
 * When `narrowAndOr` is true (Focused Inbox Phase 2), the standalone conjunction "and/or" is not
 * treated as a path while unfamiliar slash tokens remain vetoed, and raw HTML tags or footnotes
 * are also vetoed.
 */
export function replyHoldsUnspokenContent(text: string, options: { narrowAndOr?: boolean } = {}): boolean {
  if ([SCHEME_LINK, MARKDOWN_LINK, IMAGE, FENCE, INLINE_CODE, TABLE].some(rule => rule.test(text))) return true;
  if (holdsBareLink(text)) return true;
  const pathInput = options.narrowAndOr ? text.replace(STANDALONE_AND_OR, "and or") : text;
  if (PATH.test(pathInput)) return true;
  // Strikethrough (`~~...~~`) conveys withdrawn text that plain speech cannot represent reliably.
  if (options.narrowAndOr && (RAW_HTML_TAG.test(text) || FOOTNOTE_REF.test(text) || text.includes("~~"))) return true;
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
  | "unspoken-structure"
  | "unmatched-number"
  | "polarity-mismatch"
  | "unspoken-qualification"
  | "unspoken-action"
  | "unspoken-verification"
  | "uncertain-paraphrase";

const CONTRACTIONS: ReadonlyMap<string, readonly string[]> = new Map([
  ["aren't", ["are", "not"]], ["can't", ["cannot"]], ["cannot", ["cannot"]], ["couldn't", ["could", "not"]],
  ["didn't", ["did", "not"]], ["doesn't", ["does", "not"]], ["don't", ["do", "not"]], ["hadn't", ["had", "not"]],
  ["hasn't", ["has", "not"]], ["haven't", ["have", "not"]], ["i'll", ["i", "will"]], ["i'm", ["i", "am"]],
  ["i've", ["i", "have"]], ["isn't", ["is", "not"]], ["it's", ["it", "is"]], ["let's", ["let", "us"]],
  ["shouldn't", ["should", "not"]], ["that's", ["that", "is"]], ["there's", ["there", "is"]],
  ["they're", ["they", "are"]], ["they've", ["they", "have"]], ["wasn't", ["was", "not"]], ["we'll", ["we", "will"]],
  ["we're", ["we", "are"]], ["we've", ["we", "have"]], ["weren't", ["were", "not"]], ["what's", ["what", "is"]],
  ["who's", ["who", "is"]], ["won't", ["will", "not"]], ["wouldn't", ["would", "not"]], ["you're", ["you", "are"]],
  ["you've", ["you", "have"]],
]);

const ONES_WORDS: ReadonlyMap<string, number> = new Map([
  ["zero", 0], ["one", 1], ["two", 2], ["three", 3], ["four", 4], ["five", 5], ["six", 6], ["seven", 7], ["eight", 8], ["nine", 9],
  ["ten", 10], ["eleven", 11], ["twelve", 12], ["thirteen", 13], ["fourteen", 14], ["fifteen", 15], ["sixteen", 16],
  ["seventeen", 17], ["eighteen", 18], ["nineteen", 19],
]);
const TENS_WORDS: ReadonlyMap<string, number> = new Map([
  ["twenty", 20], ["thirty", 30], ["forty", 40], ["fifty", 50], ["sixty", 60], ["seventy", 70], ["eighty", 80], ["ninety", 90],
]);

const NEGATION_AND_FAILURE_TOKENS = new Set([
  "no", "not", "never", "none", "nothing", "neither", "nor", "without", "cannot",
  "fail", "failed", "failing", "failure", "failures", "broken", "refused", "rejected",
  "denied", "blocked", "unable", "error", "errors", "crash", "crashed", "timeout",
  "aborted", "cancelled", "canceled", "untested", "unverified", "skipped", "incomplete",
  "missing", "wrong", "invalid", "unsafe", "minus", "negative",
]);

const POSITIVE_OUTCOME_TOKENS = new Set([
  "passed", "passing", "pass", "succeeded", "success", "green", "clean", "ready",
  "fixed", "resolved", "merged", "approved", "complete", "completed",
]);

const QUALIFICATION_TOKENS = new Set([
  "except", "however", "although", "though", "unless", "caveat", "caveats", "warning",
  "warnings", "caution", "note", "notes", "but", "yet", "still", "only", "partial",
  "partially", "flaky", "limited", "limitation", "limitations", "pending", "waiting",
  "remaining", "left", "workaround", "regression", "risk", "risks", "otherwise", "instead",
  "unfortunately", "degraded", "fallback", "stale",
]);

const ACTION_TOKENS = new Set([
  "todo", "next", "need", "needs", "needed", "must", "should", "please", "review",
  "approve", "merge", "rerun", "retry", "check", "verify", "confirm", "followup",
  "action", "manually", "manual", "deploy", "restart", "install", "update", "fix",
  "rebase", "push", "open", "run", "wait",
]);

const VERIFICATION_TOKENS = new Set([
  "commit", "sha", "pr", "pull", "issue", "branch", "tag", "build", "job", "check",
  "checks", "test", "tests", "spec", "specs", "suite", "lint", "typecheck", "coverage",
  "log", "logs", "trace", "diff", "exit", "status", "code", "line", "lines", "file",
  "files", "port", "endpoint", "route", "schema", "migration", "version", "http",
  "https", "url", "link", "ci", "pipeline", "workflow", "canary", "staging", "prod",
  "production",
]);

const CLAUSE_BREAK = "\n";

const OPERATOR_CANONICAL: ReadonlyMap<string, string> = new Map([
  ["\u2264", "<="],
  ["\u2265", ">="],
  ["\u2260", "!="],
]);

// Closed-list capitalization helper: allows expanding ordinary English contractions ("Don't")
// and small cardinal words ("Three") at sentence start without folding arbitrary identifiers
// ("Prod", "Staging", "MODE") to lowercase.
const PLAIN_TITLE_OR_LOWER = /^(?:\p{Lu}?\p{Ll}+(?:'\p{Ll}+)?)$/u;

// Line-start Markdown list markers ("- ", "+ ") must not be stripped when they can be a numeric
// sign ("- 5 dollars", "-  5 dollars", "- \u00A05 volts", "- ５ volts", "+ $5", "- .5", "- five dollars").
// Consume the entire horizontal whitespace run (`(?![ \t\u00A0])`) before checking so the regex cannot backtrack around it.
const SIGNED_VALUE_LOOKAHEAD = String.raw`(?![ \t\u00A0]*(?:[$€£¥][ \t\u00A0]*)?(?:\.?\p{Nd}|[+-]|(?:zero|one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|million|billion)(?![\p{L}\p{N}\p{M}])))`;
const LINE_START_PREFIX_WITH_START = new RegExp(
  String.raw`(?:^|(?<=\n))[ \t]{0,3}(?:#{1,6}[ \t]+|>[ \t]*|\*[ \t]+|[-+][ \t]+(?![ \t\u00A0])` + SIGNED_VALUE_LOOKAHEAD + `)`,
  "giu",
);
const LINE_START_PREFIX_AFTER_NEWLINE = new RegExp(
  String.raw`(?<=\n)[ \t]{0,3}(?:#{1,6}[ \t]+|>[ \t]*|\*[ \t]+|[-+][ \t]+(?![ \t\u00A0])` + SIGNED_VALUE_LOOKAHEAD + `)`,
  "giu",
);

const WORD_CHAR = /[\p{L}\p{N}\p{M}]/u;

interface CoverageSegment {
  quoted: boolean;
  text: string;
  startsAtLineStart: boolean;
}

/**
 * Split text into alternating prose and exact quoted literal segments BEFORE any prose
 * normalization runs, in strict O(n) time. Preserves exact internal whitespace, punctuation,
 * formatting characters (such as `"use *beta*"` or `"dry  run"`), and casing inside quoted spans.
 */
function splitQuotedSegments(text: string): CoverageSegment[] {
  const segments: CoverageSegment[] = [];
  let cursor = 0;
  let proseStart = 0;
  let proseStartsAtLineStart = true;
  let noMoreDouble = false;
  let noMoreSingle = false;

  const flushProse = (end: number) => {
    if (end > proseStart) {
      segments.push({
        quoted: false,
        text: text.slice(proseStart, end),
        startsAtLineStart: proseStartsAtLineStart,
      });
    }
  };

  while (cursor < text.length) {
    const ch = text[cursor]!;
    const isDoubleOpen = ch === "\"" || ch === "\u201C";
    const isSingleOpen = ch === "'" || ch === "\u2018";
    if (!isDoubleOpen && !isSingleOpen) {
      cursor++;
      continue;
    }
    if (isDoubleOpen && noMoreDouble) {
      cursor++;
      continue;
    }
    if (isSingleOpen) {
      if (noMoreSingle) {
        cursor++;
        continue;
      }
      const prev = cursor > 0 ? text[cursor - 1]! : "";
      // Word-internal or trailing apostrophes ("don't", "tests'", "5'") do not open a quoted literal.
      if (prev && WORD_CHAR.test(prev)) {
        cursor++;
        continue;
      }
    }
    // Scan forward for matching unescaped closing quote. If none exists, memoize so worst-case work stays O(n).
    let close = -1;
    let escaped = false;
    for (let j = cursor + 1; j < text.length; j++) {
      const c = text[j]!;
      if (escaped) {
        escaped = false;
        continue;
      }
      if (c === "\\") {
        escaped = true;
        continue;
      }
      if (isDoubleOpen) {
        if (c === "\"" || c === "\u201D") {
          close = j;
          break;
        }
      } else if (c === "'" || c === "\u2019") {
        const next = j + 1 < text.length ? text[j + 1]! : "";
        // Do not close a single-quoted span on an internal contraction apostrophe ("'don't'").
        if (next && WORD_CHAR.test(next)) continue;
        close = j;
        break;
      }
    }
    if (close === -1) {
      if (isDoubleOpen) noMoreDouble = true;
      else noMoreSingle = true;
      cursor++;
      continue;
    }
    flushProse(cursor);
    const quoteChar = isDoubleOpen ? "\"" : "'";
    const inner = text.slice(cursor + 1, close);
    segments.push({
      quoted: true,
      text: `\0Q${quoteChar}${inner}${quoteChar}`,
      startsAtLineStart: false,
    });
    cursor = close + 1;
    proseStart = cursor;
    proseStartsAtLineStart = false;
  }
  flushProse(text.length);
  return segments;
}

function expandClosedContraction(token: string, atSentenceStart: boolean): readonly string[] | null {
  if (!PLAIN_TITLE_OR_LOWER.test(token)) return null;
  const lower = token.toLowerCase();
  if (lower !== token && !atSentenceStart) return null;
  const expanded = CONTRACTIONS.get(lower);
  if (!expanded) return null;
  if (lower !== token) {
    const first = expanded[0]!;
    return [first.charAt(0).toUpperCase() + first.slice(1), ...expanded.slice(1)];
  }
  return expanded;
}

function cardinalWordValue(word: string, atSentenceStart: boolean, table: ReadonlyMap<string, number>): number | undefined {
  if (!PLAIN_TITLE_OR_LOWER.test(word)) return undefined;
  const lower = word.toLowerCase();
  if (lower !== word && !atSentenceStart) return undefined;
  return table.get(lower);
}

/**
 * Normalize prose into a linear token sequence for conservative coverage checks. Captures quoted
 * literals verbatim before prose normalization, strips only proven incidental Markdown formatting
 * (headings, quote/list markers that cannot be numeric signs, paired word emphasis, ordinary
 * punctuation) and normalizes standalone "and/or", closed-list contractions and small English
 * cardinals, while preserving exact token casing, commas, quotation contents, clause/sentence
 * boundaries, numeric signs and comparison/math/currency symbols so limits, negation scope,
 * arguments or case-sensitive values cannot silently drop or shift.
 */
function tokenizeForCoverage(text: string): string[] {
  const segments = splitQuotedSegments(text);
  const raw: string[] = [];
  const rawQuoted: boolean[] = [];
  // Preserve exponentiation/comparison/equality operators, unary & separated numeric signs
  // ("- 5", "− 5", "- ５", "- $5", "$ -5", "-.5"), leading-dot decimals (".5"), subtraction &
  // ranges ("8-3", "x-y", "8000–8005"), factorial ("5!"), grouping brackets, commas, colons
  // ("Do not: Restart" vs "Do not. Restart"), unmatched quotes, question marks ("Deploy to production?"
  // vs "Deploy to production."), Unicode combining marks ("cafe\u0301" vs "cafe"),
  // currency/percentages/per-mille/per-ten-thousand, clause/sentence breaks, and Unicode/math symbols.
  const tokenPattern = /\*\*|<=|>=|!==|===|!=|==|~=|(?<![\p{L}\p{N}\p{M}])(?:[+-][ \t\u00A0]*(?:[$€£¥][ \t\u00A0]*)?|[$€£¥][ \t\u00A0]*[+-][ \t\u00A0]*)(?:\p{Nd}+(?:[.:,]\p{Nd}+)*|\.\p{Nd}+)[%‰‱]?|(?<![\p{L}\p{N}\p{M}])[$€£¥][ \t\u00A0]*(?:\p{Nd}+(?:[.:,]\p{Nd}+)*|\.\p{Nd}+)[%‰‱]?|(?<![\p{L}\p{N}\p{M}])\.\p{Nd}+[%‰‱]?|\p{Nd}+(?:[.:,]\p{Nd}+)*[%‰‱]?|(?<=\p{Nd})!|[\p{L}\p{N}\p{M}]+(?:'[\p{L}\p{N}\p{M}]+)*|\?+|[.!;\n]+|[,:]|["'\-*_\u2013\u2014()[\]{}]|[\p{S}%‰‱&@#/\\]/gu;

  for (const segment of segments) {
    if (segment.quoted) {
      raw.push(segment.text);
      rawQuoted.push(true);
      continue;
    }
    const prefixPattern = segment.startsAtLineStart ? LINE_START_PREFIX_WITH_START : LINE_START_PREFIX_AFTER_NEWLINE;
    const plain = segment.text
      .normalize("NFC")
      .replace(STANDALONE_AND_OR, "and or")
      .replace(prefixPattern, "")
      .replace(/[\u2018\u2019]/gu, "'")
      .replace(/[\u201C\u201D]/gu, "\"")
      .replace(/\uFF1F/gu, "?")
      .replace(/(?<![\p{L}\p{N}])\u2212[ \t]*(?=\p{L})/gu, "minus ")
      .replace(/\u2212/gu, "-")
      // Strip only paired bold/italic Markdown emphasis flanking prose words, leaving strikethrough
      // (`~~`), exponentiation (`2**3`, `x**y`), multiplication (`2 * 3`), ranges (`8000–8005`), and
      // underscores inside identifiers (`foo_bar`) intact. Because the negated body class excludes
      // `*`, `_`, and `\n`, candidate emphasis spans cannot overlap and matching stays O(n).
      .replace(/(^|[\s(])(\*\*|__)(?=\p{L})([^*\n_]+?)\2(?=[\s).,!?;:]|$)/gu, "$1$3")
      .replace(/(^|[\s(])([*_])(?=\p{L})([^*\n_]+?)\2(?=[\s).,!?;:]|$)/gu, "$1$3");

    for (const match of plain.matchAll(tokenPattern)) {
      const token = match[0];
      if (token === ",") {
        if (raw.length > 0 && raw.at(-1) !== "," && raw.at(-1) !== CLAUSE_BREAK && raw.at(-1) !== "?") {
          raw.push(",");
          rawQuoted.push(false);
        }
        continue;
      }
      if (/^\?+$/u.test(token)) {
        if (raw.at(-1) !== "?") {
          raw.push("?");
          rawQuoted.push(false);
        }
        continue;
      }
      if (token === ":") {
        if (raw.length > 0 && raw.at(-1) !== CLAUSE_BREAK && raw.at(-1) !== "?") {
          raw.push(":");
          rawQuoted.push(false);
        }
        continue;
      }
      if (token === "!" && match.index !== undefined && match.index > 0 && /\p{Nd}/u.test(plain[match.index - 1]!)) {
        raw.push("!");
        rawQuoted.push(false);
        continue;
      }
      if (/^[.!;\n]+$/u.test(token)) {
        if (raw.length > 0 && raw.at(-1) !== CLAUSE_BREAK && raw.at(-1) !== "?") {
          raw.push(CLAUSE_BREAK);
          rawQuoted.push(false);
        }
        continue;
      }
      const canonicalOp = OPERATOR_CANONICAL.get(token);
      if (canonicalOp) {
        raw.push(canonicalOp);
        rawQuoted.push(false);
        continue;
      }
      if (/^(?:[+-]|[$€£¥]).*\p{Nd}/u.test(token)) {
        const compact = token.replace(/[ \t\u00A0]+/gu, "");
        raw.push(compact.replace(/^([$€£¥])([+-])/u, "$2$1"));
        rawQuoted.push(false);
        continue;
      }
      const atSentenceStart = raw.length === 0 || raw.at(-1) === CLAUSE_BREAK || raw.at(-1) === "?";
      const expanded = expandClosedContraction(token, atSentenceStart);
      if (expanded) {
        for (const part of expanded) {
          raw.push(part);
          rawQuoted.push(false);
        }
      } else {
        raw.push(token);
        rawQuoted.push(false);
      }
    }
  }
  while (raw.length > 0 && !rawQuoted.at(-1) && (raw.at(-1) === CLAUSE_BREAK || raw.at(-1) === ",")) {
    raw.pop();
    rawQuoted.pop();
  }
  const normalized: string[] = [];
  for (let i = 0; i < raw.length; i++) {
    const word = raw[i]!;
    if (rawQuoted[i]) {
      normalized.push(word);
      continue;
    }
    if (word === CLAUSE_BREAK) {
      if (normalized.length > 0 && normalized.at(-1) !== CLAUSE_BREAK && normalized.at(-1) !== "?") normalized.push(CLAUSE_BREAK);
      continue;
    }
    const atSentenceStart = normalized.length === 0 || normalized.at(-1) === CLAUSE_BREAK || normalized.at(-1) === "?";
    const tens = cardinalWordValue(word, atSentenceStart, TENS_WORDS);
    if (tens !== undefined) {
      const next = !rawQuoted[i + 1] ? raw[i + 1] : undefined;
      const ones = next !== undefined ? cardinalWordValue(next, false, ONES_WORDS) : undefined;
      if (ones !== undefined && ones >= 1 && ones <= 9) {
        normalized.push(String(tens + ones));
        i++;
        continue;
      }
      normalized.push(String(tens));
      continue;
    }
    const ones = cardinalWordValue(word, atSentenceStart, ONES_WORDS);
    if (ones !== undefined) {
      normalized.push(String(ones));
      continue;
    }
    normalized.push(word);
  }
  while (normalized.at(-1) === CLAUSE_BREAK) normalized.pop();
  return normalized;
}

function isNumericToken(token: string): boolean {
  return /\p{Nd}/u.test(token);
}

/**
 * Pure coverage decision shared by immediate playback, destination cues and held replay.
 *
 * Legacy mode (`strict: false`, default when `focused-inbox` is off): requires `covers: true`,
 * non-cue, longest supplied version and no structural veto (`replyHoldsUnspokenContent`).
 *
 * Strict mode (`strict: true`, active under `focused-inbox`): evaluates the entire written final
 * before truncation, narrows only standalone "and/or" while keeping unfamiliar slash tokens vetoed,
 * and conservatively rejects unmatched numbers, polarity/negation contradictions, unspoken
 * qualifications, remaining steps, verification references and uncertain paraphrases in linear time.
 */
export function evaluateReplyCoverage(
  reply: { covers: boolean; takeaway: string | null; spokenAnswer: string | null },
  spoken: ReplySpokenVersion,
  writtenText: string,
  options: { strict?: boolean } = {},
): { complete: boolean; reason: ReplyCoverageReason | null } {
  if (!reply.covers) return { complete: false, reason: "covers-absent" };
  if (spoken === "cue") return { complete: false, reason: "cue-only" };
  if (spoken !== longestSuppliedVersion(reply)) return { complete: false, reason: "shortened-version" };
  if (!options.strict) {
    return replyHoldsUnspokenContent(writtenText)
      ? { complete: false, reason: "unspoken-structure" }
      : { complete: true, reason: null };
  }
  const spokenText = (spoken === "spoken-answer" ? reply.spokenAnswer : reply.takeaway)?.trim() ?? "";
  if (!spokenText) return { complete: false, reason: "missing-spoken-text" };
  if (replyHoldsUnspokenContent(writtenText, { narrowAndOr: true })) {
    return { complete: false, reason: "unspoken-structure" };
  }
  const writtenTokens = tokenizeForCoverage(writtenText);
  const spokenTokens = tokenizeForCoverage(spokenText);
  const writtenWords = writtenTokens.filter(token => token !== CLAUSE_BREAK);
  const spokenWords = spokenTokens.filter(token => token !== CLAUSE_BREAK);
  if (writtenWords.length === 0 || spokenWords.length === 0) {
    return { complete: false, reason: "uncertain-paraphrase" };
  }
  const writtenSet = new Set(writtenWords);
  const spokenSet = new Set(spokenWords);
  const writtenLowerSet = new Set(writtenWords.map(token => token.toLowerCase()));
  const spokenLowerSet = new Set(spokenWords.map(token => token.toLowerCase()));

  for (const token of writtenSet) {
    if (isNumericToken(token) && !spokenSet.has(token)) {
      return { complete: false, reason: "unmatched-number" };
    }
  }
  for (const token of spokenSet) {
    if (isNumericToken(token) && !writtenSet.has(token)) {
      return { complete: false, reason: "unmatched-number" };
    }
  }

  let hasNegation = false;
  for (const token of writtenLowerSet) {
    if (NEGATION_AND_FAILURE_TOKENS.has(token)) {
      hasNegation = true;
      if (!spokenLowerSet.has(token)) return { complete: false, reason: "polarity-mismatch" };
    }
  }
  for (const token of spokenLowerSet) {
    if (NEGATION_AND_FAILURE_TOKENS.has(token)) {
      hasNegation = true;
      if (!writtenLowerSet.has(token)) return { complete: false, reason: "polarity-mismatch" };
    }
    if (POSITIVE_OUTCOME_TOKENS.has(token) && !writtenLowerSet.has(token)) {
      return { complete: false, reason: "polarity-mismatch" };
    }
  }

  for (const token of writtenLowerSet) {
    if (QUALIFICATION_TOKENS.has(token) && !spokenLowerSet.has(token)) {
      return { complete: false, reason: "unspoken-qualification" };
    }
  }
  for (const token of writtenLowerSet) {
    if (ACTION_TOKENS.has(token) && !spokenLowerSet.has(token)) {
      return { complete: false, reason: "unspoken-action" };
    }
  }
  for (const token of writtenLowerSet) {
    if (VERIFICATION_TOKENS.has(token) && !spokenLowerSet.has(token)) {
      return { complete: false, reason: "unspoken-verification" };
    }
  }

  // Exact linear comparison of tokens (preserving articles, literal quoted arguments, case-sensitive
  // values, commas, and clause/sentence breaks) so speech cannot drop words inside arguments,
  // alter case-sensitive technical identifiers, or shift negation scope.
  if (writtenTokens.length !== spokenTokens.length) {
    return { complete: false, reason: hasNegation ? "polarity-mismatch" : "uncertain-paraphrase" };
  }
  for (let i = 0; i < writtenTokens.length; i++) {
    if (writtenTokens[i] !== spokenTokens[i]) {
      return { complete: false, reason: hasNegation ? "polarity-mismatch" : "uncertain-paraphrase" };
    }
  }
  return { complete: true, reason: null };
}

/**
 * O1 option A: a reply is fully spoken only when the agent attested `covers: true`, the line that
 * played was the longest version it supplied (not a shorter fallback, and never the generic cue),
 * and the written reply holds nothing a spoken version cannot carry. Whether the line played to
 * its end is the caller's half: a line that did not is never complete.
 */
export function replyComplete(
  reply: { covers: boolean; takeaway: string | null; spokenAnswer: string | null },
  spoken: ReplySpokenVersion,
  writtenText: string,
  options: { strict?: boolean } = {},
): boolean {
  return evaluateReplyCoverage(reply, spoken, writtenText, options).complete;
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
