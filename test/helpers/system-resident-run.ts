// Seeds a system resident (Copilot) run for tests that need a caller `copilotCaller` accepts.
// Import it dynamically, after the test file has set its fixture home: it opens the database.
import { randomUUID } from "node:crypto";
import { BUILTIN_RESIDENTS } from "../../src/server/residents/builtin-residents.ts";
import {
  getResidentProfile,
  markResidentRunLaunched,
  reconcileBuiltinResidentProfiles,
  reserveResidentRun,
} from "../../src/server/residents/store.ts";
import { COPILOT_PROFILE_ID } from "../../src/server/copilot/supervisor.ts";
import { residentLaunchInput } from "../../src/shared/residents.ts";

/** Write the built-in profiles, Copilot's included, as the daemon does at startup. */
export function seedBuiltinResidentProfiles(at = Date.now()): void {
  reconcileBuiltinResidentProfiles(BUILTIN_RESIDENTS, at);
}

/**
 * Reserve and launch a run of a resident profile for `taskId`, holding the system live slot
 * when the profile is Copilot's. Returns the run id.
 */
export function seedResidentRun(taskId: string, profileId = COPILOT_PROFILE_ID, at = Date.now()): string {
  seedBuiltinResidentProfiles(at);
  const profile = getResidentProfile(profileId);
  if (!profile) throw new Error(`no resident profile ${profileId}`);
  const id = randomUUID();
  const reservation = reserveResidentRun({
    id,
    profileId,
    profileRevision: profile.revision,
    taskId,
    launchRequestId: `test:${id}`,
    launchInput: residentLaunchInput(null, ""),
    repoSpelling: "",
    persona: null,
    runInstructions: "",
    at,
    systemLiveSlot: profileId === COPILOT_PROFILE_ID ? profileId : null,
  });
  if (!reservation.reserved) throw new Error(`could not reserve a run of ${profileId}`);
  markResidentRunLaunched(id, null, at);
  return id;
}
