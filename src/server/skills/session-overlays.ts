import { realpathSync } from "node:fs";
import { HARNESS_CAPABILITIES } from "@shared/harness-capabilities.ts";
import type { SessionSkillsDelivery } from "@shared/harness-capabilities.ts";
import { refreshGeminiOverlaySkills } from "../harness/gemini/home-overlay.ts";
import { liveSessionBundles } from "./session-bundle.ts";

// Session skill folders that reach their session through a private copy of the harness's home
// (`SessionSkillsDelivery` `home-overlay`) rather than a path the harness is handed: the home's
// skills folder links each copy, so a skills change has to reach that folder as well as the
// bundle. Its own module so the skills config, which runs it, does not import the launch path.

type HomeOverlay = Extract<SessionSkillsDelivery, { kind: "home-overlay" }>["overlay"];

function refreshOverlay(overlay: HomeOverlay, launchHome: string, root: string): void {
  // Named by the harness's capability; a new overlay becomes a case here.
  switch (overlay) {
    case "gemini-cli-home":
      refreshGeminiOverlaySkills(launchHome, root);
      return;
    case "codex-home":
      // The private `CODEX_HOME` is the bundle root itself, and its `skills` folder holds the
      // copies the bundle update has already rewritten in place; the operator's own skills are
      // linked again at the session's next resume (`harness/codex/session-home.ts`).
      return;
  }
}

/**
 * After a skills change: bring the private home of every running terminal session whose harness
 * carries its folder there (`home-overlay`) in line with that folder and the operator's own
 * skills, so the reload the loop types next finds both. Run once the links are reconciled and
 * the bundles updated. A terminal bundle is owned by its launch's home, which is where that
 * launch built its overlay; an embedded session's home belongs to its driver and is rebuilt at
 * its next launch, which is when a runtime with no reload reads it anyway.
 *
 * Returns problems; one session's failure never stops the rest, and never refuses the change.
 */
export function refreshSessionSkillOverlays(now = Date.now()): string[] {
  const problems: string[] = [];
  for (const bundle of liveSessionBundles(now)) {
    const owner = bundle.manifest.owner;
    if (owner.kind !== "launch-home") continue;
    const delivery = HARNESS_CAPABILITIES[bundle.manifest.agent].sessionSkills?.delivery.terminal;
    if (delivery?.kind !== "home-overlay") continue;
    try {
      // Spelled as the launch spelled it (`prepareSessionSkills`), so unchanged links stay put.
      refreshOverlay(delivery.overlay, owner.path, realpathSync(bundle.root));
    } catch (err) {
      problems.push(`couldn't refresh the skills of the session home in ${owner.path}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  return problems;
}
