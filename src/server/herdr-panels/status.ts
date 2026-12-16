import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { daemonFile, readDaemonFile } from "./daemon.ts";
import { layoutIsPatched, patchLayout } from "./layout-patch.ts";
import { DAEMON_FILE, PANELS_LAYOUT, PANEL_MODS } from "./names.ts";
import { tabsArePatched } from "./tabs-patch.ts";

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

const readText = (path: string): string | null => {
  try {
    return readFileSync(path, "utf8");
  } catch {
    return null;
  }
};

const MODS = [PANEL_MODS.inbox, PANEL_MODS.sessions, PANEL_MODS.status, PANEL_MODS.newTask, PANEL_MODS.workflow, PANEL_MODS.tabs] as const;

/**
 * Whether the panels are in the Herdr app's home and current: the five mods, the tab bar patched,
 * the layout patched, and `daemon.json` naming this daemon. Read only; the fix for any problem
 * is Setup's button, which the caller names.
 */
export function herdrPanelsStatus(deps: HerdrPanelsHomeDeps): HerdrPanelsStatus {
  const home = herdrAppHome(deps);
  const problems: string[] = [];

  const missing = MODS.filter((name) => !existsSync(join(home, "mods", name, "main.js")));
  if (missing.length > 0) problems.push(`mods missing: ${missing.join(", ")}`);

  const tabs = readText(join(home, "mods", PANEL_MODS.tabs, "main.js"));
  if (tabs !== null && !tabsArePatched(tabs)) problems.push(`${PANEL_MODS.tabs} is not the patched tab bar`);

  const layout = readText(join(home, "layouts", `${PANELS_LAYOUT}.json`));
  if (layout === null) problems.push(`the ${PANELS_LAYOUT} layout is missing`);
  else if (!layoutIsPatched(layout)) {
    const patched = patchLayout(layout);
    problems.push(patched.ok && patched.resized ? `the ${PANELS_LAYOUT} layout's status bar is an earlier build's height` : `the ${PANELS_LAYOUT} layout has no Inbox and Sessions panels`);
  }

  // The panels follow the daemon the file names, so a file naming another address is stale.
  const daemon = readDaemonFile(home);
  const file = `mods/${PANEL_MODS.data}/${DAEMON_FILE}`;
  if (!daemon) problems.push(`${file} is missing`);
  else if (daemon.url !== daemonFile(deps.env, "").url) problems.push(`${file} names ${daemon.url}, not this daemon`);

  return { installed: problems.length === 0, path: home, problems };
}
