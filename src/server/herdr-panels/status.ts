import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { daemonEntry, parseDaemons, readDaemonsText } from "./daemons.ts";
import { PANELS_LAYOUT, PANEL_MODS } from "./names.ts";

/** What the status reading needs from outside, so a test points it at a temp home. */
export interface HerdrPanelsHomeDeps {
  env: NodeJS.ProcessEnv;
  home: string;
}

export interface HerdrPanelsStatus {
  /** True when nothing is missing or stale. */
  installed: boolean;
  /** The Herdr app home the reading is of. */
  path: string;
  /** What is missing or stale, each a sentence. Empty when installed. */
  problems: string[];
}

/** The Herdr app's home folder: `HERDR_APP_HOME`, as the app itself reads it, else its default. */
export function herdrAppHome(deps: HerdrPanelsHomeDeps): string {
  return deps.env.HERDR_APP_HOME || join(deps.home, ".config", "herdr-app");
}

export const defaultHomeDeps = (): HerdrPanelsHomeDeps => ({ env: process.env, home: homedir() });

const MODS = [PANEL_MODS.inbox, PANEL_MODS.sessions, PANEL_MODS.status, PANEL_MODS.newTask, PANEL_MODS.tabs] as const;

/**
 * Whether the panels are in the Herdr app's home: the five mods, the layout, and this daemon listed
 * in `daemons.json`. Read only; the fix for any problem is Setup's button, which the caller names.
 * The installer adds the patch checks (tab bar, layout anchors) beside these.
 */
export function herdrPanelsStatus(deps: HerdrPanelsHomeDeps): HerdrPanelsStatus {
  const home = herdrAppHome(deps);
  const problems: string[] = [];

  const missing = MODS.filter((name) => !existsSync(join(home, "mods", name, "main.js")));
  if (missing.length > 0) problems.push(`mods missing: ${missing.join(", ")}`);

  if (!existsSync(join(home, "layouts", `${PANELS_LAYOUT}.json`))) problems.push(`the ${PANELS_LAYOUT} layout is missing`);

  // Which daemon this is comes from the environment; its mctl and key are not compared, as they move.
  const id = daemonEntry(deps.env, [], "").id;
  if (!parseDaemons(readDaemonsText(home)).daemons.some((daemon) => daemon.id === id)) problems.push(`daemons.json does not list the ${id} daemon`);

  return { installed: problems.length === 0, path: home, problems };
}
