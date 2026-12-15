import { endFlags, runEnd, type EndCommand } from "./end-session.ts";
import type { CommandSpec } from "./types.ts";

// `mctl kill`: the dashboard's Kill, on the terminal. The shared flow is in `end-session.ts`.

const USAGE = "mctl kill [<session>] [-y|--yes] [--json] [--no-color]";
const END: EndCommand = { action: "kill", name: "kill", usage: USAGE };

export const command: CommandSpec = {
  name: "kill",
  summary: "Kill a session, as the dashboard's Kill does",
  usage: USAGE,
  completion: { flags: endFlags("kill"), positionals: ["session"] },
  owner: "P10",
  implemented: true,
  run: (argv, io) => runEnd(END, argv, io),
};
