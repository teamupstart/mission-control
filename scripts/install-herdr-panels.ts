// `npm run herdr:install`: adds Mission Control's panels and layout to the Herdr app, the same
// install as Setup's "Add the Mission Control panels" button, without the dashboard.
//
// It writes into the Herdr app's home (`HERDR_APP_HOME`, else `~/.config/herdr-app`) and the board
// key into Mission Control's state home (`MISSION_HOME`). Point both at a scratch folder to try it
// without touching the real ones. It starts no daemon and opens nothing in the app.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { installHerdrPanelsHere } from "../src/server/herdr-panels/install-here.ts";

// The panels run this checkout's built `mctl` when there is one: the `~/.local/bin/mctl` shim runs
// whichever Mission Control app is installed, which may predate the `mctl herdr` commands.
// `MISSION_MCTL_BIN` still wins, and with no build the usual lookup applies.
const builtMctl = join(import.meta.dirname, "..", "dist", "cli", "mctl.mjs");
const useBuilt = !process.env.MISSION_MCTL_BIN && existsSync(builtMctl);
const result = installHerdrPanelsHere(useBuilt ? { mctlArgv: [process.execPath, builtMctl] } : {});

if (result.installed.length > 0) console.log(`In place in ${result.home}:\n${result.installed.map((path) => `  ${path}`).join("\n")}`);
for (const warning of result.warnings) console.warn(`warning: ${warning}`);

if (!result.ok) {
  console.error("The Mission Control panels were not installed.");
  process.exitCode = 1;
} else {
  console.log("Switch the Herdr app to the mission-control layout (layout.switch, ctrl-shift-l) to see them.");
}
