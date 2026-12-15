import { daemonBaseUrl } from "../../mod/daemon-link.ts";
import { ensureBoardKey } from "../home-dispatch/herdr-board-key.ts";
import { installHerdrPanels, type HerdrPanelsInstall } from "./install.ts";
import { installedMctl, mctlArgv, supportsHerdr } from "./mctl.ts";
import { panelMods } from "./mods.ts";
import { defaultHomeDeps, herdrAppHome } from "./status.ts";

/** Installs the panels from either the dashboard's Setup or `npm run herdr:install`. */
export async function installHerdrPanelsHere(): Promise<HerdrPanelsInstall> {
  const deps = defaultHomeDeps();
  const mctl = await installedMctl();
  if (mctl && !(await supportsHerdr(mctl))) {
    return {
      ok: false,
      home: herdrAppHome(deps),
      installed: [],
      warnings: ["The selected mctl does not support Herdr. Update Mission Control and make sure its mctl is first on your PATH."],
    };
  }
  return installHerdrPanels({
    ...deps,
    mctlArgv: () => mctl ? mctlArgv(mctl, daemonBaseUrl(deps.env)) : null,
    boardKey: () => ensureBoardKey(),
    panelMods,
  });
}
