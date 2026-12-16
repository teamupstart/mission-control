import { PANEL_MODS } from "./names.ts";
import { HERDR_IMPORT, SHARED_JS } from "./source-shared.ts";
import { ANSWER_JS } from "./source-answer.ts";
import { INBOX_IMPORTS, INBOX_JS } from "./source-inbox.ts";
import { NEW_TASK_IMPORTS, NEW_TASK_JS } from "./source-new-task.ts";
import { SESSIONS_FILES, SESSIONS_IMPORTS, SESSIONS_JS } from "./source-sessions.ts";
import { STATUS_FILES, STATUS_IMPORTS, STATUS_JS } from "./source-status.ts";
import { WORKFLOW_IMPORTS, WORKFLOW_JS } from "./source-workflow.ts";

/**
 * Mission Control's Herdr panel mods as the files Setup writes into the Herdr app's home
 * (`mods/<name>/mod.json` and `main.js`). They travel as text in the daemon bundle, so they
 * arrive with the daemon they contact. A mod cannot import another, so each `main.js`
 * is its own imports, the shared helpers and its own body, joined here.
 *
 * The mods are a client of the daemon as the dashboard is: they read its inbox and roster as `mctl`
 * does, and everything the person does goes through the dashboard's own `/api` routes. The
 * JavaScript never holds the daemon token. The mods use Herdr's `exec` for daemon requests and
 * Herdr's shared state (`SHARED` in `names.ts`) to keep the panels in sync.
 */
export interface PanelMod {
  name: string;
  modJson: string;
  main: string;
  /** Other files written beside `main.js` (icons the mod draws), by file name. */
  files?: Readonly<Record<string, string>>;
}

const compose = (title: string, imports: string, body: string): string =>
  `// ${title}\n// Written by Mission Control's Setup; it reads Mission Control over its loopback API.\n\n${imports}\n${HERDR_IMPORT}\n${SHARED_JS}${body}`;

/** `mod.json`: placed only where the layout puts it, so nothing lands in the person's own layout. */
const modJson = (title: string, extra: Record<string, unknown> = {}): string => `${JSON.stringify({ place: "none", title, ...extra }, null, 2)}\n`;

export function panelMods(): PanelMod[] {
  return [
    {
      name: PANEL_MODS.inbox,
      // Focusable, so the Inbox's keys (digits, a, arrows) can be given the keyboard from outside.
      modJson: modJson("Mission Control Inbox", { focusable: true }),
      main: compose("Mission Control's Inbox panel: every request that needs you, answered in place.", INBOX_IMPORTS, ANSWER_JS + INBOX_JS),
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
      main: compose("Mission Control's New task dialog: files a task as the dashboard's New task does.", NEW_TASK_IMPORTS, NEW_TASK_JS),
    },
    {
      name: PANEL_MODS.workflow,
      modJson: modJson("Mission Control Workflow"),
      main: compose("Mission Control's workflow board: a run's rounds, stages and steps, and what can be done about it.", WORKFLOW_IMPORTS, WORKFLOW_JS),
    },
  ];
}
