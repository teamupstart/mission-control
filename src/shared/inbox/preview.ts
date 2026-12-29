// Safe, deterministic written preview for individual Inbox Replies and Reports.
//
// Browser-safe and React-free. Never mutates or writes back to the original Markdown; produces a
// bounded Concise (up to 2 sentences) or Detailed (up to 5 sentences) reading alongside separately
// visible material exceptions, useful references, and an explicit overflow label whenever anything
// remains in the full original text.

import { unified } from "unified";
import remarkParse from "remark-parse";
import { MARKDOWN_REMARK_PLUGINS } from "../markdown-config.ts";
import { plainLinkText } from "../inbox-links.ts";
import type { ReportBrief } from "../reports.ts";
import type { InboxWrittenDetail } from "./written-detail.ts";

export type InboxPreviewReference =
  | { kind: "url"; label: string; href: string }
  | { kind: "path"; label: string };

export interface InboxWrittenPreview {
  detail: InboxWrittenDetail;
  /** First meaningful plain-text line, safe for single-line list titles/subtitles. */
  headline: string;
  /** Preview prose within the active detail target (2 sentences concise, 5 detailed). */
  lead: string;
  /** Material exceptions, caveats, failures, or remaining steps that appeared after `lead`. */
  exceptions: readonly string[];
  /** Actionable HTTP(S) links and code/file path references surfaced from the original text. */
  references: readonly InboxPreviewReference[];
  /** True whenever any prose, code block, table, image, or caveat is omitted from the preview. */
  hasOverflow: boolean;
  /** Human-readable overflow label when `hasOverflow` is true, or null when everything fits. */
  overflowLabel: string | null;
  sentenceCount: number;
  shownSentenceCount: number;
  /** True when the original contains code blocks (fenced or indented), Markdown tables, or images. */
  hasStructuredContent: boolean;
}

const PREVIEW_BUDGET: Record<InboxWrittenDetail, { sentences: number; chars: number }> = {
  concise: { sentences: 2, chars: 280 },
  detailed: { sentences: 5, chars: 760 },
};

/** The list row's own character budget. */
export const LIST_PREVIEW_CHARS: Record<InboxWrittenDetail, number> = { concise: 120, detailed: 180 };

const MAX_EXCEPTIONS = 4;
const MAX_URL_REFS = 4;
const MAX_PATH_REFS = 4;

/** Tier 1: concrete failures, blockers, or hard constraints that take top priority in caveats and list rows. */
const HARD_FAILURE_SOURCE =
  "\\b(?:error|errors|fail|failed|failing|failure|failures|blocked|blocker|blockers|broken|crash|crashed|crashes|crashing|aborted|cancell?ed|did not|didn't|could not|couldn't|cannot|can't|unable|must stay|must not|timeout|timed out|regression|regressions|conflict|conflicts|mismatch|flaky|unresolved|rollback|rolled back|reverted|rejected|refused|denied|declined|corrupt|corrupted|unauthorized|forbidden)\\b";

/**
 * Tier 2: negations, reversals, dry-run/read-only/non-production modes, and unapplied/unchanged states
 * that can invert or qualify a positive lead (for example, "No production changes were applied.").
 */
const NEGATION_REVERSAL_SOURCE =
  "\\bno\\b(?!\\.\\s*\\d)|\\b(?:none|nothing|never|neither|nor|without|zero|not|dry[\\s-]run|no[\\s-]?op|noop|non[\\s-]prod(?:uction)?|read[\\s-]only|simulat(?:ed|ion|ing)|mocked|stubbed|sandbox(?:ed)?|unapplied|unchanged|untouched|unmerged|unpublished|uncommitted|unpushed|undeployed|unreleased|unsaved|preview[\\s-]only|check[\\s-]only|plan[\\s-]only|test[\\s-]only|staging[\\s-]only|local[\\s-]only|dev[\\s-]only|canary[\\s-]only)\\b|\\b[a-z]+n['’]t\\b";

/**
 * Tier 3: scope restrictions, deferred/pending/gated states, state-retention phrases, and secondary
 * caveat actions that still matter to the operator when omitted from the lead.
 */
const SOFT_QUALIFICATION_SOURCE =
  "\\b(?:skipped|skip|todo|fixme|remaining|still running|not run|not tested|manual|manually|action required|needs? (?:review|approval|confirmation|follow[\\s-]up|attention|restart)|requires? (?:review|approval|confirmation|sign[\\s-]off|restart|migration)|retry|retries|unverified|untested|unfinished|incomplete|inactive|disabled|only|partial|partially|limited to|scoped to|restricted to|deferred|postponed|delayed|paused|pending|awaiting|awaits|waiting (?:for|on)|held|gated|behind a (?:feature )?flag|queued|omitted|excluded|ignored|bypassed|degraded|stale|deprecated)\\b|\\b(?:stays?|remains?|kept|keeps?|left|still)\\s+(?:on|off|disabled|paused|unchanged|untouched|unapplied|unmerged|inactive|pending|open|active|using|serving|pointing|at|awaiting|needs?|requires?)\\b|\\b(?:previous|prior|old(?:er)?)\\s+(?:build|release|version|cluster|revision|image|binary|schema|state|behavior|config|configuration|deployment)\\b";

/** What a headline or list row says when the text is only code or a table. */
const STRUCTURED_ONLY_LABEL = "Formatted code or table";

/** Contrastive or qualifying discourse markers (for example "However,", "But", "Note:"). */
const DISCOURSE_CAVEAT_SOURCE =
  "\\b(?:warn|warning|warnings|caveat|caveats|exception|exceptions|however|caution|but|yet|although|though|except|unless|instead|nevertheless|nonetheless|limitation|limitations|restriction|restrictions|note that|important:)\\b|(?:^|\\s)note:";

/** Lead makes a positive completion or success claim that an omitted operational-target sentence could qualify. */
const POSITIVE_OUTCOME_LEAD_RE =
  /\b(?:succeeded|succeeds|passed|pass|passes|deployed|completed|finished|merged|published|shipped|promoted|migrated|applied|updated|ready|green|cleanly)\b/i;

/** Operational blast-radius or rollout targets that are preserved when omitted after a positive outcome lead. */
const OPERATIONAL_TARGET_SOURCE =
  "\\b(?:production|prod|live traffic|live users|customers|rollout|feature flag|canary|cutover)\\b";

const HARD_FAILURE_RE = new RegExp(HARD_FAILURE_SOURCE, "gi");
const HARD_FAILURE_TEST_RE = new RegExp(HARD_FAILURE_SOURCE, "i");
/** Negated failure mentions (such as "No errors were found") must not earn hard-failure priority. */
const NEGATED_FAILURE_RE =
  /\b(?:no|none|zero|without|0)\s+(?:new\s+|known\s+|remaining\s+)?(?:errors?|failures?|blockers?|crashes?|timeouts?|regressions?|conflicts?|mismatches?)\b/gi;
const NEGATION_REVERSAL_TEST_RE = new RegExp(NEGATION_REVERSAL_SOURCE, "i");
const QUALIFICATION_RE = new RegExp(`${NEGATION_REVERSAL_SOURCE}|${SOFT_QUALIFICATION_SOURCE}`, "gi");
const OPERATIONAL_TARGET_RE = new RegExp(OPERATIONAL_TARGET_SOURCE, "gi");
const OPERATIONAL_TARGET_TEST_RE = new RegExp(OPERATIONAL_TARGET_SOURCE, "i");

/** Signals that a sentence carries a caveat, negation, qualification, warning, failure, or remaining action. */
const MATERIAL_EXCEPTION_RE = new RegExp(
  `${HARD_FAILURE_SOURCE}|${NEGATION_REVERSAL_SOURCE}|${SOFT_QUALIFICATION_SOURCE}|${DISCOURSE_CAVEAT_SOURCE}`,
  "i",
);

function matchAffirmativeHardFailures(text: string): RegExpExecArray[] {
  const negatedSpans: Array<[number, number]> = [];
  for (const match of text.matchAll(NEGATED_FAILURE_RE)) {
    if (match.index !== undefined) negatedSpans.push([match.index, match.index + match[0].length]);
  }
  const matches = Array.from(text.matchAll(HARD_FAILURE_RE));
  if (negatedSpans.length === 0) return matches;
  return matches.filter((match) => {
    const start = match.index ?? 0;
    const end = start + match[0].length;
    return !negatedSpans.some(([negStart, negEnd]) => start >= negStart && end <= negEnd);
  });
}

function hasAffirmativeHardFailure(text: string): boolean {
  const withoutNegated = text.replace(NEGATED_FAILURE_RE, " ");
  return HARD_FAILURE_TEST_RE.test(withoutNegated);
}

/**
 * Coarse outcome tone for local conversation summaries so conflicting sequences (such as an
 * earlier blocker or failure followed by a positive update, or a later correction) stay explicit
 * without ever manufacturing resolution.
 */
export type InboxOutcomeTone = "failure" | "positive" | "mixed" | "neutral";

export function classifyInboxOutcomeTone(text: string): InboxOutcomeTone {
  const hasFailure = hasAffirmativeHardFailure(text);
  const hasPositive = POSITIVE_OUTCOME_LEAD_RE.test(text);
  if (hasFailure && hasPositive) return "mixed";
  if (hasFailure) return "failure";
  if (hasPositive) return "positive";
  return "neutral";
}

function isMaterialQualification(sentence: string, positiveLead: boolean): boolean {
  return MATERIAL_EXCEPTION_RE.test(sentence) || (positiveLead && OPERATIONAL_TARGET_TEST_RE.test(sentence));
}

/** Common slash pairs that are English prose, never file paths. */
const NON_PATH_SLASH_WORDS = new Set([
  "and/or",
  "either/or",
  "yes/no",
  "true/false",
  "on/off",
  "pass/fail",
  "read/write",
  "in/out",
  "up/down",
  "he/she",
  "his/her",
  "s/he",
  "n/a",
  "w/o",
  "c/o",
  "i/o",
]);

/** Common abbreviations that should not split a sentence on their trailing period. */
const ABBREVIATION_END_RE = /\b(?:e\.g|i\.e|vs|etc|dr|mr|mrs|ms|no|fig|approx|min|max|dept|inc|ltd|st)\.$/i;

const MARKDOWN_PARSER = unified().use(remarkParse).use(MARKDOWN_REMARK_PLUGINS).freeze();

interface MdastNode {
  type: string;
  value?: string;
  url?: string;
  alt?: string | null;
  identifier?: string;
  children?: readonly MdastNode[];
}

function isSafeHttpUrl(raw: string): boolean {
  if (!/^https?:\/\/[^\s<>]+$/i.test(raw)) return false;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function cleanTrailingUrlPunctuation(raw: string): string {
  let url = raw;
  while (url.length > 0) {
    if (/[.,;:!?'"\]]$/.test(url)) {
      url = url.slice(0, -1);
      continue;
    }
    if (url.endsWith(")")) {
      const opens = (url.match(/\(/g) ?? []).length;
      const closes = (url.match(/\)/g) ?? []).length;
      if (closes > opens) {
        url = url.slice(0, -1);
        continue;
      }
    }
    break;
  }
  return url;
}

function containsImage(node: MdastNode): boolean {
  if (node.type === "image" || node.type === "imageReference") return true;
  return Boolean(node.children?.some(containsImage));
}

function collectProseText(node: MdastNode): string {
  if (node.type === "text" || node.type === "inlineCode") return node.value ?? "";
  if (node.type === "image" || node.type === "imageReference" || node.type === "html" || node.type === "delete") return "";
  if (node.type === "break") return " ";
  if (!node.children) return "";
  return node.children.map(collectProseText).join("");
}

function cleanProseText(raw: string): string {
  return raw.replace(/\s+/g, " ").trim();
}

function splitSentences(text: string): string[] {
  const normalized = text.replace(/\s+/g, " ").trim();
  if (!normalized) return [];
  const out: string[] = [];
  let start = 0;
  for (let i = 0; i < normalized.length; i++) {
    const ch = normalized[i]!;
    if (ch !== "." && ch !== "!" && ch !== "?") continue;
    const next = normalized[i + 1];
    // End of string or whitespace (optionally after a closing quote/bracket).
    const afterClose = next === '"' || next === "'" || next === ")" || next === "]" || next === "\u201d"
      ? normalized[i + 2]
      : next;
    const boundary = afterClose === undefined || /\s/.test(afterClose);
    if (!boundary) continue;
    const candidate = normalized.slice(start, i + 1).trim();
    if (ch === "." && ABBREVIATION_END_RE.test(candidate)) continue;
    const endIdx = (next === '"' || next === "'" || next === ")" || next === "]" || next === "\u201d") ? i + 2 : i + 1;
    const piece = normalized.slice(start, endIdx).trim();
    if (piece) out.push(piece);
    start = endIdx;
    while (start < normalized.length && /\s/.test(normalized[start]!)) start++;
    i = start - 1;
  }
  const tail = normalized.slice(start).trim();
  if (tail) out.push(tail);
  return out;
}

interface ExtractedBlocks {
  proseUnits: string[];
  hasStructuredContent: boolean;
  references: InboxPreviewReference[];
  extraReferences: number;
}

/**
 * Parse Markdown once with the shared GFM dialect (`MARKDOWN_REMARK_PLUGINS`, the same plugin list
 * used by `PlanView` and static report rendering) so fenced/indented code blocks, GFM tables
 * (including one-column tables), inline/reference images, and inline/reference links all follow
 * one interpretation before extracting prose, caveats, or references.
 */
function extractBlocks(markdown: string): ExtractedBlocks {
  const normalized = markdown.replace(/\r\n?/g, "\n");
  const tree = MARKDOWN_PARSER.parse(normalized) as unknown as MdastNode;

  const definitions = new Map<string, string>();
  const collectDefinitions = (node: MdastNode) => {
    // CommonMark: the first definition for an identifier always wins, even if its destination is
    // empty (`[id]: <>`) or uses a non-HTTP(S) scheme. Filter schemes only after resolution.
    if (node.type === "definition" && node.identifier) {
      const id = node.identifier.toLowerCase();
      if (!definitions.has(id)) definitions.set(id, node.url ?? "");
      return;
    }
    if (node.children) {
      for (const child of node.children) collectDefinitions(child);
    }
  };
  collectDefinitions(tree);

  const proseUnits: string[] = [];
  let hasStructuredContent = false;
  const urls: InboxPreviewReference[] = [];
  const seenUrls = new Set<string>();
  const paths: InboxPreviewReference[] = [];
  const seenPaths = new Set<string>();
  let extraReferences = 0;

  const pushUrl = (label: string, rawHref: string) => {
    const href = rawHref.trim();
    if (!isSafeHttpUrl(href) || seenUrls.has(href)) return;
    seenUrls.add(href);
    if (urls.length < MAX_URL_REFS) {
      const cleanLabel = label.trim() || href;
      urls.push({ kind: "url", label: cleanLabel, href });
    } else {
      extraReferences++;
    }
  };

  const addPathRef = (candidate: string) => {
    if (seenPaths.has(candidate)) return;
    seenPaths.add(candidate);
    if (paths.length < MAX_PATH_REFS) {
      paths.push({ kind: "path", label: candidate });
    } else {
      extraReferences++;
    }
  };

  /** Extract a bare prose or inline-code path using prose punctuation cleanup and slash heuristics. */
  const pushProsePath = (raw: string) => {
    const candidate = raw.replace(/[.,;:!?)]+$/, "").trim();
    if (!candidate || candidate.length > 160 || !candidate.includes("/")) return;
    const lower = candidate.toLowerCase();
    if (NON_PATH_SLASH_WORDS.has(lower)) return;
    // Require either a file extension or a known nested path depth to avoid prose fractions like "3/4".
    const hasExtension = /\.[A-Za-z][A-Za-z0-9]{0,9}(?:#L\d+(?:-L?\d+)?)?$/.test(candidate);
    const segments = candidate.split("/").filter(Boolean);
    if (!hasExtension && segments.length < 3) return;
    if (/^\d+(?:\/\d+)+$/.test(candidate)) return;
    addPathRef(candidate);
  };

  /**
   * Preserve an already-parsed explicit Markdown relative file link destination (including root-level
   * filenames like `package.json`, filenames with spaces like `docs/Release Notes.md`, and
   * punctuation-bearing paths like `fixtures/case.json)`) without prose punctuation stripping, while
   * still rejecting URI schemes, protocol-relative URLs, control/newline whitespace, and
   * fragment/query-only links.
   */
  const pushExplicitPath = (rawHref: string) => {
    const candidate = rawHref.trim().replace(/^\.\//, "");
    if (!candidate || candidate.length > 160 || /[\r\n\t]/.test(candidate)) return;
    if (candidate.startsWith("#") || candidate.startsWith("?") || candidate.startsWith("//")) return;
    if (/^[a-z][a-z0-9+.-]*:/i.test(candidate)) return;
    if (NON_PATH_SLASH_WORDS.has(candidate.toLowerCase()) || /^\d+(?:\/\d+)+$/.test(candidate)) return;
    const withoutAnchor = candidate.replace(/#L\d+(?:-L?\d+)?$/i, "");
    if (!withoutAnchor || withoutAnchor.endsWith("/")) return;
    const segments = withoutAnchor.split("/").filter(Boolean);
    const basename = segments[segments.length - 1] ?? "";
    const hasDirAndFile = withoutAnchor.includes("/") && segments.length >= 2;
    const hasRootFileExt = !withoutAnchor.includes("/") && /^[^/\r\n\t]+\.[A-Za-z][A-Za-z0-9]{0,9}[^/\r\n\t]*$/.test(basename);
    if (!hasDirAndFile && !hasRootFileExt) return;
    addPathRef(candidate);
  };

  const pushLinkDestination = (label: string, rawHref: string) => {
    const href = rawHref.trim();
    if (!href) return;
    if (isSafeHttpUrl(href)) {
      pushUrl(label, href);
      return;
    }
    pushExplicitPath(href);
  };

  const scanInline = (node: MdastNode) => {
    if (node.type === "image" || node.type === "imageReference" || node.type === "delete") {
      hasStructuredContent = true;
      return;
    }
    if (node.type === "html" || node.type === "code") {
      return;
    }
    if (node.type === "link") {
      const label = cleanProseText(collectProseText(node));
      if (node.url) pushLinkDestination(label, node.url);
      if (containsImage(node)) hasStructuredContent = true;
      return;
    }
    if (node.type === "linkReference") {
      const id = node.identifier?.toLowerCase();
      const url = id ? definitions.get(id) : undefined;
      const label = cleanProseText(collectProseText(node));
      if (url) pushLinkDestination(label, url);
      if (containsImage(node)) hasStructuredContent = true;
      return;
    }
    if (node.type === "inlineCode") {
      if (node.value) pushProsePath(node.value);
      return;
    }
    if (node.type === "text" && node.value) {
      for (const match of node.value.matchAll(/(?:^|[\s(<])((?:https?:\/\/)[^\s<>]+)/gi)) {
        const raw = match[1] ?? "";
        const href = cleanTrailingUrlPunctuation(raw);
        pushUrl(href, href);
      }
      const withoutUrls = node.value.replace(/https?:\/\/[^\s<>]+/gi, " ");
      for (const match of withoutUrls.matchAll(/(?:^|[\s(])([A-Za-z0-9._-]+(?:\/[A-Za-z0-9._@-]+)+(?:#L\d+(?:-L?\d+)?)?)/g)) {
        if (match[1]) pushProsePath(match[1]);
      }
      return;
    }
    if (node.children) {
      for (const child of node.children) scanInline(child);
    }
  };

  const walkBlock = (node: MdastNode) => {
    if (node.type === "code" || node.type === "table") {
      hasStructuredContent = true;
      return;
    }
    if (node.type === "definition" || node.type === "thematicBreak" || node.type === "html") {
      return;
    }
    if (node.type === "paragraph" || node.type === "heading") {
      scanInline(node);
      const text = cleanProseText(collectProseText(node));
      if (text) proseUnits.push(...splitSentences(text));
      return;
    }
    if (node.children) {
      for (const child of node.children) walkBlock(child);
    }
  };
  walkBlock(tree);

  return {
    proseUnits,
    hasStructuredContent,
    references: [...urls, ...paths],
    extraReferences,
  };
}

export function clampText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  const slice = text.slice(0, maxChars - 1);
  const space = slice.lastIndexOf(" ");
  const cut = space > Math.floor(maxChars * 0.6) ? slice.slice(0, space) : slice;
  return `${cut.replace(/[.,;:\s]+$/, "")}…`;
}

function anchorClauseStart(sentence: string, anchorIndex: number, maxLookback = 48): number {
  const lookbackStart = Math.max(0, anchorIndex - maxLookback);
  const before = sentence.slice(lookbackStart, anchorIndex);
  const clauseBreak = Math.max(
    before.lastIndexOf("; "),
    before.lastIndexOf(": "),
    before.lastIndexOf(", "),
    before.lastIndexOf(" - "),
  );
  if (clauseBreak >= 0) return lookbackStart + clauseBreak + 2;
  const space = before.indexOf(" ");
  return lookbackStart === 0 ? 0 : space >= 0 ? lookbackStart + space + 1 : anchorIndex;
}

function takeTail(text: string, maxLen: number): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxLen) return trimmed;
  const tailFloor = trimmed.length - maxLen;
  const tailWindow = trimmed.slice(tailFloor);
  const minRemain = Math.min(24, Math.floor(maxLen * 0.55));
  const breaks = [
    tailWindow.indexOf("; "),
    tailWindow.indexOf(": "),
    tailWindow.indexOf(", "),
    tailWindow.indexOf(" - "),
  ].filter((idx) => idx >= 0 && trimmed.length - (tailFloor + idx + 2) >= minRemain);
  const earliestBreak = breaks.length > 0 ? Math.min(...breaks) : -1;
  let start: number;
  if (earliestBreak >= 0) {
    start = tailFloor + earliestBreak + 2;
  } else {
    const space = tailWindow.indexOf(" ");
    start = space >= 0 ? tailFloor + space + 1 : tailFloor;
  }
  return trimmed.slice(start).trim();
}

/**
 * Bound a long caveat (already trimmed and longer than `maxChars`) by keeping both the opening
 * failure clause and either an uncovered interior failure or the trailing consequence, separated
 * by an ellipsis (`head … tail`).
 */
function clampHeadAndTail(
  trimmed: string,
  maxChars: number,
  preferredHeadChars: number,
  interiorAnchorIndex?: number,
): string {
  const sep = " … ";
  const avail = maxChars - sep.length;
  const minTail = Math.min(72, Math.floor(avail * 0.45));
  const maxHead = avail - minTail;
  const headBudget = Math.min(maxHead, preferredHeadChars);
  const headSlice = trimmed.slice(0, headBudget);
  const lastSpace = headSlice.lastIndexOf(" ");
  const headCut = lastSpace > Math.floor(headBudget * 0.55) ? headSlice.slice(0, lastSpace) : headSlice;
  const head = headCut.replace(/[.,;:\s]+$/, "").trim();
  const tailBudget = maxChars - head.length - sep.length;
  if (
    interiorAnchorIndex !== undefined
    && interiorAnchorIndex >= head.length
    && interiorAnchorIndex < trimmed.length - tailBudget
  ) {
    const tailStart = Math.max(
      head.length,
      anchorClauseStart(trimmed, interiorAnchorIndex, Math.min(36, Math.floor(tailBudget * 0.4))),
    );
    const tail = clampText(trimmed.slice(tailStart).trim(), tailBudget);
    return `${head}${sep}${tail}`;
  }
  const tail = takeTail(trimmed.slice(head.length), tailBudget);
  return `${head}${sep}${tail}`;
}

/**
 * Bound a caveat excerpt to `maxChars` while prioritizing concrete hard failures over secondary
 * action keywords (such as "manual"), and keeping both the earliest failure and any uncovered
 * interior failure or trailing consequence visible at both detail-pane and Inbox-list widths.
 */
function excerptException(sentence: string, maxChars: number): string {
  if (sentence.length <= maxChars) return sentence;
  const hadLeadingEllipsis = sentence.startsWith("…");
  const cleanSentence = sentence.replace(/^…+/, "").trim();
  const hardMatches = matchAffirmativeHardFailures(cleanSentence);
  const qualMatches = hardMatches.length > 0 ? [] : Array.from(cleanSentence.matchAll(QUALIFICATION_RE));
  const opMatches = hardMatches.length > 0 || qualMatches.length > 0 ? [] : Array.from(cleanSentence.matchAll(OPERATIONAL_TARGET_RE));
  const openingWarning = /^(?:warn|warning|caution|caveat|note|important)\s*:/i.test(cleanSentence);
  const candidates =
    hardMatches.length > 0
      ? hardMatches
      : qualMatches.length > 0
        ? qualMatches
        : openingWarning
          ? []
          : opMatches;
  // If only an opening discourse marker (e.g. "Warning: Hold off on ...") matched with no concrete
  // failure or qualification keyword, keep both the opening instruction and the trailing context
  // (or an interior operational-target clause).
  if (candidates.length === 0) {
    const prefix = hadLeadingEllipsis ? "…" : "";
    const budget = maxChars - prefix.length;
    const interior = opMatches[0]?.index;
    return `${prefix}${clampHeadAndTail(cleanSentence, budget, Math.floor((budget - 3) * 0.5), interior)}`;
  }
  const first = candidates[0]!;
  const last = candidates[candidates.length - 1]!;
  const firstIdx = first.index ?? 0;
  let firstStart = anchorClauseStart(cleanSentence, firstIdx, 48);
  const availEstimate = maxChars - 4;
  const maxHeadEstimate = availEstimate - Math.min(72, Math.floor(availEstimate * 0.45));
  if (firstIdx - firstStart + first[0].length > maxHeadEstimate) {
    firstStart = anchorClauseStart(cleanSentence, firstIdx, maxHeadEstimate - first[0].length - 4);
  }
  const prefix = firstStart > 0 || hadLeadingEllipsis ? "…" : "";
  const fromFirst = cleanSentence.slice(firstStart).trim();
  const budget = maxChars - prefix.length;
  if (fromFirst.length <= budget) return `${prefix}${fromFirst}`;
  const firstEndRel = firstIdx - firstStart + first[0].length;
  const preferredHead = Math.max(Math.floor((budget - 3) * 0.5), firstEndRel + 16);
  const lastRel = last !== first && last.index !== undefined ? last.index - firstStart : undefined;
  return `${prefix}${clampHeadAndTail(fromFirst, budget, preferredHead, lastRel)}`;
}

interface ViewSelection {
  chosen: string[];
  clippedLead: boolean;
  omittedCaveats: string[];
}

/**
 * Select the lead sentences that fit a view's sentence/character budget and collect every material
 * caveat omitted by that view (whether beyond a clipped first sentence or in later sentences).
 * Both the detail preview and the Inbox list call this with their own budget.
 */
function selectLeadAndOmittedCaveats(
  proseUnits: readonly string[],
  sentenceLimit: number,
  charLimit: number,
): ViewSelection {
  const chosen: string[] = [];
  let charTotal = 0;
  let clippedLead = false;
  let clippedCaveatTail: string | null = null;

  for (const unit of proseUnits) {
    if (chosen.length >= sentenceLimit) break;
    const nextLength = charTotal + (chosen.length > 0 ? 1 : 0) + unit.length;
    if (chosen.length > 0 && nextLength > charLimit) break;
    if (chosen.length === 0 && unit.length > charLimit) {
      const clamped = clampText(unit, charLimit);
      chosen.push(clamped);
      clippedLead = true;
      const shownPrefix = clamped.slice(0, -1);
      const clauseStart = anchorClauseStart(unit, shownPrefix.length);
      const tail = unit.slice(clauseStart).replace(/^[.,;:\s]+/, "").trim();
      if (
        tail
        && (
          MATERIAL_EXCEPTION_RE.test(unit)
          || (POSITIVE_OUTCOME_LEAD_RE.test(shownPrefix) && OPERATIONAL_TARGET_TEST_RE.test(tail))
        )
      ) {
        clippedCaveatTail = clauseStart > 0 ? `…${tail}` : tail;
      }
      break;
    }
    chosen.push(unit);
    charTotal = nextLength;
  }

  const positiveLead = POSITIVE_OUTCOME_LEAD_RE.test(chosen.join(" "));
  const omittedCaveats: string[] = [];
  if (clippedCaveatTail) omittedCaveats.push(clippedCaveatTail);
  for (const sentence of proseUnits.slice(chosen.length)) {
    if (isMaterialQualification(sentence, positiveLead)) omittedCaveats.push(sentence);
  }
  return { chosen, clippedLead, omittedCaveats };
}

/**
 * Build a deterministic, safe preview of a Reply or Report body for the chosen detail level.
 * Never alters the source text; surfaces material exceptions and useful references separately.
 */
export function buildInboxWrittenPreview(markdown: string, detail: InboxWrittenDetail): InboxWrittenPreview {
  const { proseUnits, hasStructuredContent, references, extraReferences } = extractBlocks(markdown);
  const budget = PREVIEW_BUDGET[detail];
  const sentenceCount = proseUnits.length;
  const { chosen, clippedLead, omittedCaveats } = selectLeadAndOmittedCaveats(
    proseUnits,
    budget.sentences,
    budget.chars,
  );
  const shownSentenceCount = chosen.length;

  const exceptions: string[] = [];
  const seenExceptions = new Set<string>(chosen.map((s) => s.toLowerCase()));

  for (const raw of omittedCaveats) {
    if (exceptions.length >= MAX_EXCEPTIONS) break;
    const excerpt = excerptException(raw, 220);
    const key = excerpt.toLowerCase();
    if (seenExceptions.has(key)) continue;
    seenExceptions.add(key);
    exceptions.push(excerpt);
  }

  const omittedSentences = sentenceCount - shownSentenceCount;
  const hasOverflow =
    omittedSentences > 0
    || clippedLead
    || hasStructuredContent
    || extraReferences > 0;

  const detailName = detail === "concise" ? "Concise preview" : "Detailed preview";
  let overflowLabel: string | null = null;
  if (hasOverflow) {
    if (omittedSentences > 0) {
      const suffix = hasStructuredContent ? " plus formatted Markdown" : "";
      overflowLabel = `${detailName} · ${shownSentenceCount} of ${sentenceCount} sentences${suffix}`;
    } else if (hasStructuredContent) {
      overflowLabel = `${detailName} · full formatted Markdown available`;
    } else {
      overflowLabel = `${detailName} · more text available`;
    }
  }

  const lead = chosen.join(" ");
  const headline = proseUnits[0]
    ? clampText(proseUnits[0], 140)
    : hasStructuredContent
      ? STRUCTURED_ONLY_LABEL
      : "";

  return {
    detail,
    headline,
    lead,
    exceptions,
    references,
    hasOverflow,
    overflowLabel,
    sentenceCount,
    shownSentenceCount,
    hasStructuredContent,
  };
}

/**
 * The list row's snippet under `report-briefs`: the agent's brief when it wrote one, leading with
 * what the operator has to do, otherwise the opening of the text. Nothing is picked out of the
 * text by its wording. Returns null when that would only repeat the row's title.
 */
export function inboxListSnippet(markdown: string, detail: InboxWrittenDetail, title?: string, brief?: ReportBrief): string | null {
  const maxLen = LIST_PREVIEW_CHARS[detail];
  if (brief) return clampText(plainLinkText(brief.needsYou ? `For you: ${brief.needsYou}` : brief.outcome), maxLen);
  const { proseUnits, hasStructuredContent } = extractBlocks(markdown);
  const normalizedTitle = title?.replace(/\s+/g, " ").trim().toLowerCase();
  const units = proseUnits[0]?.toLowerCase() === normalizedTitle ? proseUnits.slice(1) : proseUnits;
  if (units.length > 0) return clampText(units.join(" "), maxLen);
  return hasStructuredContent && normalizedTitle !== STRUCTURED_ONLY_LABEL.toLowerCase() ? STRUCTURED_ONLY_LABEL : null;
}

/**
 * Single-line preview snippet for a Reply or Report entry in the split Inbox list.
 * Selects omitted caveats against the list's own character budget (independent of the detail pane's
 * larger budget) and returns null when the item has nothing useful to add beyond its title.
 */
export function inboxListPreview(markdown: string, detail: InboxWrittenDetail, title?: string): string | null {
  const { proseUnits, hasStructuredContent } = extractBlocks(markdown);
  const maxLen = LIST_PREVIEW_CHARS[detail];
  const { chosen, omittedCaveats } = selectLeadAndOmittedCaveats(proseUnits, proseUnits.length, maxLen);
  const candidate = chosen.join(" ") || (hasStructuredContent ? STRUCTURED_ONLY_LABEL : "");
  if (!candidate) return null;

  const normalizedTitle = title?.replace(/\s+/g, " ").trim().toLowerCase() ?? "";
  // If the visible lead is just the same text as the row's title, surface the first caveat if any, else omit.
  if (normalizedTitle && candidate.toLowerCase() === normalizedTitle) {
    const firstCaveat = omittedCaveats[0];
    if (firstCaveat) return `Note: ${excerptException(firstCaveat, maxLen - 6)}`;
    return null;
  }
  if (omittedCaveats.length > 0) {
    // Switching to the two-part `head · caveat` layout shrinks the visible lead to 38% of the row
    // budget. Re-run the shared caveat selector against that final lead so any failure dropped by
    // the shorter lead (whether clipped out of sentence 1 or omitted in sentence 2) stays eligible,
    // while retaining caveats already flagged against the full provisional lead (for example an
    // operational-target sentence whose positive lead word fell past the 38% cutoff).
    const headBudget = Math.floor(maxLen * 0.38);
    const finalSelection = selectLeadAndOmittedCaveats(proseUnits, 1, headBudget);
    const head = finalSelection.chosen[0]!;
    const mergedCaveats = [...finalSelection.omittedCaveats];
    const seen = new Set(mergedCaveats.map((item) => item.toLowerCase()));
    for (const item of omittedCaveats) {
      const key = item.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        mergedCaveats.push(item);
      }
    }
    const chosenCaveat =
      mergedCaveats.find((item) => hasAffirmativeHardFailure(item))
      ?? mergedCaveats.find((item) => NEGATION_REVERSAL_TEST_RE.test(item))
      ?? mergedCaveats[0];
    if (!chosenCaveat) return candidate;
    const caveatBudget = maxLen - head.length - 3;
    const caveat = excerptException(chosenCaveat, caveatBudget);
    return `${head} · ${caveat}`;
  }
  return candidate;
}
