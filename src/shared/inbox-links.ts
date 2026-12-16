// How agents link external resources in Mission Control Inbox submissions, and how
// inline Inbox surfaces parse and sanitize those links safely.
//
// Browser-safe: no `node:` import may reach this module.

import { fromMarkdown } from "mdast-util-from-markdown";

function isAsciiControl(code: number): boolean {
  return code <= 0x1f || code === 0x7f;
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    if (isAsciiControl(value.charCodeAt(i))) return true;
  }
  return false;
}

function stripAsciiControlAndSpace(value: string): string {
  let out = "";
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code > 0x20 && !isAsciiControl(code)) out += value[i]!;
  }
  return out;
}

/**
 * Validate an external web URL for rendering as a clickable link.
 *
 * Allows only `http:` and `https:` URLs with no embedded control characters, rejecting
 * `javascript:`, `data:`, `file:`, `vbscript:`, protocol-relative URLs, and malformed values.
 */
export function safeExternalHref(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || hasControlChar(trimmed)) return null;
  if (!/^https?:\/\//i.test(trimmed)) return null;
  try {
    new URL(trimmed);
    return trimmed;
  } catch {
    return null;
  }
}

const BLOCKED_SCHEMES = new Set(["data", "file", "javascript", "vbscript"]);

function schemeOf(raw: string): string | null {
  const colon = raw.indexOf(":");
  if (colon <= 0) return null;
  const candidate = stripAsciiControlAndSpace(raw.slice(0, colon));
  return /^[a-z][a-z\d+.-]*$/i.test(candidate) ? candidate.toLowerCase() : null;
}

export type InlineLinkSegment =
  | { kind: "text"; text: string }
  | { kind: "link"; label: string; href: string }
  | { kind: "blocked"; label: string };

const TRAILING_BARE_PUNCTUATION = new Set([
  ".", ",", ";", ":", "!", "?", "'", '"',
  "\u2018", "\u2019", "\u201c", "\u201d", "\u00bb", "\u203a",
]);

const WHITESPACE_CHAR = /[\s\p{White_Space}]/u;

function isBareUrlBoundary(ch: string, code: number): boolean {
  return ch === "<" || ch === ">" || isAsciiControl(code) || WHITESPACE_CHAR.test(ch);
}

/** Trim trailing sentence punctuation (and unmatched closing brackets) off a bare URL in linear time. */
function trimBareUrl(raw: string): string {
  let openParens = 0;
  let closeParens = 0;
  let openBrackets = 0;
  let closeBrackets = 0;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (ch === "(") openParens += 1;
    else if (ch === ")") closeParens += 1;
    else if (ch === "[") openBrackets += 1;
    else if (ch === "]") closeBrackets += 1;
  }
  let end = raw.length;
  while (end > 0) {
    const ch = raw[end - 1]!;
    if (TRAILING_BARE_PUNCTUATION.has(ch)) {
      end -= 1;
      continue;
    }
    if (ch === ")" && closeParens > openParens) {
      closeParens -= 1;
      end -= 1;
      continue;
    }
    if (ch === "]" && closeBrackets > openBrackets) {
      closeBrackets -= 1;
      end -= 1;
      continue;
    }
    break;
  }
  return raw.slice(0, end);
}

function pushText(segments: InlineLinkSegment[], text: string): void {
  if (!text) return;
  const last = segments.at(-1);
  if (last?.kind === "text") last.text += text;
  else segments.push({ kind: "text", text });
}

interface MdastNode {
  type: string;
  value?: string;
  alt?: string | null;
  url?: string;
  identifier?: string;
  children?: MdastNode[];
  position?: {
    start?: { offset?: number };
    end?: { offset?: number };
  };
}

const HTML_BREAK_TAG = /^<\s*br\b[^>]*\/?>$/i;

function flattenMdastText(node: MdastNode): string {
  if (node.type === "break") return " ";
  if (node.type === "html") return HTML_BREAK_TAG.test((node.value ?? "").trim()) ? " " : "";
  if (typeof node.value === "string") return node.value;
  if (node.type === "image" || node.type === "imageReference") return node.alt ?? "";
  if (Array.isArray(node.children)) return node.children.map(flattenMdastText).join("");
  return "";
}

type AstInlineSpan =
  | { kind: "link"; start: number; end: number; label: string; url: string }
  | { kind: "literal"; start: number; end: number }
  | { kind: "omit"; start: number; end: number };

const INLINE_ONLY_EXTENSION = {
  disable: {
    null: [
      "blockQuote",
      "codeFenced",
      "codeIndented",
      "headingAtx",
      "htmlFlow",
      "list",
      "setextUnderline",
      "thematicBreak",
    ],
  },
};

type InlineDestinationClass =
  | { kind: "link"; href: string }
  | { kind: "blocked" }
  | { kind: "literal" };

/** Single policy owner for whether a Markdown link destination renders as a link, stays blocked, or stays literal text. */
function classifyInlineDestination(url: string): InlineDestinationClass {
  const href = safeExternalHref(url);
  if (href) return { kind: "link", href };
  const scheme = schemeOf(url);
  if (
    (scheme && BLOCKED_SCHEMES.has(scheme))
    || ((scheme === "http" || scheme === "https") && hasControlChar(url))
  ) {
    return { kind: "blocked" };
  }
  return { kind: "literal" };
}

function collectDefinitionsAndRefs(
  node: MdastNode,
  definitions: Map<string, string>,
  referenced: Set<string>,
  standaloneImageRefs: Set<string>,
  insideLink = false,
): void {
  if (node.type === "definition" && typeof node.identifier === "string") {
    if (!definitions.has(node.identifier)) definitions.set(node.identifier, node.url ?? "");
    return;
  }
  if (node.type === "linkReference" && typeof node.identifier === "string") {
    referenced.add(node.identifier);
  }
  if (node.type === "imageReference" && typeof node.identifier === "string") {
    if (insideLink) referenced.add(node.identifier);
    else standaloneImageRefs.add(node.identifier);
  }
  if (Array.isArray(node.children)) {
    const nextInsideLink = insideLink || node.type === "link" || node.type === "linkReference";
    for (const child of node.children) {
      collectDefinitionsAndRefs(child, definitions, referenced, standaloneImageRefs, nextInsideLink);
    }
  }
}

function collectInlineSpans(
  node: MdastNode,
  textLen: number,
  definitions: Map<string, string>,
  consumedDefinitions: Set<string>,
  standaloneImageRefs: Set<string>,
  out: AstInlineSpan[],
): void {
  const start = node.position?.start?.offset;
  const end = node.position?.end?.offset;
  if (node.type === "link" && start !== undefined && end !== undefined) {
    if (start >= 0 && end <= textLen && end > start) {
      out.push({
        kind: "link",
        start,
        end,
        label: flattenMdastText(node),
        url: node.url ?? "",
      });
    }
    return;
  }
  if (node.type === "linkReference" && typeof node.identifier === "string" && start !== undefined && end !== undefined) {
    const url = definitions.get(node.identifier);
    if (url !== undefined && start >= 0 && end <= textLen && end > start) {
      out.push({
        kind: "link",
        start,
        end,
        label: flattenMdastText(node),
        url,
      });
    }
    return;
  }
  if (node.type === "definition" && typeof node.identifier === "string" && start !== undefined && end !== undefined) {
    if (start >= 0 && end <= textLen && end > start) {
      if (consumedDefinitions.has(node.identifier)) {
        out.push({ kind: "omit", start, end });
      } else if (standaloneImageRefs.has(node.identifier)) {
        out.push({ kind: "literal", start, end });
      }
    }
    return;
  }
  if (
    (node.type === "inlineCode" || node.type === "image" || node.type === "imageReference" || node.type === "html") &&
    start !== undefined &&
    end !== undefined
  ) {
    if (start >= 0 && end <= textLen && end > start) {
      out.push({ kind: "literal", start, end });
    }
    return;
  }
  if (Array.isArray(node.children)) {
    for (const child of node.children) {
      collectInlineSpans(child, textLen, definitions, consumedDefinitions, standaloneImageRefs, out);
    }
  }
}

function normalizeOmittedSpans(spans: AstInlineSpan[], text: string): AstInlineSpan[] {
  // Merge consecutive omitted definition spans separated only by line breaks, then consume
  // their separating blank-line newlines so omitted definitions leave no dangling breaks.
  const merged: AstInlineSpan[] = [];
  for (const span of spans) {
    const prev = merged.at(-1);
    if (span.kind === "omit" && prev?.kind === "omit" && /^(?:\r?\n)+$/.test(text.slice(prev.end, span.start))) {
      prev.end = span.end;
    } else {
      merged.push({ ...span });
    }
  }
  for (let i = 0; i < merged.length; i += 1) {
    const span = merged[i]!;
    if (span.kind !== "omit") continue;
    const prevEnd = i > 0 ? merged[i - 1]!.end : 0;
    const nextStart = i + 1 < merged.length ? merged[i + 1]!.start : text.length;
    const after = text.slice(span.end, nextStart);
    const trailingBreaks = /^(?:\r?\n)+/.exec(after)?.[0] ?? "";
    const isAtEnd = span.end + trailingBreaks.length === text.length;
    if (isAtEnd) {
      const before = text.slice(prevEnd, span.start);
      const leadingBreaks = /(?:\r?\n)+$/.exec(before)?.[0] ?? "";
      span.start -= leadingBreaks.length;
      span.end += trailingBreaks.length;
    } else if (trailingBreaks) {
      span.end += trailingBreaks.length;
    }
  }
  return merged;
}

function startsWithHttpScheme(text: string, start: number): boolean {
  const head = text.slice(start, start + 8).toLowerCase();
  return head.startsWith("https://") || head.startsWith("http://");
}

function scanBareUrl(text: string, start: number): { end: number; segment: InlineLinkSegment | null } | null {
  if (!startsWithHttpScheme(text, start)) return null;
  let p = start;
  while (p < text.length) {
    const ch = text[p]!;
    const code = text.charCodeAt(p);
    if (isBareUrlBoundary(ch, code)) break;
    p += 1;
  }
  const url = trimBareUrl(text.slice(start, p));
  const href = safeExternalHref(url);
  if (!href) return { end: p, segment: null };
  return { end: start + url.length, segment: { kind: "link", label: url, href } };
}

function pushBareUrlSegments(segments: InlineLinkSegment[], text: string): void {
  if (!text) return;
  let cursor = 0;
  let i = 0;
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === "h" || ch === "H") {
      const scanned = scanBareUrl(text, i);
      if (scanned) {
        if (scanned.segment) {
          if (i > cursor) pushText(segments, text.slice(cursor, i));
          segments.push(scanned.segment);
          cursor = scanned.end;
        }
        i = scanned.end;
        continue;
      }
    }
    i += 1;
  }
  if (cursor < text.length) pushText(segments, text.slice(cursor));
}

/**
 * Parse inline CommonMark links `[label](url)`, angle-bracket autolinks `<https://...>`, and
 * bare `http(s)://` URLs out of an inline Inbox text slot (a decision question, an option
 * label or detail, a heading, a report title, or a meanwhile line).
 *
 * Uses CommonMark's inline parser (`mdast-util-from-markdown`) with block constructs disabled
 * for full support of multi-line links, code spans inside labels, standalone code spans,
 * angle-bracket destinations (`[label](<url>)`), balanced parentheses, optional titles,
 * backslash escapes, and HTML character references, validating destinations after decoding.
 * Non-URL bracket pairs such as `arr[0](x)` stay literal text; blocked schemes (`javascript:`,
 * `data:`, `file:`, `vbscript:`) become `{ kind: "blocked", label }` so they never receive an
 * active href.
 */
export function parseInlineLinks(text: string): InlineLinkSegment[] {
  if (!text) return [];
  const segments: InlineLinkSegment[] = [];
  if (!text.includes("[") && !text.includes("<") && !text.includes("`")) {
    pushBareUrlSegments(segments, text);
    return segments;
  }
  const tree = fromMarkdown(text, { extensions: [INLINE_ONLY_EXTENSION] }) as unknown as MdastNode;
  const definitions = new Map<string, string>();
  const referenced = new Set<string>();
  const standaloneImageRefs = new Set<string>();
  collectDefinitionsAndRefs(tree, definitions, referenced, standaloneImageRefs);
  const consumedDefinitions = new Set<string>();
  for (const id of referenced) {
    const url = definitions.get(id);
    if (url !== undefined && classifyInlineDestination(url).kind !== "literal") {
      consumedDefinitions.add(id);
    }
  }

  const rawSpans: AstInlineSpan[] = [];
  collectInlineSpans(tree, text.length, definitions, consumedDefinitions, standaloneImageRefs, rawSpans);
  const spans = normalizeOmittedSpans(rawSpans, text);

  let cursor = 0;
  for (const span of spans) {
    if (span.start < cursor) continue;
    if (span.start > cursor) pushBareUrlSegments(segments, text.slice(cursor, span.start));
    if (span.kind === "omit") {
      // Consumed reference definition: resolved on its referring link(s).
    } else if (span.kind === "literal" || !span.label) {
      pushText(segments, text.slice(span.start, span.end));
    } else {
      const classified = classifyInlineDestination(span.url);
      if (classified.kind === "link") {
        segments.push({ kind: "link", label: span.label, href: classified.href });
      } else if (classified.kind === "blocked") {
        segments.push({ kind: "blocked", label: span.label });
      } else {
        pushText(segments, text.slice(span.start, span.end));
      }
    }
    cursor = span.end;
  }
  if (cursor < text.length) pushBareUrlSegments(segments, text.slice(cursor));
  return segments;
}

/** Whether `text` contains at least one safe clickable external link. */
export function hasInlineExternalLink(text: string): boolean {
  return parseInlineLinks(text).some((segment) => segment.kind === "link");
}

/**
 * Plain display text with Markdown link syntax `[label](url)` reduced to `label`.
 *
 * Used for plain-text surfaces that cannot host interactive anchors (sidebar list rows,
 * toggle buttons, clipped headings, and accessible labels) so a link reads as its descriptive
 * label instead of raw brackets and URLs. Plain text with no links is returned unchanged.
 */
export function plainLinkText(text: string): string {
  if (!text.includes("](") && !text.includes("]:") && !/<https?:\/\//i.test(text)) return text;
  const segments = parseInlineLinks(text);
  if (segments.every((segment) => segment.kind === "text")) return text;
  return segments
    .map((segment) => (segment.kind === "text" ? segment.text : segment.label.replace(/\s*\r?\n\s*/gu, " ")))
    .join("");
}
