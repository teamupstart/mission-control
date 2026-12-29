import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  legacySessionScoutCredentialDirectory,
  sessionScoutCredentialDirectory,
  stateDir,
} from "@shared/harness-runtime.mjs";
import { isActiveTask } from "@shared/task-status.ts";
import type { Registry } from "../registry.ts";
import { isLegacyLaunchHome } from "../terminal/launch-process.ts";
import { provisionSessionScoutCredential, verifyScoutSubmissionCredential } from "./submission-auth.ts";

const CREDENTIAL_RECONCILE_INTERVAL_MS = 30_000;

/** Registry-owned capability projection. No client can mint authority by claiming an id. */
export function maintainScoutSessionCredentials(registry: Registry): () => void {
  const published = new Map<string, { fingerprint: string; paths: string[] }>();
  const legacyExternalSessions = new Set<string>();
  function refresh(id: string): void {
    try {
      const session = registry.getSession(id);
      if (!session || session.state === "exited" || !session.cwd) return;
      const episode = registry.workEpisodeForSession(id);
      if (!episode) return;
      const task = registry.taskForSession(id, session.cwd);
      const includeLegacy = isLegacyLaunchHome(registry.missionLaunchHomeForSession(id))
        || legacyExternalSessions.has(id);
      const authority = {
        sessionId: id, episodeId: episode.episodeId,
        taskId: task && isActiveTask(task.status) ? task.id : null,
        cwd: session.cwd, pid: session.pid, agentSessionId: session.agentSessionId,
      };
      const fingerprint = JSON.stringify({ authority, includeLegacy });
      const previous = published.get(id);
      if (previous?.fingerprint === fingerprint && previous.paths.every((path) => existsSync(path))) return;
      const paths = provisionSessionScoutCredential(authority, { includeLegacy });
      published.set(id, { fingerprint, paths });
      for (const path of previous?.paths ?? []) if (!paths.includes(path)) removeOwned(path, id);
    } catch (error) {
      console.error("[scout] could not refresh session report capability", error);
    }
  }
  function removeOwned(path: string, id: string): void {
    try {
      const authority = verifyScoutSubmissionCredential(readFileSync(path, "utf8").trim());
      if (authority?.sessionId === id) rmSync(path, { force: true });
    } catch { /* Missing files already convey no capability. */ }
  }
  const unsubscribe = registry.subscribe((event) => {
    if (event.type === "session_upsert") refresh(event.session.id);
    if (event.type === "task_upsert" && event.task.sessionId) refresh(event.task.sessionId);
    if (event.type === "session_remove") {
      for (const path of published.get(event.id)?.paths ?? []) removeOwned(path, event.id);
      published.delete(event.id);
      legacyExternalSessions.delete(event.id);
    }
  });
  const reconcileDirectory = (directory: string, isLegacy: boolean): void => {
    try {
      for (const name of readdirSync(directory)) {
        if (!/^[a-f0-9]{64}$/.test(name)) continue;
        const path = join(directory, name);
        const authority = verifyScoutSubmissionCredential(readFileSync(path, "utf8").trim());
        if (authority?.sessionId) {
          if (registry.getSession(authority.sessionId)) {
            if (isLegacy) legacyExternalSessions.add(authority.sessionId);
            refresh(authority.sessionId);
            // Retire obsolete public-id locators and previous process locators on upgrade.
            const current = published.get(authority.sessionId);
            if (current && !current.paths.includes(path)) removeOwned(path, authority.sessionId);
          } else {
            removeOwned(path, authority.sessionId);
          }
        }
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") console.error("[scout] capability reconciliation failed", error);
    }
  };
  const unobserve = registry.onSessionsObserved(() => {
    // Restoration/discovery has completed before old files can be judged stale.
    const current = sessionScoutCredentialDirectory(stateDir());
    reconcileDirectory(current, false);
    const legacy = legacySessionScoutCredentialDirectory();
    if (legacy !== current) reconcileDirectory(legacy, true);
    for (const id of registry.sessionIds()) refresh(id);
  });
  const timer = setInterval(() => {
    for (const id of registry.sessionIds()) refresh(id);
  }, CREDENTIAL_RECONCILE_INTERVAL_MS);
  timer.unref();
  return () => { clearInterval(timer); unsubscribe(); unobserve(); };
}
