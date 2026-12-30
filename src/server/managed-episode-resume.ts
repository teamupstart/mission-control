import { isDeepStrictEqual } from "node:util";
import type { LaunchSessionTerminal } from "@shared/protocol.ts";
import { getTask } from "./db.ts";
import { prepareTerminalResume } from "./harness/resume.ts";
import { authorizeEpisodeSubmission, claimEpisodeLaunch, managedEpisode, validateEpisodeResume } from "./managed-episodes.ts";
import { resumeContext } from "./resume-context.ts";
import { transferForSource } from "./session-transfers/store.ts";
import { launchManagedAgentTerminal, type TerminalLauncher } from "./terminal/targets.ts";
import type { TaskManager } from "./tasks.ts";
import type { Registry } from "./registry.ts";
import type { WorkflowEngineRouter } from "./workflow-engines/index.ts";
import type { EnsembleManager } from "./ensembles/manager.ts";
import type { SdkSupervisor } from "./sdk/supervisor.ts";

interface ResumeDependencies {
  tasks: TaskManager;
  registry: Registry;
  terminalLauncher: TerminalLauncher;
  workflowRouter?: Pick<WorkflowEngineRouter, "resumeNeedsEvidence">;
  ensembles?: EnsembleManager;
  sdkSessions?: SdkSupervisor;
}

export async function resumeManagedEpisode(id: string, input: LaunchSessionTerminal,
  {registry, tasks, terminalLauncher, workflowRouter, ensembles, sdkSessions}: ResumeDependencies) {
  const e = managedEpisode(id);
  if (!e || e.refusal) return {ok: false as const, missing: true, error: "Unknown managed episode"};
  const unavailable = () => !registry.sessionsObserved() || registry.sessionList().some(s =>
    s.id === e.sessionId || (s.agent === e.source.agent && s.agentSessionId === e.source.agentSessionId)) ||
    !!transferForSource(e.sessionId) || !!sdkSessions?.handleFor(e.sessionId) || !!sdkSessions?.reopening(e.sessionId);
  try {
    validateEpisodeResume(e);
    if (input.payload !== "agent") throw new Error("History resume requires an agent terminal");
    const reason = "Original runtime departure is unconfirmed";
    const blocker = unavailable() ? reason : await tasks.managedRuntimeDepartureBlocker(e, reason);
    if (blocker) throw new Error(blocker);
    const task = e.taskId ? getTask(e.taskId) ?? null : null;
    const needsEvidence = workflowRouter?.resumeNeedsEvidence(e.source) ?? false;
    const context = resumeContext(e.source, task, needsEvidence,
      !!(task && ensembles?.store.memberForTask(task.id)), true);
    context.directoryGrants = e.grants;
    context.extraDirs = e.grants.filter(grant => grant.path !== e.source.cwd).map(grant => grant.path);
    const prepared = await prepareTerminalResume(e.source,context);
    const receipt = prepared.lease.id;
    try {
      const current = managedEpisode(e.id);
      if (!current || unavailable()) throw new Error("The conversation is already active");
      if (e.taskId !== current.taskId || !isDeepStrictEqual(e.source, current.source) || !isDeepStrictEqual(e.grants, current.grants))
        throw new Error("The resume source, task binding or directory grants changed during preparation. Retry from history.");
      validateEpisodeResume(current);
      if (!claimEpisodeLaunch(e.id,receipt)) throw new Error("Another action owns the episode");
    } catch (error) { prepared.dispose(); throw error; }
    try {
      const result = await launchManagedAgentTerminal(input.backend, { mode:"guarded-episode", name:e.name, prepared,
        authorizeSubmission:() => !unavailable() && authorizeEpisodeSubmission(e.id,receipt) },terminalLauncher);
      return result;
    } finally {
      await tasks.finishManagedEpisodeLaunch(e.id, receipt);
    }
  } catch (error) { return {ok: false as const, error: String(error)}; }
}
