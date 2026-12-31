// The shapes of well-known core credentials, in one place for every caller that needs them:
// the shared server redactor (`src/server/util/scrub-secrets.ts`) and browser-safe task-shaping
// validation (`src/shared/shaping.ts`). Browser-safe: no `node:` imports.
//
// Ownership boundary with `@secretlint/core` (`src/server/util/secretlint-engine.ts`):
// - This file is the single owner for browser-safe core prefixes that must also catch synthetic
//   or truncated forms (GitHub, Anthropic, OpenAI, AWS IAM IDs, Google `AIza`/`ya29.`, Slack
//   `xox[abposr]-`, GitLab `glpat-`, npm `npm_`, and JWTs). Secretlint's overlapping rules for
//   GitHub, Anthropic, OpenAI, and npm are excluded from `secretlint-engine.ts`.
// - All other third-party vendor token families (Stripe, Shopify, SendGrid, Linear, Bedrock
//   `ABSK`, Slack webhooks, GitLab secondary prefixes, etc.) are owned by `@secretlint/core`.
//
// These are SHAPES, not context. A match is a credential with high confidence whatever surrounds
// it, which is why a caller may act on one without asking what the text means.

/** A private key's armour header. A body without its header is not recognisable as a key. */
export const PRIVATE_KEY_HEADER = /-----BEGIN [A-Z ]*PRIVATE KEY-----/;

/** Frozen subset used to reproduce pre-secretlint Inspector inventory labels. */
export const LEGACY_SECRET_TOKEN_SHAPES: readonly RegExp[] = [
  // GitHub tokens, all current prefixes.
  /\bgh[pousr]_[A-Za-z0-9]{16,}/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}/,
  // Anthropic, OpenAI.
  /\bsk-ant-[A-Za-z0-9_-]{16,}/,
  /\bsk-[A-Za-z0-9]{32,}/,
  // OpenAI project, service-account and admin keys, whose prefix carries its own hyphen.
  /\bsk-(?:proj|svcacct|admin)-[A-Za-z0-9_-]{20,}/,
  // AWS access keys, Google API keys and Slack.
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/,
  /\bAIza[A-Za-z0-9_-]{30,}/,
  /\bxox[abposr]-[A-Za-z0-9-]{10,}/,
  // GitLab personal access tokens, npm tokens.
  /\bglpat-[A-Za-z0-9_-]{20,}/,
  /\bnpm_[A-Za-z0-9]{36}\b/,
  // JWTs: three base64url segments. The middle one carries the claims.
  // The lookbehind tries only the first `eyJ` of each segment. A later one in the same
  // segment cannot match where the first failed, and retrying every one made a long run
  // of `eyJ-` quadratic: 64 KB took seconds.
  /\beyJ(?<!\beyJ[A-Za-z0-9_-]*?\beyJ)[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/,
];

/** All current shapes, including AWS IAM identifiers and Google OAuth2 access tokens. */
export const SECRET_TOKEN_SHAPES: readonly RegExp[] = [
  ...LEGACY_SECRET_TOKEN_SHAPES,
  /\b(?:AROA|AIDA|ANPA|ANVA|ABIA|ACCA)[A-Z0-9]{16}\b/,
  /\bya29\.[A-Za-z0-9._-]{8,}/,
];

/** Whether `text` holds a well-known credential: a token shape or a private key header. */
export function holdsSecretShape(text: string): boolean {
  return PRIVATE_KEY_HEADER.test(text) || SECRET_TOKEN_SHAPES.some((shape) => shape.test(text));
}
