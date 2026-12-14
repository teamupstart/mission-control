import { homedir } from "node:os";
import type { Hono } from "hono";
import {
  BACKGROUND_SERVICE_CONSENT, BACKGROUND_SERVICE_ROUTES, BackgroundServiceInstallRequestSchema, type BackgroundServiceRead,
} from "../shared/background-service.ts";
import {
  installBackgroundService, readServiceStatus, resolveServiceApp, restartBackgroundService, uninstallBackgroundService,
  type ServiceEnv,
} from "../main/background-service.ts";
import { BACKGROUND_SERVICE_FLAG_ID } from "../shared/feature-flag-registry.ts";
import { disabledFeatureResponse } from "./feature-flags/index.ts";
import { parseBody } from "./http-body.ts";
import { trustedLoopbackJsonRequest } from "./loopback.ts";

/**
 * The background service controls. Deliberately not behind the headless-mode flag (`requireFeature`): the
 * person must be able to remove a service after turning the flag off. Installing needs a body that says
 * `consent: true`, so no caller can register a service by accident.
 */
export interface BackgroundServiceRouteDeps extends Omit<ServiceEnv, "env"> {
  env?: Readonly<Record<string, string | undefined>>;
  /**
   * Runs work after the response is sent. Restart and uninstall stop the very daemon that is answering when
   * it is the service's own, so they answer first. Tests run it inline.
   */
  defer?: (work: () => Promise<unknown>) => void;
  /** Whether new installs are switched on (the Background service preview). Status, restart and removal never ask. */
  installEnabled?: () => boolean;
}

export function registerBackgroundServiceRoutes(app: Hono, deps: BackgroundServiceRouteDeps = {}): void {
  const env = deps.env ?? process.env;
  const service: ServiceEnv = { env, ...(deps.home ? { home: deps.home } : { home: env.HOME ?? homedir() }), ...(deps.ld ? { ld: deps.ld } : {}), ...(deps.health ? { health: deps.health } : {}) };
  const defer = deps.defer ?? ((work) => { setTimeout(() => void work().catch(() => undefined), 200); });
  // Restart and removal answer before they run, so a launchctl refusal cannot be in their response. It is kept
  // here, logged, and shown by the next read until another action starts.
  let lastFailure: string | null = null;
  let pending: "restart" | "uninstall" | null = null;
  const lifecycle = (operation: string, run: () => Promise<{ ok: boolean; failures: ReadonlyArray<{ label: string; message: string }> }>) => {
    lastFailure = null;
    // Set before the response goes out, so a poll that arrives before the work starts already sees it.
    pending = operation === "uninstall" ? "uninstall" : "restart";
    defer(async () => {
      try {
        const result = await run();
        if (!result.ok) lastFailure = result.failures.map((f) => `${f.label}: ${f.message}`).join("; ") || `${operation} failed`;
      } catch (error) {
        lastFailure = error instanceof Error ? error.message : String(error);
      }
      pending = null;
      if (lastFailure) console.error(`background service ${operation} failed: ${lastFailure}`);
    });
  };

  const read = async (): Promise<BackgroundServiceRead> => {
    const status = await readServiceStatus(service);
    const app = resolveServiceApp(env);
    const job = (j: typeof status.daemon) => ({ label: j.label, loaded: j.loaded, pid: j.pid });
    return {
      state: status.state, healthy: status.healthy, daemon: job(status.daemon), foreman: job(status.foreman),
      installProblem: app.ok ? null : app.message, lastFailure, pending, consent: [...BACKGROUND_SERVICE_CONSENT],
    };
  };

  app.get(BACKGROUND_SERVICE_ROUTES.read, async (c) => c.json(await read()));

  app.post(BACKGROUND_SERVICE_ROUTES.install, async (c) => {
    if (!trustedLoopbackJsonRequest(c)) return c.json({ error: "forbidden" }, 403);
    // A new install is a preview; an installation that already exists is never gated.
    const disabled = deps.installEnabled ? (deps.installEnabled() ? undefined : c.json({ error: "This feature is disabled.", feature: BACKGROUND_SERVICE_FLAG_ID }, 404)) : disabledFeatureResponse(c, BACKGROUND_SERVICE_FLAG_ID);
    if (disabled) return disabled;
    const parsed = await parseBody(c, BackgroundServiceInstallRequestSchema, { strict: true });
    if (!parsed.ok) return parsed.res;
    const before = await readServiceStatus(service);
    if (before.state === "loaded") return c.json({ ok: true, already: true });
    const result = await installBackgroundService(service, { replaceLegacy: parsed.data.replaceLegacy === true });
    if (!result.ok) return c.json({ ok: false, reason: result.reason, error: result.message, message: result.message }, result.reason === "launchctl" ? 500 : 409);
    return c.json({ ok: true });
  });

  app.post(BACKGROUND_SERVICE_ROUTES.restart, async (c) => {
    if (!trustedLoopbackJsonRequest(c)) return c.json({ error: "forbidden" }, 403);
    const status = await readServiceStatus(service);
    if (status.state === "not-installed" || status.state === "legacy") return c.json({ ok: false, error: "The background service is not installed." }, 409);
    lifecycle("restart", () => restartBackgroundService(service));
    return c.json({ ok: true });
  });

  app.post(BACKGROUND_SERVICE_ROUTES.uninstall, async (c) => {
    if (!trustedLoopbackJsonRequest(c)) return c.json({ error: "forbidden" }, 403);
    lifecycle("uninstall", () => uninstallBackgroundService(service));
    return c.json({ ok: true });
  });
}
