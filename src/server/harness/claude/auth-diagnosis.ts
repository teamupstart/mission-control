import { run } from "../../util/exec.ts";
import { scrubSecrets } from "../../util/scrub-secrets.ts";

/**
 * Why a Claude Code session could not sign in to Claude, in the words an operator can act on.
 *
 * A resident's start is refused when its MCP servers cannot be confirmed. A Claude Code process
 * whose login has expired never initializes far enough to report them, so that check names
 * whichever server it looked for first, and the operator goes looking at MCP configuration for
 * a login problem. This module reads the real cause, so the refusal can say it instead.
 */

/** Claude Code's own advice for a login it cannot use, quoted from its error text. */
export const CLAUDE_LOGIN_REMEDY =
  "Run `claude auth login` to sign in again, or use `claude setup-token` and set CLAUDE_CODE_OAUTH_TOKEN for unattended jobs";

const AUTH_FAILURE_TEXT =
  /\b(?:failed to authenticate|not logged in|authentication_error|authentication_failed|invalid api key|invalid_api_key|401 unauthorized|oauth token (?:has )?expired|please run \/login|claude auth login)\b/i;

/** Whether `text` is Claude Code reporting that it could not authenticate. */
export function isClaudeAuthFailureText(text: string): boolean {
  return AUTH_FAILURE_TEXT.test(text);
}

/** One line of a diagnosis: secrets scrubbed, whitespace collapsed, bounded. */
export function boundedAuthDetail(text: string): string {
  const flat = scrubSecrets(text.replace(/\bBearer\s+[^\s,;]+/gi, "Bearer [redacted]")).replace(/\s+/g, " ").trim();
  return flat.length > 400 ? `${flat.slice(0, 399)}…` : flat;
}

/**
 * What `claude auth status --json` says is wrong with the login, or null when it reports a
 * usable one or cannot be read. `loginExpiresAt` is the login's own lifetime, past which Claude
 * Code refuses to renew it; an access token's hourly expiry is renewed silently and never shows
 * here.
 */
export function claudeAuthStatusProblem(stdout: string, now: number = Date.now()): string | null {
  let status: unknown;
  try {
    status = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (!status || typeof status !== "object") return null;
  const { loggedIn, loginExpiresAt } = status as { loggedIn?: unknown; loginExpiresAt?: unknown };
  if (loggedIn === false) return "Claude Code is not signed in";
  if (typeof loginExpiresAt === "string") {
    const expires = Date.parse(loginExpiresAt);
    if (Number.isFinite(expires) && expires <= now) {
      return `Claude Code's login reached its time limit at ${new Date(expires).toISOString()} and cannot be renewed`;
    }
  }
  return null;
}

/**
 * Ask the same `claude` binary, under the session's own environment, whether its login works.
 * Never throws: a status that cannot be read is no diagnosis, and the start goes ahead.
 *
 * It runs before every resident start, so it must be quick and must not hang: stdin is closed at
 * once, so a wrapper or build that reads its input cannot wait on it, and an answer slower than
 * the bound is no answer. The real command prints its JSON in well under a second.
 */
export async function readClaudeAuthProblem(
  executable: string,
  env: Record<string, string | undefined>,
  cwd?: string,
): Promise<string | null> {
  try {
    const result = await run(executable, ["auth", "status", "--json"], { env, cwd, timeoutMs: 5_000, input: "" });
    // `claude auth status` exits non-zero when signed out and still prints its JSON.
    return claudeAuthStatusProblem(result.stdout);
  } catch {
    return null;
  }
}

/**
 * The predicate of a refusal for a session that cannot authenticate ("cannot authenticate to
 * Claude: ..."), with the remedy when Claude Code's own text lacks one.
 */
export function claudeAuthProblem(detail: string): string {
  const reason = detail.replace(/[.\s]+$/, "");
  const remedy = /claude auth login/i.test(reason) ? "" : `. ${CLAUDE_LOGIN_REMEDY}`;
  return `cannot authenticate to Claude: ${reason}${remedy}`;
}
