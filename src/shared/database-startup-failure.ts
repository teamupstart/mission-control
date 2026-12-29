import { z } from "zod";
import { databaseSpaceSentence } from "./database-space.ts";

/**
 * Why the daemon could not open its database, left beside it for the desktop shell.
 *
 * The daemon exits before it can serve anything, and may belong to launchd rather than the app,
 * so a file in the state home is the one channel both owners share.
 */
export const DATABASE_STARTUP_FAILURE_FILE = "database-startup-failure.json";

export const DatabaseStartupFailureSchema = z.object({
  schema: z.literal(1),
  at: z.number(),
  space: z.object({ neededBytes: z.number().nonnegative(), availableBytes: z.number().nonnegative() }).nullable(),
  message: z.string().max(2_000),
});
export type DatabaseStartupFailure = z.output<typeof DatabaseStartupFailureSchema>;

/** What the startup page says about it. Both cases retry on their own. */
export function databaseStartupFailureCopy(failure: DatabaseStartupFailure): { title: string; description: string } {
  return failure.space
    ? { title: "Not enough disk space to finish upgrading",
        description: `${databaseSpaceSentence(failure.space)} Mission Control will continue on its own once there is room. Your data has not been changed.` }
    : { title: "Mission Control could not open its database",
        description: `${failure.message} Mission Control will keep trying. See daemon.log for details.` };
}
