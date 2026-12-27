import type { Hono } from "hono";
import { GUIDANCE_NOT_CONFIGURED_MESSAGE, GuidanceSetupReadInputSchema, GuidanceSetupSaveInputSchema } from "@shared/guidance-matching.ts";
import { McpPlanPublicationSchema } from "@shared/protocol.ts";
import { parseBody } from "../../http-body.ts";
import { sessionRepositoryIdentity } from "../../plans/authority.ts";
import type { Registry } from "../../registry.ts";
import { guidanceSetupRead, guidanceSetupSave, setupRepositoryName } from "./setup-entry.ts";
import { guidanceMatchingFlagsOn } from "./selector.ts";

/**
 * The two daemon routes behind the setup skill's guidance tools (`guidance_setup_read` and
 * `guidance_setup_save`). With the preview flag or Task shaping off both answer the plain
 * not-configured sentence before they look at the session, the checkout or any file, so a session
 * that was never part of this feature sees exactly what it saw without it.
 *
 * The checkout is the session's own issued repository slot, resolved by the daemon. A request
 * never names a path.
 */
export function registerGuidanceSetupRoutes(app: Hono, deps: { registry: Registry; authed: (c: { req: { header: (name: string) => string | undefined } }) => boolean }): void {
  const { registry, authed } = deps;

  const checkoutFor = (body: { env: Parameters<Registry["findSessionByEnv"]>[0]; sessionId: string | null; cwd: string | null; repoSlot: string }) => {
    const session = registry.findSessionByEnv(body.env, body.sessionId, body.cwd);
    if (!session || session.state === "exited") return { ok: false as const, status: 403 as const, error: "Guidance setup needs a registered, active Mission Control session." };
    try {
      const identity = sessionRepositoryIdentity(registry, session, body.repoSlot);
      // The session's agent and task are what a header reference such as {caller.agent} resolves to, as at dispatch.
      return {
        ok: true as const, checkout: identity.checkout, repository: setupRepositoryName(identity.repoRoot),
        caller: { agent: session.agent, conversation: identity.task?.id ?? null },
      };
    } catch (error) {
      return { ok: false as const, status: 403 as const, error: error instanceof Error ? error.message : "The repository slot is not available to this session." };
    }
  };

  app.post("/mcp/guidance-setup/read", async (c) => {
    if (!authed(c)) return c.json({ error: "unauthorized" }, 401);
    if (!guidanceMatchingFlagsOn()) return c.json({ configured: false, message: GUIDANCE_NOT_CONFIGURED_MESSAGE });
    const parsed = await parseBody(c, McpPlanPublicationSchema.merge(GuidanceSetupReadInputSchema));
    if (!parsed.ok) return parsed.res;
    const target = checkoutFor(parsed.data);
    if (!target.ok) return c.json({ error: target.error }, target.status);
    const { env: _env, sessionId: _sessionId, cwd: _cwd, ...input } = parsed.data;
    return c.json(await guidanceSetupRead(target, input));
  });

  app.post("/mcp/guidance-setup/save", async (c) => {
    if (!authed(c)) return c.json({ error: "unauthorized" }, 401);
    if (!guidanceMatchingFlagsOn()) return c.json({ saved: false, kind: "not-configured", reason: GUIDANCE_NOT_CONFIGURED_MESSAGE });
    const parsed = await parseBody(c, McpPlanPublicationSchema.merge(GuidanceSetupSaveInputSchema));
    if (!parsed.ok) return parsed.res;
    const target = checkoutFor(parsed.data);
    if (!target.ok) return c.json({ error: target.error }, target.status);
    const { env: _env, sessionId: _sessionId, cwd: _cwd, ...input } = parsed.data;
    return c.json(await guidanceSetupSave(target, input));
  });
}
