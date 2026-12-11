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

const RULES: Rule[] = [
  // PEM blocks. First, and matched whole: a later rule chopping a key into pieces
  // would leave most of it on the page.
  {
    re: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
    with: `-----BEGIN PRIVATE KEY----- ${REDACTED} -----END PRIVATE KEY-----`,
  },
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
  let out = text;
  for (const rule of RULES) out = out.replace(rule.re, rule.with);
  return out;
}
