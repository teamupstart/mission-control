/**
 * Remote Control for profile residents (`remote-control` preview, Phase 6; D1, D3, D16, D19, D27).
 *
 * A resident run starts with Remote Control on when its pinned revision says "Remote Control on
 * while running", or when the run it replaces (Restart on new profile, a fallback or primary move)
 * had it on. Either way it goes through Phase 3's launch option, `SdkLaunchOptions.remoteControl`,
 * which the driver turns on as soon as its first query passes its start check, reattaching the
 * replaced run's remote session when there is one. A refused reattach starts a new remote session
 * with one notice (D16). Copilot is never turned on here (D27).
 *
 * Read only at a run's first start (`SdkSupervisor.start`). Every later relaunch of the same
 * session (daemon restart, wake, reopen) reads the session's own stored state instead, so the
 * operator's per-run Turn off lasts until the run ends.
 */
import { REMOTE_CONTROL_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { residentRemoteControlSessionName } from "@shared/remote-control.ts";
import {
  isSystemResident,
  residentRemoteControlOffered,
  residentRemoteControlOn,
  residentRestartedRunId,
  type ResidentRun,
} from "@shared/residents.ts";
import type { AgentType } from "@shared/types.ts";
import { featureEnabled } from "../feature-flags/index.ts";
import { getSdkSessionRemoteControl } from "../sdk/store.ts";
import { getResidentRun, residentMove, residentRunForTask } from "./store.ts";

/** What a resident run's first start passes to Phase 3's launch option, and whose remote session it takes over. */
export interface ResidentRemoteControlLaunch {
  remoteControl: { wanted: true; bridgeId?: string; name: string };
  /**
   * The replaced run's session and the remote session this run reattaches. Once this run's enable
   * comes back on that same remote session, the replaced session lets go of it (`SdkSupervisor`).
   * Null when there is nothing to take over.
   */
  handoverFrom: { sessionId: string; bridgeId: string } | null;
}

/** The remote session name a resident run carries (D19), from the revision it pinned. */
export function residentRemoteControlName(run: Pick<ResidentRun, "settings">): string {
  return residentRemoteControlSessionName({
    referenceName: run.settings.identity.referenceName ?? null,
    profileName: run.settings.identity.name,
  });
}

/** The D19 name for a profile resident's task, or null for any other task (Copilot included). */
export function residentRemoteControlNameForTask(taskId: string | null | undefined): string | null {
  if (!taskId) return null;
  const run = residentRunForTask(taskId)?.run;
  return run && !isSystemResident(run) ? residentRemoteControlName(run) : null;
}

/**
 * The session of the run this one replaced: a move names it, and a Restart on new profile names
 * the replaced run in its request id. Null for a first launch.
 */
function replacedSession(run: ResidentRun, sessionForTask: (taskId: string) => string | null): string | null {
  const move = residentMove(run.id);
  if (move) return move.sessionId;
  const restartedRunId = residentRestartedRunId(run.launchRequestId);
  const restarted = restartedRunId ? getResidentRun(restartedRunId)?.run : null;
  return restarted ? sessionForTask(restarted.taskId) : null;
}

/**
 * Whether a resident task's first start turns Remote Control on, and with what. Null when the
 * preview is off, the task is no profile resident's (Copilot included), the harness has no Remote
 * Control, or neither the pinned revision nor the replaced run had it on.
 *
 * The replaced run's state is read before it ends: its stored `wanted` and remote session id are
 * what Restart on new profile and the fallback moves carry over (source plan 5.2).
 */
export function residentRemoteControlLaunch(
  taskId: string | null,
  agent: AgentType,
  sessionForTask: (taskId: string) => string | null,
): ResidentRemoteControlLaunch | null {
  if (!taskId || !featureEnabled(REMOTE_CONTROL_FLAG_ID)) return null;
  const run = residentRunForTask(taskId)?.run;
  if (!run || isSystemResident(run) || !residentRemoteControlOffered(agent)) return null;
  const previous = replacedSession(run, sessionForTask);
  const stored = previous ? getSdkSessionRemoteControl(previous) : null;
  const carried = stored?.wanted === true;
  if (!residentRemoteControlOn(run.settings) && !carried) return null;
  const bridgeId = carried ? stored.bridgeId : null;
  return {
    remoteControl: { wanted: true, ...(bridgeId ? { bridgeId } : {}), name: residentRemoteControlName(run) },
    handoverFrom: previous && bridgeId ? { sessionId: previous, bridgeId } : null,
  };
}
