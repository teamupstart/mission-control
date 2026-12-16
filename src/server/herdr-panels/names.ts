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
  /** A run's workflow board, opened as a pane beside the worker's terminal. */
  workflow: "mission-control-workflow",
  /** The cloned tab bar, with the Inbox and Sessions buttons beside Files and Changes. */
  tabs: "mission-control-tabs",
  /** A folder of shared data, not a mod: it holds `daemon.json`. */
  data: "mission-control-panels",
} as const;

/** The layout Setup clones from `main`. */
export const PANELS_LAYOUT = "mission-control";

export const DAEMON_FILE = "daemon.json";

/** An earlier build's list of daemon profiles (prod and dev), which the install removes. */
export const OLD_DAEMONS_FILE = "daemons.json";

/**
 * The earlier build's own names, which the install removes when they are its: the docked board mod
 * and the sidebar layout it sat in were both called this.
 */
export const OLD_BOARD = "mission-control";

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
  tree: "mission-control.tree",
  health: "mission-control.health",
  needs: "mission-control.needs",
  focusRequest: "mission-control.focus-request",
  /** Each open workflow board's pane, by run id, so a second open focuses it. */
  boards: "mission-control.boards",
} as const;

/** Where `daemon.json` is, under a Herdr app home. */
export const daemonPath = (home: string): string => join(home, "mods", PANEL_MODS.data, DAEMON_FILE);
