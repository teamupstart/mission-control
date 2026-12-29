import type { Context, Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { SYSTEM_NOTIFICATIONS_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { SystemNotificationActionBodySchema } from "@shared/system-notifications.ts";
import { requireFeature } from "../feature-flags/index.ts";
import { parseBody } from "../http-body.ts";
import { trustedLoopbackJsonRequest } from "../loopback.ts";
import { operatorRefusal } from "../operator-policy.ts";
import type { SystemNotificationService } from "./service.ts";

const SYSTEM_NOTIFICATION_OPERATOR_REFUSAL =
  "Only the operator can acknowledge, retry, or launch troubleshooting for system alerts";

/** Every action body is `{}`, so anything larger is refused before it is read into memory. */
const actionBodyLimit = bodyLimit({
  maxSize: 1024,
  onError: (c) => c.json({ error: "System alert request is too large" }, 413),
});

function requireOperator(c: Context): Response | null {
  const refusal = operatorRefusal(c, SYSTEM_NOTIFICATION_OPERATOR_REFUSAL);
  return refusal ? c.json({ error: refusal }, 403) : null;
}

/**
 * Mount the daemon system alert action routes behind `SYSTEM_NOTIFICATIONS_FLAG_ID`:
 * - `POST /api/system-notifications/:id/acknowledge`
 * - `POST /api/system-notifications/:id/fix`
 * - `POST /api/system-notifications/:id/retry`
 *
 * No route accepts browser-supplied prompt text, filesystem paths, or shell commands:
 * every brief and retry handler lives strictly in `SystemNotificationSourceRegistry`.
 */
export function registerSystemNotificationRoutes(
  app: Hono,
  systemNotifications: SystemNotificationService | undefined,
): void {
  const gate = requireFeature(SYSTEM_NOTIFICATIONS_FLAG_ID);
  const unavailable = (c: Context) =>
    c.json({ error: "System notifications are unavailable in this build" }, 503);

  app.post("/api/system-notifications/:id/acknowledge", gate, actionBodyLimit, async (c) => {
    if (!trustedLoopbackJsonRequest(c)) return c.json({ error: "forbidden" }, 403);
    const denied = requireOperator(c);
    if (denied) return denied;
    if (!systemNotifications) return unavailable(c);
    const parsed = await parseBody(c, SystemNotificationActionBodySchema, { strict: true });
    if (!parsed.ok) return parsed.res;

    const outcome = systemNotifications.acknowledge(c.req.param("id"));
    if (!outcome.ok) return c.json({ error: outcome.error }, outcome.status);
    return c.json({ ok: true });
  });

  app.post("/api/system-notifications/:id/fix", gate, actionBodyLimit, async (c) => {
    if (!trustedLoopbackJsonRequest(c)) return c.json({ error: "forbidden" }, 403);
    const denied = requireOperator(c);
    if (denied) return denied;
    if (!systemNotifications) return unavailable(c);
    const parsed = await parseBody(c, SystemNotificationActionBodySchema, { strict: true });
    if (!parsed.ok) return parsed.res;

    const outcome = await systemNotifications.startFix(c.req.param("id"));
    if (!outcome.ok) return c.json({ error: outcome.error }, outcome.status);
    return c.json({
      ok: true,
      task: outcome.task,
      sessionId: outcome.sessionId,
      existing: outcome.existing,
    });
  });

  app.post("/api/system-notifications/:id/retry", gate, actionBodyLimit, async (c) => {
    if (!trustedLoopbackJsonRequest(c)) return c.json({ error: "forbidden" }, 403);
    const denied = requireOperator(c);
    if (denied) return denied;
    if (!systemNotifications) return unavailable(c);
    const parsed = await parseBody(c, SystemNotificationActionBodySchema, { strict: true });
    if (!parsed.ok) return parsed.res;

    const outcome = await systemNotifications.retry(c.req.param("id"));
    if (!outcome.ok) return c.json({ error: outcome.error }, outcome.status);
    return c.json(outcome.result);
  });
}
