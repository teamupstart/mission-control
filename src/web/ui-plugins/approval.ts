import {
  UI_PLUGIN_DESKTOP_REQUIRED, UI_PLUGIN_SERVICE_APPROVAL, UI_PLUGIN_STANDALONE_APPROVAL,
  type ApproveUiPlugin, type UiPluginApprovalChannel,
} from "@shared/ui-plugins.ts";
import {
  authorizePluginApproval, canAuthorizePluginApproval, canTicketPluginApproval, pluginApprovalTicket,
} from "../lib/session-control-authorization.ts";

/** Why this window cannot approve a plugin, or null. `channel` is null until the daemon has answered. */
export function pluginApprovalBlocked(channel: UiPluginApprovalChannel | null): string | null {
  if (channel === "none") return UI_PLUGIN_STANDALONE_APPROVAL;
  if (!canAuthorizePluginApproval()) return UI_PLUGIN_DESKTOP_REQUIRED;
  return channel === "service" && !canTicketPluginApproval() ? UI_PLUGIN_SERVICE_APPROVAL : null;
}

/**
 * Send one approval with the click it came from. Call it inside that click: after any await the
 * click is over and arms nothing.
 */
export async function approveWithClick(
  pluginId: string,
  fingerprint: string,
  channel: UiPluginApprovalChannel,
  send: (id: string, body: ApproveUiPlugin) => Promise<{ ok: boolean; error?: string }>,
): Promise<{ ok: boolean; error?: string }> {
  const requestId = crypto.randomUUID();
  const click = { requestId, pluginId, fingerprint };
  if (!authorizePluginApproval(click)) return { ok: false, error: "The desktop app could not confirm your click. Try again." };
  if (channel !== "service") return send(pluginId, { requestId, fingerprint });
  const ticket = await pluginApprovalTicket(click);
  return ticket ? send(pluginId, { requestId, fingerprint, ticket })
    : { ok: false, error: "The desktop app could not prove your click to the background service. Try again." };
}
