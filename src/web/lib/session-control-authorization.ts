import type { UiPluginTicket } from "@shared/ui-plugins.ts";
import type { PluginClickAuthorization, ResidentLaunchAuthorization, SessionControlAuthorization, SessionSettingsAuthorization, UiPluginApproval, WorkflowDecisionAuthorization } from "@shared/session-control-authorization.ts";

// Kept outside React's refresh boundary, like the public-report click capability.
const capability = typeof window === "undefined"
  ? null : window.missionDesktop?.claimSessionControlAuthorization?.() ?? null;

export function canAuthorizeSessionControl(): boolean { return capability !== null; }

export function authorizeSessionControl(input: SessionControlAuthorization): boolean {
  return capability !== null && window.missionDesktop?.authorizeSessionControl?.(capability, input) === true;
}

export function canAuthorizeSessionSettings(): boolean {
  return capability !== null && typeof window.missionDesktop?.authorizeSessionSettings === "function";
}

export function authorizeSessionSettings(input: SessionSettingsAuthorization): boolean {
  return capability !== null && window.missionDesktop?.authorizeSessionSettings?.(capability, input) === true;
}

/**
 * Arm the session-control grant for one resident launch. Call it synchronously inside the Launch
 * click, before the launch request is sent: outside a trusted click, or outside the desktop app,
 * it arms nothing and the launch starts without control.
 */
export function authorizeResidentLaunch(input: ResidentLaunchAuthorization): boolean {
  return capability !== null && window.missionDesktop?.authorizeResidentLaunch?.(capability, input) === true;
}

export function canAuthorizeWorkflowDecision(): boolean {
  return capability !== null && typeof window.missionDesktop?.authorizeWorkflowDecision === "function";
}

export function authorizeWorkflowDecision(input: WorkflowDecisionAuthorization): boolean {
  return capability !== null && window.missionDesktop?.authorizeWorkflowDecision?.(capability, input) === true;
}

/** Whether this window is the desktop app and can carry an approval. A browser tab cannot. */
export function canAuthorizePluginApproval(): boolean {
  return capability !== null && typeof window.missionDesktop?.authorizePluginApproval === "function";
}

/** Arm the approval of one exact copy. Call it inside the Approve click, before the request. */
export function authorizePluginApproval(input: UiPluginApproval): boolean {
  return capability !== null && window.missionDesktop?.authorizePluginApproval?.(capability, input) === true;
}

/** Whether a click inside a plugin's page can be spent on a protected action in this window. */
export function canAuthorizePluginClick(): boolean {
  return capability !== null && typeof window.missionDesktop?.authorizePluginClick === "function";
}

/** Arm one protected action for a click inside this plugin's frame. It may take five seconds to say. */
export async function authorizePluginClick(frame: HTMLIFrameElement, click: PluginClickAuthorization): Promise<boolean> {
  return capability !== null && await window.missionDesktop?.authorizePluginClick?.(capability, frame, click) === true;
}

/** Whether this desktop app can sign an approval for the background service. An older one cannot. */
export function canTicketPluginApproval(): boolean {
  return capability !== null && typeof window.missionDesktop?.pluginApprovalTicket === "function";
}

/** Exchange the click armed for this approval for a signed ticket. Null when it could not be confirmed. */
export async function pluginApprovalTicket(input: UiPluginApproval): Promise<UiPluginTicket | null> {
  if (capability === null) return null;
  return await window.missionDesktop?.pluginApprovalTicket?.(capability, input).catch(() => null) ?? null;
}
