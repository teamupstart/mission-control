// Achievements are kept out of Mission Control's telemetry, experience records included: no
// achievements surface causes a `featureVisit` or `featureAction`. These are the predicates the
// two callers that would otherwise record one - App's route effect and the palette - consult.
// `test/achievements-telemetry-exemption.test.ts` pins both, and that the callers use them.

import type { MissionRoute } from "../workflows/useWorkflowRoute.ts";
import type { PaletteTarget } from "../lib/palette-index.ts";

/** `#/achievements` and Settings > Achievements: routes that record no page visit. */
export function isAchievementsRoute(route: MissionRoute): boolean {
  return route.page === "achievements" || (route.page === "settings" && route.category === "achievements");
}

/** A palette row that leads to an achievements surface: selecting it records no search action. */
export function isAchievementsPaletteTarget(target: PaletteTarget): boolean {
  return target.kind === "route" && isAchievementsRoute(target.route);
}
