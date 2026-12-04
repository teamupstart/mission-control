import { accessSync, constants, existsSync } from "node:fs";
import { delimiter, join } from "node:path";
import { PI_HEADLESS_FLAG_ID } from "../../shared/feature-flag-registry.ts";
import { resolveFeatureFlag } from "../../shared/feature-flags.ts";
import { daemonBaseUrl } from "../../mod/daemon-link.ts";
import { checkDaemon, fetchHealth } from "./checks.ts";
import { resolveDeps, type SetupDeps } from "./context.ts";
import { readFlags, setFlag, token } from "./flag.ts";
import type { DoctorCheck, SetupStepOptions, SetupStepResult } from "./types.ts";

// Pi headless mode's setup step: turns on `pi-headless` and installs the Mission Control Pi
// integration through the daemon's own Setup action, the one the dashboard's "Install Pi
// integration" button runs. See `docs/headless-mode.md#pi-sessions`.
export const id = "pi" as const;
export const owner = "pi-headless" as const;
export const implemented = true;

/** The environment check and Setup install id the dashboard uses for the Pi integration. */
const PI_INTEGRATION_CHECK = "pi-extension";
const PI_INTEGRATION_INSTALL = "pi-integration";
const REQUEST_TIMEOUT_MS = 30_000;

/** `MISSION_PI_BIN`, else the first executable `pi` on `PATH`, else null. */
export function findPi(env: Readonly<Record<string, string | undefined>>): string | null {
  const explicit = env.MISSION_PI_BIN?.trim();
  if (explicit) return explicit;
  for (const dir of (env.PATH ?? "").split(delimiter).filter(Boolean)) {
    const candidate = join(dir, "pi");
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch {
      // Not here; keep looking.
    }
  }
  return null;
}

function piFor(deps: SetupDeps): string | null {
  return (deps.findPi ?? (() => findPi(deps.env)))();
}

async function daemonJson(deps: SetupDeps, path: string, init: { method: "GET" | "POST"; body?: unknown }): Promise<{ ok: boolean; status: number; body: unknown }> {
  const response = await deps.fetch(`${daemonBaseUrl(deps.env)}${path}`, {
    method: init.method,
    headers: { "x-harness-token": await token(deps), "content-type": "application/json" },
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    redirect: "error",
  });
  let body: unknown = null;
  try { body = await response.json(); } catch { body = null; }
  return { ok: response.ok, status: response.status, body };
}

interface IntegrationReading { ready: boolean; warning: string | null }

/** The daemon's own reading of the Pi integration link, the one Setup shows. */
async function readIntegration(deps: SetupDeps): Promise<IntegrationReading> {
  const reply = await daemonJson(deps, "/api/environment/checks", { method: "GET" });
  const checks = (reply.body as { checks?: { id?: string; ready?: boolean; warning?: string | null }[] } | null)?.checks ?? [];
  const check = checks.find((c) => c.id === PI_INTEGRATION_CHECK);
  if (!reply.ok || !check) throw new Error(`the daemon did not report the Pi integration (HTTP ${reply.status})`);
  return { ready: check.ready === true, warning: check.warning ?? null };
}

/** `pi-flag` and `pi-extension`, for doctor. Nothing is reported for a machine without Pi. */
export async function checkPi(deps: SetupDeps): Promise<DoctorCheck[]> {
  if (!deps.devPiExtension && !piFor(deps)) return [];
  const checks: DoctorCheck[] = [];
  try {
    const on = resolveFeatureFlag(PI_HEADLESS_FLAG_ID, await readFlags(deps));
    checks.push(on
      ? { name: "pi-flag", status: "ok", message: "the pi-headless preview flag is on" }
      : { name: "pi-flag", status: "fail", message: "the pi-headless preview flag is off", fix: "Run `mctl setup`, or turn on Pi headless mode under Settings > Feature flags." });
  } catch (error) {
    checks.push({ name: "pi-flag", status: "fail", message: `the pi-headless flag cannot be read: ${error instanceof Error ? error.message : String(error)}`, fix: "Start Mission Control first." });
  }
  checks.push(await checkPiExtension(deps));
  return checks;
}

async function checkPiExtension(deps: SetupDeps): Promise<DoctorCheck> {
  if (deps.devPiExtension) {
    return existsSync(deps.devPiExtension)
      ? { name: "pi-dev", status: "ok", message: `Pi loads the Mission Control extension built at ${deps.devPiExtension}` }
      : { name: "pi-dev", status: "fail", message: `no Pi extension is built at ${deps.devPiExtension}`, fix: "Run `npm run build:pi-extension`." };
  }
  try {
    const reading = await readIntegration(deps);
    if (reading.ready) return { name: "pi-extension", status: "ok", message: "the Mission Control Pi integration is installed and current" };
    return { name: "pi-extension", status: "fail", message: reading.warning ?? "the Mission Control Pi integration is not installed", fix: "Run `mctl setup`, or install it from Settings > Setup > Agent extensions." };
  } catch (error) {
    return { name: "pi-extension", status: "fail", message: error instanceof Error ? error.message : String(error), fix: "Start Mission Control, then run `mctl doctor` again." };
  }
}

export async function run(options: SetupStepOptions): Promise<SetupStepResult> {
  const deps = resolveDeps(options.deps);
  const wanted = !options.off;
  // Turning the preview off needs no Pi; turning it on is only worth it where Pi runs.
  if (wanted && !deps.devPiExtension && !piFor(deps)) {
    return { id, status: "skipped", message: "Pi was not found (set MISSION_PI_BIN or put pi on PATH), so its steps were skipped" };
  }
  const daemon = checkDaemon(await fetchHealth(deps), deps);
  if (daemon.status === "fail") return { id, status: "failed", message: daemon.message };
  try {
    if (resolveFeatureFlag(PI_HEADLESS_FLAG_ID, await readFlags(deps)) !== wanted) await setFlag(deps, PI_HEADLESS_FLAG_ID, wanted);
  } catch (error) {
    return { id, status: "failed", message: `could not change the pi-headless preview flag: ${error instanceof Error ? error.message : String(error)}` };
  }
  const flagLine = `Pi headless mode is ${wanted ? "on" : "off"}`;
  if (!wanted) return { id, status: "ok", message: `${flagLine}; the Pi integration was left installed` };

  if (deps.devPiExtension) {
    const check = await checkPiExtension(deps);
    return check.status === "ok"
      ? { id, status: "ok", message: `${flagLine}; ${check.message}, so nothing was installed` }
      : { id, status: "failed", message: `${flagLine}, but ${check.message}. ${check.fix ?? ""}`.trim() };
  }
  try {
    if ((await readIntegration(deps)).ready) return { id, status: "ok", message: `${flagLine}; the Pi integration is already installed` };
    // The same action as the dashboard's Setup row: it installs, or repairs a link Mission Control
    // made, and refuses an entry someone else owns.
    const installed = await daemonJson(deps, "/api/setup/install", { method: "POST", body: { id: PI_INTEGRATION_INSTALL } });
    const detail = (installed.body as { detail?: unknown } | null)?.detail;
    const said = typeof detail === "string" ? detail : `HTTP ${installed.status}`;
    return installed.ok
      ? { id, status: "ok", message: `${flagLine}; ${said}` }
      : { id, status: "failed", message: `${flagLine}, but the Pi integration was not installed: ${said}` };
  } catch (error) {
    return { id, status: "failed", message: `${flagLine}, but the Pi integration could not be checked: ${error instanceof Error ? error.message : String(error)}` };
  }
}
