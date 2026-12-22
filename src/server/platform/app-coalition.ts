import { realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { FIXED_OS_EXECUTABLES } from "../executables/catalog.ts";
import { nativeStateLockAddonPath } from "../state-ownership-native.ts";
import { run, type RunResult } from "../util/exec.ts";

// The macOS coalition of the app this daemon belongs to.
//
// macOS puts every process an app starts into the app's coalition and never takes one out: not when
// its parent exits and launchd adopts it, not when it calls `setsid()`. LaunchServices keeps the
// app's row alive (`(exited-with-subordinates)`, and the Dock's "Stop running in background") for as
// long as one lives. It is the one answer to "what did this app start" that survives reparenting,
// and it names Apple-signed processes (`zsh`, `git`, `ssh`) whose environment no other process may read.
//
// Two reads, for two questions, and neither can stand in for the other:
//
// * The KERNEL says which coalition a given process is in (`processCoalition`, one `proc_pidinfo`
//   call). That is the membership test, and it answers for any pid.
// * LaunchServices says which app a coalition is (`lsappinfo list`). Its `coalition:` line is the
//   jetsam coalition id, but its member list is NOT a membership test: it names at most the first
//   80 members of a live app, so a long-running app's newest processes - the dev servers - are not
//   in it. Measured on a live Mission Control with 80 listed members, none of this session's own
//   agent or shells was among them.
//
// This module only reads. What to do with the answer belongs to its caller.

export const MISSION_CONTROL_APP_ID = "com.mission-control.app";

export interface LaunchServicesRow {
  bundleId: string | null;
  bundlePath: string | null;
  pid: number;
  /** The jetsam coalition id `lsappinfo` prints for the app, which is what keeps its row alive. */
  coalition: number | null;
}

/** One row per application block of `lsappinfo list`. A block without a pid is not a running or listed app. */
export function parseLaunchServicesRows(output: string): LaunchServicesRow[] {
  return output.split(/(?=^\s*\d+\) )/m).flatMap((block) => {
    const pid = /\bpid = (\d+)/.exec(block)?.[1];
    if (!pid) return [];
    const coalition = /^\s*coalition:\s*(\d+)/m.exec(block)?.[1];
    return [{
      bundleId: /^\s*bundleID="(.*)"\s*$/m.exec(block)?.[1] ?? null,
      bundlePath: /^\s*bundle path="(.*)"\s*$/m.exec(block)?.[1] ?? null,
      pid: Number(pid),
      coalition: coalition ? Number(coalition) : null,
    }];
  });
}

function canonical(path: string): string {
  try { return realpathSync(path); } catch { return path; }
}

export interface ProcessCoalitions {
  resource: number;
  jetsam: number;
}

type CoalitionAddon = { processCoalition?: (pid: number) => ProcessCoalitions | null };

/**
 * The coalitions the kernel puts `pid` in, or null when it gives none: the process exited, or is not
 * this user's. Throws when this build's native addon predates the read, which a caller treats as unknown.
 */
export function processCoalition(pid: number): ProcessCoalitions | null {
  const path = nativeStateLockAddonPath();
  const addon = createRequire(path)(path) as CoalitionAddon;
  if (typeof addon.processCoalition !== "function") throw new Error("the native addon cannot read process coalitions; rebuild it");
  return addon.processCoalition(pid);
}

/** The coalition id a pid shares with the app that started it, or null when the kernel gives none. */
export function coalitionIdOf(pid: number): number | null {
  try { return processCoalition(pid)?.jetsam ?? null; } catch { return null; }
}

export interface AppCoalition {
  /** The jetsam coalition id: the one `lsappinfo` prints, and the one each member's `coalitionIdOf` equals. */
  coalition: number;
  bundlePath: string;
}

export type OwnCoalition =
  | ({ kind: "app" } & AppCoalition)
  /** The daemon runs in some other coalition: a terminal's, a launchd job's. Nothing here is Mission Control's to stop. */
  | { kind: "not-an-app" }
  /** A read did not answer, so what the daemon's coalition is stays unknown. Never read as "not an app". */
  | { kind: "unreadable"; reason: string };

/**
 * Whether `coalition` is the one a Mission Control app holds, given LaunchServices' rows.
 *
 * Both halves are required: the row is Mission Control's own bundle (by id, and by the executable
 * running from inside it) AND its coalition is the daemon's. A daemon started from a terminal belongs
 * to the TERMINAL's coalition, which holds every command that person ever ran there, and a Terminal
 * row never passes the first half.
 */
export function selectAppCoalition(
  rows: readonly LaunchServicesRow[],
  { coalition, executable }: { coalition: number; executable: string },
): AppCoalition | null {
  const real = canonical(executable);
  for (const row of rows) {
    if (row.bundleId !== MISSION_CONTROL_APP_ID || !row.bundlePath || row.coalition !== coalition) continue;
    const bundle = canonical(row.bundlePath);
    if (!real.startsWith(`${bundle}/Contents/`)) continue;
    return { coalition, bundlePath: bundle };
  }
  return null;
}

export type CoalitionReader = (options: { pid: number; executable: string; timeoutMs?: number }) => Promise<OwnCoalition>;

/** Which coalition this daemon is in and whether it is a Mission Control app's. */
export const readOwnAppCoalition: CoalitionReader = async ({ pid, executable, timeoutMs = 4000 }) => {
  let own: ProcessCoalitions | null;
  try { own = processCoalition(pid); }
  catch (error) { return { kind: "unreadable", reason: error instanceof Error ? error.message : String(error) }; }
  if (!own) return { kind: "unreadable", reason: "the kernel gave no coalition for the daemon" };
  let result: RunResult;
  try { result = await run(FIXED_OS_EXECUTABLES.lsappinfo, ["list"], { timeoutMs, maxBuffer: 16 * 1024 * 1024 }); }
  catch (error) { return { kind: "unreadable", reason: `lsappinfo failed: ${error instanceof Error ? error.message : String(error)}` }; }
  if (result.code !== 0 || result.outcomeUnknown || result.overflowed) return { kind: "unreadable", reason: "lsappinfo did not answer" };
  const app = selectAppCoalition(parseLaunchServicesRows(result.stdout), { coalition: own.jetsam, executable });
  return app ? { kind: "app", ...app } : { kind: "not-an-app" };
};
