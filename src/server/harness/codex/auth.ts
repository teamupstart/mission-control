import { run } from "../../util/exec.ts";

/** How long `codex login status` may take before the check gives up and reports nothing. */
export const CODEX_LOGIN_STATUS_TIMEOUT_MS = 5_000;

/**
 * Whether `codex login status` said the CLI is signed out: one of its lines (stdout or stderr) is
 * exactly "Not logged in". The one reading of that command's signed-out answer, shared by the
 * resident launch check and the private form-fill probe.
 */
export function codexLoginStatusSignedOut(output: string): boolean {
  return output.split(/\r?\n/).some((line) => /^not logged in$/i.test(line.trim()));
}

/**
 * Why Codex cannot authenticate, read from `codex login status`, or null when it can or when the
 * answer is anything other than an explicit "Not logged in" (a timeout, a failed spawn, an
 * unfamiliar reply). A check that cannot tell never blocks a launch. Never throws.
 */
export async function readCodexAuthProblem(
  executable: string,
  env: Record<string, string | undefined>,
  timeoutMs: number = CODEX_LOGIN_STATUS_TIMEOUT_MS,
): Promise<string | null> {
  try {
    const result = await run(executable, ["login", "status"], { env, timeoutMs, input: "" });
    if (result.outcomeUnknown) return null;
    return codexLoginStatusSignedOut(`${result.stdout}\n${result.stderr}`)
      ? "Codex is not signed in: `codex login status` reports Not logged in. Run `codex login` to sign in."
      : null;
  } catch {
    return null;
  }
}
