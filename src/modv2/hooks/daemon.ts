import type { EngineInterface } from "claude-code";
import type { ModFetchInit, ModFetchResult } from "../../mod/host.ts";
import { daemonBaseUrl, readDaemonToken, type DaemonEnv } from "../../mod/daemon-link.ts";

/**
 * The mod's one way to reach the daemon. It reuses v1's daemon link (the same environment names,
 * token files and loopback port as every other Mission Control client), so a change to where the
 * daemon lives is made once, in `src/mod/daemon-link.ts`.
 */

/** How long one request may take before the daemon counts as down. `$.http.fetch` has no deadline of its own. */
export const REQUEST_DEADLINE_MS = 10_000;

/** Each name is a literal so `claude plugin validate` can list the environment the mod reads. */
async function readEnv($: EngineInterface): Promise<DaemonEnv> {
  const [MISSION_PORT, FLEET_PORT, HARNESS_PORT, MISSION_HOME, FLEET_HOME, HARNESS_HOME, MISSION_API_TOKEN, MISSION_API_TOKEN_FILE, HOME] = await Promise.all([
    $.env.get("MISSION_PORT"),
    $.env.get("FLEET_PORT"),
    $.env.get("HARNESS_PORT"),
    $.env.get("MISSION_HOME"),
    $.env.get("FLEET_HOME"),
    $.env.get("HARNESS_HOME"),
    $.env.get("MISSION_API_TOKEN"),
    $.env.get("MISSION_API_TOKEN_FILE"),
    $.env.get("HOME"),
  ]);
  const env: Record<string, string> = {};
  const read = { MISSION_PORT, FLEET_PORT, HARNESS_PORT, MISSION_HOME, FLEET_HOME, HARNESS_HOME, MISSION_API_TOKEN, MISSION_API_TOKEN_FILE, HOME };
  for (const [name, value] of Object.entries(read)) if (value !== undefined) env[name] = value;
  return env;
}

/** Rejects once `ms` passes, so a request that never settles reads as "down" instead of stalling the poll. */
function withDeadline<T>($: EngineInterface, work: Promise<T>, ms: number): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = $.clock.after(ms, () => reject(new Error(`no answer within ${ms}ms`)));
    work.then(
      (value) => {
        timer.cancel();
        resolve(value);
      },
      (error: unknown) => {
        timer.cancel();
        reject(error);
      },
    );
  });
}

export interface DaemonFetcher {
  /** `http://127.0.0.1:<port>`, what the banner names as the daemon's address. */
  baseUrl: string;
  fetch: (path: string, init?: ModFetchInit) => Promise<ModFetchResult>;
}

/**
 * A fetcher for `src/mod/client.ts`'s calls. The token is read on every request, not once, so a
 * daemon that rotated its token is picked up without restarting the session.
 */
export async function createDaemonFetcher($: EngineInterface): Promise<DaemonFetcher> {
  const env = await readEnv($);
  const baseUrl = daemonBaseUrl(env);
  return {
    baseUrl,
    fetch: async (path, init) => {
      const token = await readDaemonToken(env, (file) => $.fs.read(file));
      const reply = await withDeadline($, $.http.fetch(`${baseUrl}${path}`, {
        method: init?.method ?? "GET",
        headers: { "x-harness-token": token, "x-harness-surface": "mod", "content-type": "application/json" },
        ...(init?.body === undefined ? {} : { body: JSON.stringify(init.body) }),
      }), REQUEST_DEADLINE_MS);
      return { status: reply.status, text: reply.text };
    },
  };
}
