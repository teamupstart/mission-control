import { processLaunchOrigins } from "../discovery/process-origins.ts";
import { randomUUID } from "node:crypto";
import type { SdkChildOwner } from "../harness/types.ts";
import type { RetiredOwner } from "../state-ownership.ts";
import type { Proc, listProcessesSnapshot } from "../discovery/processes.ts";
import { lastSdkWriteDuringOwnership, noteTrackedSdkDriver, confirmFencedSdkDriverClosed, confirmRetiredTrackedDriverClosed } from "./store.ts";
import { inTransaction, openDb } from "../db.ts";
import { processBirth, processGone } from "../util/process-birth.ts";

const daemonInstance = randomUUID();

export function createSdkChildOwner(sessionId: string): SdkChildOwner & {readonly trackedChildDaemon: string | null} {
  const driverInstance = randomUUID();
  let tracked = false;
  return {
    driverInstance,
    get trackedChildDaemon() { return tracked ? daemonInstance : null; },
    record(pid) {
      let birth: string | null = null;
      try { birth = processBirth(pid); } catch { /* A missing PID can still prove exit later. */ }
      const row = inTransaction(() => {
        noteTrackedSdkDriver(sessionId, driverInstance, daemonInstance);
        return openDb().prepare(`INSERT INTO sdk_child_lifetimes(session_id,driver_instance,daemon_instance,pid,birth)
          VALUES(?,?,?,?,?)`).run(sessionId, driverInstance, daemonInstance, pid, birth);
      });
      // The supervisor carries this fact into adoption even if the child closes first.
      tracked = true;
      return () => {
        try {
          openDb().prepare("DELETE FROM sdk_child_lifetimes WHERE id=? AND session_id=? AND driver_instance=? AND pid=?")
            .run(row.lastInsertRowid, sessionId, driverInstance, pid);
        } catch (error) {
          // The persisted PID can still be checked on the next sweep.
          console.warn("[sdk] child closure could not be recorded", sessionId, pid, error);
        }
      };
    }
  };
}

/** Null leaves the existing driver-close and process-inventory proofs in charge. */
export async function retiredSdkChildrenDeparted(id: string, processSnapshot: typeof listProcessesSnapshot): Promise<boolean | null> {
  const db = openDb();
  const driver = db.prepare("SELECT driver_instance,tracked_child_daemon,runtime_closed_at FROM sdk_sessions WHERE id=?").get(id);
  if (!driver) return null;
  const rows = db.prepare("SELECT * FROM sdk_child_lifetimes WHERE session_id=?").all(id);
  if (!rows.length && driver.runtime_closed_at != null) return true;
  const unresolved = rows.filter(r => !processGone(Number(r.pid), typeof r.birth === "string" ? r.birth : undefined));
  // A retired daemon cannot authorize another child. A live incarnation may still
  // be starting an authentication replacement, even after the first child exited.
  const retired = driver.tracked_child_daemon != null ? driver.tracked_child_daemon !== daemonInstance :
    rows.some(r => r.driver_instance === driver.driver_instance && r.daemon_instance !== daemonInstance);
  if (!retired) return unresolved.length ? false : null;
  if (unresolved.length) {
    // A liveness probe can still see an unreaped child, including one whose birth
    // was unavailable at launch. Require positive exit evidence for every such PID.
    const snapshot = await processSnapshot();
    if (snapshot.unknownReason) return false;
    const zombies = new Set(snapshot.processes.filter(p => p.zombie).map(p => p.pid));
    if (!unresolved.every(r => zombies.has(Number(r.pid)))) return false;
  }
  return typeof driver.driver_instance === "string" &&
    confirmRetiredTrackedDriverClosed(id, driver.driver_instance, daemonInstance);
}

async function observeRetiredSdkProcesses(earliest: number, latest: number, owner: RetiredOwner | null,
  processSnapshot: typeof listProcessesSnapshot, readOrigins: typeof processLaunchOrigins) {
  // lstart is rounded down to seconds. Include both boundary seconds. A name,
  // argv, cwd or empty registry cannot rule out a still-running custom wrapper.
  if (earliest > latest || Date.now() < latest) return null;
  const possibleBirth = (p: Proc) => p.pid > 1 && p.pid !== process.pid && !p.zombie &&
    (!Number.isFinite(p.startMs) || p.startMs <= 0 || (p.startMs + 1000 > earliest && p.startMs <= latest));
  const snapshot = await processSnapshot(undefined, {utcStart: true});
  if (snapshot.unknownReason || snapshot.incompleteLifetimes) return null;
  const parents = new Map(snapshot.processes.map(p => [p.pid, p]));
  if (!parents.has(process.pid) || !parents.has(1)) return null;
  const candidates = snapshot.processes.filter(possibleBirth);
  const origins = await readOrigins(candidates, owner ?? undefined);
  return {candidates, parents, origins};
}

/** Only a previously fenced driver is eligible for the legacy process inventory proof. */
export async function confirmRetiredSdkProcessAbsence(sessionId: string, processSnapshot: typeof listProcessesSnapshot,
  onPossibleChild?: (process: Pick<Proc, "pid" | "startMs">) => void, readOrigins = processLaunchOrigins): Promise<boolean> {
  const db = openDb();
  const fence = db.prepare(`SELECT driver_instance,created_at,retired_child_earliest,retired_child_latest,retired_owner_json FROM sdk_sessions
    WHERE id=? AND retired_child_latest IS NOT NULL`).get(sessionId);
  if (!fence) return false;
  const earliest = Number(fence.retired_child_earliest);
  const latest = Number(fence.retired_child_latest);
  const owner: RetiredOwner | null = fence.retired_owner_json ? JSON.parse(String(fence.retired_owner_json)) : null;
  if (owner && !owner.lastWriteAt) owner.lastWriteAt = lastSdkWriteDuringOwnership(owner.acquiredBy, latest);
  const observation = await observeRetiredSdkProcesses(earliest, latest, owner, processSnapshot, readOrigins);
  if (!observation || Date.now() < latest) return false;
  const {candidates, parents, origins} = observation;
  const otherLaunch = db.prepare(`SELECT birth FROM sdk_child_lifetimes
    WHERE pid=? AND session_id<>? AND birth IS NOT NULL AND closed=0`);
  for (const candidate of candidates) {
    const origin = origins.get(candidate.pid);
    if (origin === "service-manager" || origin === 1) continue;
    // The previous lock owner was the only possible launcher during its tenure.
    // For older rows the child's entire birth second must fall in that tenure.
    if (owner && (Number(fence.created_at) > owner.acquiredBy || candidate.startMs > owner.acquiredBy)) {
      if (origin === "independent-of-owner" || (typeof origin === "number" && origin !== owner.pid)) continue;
      // Linux can reparent to an ancestor subreaper. Every such ancestor was
      // already alive when the daemon acquired its lock.
      if (process.platform === "linux" && candidate.ppid > 1 && candidate.ppid !== owner.pid) {
        if (owner.ancestors && !owner.ancestors.includes(candidate.ppid)) continue;
        const parent = parents.get(candidate.ppid);
        if (parent && parent.startMs > owner.acquiredBy && parent.startMs + 1000 <= candidate.startMs) continue;
      }
    }
    const launches = otherLaunch.all(candidate.pid, sessionId);
    // A different driver's spawn receipt identifies the original fork even after
    // reparenting or exec. A PID alone cannot exclude a possible child.
    if (launches.length) {
      try {
        const birth = processBirth(candidate.pid);
        if (launches.some(row => row.birth === birth)) continue;
      } catch { /* This lifetime is still unresolved. */ }
    }
    onPossibleChild?.(candidate);
    return false;
  }
  return confirmFencedSdkDriverClosed(sessionId, typeof fence.driver_instance === "string" ? fence.driver_instance : null, latest);
}
