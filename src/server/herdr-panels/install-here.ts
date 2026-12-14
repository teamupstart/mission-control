import { ensureBoardKey } from "../home-dispatch/herdr-board-key.ts";
import { installHerdrPanels, type HerdrPanelsInstall } from "./install.ts";
import { resolveMctlArgv } from "./mctl.ts";
import { panelMods } from "./mods.ts";
import { defaultHomeDeps } from "./status.ts";

/**
 * Installs the Mission Control panels into this machine's Herdr app home, with this machine's
 * `mctl` and board key. The one place those dependencies are wired, shared by Setup's button
 * (`setup/service.ts`) and `npm run herdr:install`, so the two cannot drift apart.
 */
export function installHerdrPanelsHere(): HerdrPanelsInstall {
  return installHerdrPanels({
    ...defaultHomeDeps(),
    mctlArgv: () => resolveMctlArgv(),
    boardKey: () => ensureBoardKey(),
    panelMods,
  });
}
