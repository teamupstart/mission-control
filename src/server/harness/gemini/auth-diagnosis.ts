import { isProviderCapacityMessage, isUsageExhaustion } from "../../llm/provider-failure.ts";
import { scrubSecrets } from "../../util/scrub-secrets.ts";
import { AppServerError } from "../codex/app-server/client.ts";
import { AGY_SIGN_IN_COMMAND, GEMINI_UNSUPPORTED_ACCOUNT_REMEDY } from "@shared/gemini-sign-in.ts";
import { AGY_MINIMUM_VERSION, AGY_UPDATE_COMMAND, AgyVersionError } from "../../agy/version.ts";

// What a failed Gemini call MEANS, in the words an operator can act on.
//
// Gemini sessions run on the Antigravity CLI (`agy acp`). Its refusals, measured on 1.5.28
// (`spike-findings.md`): a missing or revoked login answers `session/new` with `-32000
// "Authentication required"` (`signed-out`); an unknown conversation is `-32002 "Session not
// found: <id>"`; and a spent quota is NOT an error at all - the turn streams "⚠ Individual quota
// reached ..." as its reply and ends `end_turn` with no usage (`quota`, read from the reply by
// the driver). Before agy answers anything, the launch itself can find no `agy`
// (`not-installed`), one older than the minimum (`too-old`), or a login prompt on the protocol
// stream (`interactive-prompt`).
//
// The offline `headless` runner also uses `isGeminiUnsupportedAccountText`. The legacy ACP agent
// reported failures as a
// JSON-RPC error whose shape depended on where it was raised, measured against 0.72.1:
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
 *  - `signed-out`: agy has no usable login (`-32000 "Authentication required"`).
 *  - `not-installed` / `too-old`: no `agy` to start, or one below `AGY_MINIMUM_VERSION` (D16).
 *  - `quota`: agy refused the turn because the account's quota for the model is spent. Not
 *    `capacity`: waiting minutes does not refill a weekly limit, so the supervisor must not
 *    retry it.
 *
 * `authentication` is the Gemini CLI's own sign-in failure, retained as a cross-phase identifier.
 */
export type GeminiFailureKind =
  | "capacity"
  | "authentication"
  | "unsupported-account"
  | "interactive-prompt"
  | "signed-out"
  | "not-installed"
  | "too-old"
  | "quota"
  | "other";

export interface GeminiFailure {
  kind: GeminiFailureKind;
  /** Redacted, single-line, bounded. Safe for a card, a log line and an HTTP body. */
  message: string;
  /** The JSON-RPC code, when the failure was one. */
  code: number | null;
}

/** Why a launch that met an interactive login prompt stopped, and the way forward. */
export const GEMINI_INTERACTIVE_PROMPT_REMEDY =
  `agy asked for an interactive login, which Mission Control cannot answer. Run \`${AGY_SIGN_IN_COMMAND}\` in a terminal, then try again`;

/** A missing or revoked agy login (`signed-out`). */
export const AGY_SIGNED_OUT_REMEDY =
  `Not signed in to Antigravity. Run \`${AGY_SIGN_IN_COMMAND}\` in a terminal, then try again. With a Gemini API key, set GEMINI_API_KEY in the daemon's environment and "modelProvider": "gemini" in agy's settings; with Vertex AI (Agent Platform), run gcloud auth application-default login and set AGY_ADC_AUTH. Mission Control never writes agy's settings`;

/** No `agy` executable (`not-installed`). */
export const AGY_NOT_INSTALLED_REMEDY =
  "Install the Antigravity CLI from https://antigravity.google/cli, or point MISSION_AGY_BIN at it, then try again";

/** An `agy` below the minimum (`too-old`). */
export const AGY_TOO_OLD_REMEDY = `Run \`${AGY_UPDATE_COMMAND}\` to install ${AGY_MINIMUM_VERSION} or newer, then try again`;

/** A spent quota (`quota`). */
export const AGY_QUOTA_REMEDY =
  "Choose a model from another quota group, or wait for the reset agy names. `agy usage` shows what is left";

/**
 * agy's quota refusal, as it streams it in place of a reply (spike answer 15): "⚠ Individual
 * quota reached. Please upgrade your subscription to increase your limits. Resets in ...".
 */
const AGY_QUOTA_TEXT = /\b(?:individual )?quota (?:reached|exceeded)\b/i;

/** Whether a turn's reply text is agy's quota refusal. */
export function isAgyQuotaText(text: string): boolean {
  return AGY_QUOTA_TEXT.test(text);
}

export { GEMINI_UNSUPPORTED_ACCOUNT_REMEDY };

/**
 * The agent wrote something that is not a protocol frame before it answered `initialize`.
 *
 * Raised by the transport (`spawnAcpAgent`), which is the only layer that sees raw lines. The
 * line itself is never carried: the measured case is an OAuth URL with its `state` and code
 * challenge, which is nobody's business but the terminal it was meant for.
 */
export class AgyNotInstalledError extends Error {
  constructor() {
    super("the Antigravity CLI (agy) is not installed, or Mission Control cannot find it");
    this.name = "AgyNotInstalledError";
  }
}

/** Raised when agy asks for an interactive sign-in on the protocol stream. */
export class GeminiInteractivePromptError extends Error {
  constructor() {
    super("agy asked for an interactive login on its protocol stream instead of answering initialize");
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
  const cause = err instanceof Error && err.cause !== undefined && !(err instanceof AppServerError) ? err.cause : null;
  if (cause instanceof AgyNotInstalledError || cause instanceof AgyVersionError || cause instanceof GeminiInteractivePromptError) {
    return classifyGeminiFailure(cause);
  }
  const { text, code } = rawDetail(err);
  const message = redactGeminiDetail(text) || "agy reported an error";
  if (err instanceof GeminiInteractivePromptError) return { kind: "interactive-prompt", message, code };
  if (err instanceof AgyNotInstalledError) return { kind: "not-installed", message, code };
  if (err instanceof AgyVersionError && err.kind === "too-old") return { kind: "too-old", message, code };
  // Before authentication: the refusal arrives as `-32000`, the same code as a missing login.
  if (isGeminiUnsupportedAccountText(text)) return { kind: "unsupported-account", message, code };
  if (isAgyQuotaText(text) || isUsageExhaustion(text)) return { kind: "quota", message, code };
  if (code === 429 || code === 503 || isProviderCapacityMessage(text)) {
    return { kind: "capacity", message, code };
  }
  if (code === -32000 || AUTH_FAILURE_TEXT.test(text)) return { kind: "signed-out", message, code };
  return { kind: "other", message, code };
}

/**
 * The error a launch rejects with, naming the remedy where there is one. agy reopens a
 * conversation under the same login that starts one, so a resume gets the same remedy.
 */
export function geminiLaunchError(stage: string, err: unknown): Error {
  const failure = classifyGeminiFailure(err);
  const remedy = geminiFailureRemedy(failure.kind);
  const detail = failure.message.replace(/[.\s]+$/, "");
  return new Error(`agy could not ${stage}: ${detail}.${remedy ? ` ${remedy}.` : ""}`, { cause: err });
}

/** The next step for a failure of this kind, without a trailing period, or null when there is none. */
export function geminiFailureRemedy(kind: GeminiFailureKind): string | null {
  switch (kind) {
    case "unsupported-account":
      return GEMINI_UNSUPPORTED_ACCOUNT_REMEDY;
    case "interactive-prompt":
      return GEMINI_INTERACTIVE_PROMPT_REMEDY;
    // Phase 1's kind, kept: agy's own sign-in failures classify as `signed-out`, so this is
    // reached only by a caller holding an older classification, and gets the same agy step.
    case "authentication":
    case "signed-out":
      return AGY_SIGNED_OUT_REMEDY;
    case "not-installed":
      return AGY_NOT_INSTALLED_REMEDY;
    case "too-old":
      return AGY_TOO_OLD_REMEDY;
    case "quota":
      return AGY_QUOTA_REMEDY;
    case "capacity":
    case "other":
      return null;
  }
}
