import { SECRET_TOKEN_SHAPES } from "@shared/secret-shapes.ts";

interface Rule {
  re: RegExp;
  /** What replaces the match; `$1`-style captures are honoured. */
  with: string;
}

const REDACTED = "[redacted]";

/**
 * Basic-auth credentials embedded in a URL. The lookbehind tries only the first scheme start
 * of a run, for the same reason as the JWT shape: retrying each one made `a.a.a.` quadratic.
 */
export const URL_CREDENTIAL = /\b(?<!\b[a-z][a-z0-9+.-]*?)([a-z][a-z0-9+.-]*:\/\/)[^\s/:@]+:[^\s/@]+@/gi;

const PEM_BEGIN = /-----BEGIN [A-Z ]*PRIVATE KEY-----/g;
const PEM_END = /-----END [A-Z ]*PRIVATE KEY-----/g;
const PEM_REDACTED = `-----BEGIN PRIVATE KEY----- ${REDACTED} -----END PRIVATE KEY-----`;

/**
 * Replace each private key block with one marker, matched whole, exactly as
 * `BEGIN…PRIVATE KEY-----[\s\S]*?-----END…PRIVATE KEY-----` with the `g` flag would. That regex
 * rescanned to the end of the input from every header with no END after it, which made a
 * file of unclosed headers quadratic. Once one header has no END after it, no later header
 * has one either, so the scan stops there and stays linear.
 */
export function redactPrivateKeyBlocks(text: string): string {
  let out = "", copied = 0;
  for (;;) {
    PEM_BEGIN.lastIndex = copied;
    const begin = PEM_BEGIN.exec(text);
    if (!begin) break;
    PEM_END.lastIndex = begin.index + begin[0].length;
    const end = PEM_END.exec(text);
    if (!end) break;
    out += text.slice(copied, begin.index) + PEM_REDACTED;
    copied = end.index + end[0].length;
  }
  return copied ? out + text.slice(copied) : text;
}

const RULES: Rule[] = [
  // Use the same token shapes as the other credential checks.
  ...SECRET_TOKEN_SHAPES.map((shape): Rule => ({ re: new RegExp(shape.source, "g"), with: REDACTED })),
  // The AWS secret that usually sits beside a key id.
  { re: /\baws_secret_access_key\s*[=:]\s*\S+/gi, with: `aws_secret_access_key = ${REDACTED}` },
  // Assignments. The value must be QUOTED or unbroken-and-long: `const token = value`
  // in a code sample is ordinary prose about code, and redacting it would make the
  // reviewer useless at discussing exactly the code most worth discussing.
  {
    re: /\b(password|passwd|secret|token|api[-_]?key|access[-_]?key|client[-_]?secret)\b(\s*[:=]\s*)(["'][^"'\n]{8,}["']|[A-Za-z0-9+/=_-]{20,})/gi,
    with: `$1$2${REDACTED}`,
  },
  { re: URL_CREDENTIAL, with: `$1${REDACTED}@` },
];

/** Redact credential-shaped text before publishing or recording diagnostics. */
export function scrubSecrets(text: string): string {
  // PEM blocks first, matched whole: a later rule chopping a key into pieces would leave
  // most of it on the page.
  let out = redactPrivateKeyBlocks(text);
  for (const rule of RULES) out = out.replace(rule.re, rule.with);
  return out;
}
