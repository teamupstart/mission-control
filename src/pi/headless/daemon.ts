import { readFile } from "node:fs/promises";
import type { ModFetchInit, ModFetchResult } from "../../mod/host.ts";
import { daemonBaseUrl, readDaemonToken, type DaemonEnv } from "../../mod/daemon-link.ts";
import { REQUEST_DEADLINE_MS } from "../../modv2/hooks/daemon.ts";

/**
 * The Pi extension's way to reach `/dispatch/*`, shaped like modv2's fetcher so `src/mod/client.ts`
 * serves both clients. It reuses the mod's daemon link (the same environment names, token files and
 * loopback port), so a change to where the daemon lives is made once. The token is read on every
 * request, so a rotated token is picked up without restarting Pi.
 */
export interface DaemonFetcher {
  baseUrl: string;
  fetch: (path: string, init?: ModFetchInit) => Promise<ModFetchResult>;
}

/** The surface header the daemon logs and rules by; a home session is a `mod` caller, whichever agent draws it. */
const SURFACE = "mod";

export function createDaemonFetcher(
  env: DaemonEnv,
  deps: { fetch?: typeof fetch; readText?: (path: string) => Promise<string> } = {},
): DaemonFetcher {
  const baseUrl = daemonBaseUrl(env);
  const send = deps.fetch ?? fetch;
  const readText = deps.readText ?? ((path: string) => readFile(path, "utf8"));
  return {
    baseUrl,
    fetch: async (path, init) => {
      const token = await readDaemonToken(env, readText);
      if (init?.guard && !init.guard()) throw new Error("the session ended before the request was sent");
      const reply = await send(`${baseUrl}${path}`, {
        method: init?.method ?? "GET",
        headers: { "x-harness-token": token, "x-harness-surface": SURFACE, "content-type": "application/json" },
        ...(init?.body === undefined ? {} : { body: JSON.stringify(init.body) }),
        signal: AbortSignal.timeout(REQUEST_DEADLINE_MS),
      });
      return { status: reply.status, text: await reply.text() };
    },
  };
}
