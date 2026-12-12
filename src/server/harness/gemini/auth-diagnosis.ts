import { isProviderCapacityMessage } from "../../llm/provider-failure.ts";
import { scrubSecrets } from "../../util/scrub-secrets.ts";
import { AppServerError } from "../codex/app-server/client.ts";
import { AGY_SIGN_IN_COMMAND, GEMINI_UNSUPPORTED_ACCOUNT_REMEDY } from "@shared/gemini-sign-in.ts";

// What a failed Gemini CLI call MEANS, in the words an operator can act on.
//
// Gemini CLI's ACP agent reports a failure as a JSON-RPC error whose shape depends on where it
// was raised, measured against 0.72.1:
//
//  - its own refusals carry the reason in `message` - `-32000 "Authentication required"` from
//    `session/load` when no sign-in method is saved, `429 "Rate limit exceeded. Try again
//    later."` once its own backoff is spent;
//  - anything it did not anticipate is wrapped as `-32603 "Internal error"`, with the real
//    sentence in `data.details` ("Cannot enable privileged approval modes in an untrusted
//    folder.", "Invalid session identifier …").
//
// So the useful text is `data.details` when present and `message` otherwise, and every path
// that shows it to a person passes it through `redactGeminiDetail` first: a provider error
// can quote the request it refused, and a request can carry a key.

/**
 * What kind of failure a Gemini CLI error is.
 *
 * The names are a cross-phase contract (`docs/plans/gemini-antigravity-migration/`): later
 * phases add kinds for the Antigravity CLI and reuse `unsupported-account` for its tier
 * refusals, so a name here is never renamed.
 *
 *  - `unsupported-account`: Google refused the ACCOUNT, not the sign-in. Measured (scout T4):
 *    a personal Google login answers `session/new` with `-32000 "This client is no longer
 *    supported for Gemini Code Assist for individuals ..."` (`IneligibleTierError` on stderr).
 *    Signing in again cannot fix it, so it never gets the sign-in advice.
 *  - `interactive-prompt`: the agent asked for an interactive login on its protocol stream
 *    (scout T12b, a saved `oauth-personal` choice with no stored token) instead of answering
 *    `initialize`. Nothing on that stream can answer it.
 */
export type GeminiFailureKind = "capacity" | "authentication" | "unsupported-account" | "interactive-prompt" | "other";

export interface GeminiFailure {
  kind: GeminiFailureKind;
  /** Redacted, single-line, bounded. Safe for a card, a log line and an HTTP body. */
  message: string;
  /** The JSON-RPC code, when the failure was one. */
  code: number | null;
}

/**
 * Where to point an operator whose Gemini CLI cannot sign in.
 *
 * Never "run gemini to sign in": the Google login it would offer is refused for every personal
 * account (`unsupported-account`), so that advice sends the operator round a loop. What still
 * works in the Gemini CLI is a paid API key or Vertex AI; a Google login belongs in Antigravity.
 */
export const GEMINI_SIGN_IN_REMEDY =
  `Set GEMINI_API_KEY (or your Vertex AI environment) for the Gemini CLI, then try again. A personal Google account can no longer sign in to the Gemini CLI: sign in to Antigravity (\`${AGY_SIGN_IN_COMMAND}\`) instead`;

/**
 * The extra step a RESUME needs. Gemini CLI 0.72.1 reopens a conversation (`session/load`) only
 * under a sign-in method saved in its settings - an API key exported in the environment is
 * enough to START a session and not enough to REOPEN one.
 */
export const GEMINI_RESUME_SIGN_IN_REMEDY =
  "Gemini CLI reopens a saved conversation only with a sign-in method saved in its settings. Run gemini once in a terminal and choose the Gemini API key or Vertex AI (a personal Google account can no longer sign in to the Gemini CLI), then resume again";

/** Why a launch that met an interactive login prompt stopped, and the way forward. */
export const GEMINI_INTERACTIVE_PROMPT_REMEDY =
  `Its settings save the "Log in with Google" (oauth-personal) choice, and Mission Control cannot answer a login prompt. ${GEMINI_UNSUPPORTED_ACCOUNT_REMEDY}. To keep using the Gemini CLI, change its saved sign-in method to a Gemini API key or Vertex AI`;

export { GEMINI_UNSUPPORTED_ACCOUNT_REMEDY };

/**
 * The agent wrote something that is not a protocol frame before it answered `initialize`.
 *
 * Raised by the transport (`spawnAcpAgent`), which is the only layer that sees raw lines. The
 * line itself is never carried: the measured case is an OAuth URL with its `state` and code
 * challenge, which is nobody's business but the terminal it was meant for.
 */
export class GeminiInteractivePromptError extends Error {
  constructor() {
    super("Gemini CLI asked for an interactive login on its protocol stream instead of answering initialize");
    this.name = "GeminiInteractivePromptError";
  }
}

/**
 * Google's refusal of the account itself. Each alternative is measured or documented wording:
 * the server's sentence (scout T4), the error class Gemini CLI names it with on stderr, and the
 * `UNSUPPORTED_CLIENT` reason the Code Assist API attaches to the same refusal.
 */
const UNSUPPORTED_ACCOUNT_TEXT =
  /no longer supported for gemini code assist for individuals|\bIneligibleTierError\b|\bUNSUPPORTED_CLIENT\b/i;

/** Whether a Gemini CLI diagnostic is Google refusing the account (`unsupported-account`). */
export function isGeminiUnsupportedAccountText(text: string): boolean {
  return UNSUPPORTED_ACCOUNT_TEXT.test(text);
}

const AUTH_FAILURE_TEXT =
  /\b(?:authentication required|api key (?:not valid|is missing|missing)|api_key_invalid|invalid api key|unauthenticated|permission_denied|401|403|not logged in|failed to (?:login|authenticate)|please set an auth method|re-?authenticate)\b/i;

/** One line, secrets scrubbed, bounded. */
export function redactGeminiDetail(text: string): string {
  const flat = scrubSecrets(text.replace(/\bBearer\s+[^\s,;]+/gi, "Bearer [redacted]"))
    // Google API keys are 39 characters beginning `AIza`; `scrubSecrets` already knows them.
    // A `key=` query parameter in a quoted request URL is the other place one turns up.
    .replace(/([?&]key=)[^&\s"']+/gi, "$1[redacted]")
    .replace(/\s+/g, " ")
    .trim();
  return flat.length > 400 ? `${flat.slice(0, 399)}…` : flat;
}

/** The sentence a JSON-RPC error actually carries, before redaction. */
function rawDetail(err: unknown): { text: string; code: number | null } {
  if (err instanceof AppServerError) {
    const data = err.data as { details?: unknown } | null;
    const details = data && typeof data === "object" && typeof data.details === "string" ? data.details : "";
    return { text: details.trim() || err.message, code: err.code };
  }
  if (err instanceof Error) return { text: err.message, code: null };
  return { text: String(err), code: null };
}

/**
 * Classify a failure Gemini CLI reported.
 *
 * Capacity is the one kind the supervisor acts on (`SdkTurnFailure`): the model is overloaded
 * and Gemini CLI's own retries are spent, so the work is unfinished rather than done. Gemini
 * CLI rewrites every HTTP 429 into the same sentence before it reaches the wire, so the code is
 * the only evidence left - and it is spent only after Gemini CLI's own exponential backoff, the
 * same point at which Codex reports "Selected model is at capacity". A 503 is the API's
 * "model overloaded". Quota and billing exhaustion never match `isProviderCapacityMessage`,
 * because waiting does not refill a plan.
 */
export function classifyGeminiFailure(err: unknown): GeminiFailure {
  const { text, code } = rawDetail(err);
  const message = redactGeminiDetail(text) || "Gemini CLI reported an error";
  if (err instanceof GeminiInteractivePromptError) return { kind: "interactive-prompt", message, code };
  // Before authentication: the refusal arrives as `-32000`, the same code as a missing login.
  if (isGeminiUnsupportedAccountText(text)) return { kind: "unsupported-account", message, code };
  if (code === 429 || code === 503 || isProviderCapacityMessage(text)) {
    return { kind: "capacity", message, code };
  }
  if (code === -32000 || AUTH_FAILURE_TEXT.test(text)) return { kind: "authentication", message, code };
  return { kind: "other", message, code };
}

/**
 * The error a launch rejects with, naming the remedy where there is one.
 *
 * `resuming` changes the remedy rather than the classification: an authentication failure
 * reopening a conversation is most often the saved-sign-in requirement above, which the
 * ordinary "sign in" advice would not fix for an operator who already exported a key.
 */
export function geminiLaunchError(stage: string, err: unknown, resuming = false): Error {
  const failure = classifyGeminiFailure(err);
  const remedy = geminiFailureRemedy(failure.kind, resuming);
  const detail = failure.message.replace(/[.\s]+$/, "");
  return new Error(`Gemini CLI could not ${stage}: ${detail}.${remedy ? ` ${remedy}.` : ""}`, { cause: err });
}

/** The next step for a failure of this kind, without a trailing period, or null when there is none. */
export function geminiFailureRemedy(kind: GeminiFailureKind, resuming = false): string | null {
  switch (kind) {
    case "authentication":
      return resuming ? GEMINI_RESUME_SIGN_IN_REMEDY : GEMINI_SIGN_IN_REMEDY;
    case "unsupported-account":
      return GEMINI_UNSUPPORTED_ACCOUNT_REMEDY;
    case "interactive-prompt":
      return GEMINI_INTERACTIVE_PROMPT_REMEDY;
    case "capacity":
    case "other":
      return null;
  }
}
