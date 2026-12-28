import { readFileSync, readlinkSync } from "node:fs";
import { createRequire } from "node:module";
import { nativeStateLockAddonPath } from "../state-ownership-native.ts";

// Linux ps adds whole-second boot time to whole seconds since boot (start ticks / HZ).
// Both terms can round down. BSD ps formats one absolute timestamp to whole seconds.
export function psStartUpperBound(startMs: number, platform: NodeJS.Platform = process.platform): number {
  return startMs + (platform === "linux" ? 2000 : 1000);
}

/** Stable through exec. A different boot or birth at this PID proves the old process exited. */
export function processBirth(pid: number): string {
  if (process.platform === "darwin") {
    const addon = nativeStateLockAddonPath();
    return createRequire(addon)(addon).voiceProcessBirth(pid);
  }
  const boot = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
  const stat = readFileSync("/proc/" + pid + "/stat", "utf8");
  // The command (field 2) may contain spaces or parentheses. Field 22 is the start tick.
  const start = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
  if (!/^[a-f0-9-]{36}$/i.test(boot) || !start || !/^\d+$/.test(start)) throw new Error("Cannot identify process birth.");
  return boot + "/" + start;
}

/**
 * A process's real argument list from the kernel's own record, one string per argument, or null when
 * it cannot be read (the process exited, is not this user's, or the platform has no such record).
 *
 * `ps` flattens a command line into one string, which cannot say where one argument ends and the next
 * begins when a path holds a space. This can: on macOS it is `KERN_PROCARGS2`, through the shipped
 * native addon, with no child process. The environment that record also holds is never returned.
 */
export function processArgv(pid: number): string[] | null {
  if (process.platform !== "darwin") return null;
  try {
    const addon = nativeStateLockAddonPath();
    const record = createRequire(addon)(addon).processArguments(pid) as { argv: string[] } | null | undefined;
    return record?.argv ?? null;
  } catch { return null; }
}

export function processGone(pid: number, birth?: string): boolean {
  try {
    process.kill(pid, 0);
    if (birth && processBirth(pid) !== birth) return true;
    if (process.platform !== "linux") return false;
    const stat = readFileSync("/proc/" + pid + "/stat", "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2).startsWith("Z ");
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ESRCH";
  }
}

// A process inherits its POSIX session. setsid() can only create a session
// whose ID is the caller's PID. Reparenting and exec preserve that constraint.
export interface LinuxSessionIdentity { sid: number; namespace: string; boot: string }

export function linuxSessionIdentity(pid: number): LinuxSessionIdentity | undefined {
  if (process.platform !== "linux") return;
  try {
    const stat = readFileSync("/proc/" + pid + "/stat", "utf8");
    const sid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[3]);
    if (!Number.isSafeInteger(sid) || sid <= 0) return;
    // stat reports session IDs relative to the reader's PID namespace.
    return {sid, namespace: readlinkSync("/proc/self/ns/pid"), boot: readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim()};
  } catch { return undefined; }
}
