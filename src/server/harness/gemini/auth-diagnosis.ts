import { isProviderCapacityMessage } from "../../llm/provider-failure.ts";
import { scrubSecrets } from "../../util/scrub-secrets.ts";
import { AppServerError } from "../codex/app-server/client.ts";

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

/** What kind of failure a Gemini CLI error is. */
export type GeminiFailureKind = "capacity" | "authentication" | "other";

export interface GeminiFailure {
  kind: GeminiFailureKind;
  /** Redacted, single-line, bounded. Safe for a card, a log line and an HTTP body. */
  message: string;
  /** The JSON-RPC code, when the failure was one. */
  code: number | null;
}

/** Where to point an operator whose Gemini CLI cannot sign in. */
export const GEMINI_SIGN_IN_REMEDY =
  "Run gemini in a terminal to sign in, or set GEMINI_API_KEY (or your Vertex AI environment), then try again";

/**
 * The extra step a RESUME needs. Gemini CLI 0.72.1 reopens a conversation (`session/load`) only
 * under a sign-in method saved in its settings - an API key exported in the environment is
 * enough to START a session and not enough to REOPEN one.
 */
export const GEMINI_RESUME_SIGN_IN_REMEDY =
  "Gemini CLI reopens a saved conversation only with a sign-in method saved in its settings. Run gemini once in a terminal and choose how to sign in, then resume again";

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
  const remedy =
    failure.kind === "authentication"
      ? ` ${resuming ? GEMINI_RESUME_SIGN_IN_REMEDY : GEMINI_SIGN_IN_REMEDY}.`
      : "";
  const detail = failure.message.replace(/[.\s]+$/, "");
  return new Error(`Gemini CLI could not ${stage}: ${detail}.${remedy}`, { cause: err });
}
