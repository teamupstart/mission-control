import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { z } from "zod";
import { processBirth, type LinuxSessionIdentity } from "../util/process-birth.ts";
import type { RetiredOwner } from "../state-ownership.ts";

const ForkRecord = z.object({
  pid: z.number().int().positive(),
  birth: z.string(),
  namespace: z.string(),
  parentPid: z.number().int().positive(),
  source: z.string().trim().min(1),
});

// A host administrator may publish an independent launcher's fork evidence after
// a crash. Never accept a parent inferred from the orphan's current PPID.
export function verifiedIndependentFork(candidate: {pid: number}, session: LinuxSessionIdentity, owner: RetiredOwner,
  directory = "/run/mission-control-fork-origins"): boolean {
  const {pid} = candidate;
  if (process.platform !== "linux" || !Number.isSafeInteger(pid) || pid <= 1) return false;
  let dir: number | undefined;
  let file: number | undefined;
  try {
    dir = openSync(directory, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
    const parent = fstatSync(dir);
    if (parent.uid !== 0 || (parent.mode & 0o022)) return false;
    file = openSync(`/proc/self/fd/${dir}/${pid}.json`, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const stat = fstatSync(file);
    if (!stat.isFile() || stat.uid !== 0 || (stat.mode & 0o022) || stat.size <= 0 || stat.size > 4096) return false;
    const data = Buffer.alloc(stat.size);
    if (readSync(file, data, 0, data.length, 0) !== data.length) return false;
    const record = ForkRecord.safeParse(JSON.parse(data.toString("utf8")));
    if (!record.success) return false;
    const fork = record.data;
    // Both parentPid and the PID written by the lock holder are the respective
    // launcher's own getpid(). The same process cannot have reported two values,
    // even for older locks that didn't save a POSIX session or PID namespace.
    return fork.pid === pid && fork.namespace === session.namespace && fork.birth === processBirth(pid) &&
      fork.birth.startsWith(session.boot + "/") && fork.parentPid !== pid && fork.parentPid !== owner.pid;
  } catch { return false; }
  finally {
    if (file !== undefined) closeSync(file);
    if (dir !== undefined) closeSync(dir);
  }
}
