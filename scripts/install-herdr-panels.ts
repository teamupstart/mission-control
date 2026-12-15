// `npm run herdr:install`: adds Mission Control's panels and layout to the Herdr app, the same
// install as Setup's "Add the Mission Control panels" button, without the dashboard.
//
// It writes into the Herdr app's home (`HERDR_APP_HOME`, else `~/.config/herdr-app`) and the board
// key into Mission Control's state home (`MISSION_HOME`). Point both at a scratch folder to try it
// without touching the real ones. It starts no daemon and opens nothing in the app.
import { installHerdrPanelsHere } from "../src/server/herdr-panels/install-here.ts";

const result = await installHerdrPanelsHere();

if (result.installed.length > 0) console.log(`In place in ${result.home}:\n${result.installed.map((path) => `  ${path}`).join("\n")}`);
for (const warning of result.warnings) console.warn(`warning: ${warning}`);

if (!result.ok) {
  console.error("The Mission Control panels were not installed.");
  process.exitCode = 1;
} else {
  console.log("Switch the Herdr app to the mission-control layout (layout.switch, ctrl-shift-l) to see them.");
}
