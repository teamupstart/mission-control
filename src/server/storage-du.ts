import { existsSync } from "node:fs";
/** macOS's QoS launcher and Linux's I/O scheduler class tool, where each platform ships them. */
const TASKPOLICY = "/usr/sbin/taskpolicy";
const IONICE = "/usr/bin/ionice";

export function priorityDuCommand(platform: NodeJS.Platform, args: string[], launcherPresent: (path: string) => boolean = existsSync) {
  const du = ["du", ...args];
  if (platform === "darwin" && launcherPresent(TASKPOLICY)) {
    return { bin: TASKPOLICY, args: ["-c", "background", ...du] };
  }
  if (platform === "linux" && launcherPresent(IONICE)) {
    return { bin: IONICE, args: ["-c", "3", ...du] };
  }
  return { bin: du[0]!, args: du.slice(1) };
}
