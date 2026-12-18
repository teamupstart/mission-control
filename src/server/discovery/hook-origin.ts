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
export type ProcessReader = (pid: number, timeoutMs: number) => { ppid: number; command: string } | null;

/** Hops from the hook's parent to its agent; a shell or two sits between them. */
const MAX_HOPS = 5;
/**
 * The whole walk's budget. The registry resolves hooks synchronously, so the walk cannot be
 * awaited without making every caller of `findSessionByEnv` async; it is bounded instead. A
 * walk past the budget stops with no origin, and the lookup falls back to the direct pid
 * comparison. It runs only when the pane key and conversation id found nothing, and the
 * result is cached, so the cost is paid once per hook process at most.
 */
const WALK_BUDGET_MS = 300;
const READ_TIMEOUT_MS = 150;
const CACHE_TTL_MS = 10_000;
const CACHE_MAX = 256;

function readWithPs(pid: number, timeoutMs: number): { ppid: number; command: string } | null {
  const executable = locateExecutableSync("ps");
  if (!executable) return null;
  const result = spawnSync(executable.path, ["-o", "ppid=,command=", "-p", String(pid)], {
    encoding: "utf8", env: executable.env, timeout: timeoutMs, maxBuffer: 64 * 1024,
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
  const deadline = performance.now() + WALK_BUDGET_MS;
  for (let pid = startPid, hop = 0; pid > 1 && !seen.has(pid) && hop < MAX_HOPS; hop += 1) {
    const remaining = deadline - performance.now();
    if (remaining <= 0) break;
    seen.add(pid);
    const info = reader(pid, Math.min(READ_TIMEOUT_MS, Math.ceil(remaining)));
    if (!info) break;
    const agent = nativeAgent(info.command);
    if (agent) { origin = { pid, agent }; break; }
    pid = info.ppid;
  }
  // Every hook is a new process with a new start pid, so an entry is never read again once it
  // is stale; drop the expired ones, and bound the map regardless of the arrival rate.
  for (const [key, entry] of cache) if (now - entry.at >= CACHE_TTL_MS) cache.delete(key);
  while (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value!);
  cache.set(startPid, { origin, at: now });
  return origin;
}

/** Cached entries held now (tests). */
export function originCacheSize(): number {
  return cache.size;
}
