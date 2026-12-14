import { z } from "zod";
import { ResidentProfileDefaultsSchema, ResidentProfileSchema } from "./residents.ts";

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
