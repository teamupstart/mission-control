import { PANEL_MODS } from "./names.ts";
import { HERDR_IMPORT, SHARED_JS } from "./source-shared.ts";
import { INBOX_IMPORTS, INBOX_JS } from "./source-inbox.ts";
import { NEW_TASK_IMPORTS, NEW_TASK_JS } from "./source-new-task.ts";
import { SESSIONS_FILES, SESSIONS_IMPORTS, SESSIONS_JS } from "./source-sessions.ts";
import { STATUS_FILES, STATUS_IMPORTS, STATUS_JS } from "./source-status.ts";

/**
 * Mission Control's four Herdr panel mods as the files Setup writes into the Herdr app's home
 * (`mods/<name>/mod.json` and `main.js`). They travel as text in the daemon bundle, so they
 * arrive with the daemon whose `mctl` they run. A mod cannot import another, so each `main.js`
 * is its own imports, the shared helpers and its own body, joined here.
 *
 * None of them holds a token: they run the selected daemon's `mctl` through Herdr's `exec`
 * (profiles in `daemons.json`, see `names.ts`) and talk to each other through Herdr's shared
 * state (`SHARED` in `names.ts`).
 */
export interface PanelMod {
  name: string;
  modJson: string;
  main: string;
  /** Other files written beside `main.js` (icons the mod draws), by file name. */
  files?: Readonly<Record<string, string>>;
}

const compose = (title: string, imports: string, body: string): string =>
  `// ${title}\n// Written by Mission Control's Setup; it reads Mission Control through mctl, never directly.\n\n${imports}\n${HERDR_IMPORT}\n${SHARED_JS}${body}`;

/** `mod.json`: placed only where the layout puts it, so nothing lands in the person's own layout. */
const modJson = (title: string, extra: Record<string, unknown> = {}): string => `${JSON.stringify({ place: "none", title, ...extra }, null, 2)}\n`;

export function panelMods(): PanelMod[] {
  return [
    {
      name: PANEL_MODS.inbox,
      // Focusable, so the Inbox's keys (digits, a, arrows) can be given the keyboard from outside.
      modJson: modJson("Mission Control Inbox", { focusable: true }),
      main: compose("Mission Control's Inbox panel: every request that needs you, answered in place.", INBOX_IMPORTS, INBOX_JS),
    },
    {
      name: PANEL_MODS.sessions,
      modJson: modJson("Mission Control Sessions"),
      main: compose("Mission Control's Sessions panel: tasks by section; a click jumps to the terminal.", SESSIONS_IMPORTS, SESSIONS_JS),
      files: SESSIONS_FILES,
    },
    {
      name: PANEL_MODS.status,
      modJson: modJson("Mission Control Status"),
      main: compose("Mission Control's status bar and poller: the daemon, its health, the badge and the toasts.", STATUS_IMPORTS, STATUS_JS),
      files: STATUS_FILES,
    },
    {
      name: PANEL_MODS.newTask,
      modJson: modJson("Mission Control New task"),
      main: compose("Mission Control's New task dialog: files a task through the selected daemon.", NEW_TASK_IMPORTS, NEW_TASK_JS),
    },
  ];
}
