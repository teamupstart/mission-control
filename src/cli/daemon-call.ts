import { readFile } from "node:fs/promises";
import { daemonBaseUrl, readDaemonToken, type DaemonEnv } from "../mod/daemon-link.ts";

/**
 * The one way `mctl` calls the daemon: the operator's token, the CLI surface header, a timeout, and
 * no redirects. `status`, `trust`, `doctor` and the flag step all go through it, so a header the
 * daemon starts to require is added here and nowhere else. Each caller still decides what a
 * refusal or a bad answer means, because those differ (a statusline stays silent, doctor reports a row).
 */

/** What every call sends. An adapter's `fetch` must accept at least this, so a narrower one fails to type-check. */
export interface DaemonFetchInit {
  method: string;
  headers: Record<string, string>;
  body?: string;
  signal: AbortSignal;
  redirect: RequestRedirect;
}

/** Any `fetch` the commands use, with its own response type: the global one, the CLI's injected one, or a setup step's narrowed one. */
export type DaemonFetch = (url: string, init: DaemonFetchInit) => Promise<unknown>;

export interface DaemonCall<F extends DaemonFetch> {
  env: DaemonEnv;
  fetch: F;
  /** The path and query after the daemon's address, such as `/api/feature-flags`. */
  path: string;
  method?: "GET" | "PUT" | "PATCH" | "POST";
  /** Sent as JSON when present. */
  body?: unknown;
  timeoutMs: number;
  /**
   * Replaces the timeout as the call's abort signal, for a caller that owns the call's whole life
   * (a stream that stays open far longer than any timeout). `timeoutMs` is then unused.
   */
  signal?: AbortSignal;
  /** A token already read, for a caller that must tell "no token" apart from "token refused". */
  token?: string;
}

/** The token `mctl` sends: `MISSION_API_TOKEN`, else the first token file the daemon's clients read; `""` when none. */
export const readCliToken = (env: DaemonEnv): Promise<string> => readDaemonToken(env, (path) => readFile(path, "utf8"));

/** A failure that is not about reaching the daemon: it answered, or the call was refused before it was sent. */
export class DaemonAnswerError extends Error {}

/**
 * Thrown before any request when the token cannot be a header value. Node's own error for such a
 * header quotes the whole value, so a pasted token with a second line would leak into `mctl` output;
 * this message never includes it.
 */
export const INVALID_TOKEN_MESSAGE = "the daemon token contains characters a header cannot carry, such as a newline; check MISSION_API_TOKEN or the token file";

/** Visible ASCII, space and tab: what an HTTP header value may hold here. */
const HEADER_SAFE = /^[\t\x20-\x7e]*$/;

/** Calls the daemon and returns its response untouched. Rejects when the daemon cannot be reached or does not answer in time. */
export async function daemonCall<F extends DaemonFetch>(call: DaemonCall<F>): Promise<Awaited<ReturnType<F>>> {
  const token = call.token ?? (await readCliToken(call.env));
  if (!HEADER_SAFE.test(token)) throw new DaemonAnswerError(INVALID_TOKEN_MESSAGE);
  const body = call.body === undefined ? undefined : JSON.stringify(call.body);
  const init: DaemonFetchInit = {
    method: call.method ?? "GET",
    headers: { "x-harness-token": token, "x-harness-surface": "cli", ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body }),
    signal: call.signal ?? AbortSignal.timeout(call.timeoutMs),
    redirect: "error",
  };
  return (await call.fetch(`${daemonBaseUrl(call.env)}${call.path}`, init)) as Awaited<ReturnType<F>>;
}
