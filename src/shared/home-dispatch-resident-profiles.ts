import { z } from "zod";
import {
  RESIDENT_RESTART_REQUEST_ID_REFUSAL,
  ResidentProfileDefaultsSchema,
  ResidentProfileSchema,
  isResidentRestartRequestId,
} from "./residents.ts";

/**
 * Wire contract of the two routes behind `mctl resident create`. `mctl` sends only the settings a
 * person set, so the daemon fills every other field with the default it gives a new profile in
 * the dashboard, and reports those defaults for the one place a client compares against them
 * (a raised spend cap). Browser safe: no `node:` imports. A later change only adds optional fields.
 */

/** `GET /dispatch/residents/profile-defaults`. */
export const ResidentProfileDefaultsAnswerSchema = z.object({ defaults: ResidentProfileDefaultsSchema });
export type ResidentProfileDefaultsAnswer = z.infer<typeof ResidentProfileDefaultsAnswerSchema>;

/** `POST /dispatch/residents/profiles`: 201 with the profile revision 1 wrote. */
export const ResidentProfileCreatedSchema = z.object({ profile: ResidentProfileSchema });
export type ResidentProfileCreated = z.infer<typeof ResidentProfileCreatedSchema>;

/**
 * Wire contract of the two routes behind `mctl resident ls` and `mctl resident start`.
 *
 * The roster is every live profile, built-ins included, with its status read from the live run
 * (a profile has at most the runs the daemon holds open). `mctl` keeps no list and no default of
 * its own: the launch request names the profile by id and says only what the person typed, and the
 * daemon fills the repository from the profile exactly as the dashboard's Launch does.
 */

/** What a profile is doing right now. `standing-by` is a live run that is idle until its next wake. */
export const RESIDENT_ROSTER_STATUSES = ["running", "standing-by", "paused", "not-running"] as const;
export const ResidentRosterStatusSchema = z.enum(RESIDENT_ROSTER_STATUSES);
export type ResidentRosterStatus = z.infer<typeof ResidentRosterStatusSchema>;

export const ResidentRosterEntrySchema = z.object({
  id: z.string().min(1),
  name: z.string(),
  builtIn: z.boolean(),
  /** The revision a launch would pin. */
  revision: z.number().int().positive(),
  mode: z.enum(["loop", "on-call"]),
  agent: z.string(),
  /** Null when the profile takes its provider's default model. */
  model: z.string().nullable(),
  /** The default repository's path; null when the resident works in a private directory. */
  repository: z.string().nullable(),
  /** Whether the profile allows a launch to grant control of other sessions. */
  allowsSessionControl: z.boolean(),
  status: ResidentRosterStatusSchema,
  /** When a looping resident next wakes, in epoch ms; null when it is not scheduled. */
  nextWakeAt: z.number().nullable(),
  /** The live run, when there is one. */
  runId: z.string().nullable(),
  taskId: z.string().nullable(),
});
export type ResidentRosterEntry = z.infer<typeof ResidentRosterEntrySchema>;

/** `GET /dispatch/residents/profiles`. */
export const ResidentRosterAnswerSchema = z.object({ profiles: z.array(ResidentRosterEntrySchema) });
export type ResidentRosterAnswer = z.infer<typeof ResidentRosterAnswerSchema>;

/**
 * `POST /dispatch/residents/profiles/:id/launch`. `repoRoot` absent means the profile's own default
 * repository (and its attachments); `null` is a private working directory; a path replaces it.
 * `controlSessions` is the explicit second key for session control and is never defaulted on.
 * Replaying the same `requestId` reads the same launch's outcome.
 */
export const CliResidentLaunchRequestSchema = z
  .object({
    requestId: z
      .string()
      .min(1)
      .max(200)
      .regex(/^[A-Za-z0-9._:-]+$/, "request id must be a token")
      // Only the restart route builds a restart's request id; as on the dashboard's launch.
      .refine((requestId) => !isResidentRestartRequestId(requestId), RESIDENT_RESTART_REQUEST_ID_REFUSAL),
    repoRoot: z.string().trim().min(1).nullable().optional(),
    instructions: z.string().optional(),
    controlSessions: z.boolean().default(false),
  })
  .strict();
export type CliResidentLaunchRequest = z.infer<typeof CliResidentLaunchRequestSchema>;

/** The launch's answer. `pending` is read again by replaying the request until it settles. */
export const CliResidentLaunchAnswerSchema = z.object({
  state: z.enum(["launched", "pending", "failed"]),
  profileId: z.string(),
  profileName: z.string(),
  /** The revision the run pinned. */
  revision: z.number().int().positive(),
  runId: z.string(),
  taskId: z.string(),
  /** The run's call sign, once it has one. */
  callSign: z.string().nullable(),
  mode: z.enum(["loop", "on-call"]),
  repository: z.string().nullable(),
  /** Whether this run holds session control, and which surface granted it. */
  controlSessions: z.boolean(),
  /** The grant is authorized but not applied yet; `controlSessions` turns true once it is. */
  controlPending: z.boolean().default(false),
  controlSurface: z.enum(["desktop", "cli"]).nullable(),
  /** Why a failed launch failed. */
  error: z.string().nullable(),
});
export type CliResidentLaunchAnswer = z.infer<typeof CliResidentLaunchAnswerSchema>;

/**
 * Why a launch that asks for session control is refused when its profile does not allow it, and how to
 * allow it. The daemon refuses with this reason and `mctl` prints the same words.
 */
export const SESSION_CONTROL_NOT_ALLOWED =
  "this profile does not allow control of other sessions. Turn on Control other sessions under Authority on the profile, then start it again with --control-sessions";
