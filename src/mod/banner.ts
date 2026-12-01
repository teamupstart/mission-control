import { dispatchBannerPlain, type BannerPaneState } from "@shared/home-dispatch-banner.ts";
import type { HomeDispatchGlobal, HomeSessionRegistrationAnswer } from "@shared/home-dispatch.ts";
import { MOD_VERSION } from "./constants.ts";

/**
 * The global counts a registration answer carries. A daemon from before the `global` block answers
 * with the session's own `counts` only, and the banner then words those rather than going blank.
 */
function globalOf(answer: HomeSessionRegistrationAnswer): HomeDispatchGlobal {
  if (answer.global) return answer.global;
  return { running: answer.counts.running, waiting: answer.counts.waiting, blocked: 0, queued: 0, ready: 0, slots: { used: 0, ceiling: 0 } };
}

/**
 * The start-up banner (spec 7.21). The daemon's own lines (built by the same function, for a pane that
 * is not open yet) are used while the pane is closed. Once the pane opens the pane key reads `close`, and
 * only the mod knows that, so it builds the same line itself from the same function.
 */
export function bannerLines(answer: HomeSessionRegistrationAnswer, pane: BannerPaneState = "closed"): readonly string[] {
  if (pane === "closed" && answer.banner && answer.banner.length > 0) return answer.banner;
  return dispatchBannerPlain({
    harness: "claude",
    global: globalOf(answer),
    menuOffered: answer.offerLauncher,
    versionMismatch: answer.daemonVersion !== MOD_VERSION,
    pane,
  });
}
