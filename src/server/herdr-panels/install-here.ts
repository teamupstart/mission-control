import { resolve } from "node:path";

import { TOKEN_PATH } from "../config.ts";
import { ensureBoardKey } from "../home-dispatch/herdr-board-key.ts";
import { installHerdrPanels, type HerdrPanelsInstall } from "./install.ts";
import { panelMods } from "./mods.ts";
import { defaultHomeDeps } from "./status.ts";

/** Installs the panels from either the dashboard's Setup or `npm run herdr:install`. */
export function installHerdrPanelsHere(): HerdrPanelsInstall {
  return installHerdrPanels({
    ...defaultHomeDeps(),
    tokenFile: resolve(TOKEN_PATH),
    boardKey: () => ensureBoardKey(),
    panelMods,
  });
}
