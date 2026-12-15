import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { STATE_DIR } from "../config.ts";

/**
 * The Herdr app panels' key: what lets them answer requests as themselves
 * (`POST /dispatch/herdr/answers`), plan and review approvals included, which the route that
 * serves `mctl` refuses because workers run `mctl` too.
 *
 * The key is made once and kept in the daemon's state directory, readable by its owner only.
 * Setup hands it to the panels in `daemons.json`, and a panel includes it in its answer request.
 * It stops the accident, a worker approving its own plan with an ordinary command; a worker that
 * goes looking can read it from the Herdr app's config, as it can read the daemon's token.
 */

export const BOARD_KEY_FILE = "herdr-board.key";

export function boardKeyPath(stateDir: string = STATE_DIR): string {
  return join(stateDir, BOARD_KEY_FILE);
}

function readKey(path: string): string | null {
  try {
    const key = readFileSync(path, "utf8").trim();
    return /^[0-9a-f]{64}$/.test(key) ? key : null;
  } catch {
    return null;
  }
}

/** The board key, made the first time: every install hands out the same one, so an open panel keeps working. */
export function ensureBoardKey(path: string = boardKeyPath()): string {
  const existing = readKey(path);
  if (existing) return existing;
  const key = randomBytes(32).toString("hex");
  mkdirSync(dirname(path), { recursive: true });
  try {
    // Created exclusively and private: two installs at once agree on the first key made.
    writeFileSync(path, `${key}\n`, { mode: 0o600, flag: "wx" });
    chmodSync(path, 0o600);
    return key;
  } catch (error) {
    const made = (error as NodeJS.ErrnoException).code === "EEXIST" ? readKey(path) : null;
    if (made) return made;
    throw error;
  }
}

/** Whether `given` is the board key. No key made yet means nothing was installed: nothing matches. */
export function checkBoardKey(given: string, path: string = boardKeyPath()): boolean {
  const expected = readKey(path);
  if (!expected) return false;
  const a = Buffer.from(given);
  const b = Buffer.from(expected);
  return a.length === b.length && timingSafeEqual(a, b);
}
