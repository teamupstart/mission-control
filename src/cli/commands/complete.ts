import { endFlags, runEnd, type EndCommand } from "./end-session.ts";
import type { CommandSpec } from "./types.ts";

// `mctl complete`: the dashboard's Complete & close, on the terminal. The shared flow is in `end-session.ts`.

const USAGE =
  "mctl complete [<session>] [-y|--yes] [--outcome <text>] [--unblock-dependents] [--close-without-report] [--retro] [--json] [--no-color]";
const END: EndCommand = { action: "complete", name: "complete", usage: USAGE };

export const command: CommandSpec = {
  name: "complete",
  summary: "Mark a session's task done and close the session, as Complete & close does",
  usage: USAGE,
  completion: { flags: endFlags("complete"), positionals: ["session"] },
  owner: "P10",
  implemented: true,
  run: (argv, io) => runEnd(END, argv, io),
};
