import { z } from "zod";

/**
 * The background service (daemon and Foreman as per-user launchd jobs). Its routes are NOT behind the
 * headless-mode flag: turning the flag off must never hide the way to remove a service.
 */
export const BACKGROUND_SERVICE_ROUTES = {
  read: "/api/service",
  install: "/api/service/install",
  restart: "/api/service/restart",
  uninstall: "/api/service/uninstall",
} as const;

export const BACKGROUND_SERVICE_STATES = ["not-installed", "legacy", "app-missing", "loaded", "not-running", "installed-not-loaded", "unverified"] as const;

/** What the consent dialog says. One list, shared by the CLI, the dashboard and the server's check. */
export const BACKGROUND_SERVICE_CONSENT = [
  "Installing the background service enables Headless mode and starts the Mission Control daemon and Foreman at every login, with no window open.",
  "Foreman and schedules can start agents and spend model tokens unattended, according to the autopilot and schedule settings you already chose. The service changes none of them.",
  "Logs: daemon.log and foreman.log in your Mission Control state folder. macOS shows its own background item notice.",
  "Remove it at any time: `mctl service uninstall`, or turn it off here. Your data, token and logs stay.",
] as const;

export const BackgroundServiceJobSchema = z.object({
  label: z.string(),
  loaded: z.boolean(),
  pid: z.number().int().nullable(),
});

export const BackgroundServiceReadSchema = z.object({
  state: z.enum(BACKGROUND_SERVICE_STATES),
  /** True when the daemon answered; null when the service is not loaded. */
  healthy: z.boolean().nullable(),
  daemon: BackgroundServiceJobSchema,
  foreman: BackgroundServiceJobSchema,
  /** Why this daemon cannot install the service (not started by a packaged app), or null. */
  installProblem: z.string().nullable(),
  startupNotice: z.string().optional(),
  /** What the last restart or removal, which runs after its response, reported as wrong; null when it worked. */
  lastFailure: z.string().nullable(),
  /** A restart or removal this daemon has accepted and not finished. The answer to "is it done" cannot be inferred from a healthy reply: the daemon answering may be the one about to be replaced. */
  pending: z.enum(["restart", "uninstall"]).nullable(),
  consent: z.array(z.string()),
});
export type BackgroundServiceRead = z.infer<typeof BackgroundServiceReadSchema>;

/** Installing needs the person's explicit yes; the server refuses a body without it. */
export const BackgroundServiceInstallRequestSchema = z.object({
  consent: z.literal(true),
  replaceLegacy: z.boolean().optional(),
}).strict();
