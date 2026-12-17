import { spawnSync } from "node:child_process";
import type { AgentType } from "../../shared/types.ts";
import { locateExecutableSync } from "../executables/locator.ts";
import { nativeAgent } from "./processes.ts";

/** The agent process a hook came from: the nearest ancestor that is itself an agent. */
export interface HookOrigin {
  pid: number;
  agent: AgentType;
}

/** One process's parent and argv, or null when it is gone or unreadable. */
export type ProcessReader = (pid: number) => { ppid: number; command: string } | null;

/** Hops from the hook's parent to its agent; a shell or two sits between them. */
const MAX_HOPS = 8;
const CACHE_TTL_MS = 10_000;

function readWithPs(pid: number): { ppid: number; command: string } | null {
  const executable = locateExecutableSync("ps");
  if (!executable) return null;
  const result = spawnSync(executable.path, ["-o", "ppid=,command=", "-p", String(pid)], {
    encoding: "utf8", env: executable.env, timeout: 500, maxBuffer: 64 * 1024,
  });
  if (result.status !== 0) return null;
  const match = /^\s*(\d+)\s+(.*)$/s.exec(result.stdout.trim());
  return match ? { ppid: Number(match[1]), command: match[2]!.trim() } : null;
}

let reader: ProcessReader = readWithPs;
const cache = new Map<number, { origin: HookOrigin | null; at: number }>();

/** Replace the process reader (tests); null restores `ps`. Clears the cache either way. */
export function setProcessReader(next: ProcessReader | null): void {
  reader = next ?? readWithPs;
  cache.clear();
}

/**
 * Which agent process a hook belongs to, walking up from the pid the hook reported.
 *
 * Done here, on demand, rather than in every one-shot hook: the hook only names where it
 * started, and the daemon pays for the walk only when the pane key and the conversation id
 * have not already identified the session. It reads the live process, so an agent launched
 * a moment ago is visible; a shell the agent used to run the hook is stepped over because
 * it is not an agent. Null when no agent is found within `MAX_HOPS`.
 */
export function originatingAgent(startPid: number, now: number = Date.now()): HookOrigin | null {
  const hit = cache.get(startPid);
  if (hit && now - hit.at < CACHE_TTL_MS) return hit.origin;
  let origin: HookOrigin | null = null;
  const seen = new Set<number>();
  for (let pid = startPid, hop = 0; pid > 1 && !seen.has(pid) && hop < MAX_HOPS; hop += 1) {
    seen.add(pid);
    const info = reader(pid);
    if (!info) break;
    const agent = nativeAgent(info.command);
    if (agent) { origin = { pid, agent }; break; }
    pid = info.ppid;
  }
  cache.set(startPid, { origin, at: now });
  return origin;
}
