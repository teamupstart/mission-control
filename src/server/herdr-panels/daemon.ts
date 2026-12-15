import { readFileSync } from "node:fs";

import { daemonBaseUrl } from "../../mod/daemon-link.ts";
import { daemonPath } from "./names.ts";

/**
 * Where the Herdr panels find Mission Control: `mods/mission-control-panels/daemon.json`, written by
 * the install. One daemon, the one that ran Setup: the panels are a client of it as the dashboard
 * is, and nothing in them chooses between daemons.
 *
 * `url` is the daemon's loopback address. `tokenFile` is the token's path, never the token: the
 * panels' reads of `/dispatch/*` pass it to curl from the file, and their `/api/*` writes carry no
 * token at all, so the daemon takes them as the operator's, as it does the dashboard's.
 */
export interface DaemonFile {
  version: 1;
  url: string;
  tokenFile: string;
}

/** The file for this daemon: its address from the environment, as `mctl` resolves it. */
export function daemonFile(env: NodeJS.ProcessEnv, tokenFile: string): DaemonFile {
  return { version: 1, url: daemonBaseUrl(env), tokenFile };
}

export const daemonFileText = (file: DaemonFile): string => `${JSON.stringify(file, null, 2)}\n`;

/** The file's contents under a Herdr app home, or null when it is absent or not one. */
export function readDaemonFile(home: string): DaemonFile | null {
  try {
    const parsed = JSON.parse(readFileSync(daemonPath(home), "utf8")) as Partial<DaemonFile>;
    if (typeof parsed.url === "string" && typeof parsed.tokenFile === "string") {
      return { version: 1, url: parsed.url, tokenFile: parsed.tokenFile };
    }
  } catch {
    /* absent or not JSON */
  }
  return null;
}
