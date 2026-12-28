import { FIXED_OS_EXECUTABLES } from "../executables/catalog.ts";
import { applyBackgroundQos } from "../platform/background-qos.ts";
import { spawn, type SpawnOptionsWithoutStdio, type ChildProcessWithoutNullStreams } from "node:child_process";
import type { Writable } from "node:stream";
import type { SdkChildOwner } from "../harness/types.ts";

// A crash closes fd 3. Without a complete authorization line the child cannot exec.
// exec preserves the PID and kernel birth, and closes the gate before running vendor code.
const waitForRecord = 'IFS= read -r ack <&3 && [ "$ack" = start ] || exit 125; exec 3<&-; exec "$@"';

export function spawnSdkChild(executable: string, args: readonly string[], options: SpawnOptionsWithoutStdio,
  owner?: SdkChildOwner): ChildProcessWithoutNullStreams {
  const launch = applyBackgroundQos(executable, args, { tier: "utility" });
  if (!owner) return spawn(launch.command, launch.args, {...options, stdio: "pipe"});
  const command = FIXED_OS_EXECUTABLES.sh;
  const child = spawn(command, ["-c", waitForRecord, "sdk-launch", launch.command, ...launch.args],
    {...options, stdio: ["pipe", "pipe", "pipe", "pipe"]});
  const gate = child.stdio[3] as Writable;
  // The child can be aborted between spawn and acknowledgement. EOF or a failed
  // write leaves the recorded PID as a conservative upper bound on what ran.
  gate.on("error", () => {});
  if (!child.pid) { gate.destroy(); return child; }
  const pid = child.pid;
  try {
    child.once("close", owner.record(pid));
    gate.end("start\n");
  } catch (error) {
    gate.destroy();
    throw error;
  }
  return child;
}
