import type { TourDefinition, TourId } from "./contracts.ts";
import { LIBRARY_TOUR } from "./tours/library.ts";
import { RESIDENTS_TOUR } from "./tours/residents.ts";
import { SEE_WORK_TOUR } from "./tours/see-work.ts";
import { SETUP_TOUR } from "./tours/setup.ts";
import { VOICE_PRACTICE_TOUR } from "./tours/voice-practice.ts";
import { WORKFLOWS_TOUR } from "./tours/workflows.ts";

/**
 * Every runnable tour, by id.
 *
 * `Record<TourId, ...>` is the point: a new member of `TourId` fails to compile until it has
 * a definition here, so the engine can resolve any tour App decides to run without a branch
 * on a concrete one. The runtime and navigation types differ per tour, which is why this is
 * typed loosely at the boundary and precisely at each use site.
 */
export const TOUR_DEFINITIONS = {
  "see-work": SEE_WORK_TOUR,
  "library": LIBRARY_TOUR,
  "workflows": WORKFLOWS_TOUR,
  "setup": SETUP_TOUR,
  "residents": RESIDENTS_TOUR,
  "voice-practice": VOICE_PRACTICE_TOUR,
} as const satisfies Record<TourId, TourDefinition<never, never>>;

export type TourDefinitions = typeof TOUR_DEFINITIONS;
