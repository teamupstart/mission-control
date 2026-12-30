import { z } from "zod";

/**
 * Non-secret path, port, and executable override variable names that Copilot may see
 * as active presence flags (names only, never values).
 */
export const COPILOT_ALLOWED_OVERRIDE_ENV_NAMES = [
  "MISSION_HOME",
  "FLEET_HOME",
  "HARNESS_HOME",
  "MISSION_PORT",
  "MISSION_WORKSPACE_DIRS",
  "MISSION_EXECUTABLE_PATHS",
  "MISSION_DROID_BIN",
  "MISSION_CLAUDE_BIN",
  "MISSION_CODEX_BIN",
  "MISSION_AGY_BIN",
  "MISSION_PI_BIN",
  "MISSION_GH_BIN",
  "CLAUDE_SKILLS_DIR",
  "CODEX_SKILLS_DIR",
  "GEMINI_SKILLS_DIR",
  "PI_SKILLS_DIR",
] as const;

export type CopilotAllowedOverrideEnvName = (typeof COPILOT_ALLOWED_OVERRIDE_ENV_NAMES)[number];

/** How the daemon selected its active state directory. */
export const COPILOT_STATE_DIR_SOURCES = [
  "MISSION_HOME",
  "FLEET_HOME",
  "HARNESS_HOME",
  "default",
  "legacy-default",
] as const;

export type CopilotStateDirSource = (typeof COPILOT_STATE_DIR_SOURCES)[number];

/** Packaging origin of the serving daemon process. */
export const COPILOT_RUNTIME_ORIGINS = [
  "bundled",
  "electron-development",
  "standalone",
] as const;

export type CopilotRuntimeOrigin = (typeof COPILOT_RUNTIME_ORIGINS)[number];

/** Request body schema for `POST /mcp/copilot/environment` (no arguments accepted). */
export const CopilotDaemonEnvironmentInputSchema = z.strictObject({});

/**
 * Allowlisted, read-only snapshot of the daemon's own state directory and narrow host
 * context, returned only to Copilot on operator turns.
 */
export const CopilotDaemonEnvironmentSchema = z.strictObject({
  daemon: z.strictObject({
    serviceVersion: z.string().min(1).max(64),
    runtimeOrigin: z.enum(COPILOT_RUNTIME_ORIGINS),
    listen: z.strictObject({
      host: z.string().min(1).max(64),
      port: z.number().int().min(1).max(65535),
    }),
  }),
  host: z.strictObject({
    platform: z.string().min(1).max(64),
    arch: z.string().min(1).max(64),
    hostname: z.string().min(1).max(64).nullable(),
    user: z.string().min(1).max(64).nullable(),
    homeDir: z.string().min(1).max(4096),
  }),
  stateDir: z.strictObject({
    path: z.string().min(1).max(4096),
    canonicalPath: z.string().min(1).max(4096),
    configuredBy: z.enum(COPILOT_STATE_DIR_SOURCES),
    isDefaultLocation: z.boolean(),
  }),
  configOverrides: z.strictObject({
    active: z
      .array(z.enum(COPILOT_ALLOWED_OVERRIDE_ENV_NAMES))
      .max(COPILOT_ALLOWED_OVERRIDE_ENV_NAMES.length),
  }),
  visibility: z.strictObject({
    browserHostVisible: z.literal(false),
    rawEnvironmentExposed: z.literal(false),
    secretContentsReadable: z.literal(false),
  }),
});

export type CopilotDaemonEnvironment = z.infer<typeof CopilotDaemonEnvironmentSchema>;
