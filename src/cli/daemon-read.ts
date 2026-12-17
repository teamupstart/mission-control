import { daemonBaseUrl } from "../mod/daemon-link.ts";
import { daemonCall } from "./daemon-call.ts";
import type { CliIo } from "./commands/types.ts";

/**
 * One read of the daemon, and the one wording for why it failed. `mctl status` and every command
 * after it print these same sentences for an unreachable daemon, a refused token and headless mode
 * being off, so an operator learns each fix once. Only the command's own name prefixes the line.
 */

/** What a read gave back: the parsed body, or why there is none in words a person can act on. */
export type DaemonReading =
  | { ok: true; body: unknown }
  | { ok: false; problem: string; status: number | null; body: unknown };

/** The sentence for a daemon whose answer this `mctl` cannot read. */
export const UNREADABLE_ANSWER_PROBLEM = "the daemon's answer is not one this mctl reads (run `mctl doctor`)";

/** The sentence for a daemon that is not answering. */
export function unreachableProblem(env: CliIo["env"]): string {
  return `the Mission Control daemon did not answer at ${daemonBaseUrl(env)} (is the app running?)`;
}

/** GETs `path` from the daemon with the operator's token. A non-2xx answer carries its status and body. */
export function readDaemon(io: Pick<CliIo, "env" | "fetch">, path: string, timeoutMs: number, signal?: AbortSignal): Promise<DaemonReading> {
  return callDaemonJson(io, { path, timeoutMs, ...(signal ? { signal } : {}) });
}

/** POSTs `body` as JSON to `path`, with the same token, timeout and wording for a failure as a read. */
export function postDaemon(io: Pick<CliIo, "env" | "fetch">, path: string, body: unknown, timeoutMs: number): Promise<DaemonReading> {
  return callDaemonJson(io, { path, timeoutMs, method: "POST", body });
}

async function callDaemonJson(
  io: Pick<CliIo, "env" | "fetch">,
  call: { path: string; timeoutMs: number; method?: "POST"; body?: unknown; signal?: AbortSignal },
): Promise<DaemonReading> {
  let response: Response;
  try {
    response = await daemonCall({ env: io.env, fetch: io.fetch ?? ((url, init) => fetch(url, init)),
      ...call,
      // A call's own signal replaces its timeout, so a caller that wants both combines them here.
      ...(call.signal ? { signal: AbortSignal.any([AbortSignal.timeout(call.timeoutMs), call.signal]) } : {}),
    });
  } catch {
    return { ok: false, problem: unreachableProblem(io.env), status: null, body: null };
  }
  const body: unknown = await response.json().catch(() => null);
  if (response.ok) return { ok: true, body };
  const problem = refusalProblem(response.status, body);
  return { ok: false, problem, status: response.status, body };
}

/** The sentence for a daemon that answered with a refusal. */
export function refusalProblem(status: number, body: unknown): string {
  if (status === 401) return "the daemon refused the token (run `mctl doctor`)";
  const feature = typeof body === "object" && body !== null ? (body as { feature?: unknown }).feature : undefined;
  if (status === 404 && feature === "headless-mode") {
    return "headless mode is off (run `mctl setup`, or turn on the headless-mode preview in Mission Control)";
  }
  return `the daemon answered HTTP ${status} (run \`mctl doctor\`)`;
}
