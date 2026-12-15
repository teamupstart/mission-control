import { daemonCall } from "../daemon-call.ts";
import { RETRO_SKILL } from "../../shared/skills.ts";
import type { SkillsView } from "../../shared/types.ts";
import { resolveDeps, type SetupDeps } from "./context.ts";
import type { DoctorCheck, SetupStepOptions, SetupStepResult } from "./types.ts";

export const id = "skills" as const;
export const owner = "P14" as const;
export const implemented = true;

const TIMEOUT_MS = 5000;

/** The daemon's own state directory decides which token and port apply, as every setup step reads them. */
const call = (deps: SetupDeps, method: "GET" | "PUT", path: string, body?: unknown) =>
  daemonCall({ env: { ...deps.env, MISSION_HOME: deps.stateDir }, fetch: deps.fetch, path, method, body, timeoutMs: TIMEOUT_MS });

/** The daemon answered a skills route with an error, as opposed to not answering at all. */
class SkillsEndpointError extends Error {}

/** What the skills panel reads, narrowed to what setup and doctor look at. */
interface SkillsRead {
  enabled: boolean;
  skills: Array<{ id: string; enabled: boolean }>;
}

async function readView(deps: SetupDeps, method: "GET" | "PUT" = "GET", body?: unknown): Promise<SkillsRead> {
  const response = await call(deps, method, method === "GET" ? "/api/skills" : "/api/skills/config", body);
  if (!response.ok) {
    const detail = await response.json().then((json) => (json as { error?: unknown } | null)?.error, () => undefined);
    throw new SkillsEndpointError(typeof detail === "string" && detail ? detail : `HTTP ${response.status}`);
  }
  const view = (await response.json()) as Partial<SkillsView> | null;
  if (!view || typeof view.enabled !== "boolean" || !Array.isArray(view.skills)) throw new Error("the daemon returned no skills list");
  return { enabled: view.enabled, skills: view.skills.map((skill) => ({ id: skill.id, enabled: skill.enabled })) };
}

const retroRow = (view: SkillsRead) => view.skills.find((skill) => skill.id === RETRO_SKILL);
const retroOn = (view: SkillsRead): boolean => view.enabled && retroRow(view)?.enabled === true;

/**
 * Turns on Skills and the retro skill, through the route the dashboard toggle uses, so a retro can run
 * without the app's Settings. Skills reach every session, so `--off` leaves them as they were (the same
 * reason Live delivery is left alone) and the runner does not run this step for it.
 *
 * Only the retro row is written. When the master switch was off, other skills the catalog turns on by
 * default switch on with it; their own settings are not changed, and the report names them.
 */
export async function run(options: SetupStepOptions): Promise<SetupStepResult> {
  const deps = resolveDeps(options.deps);
  try {
    const before = await readView(deps);
    if (retroOn(before)) return { id, status: "ok", message: "Skills and the retro skill are already on" };
    if (!retroRow(before)) return { id, status: "failed", message: "this build's skill catalog has no retro skill, so a retro cannot run" };
    // Rows already marked on, which the master switch now delivers. The read cannot tell a catalog default
    // from a skill the operator turned on, so the report says "already marked on", not "on by default".
    const alsoOn = before.enabled ? [] : before.skills.filter((skill) => skill.id !== RETRO_SKILL && skill.enabled).map((skill) => skill.id);
    const after = await readView(deps, "PUT", before.enabled ? { skills: { [RETRO_SKILL]: true } } : { enabled: true, skills: { [RETRO_SKILL]: true } });
    if (!retroOn(after)) return { id, status: "failed", message: "the daemon did not apply the retro skill change" };
    const turned = before.enabled ? "turned on the retro skill" : "turned on Skills and the retro skill";
    const others = alsoOn.length > 0 ? `; the master switch now delivers ${alsoOn.join(", ")} too, which were already marked on and keep their own settings` : "";
    return { id, status: "ok", message: turned + others + "; a session started before this needs a new session to load the retro skill" };
  } catch (error) {
    return { id, status: "failed", message: `could not turn on the retro skill: ${error instanceof Error ? error.message : String(error)}` };
  }
}

/**
 * The fix the `retro-skill` check names when `mctl setup` can repair it. The readiness view compares against
 * this same constant to offer the `skills` step, so rewording it cannot silently drop that button.
 */
export const RETRO_SKILL_SETUP_FIX = "Run `mctl setup`.";

/** Doctor's check: the retro skill is delivered to sessions. It reads and never writes. */
export async function checkRetroSkill(deps: SetupDeps): Promise<DoctorCheck> {
  const fix = RETRO_SKILL_SETUP_FIX;
  try {
    const view = await readView(deps);
    if (retroOn(view)) return { name: "retro-skill", status: "ok", message: "Skills and the retro skill are on" };
    if (!retroRow(view)) return { name: "retro-skill", status: "fail", message: "this build's skill catalog has no retro skill", fix: "Update Mission Control, then run `mctl setup`." };
    return { name: "retro-skill", status: "fail", message: view.enabled ? "the retro skill is off, so a retro is refused" : "Skills are off, so the retro skill is not delivered and a retro is refused", fix };
  } catch (error) {
    if (error instanceof SkillsEndpointError) {
      return { name: "retro-skill", status: "fail", message: `the daemon answered the skills list with an error (${error.message}), so the retro skill cannot be read`, fix: "Restart Mission Control, then run `mctl doctor` again; if it repeats, update Mission Control." };
    }
    return { name: "retro-skill", status: "fail", message: `cannot be checked until the daemon answers (${error instanceof Error ? error.message : String(error)})`, fix: "Fix the daemon check first, then run `mctl doctor` again." };
  }
}
