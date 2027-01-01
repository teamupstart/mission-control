import { z } from "zod";
import { UiPluginFingerprintSchema, UiPluginIdSchema } from "./ui-plugins.ts";
import { WORKFLOW_LIMITS } from "./workflow.ts";

/** The exact setting the operator clicked, never a transferable grant token. */
export const SessionControlAuthorizationSchema = z.object({
  requestId: z.string().guid(),
  sessionId: z.string().min(1).max(256),
  enabled: z.boolean(),
  /** Present only on a click confirming this specific Goal amendment. */
  goalAmendmentReviewId: z.uuid().optional(),
  /**
   * Present only on a click that saves, reverts or answers this session's intent
   * (docs/plans/editable-intent, contract C7). It labels the change's surface `desktop`, and
   * authorizes nothing: the same operation from a browser is logged as `browser`.
   */
  intentClick: z.literal(true).optional(),
}).strict();
export type SessionControlAuthorization = z.infer<typeof SessionControlAuthorizationSchema>;

export interface SessionControlAuthorizationMessage extends SessionControlAuthorization {
  type: "mission:session-control-authorization";
  id: string;
}
export interface SessionControlAuthorizationReply {
  type: "mission:session-control-authorization-reply";
  id: string;
  granted: boolean;
}

/** One operator click for one exact session-settings access choice. */
export const SessionSettingsAuthorizationSchema = SessionControlAuthorizationSchema.omit({ sessionId: true, goalAmendmentReviewId: true, intentClick: true });
export type SessionSettingsAuthorization = z.infer<typeof SessionSettingsAuthorizationSchema>;

export interface SessionSettingsAuthorizationMessage extends SessionSettingsAuthorization {
  type: "mission:session-settings-authorization";
  id: string;
}
export interface SessionSettingsAuthorizationReply {
  type: "mission:session-settings-authorization-reply";
  id: string;
  granted: boolean;
}

export const SESSION_SETTINGS_DESKTOP_REQUIRED = "Use Settings → Trust in the Mission Control desktop app to change session settings access.";

export const RecordWorkflowDecisionSchema = z.object({
  requestId: z.uuid(),
  decision: z.string().trim().min(1).max(WORKFLOW_LIMITS.eventPayloadBytes),
});
export type RecordWorkflowDecision = z.infer<typeof RecordWorkflowDecisionSchema>;

export const WorkflowDecisionAuthorizationSchema = z.union([
  RecordWorkflowDecisionSchema.extend({ runId: z.string().min(1).max(256) }).strict(),
  z.strictObject({
    requestId: z.uuid(),
    reviewId: z.string().min(1).max(256),
    decision: z.string().min(1),
  }),
]);
export type WorkflowDecisionAuthorization = z.infer<typeof WorkflowDecisionAuthorizationSchema>;

export type WorkflowDecisionAuthorizationMessage = WorkflowDecisionAuthorization & {
  type: "mission:workflow-decision-authorization";
  id: string;
};
export interface WorkflowDecisionAuthorizationReply {
  type: "mission:workflow-decision-authorization-reply";
  id: string;
  granted: boolean;
}

export const WORKFLOW_DECISION_DESKTOP_REQUIRED =
  "Record this decision from the run’s Intent tab in the Mission Control desktop app using its own daemon.";

/**
 * A daemon the desktop app did not start (the background service, or one launched on its own)
 * has no private channel to the shell, so it cannot confirm that the operator clicked this answer.
 * Said in the words of the cause and the consequence: the refusal reads as an error, and
 * the offer to send the answer anyway says what that send does not do.
 */
export const WORKFLOW_DECISION_CHANNEL_UNAVAILABLE =
  "This daemon cannot verify a workflow decision because the desktop app did not start it " +
  "(it is the background service or was launched separately). You can still send the answer to " +
  "the session, but it will not be recorded as a workflow decision.";

/**
 * The exact resident Launch the operator clicked: one launch request of one profile revision.
 * A profile whose pinned revision turns **Control other sessions** on gives its run the existing
 * session-control grant only when the daemon consumes this, for that request, profile and
 * revision, over the same private channel as the menu's authorization above.
 */
export const ResidentLaunchAuthorizationSchema = z.object({
  // Ordinary launches mint a UUID; profile restarts use residentRestartRequestId(runId)
  // so every retry names the same replacement. Both still bind one exact launch click.
  requestId: z.string().refine(
    (id) => z.string().guid().safeParse(id.replace(/^resident-restart:/, "")).success,
    "Expected a UUID or resident-restart:<UUID>",
  ),
  profileId: z.string().min(1).max(200),
  revision: z.number().int().positive(),
}).strict();
export type ResidentLaunchAuthorization = z.infer<typeof ResidentLaunchAuthorizationSchema>;

export interface ResidentLaunchAuthorizationMessage extends ResidentLaunchAuthorization {
  type: "mission:resident-launch-authorization";
  id: string;
}
export interface ResidentLaunchAuthorizationReply {
  type: "mission:resident-launch-authorization-reply";
  id: string;
  granted: boolean;
}

/**
 * The exact copy of a plugin the operator approved: one request, one plugin, one fingerprint. The
 * same click cannot approve another plugin, or a version that arrived after the window was read.
 */
export const UiPluginApprovalSchema = z.strictObject({
  requestId: z.uuid(),
  pluginId: UiPluginIdSchema,
  fingerprint: UiPluginFingerprintSchema,
});
export type UiPluginApproval = z.infer<typeof UiPluginApprovalSchema>;

export interface UiPluginApprovalMessage extends UiPluginApproval {
  type: "mission:plugin-approval";
  id: string;
}
export interface UiPluginApprovalReply {
  type: "mission:plugin-approval-reply";
  id: string;
  granted: boolean;
}

/**
 * A click inside a plugin's own page, spent on one protected action. Each arms the same one-use
 * grant as that action's button in the dashboard.
 */
export type PluginClickAuthorization =
  | { operation: "set-session-control"; grant: Pick<SessionControlAuthorization, "requestId" | "sessionId" | "enabled"> }
  | { operation: "set-session-settings"; grant: SessionSettingsAuthorization }
  | { operation: "launch-resident"; grant: ResidentLaunchAuthorization }
  | { operation: "record-decision"; grant: RecordWorkflowDecision & { runId: string } }
  | { operation: "report-issue"; grant: { requestId: string; draftIdentity: string } };

export const SESSION_CONTROL_DESKTOP_REQUIRED =
  "Changing session control requires the Mission Control desktop app and its own daemon. " +
  "Stop any standalone daemon, then reopen the desktop app.";

/** How long the shell keeps a trusted click armed before the daemon must consume it. */
export const CLICK_AUTHORIZATION_TTL_MS = 15_000;
