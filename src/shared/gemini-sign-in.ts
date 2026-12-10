// Where a Gemini operator signs in now, in the one wording every surface shares.
//
// From 2026-06-18 Google refuses personal Google accounts (free, AI Pro, Ultra) in the Gemini
// CLI, whatever the operator does: the server answers "This client is no longer supported for
// Gemini Code Assist for individuals" and signing in again cannot change it. So no surface may
// tell a personal account to sign in to the Gemini CLI again. A paid API key and Vertex AI
// still work there; a Google login belongs in Antigravity (`agy`), where Mission Control's
// Gemini sessions are moving. Browser-safe: the model catalog's sign-in hint reads it too.

/** The command that signs the Antigravity CLI in, run once in a terminal. */
export const AGY_SIGN_IN_COMMAND = "agy acp --login";

/** The remedy for a personal Google account the Gemini CLI refused. No trailing period. */
export const GEMINI_UNSUPPORTED_ACCOUNT_REMEDY =
  `Google stopped serving personal accounts in the Gemini CLI on 2026-06-18. Sign in to Antigravity (\`${AGY_SIGN_IN_COMMAND}\`); Mission Control's Gemini sessions move to it`;
