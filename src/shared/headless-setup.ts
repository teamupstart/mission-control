import { z } from "zod";

/**
 * Wire contract for headless setup from the desktop app (FR-05, spec 7.14): the readiness rows the
 * Settings sub-menu draws and the bodies of its action routes. The rows are built from the same
 * check functions `mctl doctor` runs, so the command line and the dashboard cannot disagree.
 * Browser safe: no `node:` imports.
 */

/** The steps of `mctl setup`, in the order it runs them. */
export const SETUP_STEP_IDS = ["daemon", "flag", "trust", "repositories", "skills", "mod", "keys", "permission", "agents", "codex", "doctor"] as const;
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
  /** `command` is a line the person can paste, when the text is about one; the text still names it. */
  z.object({ kind: z.literal("manual"), text: z.string(), command: z.string().optional() }),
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
  /** True when the check could not run yet because an earlier one has to pass first; the row waits rather than fails. */
  waiting: z.boolean().optional(),
});
export type HeadlessReadinessRow = z.infer<typeof HeadlessReadinessRowSchema>;

export const HeadlessReadinessSchema = z.object({ rows: z.array(HeadlessReadinessRowSchema) });
export type HeadlessReadiness = z.infer<typeof HeadlessReadinessSchema>;

/** The shim action takes no fields; the body is still parsed so a malformed one is refused before anything is written. */
export const HeadlessSetupShimRequestSchema = z.object({});
export const HeadlessSetupStepRequestSchema = z.object({ id: z.enum(SETUP_STEP_IDS) });
/** `off` is `mctl setup --off`: only the daemon and flag steps run, with the flag turned off. */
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

// ---- What the Settings sub-menu draws ----------------------------------------------------------
//
// The daemon returns one row per doctor check, and `headlessSetupDisplay` folds them into the six lines
// the sub-menu shows, in `mctl setup` order. It runs in the daemon, which sends the result as `display`
// beside the checks, so the browser draws what it is given and works out nothing itself.

export const HEADLESS_DISPLAY_IDS = ["mctl", "claude", "mods", "mod", "current", "foreman"] as const;
export type HeadlessDisplayId = (typeof HEADLESS_DISPLAY_IDS)[number];
/** `ready` is green, `missing` is amber, `unknown` and `waiting` are muted. There is no red. */
export const HEADLESS_DISPLAY_TONES = ["ready", "missing", "unknown", "waiting"] as const;
export type HeadlessDisplayTone = (typeof HEADLESS_DISPLAY_TONES)[number];

export const HeadlessDisplayActionSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("shim"), label: z.string() }),
  z.object({ kind: z.literal("step"), step: z.enum(SETUP_STEP_IDS), label: z.string() }),
]);
export type HeadlessDisplayAction = z.infer<typeof HeadlessDisplayActionSchema>;

export const HeadlessDisplayRowSchema = z.object({
  id: z.enum(HEADLESS_DISPLAY_IDS),
  label: z.string(),
  tone: z.enum(HEADLESS_DISPLAY_TONES),
  /** The status pill's word. */
  pill: z.string(),
  /** One sentence for the row, from the daemon's detail. */
  detail: z.string(),
  /** The button that fixes the row, or null when the row has none. */
  action: HeadlessDisplayActionSchema.nullable(),
  /** What the person has to do by hand, with the line to paste when there is one. */
  hint: z.object({ text: z.string(), command: z.string().optional() }).nullable(),
});
export type HeadlessDisplayRow = z.infer<typeof HeadlessDisplayRowSchema>;

export const HeadlessDisplaySchema = z.object({
  rows: z.array(HeadlessDisplayRowSchema),
  /** Rows that are amber, so `N to fix`. */
  toFix: z.number().int().nonnegative(),
  ready: z.boolean(),
});
export type HeadlessDisplay = z.infer<typeof HeadlessDisplaySchema>;

/** What `GET /api/headless/setup` answers: the daemon's checks, and the six rows the Settings sub-menu draws from them. */
export const HeadlessSetupReadSchema = HeadlessReadinessSchema.extend({ display: HeadlessDisplaySchema });
export type HeadlessSetupRead = z.infer<typeof HeadlessSetupReadSchema>;

const DISPLAY_LABELS: Record<HeadlessDisplayId, string> = {
  mctl: "mctl command",
  claude: "Claude Code",
  mods: "Mods can load",
  mod: "Mission Control mod",
  current: "Mod is current",
  foreman: "Foreman background service",
};

const DISPLAY_GROUPS: Record<HeadlessDisplayId, (id: string) => boolean> = {
  mctl: (id) => id === "mctl",
  claude: (id) => id === "claude",
  mods: (id) => id.startsWith("mods-"),
  // `mod-dev` stands in for the installed-mod checks when the mod is loaded with `--plugin-dir`, so a missing build shows on this row.
  mod: (id) => id === "mod-enabled" || id === "mod-calls" || id === "mod-dev",
  current: (id) => id === "mod-current",
  foreman: (id) => id === "foreman-launch-agent",
};

const SEVERITY: Record<HeadlessReadinessRow["state"], number> = { ok: 0, unknown: 1, missing: 2 };

/** The worst row of a group decides it; an earlier failure wins a tie because it is the one to fix first. */
function worst(group: readonly HeadlessReadinessRow[]): HeadlessReadinessRow {
  return group.reduce((a, b) => (SEVERITY[b.state] > SEVERITY[a.state] ? b : a));
}

function pillFor(id: HeadlessDisplayId, tone: HeadlessDisplayTone, row: HeadlessReadinessRow): string {
  if (tone === "waiting") return "Waiting";
  if (id === "mctl") {
    if (tone === "ready") return "Installed";
    if (row.detail === "installed, not on PATH") return "Not on PATH";
    return tone === "unknown" ? "Check" : row.detail.startsWith("installed") ? "Needs a fix" : "Not installed";
  }
  if (tone === "ready") return { claude: "Found", mods: "Allowed", mod: "Installed", current: "Current", foreman: "Installed" }[id] ?? "Ready";
  if (tone === "unknown") return "Unknown";
  return { claude: "Not found", mods: "Blocked", mod: "Not installed", current: "Out of date", foreman: "Not installed", mctl: "Not installed" }[id];
}

function sentence(text: string): string {
  const t = text.trim();
  return t ? t[0]!.toUpperCase() + t.slice(1) : t;
}

export function headlessSetupDisplay(readiness: HeadlessReadiness): HeadlessDisplay {
  const rows: HeadlessDisplayRow[] = [];
  for (const id of HEADLESS_DISPLAY_IDS) {
    const group = readiness.rows.filter((row) => DISPLAY_GROUPS[id](row.id));
    if (!group.length) continue;
    const picked = worst(group);
    const waiting = picked.state !== "ok" && picked.waiting === true;
    const tone: HeadlessDisplayTone = waiting ? "waiting" : picked.state === "ok" ? "ready" : picked.state;
    let action: HeadlessDisplayAction | null = null;
    let hint: HeadlessDisplayRow["hint"] = null;
    if (tone !== "ready" && tone !== "waiting") {
      const fix = picked.fix;
      if (fix.kind === "shim") action = { kind: "shim", label: "Install mctl command" };
      else if (fix.kind === "step") action = { kind: "step", step: fix.step, label: id === "current" ? "Update mod" : "Install mod" };
      else if (fix.kind === "manual") {
        const command = fix.command;
        const text = command && fix.text.endsWith(command) ? fix.text.slice(0, -command.length).trim() : fix.text;
        hint = { text, ...(command ? { command } : {}) };
      }
    }
    rows.push({ id, label: DISPLAY_LABELS[id], tone, pill: pillFor(id, tone, picked), detail: sentence(picked.detail), action, hint });
  }
  const toFix = rows.filter((row) => row.tone === "missing").length;
  return { rows, toFix, ready: rows.length > 0 && rows.every((row) => row.tone === "ready") };
}
