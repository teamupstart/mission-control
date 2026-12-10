import type { RunResult } from "../util/exec.ts";

// Reading the Antigravity CLI (`agy`) for Setup, without ever asking it to do anything.
//
// Two commands, both read-only and neither sending a prompt: `agy --version`, and
// `agy usage --json`, which reports the signed-in account's quota. Measured on 1.5.25:
//
//  - signed in, `usage --json` exits 0 with one JSON object whose `status` is "SUCCESS" (the
//    quota buckets ride along in `command.data`);
//  - signed out, it exits 1 and prints "Error: Please sign in to view account usage. Launch the
//    CLI without arguments to sign in." on stdout.
//
// Only the verdict leaves this module. The quota itself is the account's, and Setup is not
// where it is shown, so nothing `usage` printed is ever carried as evidence.

/** How long either `agy` read may take. Short: Setup waits on it, and `usage` is one request. */
export const AGY_PROBE_TIMEOUT_MS = 8000;

/** The version `agy --version` printed, or null when it did not answer with one. */
export function readAgyVersion(result: RunResult): string | null {
  if (result.outcomeUnknown || result.overflowed || result.code !== 0) return null;
  const match = /^\s*v?(\d+\.\d+\.\d+[0-9A-Za-z.+-]*)\s*$/m.exec(result.stdout);
  return match ? match[1]! : null;
}

export type AgySignIn = "signed-in" | "signed-out" | "unknown";

/** What `agy usage --json` says about the sign-in. */
export function readAgySignIn(result: RunResult): AgySignIn {
  if (result.outcomeUnknown || result.overflowed) return "unknown";
  if (result.code === 0) {
    try {
      const body = JSON.parse(result.stdout.trim()) as { status?: unknown } | null;
      return body && typeof body === "object" && body.status === "SUCCESS" ? "signed-in" : "unknown";
    } catch {
      return "unknown";
    }
  }
  const said = `${result.stdout}\n${result.stderr}`;
  return /\bplease (?:sign|log) ?in\b|\bnot (?:signed|logged) in\b|\bunauthenticated\b/i.test(said) ? "signed-out" : "unknown";
}
