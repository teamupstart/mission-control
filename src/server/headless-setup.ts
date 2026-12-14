import { homedir } from "node:os";
import type { Hono, MiddlewareHandler } from "hono";
import { runChecks } from "../cli/setup-steps/checks.ts";
import { createModsProbeMemo, type ModsProbeMemo } from "../cli/setup-steps/mods-checks.ts";
import { resolveDeps, type SetupDeps } from "../cli/setup-steps/context.ts";
import { runSetup, runSetupStepById } from "../cli/setup-steps/run.ts";
import { SETUP_STEPS } from "../cli/setup-steps/index.ts";
import type { DoctorCheck, SetupStep, SetupStepOptions } from "../cli/setup-steps/types.ts";
import { installMctlShim, MCTL_PATH_LINE, mctlCommandState, type MctlCommandState, type MctlShimSource } from "../main/mctl-shim.ts";
import { HEADLESS_MODE_FLAG_ID } from "../shared/feature-flag-registry.ts";
import {
  HEADLESS_SETUP_ROUTES, HeadlessSetupRunRequestSchema, HeadlessSetupShimRequestSchema, HeadlessSetupStepRequestSchema,
  headlessSetupDisplay, type HeadlessReadinessRow, type HeadlessSetupRead,
} from "../shared/headless-setup.ts";
import { requireFeature } from "./feature-flags/index.ts";
import { parseBody } from "./http-body.ts";
import { trustedLoopbackJsonRequest } from "./loopback.ts";
import { probeLoginShellPath } from "./executables/locator.ts";
import { loginShellPath } from "./util/path-env.ts";

/**
 * Headless setup for the desktop app (spec 7.14): the one readiness read and the action routes the
 * Settings sub-menu calls. It owns no check and no step. Every row is a result of a function
 * `mctl doctor` runs, and every action runs the step list `mctl setup` runs, through the same runner.
 */

export interface HeadlessSetupDeps {
  /** What the steps and checks touch; the route adds nothing a test cannot replace. */
  setup: () => Partial<SetupDeps>;
  /** The login shell's PATH, which decides whether `mctl` is "on PATH". */
  loginPath: () => string;
  /**
   * Reads the login shell's PATH again. The readiness read calls it first, so a person who has just added
   * the `mctl` folder to their profile sees the row turn green on the next check, not after a restart.
   */
  refreshLoginPath?: () => Promise<void>;
  home: () => string;
  /** The running app's binary and root, or null when the daemon was not started by the app. */
  app: () => MctlShimSource | null;
  steps?: readonly SetupStep[];
  /**
   * Shares the live `claude plugin test` between readiness reads, so a panel that loads or polls does not
   * start a Claude process per read. Only the passive read uses it; the setup actions always probe afresh.
   */
  modsProbe?: ModsProbeMemo;
  /** Forgets what `modsProbe` kept. A read that follows a person's own action or Check again asks for it, so it never shows a minute-old answer. */
  resetModsProbe?: () => void;
  /** Where the `mctl` shim may look for the app; tests narrow it so a real install does not answer. */
  appSearch?: { searchDirs?: readonly string[] };
}

/**
 * The PATH this process started with. The executable locator later rewrites `process.env.PATH` to its own
 * snapshot, which already holds `~/.local/bin`, so a login shell started from that would always report the
 * folder as present. Read once at load, before the daemon initialises the locator.
 */
const STARTUP_PATH = process.env.PATH;

export function defaultHeadlessSetupDeps(): HeadlessSetupDeps {
  // "On PATH" means on the PATH a new terminal gets. The daemon's own executable snapshot always puts
  // `~/.local/bin` first for the tools it launches, so it cannot answer that: ask the login shell itself.
  let terminalPath: string | null = null;
  let memo = createModsProbeMemo(60_000);
  return {
    setup: () => ({ env: { ...process.env, PATH: loginShellPath() }, runCache: {} }),
    // One minute for a passive read. A read the person asked for (`?fresh=1`) forgets it first.
    modsProbe: (key, run) => memo(key, run),
    resetModsProbe: () => { memo = createModsProbeMemo(60_000); },
    loginPath: () => terminalPath ?? STARTUP_PATH ?? "",
    refreshLoginPath: async () => {
      const probed = await probeLoginShellPath({ ...process.env, PATH: STARTUP_PATH });
      if (probed.path) terminalPath = probed.path;
    },
    home: () => process.env.HOME ?? homedir(),
    app: () => {
      const executable = process.env.MISSION_APP_EXECUTABLE;
      const appRoot = process.env.MISSION_APP_ROOT;
      return executable && appRoot ? { executable, appRoot } : null;
    },
  };
}

function mctlRow(state: MctlCommandState): HeadlessReadinessRow {
  const label = "mctl command";
  const foreignFix = (path: string) => ({ kind: "manual" as const, text: `Check what ${path} is. If it is not yours, move it aside and install the command again; do not add its folder to PATH for it.` });
  const pathFix = { kind: "manual" as const, text: "Add this line to ~/.zprofile (or your shell's profile), then open a new terminal: " + MCTL_PATH_LINE, command: MCTL_PATH_LINE };
  switch (state.state) {
    case "not-installed":
      return { id: "mctl", label, state: "missing", detail: "not installed", fix: { kind: "shim" } };
    case "not-runnable":
      return { id: "mctl", label, state: "missing", detail: "installed but cannot be run (not an executable file)", fix: { kind: "manual", text: `Remove ${state.path}, then install the command again.` } };
    case "unreadable":
      return { id: "mctl", label, state: "unknown", detail: oneLine(state.message), fix: { kind: "manual", text: "Check the permissions of " + state.path + " and its folder, then check again." } };
    case "foreign":
      return { id: "mctl", label, state: "unknown", detail: oneLine(state.path + " is a mctl that Mission Control did not write, so it is not known to run the app's mctl"), fix: { kind: "manual", text: "Move " + state.path + " aside and install the command again, or keep it and check that it runs the app's mctl." } };
    case "app-missing":
      return { id: "mctl", label, state: "missing", detail: "installed, but the Mission Control app it runs cannot be found", fix: { kind: "manual", text: "Reinstall Mission Control, or remove " + state.path + "." } };
    case "indeterminate":
      return { id: "mctl", label, state: "unknown", detail: `PATH has ${state.entry === "" ? "an empty entry" : `the relative entry "${state.entry}"`} ahead of ~/.local/bin, so which mctl runs depends on the terminal's current folder`, fix: { kind: "manual", text: "Remove the empty or relative entry from PATH, or put ~/.local/bin before it." } };
    case "not-on-path":
      // Only a file Mission Control wrote is worth putting on PATH; putting anything else there would expose a command nobody checked.
      if (!state.ours) return { id: "mctl", label, state: "unknown", detail: "a mctl that Mission Control did not write is installed, and it is not on PATH", fix: foreignFix(state.path) };
      return { id: "mctl", label, state: "missing", detail: "installed, not on PATH", fix: pathFix };
    case "shadowed":
      if (!state.ours) return { id: "mctl", label, state: "unknown", detail: `a mctl that Mission Control did not write is installed, and ${state.other} comes first on PATH`, fix: foreignFix(state.path) };
      return { id: "mctl", label, state: "missing", detail: `installed, but ${state.other} comes first on PATH`, fix: { kind: "manual", text: `Move ${state.other} aside, or put ~/.local/bin earlier in PATH.` } };
    case "ready":
      return { id: "mctl", label, state: "ok", detail: "ready", fix: { kind: "none" } };
  }
}

/** Readiness details are one line each, whatever a check printed. */
const oneLine = (text: string): string => text.replace(/\s+/g, " ").trim();

const CHECK_LABELS: Record<string, string> = {
  claude: "Claude Code found",
  "mods-version": "Mods can load: Claude Code version",
  "mods-user-switch": "Mods can load: hooks not disabled by you",
  "mods-managed-policy": "Mods can load: managed policy allows them",
  "mods-sideload-policy": "Mods can load: side-loading allowed",
  "mods-stale-env": "Mods can load: no stale environment switch",
  "mods-traffic": "Mods can load: traffic switch",
  "mods-can-load": "Mods can load: Claude Code test",
  "foreman-launch-agent": "Foreman LaunchAgent",
  "mod-calls": "Mods can load: the staged mod is valid",
  "mod-enabled": "Mod installed and enabled",
  "mod-current": "Mod is the current build",
  "pi-flag": "Pi headless mode is on",
  "pi-extension": "Pi integration installed",
  "pi-dev": "Pi loads the dev extension",
};

/** Doctor checks the app answers by being the daemon, so readiness never shows them as rows. */
export const APP_KNOWN_CHECKS: ReadonlySet<string> = new Set(["daemon", "flag", "token"]);

function checkRow(check: DoctorCheck): HeadlessReadinessRow {
  // The LaunchAgent is optional, so its check only warns, but "not installed" is a settled fact, not an unconfirmed one: the row is missing.
  const state = check.status === "ok" ? "ok" : check.status === "warn" && check.name !== "foreman-launch-agent" ? "unknown" : "missing";
  const label = CHECK_LABELS[check.name] ?? check.name;
  if (state === "ok") return { id: check.name, label, state, detail: oneLine(check.message), fix: { kind: "none" } };
  // A check that could not run says to fix another one first; running the mod step would not help.
  const blocked = check.message.startsWith("cannot be checked");
  // The step that fixes the check, when running one would: the mod step for the `mod-` checks, the pi
  // step for Pi's.
  const step = check.name.startsWith("mod-") ? "mod" as const : check.name.startsWith("pi-") ? "pi" as const : null;
  const fix: HeadlessReadinessRow["fix"] = step && !blocked
    ? { kind: "step", step }
    : check.fix ? { kind: "manual", text: check.fix } : { kind: "none" };
  return { id: check.name, label, state, detail: oneLine(check.message), fix, ...(blocked ? { waiting: true } : {}) };
}

/** One row per headless setup check, in `mctl setup` order. */
export async function headlessReadiness(deps: HeadlessSetupDeps): Promise<HeadlessSetupRead> {
  const setupDeps = resolveDeps({ ...deps.setup(), ...(deps.modsProbe ? { modsProbe: deps.modsProbe } : {}) });
  const [command, checks] = await Promise.all([
    mctlCommandState({ home: deps.home(), loginPath: deps.loginPath(), ...(deps.appSearch ? { app: deps.appSearch } : {}) }),
    runChecks(setupDeps),
  ]);
  // Every doctor check except the three the app already knows (the daemon answered, the flag is on, and
  // the daemon owns its token) is a row, in doctor's order, so a check added to doctor shows up here
  // without another list to edit.
  const rows = checks.filter((check) => !APP_KNOWN_CHECKS.has(check.name)).map(checkRow);
  const all = [mctlRow(command), ...rows];
  return { rows: all, display: headlessSetupDisplay({ rows: all }) };
}

export function registerHeadlessSetupRoutes(
  app: Hono,
  deps: HeadlessSetupDeps = defaultHeadlessSetupDeps(),
  gate: MiddlewareHandler = requireFeature(HEADLESS_MODE_FLAG_ID),
): void {
  app.use("/api/headless/*", gate);
  const stepOptions = (extra: Partial<SetupStepOptions> = {}): SetupStepOptions => ({ live: false, deps: deps.setup(), ...extra });
  let running = false;
  /** Setup acts on shared state (the staged mod, the install), so two runs at once would race. */
  const exclusive = async <T>(work: () => Promise<T>): Promise<{ busy: true } | { busy: false; value: T }> => {
    if (running) return { busy: true };
    running = true;
    try { return { busy: false, value: await work() }; } finally { running = false; }
  };
  const busy = (c: Parameters<MiddlewareHandler>[0]) => c.json({ error: "A headless setup action is already running." }, 409);

  app.get(HEADLESS_SETUP_ROUTES.readiness, async (c) => {
    if (c.req.query("fresh") === "1") deps.resetModsProbe?.();
    // A failed refresh leaves the last known PATH in place, which is what the row would have said anyway.
    await deps.refreshLoginPath?.().catch(() => undefined);
    return c.json(await headlessReadiness(deps));
  });

  app.post(HEADLESS_SETUP_ROUTES.installShim, async (c) => {
    if (!trustedLoopbackJsonRequest(c)) return c.json({ error: "forbidden" }, 403);
    const parsed = await parseBody(c, HeadlessSetupShimRequestSchema, { strict: true });
    if (!parsed.ok) return parsed.res;
    const source = deps.app();
    if (!source) return c.json({ error: "This daemon was not started by the Mission Control app, so it cannot say which app the mctl command should run." }, 409);
    // The same guard as the other actions: a setup run in progress and an install never overlap.
    const outcome = await exclusive(() => installMctlShim({ ...source, home: deps.home() }));
    if (outcome.busy) return busy(c);
    const result = outcome.value;
    if (result.ok) return c.json(result);
    const status = result.reason === "not-ours" ? 409 : result.reason === "not-an-app" ? 409 : 500;
    return c.json(result, status);
  });

  app.post(HEADLESS_SETUP_ROUTES.runStep, async (c) => {
    if (!trustedLoopbackJsonRequest(c)) return c.json({ error: "forbidden" }, 403);
    const parsed = await parseBody(c, HeadlessSetupStepRequestSchema, { strict: true });
    if (!parsed.ok) return parsed.res;
    const outcome = await exclusive(() => runSetupStepById(parsed.data.id, stepOptions(), deps.steps));
    if (outcome.busy) return busy(c);
    const line = outcome.value;
    if (line === null) return c.json({ error: "unknown setup step" }, 404);
    return c.json({ ok: line.status !== "failed", line });
  });

  app.post(HEADLESS_SETUP_ROUTES.runAll, async (c) => {
    if (!trustedLoopbackJsonRequest(c)) return c.json({ error: "forbidden" }, 403);
    const parsed = await parseBody(c, HeadlessSetupRunRequestSchema, { strict: true });
    if (!parsed.ok) return parsed.res;
    const result = await exclusive(() => runSetup(stepOptions({ off: parsed.data.off === true }), undefined, deps.steps ?? SETUP_STEPS));
    if (result.busy) return busy(c);
    return c.json({ ok: result.value.failed === 0, failed: result.value.failed, lines: result.value.lines });
  });
}
