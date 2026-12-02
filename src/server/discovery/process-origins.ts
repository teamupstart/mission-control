import { createRequire } from "node:module";
import type { RetiredOwner } from "../state-ownership.ts";
import { linuxSessionIdentity } from "../util/process-birth.ts";
import type { Proc } from "./processes.ts";
import { verifiedIndependentFork } from "./linux-fork-record.ts";
import { nativeStateLockAddonPath } from "../state-ownership-native.ts";
import { run } from "../util/exec.ts";

export type LaunchOrigin = number | "service-manager" | "independent-of-owner";

/** Positive launch attribution only. An orphan's current PPID can name an adoptive subreaper. */
export async function processLaunchOrigins(candidates: readonly Proc[], owner?: RetiredOwner): Promise<Map<number, LaunchOrigin>> {
  const origins = new Map<number, LaunchOrigin>();
  if (!candidates.length) return origins;
  if (process.platform === "darwin") {
    try {
      const addon = nativeStateLockAddonPath();
      const {hasOriginalParent} = createRequire(addon)(addon);
      for (const p of candidates) {
        if (p.ppid > 0 && hasOriginalParent(p.pid, p.ppid)) origins.set(p.pid, p.ppid);
      }
    } catch { /* An unavailable kernel observation leaves the origin unknown. */ }
  } else if (process.platform === "linux") {
    for (const pid of await directServiceChildren(candidates)) origins.set(pid, "service-manager");
    if (owner) {
      const orphans = candidates.filter(p => p.ppid === 1 && !origins.has(p.pid));
      for (const pid of await independentLinuxOrphans(orphans, owner)) origins.set(pid, "independent-of-owner");
    }
  }
  return origins;
}

// Query the manager's direct fork record only for services whose current main
// PID occurs in the sample. Fetch ExecStart separately: its argv is free text.
export async function directServiceChildren(candidates: readonly Pick<Proc, "pid" | "startMs">[], read = run): Promise<number[]> {
  const births = new Map(candidates.map(p => [p.pid, p.startMs]));
  const children: number[] = [];
  const env = {LC_ALL: "C", PATH: "/usr/bin:/bin", XDG_RUNTIME_DIR: "/run/user/" + process.getuid!()};
  for (const scope of ["--system", "--user"]) {
    const args = [scope, "show", "--no-pager"];
    const units = await read("/usr/bin/systemctl", [...args, "--property=Id,Type,MainPID,SubState", "*.service"], {env});
    if (units.code !== 0 || units.outcomeUnknown || units.overflowed) continue;
    for (const unit of units.stdout.split(/\n\s*\n/)) {
      if (!/^Type=(simple|exec)$/m.test(unit) || !/^SubState=running$/m.test(unit)) continue;
      const pid = Number(/^MainPID=([1-9]\d*)$/m.exec(unit)?.[1]);
      const id = /^Id=(\S+\.service)$/m.exec(unit)?.[1];
      if (!id || !births.has(pid)) continue;
      const start = await read("/usr/bin/systemctl", [...args, "--timestamp=unix", "--value", "--property=ExecStart", "--", id], {env});
      if (start.code !== 0 || start.outcomeUnknown || start.overflowed) continue;
      const record = /^\{[^\n{}]* ; start_time=\[@(\d+)\] ; stop_time=\[n\/a\] ; pid=(\d+) ; code=[^;\n]* ; status=[^;{}\n]*\}$/.exec(start.stdout.trim());
      if (record && Number(record[2]) === pid && Number(record[1]) * 1000 === births.get(pid)) children.push(pid);
    }
  }
  return children;
}

// PPID 1 alone is ambiguous. A direct SDK child can inherit the owner's
// session, or either process can create its own session by calling setsid().
export async function independentLinuxOrphans(candidates: readonly Proc[], owner: RetiredOwner,
  sessionIdentity = linuxSessionIdentity, read = run, independentFork = verifiedIndependentFork): Promise<Set<number>> {
  const independent = new Set<number>();
  if (!candidates.length || owner.pid <= 1) return independent;
  const remaining = new Map<number, number>();
  for (const p of candidates) {
    if (p.ppid !== 1 || p.startMs <= 0) continue;
    const session = sessionIdentity(p.pid);
    const former = owner.linuxSession;
    if (former && session && former.namespace === session.namespace && former.boot === session.boot &&
        session.sid !== former.sid && session.sid !== owner.pid && session.sid !== p.pid) {
      independent.add(p.pid);
    } else if (session && independentFork(p, session, owner)) {
      independent.add(p.pid);
    } else if (owner.lastWriteAt && p.startMs + 1000 < owner.lastWriteAt) {
      remaining.set(p.pid, p.startMs);
    }
  }

  // Retrospective proof for older locks or a shared session: the kernel already
  // saw this exact survivor parented to init while the old daemon was alive.
  // Audit PIDs are in the initial PID namespace (Linux PROC_PID_INIT_INO).
  const lastWrite = owner.lastWriteAt;
  if (!remaining.size || !lastWrite || lastWrite <= owner.acquiredBy || lastWrite > Date.now()) return independent;
  const host = sessionIdentity(process.pid);
  const boot = host?.boot.replaceAll("-", "");
  if (host?.namespace !== "pid:[4026531836]" || !boot || !/^[a-f0-9]{32}$/.test(boot)) return independent;
  const result = await read("/usr/bin/journalctl", ["--system", "--no-pager", "--quiet", "--output=json",
    "--output-fields=_BOOT_ID,_TRANSPORT,_AUDIT_TYPE,_PID,_PPID,_SOURCE_REALTIME_TIMESTAMP",
    "--boot=" + boot, "--since=@" + Math.floor(owner.acquiredBy / 1000), "--until=@" + Math.ceil(lastWrite / 1000),
    "_TRANSPORT=audit", "_AUDIT_TYPE=1300", "_PPID=1", ...Array.from(remaining.keys(), pid => "_PID=" + pid)],
    {env: {LC_ALL: "C", PATH: "/usr/bin:/bin"}});
  if (result.code !== 0 || result.outcomeUnknown || result.overflowed) return independent;
  for (const line of result.stdout.trim().split("\n")) {
    let event;
    try { event = JSON.parse(line); } catch { continue; }
    if (event?._BOOT_ID !== boot || event._TRANSPORT !== "audit" || event._AUDIT_TYPE !== "1300" ||
        event._PPID !== "1" || typeof event._PID !== "string") continue;
    const pid = Number(event._PID);
    const birth = remaining.get(pid);
    const source = Number(event._SOURCE_REALTIME_TIMESTAMP);
    const received = Number(event.__REALTIME_TIMESTAMP);
    // A syscall can block. Its source timestamp must follow birth and its
    // journal receipt must precede the old writer's subsequent SQLite write.
    if (birth !== undefined && typeof event._SOURCE_REALTIME_TIMESTAMP === "string" &&
        typeof event.__REALTIME_TIMESTAMP === "string" && Number.isSafeInteger(source) && Number.isSafeInteger(received) &&
        source >= (birth + 1000) * 1000 && source > owner.acquiredBy * 1000 &&
        received >= source && received < lastWrite * 1000) independent.add(pid);
  }
  return independent;
}
