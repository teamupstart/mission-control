import type { Task } from "@shared/types.ts";
import { terminalLaunchEnvironment } from "./agent-environment.ts";
import { workflowOwnerEngine } from "./db.ts";
import { withGuidanceSetupTools } from "./shaping/guidance/launch-tools.ts";
import { kindMissionMcpRequirement, submitWorkTools, withSystemResidentTools, type MissionMcpTool } from "./mission-mcp.ts";
import { isSystemResidentTask } from "./residents/store.ts";
import { EDITABLE_INTENT_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { featureEnabled } from "./feature-flags/index.ts";
import type { ResumeContext, ResumeSource } from "./harness/resume.ts";
import { resolveDispatchAdvisor, resolveDispatchModel } from "./harnesses.ts";
import { launchWorkUnitId } from "./work-unit.ts";
import { sessionSubmitsWork } from "./workflow-engines/submits-work.ts";

/** Why a system resident's conversation never reopens in a terminal (`ResumeContext.terminalRefusal`). */
export const SYSTEM_RESIDENT_TERMINAL_REFUSAL =
  "Copilot runs only in the Agent SDK, where its built-in tools are withheld. It cannot continue in a terminal.";

/** The resume owner decides eligibility here and defers the environment lookup until launch. */
export function resumeContext(
  session: ResumeSource,
  task: Task | null,
  evidence: boolean,
  ensembleMember: boolean,
  managedLaunch = false,
): ResumeContext {
  // The intent tools a launch with the preview on pre-approved stay pre-approved on its resume.
  // A system resident resumes with its own tool list in place of its kind's, as at launch (C2).
  const systemResident = task?.kind === "resident" && isSystemResidentTask(task.id);
  const tools = new Set<MissionMcpTool>(task
    ? withSystemResidentTools(
      withGuidanceSetupTools(kindMissionMcpRequirement(task, null, evidence, featureEnabled(EDITABLE_INTENT_FLAG_ID)), task.id),
      systemResident,
    )?.tools
    : []);
  if (evidence) tools.add("submit_workflow_evidence");
  if (ensembleMember) tools.add("submit_ensemble_result");
  const extraDirs = task ? [task.worktreePath, ...task.extraRepos.map((repo) => repo.worktreePath)]
    .filter((path): path is string => Boolean(path && path !== session.cwd)) : [];
  // A conversation with a V2 workflow submits its work with a tool, also when it has no task.
  const managed = managedLaunch || session.runtime === "sdk" || task !== null || evidence || ensembleMember
    || workflowOwnerEngine(session.agentSessionId ?? session.id) === "v2";
  const resident = task?.kind === "resident";
  // As `withOperatorInputTools` gives it to a launch.
  if (managed && !systemResident) {
    for (const tool of submitWorkTools(session.agent, sessionSubmitsWork(task?.workflowId, session.agentSessionId ?? session.id))) tools.add(tool);
  }
  return { managed, resolveNamedEnvironment: managed ? (launchHome) => terminalLaunchEnvironment(launchHome, resident) : undefined,
    // `launchAgentEnvironment` forwards nothing for a resident, so neither does this.
    forwardsAgentEnvironment: managed && !resident,
    requiredTools: [...tools], extraDirs: [...new Set(extraDirs)],
    // A resume is a start, so it decides again, here and once: the agent it opens carries the
    // task's work unit when the preview is on now, whatever the previous process carried.
    workUnitId: launchWorkUnitId(task),
    // Its built-ins are withheld only on its Agent SDK launch, so it never reopens in a terminal.
    terminalRefusal: systemResident ? SYSTEM_RESIDENT_TERMINAL_REFUSAL : null,
    // The model the conversation is running on now, when the session has reported one, and
    // otherwise the one its launch would resolve: the advisor is chosen per model.
    advisorModel: task
      ? resolveDispatchAdvisor(
        task,
        session.meta?.modelId ?? resolveDispatchModel(task.agent, task.model, null, task.kind),
      )
      : null };
}
