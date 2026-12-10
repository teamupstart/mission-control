import { spawn } from "node:child_process";
import { once } from "node:events";
import { closeSync, constants, fchmodSync, openSync } from "node:fs";
import { nativePlanFiles } from "../../src/server/plans/native.ts";

/**
 * Lock the private directory `guard`, then leave a spawned child as the lock's only holder, as a
 * just-spawned child briefly can. The returned function releases it and is safe to call twice.
 */
export async function holdInheritedLock(guard: string): Promise<() => Promise<void>> {
  const fd = openSync(guard, constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    // Lock before spawning, so a failed lock never leaves a child waiting on its stdin.
    closeSync(nativePlanFiles().openRemovalSlots(fd));
    fchmodSync(fd, 0o700);
    const child = spawn("cat", [], { stdio: ["pipe", "ignore", "ignore", fd] });
    await once(child, "spawn");
    const exited = once(child, "exit");
    return async () => { child.stdin!.end(); await exited; };
  } finally { closeSync(fd); }
}
