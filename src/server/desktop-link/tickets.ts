import { createPublicKey, sign, verify, type KeyObject } from "node:crypto";
import { CLICK_AUTHORIZATION_TTL_MS, type UiPluginApproval } from "@shared/session-control-authorization.ts";
import type { UiPluginTicket } from "@shared/ui-plugins.ts";

/**
 * A plugin approval signed by the desktop app, for a daemon the app did not start. It proves one
 * click to one run of one daemon. The five protected actions have no ticket: nothing signed here
 * is accepted for them.
 *
 * The app signs with the key voice already uses for its own reports. Every kind of signature
 * starts with a line naming its purpose, so none can be used as another.
 */
const PURPOSE = "mission-plugin-approval/v1";

const payload = (run: string, { requestId, pluginId, fingerprint }: UiPluginApproval, expiresAt: number): Buffer =>
  Buffer.from([PURPOSE, run, requestId, pluginId, fingerprint, expiresAt].join("\n"));

export function signPluginApproval(key: KeyObject, run: string, approval: UiPluginApproval, now = Date.now()): UiPluginTicket {
  const expiresAt = now + CLICK_AUTHORIZATION_TTL_MS;
  return { expiresAt, signature: sign(null, payload(run, approval, expiresAt), key).toString("hex") };
}

/** The tickets one run of a daemon accepts, each once. */
export class PluginApprovalTickets {
  /** Requests already spent, until the ticket for them could not be used any more anyway. */
  private readonly spent = new Map<string, number>();

  constructor(
    private readonly run: string,
    /** The app's public key, once the service has checked that it is the app's. */
    private readonly publicKey: () => string | undefined = () => process.env.MISSION_VOICE_SHELL_PUBLIC_KEY,
    private readonly now: () => number = Date.now,
  ) {}

  accept(approval: UiPluginApproval, ticket: UiPluginTicket | undefined): boolean {
    const now = this.now();
    for (const [requestId, expiresAt] of this.spent) if (expiresAt <= now) this.spent.delete(requestId);
    const key = this.publicKey();
    if (!ticket || !key || ticket.expiresAt <= now || ticket.expiresAt > now + CLICK_AUTHORIZATION_TTL_MS) return false;
    try {
      const pinned = createPublicKey({ format: "der", type: "spki", key: Buffer.from(key, "base64") });
      if (pinned.asymmetricKeyType !== "ed25519"
        || !verify(null, payload(this.run, approval, ticket.expiresAt), pinned, Buffer.from(ticket.signature, "hex"))) return false;
    } catch {
      return false;
    }
    if (this.spent.has(approval.requestId)) return false;
    this.spent.set(approval.requestId, ticket.expiresAt);
    return true;
  }
}
