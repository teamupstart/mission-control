import { randomUUID } from "node:crypto";
import { readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { PLUGINS_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { desktopLinkPath } from "@shared/harness-runtime.mjs";
import { featureEnabled, onFeatureFlagsChanged } from "../feature-flags/index.ts";
import { serveServiceVerifier } from "./service-verifier.ts";

/**
 * How the desktop app finds the background service to prove a click to it. The service writes an
 * address file that only its owner can read: the socket where it checks the app and remembers its
 * public key, and the name of this run of the daemon, which every ticket must carry.
 *
 * It is there while the `plugins` flag is on. Voice has the same socket check in its own address
 * file while voice is on, and neither needs the other.
 */

/** Names this run of the daemon. A ticket for an earlier run is not accepted. */
export const DAEMON_RUN = randomUUID();

/** Whether this daemon takes tickets. The app's own daemon has a private channel instead. */
export const servesDesktopLink = (env: NodeJS.ProcessEnv = process.env): boolean =>
  process.platform === "darwin" && env.MISSION_BACKGROUND_SERVICE === "1";

const RETRY_MS = 5_000;

/** Publish the address while plugins are on. Returns what withdraws it. */
export function serveDesktopLink(
  file = desktopLinkPath(),
  { run = DAEMON_RUN, serve = serveServiceVerifier }: { run?: string; serve?: () => Promise<{ path: string; close: () => unknown }> } = {},
): () => void {
  let active: AbortController | null = null;
  let retry: NodeJS.Timeout | undefined;

  const open = async ({ signal }: AbortController): Promise<void> => {
    const verifier = await serve();
    if (signal.aborted) return void verifier.close();
    signal.addEventListener("abort", () => {
      verifier.close();
      withdraw(file, run);
    }, { once: true });
    const temp = `${file}.${randomUUID()}`;
    try {
      writeFileSync(temp, JSON.stringify({ verifier: verifier.path, run }), { mode: 0o600, flag: "wx" });
      renameSync(temp, file);
    } finally {
      rmSync(temp, { force: true });
    }
  };
  const reconcile = (): void => {
    clearTimeout(retry);
    if (!featureEnabled(PLUGINS_FLAG_ID)) {
      active?.abort();
      active = null;
      return;
    }
    if (active) return;
    const mine = active = new AbortController();
    void open(mine).catch((error: unknown) => {
      if (mine.signal.aborted) return;
      console.error("[plugins] could not publish the desktop link:", error);
      mine.abort();
      active = null;
      retry = setTimeout(reconcile, RETRY_MS);
      retry.unref();
    });
  };
  const stopFlags = onFeatureFlagsChanged(reconcile);
  reconcile();
  return () => {
    stopFlags();
    clearTimeout(retry);
    active?.abort();
    active = null;
  };
}

/** Delete the address, unless a daemon started since has written its own. */
function withdraw(file: string, run: string): void {
  try {
    if ((JSON.parse(readFileSync(file, "utf8")) as { run?: unknown }).run === run) rmSync(file, { force: true });
  } catch { /* Already gone, or not ours to read. */ }
}
