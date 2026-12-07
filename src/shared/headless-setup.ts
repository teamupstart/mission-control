import { z } from "zod";

/**
 * Wire contract for headless setup from the desktop app (FR-05, spec 7.14): the readiness rows the
 * Settings sub-menu draws and the bodies of its action routes. The rows are built from the same
 * check functions `mctl doctor` runs, so the command line and the dashboard cannot disagree.
 * Browser safe: no `node:` imports.
 */

/** The steps of `mctl setup`, in the order it runs them. */
export const SETUP_STEP_IDS = ["daemon", "flag", "trust", "mod", "keys", "pi", "agents", "codex", "doctor"] as const;
export type SetupStepId = (typeof SETUP_STEP_IDS)[number];

export const HEADLESS_SETUP_ROUTES = {
  readiness: "/api/headless/setup",
  installShim: "/api/headless/setup/shim",
  runStep: "/api/headless/setup/step",
  runAll: "/api/headless/setup/run",
} as const;

export const HEADLESS_READINESS_STATES = ["ok", "missing", "unknown"] as const;

/** What the row's action does. `shim` installs `~/.local/bin/mctl`; `step` runs one setup step; `manual` is text for the person. */
export const HeadlessReadinessFixSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("shim") }),
  z.object({ kind: z.literal("step"), step: z.enum(SETUP_STEP_IDS) }),
  z.object({ kind: z.literal("manual"), text: z.string() }),
  z.object({ kind: z.literal("none") }),
]);
export type HeadlessReadinessFix = z.infer<typeof HeadlessReadinessFixSchema>;

export const HeadlessReadinessRowSchema = z.object({
  /** The doctor check's name, or `mctl` for the command row. */
  id: z.string().min(1),
  label: z.string().min(1),
  state: z.enum(HEADLESS_READINESS_STATES),
  /** One line. For the `mctl` row it is `not installed`, `installed, not on PATH` or `ready`. */
  detail: z.string(),
  fix: HeadlessReadinessFixSchema,
});
export type HeadlessReadinessRow = z.infer<typeof HeadlessReadinessRowSchema>;

export const HeadlessReadinessSchema = z.object({ rows: z.array(HeadlessReadinessRowSchema) });
export type HeadlessReadiness = z.infer<typeof HeadlessReadinessSchema>;

/** The shim action takes no fields; the body is still parsed so a malformed one is refused before anything is written. */
export const HeadlessSetupShimRequestSchema = z.object({});
export const HeadlessSetupStepRequestSchema = z.object({ id: z.enum(SETUP_STEP_IDS) });
/** `off` is `mctl setup --off`: only the daemon, flag and keys steps run, turning the flags off and unbinding the keys. */
export const HeadlessSetupRunRequestSchema = z.object({ off: z.boolean().optional() });

export const HeadlessSetupLineSchema = z.object({
  id: z.enum(SETUP_STEP_IDS),
  status: z.enum(["ok", "failed", "unavailable"]),
  message: z.string(),
  checks: z.array(z.object({
    name: z.string(),
    status: z.enum(["ok", "warn", "fail"]),
    message: z.string(),
    fix: z.string().optional(),
  })).optional(),
});
export type HeadlessSetupLine = z.infer<typeof HeadlessSetupLineSchema>;
