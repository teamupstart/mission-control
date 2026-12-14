import { join } from "node:path";

/**
 * What Mission Control's Herdr panels are called in the Herdr app's home, from one place so the
 * installer, the mods' generator and the tests agree. The mods themselves cannot import this: they
 * are written out as plain files, so they carry the same strings.
 */
export const PANEL_MODS = {
  inbox: "mission-control-inbox",
  sessions: "mission-control-sessions",
  status: "mission-control-status",
  newTask: "mission-control-new-task",
  /** The cloned tab bar, with the Inbox and Sessions buttons beside Files and Changes. */
  tabs: "mission-control-tabs",
  /** A folder of shared data, not a mod: it holds `daemons.json`. */
  data: "mission-control-panels",
} as const;

/** The layout Setup clones from `main`. */
export const PANELS_LAYOUT = "mission-control";

export const DAEMONS_FILE = "daemons.json";

/** The tab bar commands `keys.json` delivers (`<mod>.<command>`). */
export const TAB_COMMANDS = { inbox: "inbox", sessions: "sessions", newTask: "new-task" } as const;

/** Default chords, in a `layout:mission-control` section of `keys.json`; the person can rebind them. */
export const DEFAULT_CHORDS = {
  [TAB_COMMANDS.inbox]: "cmd-alt-i",
  [TAB_COMMANDS.sessions]: "cmd-alt-s",
  [TAB_COMMANDS.newTask]: "cmd-alt-n",
} as const;

/** The Herdr shared-state keys the mods use to talk to each other. */
export const SHARED = {
  daemon: "mission-control.daemon",
  tree: "mission-control.tree",
  health: "mission-control.health",
  needs: "mission-control.needs",
  focusRequest: "mission-control.focus-request",
} as const;

/** Where `daemons.json` is, under a Herdr app home. */
export const daemonsPath = (home: string): string => join(home, "mods", PANEL_MODS.data, DAEMONS_FILE);
