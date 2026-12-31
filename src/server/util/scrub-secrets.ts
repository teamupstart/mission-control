import { LEGACY_SECRET_TOKEN_SHAPES, PRIVATE_KEY_HEADER, SECRET_TOKEN_SHAPES } from "@shared/secret-shapes.ts";
import { findSecretlintRanges } from "./secretlint-engine.ts";

/** The placeholder a removed credential leaves behind, so redaction is visible. */
export const REDACTED = "[redacted]";

/**
 * Basic-auth credentials embedded in a URL. The lookbehind tries only the first scheme start
 * of a run, for the same reason as the JWT shape: retrying each one made `a.a.a.` quadratic.
 */
export const URL_CREDENTIAL = /\b(?<!\b[a-z][a-z0-9+.-]*?)([a-z][a-z0-9+.-]*:\/\/)[^\s/:@]+:[^\s/@]+@/gi;

// Frozen assignment rules from before secretlint. Only for matching saved
// inventory labels. Current policy must still check every exposed edit.
const LEGACY_ASSIGNMENT = /\b(password|passwd|secret|token|api[-_]?key|access[-_]?key|client[-_]?secret)\b\s*[:=]\s*(["'][^"'\n]{8,}["']|[A-Za-z0-9+/=_-]{20,})/i;

export function hadLegacyContextRedaction(text: string): boolean {
  return PRIVATE_KEY_HEADER.test(text) || LEGACY_SECRET_TOKEN_SHAPES.some(shape => shape.test(text)) ||
    LEGACY_ASSIGNMENT.test(text) || text.search(URL_CREDENTIAL) !== -1 ||
    text.replace(/\baws_secret_access_key\s*[=:]\s*\S+/gi, `aws_secret_access_key = ${REDACTED}`) !== text;
}

// Superset of `URL_CREDENTIAL` that also covers empty-user passwords (`redis://:hunter2@host`)
// and userinfo-only token URLs (`https://opaquetoken@host`) with the same linear lookbehind,
// stopping at RFC 3986 authority delimiters (`/`, `?`, `#`).
const URL_USERINFO = /\b(?<!\b[a-z][a-z0-9+.-]*?)([a-z][a-z0-9+.-]*:\/\/)(?!\[redacted\]@)[^\s/@?#]+@/gi;

const PEM_BEGIN = /-----BEGIN [A-Z ]*PRIVATE KEY-----/g;
const PEM_END = /-----END [A-Z ]*PRIVATE KEY-----/g;
const PEM_END_TEST = /-----END [A-Z ]*PRIVATE KEY-----/;
const PEM_REDACTED = `-----BEGIN PRIVATE KEY----- ${REDACTED} -----END PRIVATE KEY-----`;

/** One detected credential span within a source string. */
export interface RedactionSpan {
  readonly start: number;
  readonly end: number;
  readonly replacement: string;
}

/**
 * Policy controlling which unquoted assignment and `Authorization` values are treated as
 * ordinary source code rather than live credentials.
 */
export interface RedactionPolicy {
  readonly keepUnquotedAssignmentValue: (value: string, sep: string, nextChar: string | undefined) => boolean;
  readonly keepAuthorizationValue: (value: string, prefix: string, nextChar: string | undefined) => boolean;
}

/**
 * Locate each complete private key block (`BEGIN…PRIVATE KEY-----` through `END…PRIVATE KEY-----`)
 * in linear time. Once one header has no END after it, no later header has one either, so the
 * scan stops there instead of rescanning quadratically.
 */
function findPrivateKeySpans(text: string): RedactionSpan[] {
  const spans: RedactionSpan[] = [];
  let cursor = 0;
  for (;;) {
    PEM_BEGIN.lastIndex = cursor;
    const begin = PEM_BEGIN.exec(text);
    if (!begin) break;
    PEM_END.lastIndex = begin.index + begin[0].length;
    const end = PEM_END.exec(text);
    if (!end) break;
    spans.push({ start: begin.index, end: end.index + end[0].length, replacement: PEM_REDACTED });
    cursor = end.index + end[0].length;
  }
  return spans;
}

/** Apply non-overlapping or overlapping redaction spans to `text` in one pass. */
export function applyRedactionSpans(text: string, spans: readonly RedactionSpan[]): string {
  if (spans.length === 0) return text;
  const sorted =
    spans.length === 1
      ? spans
      : [...spans].sort((a, b) => a.start - b.start || b.end - a.end);
  let out = "";
  let cursor = 0;
  for (const span of sorted) {
    if (span.start < cursor) {
      if (span.end > cursor) cursor = span.end;
      continue;
    }
    out += text.slice(cursor, span.start) + span.replacement;
    cursor = span.end;
  }
  return out + text.slice(cursor);
}

/** Replace each complete private key block with one marker, matched whole in linear time. */
export function redactPrivateKeyBlocks(text: string): string {
  return applyRedactionSpans(text, findPrivateKeySpans(text));
}

// Case-sensitive so prose like "basic usage" is untouched.
const BASIC_CREDENTIAL = /\b(Basic\s+)([A-Za-z0-9+/_-]{3,}={0,2})(?![\w+/=-])/g;
const BASIC_AUTH_VALUE = /^Basic\s+([A-Za-z0-9+/_-]{3,}={0,2})$/;

// A Basic credential is base64("user:password") (RFC 7617: UTF-8, empty user allowed), so decode
// the payload instead of guessing from its length or capitals: "YTpi" is a credential, while
// "HTTPS" and "XMLHttpRequest" decode to bytes that are not text with a colon.
const UTF8_FATAL = new TextDecoder("utf-8", { fatal: true });

export function isBasicCredential(payload: string): boolean {
  let decoded: string;
  try {
    decoded = UTF8_FATAL.decode(Buffer.from(payload, "base64"));
  } catch {
    return false;
  }
  return decoded.includes(":") && !/[\p{Cc}\p{Cs}\u{FFFD}]/u.test(decoded);
}

// Ordinary English words that immediately follow "bearer" in prose ("missing bearer or basic
// authentication", "send a bearer token in the header", "Bearer authentication is required").
const BEARER_PROSE_WORDS = new Set([
  "or", "of", "to", "is", "in", "on", "for", "with", "from", "and", "the", "a", "an",
  "token", "tokens", "auth", "authentication", "authorization", "header", "headers",
  "scheme", "credential", "credentials", "mode", "format", "value", "string", "prefix",
  "flow", "grant", "type", "access", "missing", "required", "invalid", "expired", "only", "not",
]);

const NOT_REDACTED = String.raw`(?!\[redacted\](?=$|[\s,;:"'<>()[\]{}]))`;
const QUOTED_VALUE = String.raw`"(?:\\.|[^"\\\n])+"|'(?:\\.|[^'\\\n])+'`;
const UNQUOTED_VALUE = String.raw`[^\s,;'"<>]+`;

// Consumes the full Bearer value (including `:`, brackets, and quoted tokens) while trimming
// only unmatched trailing delimiters (`}`, `]`, `)`, `>`).
const BEARER_CREDENTIAL = new RegExp(
  String.raw`\b(Bearer\s+)${NOT_REDACTED}(?:${QUOTED_VALUE}|${UNQUOTED_VALUE})`,
  "gi",
);
const BEARER_AUTH_VALUE = /^Bearer\s+(\S+)$/i;

const X_AMZ_HEADER = new RegExp(
  String.raw`\b(X-Amz-(?:Security-Token|Credential|Signature)\b\s*[:=]\s*)${NOT_REDACTED}(?:"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|[^\s,;]+)`,
  "gi",
);

// Preserves already-redacted `Authorization: Bearer [redacted]` / `Basic [redacted]` while
// scrubbing scheme+credential pairs (`AWS4-HMAC-SHA256 Credential=...`, `Token ...`) and raw values.
const AUTHORIZATION_HEADER = new RegExp(
  String.raw`\b(authorization\b["']?\s*[:=]\s*)(?!(?:(?:Bearer|Basic)\s+)?\[redacted\](?=$|[\s,;:"'<>()[\]{}]))(?:"(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|(?:[A-Za-z][\w-]*[ \t]+)?${UNQUOTED_VALUE})`,
  "gi",
);

// Single credential-key vocabulary shared across quoted, unquoted, line-prefix, and partial rules.
const AWS_CREDENTIAL_KEYS = String.raw`(?:aws_)?(?:secret_access_key|session_token|security_token|access_key_id)`;
const NAMED_TOKEN_KEYS = String.raw`(?:access|refresh|auth|id|session|security)[-_ ]?token`;
const NAMED_SECRET_KEYS = String.raw`api[-_ ]?key|access[-_ ]?key|access[-_ ]?key[-_ ]?id|client[-_ ]?secret|password|passwd|secret`;
const UNQUOTED_ASSIGNMENT_KEYS = `${AWS_CREDENTIAL_KEYS}|${NAMED_TOKEN_KEYS}|${NAMED_SECRET_KEYS}`;
// Bounded prefix length keeps quoted token-key scanning linear on adversarial megabyte inputs.
const QUOTED_ASSIGNMENT_KEYS = String.raw`[\w-]{0,32}token|${UNQUOTED_ASSIGNMENT_KEYS}`;
const HEADER_AND_ASSIGNMENT_KEYS = `${UNQUOTED_ASSIGNMENT_KEYS}|authorization|x-amz-(?:security-token|credential|signature)`;

const QUOTED_KEY_ASSIGNMENT = new RegExp(
  String.raw`((?:"(?:${QUOTED_ASSIGNMENT_KEYS})"|'(?:${QUOTED_ASSIGNMENT_KEYS})')\s*[:=]\s*)${NOT_REDACTED}(?:${QUOTED_VALUE}|${UNQUOTED_VALUE})`,
  "gi",
);

const UNQUOTED_KEY_QUOTED_VALUE = new RegExp(
  String.raw`\b(${UNQUOTED_ASSIGNMENT_KEYS}|token)\b(\s*[:=]\s*)(?:${QUOTED_VALUE})`,
  "gi",
);

const CREDENTIAL_UNQUOTED_ASSIGNMENT = new RegExp(
  String.raw`\b(${UNQUOTED_ASSIGNMENT_KEYS})\b(\s*[:=]\s*)${NOT_REDACTED}(${UNQUOTED_VALUE})`,
  "gi",
);

// Bare unquoted `token` requires a 20+ char unbroken token value so ordinary code/prose
// (`const token = readToken();`, `The token: a short explanation`) stays untouched.
const LONG_GENERIC_TOKEN_ASSIGNMENT = /\b(token)\b(\s*[:=]\s*)([A-Za-z0-9+/=._~-]{20,})/gi;

// Unclosed quoted credential value extending to end-of-line (covers mid-stream quoted values
// containing spaces after holdback and truncated end-of-stream quoted values).
const UNCLOSED_QUOTED_ASSIGNMENT = new RegExp(
  String.raw`((?:(?:"(?:${QUOTED_ASSIGNMENT_KEYS})"|'(?:${QUOTED_ASSIGNMENT_KEYS})')|\b(?:${HEADER_AND_ASSIGNMENT_KEYS}|token)\b)\s*[:=]\s*|\bBearer\s+)(?:"(?:\\.|[^"\\\n])*|'(?:\\.|[^'\\\n])*)$`,
  "gim",
);

// Derived from the exact same key vocabulary so whole-line callers (such as Factory) stay in sync.
export const CREDENTIAL_ASSIGNMENT_PREFIX = new RegExp(
  String.raw`(?:["'](?:${QUOTED_ASSIGNMENT_KEYS})["']\s*[:=]|\b(?:${HEADER_AND_ASSIGNMENT_KEYS})["']?\s*[:=])`,
  "i",
);

const TOKEN_SHAPE_RULES: readonly RegExp[] = SECRET_TOKEN_SHAPES.map((shape) => new RegExp(shape.source, "g"));

const NON_SECRET_LITERALS = new Set(["null", "undefined", "true", "false", "none", "required", "optional"]);
const CODE_PRIMITIVE_TYPES = new Set([
  "string", "number", "boolean", "unknown", "any", "never", "void", "object", "symbol", "bigint", "buffer",
]);

const CODE_IDENTIFIER = /^[A-Za-z_]{1,19}$/;
const CODE_CALL = /^[A-Za-z_$][\w$.]*\([^)]*\)$/;
const CODE_CALL_OPEN = /^[A-Za-z_$][\w$.]*\($/;
const CODE_PROPERTY = /^[A-Za-z_$][A-Za-z_$]{0,18}(?:\.[A-Za-z_$][A-Za-z_$]{0,18})+$/;

function caseTransitions(text: string): number {
  let count = 0;
  for (let i = 1; i < text.length; i++) {
    const prev = text.charCodeAt(i - 1);
    const curr = text.charCodeAt(i);
    const prevUpper = prev >= 65 && prev <= 90;
    const prevLower = prev >= 97 && prev <= 122;
    const currUpper = curr >= 65 && curr <= 90;
    const currLower = curr >= 97 && curr <= 122;
    if ((prevUpper && currLower) || (prevLower && currUpper)) count++;
  }
  return count;
}

function trimUnmatchedClosers(value: string): string {
  let end = value.length;
  while (end > 0) {
    const ch = value[end - 1]!;
    if (ch === "}" || ch === "]" || ch === ">" || ch === ")") {
      const open = ch === "}" ? "{" : ch === "]" ? "[" : ch === ">" ? "<" : "(";
      if (!value.slice(0, end - 1).includes(open)) {
        end--;
        continue;
      }
    }
    break;
  }
  return value.slice(0, end);
}

function isCodeCallOrProperty(value: string, nextChar: string | undefined): boolean {
  if (CODE_CALL.test(value) || CODE_PROPERTY.test(value)) return true;
  return CODE_CALL_OPEN.test(value) && (nextChar === '"' || nextChar === "'");
}

/**
 * Code-review / prose policy: preserves TypeScript types, short symbolic identifiers, function
 * calls, and pure-alpha property chains on spaced assignments (`apiKey: string`,
 * `password: userInput,`, `const authToken = readToken();`, `const apiKey = process.env.API_KEY;`).
 */
export const CODE_REDACTION_POLICY: RedactionPolicy = {
  keepUnquotedAssignmentValue(value, sep, nextChar) {
    if (NON_SECRET_LITERALS.has(value.toLowerCase())) return true;
    if (sep === "=") return false;
    if (CODE_IDENTIFIER.test(value) && caseTransitions(value) <= 3) return true;
    return isCodeCallOrProperty(value, nextChar);
  },
  keepAuthorizationValue(value, prefix, nextChar) {
    const lower = value.toLowerCase();
    if (NON_SECRET_LITERALS.has(lower)) return true;
    if (prefix.endsWith("=")) return false;
    return CODE_PRIMITIVE_TYPES.has(lower) || isCodeCallOrProperty(value, nextChar);
  },
};

/**
 * Runtime diagnostic policy (Pi, Gemini, Claude auth, ProviderFailure, runner errors):
 * every non-literal credential assignment and `Authorization` header value is redacted.
 */
export const DIAGNOSTIC_REDACTION_POLICY: RedactionPolicy = {
  keepUnquotedAssignmentValue(value) {
    return NON_SECRET_LITERALS.has(value.toLowerCase());
  },
  keepAuthorizationValue(value) {
    return NON_SECRET_LITERALS.has(value.toLowerCase());
  },
};

function isBearerProse(value: string): boolean {
  return BEARER_PROSE_WORDS.has(value.replace(/\.+$/, "").toLowerCase());
}

function isHandledAuthScheme(trimmed: string): boolean {
  const bearer = BEARER_AUTH_VALUE.exec(trimmed);
  if (bearer) return !isBearerProse(bearer[1]!);
  const basic = BASIC_AUTH_VALUE.exec(trimmed);
  if (basic) return isBasicCredential(basic[1]!);
  return false;
}

/**
 * Detect all credential spans in `text` in one pass using `@secretlint/core`'s built-in provider
 * scanners plus linear-time rules for PEM armour, known token shapes, HTTP `Basic`/`Bearer`/
 * `Authorization`/`X-Amz-*` headers, generic credential assignments, and URL credentials.
 */
export function findCredentialSpans(
  text: string,
  policy: RedactionPolicy = DIAGNOSTIC_REDACTION_POLICY,
): RedactionSpan[] {
  if (!text) return [];
  const spans: RedactionSpan[] = [];

  // 1. Complete PEM private key blocks.
  for (const span of findPrivateKeySpans(text)) {
    spans.push(span);
  }

  // 2. `@secretlint/core` built-in vendor scanners (29 rules outside `SECRET_TOKEN_SHAPES`).
  for (const [start, end] of findSecretlintRanges(text)) {
    spans.push({ start, end, replacement: REDACTED });
  }

  // 3. Browser-safe core token shapes owned by `src/shared/secret-shapes.ts` (GitHub, Anthropic,
  //    OpenAI, AWS IAM IDs, Google `AIza`/`ya29.`, Slack `xox`, GitLab `glpat`, npm, JWT).
  for (const shape of TOKEN_SHAPE_RULES) {
    for (const match of text.matchAll(shape)) {
      spans.push({ start: match.index, end: match.index + match[0].length, replacement: REDACTED });
    }
  }

  // 4. HTTP `Basic <base64>` (RFC 7617 decoded check, case-sensitive `Basic`).
  for (const match of text.matchAll(BASIC_CREDENTIAL)) {
    const prefix = match[1]!;
    const payload = match[2]!;
    if (!isBasicCredential(payload)) continue;
    const start = match.index + prefix.length;
    spans.push({ start, end: start + payload.length, replacement: REDACTED });
  }

  // 5. `Bearer <token>` (keeps `Bearer ` prefix while removing full value; leaves prose alone).
  for (const match of text.matchAll(BEARER_CREDENTIAL)) {
    const prefix = match[1]!;
    const rawValue = match[0].slice(prefix.length);
    const isQuoted = rawValue.startsWith('"') || rawValue.startsWith("'");
    const trimmed = isQuoted ? rawValue : trimUnmatchedClosers(rawValue);
    if (!trimmed) continue;
    if (!isQuoted && isBearerProse(trimmed)) continue;
    const start = match.index + prefix.length;
    spans.push({ start, end: start + trimmed.length, replacement: REDACTED });
  }

  // 6. AWS signature/token headers and non-Bearer/Basic `Authorization` headers.
  for (const match of text.matchAll(X_AMZ_HEADER)) {
    const prefix = match[1]!;
    const start = match.index + prefix.length;
    spans.push({ start, end: match.index + match[0].length, replacement: REDACTED });
  }
  for (const match of text.matchAll(AUTHORIZATION_HEADER)) {
    const prefix = match[1]!;
    const rawValue = match[0].slice(prefix.length);
    const isQuoted = rawValue.startsWith('"') || rawValue.startsWith("'");
    const trimmed = isQuoted ? rawValue : trimUnmatchedClosers(rawValue);
    if (!trimmed) continue;
    if (!isQuoted) {
      // Leave `Authorization: Bearer <tok>` / `Basic <b64>` to rules 4-5 so scheme names survive.
      if (isHandledAuthScheme(trimmed)) continue;
      if (policy.keepAuthorizationValue(trimmed, prefix, text[match.index + match[0].length])) continue;
    }
    const start = match.index + prefix.length;
    spans.push({ start, end: start + trimmed.length, replacement: REDACTED });
  }

  // 7. Generic quoted and unquoted credential assignments (single key vocabulary).
  for (const match of text.matchAll(QUOTED_KEY_ASSIGNMENT)) {
    const prefix = match[1]!;
    const rawValue = match[0].slice(prefix.length);
    const isQuoted = rawValue.startsWith('"') || rawValue.startsWith("'");
    const trimmed = isQuoted ? rawValue : trimUnmatchedClosers(rawValue);
    if (!trimmed) continue;
    if (!isQuoted && NON_SECRET_LITERALS.has(trimmed.toLowerCase())) continue;
    const start = match.index + prefix.length;
    spans.push({ start, end: start + trimmed.length, replacement: REDACTED });
  }
  for (const match of text.matchAll(UNQUOTED_KEY_QUOTED_VALUE)) {
    const prefixLen = match[1]!.length + match[2]!.length;
    const start = match.index + prefixLen;
    spans.push({ start, end: match.index + match[0].length, replacement: REDACTED });
  }
  for (const match of text.matchAll(CREDENTIAL_UNQUOTED_ASSIGNMENT)) {
    const key = match[1]!;
    const sep = match[2]!;
    const rawValue = match[3]!;
    const trimmed = trimUnmatchedClosers(rawValue);
    if (!trimmed) continue;
    if (policy.keepUnquotedAssignmentValue(trimmed, sep, text[match.index + match[0].length])) continue;
    const start = match.index + key.length + sep.length;
    spans.push({ start, end: start + trimmed.length, replacement: REDACTED });
  }
  for (const match of text.matchAll(LONG_GENERIC_TOKEN_ASSIGNMENT)) {
    const prefixLen = match[1]!.length + match[2]!.length;
    const start = match.index + prefixLen;
    spans.push({ start, end: match.index + match[0].length, replacement: REDACTED });
  }
  for (const match of text.matchAll(UNCLOSED_QUOTED_ASSIGNMENT)) {
    const prefixLen = match[1]!.length;
    const start = match.index + prefixLen;
    spans.push({ start, end: match.index + match[0].length, replacement: REDACTED });
  }

  // 8. Credentials embedded in URLs (`scheme://user:pass@host`, `redis://:pass@host`,
  //    `https://token@host` -> `scheme://[redacted]@host`).
  for (const match of text.matchAll(URL_USERINFO)) {
    const scheme = match[1]!;
    const start = match.index + scheme.length;
    const end = match.index + match[0].length - 1; // keep `@`
    spans.push({ start, end, replacement: REDACTED });
  }

  return spans;
}

/**
 * Redact credentials from text in-process using the injected policy. Defaults to the safe
 * `DIAGNOSTIC_REDACTION_POLICY` (every non-literal credential assignment and `Authorization`
 * header value is redacted) so new callers cannot accidentally opt into lenient code heuristics.
 */
export function scrubSecrets(text: string, policy: RedactionPolicy = DIAGNOSTIC_REDACTION_POLICY): string {
  if (!text) return text;
  return applyRedactionSpans(text, findCredentialSpans(text, policy));
}

/**
 * Redact credentials from code-review prose and source-code diffs using `CODE_REDACTION_POLICY`,
 * preserving TypeScript types, short symbolic identifiers, function calls, and pure-alpha property
 * chains (`apiKey: string`, `password: userInput,`, `const authToken = readToken();`).
 */
export function scrubCodeSecrets(text: string): string {
  return scrubSecrets(text, CODE_REDACTION_POLICY);
}

/**
 * Whether `text` contains any credential span under `policy` (defaults to the safe
 * `DIAGNOSTIC_REDACTION_POLICY`), computed in one pass via `findCredentialSpans`.
 */
export function containsCredential(text: string, policy: RedactionPolicy = DIAGNOSTIC_REDACTION_POLICY): boolean {
  return findCredentialSpans(text, policy).length > 0;
}

/**
 * Hold back the trailing incomplete non-whitespace word so a split token across stream deltas
 * cannot leak before its delimiter arrives. Anchored to stay linear on long tokens.
 */
export function holdLastWord(text: string): string {
  return text.replace(/(?<!\S)\S+$/u, "");
}

/** How a streaming redactor handles private-key armour (`-----BEGIN ... PRIVATE KEY-----`). */
export type StreamPrivateKeyAction =
  /** Collapse complete and multi-line PEM blocks in place via `redactPrivateKeyBlocks`. */
  | "collapse"
  /** Suppress the entire stream snapshot with `suppressWith` once a PEM header appears. */
  | { readonly suppressWith: string };

export interface StreamRedactionPolicy {
  /** Optional per-chunk sanitizer applied before line buffering (e.g. control-char stripping). */
  readonly prepareChunk?: (delta: string) => string;
  /** How private-key armour detected by the shared PEM matcher is replaced. Defaults to `"collapse"`. */
  readonly privateKey?: StreamPrivateKeyAction;
  /**
   * Redact a single non-PEM line. `partial` is true only on an uncommitted active tail after
   * last-word holdback.
   */
  readonly redactLine: (line: string, context: { readonly partial: boolean }) => string;
}

export interface StreamingRedactor {
  /** Feed a new text delta. Newly finalized (`\n`-terminated) lines are scanned once and cached. */
  push(delta: string): void;
  /**
   * Project the redacted text accumulated so far.
   * When `final` is false, holds back the trailing incomplete word of the active line so an
   * in-flight secret cannot leak across deltas. Completed lines are never re-scanned.
   */
  snapshot(final?: boolean): string;
  /** Whether a private-key header triggered whole-stream suppression. */
  readonly suppressed: boolean;
  /** Number of finalized lines scanned so far. */
  readonly finalizedLineScans: number;
}

/** Default inline streaming policy: scrubs each line with `policy` (defaults to safe diagnostic policy) and collapses PEM blocks. */
export function inlineStreamPolicy(policy: RedactionPolicy = DIAGNOSTIC_REDACTION_POLICY): StreamRedactionPolicy {
  return {
    privateKey: "collapse",
    redactLine(line) {
      return line ? scrubSecrets(line, policy) : "";
    },
  };
}

/**
 * Stateful, line-split streaming credential redactor.
 *
 * Owns line buffering, `\n` splitting, finalized-line caching, active-tail last-word holdback,
 * and the single streaming PEM detector in one place. Callers inject only their line replacement
 * and PEM action (`"collapse"` vs `{ suppressWith }`).
 */
export function createStreamingRedactor(
  streamPolicy: StreamRedactionPolicy = inlineStreamPolicy(),
): StreamingRedactor {
  const privateKeyAction = streamPolicy.privateKey ?? "collapse";
  const finalizedLines: string[] = [];
  let activeLine = "";
  let inPrivateKeyBlock = false;
  let suppressedWith: string | null = null;
  let finalizedScans = 0;

  function processOpenLine(
    line: string,
    partial: boolean,
    commit: boolean,
  ): { text: string; skip: boolean; suppress: boolean } {
    if (!line) return { text: "", skip: false, suppress: false };
    if (PRIVATE_KEY_HEADER.test(line)) {
      if (privateKeyAction !== "collapse") {
        return { text: privateKeyAction.suppressWith, skip: false, suppress: true };
      }
      const completeSpans = findPrivateKeySpans(line);
      const tailOffset = completeSpans.length > 0 ? completeSpans.at(-1)!.end : 0;
      const tail = line.slice(tailOffset);
      const openHeader = PRIVATE_KEY_HEADER.exec(tail);
      if (openHeader) {
        if (commit) inPrivateKeyBlock = true;
        const prefix =
          applyRedactionSpans(line.slice(0, tailOffset), completeSpans) + tail.slice(0, openHeader.index);
        return {
          text: (prefix ? streamPolicy.redactLine(prefix, { partial }) : "") + PEM_REDACTED,
          skip: false,
          suppress: false,
        };
      }
      const collapsed = applyRedactionSpans(line, completeSpans);
      return { text: streamPolicy.redactLine(collapsed, { partial }), skip: false, suppress: false };
    }
    return { text: streamPolicy.redactLine(line, { partial }), skip: false, suppress: false };
  }

  function processLine(
    line: string,
    partial: boolean,
    commit: boolean,
  ): { text: string; skip: boolean; suppress: boolean } {
    if (inPrivateKeyBlock) {
      if (!line) return { text: "", skip: true, suppress: false };
      const endMatch = PEM_END_TEST.exec(line);
      if (endMatch) {
        if (commit) inPrivateKeyBlock = false;
        const after = line.slice(endMatch.index + endMatch[0].length);
        if (after) return processOpenLine(after, partial, commit);
      }
      return { text: "", skip: true, suppress: false };
    }
    return processOpenLine(line, partial, commit);
  }

  return {
    get suppressed(): boolean {
      return suppressedWith !== null;
    },
    get finalizedLineScans(): number {
      return finalizedScans;
    },
    push(delta: string): void {
      if (!delta) return;
      const clean = streamPolicy.prepareChunk ? streamPolicy.prepareChunk(delta) : delta;
      if (!clean) return;
      const parts = (activeLine + clean).split("\n");
      activeLine = parts.pop()!;
      for (const line of parts) {
        finalizedScans++;
        const result = processLine(line, false, true);
        if (result.suppress) {
          suppressedWith = result.text;
          finalizedLines.push(result.text);
        } else if (!result.skip) {
          finalizedLines.push(result.text);
        }
      }
    },
    snapshot(final = false): string {
      if (suppressedWith !== null) return suppressedWith;
      const visible = final ? activeLine : holdLastWord(activeLine);
      const tail = processLine(visible, !final, false);
      if (tail.suppress) {
        suppressedWith = tail.text;
        return tail.text;
      }
      if (finalizedLines.length === 0) return tail.skip ? "" : tail.text;
      if (tail.skip) return finalizedLines.join("\n");
      return `${finalizedLines.join("\n")}\n${tail.text}`;
    },
  };
}
