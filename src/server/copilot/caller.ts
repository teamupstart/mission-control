import type { Context } from "hono";
import { SCOUT_SUBMISSION_CREDENTIAL_HEADER } from "@shared/harness-runtime.mjs";
import { MISSION_MCP_CALLER_HEADER } from "@shared/mission-mcp-calls.ts";
import { isSystemResident } from "@shared/residents.ts";
import type { Registry } from "../registry.ts";
import { residentRunForTask } from "../residents/store.ts";
import { verifyScoutSubmissionCredential } from "../scouts/submission-auth.ts";
import { sessionControlCaller } from "../session-control.ts";

/** Copilot's own live session, as `copilotCaller` resolved it from the signed credential. */
export interface CopilotCaller {
  sessionId: string;
  taskId: string;
  runId: string;
  profileId: string;
}

/** The signed credential a Mission MCP request carries, from either header that may hold it. */
export function missionMcpCredential(c: Context): string | undefined {
  return c.req.header(MISSION_MCP_CALLER_HEADER) || c.req.header(SCOUT_SUBMISSION_CREDENTIAL_HEADER) || undefined;
}

/**
 * The caller check every `copilot_*` route uses (C3 in `docs/plans/copilot/phased-plan.md`).
 *
 * The caller is the live session its signed credential names, never a body field, and it counts
 * only when that session's task is the open run of a system resident. Any other session, a
 * resident or not, a forged or stale credential and the machine token alone all get null.
 */
export function copilotCaller(c: Context, registry: Registry): CopilotCaller | null {
  const sessionId = sessionControlCaller(registry, missionMcpCredential(c));
  if (!sessionId) return null;
  const session = registry.getSession(sessionId);
  const task = session ? registry.taskForSession(session.id, session.cwd) : undefined;
  if (!task || task.kind !== "resident") return null;
  const run = residentRunForTask(task.id)?.run;
  if (!run || run.endedAt !== null || run.launchState === "failed" || !isSystemResident(run)) return null;
  return { sessionId, taskId: task.id, runId: run.id, profileId: run.profileId };
}

/**
 * Whether a signed credential belongs to a system resident's session, live run or not: what the
 * Copilot tool gate restricts. Wider than `copilotCaller` on purpose, because the gate only ever
 * narrows. A run that ended (Restart on new profile replaced it) or whose task just settled still
 * gets nothing outside its list, so no window opens between a run ending and its session closing.
 */
export function systemResidentCredential(registry: Registry, credential: string | undefined): boolean {
  const authority = verifyScoutSubmissionCredential(credential);
  if (!authority) return false;
  const taskIds = new Set<string>();
  if (authority.taskId) taskIds.add(authority.taskId);
  const session = authority.sessionId ? registry.getSession(authority.sessionId) : undefined;
  const bound = session ? registry.taskForSession(session.id, session.cwd) : undefined;
  if (bound) taskIds.add(bound.id);
  for (const taskId of taskIds) {
    const run = residentRunForTask(taskId)?.run;
    if (run && isSystemResident(run)) return true;
  }
  return false;
}
