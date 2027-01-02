import { createPublicKey, type KeyObject } from "node:crypto";
import { readFileSync } from "node:fs";
import type { IpcMain, WebContents } from "electron";
import { z } from "zod";
import { signPluginApproval } from "../server/desktop-link/tickets.ts";
import { desktopLinkPath } from "../shared/harness-runtime.mjs";
import { UiPluginApprovalSchema } from "../shared/session-control-authorization.ts";
import type { UiPluginTicket } from "../shared/ui-plugins.ts";
import { logMain } from "./main-log.ts";
import { consumeUiPluginApproval } from "./session-control-authorization.ts";
import { SERVICE_VERIFIER_PATH, sendServiceVerifier } from "./voice-connection.ts";

/**
 * The app's side of the desktop link (`src/server/desktop-link/`): turn one Approve click into a
 * signed ticket for the background service, which has no private channel to this app.
 */

const Address = z.strictObject({ verifier: z.string().regex(SERVICE_VERIFIER_PATH), run: z.uuid() });

/** The ticket for a click armed for exactly this approval. Asking spends the click, whatever comes of it. */
export async function pluginApprovalTicket(
  value: unknown,
  key: () => Promise<KeyObject | undefined>,
  file = desktopLinkPath(),
): Promise<UiPluginTicket | null> {
  const approval = UiPluginApprovalSchema.safeParse(value);
  if (!approval.success || !consumeUiPluginApproval(approval.data)) return null;
  try {
    const { verifier, run } = Address.parse(JSON.parse(readFileSync(file, "utf8")));
    const privateKey = await key();
    if (!privateKey) throw new Error("the app's key is not available");
    // Sent every time: a service that restarted has forgotten it, and one that has it says so.
    const publicKey = createPublicKey(privateKey).export({ format: "der", type: "spki" }).toString("base64");
    if (!await sendServiceVerifier(verifier, publicKey)) throw new Error("the service did not accept this app");
    return signPluginApproval(privateKey, run, approval.data);
  } catch (error) {
    logMain(`Plugin approval could not reach the background service: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  }
}

/** Answer the dashboard's request for a ticket, from its own page and not from a frame in it. */
export function servePluginApprovalTicket(
  ipc: Pick<IpcMain, "handle">,
  dashboard: () => WebContents | undefined,
  key: () => Promise<KeyObject | undefined>,
): void {
  ipc.handle("mission:plugin-approval-ticket", (event, input: unknown) =>
    event.sender === dashboard() && event.senderFrame === event.sender.mainFrame ? pluginApprovalTicket(input, key) : null);
}
