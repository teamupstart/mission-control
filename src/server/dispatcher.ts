import { liveRun, LiveRunDraining } from "./live-run.ts";
import { hibernatedTaskOwningAny, hibernatedWorktreeRefusal } from "./hibernation/worktree-guard.ts";
import type { NativeReturnRetention } from "./worktrees/native-lease-return.ts";
import { connectFactoryDispatch } from "./harness/factory.ts";
import { dispatchHarnessUnavailable } from "./harness/dispatch-availability.ts";
import { markOperatorRequest, operatorAnswerLevel, operatorAnswerPolicy, operatorRequestsMarked } from "./voice/direct-answer-policy.ts";
import { injectionFingerprint } from "./injections.ts";
import { reserveWorktreeUse } from "./worktrees/use-reservation.ts";
import { taskPlanDiscovery, taskPlanInputProblem } from "./plans/inputs.ts";
import type { ResidentMcpLaunch, SdkLaunchReceipt } from "./harness/types.ts";
import { withWorkUnit, workUnitEnv } from "./agent-work-unit.ts";
import { launchWorkUnitId } from "./work-unit.ts";
import { prepareSessionSkills, sessionSkillsTrustTarget, undeliveredSkillProblem } from "./skills/delivery.ts";
import {
  expectTerminalLaunchWorkUnit,
  settleTerminalLaunchWorkUnit,
  type TerminalLaunchWorkUnit,
} from "./terminal-launch-work-units.ts";
import { reserveTaskPlans } from "./plans/store.ts";
import { localWorkflowProblem } from "./plans/publication.ts";
import { isActiveTask } from "@shared/task-status.ts";
import {
  hasOpenLaunchFailure,
  UNKNOWN_TERMINAL_GUIDANCE,
  launchWorkKey,
  newLaunchFailure,
  type PendingTerminalLaunch,
  type TaskLaunchFailure,
} from "@shared/launch-failure.ts";
import { TerminalLaunchDrainCleanupError, TerminalLaunchError } from "./terminal/launch-error.ts";
import type { NamedAgentEnvironment } from "./executables/named-variable.ts";
import { terminalLaunchEnvironment } from "./agent-environment.ts";
import { discardTerminalReceipt } from "./terminal/dispatch-observation.ts";
import { RESUME_START_MS } from "./terminal/resume-lease.ts";
import { terminalEnvironmentArgv } from "./terminal/environment-handoff.ts";
import { launchPreparedResume, type ManagedResumeLaunch } from "./terminal/resume-launch.ts";
import { readLaunchProcess, spawnHasLaunchIdentity, turnOneOutcomePath } from "./terminal/launch-process.ts";
import { mkdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { basename, join } from "node:path";
import { missionToolsAvailability } from "./mission-tools.ts";
import type {
  AdvisorChoice,
  AgentType,
  PermissionMode,
  Session,
  SessionRuntime,
  Task,
  TaskKind,
  TaskRepoEntry,
  ThinkingLevel,
  WorktreeProvider,
} from "@shared/types.ts";
import {
  capabilitiesFor,
  plainInteractiveDispatch,
  carriesMissionMcp,
  normalizeHarnessModelSelection,
  skillCommand,
} from "@shared/harness-capabilities.ts";
import {
  PIPELINE_ENGINEER_SKILL,
  pipelineRunKeyOf,
  supportsManagedPipelineHost,
} from "@shared/pipeline.ts";
import { innermostTerminalResourceId } from "@shared/pane.ts";
import {
  taskHasRepository,
  dispatchHasNoProvisionedResources,
  taskGrillsFirst,
  TASK_KIND_BEHAVIOR,
  taskAllowsBacklog,
  taskKindForcedRuntime,
  taskKindPersonaRefusal,
} from "@shared/task.ts";
import type { Persona } from "@shared/workflow.ts";
import { piManagedRuntimeReady } from "@shared/pi-managed-runtime.ts";
import { deriveTitle as deriveTaskTitle } from "@shared/title.ts";
import { isVoicePracticeTask } from "@shared/voice-practice.ts";
import { WORKTREES_DIR, envVar, voicePracticeAgentPath } from "./config.ts";
import { deleteUnusedTaskBranch, startTaskBranch, taskBranchName, taskShortId } from "./git/task-branch.ts";
import { isolatedGitEnvironment } from "./git/worktree-tree.ts";
import { resolveAgentBin } from "./harness/index.ts";
import { askChannelContribution, systemPromptAppendArgs } from "./ask-channel.ts";
import { OPERATOR_INPUT_TOOLS } from "./ask-channel-prompt.ts";
import { withStandingInstructions } from "./instructions/compose.ts";
import { taskRepoManifest } from "./repo-manifest.ts";
import {
  personaLaunchRefusal,
  pipelineHostStanding,
  resolveTaskPersona,
  withTaskPersona,
  type PersonaLookup,
} from "./instructions/persona.ts";
import { standingInstructionsForLaunch } from "./instructions/resolve.ts";
import type { RepoTaskSkillRecord, StandingInstructionsDelivery } from "@shared/standing-instructions.ts";
import { injectPrompt } from "./actions.ts";
import { hooksFor } from "./harness/index.ts";
import {
  getHarnessesConfig,
  resolveDispatchAdvisor,
  resolveDispatchEffort,
  resolveDispatchModelWithTier,
  resolveDispatchRuntime,
  resolveDispatchTerminalBackend,
} from "./harnesses.ts";
import {
  noteDispatchLaunch,
  noteDispatchStarted,
  observeDispatchFinished,
} from "./telemetry/index.ts";
import { harnessFor } from "./harness/index.ts";
import { newSdkSessionId, type SdkSupervisor } from "./sdk/supervisor.ts";
import { homeRecord, heldHomeNames, homeAlive, homeNameRules, killHome, launchHome, type HomeDeps, type SpawnedHome } from "./terminal/home.ts";
import { configuredTerminalDeps } from "./terminals-config.ts";
import {
  cleanupDisposableAgentStateHome,
  createDisposableAgentStateHome,
  observeTerminalWrapperExit,
  retainPendingTerminalHome,
  withSubmittedTerminalHome,
  isolatedAgentArgv,
  isolatedAgentEnvironment,
} from "./agent-subprocess-env.ts";
import type { Registry } from "./registry.ts";
import { verifyHeadIs } from "./git/ensemble-snapshot.ts";
import { worktreeReturnBlocker } from "./git/worktree-return-safety.ts";
import { inspectWorktreeOccupancy } from "./worktrees/occupancy.ts";
import { freshRemoteDefaultSha, originConfigured } from "./git/remote-default.ts";
import { taskPullRequestInstruction } from "./stacking/lineage.ts";
import { FULL_SHA } from "./workflows/commit-id.ts";
import {
  kindMissionMcpRequirement,
  intentMissionMcpTools,
  missionMcpDescriptor,
  missionMcpDescriptorForPipelineTask,
  withOperatorInputTools,
  withSystemResidentTools,
  newPipelineCallerCredential,
  verifyMissionMcpTools,
  type MissionMcpDescriptor,
  type MissionMcpRequirement,
} from "./mission-mcp.ts";
import { guidanceSetupLaunchTools, withGuidanceSetupTools } from "./shaping/guidance/launch-tools.ts";
import { isSystemResidentTask } from "./residents/store.ts";
import { PLAN_HTML_SKILL_ID, PLAN_PHASED_SKILL_ID, isPlanTask } from "./plans/prompt.ts";
import { planSkillsForAgent } from "./plans/skills.ts";
import { REPO_SETUP_SKILL_ID, repoSetupLaunchRecheck } from "./repo-setup/guards.ts";
import { grillAction, grillFirstForAgent, grillSkillId } from "./grill-first.ts";
import { withTaskKindContract } from "./task-contract.ts";
import type { shapeTask } from "./shaping/engine.ts";
import { launchFellBack, launchUnconfirmed, shapeLaunch, withTaskContext, type LaunchShaping } from "./shaping/launch.ts";
import { sessionTraceContext } from "./telemetry/index.ts";
import { appendRepoTaskSkills, resolveRepoTaskSkills } from "./instructions/repo-task-skill.ts";
import { featureEnabled } from "./feature-flags/index.ts";
import { EDITABLE_INTENT_FLAG_ID, HEADLESS_MODE_FLAG_ID, WORKFLOWS_V2_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { appleScriptPasteFits, pasteTravelsAsArgument, platformArgMax, type LaunchArgumentLaunch } from "./turn-one-budget.ts";
import { provisionScoutSubmissionCredential } from "./scouts/submission-auth.ts";
import {
  discardScoutPromptBoundary,
  freezeScoutPromptBoundary,
} from "./scouts/prompt-journal.ts";
import { hasRepoMemory, withRepoMemoryPointer } from "./memory.ts";
import type { LaunchTurnMarker } from "./launch-presentation.ts";
import { hasBin, resolveBinPath, run, type RunResult } from "./util/exec.ts";
import { sleep } from "./util/timers.ts";
import { prepareCodexLaunch, readCodexTerminalConfig } from "./harness/codex/launch.ts";
import { preparePiLaunch } from "./harness/pi/launch.ts";
import {
  checkPipelineCommissionReadiness,
  pipelineTaskLaunch,
  refreshPipelineCommission,
} from "./pipelines/index.ts";
import {
  bindPipelineCommissionAttempt,
  cancelPipelineCommission,
  createPipelineCommission,
  recordPipelineCommissionCancellationFailure,
} from "./pipelines/commissions.ts";
import { PIPELINE_PROVIDERS } from "./pipelines/providers.ts";
import {
  getTask as getDurableTask, reserveOperatorDispatch, confirmOperatorDispatch, pendingTerminalSubmissions, recordTaskRepoChanges,
  recordTerminalSubmission, taskWorkEpisodeForTask, updatePipelineCommissionRecovery, managedRemovalPendingAt,
} from "./db.ts";
import { taskHoldsLaunchResources, taskRepoRefs, repoChangeVerdict } from "@shared/task-repos.ts";
import type {
  PipelineEngineerLifecycle,
  PipelineEngineerRunSnapshot,
} from "./pipelines/types.ts";
import { pathAbsent, WorktreeManager } from "./worktrees/manager.ts";
import { claimWarningsBlock, type WorktreeClaimWarning } from "./worktrees/claim.ts";
import { taskOwner, taskOwnerKey } from "./worktrees/owners.ts";
import { taskClaimWarning, taskProvisioningView } from "./task-claims.ts";
import { LegacyTreehouseService } from "./worktrees/legacy-treehouse.ts";
import { isTourDemoTask } from "./achievements/exclusions.ts";
import { noteAchievementSignal } from "./achievements/signals.ts";

/** How long to wait for the dispatched agent's pane to be discovered before failing. */
const READY_TIMEOUT_MS = Number(envVar("DISPATCH_READY_MS") ?? 30000);
/**
 * Fallback settle time for a live agent that cannot prove readiness. Reached when the
 * hook wait times out or this launch cannot report hooks; an observed exit fails instead.
 * This is a guess about boot time, which is exactly why it is no longer the primary path.
 */
const SETTLE_MS = Number(envVar("DISPATCH_SETTLE_MS") ?? 2000);
/**
 * How long to wait for the agent's first hook - the real "I can read input" signal.
 * Generous: overshooting costs a few seconds on an uninstrumented agent, undershooting
 * costs the whole prompt.
 */
const HOOK_READY_MS = Number(envVar("DISPATCH_HOOK_READY_MS") ?? 20000);
/** How long to wait for the injected prompt to show up as `working` before retrying it. */
const ACCEPT_MS = Number(envVar("DISPATCH_ACCEPT_MS") ?? 15000);

/**
 * What ONE launch may be asked for, beyond what the Task itself says.
 *
 * Deliberately ephemeral and server-only: nothing here is persisted on the Task, because
 * these are properties of a launch attempt rather than of the work. A caller that needs a
 * relaunch to make the same request holds that request in its own durable state and asks
 * again - which is exactly what a restart-safe orchestrator has to do anyway, and what a
 * nullable column on `tasks` would have quietly pretended was unnecessary.
 *
 * MECHANISM ONLY. `baseSha` says "start this worktree at exactly this commit"; it does not
 * say why, and the Dispatcher never learns why. `missionMcp` says which of our own MCP
 * tools the launched session has to be able to call, as capabilities rather than as flags -
 * which flags that costs is each harness's answer (`mission-mcp.ts`).
 */
export interface TaskDispatchOptions {
  /** Set by the authenticated dashboard dispatch route. */
  operatorRequest?: boolean;
  /** A launch-time default model for an otherwise-unpinned backlog task. See `TaskManager.dispatch`. */
  defaultModel?: string | null;
  /** A full commit id in the task's `repoRoot` to provision the worktree at. */
  baseSha?: string;
  /** Mission MCP tools this launch requires. */
  missionMcp?: MissionMcpRequirement;
}

/**
 * The launch argv that starts a dispatched session already in its harness's autonomous
 * mode when "auto mode on dispatch" is on - `--permission-mode auto` for Claude - or no
 * args at all.
 *
 * Empty in three cases, each correct rather than a fallback: the setting is off; the
 * harness has no `onDispatch` mode to arm; or the harness has such a mode but no argv
 * renderer (`launchArgs: null`). Codex is the third case: the terminal path keeps its
 * posture in `prepareCodexLaunch`, while the embedded path receives the mode itself from
 * `dispatchPermissionMode` and applies it through app-server.
 *
 * This replaced the post-launch `setPermissionMode` walk on the dispatch path: the walk
 * read the mode off the pane footer, which a fresh session's folder-trust dialog hides,
 * so it silently left the session in its default mode. A flag needs no readable footer.
 */
export function dispatchPermissionMode(agent: AgentType): PermissionMode | null {
  if (!getHarnessesConfig().autoModeOnDispatch) return null;
  return harnessFor(agent).permissionModes?.onDispatch ?? null;
}

export function dispatchPermissionModeArgs(agent: AgentType): string[] {
  const mode = dispatchPermissionMode(agent);
  const spec = harnessFor(agent).permissionModes;
  // The extra `launchArgs` gate belongs to THIS renderer, not to the mode: a harness that
  // names an autonomous mode reachable only through its live TUI has a mode to arm and no
  // flag to arm it with, and the embedded runtime - which sets the mode through its own
  // control protocol rather than through argv - is not held back by that absence.
  if (!mode || !spec?.launchArgs) return [];
  return [...spec.launchArgs(mode)];
}

/**
 * The resolved facts a dispatch observation carries, or the honest blanks for an attempt that
 * failed before anything was resolved.
 *
 * A refusal in the preflight - no binary, no Mission tools, no pinned base - never reached a
 * model ladder, and reporting the harness default as though it had been chosen would put a
 * model in the "fails to launch" column for a failure that had nothing to do with it. `task`
 * is handed in only so the agent and kind are still reportable in that case; they are known
 * from the row itself and are not a resolution.
 */
function dispatchFacts(
  resolution: DispatchResolution | null,
  task?: Task,
): {
  agent: AgentType;
  runtime: SessionRuntime;
  taskKind: TaskKind;
  resolvedModel: string | null;
  resolvedEffort: ThinkingLevel | null;
  resolutionSource: DispatchResolution["source"];
  repoCount: number;
} {
  if (resolution) {
    return {
      agent: resolution.agent,
      runtime: resolution.runtime,
      taskKind: resolution.kind,
      resolvedModel: resolution.model,
      resolvedEffort: resolution.effort,
      resolutionSource: resolution.source,
      repoCount: resolution.repoCount,
    };
  }
  return {
    agent: task?.agent ?? "claude",
    runtime: "terminal",
    taskKind: task?.kind ?? "ship",
    resolvedModel: null,
    resolvedEffort: null,
    // Nothing resolved, which is a different answer from "the panel default was used".
    resolutionSource: "harness",
    repoCount: task ? 1 + task.extraRepos.length : 1,
  };
}

/** What one dispatch attempt resolved, frozen at the resolver's own boundary. */
interface DispatchResolution {
  agent: AgentType;
  runtime: SessionRuntime;
  kind: TaskKind;
  model: string | null;
  effort: ThinkingLevel | null;
  source: ReturnType<typeof resolveDispatchModelWithTier>["tier"];
  repoCount: number;
}

/**
 * Turns a task into a live agent: provision an isolated worktree, launch the agent through
 * its selected runtime, bind that exact live session, then deliver the task as turn one
 * through the harness's native launch or pane-input path.
 *
 * Every step patches the task through the registry so progress streams to the UI over SSE.
 * `dispatch` never throws. A resource-preflight or provisioning failure that leaves no
 * resources returns backlog-capable work with its reason; deterministic refusals and failures
 * after launch resources exist land in `failed` rather than crashing the daemon.
 */
export class Dispatcher {
  private readonly teardown: typeof teardownWorktree;
  /** Each task's current dispatch attempt; see `bindLaunch`. */
  private readonly dispatchAttempts = new Map<string, symbol>();
  private readonly worktrees: WorktreeManager;
  private readonly legacy: LegacyTreehouseService;

  constructor(
    private registry: Registry,
    teardown: typeof teardownWorktree | undefined = undefined,
    private deps: {
      inject?: typeof injectPrompt;
      sleep?: typeof sleep;
      /**
       * The owner of embedded sessions, when the daemon constructed one.
       *
       * Optional so the existing route-unit and dispatcher tests still build a Dispatcher
       * with a Registry and nothing else; a dispatch that RESOLVES to the SDK runtime with
       * no supervisor fails loudly rather than silently taking the terminal path, because
       * the operator asked for one thing and would have got another.
       */
      supervisor?: SdkSupervisor;
      /** How the launch reaches our own MCP server. Injected for the same reason. */
      missionMcpDescriptor?: typeof missionMcpDescriptor;
      readCodexTerminalConfig?: typeof readCodexTerminalConfig;
      /** Shared machine-install probe, supplied by the Pi extension phase. */
      piExtensionInstalled?: () => boolean | Promise<boolean>;
      /** Whether that server actually publishes the tools this launch declares. Injected so a test need not spawn one. */
      verifyMissionMcpTools?: typeof verifyMissionMcpTools;
      /** Publish the checkout-scoped scout bearer before its agent starts. */
      provisionScoutCredential?: typeof provisionScoutSubmissionCredential;
      /**
       * Which planning-skill invocations a plan task's contract may name.
       *
       * A seam only so a test can drive the refusal, and the launch-time resolver by
       * construction: this launch's conversation does not exist yet.
       */
      planSkills?: typeof planSkillsForAgent;
      /**
       * An agent setup task's launch recheck (`docs/repo-setup.md`). A seam so a test can drive
       * the previous-run lookup with a fake `gh`; production takes `repoSetupLaunchRecheck`.
       */
      repoSetupRecheck?: typeof repoSetupLaunchRecheck;
      /** Server-owned immutable graph check; kept injectable so this launch layer stays DB-free. */
      workflowEvidenceEnabled?: (task: Pick<Task, "kind" | "workflowId">) => boolean;
      /** What the task's workflow tells its session about `submit_work`, or null when it isn't used. */
      submitWorkText?: (task: Pick<Task, "workflowId" | "kind" | "planPolicy">) => string | null;
      /**
       * Fired once, when a task first acquires the session it will run on.
       *
       * The seam that lets a launch stop waiting for a model to name it. Dispatch reads
       * `task.title` to build the terminal home name, so naming used to gate the whole
       * launch behind the titling call - measured at 4.5-7.7s against the configured
       * provider, all of it in front of an agent that was otherwise ready to start. The
       * launch now takes the heuristic title and the LATE title renames the session
       * afterwards, which is the same operation `assign` already performs when it hands a
       * task to a running agent.
       *
       * It has to be a notification rather than a return value because the two facts
       * settle in either order: the model can answer before the session is discovered, or
       * long after it. Whoever finishes second does the rename; this is the half that
       * reports the session arriving.
       *
       * Deliberately fired from `patch`, which is the ONE place every runtime records its
       * session - the terminal path, the embedded path and the pipeline path all land
       * there. Hanging it off the three call sites instead would leave a runtime silently
       * un-renamed the day a fourth is added.
       */
      onSessionBound?: (taskId: string) => void;
      resolveRuntime?: typeof resolveDispatchRuntime;
      /** Exact terminal default for this harness, or null for Automatic. */
      resolveTerminalBackend?: typeof resolveDispatchTerminalBackend;
      /**
       * What the operator's standing instructions resolve to for these checkouts.
       *
       * A seam only so a focused test can drive composition and delivery without seeding a
       * settings document and a repository per case. Production always takes
       * `standingInstructionsForLaunch`.
       */
      standingInstructions?: typeof standingInstructionsForLaunch;
      /**
       * Task shaping's engine. A seam so a focused test can stand in a shaper run that
       * answers, rejects or never settles without configuring a shaper. Production always
       * takes `shapeTask`, and only calls it while the `task-shaping` flag is on.
       */
      shapeTask?: typeof shapeTask;
      /** A workflow's name, for a shaper's view of the after-work step. */
      workflowName?: (workflowId: string) => string | null;
      /** The platform's `ARG_MAX`. A seam so a test can stand at the combined limit. */
      argMax?: () => Promise<number | null>;
      /**
       * Whether the `headless-mode` flag is on, which gates repository task skills (spec 7.15).
       * A seam so a test can pick a side without writing a flag document.
       */
      headlessModeEnabled?: () => boolean;
      /**
       * The resident launch composer, asked once per resident task for its standing
       * instructions. Supplied by `ResidentManager`; a daemon without one refuses resident
       * launches instead of starting an agent with no role.
       */
      residentLaunch?: (
        task: Task,
        repository: StandingInstructionsDelivery,
        runtime: SessionRuntime,
      ) => StandingInstructionsDelivery;
      /**
       * A resident task's pinned MCP set (`SdkLaunchOptions.residentMcp`), from the same
       * composer, or null to keep the harness's native MCP behaviour.
       */
      residentMcp?: (task: Task) => ResidentMcpLaunch | null;
      /**
       * The resident profile a resident task launched from, recorded on its launch failure so
       * the failed tile can launch that profile again. Null when it cannot be named.
       */
      residentProfileId?: (task: Task) => string | null;
      /**
       * The Library's Persona reader, for a task that names a dispatch Persona. A task naming
       * one is refused when the reader is absent, rather than launched without its role.
       */
      persona?: PersonaLookup;
      /**
       * The call sign a task launching without one takes (`allocateCallSign`), or null to leave
       * it unnamed. Asked inside the synchronous claim below, so simultaneous launches each read
       * the names the ones before them took. Absent, no task is named.
       */
      assignCallSign?: (task: Task) => string | null;
      /**
       * Which commit each of the task's repositories is frozen at before provisioning.
       *
       * A seam only so a focused test can prove the ORDERING - that a base failure happens
       * in front of every lease and every spawn - without standing up a remote per case.
       * Production always takes `resolveTaskBases`.
       */
      resolveBases?: typeof resolveTaskBases;
      /** Provider-owned launch facts for a pipeline task. */
      pipelineLaunch?: typeof pipelineTaskLaunch;
      /**
       * Terminal-home launch seam, used by BOTH terminal arms - the ordinary agent launch
       * and the pipeline host.
       *
       * A focused test that needs to reach the delivery boundary has to stop short of the
       * real backend: `spawnUniquely` opens an actual tmux session on the machine running
       * the suite, which is a side effect a unit test has no business having and which
       * collides with itself on a second run. Left unset - which is every daemon - the real
       * launcher is used and nothing changes.
       */
      spawn?: typeof spawnUniquely;
      /** Terminal backends for exercising the ordinary agent launcher with a fixture pane. */
      homeDeps?: HomeDeps;
      /**
       * Closes a terminal home that a replaced dispatch attempt spawned. Injected by tests that
       * spawn through `spawn` above, whose homes no real backend could close. Unset, the real
       * `killHome` is used.
       */
      killHome?: typeof killHome;
      /** The daemon's singleton native allocator. Focused tests may inject an isolated one. */
      worktrees?: WorktreeManager;
      /** Release-only bridge for persisted historical Treehouse resources. */
      legacy?: LegacyTreehouseService;
    } = {},
  ) {
    this.worktrees = deps.worktrees ?? new WorktreeManager();
    // A dispatch waiting on a dependency claim says so on its task: "Installing dependencies",
    // with the step and how long it has run. Derived from the claim registry on every publish,
    // and re-sent as the claim starts a step or ends, so it rides the ordinary `task_upsert`.
    const worktrees = this.worktrees;
    registry.setTaskProvisioningSource((task) => taskProvisioningView(task, worktrees.runningTaskClaim(task.id)));
    worktrees.onClaimChange((claim) => {
      if (claim.owner.kind !== "task") return;
      const owner = taskOwner(claim.owner.key);
      if (owner) registry.refreshTaskProvisioning(owner.taskId);
    });
    this.legacy = deps.legacy ?? new LegacyTreehouseService();
    this.teardown = teardown ?? ((task, legacy, priority, _manager, beforeReturn, extensions) =>
      teardownWorktree(task, legacy ?? this.legacy, priority, this.worktrees, beforeReturn, extensions));
  }

  async dispatch(taskId: string, options: TaskDispatchOptions = {}): Promise<void> {
    using _admission = liveRun.track();
    const task = this.registry.getTask(taskId);
    if (!task) return;
    if (task.status === "backlog" && taskHoldsLaunchResources(task)) return;
    if (!liveRun.allowsStart()) {
      if (task.status === "dispatching") this.recordDeferredLaunch(task, task, task.error);
      return;
    }
    using worktreeUse = reserveWorktreeUse(taskRepoRefs(task).flatMap((ref) => ref.worktreePath ? [ref.worktreePath] : []));
    if (!worktreeUse) return;
    // This attempt's identity, for the shaping commit: a later dispatch of the same task
    // replaces it, and an attempt that is no longer current never writes the record.
    const attempt = Symbol(taskId);
    this.dispatchAttempts.set(taskId, attempt);
    const currentAttempt = () => this.dispatchAttempts.get(taskId) === attempt;
    // A replaced attempt may still be inside its shaping step, and it no longer raises or clears
    // the task's "Shaping context" mark (see `onShaping`), so this one starts from none.
    this.registry.setTaskShapingContext(taskId, false);
    // Only failures in the resource preflight/provisioning phase are safe ordinary backlog
    // retries. Earlier refusals describe a task or launch configuration that must change,
    // while anything after this phase may have crossed into an agent runtime.
    let backlogRecoveryEligible = false;
    let provisionedWorktrees = false;
    let pendingAgentStateHome: string | null = null;
    // Closes this attempt's own terminal home, once it has one. A replaced attempt calls it to
    // retire its worker without touching the task row, which belongs to its successor.
    let retireOwnHome: (() => Promise<void>) | null = null;
    let terminalSessionId: string | null = null;
    // The state home whose `turnOneOutcomePath` a Pi wrapper with a fallback writes, if any.
    let outcomeStateHome: string | null = null;
    // What this launch RESOLVED, frozen at the resolver's own boundary and carried to
    // whichever exit this attempt takes. Held out here rather than read back at the end,
    // because the interesting row is the one that never reaches a running agent - and by then
    // the locals that produced it are three scopes away. Null until resolution, which is how
    // a refusal BEFORE it (a missing binary, an unavailable tool bundle) stays distinguishable
    // from a launch that resolved a model and then failed.
    let resolution: DispatchResolution | null = null;
    // This launch's one work unit decision, made here where the launch begins and never again:
    // the agent's environment, the launch record the registry installs when the agent
    // appears, the shaping run and this attempt's `mission.dispatch` span (whatever its
    // outcome) all take this value, so a switch of the preview while this
    // launch is in flight cannot give them different answers. `TaskManager.dispatch` has
    // already given an older row its id, so its first dispatch decides with it.
    const workUnitId = launchWorkUnitId(task);
    // A terminal launch's hand-over to the registry, and whether the launch got as far as a
    // task running on its agent - the only outcome that confirms it (see the `finally`).
    let expectedWorkUnit: TerminalLaunchWorkUnit | null = null;
    let launchSucceeded = false;
    let uncertainTerminal: UnconfirmedDispatchError | undefined;
    let awaitingLateExit = false;
    let submitted: PendingTerminalLaunch | undefined;
    const beforeSubmit = (record: PendingTerminalLaunch) => {
      if (!currentAttempt()) throw new TerminalLaunchError("Terminal dispatch was superseded", false);
      recordTerminalSubmission(taskId, record);
      submitted = record;
    };
    const ownsLaunch = () => {
      liveRun.assertCanStart();
      return currentAttempt() && this.stillDispatching(taskId);
    };
    const spawnTerminal = (label: string, cwd: string, command: string, args: readonly string[], options?: {
      stateHome: string; backend: string | null; extraEnv: Record<string, string>;
      fallback: readonly string[] | null; named?: NamedAgentEnvironment;
    }) => {
      liveRun.assertCanStart();
      return (this.deps.spawn ?? spawnUniquely)(
        label, taskId.slice(0, 6), cwd, command, args,
        options?.stateHome, options?.backend, options?.extraEnv, options?.fallback, options?.named,
        this.deps.homeDeps, ownsLaunch, beforeSubmit,
      );
    };
    const recordHome = (home: SpawnedHome) => {
      this.patch(taskId, homeRecord(home));
      if (submitted) discardTerminalReceipt(submitted.receipt);
      submitted = undefined;
    };
    const closeObservation = () => {
      uncertainTerminal?.exitRecord.close();
      const receipt = submitted?.receipt ?? uncertainTerminal?.pendingTerminal.receipt;
      if (!receipt) return;
      const current = this.registry.getTask(taskId);
      if (current?.launchFailure?.pendingTerminal?.receipt === receipt) return;
      if (current?.status === "dispatching" && pendingTerminalSubmissions().get(taskId)?.receipt === receipt) return;
      discardTerminalReceipt(receipt);
    };
    noteDispatchStarted(taskId);
    // Shelved for later: a task that waited in the backlog and is now launched on an agent, by
    // anyone. Decided from the status this attempt started from (a task created and dispatched
    // in one request never sits in the backlog, and a retry of a failed launch is not a dispatch
    // from it), but announced only once a launch arm reports the task "launched": a launch that
    // fails or is superseded hands nothing to an agent and earns nothing.
    const fromBacklog = task.status === "backlog" && !isTourDemoTask(task);
    const noteLaunchedFromBacklog = () => {
      if (fromBacklog) noteAchievementSignal({ type: "achieved", key: "shelved-for-later" });
    };
    // A task dispatched without a call sign takes one now, in the same write that claims it, so
    // nothing can launch between the choice and the row that holds it. Kept by every later
    // attempt: the row already has it.
    const assignedCallSign = this.deps.assignCallSign?.(this.registry.getTask(taskId) ?? task) ?? null;
    // Clear any stale error from a prior failed attempt so a retry starts honest.
    this.patch(taskId, {
      ...(assignedCallSign ? { callSign: assignedCallSign } : {}),
      status: "dispatching",
      error: null,
      // A new attempt: whatever the last one failed of is no longer this task's state, and a
      // failure of this one writes its own record below.
      launchFailure: null,
      // A prior attempt's failed claims describe trees this attempt does not have.
      ...(task.claimWarnings?.length ? { claimWarnings: [] } : {}),
      dispatchedAt: task.dispatchedAt ?? Date.now(),
      // A retry must prove its new provider run instead of inheriting the prior attempt's
      // slug and completing against a projection it did not launch.
      ...(task.kind === "pipeline"
        ? { pipelineRun: null, pipelineWorkspacePath: null }
        : {}),
    });

    try {
      const inputProblem = taskPlanInputProblem(task) ?? (task.kind === "plan" && task.planPolicy?.storage === "local" ? localWorkflowProblem(task.workflowId) : null);
      if (inputProblem) throw new Error(inputProblem);
      // Before provisioning, so a Persona archived while the task waited costs no worktree.
      this.launchPersona(task);
      // Resolve and reserve before provisioning or binding any publication workflow.
      reserveTaskPlans(task);
      const origin = options.operatorRequest ? reserveOperatorDispatch(taskId) : null;
      const policy = origin ? operatorAnswerPolicy(task.intent, "typed") : null;
      const level = operatorAnswerLevel(task.intent, policy);
      // The request line rides only while a session voice could speak the answer.
      const markedOrigin = origin && operatorRequestsMarked() ? origin : null;
      const markPrompt = (prompt: string) => markedOrigin
        ? markOperatorRequest(prompt, markedOrigin, policy, level)
        : prompt;
      const confirmRequest = (sessionId: string, accepted: SdkLaunchReceipt["acceptedPromptFingerprint"]) => {
        if (!origin) return;
        const record = (fingerprint: string | null) => {
          if (!fingerprint) return;
          const session = this.registry.getSession(sessionId);
          const identity = session?.agentSessionId ? this.registry.operatorReplyIdentity(sessionId) : null;
          confirmOperatorDispatch(taskId, origin, sessionId, identity, policy, markedOrigin ? fingerprint : null, level);
        };
        // Pi can publish its session while the operator is answering a startup question.
        const failed = (error: unknown) => console.error("Could not confirm operator dispatch", error);
        if (accepted instanceof Promise) void accepted.then(record).catch(failed);
        else {
          try { record(accepted); } catch (error) { failed(error); }
        }
      };
      const scoped = capabilitiesFor(task.agent).interactiveDispatchOnly;
      if (task.kind !== "pipeline" || scoped) {
        const unavailable = dispatchHarnessUnavailable(task.agent, options.operatorRequest === true && plainInteractiveDispatch({
          kind: task.kind, repoRoot: task.repoRoot, extraCount: task.extraRepos.length,
          requiresLaunchOptions: Boolean(task.scheduleId || task.personaId || task.workflowId || task.advisorModel ||
            task.grillFirst || task.planInputs?.length || options.missionMcp || options.defaultModel),
        }));
        if (unavailable) throw new Error(unavailable);
      }
      if (task.kind === "pipeline") {
        await this.dispatchPipeline(taskId, task, workUnitId, markPrompt, confirmRequest, async (label, cwd, command, args) => {
          const home = await spawnTerminal(label, cwd, command, args);
          if (!currentAttempt()) {
            await this.retireSupersededHome(home);
            throw new TerminalLaunchError("Terminal dispatch was superseded", true);
          }
          recordHome(home);
        });
        // Symmetric with the failure arm below, which would otherwise be the ONLY pipeline
        // dispatch this facility ever recorded - and a launch-success rate computed from
        // failures alone is worse than no rate at all. Nothing is resolved on this path: the
        // Engineer host's model is Conductor's to choose, so `dispatchFacts` reports blanks
        // rather than inventing a ladder that never ran.
        observeDispatchFinished({
          taskId,
          workUnitId,
          ...dispatchFacts(null, task),
          outcome: "launched",
          sessionId: this.registry.getTask(taskId)?.sessionId ?? null,
        });
        noteLaunchedFromBacklog();
        return;
      }
      const workflowEvidence = this.deps.workflowEvidenceEnabled?.(task) ?? false;
      const submitWork = this.deps.submitWorkText?.(task) ?? null;
      // Read once per launch: the requirement, the prompt's guidance and the SDK pre-approval agree
      // even if the preview is toggled while this launch provisions.
      const editableIntent = featureEnabled(EDITABLE_INTENT_FLAG_ID);
      // A system resident's requirement is its own tool list alone (C2), last so nothing is added after it.
      const missionMcp = withSystemResidentTools(
        withOperatorInputTools(
          withGuidanceSetupTools(kindMissionMcpRequirement(task, options.missionMcp ?? null, workflowEvidence, editableIntent), task.id),
          capabilitiesFor(task.agent).missionTools?.mechanism,
          submitWork !== null || featureEnabled(WORKFLOWS_V2_FLAG_ID),
        ),
        task.kind === "resident" && isSystemResidentTask(task.id),
      );
      // Which runtime this launch takes, resolved ONCE and read twice: the guard below and
      // the fork further down. Resolved before provisioning so the guard can refuse before
      // any worktree exists. A toggle flipped mid-batch still reaches the next session.
      // A kind that fixes its runtime (a resident is always the Agent SDK) takes that answer;
      // every other kind asks the harness's configured runtime.
      // A voice practice agent is a scripted player on the Agent SDK runtime whatever Claude is
      // configured to run on, and needs no `claude` binary at all (`voice-practice/launch.ts`).
      const practice = isVoicePracticeTask(task);
      const runtime = practice ? "sdk" : taskKindForcedRuntime(task.kind)
        ?? (this.deps.resolveRuntime ?? resolveDispatchRuntime)(task.agent);
      const missionTools = capabilitiesFor(task.agent).missionTools;
      // oxlint-disable-next-line repository/agent-comparison -- Managed Pi is the only runtime that uses this launch path.
      const piManagedRuntime = task.agent === "pi" && runtime === "sdk";
      const configured = resolveAgentBin(task.agent);
      if (scoped && (runtime !== "sdk" || missionMcp || practice)) {
        throw new Error("Factory Droid requires its Agent SDK without additional launch tools.");
      }
      const agentBin = scoped ? (await connectFactoryDispatch()).executable
        : practice ? voicePracticeAgentPath() : await resolveBinPath(configured);
      // Installed extensions supply the input tools on both runtimes.
      const toolsAvailability = missionMcp || missionTools?.mechanism === "installed-extension"
        ? await missionToolsAvailability(task.agent, this.deps.piExtensionInstalled)
        : null;
      if (piManagedRuntime && !piManagedRuntimeReady({
        piCliInstalled: agentBin !== null,
        piExtensionInstalled: toolsAvailability?.available === true,
      })) {
        throw new Error(
          "Pi SDK requires an installed Pi CLI and a healthy Mission Control Pi extension. Open Settings > Setup, install both, and re-check.",
        );
      }
      // Together with binary resolution, before skill checks, base fetches and every
      // worktree acquisition. This also covers older backlog rows and caller-declared
      // requirements on ship tasks.
      if (toolsAvailability && !toolsAvailability.available) {
        throw new Error(toolsAvailability.reason ?? "Required Mission Control tools are unavailable.");
      }
      if (!agentBin) throw new Error(`agent binary "${configured}" not found on PATH`);

      // The branch and worktree take the git-safe slug.
      const slug = slugify(task.title);
      const shortId = taskShortId(taskId);

      // Resolved BEFORE anything is provisioned, so a caller that named a commit this
      // repository does not have costs nothing but an error - rather than a worktree, a
      // terminal home and an agent that has to be torn down again.
      const baseSha = taskHasRepository(task) && options.baseSha ? await verifyPinnedBase(task.repoRoot, options.baseSha) : null;

      // Resolve the backend only on the terminal arm. The exact choice is persisted with the
      // resulting home so a later settings edit cannot re-aim liveness or teardown at a
      // different backend.
      const terminalBackend = runtime === "terminal"
        ? (this.deps.resolveTerminalBackend ?? resolveDispatchTerminalBackend)(task.agent)
        : null;
      // The terminal home (which is what the card is named after) takes the human-readable
      // label, sanitized by the backend that will actually create it.
      const label = sessionLabel(task.title, terminalBackend);

      // A plan task's contract POINTS AT the two planning skills rather than restating them,
      // so their invocations have to be resolved before it can be composed - and a launch that
      // cannot resolve them cannot honour the contract at all. Resolved HERE, in front of the
      // worktree, for the same reason the pinned base above is: a refusal at this line costs
      // an error, and a refusal after provisioning costs a worktree, a terminal home and an
      // agent that has to be torn down again.
      //
      // Throwing is how this reports: `dispatch` never throws OUT, it lands the task in
      // `failed` with the reason on its card, which is the honest place for a refusal that
      // reached the launch. The doors an operator dispatches through refuse earlier and
      // synchronously (`planDispatchBlock`), so this is the backstop for a schedule, a task
      // source, and the window in which a toggle is flipped while a title is being derived.
      //
      // `skillInvocationForAgent`, never the watermark-aware resolver: the conversation this
      // is resolving for does not exist yet and will start after the current skill generation
      // by construction. See `skills/invoke.ts`.
      const planSkills = isPlanTask(task)
        ? (this.deps.planSkills ?? planSkillsForAgent)(task.agent)
        : null;
      if (planSkills && !planSkills.ok) throw new Error(planSkills.message);
      // Grill me first's skill, resolved in the same place and for the same reason: a launch
      // that cannot invoke it cannot run the interview its contract opens with.
      const grillFirstAction = taskGrillsFirst(task)
        ? grillAction((id) => this.registry.getSessionAction(id))
        : null;
      const grillFirst = grillFirstAction ? grillFirstForAgent(task.agent, grillFirstAction) : null;
      if (grillFirst && !grillFirst.ok) throw new Error(grillFirst.message);
      // An agent setup task asks again at every launch, in the same place and for the same
      // reason: its skill gate, another open setup task, an earlier run's open pull request or a
      // GitHub that cannot answer throws here, before any worktree, and lands the task in
      // `failed` with the reason on its card. Null for every other task.
      const repoSetup = await (this.deps.repoSetupRecheck ?? repoSetupLaunchRecheck)(task);
      // The skills turn one will tell the agent to run. Under session-scoped skills the checks
      // above could only ask the catalog; once the launch has prepared its skill folder,
      // `undeliveredSkillProblem` asks whether each one actually reaches the session.
      const requiredSkillIds = [
        ...(planSkills ? [PLAN_HTML_SKILL_ID, PLAN_PHASED_SKILL_ID] : []),
        ...(grillFirstAction ? [grillSkillId(grillFirstAction)] : []),
        ...(repoSetup ? [REPO_SETUP_SKILL_ID] : []),
      ];
      // `multiRepoDispatch`, enforced ONCE here for BOTH runtimes rather than per launch
      // path. A task that attaches repositories and cannot be given write access to them
      // must not start at all: the worktrees would be provisioned and the intent manifest
      // would tell the agent "You have write access to all of them", which would be false.
      //
      // Runtime-agnostic on purpose. The routes and `TaskManager.update` check the
      // capability before a multi-repo task can be stored, but `TaskManager.create` does not
      // - its contract is that the CALLER validated - so any future producer of one (an MCP
      // `create_task`, a schedule, an ensemble) would otherwise reach a launch that silently
      // rendered no flags. Enforced at the one place every dispatch passes through, the
      // invariant cannot be reintroduced by adding a door.
      //
      // Refused, never quietly downgraded to the other runtime: the operator chose it, and a
      // session that took the other one is not what they asked for (`dispatchEmbedded`
      // refuses a missing supervisor on the same grounds).
      const multiRepo =
        task.extraRepos.length > 0 ? capabilitiesFor(task.agent).multiRepoDispatch : null;
      if (task.extraRepos.length > 0) {
        const others = `${task.extraRepos.length === 1 ? "repo" : "repos"}`;
        if (!multiRepo) {
          throw new Error(
            `${task.agent} cannot be given write access to this task's other ${others} - ` +
              `dispatch it on a harness that can, or detach them`,
          );
        }
        if (runtime === "sdk" && !multiRepo.sdk) {
          throw new Error(
            `${task.agent}'s embedded driver cannot be given write access to this task's ` +
              `other ${others} - dispatch it on the terminal runtime, or detach them`,
          );
        }
      }

      // One worktree per attached repo, primary first. `provisionAll` is all-or-nothing:
      // a failure part-way through returns every tree it had already taken, provider-aware,
      // and rethrows - so a partial dispatch never leaves leased trees nothing will ever
      // tear down. On a single-repo task this is exactly one call with slot 0.
      //
      // Every repository's base is frozen HERE, in front of the loop, rather than inside
      // it: an unpinned task takes a freshly fetched remote-default commit instead of
      // whatever the main checkout's local HEAD happens to be, and a fetch that fails in
      // the third repository must not leave the first two leased. Placed after the cheap
      // refusals above so a dispatch that was going to be turned away for its runtime or
      // its harness capability does not pay for a network round trip first.
      let wt: DispatchWorkspace = { path: task.repoRoot, branch: null, provider: null, leaseId: null, baseSha: null };
      let extras: Task["extraRepos"] = [];
      let claimWarnings: Array<{ repoRoot: string; path: string; warning: WorktreeClaimWarning }> = [];
      if (taskHasRepository(task)) {
        backlogRecoveryEligible = true;
        const bases = await (this.deps.resolveBases ?? resolveTaskBases)(
          { primary: task.repoRoot, extras: task.extraRepos.map((entry) => entry.repoRoot) },
          baseSha,
        );
        liveRun.assertCanStart();
        ({ primary: wt, extras, claimWarnings } = await this.provisionAll(task, taskId, slug, shortId, bases));
        backlogRecoveryEligible = false;
        // Record every worktree BEFORE spawning, so a spawn failure can still tear them down.
        // The collection lands in the SAME patch so every durable native owner becomes visible
        // atomically before provisional allocator state settles.
        try {
          this.patch(taskId, {
            worktreePath: wt.path,
            branch: wt.branch,
            provider: wt.provider,
            worktreeLeaseId: wt.leaseId,
            baseSha: wt.baseSha,
            extraRepos: extras,
            // The trees were handed over even though a claim failed in them; the task card says
            // which, beside the note the agent's launch prompt carries.
            ...(claimWarnings.length > 0
              ? { claimWarnings: claimWarnings.map(({ repoRoot, warning }) => taskClaimWarning(repoRoot, warning)) }
              : {}),
          });
          provisionedWorktrees = true;
        } catch (recordError) {
          const paths = [wt.path, ...extras.flatMap((entry) => entry.worktreePath ?? [])];
          let reclaimed: readonly string[] = [];
          try {
            await this.teardown({
              taskId,
              repoRoot: task.repoRoot,
              worktreePath: wt.path,
              branch: wt.branch,
              provider: wt.provider,
              worktreeLeaseId: wt.leaseId,
              homeName: null,
              extraRepos: extras,
            });
            reclaimed = paths;
          } catch (cleanupError) {
            reclaimed = reclaimedFrom(cleanupError);
            console.error(
              `[mission-control] could not fully unwind task ${taskId} after its lease record failed: ` +
                (cleanupError instanceof Error ? cleanupError.message : String(cleanupError)),
            );
          }
          if (reclaimed.includes(wt.path) && wt.leaseId) {
            this.worktrees.settleDomainLease(wt.leaseId);
          }
          for (const entry of extras) {
            if (
              entry.worktreePath &&
              reclaimed.includes(entry.worktreePath) &&
              entry.worktreeLeaseId
            ) {
              this.worktrees.settleDomainLease(entry.worktreeLeaseId);
            }
          }
          throw recordError;
        }
        if (wt.leaseId) this.worktrees.settleDomainLease(wt.leaseId);
        for (const entry of extras) {
          if (entry.worktreeLeaseId) this.worktrees.settleDomainLease(entry.worktreeLeaseId);
        }
      }
      if (await this.abortIfSettled(taskId)) return;

      // The task as it now stands, since `task` is the snapshot taken before any of this
      // was provisioned. Both the manifest and the write-access grant describe worktrees,
      // so both have to read the provisioned shape rather than the backlog row.
      const provisioned: Task = {
        ...task,
        worktreePath: taskHasRepository(task) ? wt.path : null,
        branch: wt.branch,
        provider: wt.provider,
        worktreeLeaseId: wt.leaseId,
        baseSha: wt.baseSha,
        extraRepos: extras,
      };
      // The repo manifest is a PREFIX (context the agent needs before the request) and the
      // kind's contract is a SUFFIX (what "delivered" means once it has read it), so the
      // operator's own words are never buried and the ordering is the same on both delivery
      // seams. The operator's intent remains the exact prefix; server-owned authorization
      // and the narrower kind contract follow it in one deterministic order.
      // The operator's own standing instructions for these checkouts, resolved ONCE, here.
      //
      // A LAUNCH is the only occasion that resolves them: an assignment into a live session
      // replays this session's snapshot instead (see `tasks.ts`), because a running
      // process's system prompt cannot be rewritten and re-resolving would give
      // `claude · terminal` one mid-session semantic and `pi · terminal` another for the
      // same feature. A session keeps the standing instructions it launched with.
      //
      // Every attached repository contributes, in the manifest's order, because this
      // dispatch hands the agent write access to all of them - sending only the primary's
      // rules would be the same laundering `taskReposAllowlisted` refuses for consent.
      const repositoryStanding = await (this.deps.standingInstructions ?? standingInstructionsForLaunch)(
        taskHasRepository(task) ? [wt.path, ...extras.map((entry) => entry.worktreePath).filter((p): p is string => !!p)] : [],
        task.agent,
        runtime,
      );
      // The one resident call site: the composer appends the run's resident section after the
      // repository block. Asked by launch owner, never by harness id.
      const resident = TASK_KIND_BEHAVIOR[task.kind].launch === "resident";
      const standing = resident
        ? this.residentStanding(task, repositoryStanding, runtime)
        : this.personaStanding(task, repositoryStanding, runtime);
      const residentMcp = resident ? this.deps.residentMcp?.(task) ?? null : null;
      // EXACTLY ONE delivery. A pair with an out-of-band channel carries the block there and
      // is NOT also prefixed; a pair without one is prefixed and sends nothing out of band.
      // Both would have the agent read the same rule twice in its first turn, which for a
      // rule phrased as a prohibition invites reading the repetition as emphasis about
      // something the operator only said once. `standingInstructionsChannel` is the single
      // reading of which case this is, via the mechanism the composer already recorded.
      const standingPrefix = standing.mechanism === "prompt-prefix" ? standing.text : "";
      // A failed dependency claim leads, ahead of the manifest: it is context about the trees
      // themselves, and empty unless a claim actually failed, so every other launch is unchanged.
      const claimNote = claimWarningsBlock(claimWarnings);
      const planDiscovery = await taskPlanDiscovery(provisioned);
      const inputProblemAtDelivery = taskPlanInputProblem(provisioned);
      if (inputProblemAtDelivery) throw new Error(inputProblemAtDelivery);
      // Repository task skills (spec 7.15): resolved ONCE per launch, from each attached
      // worktree in manifest order, and only with the headless-mode flag on. Null leaves
      // turn one byte-identical to what it was before this existed.
      const repoSkillWorktrees = [
        { repoRoot: provisioned.repoRoot, worktreePath: wt.path },
        ...extras
          .filter((entry): entry is typeof entry & { worktreePath: string } => entry.worktreePath !== null)
          .map((entry) => ({ repoRoot: entry.repoRoot, worktreePath: entry.worktreePath })),
      ];
      const repoSkills =
        taskHasRepository(provisioned) && (this.deps.headlessModeEnabled ?? (() => featureEnabled(HEADLESS_MODE_FLAG_ID)))()
          ? resolveRepoTaskSkills(provisioned.kind, repoSkillWorktrees)
          : null;
      // Turn one up to and including the kind contract. The task context section, when this
      // launch is shaped, follows it through `withTaskContext` below, and the repository task
      // skills come last: kind contract, task context, repository task skill.
      const terminalGuidance = runtime === "terminal"
        ? await harnessFor(task.agent).terminalInputGuidance?.(standing)
        : null;
      const contractTurnOne = (standingBlock: string) =>
        claimNote +
        withTaskKindContract(provisioned, intentWithRepoManifest(provisioned, standingBlock, submitWork !== null), {
          planSkills: planSkills?.ok ? planSkills.commands : null,
          grillFirst: grillFirst?.ok ? grillFirst.delivery : null,
          repoSetupFirstStep: repoSetup?.firstStepBlock ?? null,
          workflowEvidence,
          submitWork,
          planDiscovery,
          editableIntent,
          // A stacked launch was just pinned to its prerequisite's open pull request, so the
          // base it names is that pull request's branch. `undefined`: no episode exists yet.
          stackInstruction: taskPullRequestInstruction(provisioned, undefined),
        }) + (terminalGuidance?.turnOneSuffix ?? "");
      // The whole turn one an unshaped launch sends, skills included: what the shaping budget
      // measures, and byte-identical to a launch from before shaping.
      const unshapedTurnOne = (standingBlock: string) => markPrompt(appendRepoTaskSkills(contractTurnOne(standingBlock), repoSkills));
      if (task.kind === "scout") {
        (this.deps.provisionScoutCredential ?? provisionScoutSubmissionCredential)(taskId, wt.path);
      }
      // The directories this session needs write access to beyond its cwd, and the argv
      // that grants them. Empty on every single-repo dispatch, which renders no flags at
      // all - so those command lines stay byte-identical.
      const extraDirs = extras
        .map((entry) => entry.worktreePath)
        .filter((p): p is string => p !== null);

      // Resolved here, not at task creation: a backlogged task launches on the defaults
      // in force NOW. Both CLIs spell the model flag `--model <id>`; effort syntax comes
      // from the harness registry. Null means let the harness's own configuration decide.
      //
      // `options.defaultModel` is Foreman's per-harness backlog model, ranked between the
      // task's own pin and the panel default - see `resolveDispatchModel` for the tiers and
      // for why it is passed here rather than written onto the task row.
      //
      // The kind tier sits below Foreman's launch-only model and above the per-harness
      // default in both resolvers, and the two calls are now ORDERED rather than merely
      // adjacent: a kind's effort is checked against the model THIS launch resolved, because
      // `levelsFor` narrows per model. Passing `task.model` here instead would ask the
      // question about a pin the task may not even carry.
      const resolvedModel = resolveDispatchModelWithTier(
        task.agent,
        task.model,
        options.defaultModel ?? null,
        task.kind,
      );
      const resolvedEffort = resolveDispatchEffort(task.agent, task.effort, task.kind, resolvedModel.model);
      const { model, effort } = normalizeHarnessModelSelection(task.agent, resolvedModel.model, resolvedEffort);
      const tier = resolvedModel.tier;
      // The advisor, rendered by the harness that declares it on BOTH arms below. Resolved
      // against the model THIS launch resolved, because Settings -> Harnesses chooses it per
      // model. Null renders nothing at all, so an Inherit launch is byte-identical to one
      // from before.
      const advisor = resolveDispatchAdvisor(task, model);
      resolution = {
        agent: task.agent,
        runtime,
        kind: task.kind,
        model,
        effort,
        source: tier,
        repoCount: taskHasRepository(task) ? 1 + task.extraRepos.length : 0,
      };
      // The terminal launch around turn one, prepared before shaping because a turn one that
      // travels as a launch argument shares the platform's limits with every other argument and
      // environment string of this exact launch. None of it depends on turn one, so moving it
      // above the composition changes no argv; the embedded arm prepares nothing here.
      const terminal = runtime === "sdk" ? null : await (async () => {
        const stateHome = createDisposableAgentStateHome();
        pendingAgentStateHome = stateHome;
        const effortArgs = effort ? (harnessFor(task.agent).effort?.launchArgs(effort) ?? []) : [];
        // `--settings` is single-valued and nothing else in this argv renders it, so the
        // advisor's flag-layer object can own the flag outright. Whoever adds a second
        // contributor merges into one JSON value here, the way `systemPromptAppendArgs` does.
        const advisorSpec = harnessFor(task.agent).advisor;
        const advisorArgs = advisor ? (advisorSpec?.launchArgs(advisor) ?? []) : [];
        const advisorEnv = { ...(advisor ? advisorSpec?.launchEnv(advisor) : {}), ...terminalGuidance?.env };
        // "Auto mode on dispatch" as a LAUNCH FLAG (`--permission-mode auto` for Claude),
        // not a post-launch Shift+Tab walk. The walk read the mode off the pane's footer,
        // which a fresh session's folder-trust dialog hides, so it gave up and the session
        // ran in its default mode. The flag sets the mode whether or not the footer is
        // readable, and is scoped to sessions WE launch by construction. Codex is reached by
        // its own launch builder below (widened sandbox), so this is empty for it; live TUI
        // control stays only for a human swapping an existing session's mode from the card.
        const modeArgs = dispatchPermissionModeArgs(task.agent);
        // The ask channel rides along on every dispatch: it takes Claude's built-in
        // `AskUserQuestion` away and hands the agent our `request_input` instead, so
        // a clarifying question arrives as structured arguments in the dashboard rather than
        // as a menu we read off the child's screen. Scoped to dispatch for the same reason
        // `modeArgs` is - we only reconfigure agents WE launched, never one the operator
        // started and we merely discovered. It returns nothing rather than half its flags on
        // ANY failure - a missing bundle, an unwritable state dir - and says why, and the
        // launch is then refused below with that reason; see `askChannelContribution`.
        // oxlint-disable-next-line repository/agent-comparison -- This dispatch adapter assembles Codex launch instructions.
        const codexLaunch = task.agent === "codex"
          ? await prepareCodexLaunch(
              getHarnessesConfig().autoModeOnDispatch,
              missionMcp,
              wt.path,
              stateHome,
              { executable: agentBin, read: this.deps.readCodexTerminalConfig ?? readCodexTerminalConfig },
            )
          : { args: [] as string[], instrumented: true, missionMcp: false };
        // This session's private skill folder, owned by this launch's state home so it lives
        // exactly as long as the agent (`skills/session-bundle.ts`). Nothing at all unless the
        // `session-scoped-skills` preview is on and the harness declares `sessionSkills`.
        // Prepared before the harness launches below, so one that carries it in a private home
        // (`directory`, `home-overlay`) builds that home with it.
        const sessionSkills = prepareSessionSkills(task.agent, "terminal", { kind: "launch-home", path: stateHome }, {
          // The same forwarding decision `terminalLaunchEnvironment` makes for this launch.
          trustTarget: await sessionSkillsTrustTarget(task.agent, "terminal", { forwardsAgentEnvironment: !resident }),
        });
        const undeliveredSkills = undeliveredSkillProblem(task.agent, sessionSkills, requiredSkillIds);
        if (undeliveredSkills) throw new Error(undeliveredSkills);
        const launchEnv = { ...advisorEnv };
        const askChannel = await askChannelContribution(task.agent, missionMcp, wt.path, stateHome);
        // Refuse incomplete ask-channel setup before the session can start.
        if (askChannel.unavailable) throw new Error(askChannel.unavailable);
        // Claude: ONE `--append-system-prompt`, carrying every contributor to it. The flag is
        // single-valued and repeating it is last-wins with no warning, so a second flag beside
        // this one would silently discard whichever came first - see `systemPromptAppendArgs`.
        //
        // The ask channel's redirect keeps its all-or-nothing tie to the MCP flags: an agent
        // with `AskUserQuestion` removed and no replacement is worse than one with the
        // built-in intact, and a launch that needs the channel and cannot have it was refused
        // just above. The standing instruction does NOT acquire that tie, so it still ships for
        // an agent the ask channel does not apply to.
        const askArgs = [
          ...askChannel.args,
          ...systemPromptAppendArgs([
            askChannel.redirect,
            standing.mechanism === "claude-append-system-prompt" ? standing.text : null,
          ]),
        ];
        // Rendered by the harness that has to honour it, from a capability measured against a
        // real installation - Claude's `--add-dir`, Codex's writable-roots override. Read off
        // the spec the guard above already resolved rather than re-asking with a `?.` that
        // would render NO flags for a harness without one: that is precisely the silent drop
        // the guard exists to turn into a refusal, and asking twice is how the two answers
        // drift apart.
        const extraDirArgs =
          extraDirs.length > 0 && multiRepo?.kind === "flags" ? multiRepo.launchArgs(extraDirs) : [];
        const sessionSkillArgs = sessionSkills.args;
        // A harness delivering through its own private home (Codex's `CODEX_HOME`) is handed it
        // here, on the same channel as every other launch-scoped variable.
        return { stateHome, advisorEnv: { ...launchEnv, ...sessionSkills.env }, codexLaunch, askChannel, leadingArgs: [
          ...(model ? ["--model", model] : []),
          ...effortArgs,
          ...advisorArgs,
          ...modeArgs,
          ...askArgs,
          ...extraDirArgs,
          ...sessionSkillArgs,
          ...codexLaunch.args,
          ...(terminalGuidance?.args ?? []),
        ] };
      })();
      // Read once for this launch, so the step and everything it decides agree on it.
      const shapingOn = featureEnabled("task-shaping");
      // An embedded session's id, minted here only when this launch is shaped, so the step
      // carries exactly the trace context its agent is launched with (`supervisor.start`
      // derives it from this id). With shaping off the supervisor mints it, as it always has.
      const sdkSessionId = runtime === "sdk" && shapingOn ? newSdkSessionId() : null;
      // Pi's memory pointer, read once: the budget below and the launch message after shaping
      // must prefix the same text, even if the checkout gains an index while shapers run.
      // oxlint-disable-next-line repository/agent-comparison -- Pi needs an explicit repository memory pointer.
      const piHasMemory = task.agent === "pi" && hasRepoMemory(wt.path);
      // Task shaping, the one awaited call before turn one is built. With the flag off it does
      // nothing at all, and with no shaper that applies it adds nothing, so either launch is
      // byte-identical to one from before shaping. It never throws and never blocks the launch.
      const shaping = await this.shapeTurnOne(taskId, provisioned, runtime, standing, standingPrefix, unshapedTurnOne, {
        agentBin, sdkSessionId, terminal, worktreePath: wt.path, enabled: shapingOn, piHasMemory, terminalBackend,
        currentAttempt, workUnitId,
        // D14 must use the same resolution as turn one, even if skill files change afterward.
        repositoryTaskSkillWorktrees: repoSkills?.contributingWorktreePaths ?? [],
      });
      // A cancel and a redispatch while shapers ran put the task back in `dispatching`, but under
      // a later attempt that owns it now: this one launches nothing and tears nothing down.
      if (!currentAttempt()) {
        cleanupDisposableAgentStateHome(pendingAgentStateHome ?? undefined);
        pendingAgentStateHome = null;
        return;
      }
      if (await this.abortIfSettled(taskId)) {
        cleanupDisposableAgentStateHome(pendingAgentStateHome ?? undefined);
        pendingAgentStateHome = null;
        return;
      }
      const composeTurnOne = (standingBlock: string) =>
        markPrompt(appendRepoTaskSkills(withTaskContext(contractTurnOne(standingBlock), shaping.section), repoSkills));
      const intent = composeTurnOne(standingPrefix);
      // The SAME turn one with the block in the SAME slot, for an out-of-band pair whose
      // channel turns out to be unusable once the driver is already talking to its subprocess.
      //
      // Composed here rather than by the supervisor or the adapter because this is the only
      // place that can: the ordering the operator's text belongs to - manifest, then rules,
      // then request - is produced BY `intentWithRepoManifest`, not by wrapping a finished
      // prompt, and wrapping one would put the rules above the manifest that names the
      // checkouts they are about. Empty unless there is an out-of-band delivery to fall back
      // FROM: `standingPrefix` is non-empty exactly when the block is already inside `intent`.
      const standingFallbackTurnOne =
        !standingPrefix && standing.text ? composeTurnOne(standing.text) : "";
      // The launch intent, recorded BEFORE anything is spawned on either arm. The session
      // appears - and is announced - before this function gets control back, so an intent
      // recorded afterwards would always lose that race and every app-owned launch would be
      // reported as a session somebody else started.
      noteDispatchLaunch(taskId, wt.path, { model, effort });
      // The fork. `runtime` was resolved before provisioning (see the multi-repo guard up
      // there) but nothing between here and there depends on it: provisioning a worktree is
      // not a runtime question, and everything above this line is identical on both paths.
      // After the SDK return, EVERYTHING below is terminal-branch-only: the argv and
      // ask-channel redirect, terminal home, `waitForLaunchedSessionAtCwd`, `awaitReady`, and
      // `deliverIntent` exist because pane launch and delivery cannot be acknowledged.
      if (runtime === "sdk") {
        const embeddedSession = await this.dispatchEmbedded(
          taskId,
          task,
          wt,
          model,
          effort,
          advisor,
          missionMcp,
          intent,
          extraDirs,
          standing,
          standingFallbackTurnOne,
          residentMcp,
          repoSkills?.record ?? null,
          // Only a launch a shaper actually ran for shares the pre-minted id: those shapers were
          // handed its trace context, so the agent must start under the same one. When no
          // shaper applied, nothing saw that id, and the supervisor mints its own exactly as an
          // unshaped launch always has.
          shaping.summary ? sdkSessionId : null,
          currentAttempt,
          workUnitId,
          // Bind the task to the launched session. Its accepted prompt fingerprint confirms
          // delivery, which can still be pending while Pi waits for a startup answer.
          (session) => {
            this.bindLaunch(taskId, attempt, shaping, session.id);
            confirmRequest(session.id, session.acceptedPromptFingerprint);
          },
          requiredSkillIds,
        );
        // A later attempt took the task while this driver started: `dispatchEmbedded` stopped
        // the worker, and nothing of this attempt is recorded or reported as a launch.
        if (!currentAttempt() || embeddedSession === null) return;
        observeDispatchFinished({
          taskId,
          workUnitId,
          ...dispatchFacts(resolution),
          outcome: "launched",
          sessionId: this.registry.getTask(taskId)?.sessionId ?? null,
        });
        noteLaunchedFromBacklog();
        return;
      }
      const { stateHome, advisorEnv, codexLaunch, askChannel, leadingArgs } = terminal!;
      // Pi is the one harness with no file channel: Claude and Codex load the worktree's
      // root doc themselves, and the committed `.agents/memory` reference line rides in
      // on it, but Pi's only channel is turn one. So the pointer is composed INTO the
      // intent here, at the call site, rather than in `preparePiLaunch` - that function
      // is pure argv construction and turn one is not always a dispatch. The pointer is
      // added only when the worktree actually carries an index, and it lands in front of
      // the task, which also means `preparePiLaunch`'s leading `-`/`@` guard sees the
      // pointer's first character; an intent that opens with either one is then
      // unambiguously positional anyway, mid-string.
      //
      // Pi is terminal-only today (`HARNESS_CAPABILITIES.pi.runtimes`), so this is its one
      // launch seam. Whoever gives it an SDK runtime composes the same pointer into turn
      // one on the embedded path, which returns above this line.
      // Held in its own binding because two different things need it: `preparePiLaunch`
      // needs it to build the argv, and the launch marker needs to fingerprint the exact
      // text that argv carries. Recomposing it at the second site is how the two answers
      // drift apart.
      // oxlint-disable-next-line repository/agent-comparison -- Pi consumes memory through the launch prompt.
      const piText = task.agent === "pi" ? withRepoMemoryPointer(wt.path, intent, piHasMemory) : null;
      const piLaunch = piText !== null
        ? preparePiLaunch(piText)
        : { args: [] as string[], sessionId: null };
      const agentArgs = [
        ...leadingArgs,
        ...piLaunch.args,
      ];
      // A shaped Pi turn one travels in the launch argument, and how much room it has is decided
      // by the pane's environment at exec, which the budget above could only estimate. The
      // wrapper checks it there and falls back to this: the same launch, the same conversation
      // id, the original turn one.
      const piUnshapedText = piText !== null && shaping.section
        ? withRepoMemoryPointer(wt.path, unshapedTurnOne(standingPrefix), piHasMemory)
        : null;
      const piFallbackArgs = piUnshapedText !== null && piLaunch.sessionId
        ? [...leadingArgs, ...preparePiLaunch(piUnshapedText, piLaunch.sessionId).args]
        : null;
      if (piFallbackArgs) outcomeStateHome = stateHome;
      // A launch registration is reported by the builders that actually produced it.
      // A machine install rides no argv: reuse the pre-worktree probe's answer.
      const missionMcpRegistered = missionTools?.mechanism === "mcp-client"
        ? codexLaunch.missionMcp || askChannel.missionMcp
        : toolsAvailability?.available === true;
      if (missionMcp && !missionMcpRegistered) {
        throw new Error(
          `the launch could not carry the required Mission MCP tools ` +
            `${missionMcp.tools.join(", ")} (is the MCP bundle built? run: npm run build), so this ${task.agent} ` +
            `session could not use them`,
        );
      }
      // …and that the registration points at a server which actually PUBLISHES them.
      //
      // The check above proves the argv carries a registration; it cannot prove what is inside
      // the file that registration names, and those are different questions with the same
      // silent failure. The daemon runs from source under `tsx watch` while handing the agent
      // a build artifact that only `npm run build` refreshes, so the bundle drifts behind
      // source by design - observed live, with `submit_scout_artifacts` missing from a bundle
      // six days older than the source that introduced it. The scout that lands on it is told
      // to call a tool it has not been given, and its task can never reach `done`.
      //
      // One real `initialize` + `tools/list` against that exact bundle, cached per build, so
      // the cost is one handshake per daemon rather than one per dispatch. Refusing here is
      // the same trade the guard above already makes and for the same reason: a loud failure
      // with the worktree torn down for a clean retry beats an agent that works to completion
      // and then discovers it has nowhere to put the result.
      if (missionMcp) {
        const published = await (this.deps.verifyMissionMcpTools ?? verifyMissionMcpTools)(
          missionMcp.tools,
        );
        if (!published.ok) {
          throw new Error(
            `this ${task.agent} session requires the Mission MCP tools ` +
              `${missionMcp.tools.join(", ")}, but ${published.reason}`,
          );
        }
      }

      // Pi's launch marker goes down BEFORE the process starts, and under the FINAL key.
      //
      // Pi is the one harness whose turn one travels in the argv, so by the time anything can
      // observe the conversation the prompt has already been written - there is no delivery
      // seam later to record against. Recording after discovery instead would leave the
      // ordering resting on two unstated accidents: that `locatePiTranscript` refuses a
      // session with no `agentSessionId`, and that the bind and the write sit in one
      // synchronous block. Either could be undone by an unrelated change - discovery learning
      // to read `--session-id` off the argv is the obvious one, since the id is right there -
      // and the symptom would be a first frame carrying the whole launch contract, which SSE
      // never re-decorates afterwards.
      //
      // `preparePiLaunch` has already minted the native conversation id, so this needs no
      // provisional key and no later move: it is written under the key the session will hold
      // once `bindLaunchedAgentSession` runs.
      const named = await terminalLaunchEnvironment(stateHome, resident);
      if (!ownsLaunch()) {
        cleanupDisposableAgentStateHome(stateHome);
        pendingAgentStateHome = null;
        if (currentAttempt()) await this.abortIfSettled(taskId);
        return;
      }
      const piMarker = piLaunch.sessionId && piText !== null
        ? this.recordLaunchPresentationForKey(piLaunch.sessionId, piText, task.intent)
        : null;
      let home: SpawnedHome;
      try {
        // Handed over immediately before the spawn, keyed by this launch's own state home -
        // the one its wrapper runs from. The agent is discovered, and announced, before this
        // function gets control back, and the registry installs the launch record when it
        // first sees the agent beneath THIS wrapper. Settled when the launch ends below.
        expectedWorkUnit = expectTerminalLaunchWorkUnit(stateHome, workUnitId, null, named?.missing, named?.unread, extraDirs);
        // The real spawner owns cleanup even if the backend cannot confirm its outcome.
        if (!this.deps.spawn) pendingAgentStateHome = null;
        home = await spawnTerminal(label, wt.path, agentBin, agentArgs, {
          stateHome, backend: terminalBackend, extraEnv: { ...advisorEnv, ...workUnitEnv(workUnitId) },
          fallback: piFallbackArgs, named,
        });
        // The terminal cleanup wrapper now owns this home until its agent command exits.
        // An injected spawn seam starts no wrapper, so its disposable fixture can go now -
        // unless it ran the real wrapper and says so, which then owns the home as it would.
        if (this.deps.spawn && home.launchStateHome !== stateHome) cleanupDisposableAgentStateHome(stateHome);
        pendingAgentStateHome = null;
      } catch (err) {
        // Nothing was launched, so the marker describes a turn that will never be written.
        this.registry.discardLaunchTurn(piMarker);
        throw err;
      }
      retireOwnHome = () => this.retireSupersededHome(home);
      // From here every checkpoint also asks whether a cancel and a redispatch replaced this
      // attempt while it waited, and if so retires its worker before it can bind the task.
      const settled = async () => {
        if (!currentAttempt()) {
          await retireOwnHome?.();
          return true;
        }
        return this.abortIfSettled(taskId);
      };
      if (!currentAttempt()) {
        await retireOwnHome();
        return;
      }
      recordHome(home);
      if (await settled()) return;

      // Only the worker this spawn started: matched by the terminal resource or launch wrapper
      // the spawn returned, never by the checkout alone, which a cancelled attempt's worker can
      // still share while it waits to be retired. A home that names neither cannot tell its own
      // worker from that one, so it binds nothing and its terminal is left standing.
      if (!spawnHasLaunchIdentity(home)) {
        throw new Error("the terminal launch returned no terminal or launch process to find its agent by; terminal preserved");
      }
      // Each session whose most recent identity check threw, so a timeout can name a failure that
      // still stands instead of blaming the agent. A later check that completes clears it.
      const checkFailures = new Map<string, string>();
      let discovered = await this.registry.waitForLaunchedSessionAtCwd(wt.path, home, READY_TIMEOUT_MS, {
        onCheckSettled: (sessionId, error) => {
          if (error === null) checkFailures.delete(sessionId);
          else checkFailures.set(sessionId, error instanceof Error ? error.message : String(error));
        },
      });
      if (!discovered) {
        // Only a session still live in this checkout: one that left took its failure with it.
        const standing = [...checkFailures].find(([sessionId]) => {
          const session = this.registry.getSession(sessionId);
          return session !== undefined && session.state !== "exited" && session.cwd === wt.path;
        })?.[1];
        throw new Error(standing
          ? `agent session was never matched to this launch: checking a worker's launch identity failed (${standing})`
          : "agent session never appeared (the launch may have exited immediately)");
      }
      if (await settled()) return;
      if (home.terminalResourceId?.startsWith("emulator:")) {
        const adopted = await this.registry.adoptTerminalLaunch(taskId, home, discovered);
        if (!adopted) {
          throw new Error("could not verify the launched terminal's agent process; terminal preserved");
        }
        if (adopted.newlyBound) this.notifySessionBound(taskId);
        discovered = this.requireLiveSession(adopted.session.id);
        if (await settled()) return;
      }
      if (!this.registry.getTask(taskId)?.terminalResourceId) {
        this.patch(taskId, { terminalResourceId: innermostTerminalResourceId(discovered) });
      }
      // Mission Control launched this session, so Foreman is invited by construction -
      // recorded the moment discovery confirms the spawn through the registry, which owns
      // session-key rotation. The row lands under whatever key the
      // session holds right now (almost always the synthetic id - hooks have not fired
      // yet) and the registry's rotation move carries it to the agent-session key when
      // the binding arrives. The embedded branch above needs no row: an SDK session is
      // invited by its runtime. A kind that launches uninvited
      // (`TASK_KIND_BEHAVIOR[kind].foremanInvite`) writes no row, so its session resolves
      // to null like a discovered one until the operator invites Foreman.
      if (TASK_KIND_BEHAVIOR[task.kind].foremanInvite) {
        this.registry.setForemanInvite(discovered.id, "dispatch");
      }
      if (await settled()) return;

      // Discovery only proves the process exists. Hooked agents prove they can READ before
      // we type; launch-prompt agents such as Pi only need to survive the settle window.
      const ready = await this.awaitReady(
        wt.path,
        discovered,
        codexLaunch.instrumented,
      );
      // Before anything reads or writes the task's terminal fields: a replacement that took the
      // task during the wait owns them.
      if (await settled()) return;
      const session = piLaunch.sessionId
        ? this.registry.bindLaunchedAgentSession(ready.session.id, task.agent, piLaunch.sessionId)
        : ready.session;
      if (!session) throw new Error("agent session changed before its launch identity was recorded");
      terminalSessionId = session.id;
      // Pi's launch marker was recorded before the spawn, under this exact key. Nothing to do
      // here - see the note at that call site for why the ordering is not deferred to now.

      // The standing-instruction record on the terminal arm, under the key the session holds now. For
      // Claude that is usually still the synthetic id - the hooks bind moments later - and
      // the registry's rotation move carries the row to the native key, and to every key a
      // later `/clear` rotates to. Pi has already bound its pre-minted conversation id
      // above, so it records under that.
      this.registry.recordStandingInstructions(session.id, standing, repoSkills?.record ?? null);
      const { instrumented } = ready;
      const readyResourceId = innermostTerminalResourceId(session);
      if (readyResourceId && !this.registry.getTask(taskId)?.terminalResourceId) {
        this.patch(taskId, { terminalResourceId: readyResourceId });
      }
      if (await settled()) return;

      // The permission mode is already set: it rode in on the launch argv (`modeArgs`),
      // so the task runs in it from the first prompt with no post-launch keystrokes to
      // race the process exiting or a launch-time dialog to read it off. Re-read the
      // session at the send boundary so a lingered exited snapshot cannot lend its pane.
      const deliverySession = this.requireLiveSession(session.id);
      // Freeze the scout's title and transcript boundary here, after every preflight has
      // passed and before the prompt crosses into the runtime - the last instant at which
      // "what the agent had already been told" is still measurable. Pi anchors at `launch`
      // because its turn one travelled in the argv below, so the whole file is this
      // episode's; everything else anchors at the transcript's current size.
      const boundary = freezeScoutPromptBoundary(
        this.registry,
        provisioned,
        deliverySession.id,
        piLaunch.sessionId ? "launch" : "current",
      );
      // Pi received turn one through its positional launch message. That native path calls
      // `session.prompt()` only after the TUI is initialized, so injecting it here would run
      // the task twice. Other terminal harnesses still need the pane delivery below.
      if (!piLaunch.sessionId) {
        // Recorded BEFORE the paste, for the same reason the scout boundary above is: this
        // is the last instant at which "what the agent is about to be told" is still a fact
        // rather than a guess, and a marker written after an acknowledged delivery would
        // race the transcript poller that has already read the turn.
        const launchMarker = this.recordLaunchPresentation(
          deliverySession.id,
          intent,
          task.intent,
        );
        try {
          const problem = taskPlanInputProblem(provisioned);
          if (problem) throw new Error(problem);
          await this.deliverIntent(deliverySession.id, intent, wt.path, instrumented, provisioned);
        } catch (err) {
          // A boundary with no delivery behind it claims the agent saw a task it never
          // received, and a later capture would anchor into a conversation that never
          // started. Discard it before the failure propagates. The launch marker is
          // discarded on the same terms and for the same reason: it would tell the dashboard
          // to project a turn nothing ever wrote, and the next real human message under that
          // key is what it would be compared against.
          discardScoutPromptBoundary(boundary);
          this.registry.discardLaunchTurn(launchMarker);
          throw err;
        }
      }
      // Turn one has been handed to the worker: pasted and acknowledged, or for Pi carried by
      // the launch itself. Only now does this launch's shaping record replace the last one -
      // saying what actually launched. A Pi wrapper with a fallback wrote which turn one it ran.
      // Only `shaped` is a delivery and only `original` a confirmed fallback, whose turn one the
      // launch presentation then names; with no readable receipt neither is claimed.
      let delivered = shaping;
      const outcome = piFallbackArgs ? readTurnOneOutcome(stateHome) : "shaped";
      if (outcome === "original") {
        delivered = launchFellBack(shaping);
        this.recordLaunchPresentationForKey(piLaunch.sessionId!, piUnshapedText!, task.intent);
      } else if (outcome !== "shaped") {
        delivered = launchUnconfirmed(shaping);
      }
      if (await settled()) return;
      // First set for a dispatched task: `Task.sessionId` means "currently executing on"
      // and nothing more. Provenance lives in the work-episode bindings used by
      // `bindTaskToWorkEpisode` and `mergedPrFor`. Written with this launch's shaping record
      // and delivery id, in one transaction (`bindLaunch`).
      this.bindLaunch(taskId, attempt, delivered, deliverySession.id);
      launchSucceeded = true;
      this.registry.bindTaskToWorkEpisode(taskId, deliverySession.id);
      const acceptedPrompt = outcome === "shaped" ? piText ?? intent : outcome === "original" ? piUnshapedText : null;
      if (origin && acceptedPrompt) confirmRequest(deliverySession.id, injectionFingerprint(acceptedPrompt));
      observeDispatchFinished({
        taskId,
        workUnitId,
        ...dispatchFacts(resolution),
        outcome: "launched",
        sessionId: deliverySession.id,
      });
      noteLaunchedFromBacklog();
    } catch (err) {
      if (err instanceof UnconfirmedDispatchError) uncertainTerminal = err;
      const drainCleanupFailure = err instanceof TerminalLaunchDrainCleanupError ? err : null;
      if (drainCleanupFailure) {
        retireOwnHome = () => this.retireSupersededHome(drainCleanupFailure.home, drainCleanupFailure.cleanupError);
      }
      cleanupDisposableAgentStateHome(pendingAgentStateHome ?? undefined);
      pendingAgentStateHome = null;
      // A replaced attempt's failure is its own: the task row, its status and its resources
      // belong to the successor, so this one only retires the worker it started.
      if (!currentAttempt()) {
        await retireOwnHome?.();
        return;
      }
      let cur = this.registry.getTask(taskId);
      if (!cur) {
        if (drainCleanupFailure) await retireOwnHome?.();
        return;
      }
      if (drainCleanupFailure) {
        recordHome(drainCleanupFailure.home);
        cur = this.registry.getTask(taskId)!;
      }
      // A cancel/complete that settled the task in flight owns its terminal state
      // (and outcome) - don't overwrite it to `failed`. Only a cancel tears down;
      // a mid-flight complete keeps its worktree (Mark done must not discard work),
      // leaving it as a reclaimable done-with-worktree task.
      if (cur.status !== "dispatching") {
        // The operator settled this task underneath the launch. Not a failure of the
        // dispatch, and reporting it as one would make every cancel look like a broken
        // launch on the only chart that answers "do dispatches work".
        observeDispatchFinished({
          taskId,
          workUnitId,
          ...dispatchFacts(resolution, task),
          outcome: "superseded",
        });
        if (cur.status === "cancelled") {
          await this.teardownTaskResources(taskId, cur, cur.error);
        }
        return;
      }
      if (err instanceof LiveRunDraining) {
        // Keep a recorded workspace whose close failed, or a terminal that accepted operator
        // work while dispatch waited, along with its checkout.
        const ownsAttempt = () => currentAttempt() && this.stillDispatching(taskId);
        const preservesTerminal = () => {
          if (drainCleanupFailure) return true;
          const terminal = terminalSessionId ? this.registry.getSession(terminalSessionId) : undefined;
          return terminal?.state === "working" || terminal?.workCycle?.active === true
            || (terminal?.workCycle?.generation ?? 0) > 0;
        };
        const returned = !preservesTerminal() && (task.kind === "pipeline" || await this.teardownTaskResources(
          taskId, cur, cur.error, ownsAttempt, undefined, {
            deleteFallbackBranch: provisionedWorktrees,
            beforeHomeClose: () => ownsAttempt() && !preservesTerminal(),
          },
        ));
        const latest = this.registry.getTask(taskId);
        if (currentAttempt() && latest?.status === "dispatching") {
          const keepsHome = preservesTerminal();
          const error = drainCleanupFailure?.cleanupError ?? (returned || keepsHome ? task.error : latest.error);
          this.recordDeferredLaunch(task, latest, error, keepsHome);
        }
        observeDispatchFinished({ taskId, workUnitId, ...dispatchFacts(resolution, task), outcome: "superseded" });
        return;
      }
      observeDispatchFinished({
        taskId,
        workUnitId,
        ...dispatchFacts(resolution, task),
        outcome: "failed",
      });
      const message = err instanceof Error ? err.message : String(err);
      // Read off `cur` before any branch below tears its resources down, so the record names
      // the phase this attempt actually reached.
      const launchFailure = this.launchFailureFor(cur);
      // This catch also returns resource-free failures to Backlog. Record them before that
      // early return: the task card alone cannot correlate a failed attempt with daemon load.
      console.error(`[dispatch] ${JSON.stringify({
        event: "dispatch_failed",
        timestamp: new Date(launchFailure.at).toISOString(),
        taskId,
        phase: launchFailure.phase,
        repoRoot: err instanceof DispatchBaseError ? err.repoRoot : cur.repoRoot,
        error: message,
        ...(err instanceof DispatchBaseError ? { git: err.git } : {}),
      })}`);
      // The same resource proof startup reconciliation uses, restricted to the base-freeze
      // and all-or-nothing worktree phase. A fetch or provisioning failure can leave no
      // hidden agent or checkout, so put backlog-capable work back where the operator is
      // already watching and carry the exact failure reason onto its card. Deterministic
      // launch refusals before this phase remain failed so an unchanged retry is not
      // presented as ordinary work; failures after it retain the conservative cleanup path.
      if (backlogRecoveryEligible && dispatchHasNoProvisionedResources(cur)) {
        const returnsToBacklog = taskAllowsBacklog(cur);
        this.patch(taskId, {
          status: returnsToBacklog ? "backlog" : "failed",
          error: message,
          launchFailure,
          sessionId: null,
          ...(returnsToBacklog ? { dispatchedAt: null } : {}),
        });
        return;
      }
      // If the terminal home still exists (e.g. discovery was merely slow, or only
      // the prompt send failed), do NOT destroy its work: keep the home + worktree
      // and fail the task with guidance. Only when no home remains do we tear the
      // (empty) tree down for a clean retry. A retained home does not prove that the
      // agent process itself survived.
      //
      // Three answers, not two. `null` is "no installed backend could tell us", and it must
      // land on the KEEP side with the `true` case rather than on the reclaim side with
      // `false`: erring towards keeping costs one Reclaim click, erring the other way runs
      // `git worktree remove --force` over a checkout an agent is working in.
      // An embedded session has no home to ask after, and the supervisor always knows: it
      // either holds the handle or has a row saying what became of it. Asked FIRST because
      // a `homeName`-less task would otherwise read as "no home was ever spawned" - true,
      // and the wrong reason - and reclaim a worktree an embedded agent is working in.
      const embedded = this.deps.supervisor?.taskLiveness(taskId) ?? null;
      // A timeout before a backend returns its name gives us no identity to check. Its
      // delayed pane still needs the checkout even though no home record was confirmed.
      const unconfirmedSpawn = err instanceof TerminalLaunchError && err.outcomeUnknown;
      const alive = embedded ?? (cur.homeName
        ? await homeAlive(cur.homeName, configuredTerminalDeps, cur.homeBackend ?? null, cur.terminalResourceId)
        : unconfirmedSpawn ? null : false);
      if (alive !== false) {
        const pendingTerminal = alive === null && !cur.homeName && err instanceof UnconfirmedDispatchError
          ? err.pendingTerminal : undefined;
        this.patch(taskId, {
          status: "failed",
          // Its agent and worktree are kept, so this failure is answered by opening or
          // cancelling it - never by a retry that would reclaim them.
          launchFailure: { ...launchFailure, sessionKept: true, pendingTerminal },
          error:
            alive === true
              ? embedded === true
                ? task.kind === "pipeline"
                  ? `${message} - its managed session was kept; Focus or Cancel it`
                  : `${message} - its session and worktree were kept; open or Cancel it`
                : `${message} - its terminal home and worktree were kept; Focus or Cancel it`
              : message + UNKNOWN_TERMINAL_GUIDANCE,
        });
        if (alive === null && !cur.homeName && err instanceof UnconfirmedDispatchError) {
          const ownsFailure = () => {
            const latest = this.registry.getTask(taskId);
            return currentAttempt() && latest?.status === "failed" && !latest.homeName && !latest.sessionId
              && latest.worktreePath === cur.worktreePath && latest.launchFailure?.at === launchFailure.at
              && (latest.launchFailure.sessionKept || latest.launchFailure.terminalInactive === true);
          };
          const reclaim = async () => {
            if (!ownsFailure()) return;
            const failure = this.registry.getTask(taskId)!.launchFailure!;
            this.patch(taskId, { error: message, launchFailure: { ...failure, sessionKept: false, terminalInactive: true, pendingTerminal: undefined } });
            const checkCheckout = (path: string) => inactiveTerminalCheckoutBlocker(path,
              taskRepoRefs(cur).find((ref) => ref.worktreePath === path)?.provider);
            await this.teardownTaskResources(taskId, cur, message, ownsFailure, checkCheckout);
          };
          if (err.exitRecord.confirmed()) {
            await reclaim();
          } else if (ownsFailure()) {
            // Dispatch has already reported the backend timeout. Neither the launch deadline
            // nor a surviving wrapper's eventual exit may hold the caller here.
            awaitingLateExit = true;
            void err.unstarted.then(async (unstarted) => {
              if (ownsFailure() && (unstarted || await err.exitRecord.waitForExit(ownsFailure))) await reclaim();
            }).catch((error) => {
              console.warn(`[dispatch] could not reconcile late terminal exit for task ${taskId}:`, error);
            }).finally(() => {
              closeObservation();
              if (currentAttempt()) this.dispatchAttempts.delete(taskId);
            });
          }
        }
      } else {
        this.patch(taskId, {
          status: "failed",
          error: message,
          launchFailure,
          sessionId: null,
        });
        await this.teardownTaskResources(taskId, cur, message);
      }
    } finally {
      // The terminal launch's verdict on its work unit hand-over. Every exit short of the task
      // running on its agent - a failure, or a task settled underneath the launch - is
      // "failed", never "not-started": a failed dispatch keeps its terminal, so its agent may
      // be running with the variable, and its record must outlive the failure for as long as
      // that agent does. A no-op for an embedded launch.
      settleTerminalLaunchWorkUnit(expectedWorkUnit, launchSucceeded ? "succeeded" : "failed");
      if (!awaitingLateExit) {
        closeObservation();
        if (currentAttempt()) this.dispatchAttempts.delete(taskId);
      }
      // A Pi wrapper's answer outlives its state home on purpose; this attempt is done with it.
      // Best-effort: the worker is already launched, and restart recovery reclaims a leftover file.
      if (outcomeStateHome) {
        try {
          rmSync(turnOneOutcomePath(outcomeStateHome), { force: true });
        } catch (error) {
          console.warn(`[shaping] could not remove task ${taskId}'s launch outcome file:`, error);
        }
      }
    }
  }

  /**
   * Launch Conductor's Engineer host, leaving provider worktree creation to the engine.
   *
   * `workUnitId` is the launch's one decision. The managed host is an agent this supervisor
   * starts, so it carries the id and gets a launch record. The terminal host is Conductor's own
   * CLI, not an agent: the agents it starts are its engine's, discovered rather than launched by
   * Mission Control, so no launch record could follow them - and a variable they inherited from
   * the host would tag their MCP calls with a work unit their sessions never emit. It therefore
   * carries none (and inherits none: `agentSubprocessEnv` and the wrapper remove it).
   */
  private async dispatchPipeline(taskId: string, task: Task, workUnitId: string | null,
    markPrompt: (prompt: string) => string,
    confirmRequest: (sessionId: string, accepted: SdkLaunchReceipt["acceptedPromptFingerprint"]) => void,
    launchTerminal: (label: string, cwd: string, command: string, args: readonly string[]) => Promise<void>): Promise<void> {
    if (task.extraRepos.length > 0) {
      throw new Error("a pipeline task owns one enabled conductor repository; detach the other repos");
    }
    if (task.workflowId !== null) {
      throw new Error("a pipeline task cannot hand off to an after-work Workflow");
    }
    const discovery = await taskPlanDiscovery(task);
    const pipelineIntent = `${task.intent}\n\n${discovery}`;
    // The managed host takes a dispatch Persona on its own channel below, and the Persona is kept
    // out of the idea: Engineer specifies whatever the idea says, so a Persona inside it would
    // become part of the work rather than instructions for the host.
    const persona = this.launchPersona(task);
    let engineerRunId: string | null = null;
    let engineerCommissionId: string | null = null;
    let engineerLifecycle: PipelineEngineerLifecycle | null = null;
    let engineerRecoveryAttempt: number | null = null;
    let engineerProviderBound = false;
    let engineerCreateOutcomeUnknown = false;
    let engineerRunNewlyCreated = false;
    let engineerHostStarted = false;
    try {
      const launch = await (this.deps.pipelineLaunch ?? pipelineTaskLaunch)(
        task.repoRoot,
        pipelineIntent,
      );
      if (!launch.ok) throw new Error(launch.error);

      if ("provider" in launch) {
      const provider = PIPELINE_PROVIDERS[launch.provider];
      const lifecycle = provider.engineerLifecycle;
      if (!lifecycle) {
        throw new Error("the pipeline provider lost Engineer lifecycle support before launch");
      }
      const engineerCapabilities = launch.capabilities ?? { supported: true };
      let commission = task.pipelineCommissionId
        ? this.registry.pipelineCommission(task.pipelineCommissionId)
        : null;
      if (task.pipelineCommissionId && !commission) {
        throw new Error("the task names a Pipeline commission that could not be restored");
      }
      if (!commission) {
        commission = createPipelineCommission({
          taskId,
          provider: launch.provider,
          repoRoot: task.repoRoot,
          capabilities: engineerCapabilities,
        });
        this.patch(taskId, { pipelineCommissionId: commission.id, pipelineRun: null });
        this.registry.upsertPipelineCommission(commission);
      } else {
        const active = commission.attempts.find(
          (attempt) => attempt.attempt === commission!.activeAttempt,
        );
        if (active && ["failed", "cancelled"].includes(active.state)) {
          throw new Error("Retry Engineer is not available until Pipeline recovery is enabled");
        } else if (active?.state === "settled" || commission.lifecycle === "awaiting_spec_merge") {
          throw new Error("the Pipeline specification is already awaiting merge and cannot restart Engineer");
        }
      }

      const attempt = commission.attempts.find(
        (candidate) => candidate.attempt === commission!.activeAttempt,
      );
      if (!attempt) throw new Error("the Pipeline commission has no active Engineer attempt");
      const commissionId = commission.id;
      if (commission.recovery?.attempt === attempt.attempt) {
        engineerCommissionId = commissionId;
        engineerRecoveryAttempt = attempt.attempt;
        engineerLifecycle = lifecycle;
      }
      let reserved: PipelineEngineerRunSnapshot | null = null;
      let reservationBound = false;
      this.registry.beginPipelineEngineerReservation(taskId);
      try {
        if (attempt.engineerRunId) {
          // A daemon restart can leave the retry provider-bound but without a live host.
          // Rehydrate that exact reservation instead of trusting provider-side create
          // idempotency to avoid minting another run for the same Mission Control attempt.
          engineerRunId = attempt.engineerRunId;
          engineerProviderBound = true;
          const inspected = await lifecycle.inspectCorrelation({
            repoRoot: task.repoRoot,
            correlationId: commission.correlationId,
          });
          if (!inspected.ok) {
            throw new Error(`could not inspect the bound provider Engineer run: ${inspected.error}`);
          }
          reserved = inspected.value.find(
            (candidate) => candidate.engineerRunId === attempt.engineerRunId,
          ) ?? null;
          if (!reserved) {
            throw new Error(
              `the bound provider Engineer run ${attempt.engineerRunId} is no longer available`,
            );
          }
        } else {
          liveRun.assertCanStart();
          const created = await lifecycle.create({
            repoRoot: task.repoRoot,
            idea: task.intent,
            correlationId: commission.correlationId,
            attemptKey: attempt.launchKey,
            ...(engineerCapabilities.ownedAttempts
              ? { integrationOwner: commission.id }
              : {}),
          });
          if (created.ok) {
            reserved = created.value;
            engineerRunNewlyCreated = true;
          } else {
            // Creation is idempotent. Inspecting the exact correlation closes the response-lost
            // case without minting another run or another launch key.
            const inspected = await lifecycle.inspectCorrelation({
              repoRoot: task.repoRoot,
              correlationId: commission.correlationId,
            });
            reserved = inspected.ok
              ? (inspected.value.find((candidate) => candidate.attemptKey === attempt.launchKey) ?? null)
              : null;
            if (!reserved) {
              engineerCreateOutcomeUnknown = created.outcomeUnknown ||
                (!inspected.ok && inspected.outcomeUnknown);
              throw new Error(`could not reserve the provider Engineer run: ${created.error}`);
            }
          }
        }
        const reservedRun = reserved;
        if (!reservedRun) throw new Error("the provider did not return an Engineer run");
        engineerRunId = reservedRun.engineerRunId;
        engineerCommissionId = commissionId;
        engineerLifecycle = lifecycle;
        engineerRecoveryAttempt = commission.recovery?.attempt === attempt.attempt
          ? attempt.attempt
          : null;
        const mismatchedIdentity = [
          reservedRun.correlationId !== commission.correlationId ? "correlationId" : null,
          reservedRun.repoRoot !== task.repoRoot ? "repoRoot" : null,
          reservedRun.attemptKey !== attempt.launchKey ? "attemptKey" : null,
          reservedRun.attempt !== attempt.attempt ? "attempt" : null,
          reservedRun.previousEngineerRunId !== attempt.previousEngineerRunId
            ? "previousEngineerRunId"
            : null,
          engineerCapabilities.ownedAttempts && reservedRun.integrationOwner !== commission.id
            ? "integrationOwner"
            : null,
        ].filter((field): field is string => field !== null);
        if (mismatchedIdentity.length > 0) {
          if (engineerRunNewlyCreated) {
            const stopped = await lifecycle.cancel({
              engineerRunId: reservedRun.engineerRunId,
              reason: "Mission Control rejected the created Engineer run identity",
            });
            if (!stopped.ok) {
              engineerCreateOutcomeUnknown = true;
              throw new Error(
                `provider Engineer run identity does not match the commission: ${mismatchedIdentity.join(", ")}; ` +
                `created run ${reservedRun.engineerRunId} could not be cancelled: ${stopped.error}`,
              );
            }
            if (engineerRecoveryAttempt === null) {
              engineerRunId = null;
              engineerCommissionId = null;
              engineerLifecycle = null;
            }
          }
          throw new Error(
            `provider Engineer run identity does not match the commission: ${mismatchedIdentity.join(", ")}`,
          );
        }
        // From here onward the provider accepted this exact run. Set cleanup and retry
        // context before any durable write so a later persistence failure cannot make the
        // reservation look unbound and permit a duplicate create.
        engineerProviderBound = true;
        commission = bindPipelineCommissionAttempt({
          commissionId: commission.id,
          attempt: attempt.attempt,
          engineerRunId: reservedRun.engineerRunId,
          providerAttempt: reservedRun.attempt,
          attemptKey: reservedRun.attemptKey,
          previousEngineerRunId: reservedRun.previousEngineerRunId,
          integrationOwner: reservedRun.integrationOwner,
          readinessRequired: reservedRun.readinessRequired,
        });
        this.registry.upsertPipelineCommission(commission);
        if (engineerRecoveryAttempt !== null) {
          const recovering = updatePipelineCommissionRecovery({
            commissionId,
            attempt: engineerRecoveryAttempt,
            state: "provider_bound",
            error: null,
          });
          if (recovering) this.registry.upsertPipelineCommission(recovering);
        }
        reservationBound = true;

        // Consume the provider's current durable history before acting on any later snapshot.
        // This keeps a readiness revision from advancing the cursor past run-created ownership
        // evidence when create returned an already-existing idempotent reservation.
        await refreshPipelineCommission(this.registry, commission);
        commission = this.registry.pipelineCommission(commission.id) ?? commission;

        if (engineerCapabilities.readiness) {
          const projectedAttempt = commission.attempts.find(
            (candidate) => candidate.attempt === commission!.activeAttempt,
          );
          if (
            !projectedAttempt ||
            projectedAttempt.providerRevision < reservedRun.eventRevision
          ) {
            throw new Error("the provider Engineer reservation history is not available");
          }
          const checked = await checkPipelineCommissionReadiness(
            this.registry,
            commission,
            lifecycle,
          );
          if (!checked.ok) throw new Error(checked.error);
          commission = checked.commission;
          const readiness = commission.readiness!;
          if (!readiness?.permitted) {
            if (engineerRecoveryAttempt !== null) {
              const blocked = updatePipelineCommissionRecovery({
                commissionId,
                attempt: engineerRecoveryAttempt,
                state: "readiness_blocked",
                error: readiness?.summary ?? "the provider did not permit Engineer host launch",
              });
              if (blocked) this.registry.upsertPipelineCommission(blocked);
            }
            this.patch(taskId, {
              status: "running",
              sessionId: null,
              error: readiness?.summary ?? "the provider did not permit Engineer host launch",
            });
            return;
          }
        }

        // A cancellation requested before the provider returned an id must use the same
        // fail-closed path as a cancellation requested one tick later. Publish the id, then
        // hold host launch until TaskManager reports whether the provider actually stopped.
        if (this.registry.settlePipelineEngineerReservation(taskId, true)) {
          await this.registry.waitForPipelineEngineerReservationCancellation(taskId);
          if (await this.abortIfSettled(taskId)) return;
        }

        const currentCommission = this.registry.pipelineCommission(commission.id);
        if (
          !this.stillDispatching(taskId) ||
          currentCommission?.lifecycle === "cancelled"
        ) {
          // A non-cancellation terminal transition can still win after reservation. Retain
          // the exact provider identity and stop it before any Mission Control host starts.
          const retainCancellationFailure = (reason: string): void => {
            try {
              const failed = recordPipelineCommissionCancellationFailure({
                commissionId,
                engineerRunId: reservedRun.engineerRunId,
                reason,
              });
              this.registry.upsertPipelineCommission(failed);
            } catch (error) {
              console.error(
                `[pipelines] could not retain cancellation failure for Engineer run ${reservedRun.engineerRunId}: ${
                  error instanceof Error ? error.message : String(error)
                }`,
              );
            }
          };
          try {
            const stopped = await lifecycle.cancel({
              engineerRunId: reservedRun.engineerRunId,
              reason: "Pipeline task settled in Mission Control before Engineer host launch",
            });
            if (!stopped.ok) {
              retainCancellationFailure(stopped.error);
              console.error(
                `[pipelines] could not cancel reserved Engineer run ${reservedRun.engineerRunId}: ${stopped.error}`,
              );
            }
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            retainCancellationFailure(message);
            console.error(
              `[pipelines] could not cancel reserved Engineer run ${reservedRun.engineerRunId}: ${message}`,
            );
          }
          await this.abortIfSettled(taskId);
          return;
        }
      } finally {
        if (!reservationBound) {
          this.registry.settlePipelineEngineerReservation(taskId, false);
        }
      }
    } else {
      const runKey = pipelineRunKeyOf(launch.pipelineRun);
      const owner = this.registry.listTasks().find(
        (candidate) =>
          candidate.id !== taskId &&
          candidate.kind === "pipeline" &&
          isActiveTask(candidate.status) &&
          candidate.pipelineRun !== null &&
          pipelineRunKeyOf(candidate.pipelineRun) === runKey,
      );
      if (owner) {
        throw new Error(
          `pipeline run "${launch.pipelineRun.slug}" is already owned by active task ${owner.id}`,
        );
      }
      this.patch(taskId, { pipelineRun: launch.pipelineRun });
    }

    if (launch.launchRuntime === "agent-sdk") {
      if (!supportsManagedPipelineHost(task.agent)) {
        throw new Error(
          `agent "${task.agent}" cannot host this managed Pipeline; choose an agent with Agent SDK support, a typed engineer skill invocation, and an MCP client`,
        );
      }
      const engineerCommand = skillCommand(task.agent, PIPELINE_ENGINEER_SKILL);
      if (engineerCommand === null) {
        throw new Error(
          `agent "${task.agent}" has no typed engineer skill invocation; choose a supported Pipeline agent`,
        );
      }
      const supervisor = this.deps.supervisor;
      if (!supervisor) {
        throw new Error("this build has no session supervisor, so it cannot launch Conductor through Agent SDK");
      }
      const sessionId = newSdkSessionId();
      const callerCredential = newPipelineCallerCredential();
      const stateHome = createDisposableAgentStateHome();
      let mcp: MissionMcpDescriptor;
      try {
        const descriptor = missionMcpDescriptorForPipelineTask(
          await (this.deps.missionMcpDescriptor ?? missionMcpDescriptor)(
            launch.cwd,
            stateHome,
          ),
          callerCredential,
          stateHome,
        );
        if (!descriptor) {
          throw new Error(
            "managed Pipeline dispatch requires Mission Control's MCP server - rebuild with: npm run build",
          );
        }
        const published = await (this.deps.verifyMissionMcpTools ?? verifyMissionMcpTools)(
          "provider" in launch
            ? [...OPERATOR_INPUT_TOOLS, "report_pipeline_workspace"]
            : [...OPERATOR_INPUT_TOOLS, "adopt_pipeline_run", "report_pipeline_workspace"],
          descriptor,
        );
        if (!published.ok) {
          throw new Error(
            `managed Pipeline dispatch requires operator input and Pipeline reporting tools, but ${published.reason}`,
          );
        }
        mcp = descriptor;
      } catch (error) {
        cleanupDisposableAgentStateHome(stateHome);
        throw error;
      }
      // Held in its own binding for the same reason `piText` is: turn one now has a second
      // reader, and the launch marker has to fingerprint the exact string the driver was
      // given. Recomposing it at the second site is how the two answers drift apart.
      const engineerPrompt = "provider" in launch
        ? `${engineerCommand} ${pipelineIntent}\n\n` +
          `[Pipeline Engineer lifecycle context: the provider reserved Engineer run ${engineerRunId}. ` +
          `Pass that exact id as --engineer-run-id when creating the authoring worktree. ` +
          `After Engineer creates or enters that worktree, call report_pipeline_workspace with ` +
          `its absolute path before editing files there.]`
        : `${engineerCommand} ${pipelineIntent}\n\n` +
          `[Mission Control launch context: the reserved Pipeline run is ${launch.pipelineRun.slug}. ` +
          `If Engineer resumes a different existing run, call adopt_pipeline_run with that run's ` +
          `slug before continuing. No call is needed when Engineer creates the reserved run. ` +
          `After Engineer creates or enters its authoring worktree, call report_pipeline_workspace ` +
          `with that absolute path before editing files there.]`;
      // A dispatch Persona reaches the Engineer host on its own out-of-band channel, exactly as
      // it reaches an ordinary SDK dispatch. The host's turn one opens with the skill
      // invocation, so a pair that has to carry the section in prose carries it AFTER the
      // invocation rather than in front of it, where it would stop the skill from running.
      const personaStanding = pipelineHostStanding(persona, task.agent, "agent-sdk");
      const personaInTurn = personaStanding.mechanism === "prompt-prefix";
      const hostPrompt = markPrompt(personaInTurn ? `${engineerPrompt}\n\n${personaStanding.text}` : engineerPrompt);
      let session: Session & SdkLaunchReceipt;
      let supervisorOwnsLaunch = false;
      try {
        if ("provider" in launch) {
          while (true) {
            const cancellation = this.registry.claimPipelineEngineerHostLaunch(taskId);
            if (!cancellation) break;
            await cancellation;
            if (await this.abortIfSettled(taskId)) {
              cleanupDisposableAgentStateHome(stateHome);
              return;
            }
          }
          liveRun.assertCanStart();
          if (engineerCommissionId && engineerRecoveryAttempt !== null) {
            const launching = updatePipelineCommissionRecovery({
              commissionId: engineerCommissionId,
              attempt: engineerRecoveryAttempt,
              state: "launching_host",
              error: null,
            });
            if (launching) this.registry.upsertPipelineCommission(launching);
          }
        }
        // Persist the exact host identity before launch. The driver can invoke MCP before
        // `start` returns, so assigning it afterward would create a valid-tool race window.
        this.patch(taskId, { sessionId });
        this.registry.registerManagedPipelineCaller(taskId, sessionId, launch.cwd, callerCredential);
        liveRun.assertCanStart();
        this.registry.beginManagedPipelineLaunch(taskId, sessionId, launch.cwd);
        const problem = taskPlanInputProblem(task);
        if (problem) throw new Error(problem);
        const startInput: Parameters<typeof supervisor.start>[0] = {
          sessionId,
          workUnitId,
          agent: task.agent,
          name: task.title.trim() || launch.cwd,
          cwd: launch.cwd,
          prompt: hostPrompt,
          acceptedGoalPrompt: task.intent,
          // A pipeline task on this arm launches a directly streamable agent conversation, so
          // it has the same launch turn to present as an ordinary embedded dispatch. The
          // terminal arm below launches the Conductor host instead - not an agent conversation,
          // no transcript turn, nothing to classify.
          launchPresentation: { prompt: hostPrompt, displayText: task.intent },
          model: null,
          effort: null,
          advisorModel: null,
          permissionMode: dispatchPermissionMode(task.agent),
          mcp,
          ...(personaStanding.text
            ? {
              standingInstructions: {
                delivery: personaStanding,
                fallbackPrompt: personaInTurn ? "" : markPrompt(`${engineerPrompt}\n\n${personaStanding.text}`),
              },
            }
            : {}),
          extraDirs: [],
          taskId,
          gitBranch: null,
          gitRoot: launch.cwd,
          repoRoot: launch.cwd,
        };
        // Once the handshake is invoked, the supervisor owns any runtime it may
        // have adopted even if the reply fails. Pre-launch setup still owns this home.
        supervisorOwnsLaunch = true;
        session = await supervisor.start(startInput);
        engineerHostStarted = true;
      } catch (error) {
        this.registry.endManagedPipelineCaller(taskId, sessionId, callerCredential);
        if (!supervisorOwnsLaunch || error instanceof LiveRunDraining) {
          try {
            cleanupDisposableAgentStateHome(stateHome);
          } catch (cleanupError) {
            console.warn(`[dispatch] ${taskId}: could not clean up refused Pipeline launch state:`, cleanupError);
          }
        }
        const current = this.registry.getTask(taskId);
        // This preallocated ID never became a registered session. A concurrent
        // completion owns every settlement field, but not this failed launch's
        // phantom host attribution. Restore the prior owner only while the task
        // still names the ID allocated by this attempt.
        if (current?.sessionId === sessionId) {
          this.patch(taskId, { sessionId: task.sessionId });
        }
        throw error;
      } finally {
        this.registry.endManagedPipelineLaunch(taskId, sessionId);
      }
      if (await this.abortIfSettled(taskId)) {
        // Cancel can land while the SDK driver is starting, before the managed host is
        // registered or `start` returns. The returned session is still this launch's
        // responsibility and must not leak.
        await supervisor.stop(session.id).catch(() => {});
        engineerHostStarted = false;
        const settled = this.registry.getTask(taskId);
        if (settled?.sessionId === session.id) this.patch(taskId, { sessionId: null });
        return;
      }
      this.patch(taskId, {
        status: "running",
        sessionId: session.id,
        homeName: null,
        homeBackend: null,
        terminalResourceId: null,
      });
      // Cover both driver-binding orders, as ordinary embedded dispatch does. A bound
      // session is linked now; a later `bound` event sees Task.sessionId and links then.
      this.registry.bindTaskToWorkEpisode(taskId, session.id);
      confirmRequest(session.id, session.acceptedPromptFingerprint);
      if (engineerCommissionId && engineerRecoveryAttempt !== null) {
        const complete = updatePipelineCommissionRecovery({
          commissionId: engineerCommissionId,
          attempt: engineerRecoveryAttempt,
          state: "complete",
          error: null,
        });
        if (complete) this.registry.upsertPipelineCommission(complete);
      }
      return;
    }

    // oxlint-disable-next-line repository/agent-comparison -- This dispatch path validates Claude advisor mode.
    if (task.agent !== "claude") {
      throw new Error(
        "Terminal Pipeline launches are Claude-only; choose Claude or switch the Pipelines launch runtime to Agent SDK",
      );
    }
    // The Terminal host is Conductor's own CLI, whose only input is the idea Engineer specifies.
    // It has no channel for host instructions, so a Persona is refused here rather than dropped
    // or written into the work being specified.
    if (persona) {
      throw new Error(
        "a Terminal Pipeline host cannot receive a Persona; switch Settings → Conductor → Launch runtime to Managed Agent SDK, or choose No Persona under Advanced",
      );
    }

    const label = sessionLabel(task.title);
    const problem = taskPlanInputProblem(task);
    if (problem) throw new Error(problem);
    const terminalLaunch = launch;
    const [command, ...args] = terminalLaunch.argv;
    if (!command) throw new Error("the pipeline provider returned no launch command");
    await launchTerminal(label, terminalLaunch.cwd, command, args);
    if (await this.abortIfSettled(taskId)) return;

    // The terminal is conductor's live stdin, not an agent session. Agent sessions appear
    // later in the engine's worktree; their correlation remains a compatibility backstop
    // for tasks created before provider identity was known at launch.
      this.patch(taskId, { status: "running", sessionId: null });
    } catch (error) {
      // The bound provider reservation is the retry identity. Cancelling it would make the
      // commission terminal even though no Engineer host crossed the launch boundary.
      if (error instanceof LiveRunDraining) {
        if (engineerCommissionId && engineerRecoveryAttempt !== null && engineerProviderBound && !engineerHostStarted) {
          const deferred = updatePipelineCommissionRecovery({ commissionId: engineerCommissionId,
            attempt: engineerRecoveryAttempt, state: "host_launch_failed", error: error.message });
          if (deferred) this.registry.upsertPipelineCommission(deferred);
        }
        throw error;
      }
      if (engineerCommissionId && engineerRecoveryAttempt !== null) {
        const originalMessage = error instanceof Error ? error.message : String(error);
        const failed = updatePipelineCommissionRecovery({
          commissionId: engineerCommissionId,
          attempt: engineerRecoveryAttempt,
          state: engineerProviderBound
            ? engineerHostStarted
              ? "launching_host"
              : "host_launch_failed"
            : engineerCreateOutcomeUnknown
              ? "provider_outcome_unknown"
              : "provider_reservation_failed",
          error: originalMessage,
        });
        if (failed) this.registry.upsertPipelineCommission(failed);
        this.patch(taskId, {
          status: "running",
          error: engineerProviderBound
            ? engineerHostStarted
              ? `${originalMessage} - the fresh Engineer host is running and will be reconciled without replacement`
              : `${originalMessage} - provider Engineer run ${engineerRunId ?? "unknown"} remains ` +
                "bound for an exact host-launch retry"
            : originalMessage,
        });
        return;
      }
      if (engineerRunId && engineerCommissionId && engineerLifecycle) {
        const failedRunId = engineerRunId;
        const failedCommissionId = engineerCommissionId;
        const failedLifecycle = engineerLifecycle;
        const originalMessage = error instanceof Error ? error.message : String(error);
        const retainFailure = (reason: string): void => {
          try {
            const failed = recordPipelineCommissionCancellationFailure({
              commissionId: failedCommissionId,
              engineerRunId: failedRunId,
              reason,
            });
            this.registry.upsertPipelineCommission(failed);
          } catch (commissionError) {
            console.error(
              `[pipelines] could not retain failed host cleanup for Engineer run ${failedRunId}: ${
                commissionError instanceof Error ? commissionError.message : String(commissionError)
              }`,
            );
          }
        };
        let cleanupFailure: string | null = null;
        try {
          const stopped = await failedLifecycle.cancel({
            engineerRunId: failedRunId,
            reason: `Mission Control Engineer host setup failed: ${originalMessage}`,
          });
          if (!stopped.ok) {
            cleanupFailure = stopped.error;
          }
        } catch (cancelError) {
          cleanupFailure = cancelError instanceof Error ? cancelError.message : String(cancelError);
        }
        if (cleanupFailure) {
          retainFailure(cleanupFailure);
          console.error(
            `[pipelines] could not cancel Engineer run ${failedRunId} after host setup failed: ${cleanupFailure}`,
          );
          // The provider run is still live or its outcome is unknown. Keep both records
          // active and bound to that exact run so reschedule cannot mint a successor and
          // the ordinary Cancel action can retry the provider stop.
          this.patch(taskId, {
            status: "running",
            error:
              `${originalMessage} - provider Engineer run ${failedRunId} remains owned ` +
              `because cleanup failed: ${cleanupFailure}; Cancel to retry cleanup`,
          });
          return;
        }
        try {
          const cancelled = cancelPipelineCommission({
            commissionId: failedCommissionId,
            reason: `Engineer host setup failed: ${originalMessage}`,
          });
          this.registry.upsertPipelineCommission(cancelled);
        } catch (commissionError) {
          const message = commissionError instanceof Error
            ? commissionError.message
            : String(commissionError);
          console.error(
            `[pipelines] could not make stopped host reservation ${failedRunId} terminal: ${message}`,
          );
          // The provider stop succeeded, but until its local boundary is durable the task
          // remains the recovery owner and cannot be rescheduled into a duplicate attempt.
          this.patch(taskId, {
            status: "running",
            error:
              `${originalMessage} - provider Engineer run ${failedRunId} stopped, but ` +
              `Mission Control could not record cleanup: ${message}; Cancel to retry cleanup`,
          });
          return;
        }
      }
      throw error;
    } finally {
      this.registry.endPipelineEngineerReservation(taskId);
    }
  }

  /**
   * The standing instructions with this task's dispatch Persona appended, or `repository`
   * unchanged when it names none. Read NOW, like the model and effort: a backlogged task gets
   * the Persona as it reads at launch, and the session's snapshot pins what was sent. A Persona
   * archived or deleted while the task waited refuses the launch instead of dropping the role.
   */
  private personaStanding(
    task: Task,
    repository: StandingInstructionsDelivery,
    runtime: SessionRuntime,
  ): StandingInstructionsDelivery {
    const persona = this.launchPersona(task);
    return persona ? withTaskPersona(repository, persona, task.agent, runtime) : repository;
  }

  /** The Persona this task launches with, or null for none. Throws why it cannot launch with it. */
  private launchPersona(task: Task): Persona | null {
    if (!task.personaId) return null;
    const refusal = taskKindPersonaRefusal(task.kind);
    const resolved = refusal
      ? { ok: false as const, error: refusal }
      : resolveTaskPersona(this.deps.persona, task.personaId);
    if (!resolved.ok) throw new Error(personaLaunchRefusal(resolved.error));
    return resolved.persona;
  }

  /** The resident composer's standing instructions for this task, or a refusal. */
  private residentStanding(
    task: Task,
    repository: StandingInstructionsDelivery,
    runtime: SessionRuntime,
  ): StandingInstructionsDelivery {
    const compose = this.deps.residentLaunch;
    if (!compose) {
      throw new Error("this daemon has no resident launch composer, so it cannot launch a resident");
    }
    return compose(task, repository, runtime);
  }

  /**
   * The embedded arm of the dispatch: hand the task to the supervisor and stop.
   *
   * What is NOT here is the point of it. No terminal home, so no `homeName`, no name
   * collision to dodge and nothing to kill at teardown. No `waitForSessionAtCwd`, because
   * this session does not have to be discovered - we are holding it. No `awaitReady`,
   * because there is no TUI that might not exist yet and no 20-second hook wait to hedge
   * with; the driver's own `bound` is the readiness signal, and it cannot be missed. And no
   * `deliverIntent`, because the intent IS turn one of the conversation the supervisor
   * starts - there is no paste to verify, no settle window, and no retry whose cost is the
   * agent reading its task twice.
   *
   * The ask channel is dropped with them, and deliberately: it exists because a menu on a
   * child's terminal is unreadable to the dashboard, and an embedded session's questions
   * arrive as structured requests the card draws directly. Our MCP server still rides
   * along, because `report_status` and the rest were never about asking questions.
   */
  private async dispatchEmbedded(
    taskId: string,
    task: Task,
    wt: DispatchWorkspace,
    model: string | null,
    effort: ThinkingLevel | null,
    advisorModel: AdvisorChoice | null,
    missionMcp: MissionMcpRequirement | null,
    /** Turn one, already carrying the repo manifest when the task has attached repos. */
    intent: string,
    /** Secondary worktrees this session must be able to write to. Empty for single-repo. */
    extraDirs: string[],
    /** What the operator's standing instructions resolved to for this launch. */
    standing: StandingInstructionsDelivery,
    /** `intent` recomposed with the block in its ordered slot, if the channel proves unusable. */
    standingFallbackTurnOne: string,
    /** A resident run's pinned MCP set, rendered beside Mission's descriptor. */
    residentMcp: ResidentMcpLaunch | null = null,
    /** What repository task skills this launch included or skipped (spec 7.15). */
    repoTaskSkills: RepoTaskSkillRecord | null = null,
    /** The session id to start under, minted before shaping so both share its trace context. */
    sessionId: string | null = null,
    /** Whether this dispatch is still the task's current attempt. */
    currentAttempt: () => boolean = () => true,
    /** The launch's one work unit decision, from the top of `dispatch`. */
    workUnitId: string | null = null,
    /**
     * Binds the task to the started session, with this launch's shaping record and delivery id
     * in the same transaction (`bindLaunch`). The driver's receipt confirms prompt acceptance.
     */
    bind: (session: Session & SdkLaunchReceipt) => void = (session) => this.patch(taskId, { status: "running", sessionId: session.id }),
    /** Skills turn one tells the agent to run; the supervisor refuses a launch that cannot carry them. */
    requiredSkills: readonly string[] = [],
  ): Promise<string | null> {
    const supervisor = this.deps.supervisor;
    if (!supervisor) {
      // Never silently fall back to the terminal path: the operator set this harness to the
      // Agent SDK, and a session that quietly launched the other way is one whose whole
      // behaviour - where its questions appear, whether it survives a restart - is not what
      // they asked for.
      throw new Error("this build has no session supervisor, so it cannot dispatch embedded");
    }
    const stateHome = createDisposableAgentStateHome();
    let supervisorOwnsStateHome = false;
    try {
    // Asked of the HARNESS before anything is rendered, because a descriptor is only worth
    // composing for an agent that has an MCP client to register it with. Pi has none - it
    // extends itself with in-process TypeScript rather than side processes - so handing it
    // one would be a launch option nothing could honour, and its driver refuses rather than
    // dropping it. The terminal arm reaches the same conclusion by a different road: no ask
    // channel means no registration, and `missionMcpRegistered` is false.
    //
    // Read through the capability rather than by agent name, so a fourth harness answers
    // for itself.
    // Whether REQUIRED tools can be carried at all is not asked here: `missionToolsAvailability`
    // owns that, and `dispatch` spends it before a worktree exists. Two answers to one
    // question is how they drift - and this one would go wrong first, because a harness can
    // gain Mission tools without gaining an MCP client, which is precisely Pi's route.
    //
    // What remains is narrower and still this function's own: whether to compose a
    // DESCRIPTOR. Only a harness with an MCP client can register one, and Pi's driver refuses
    // a descriptor rather than dropping it, so handing it one would be a launch option
    // nothing could honour.
    // `missionTools`, not the machine-wide `mcp` registration: Gemini on agy has no such
    // registration and still takes Mission's server per session (`carriesMissionMcp`).
    const scopedMcp = capabilitiesFor(task.agent).scopedMissionMcp !== undefined;
    const mcp = carriesMissionMcp(task.agent) || scopedMcp
      ? await (this.deps.missionMcpDescriptor ?? missionMcpDescriptor)(wt.path, stateHome)
      : null;
    if (scopedMcp && !mcp) {
      throw new Error("Mission Control's MCP server is not built, so this session cannot register its tools - run: npm run build");
    }
    // Installed-extension harnesses already passed missionToolsAvailability before
    // provisioning. Pi's inspectMissionMcpTools handshake requires every MISSION_MCP_TOOLS
    // entry, including plan/scout tools, so this covers every kind without an MCP descriptor.
    const extensionProvidesMissionTools =
      capabilitiesFor(task.agent).missionTools?.mechanism === "installed-extension";
    // Same rule the terminal path applies to its argv, asked of the thing that actually
    // reaches the child: a caller passing `missionMcp` declared those tools REQUIRED, and a
    // session that cannot call them would run to completion unable to report it.
    if (missionMcp && !extensionProvidesMissionTools && !mcp) {
      throw new Error(
        `the launch could not carry the required Mission MCP tools ` +
          `${missionMcp.tools.join(", ")} (is the MCP bundle built? run: npm run build), so this ${task.agent} ` +
          `session could not use them`,
      );
    }
    // The terminal arm's content check, applied to the same bundle for the same reason: an
    // embedded session reaches our MCP server through the descriptor rather than an argv, but
    // a descriptor pointing at a stale bundle publishes exactly as little. See the sibling
    // guard in `dispatch` for what drifts and why the existence check cannot see it.
    if (missionMcp && !extensionProvidesMissionTools) {
      const published = await (this.deps.verifyMissionMcpTools ?? verifyMissionMcpTools)(
        missionMcp.tools,
        mcp,
      );
      if (!published.ok) {
        throw new Error(
          `this ${task.agent} session requires the Mission MCP tools ` +
            `${missionMcp.tools.join(", ")}, but ${published.reason}`,
        );
      }
    }
    const inputProblem = taskPlanInputProblem(task);
    if (inputProblem) throw new Error(inputProblem);
    // Asked once more at the start itself: preparing the launch above awaits, and a later attempt
    // that took the task meanwhile must not have this attempt's turn one handed to a worker.
    if (!currentAttempt()) return null;
    liveRun.assertCanStart();
    const session = await supervisor.start({
      ...(sessionId ? { sessionId } : {}),
      agent: task.agent,
      // The task's own title, unsanitized: `sessionLabel` cuts a name down to a terminal
      // backend's target grammar, and there is no terminal here to satisfy. It is also what
      // makes a restored card come back under the same name (see `restoredName`).
      name: task.title.trim() || wt.path,
      cwd: wt.path,
      prompt: intent,
      acceptedGoalPrompt: task.intent,
      // Turn one IS the composed prompt on this runtime, so the dashboard's projection is
      // recorded here rather than at a delivery seam that does not exist. `task.intent` is
      // the operator's own words; everything the composition added above stays in the
      // transcript, in the agent's context, and in every server-side evidence read.
      launchPresentation: { prompt: intent, displayText: task.intent },
      model,
      effort,
      advisorModel,
      permissionMode: dispatchPermissionMode(task.agent),
      mcp,
      // The intent tools a judged task's launch pre-approves while the preview is on, as the
      // terminal launch's `--allowed-tools` does (`kindMissionMcpRequirement`).
      // Decided with the requirement this launch already carries, so they cannot disagree.
      // A setup task also pre-approves its guidance setup tools, decided with the same requirement,
      // and so is `submit_work`: a session that hands in its work must not wait for a permission.
      preapprovedMissionTools: [
        ...intentMissionMcpTools(task, missionMcp?.tools.includes("propose_intent_change") === true),
        ...(missionMcp?.tools ?? []).filter((tool) => tool === "submit_work" || guidanceSetupLaunchTools(task.id).includes(tool)),
      ],
      residentMcp,
      extraDirs,
      requiredSkills,
      // The WHOLE delivery, because the supervisor is the only place that learns what the
      // driver actually did with it - Codex can find its channel unusable at launch and fall
      // back to turn one - and it therefore owns this runtime's launch snapshot. On the pairs
      // with no channel the block is already inside `intent` above, and the supervisor sends
      // nothing out of band for them.
      standingInstructions: {
        delivery: standing,
        fallbackPrompt: standingFallbackTurnOne,
        ...(repoTaskSkills ? { repoTaskSkills } : {}),
      },
      taskId,
      workUnitId,
      gitBranch: wt.branch,
      gitRoot: taskHasRepository(task) ? wt.path : null,
      repoRoot: taskHasRepository(task) ? task.repoRoot : null,
    });
    supervisorOwnsStateHome = true;
    // An SDK startup question can publish a provisional card before turn one is accepted.
    // In a timed run, keep the dispatch provisional through that question. The driver
    // reports a typed drain refusal only after disposing the unstarted runtime.
    if (liveRun.deadline !== null && session.acceptedPromptFingerprint instanceof Promise) {
      try {
        await session.acceptedPromptFingerprint;
      } catch (error) {
        if (error instanceof LiveRunDraining) await supervisor.stop(session.id).catch(cleanupError => {
          console.warn("[dispatch] could not stop a drain-refused SDK launch:", cleanupError);
        });
        throw error;
      }
    }
    // A cancel and a redispatch while the driver started put the task back in `dispatching`
    // under a later attempt. That attempt owns the task row and its resources, so this worker
    // is stopped alone, before anything binds it, and nothing else is torn down.
    if (!currentAttempt()) {
      await supervisor.stop(session.id).catch(() => {});
      return session.id;
    }
    if (await this.abortIfSettled(taskId)) {
      // A cancel landed while the driver was starting. `abortIfSettled` tore down the
      // worktree; the session it would have worked in has to go with it.
      await supervisor.stop(session.id).catch(() => {});
      return session.id;
    }
    // The launch snapshot for this runtime was written by `supervisor.start`, which is the
    // only caller that sees what the driver reported back. See the terminal arm below for the
    // same record on the path where the argv settles the question synchronously.
    bind(session);
    // Both orders are covered on purpose. If the driver has already bound, the episode
    // exists and this binds it; if it has not, `applyDriverBinding` binds it when it does,
    // because the task now records this session id. Neither can be relied on alone.
    this.registry.bindTaskToWorkEpisode(taskId, session.id);
    // AFTER the start rather than before it, because on this runtime the prompt IS the
    // start: there is no session to measure a boundary against until the driver has one.
    // The anchor is `launch` for the same reason - turn one travelled with the process, so
    // every byte the transcript will ever hold belongs to this episode.
    //
    // Being last is what makes it safe to be unguarded here. The task is already `running`
    // by this line, so a throw would reach `dispatch`'s catch, find a status that is no
    // longer `dispatching`, and take the branch that assumes somebody else settled the task
    // - returning with no log and no trace of what went wrong. It cannot throw: the seam
    // logs and swallows, which turns exactly that invisible loss into a visible one.
    freezeScoutPromptBoundary(this.registry, task, session.id, "launch");
    return session.id;
    } finally {
      if (!supervisorOwnsStateHome) cleanupDisposableAgentStateHome(stateHome);
    }
  }

  /**
   * Wait for the agent to be able to READ the prompt we're about to type.
   *
   * Discovery is a `ps` sweep: it fires when the binary is exec'd, seconds before any
   * TUI exists. A hook-capable launch proves readiness with its first hook. Pi needs no
   * pane-write readiness signal because its initial prompt rides on the launch argv and is
   * submitted by Pi after its own TUI initialization.
   *
   * The fallback is deliberate. An agent whose hooks aren't installed will never satisfy
   * this, and refusing to dispatch to it would be a regression, so a timeout degrades
   * to the old fixed sleep - the pre-existing best-effort behaviour, now confined to
   * the only case that has no better option instead of applying to everything.
   *
   * "Aren't installed" and "don't exist" are different, though, and only the first is
   * worth waiting out. A harness that declares no `hooks` and no launch-scoped readiness
   * signal takes the fallback immediately. Ask the registry rather than the session for
   * hook capability.
   */
  private async awaitReady(
    cwd: string,
    discovered: Session,
    hooksPrepared = true,
  ): Promise<{ session: Session; instrumented: boolean }> {
    if (hooksPrepared && hooksFor(discovered.agent)) {
      const ready = await this.registry.waitForReadySessionAtCwd(
        cwd,
        discovered.id,
        HOOK_READY_MS,
      );
      if (ready) return { session: ready, instrumented: true };
    }
    // A null readiness result means either hook silence or an observed exit. Preserve
    // the fallback settle only for a live-but-silent session; an exited one has no TUI
    // left to settle and must fail immediately.
    this.requireLiveSession(discovered.id);
    await (this.deps.sleep ?? sleep)(SETTLE_MS);
    // Re-read: `discovered` is a snapshot from before the wait, and its pane may have
    // been filled in since. Typing needs the freshest pane we have.
    return {
      session: this.requireLiveSession(discovered.id),
      instrumented: false,
    };
  }

  /** Reject a discovery snapshot that the registry is retaining only for exit visibility. */
  private requireLiveSession(sessionId: string): Session {
    const session = this.registry.getSession(sessionId);
    if (!session || session.state === "exited") {
      throw new Error("agent session exited before the initial prompt could be sent");
    }
    return session;
  }

  /**
   * Record how the dashboard should present this launch, without ever risking the launch.
   *
   * Presentation is strictly secondary to delivery: the prompt reaching the agent is the
   * task, and the conversation window drawing it nicely is a courtesy. So a failed marker
   * write is logged and swallowed - the conversation simply renders the composed prompt the
   * way it did before this feature existed, which is a degradation a person can read past
   * rather than a dispatch that did not happen.
   *
   * Returns the marker so a caller whose delivery then fails can roll it back.
   */
  private recordLaunchPresentation(
    sessionId: string,
    prompt: string,
    displayText: string | null,
  ): LaunchTurnMarker | null {
    try {
      return this.registry.recordLaunchTurn(sessionId, prompt, displayText);
    } catch (err) {
      console.error(
        `[dispatch] could not record the launch presentation for session ${sessionId}:`,
        err instanceof Error ? err.message : String(err),
      );
      return null;
    }
  }

  /**
   * The same door addressed by logical conversation key rather than by session.
   *
   * For the one launch that has its native conversation id BEFORE it has a session: Pi's,
   * minted by `preparePiLaunch` so it can travel in the argv. Recording under that key needs
   * no session to look it up from, and no later move.
   */
  private recordLaunchPresentationForKey(
    noteKey: string,
    prompt: string,
    displayText: string | null,
  ): LaunchTurnMarker | null {
    try {
      return this.registry.recordLaunchTurnForKey(noteKey, prompt, displayText);
    } catch (err) {
      console.error(
        `[dispatch] could not record the launch presentation for conversation ${noteKey}:`,
        err instanceof Error ? err.message : String(err),
      );
      return null;
    }
  }

  /**
   * Type the intent and - when we can - confirm the agent actually took it.
   * Each attempt resolves the session id again at the send boundary, so a retained
   * exited snapshot can never lend its old pane to an initial send or retry.
   *
   * `injectPrompt` succeeding means the terminal accepted the write, NOT that the agent read
   * it: a pty swallows keystrokes just as happily when nothing is listening. Trusting
   * it is what let a task sit `running` for 13 minutes against a session whose first
   * prompt was pasted 647ms before its TUI existed. Hooked sessions wait for the
   * `working` transition only `UserPromptSubmit` can produce.
   *
   * The retry is gated on positive evidence: a hooked session is STILL idle. It is not
   * free: if the paste reached the input box but the Enter did not, a second paste
   * concatenates onto the first and the agent reads its intent twice over. That is the
   * accepted cost - a garbled-but-visible prompt a human can fix beats a session that sits
   * empty and calls itself `running`. An unbounded run fails dispatch if neither attempt
   * is acknowledged. A timed run keeps observing a submitted prompt after the last retry.
   *
   * None of this transfers to the wrap-up, whose instruction pushes: there a second
   * delivery is a second PR, so it never retries. See queue-apply's `auto-wrapup`.
   *
   * Uninstrumented sessions get one send, never a retry. A timed run waits for fresh
   * pickup evidence from the terminal's transcript or a late hook, not mere discovery.
   */
  private async deliverIntent(
    sessionId: string,
    intent: string,
    cwd: string,
    instrumented: boolean,
    task: Task,
  ): Promise<void> {
    liveRun.assertCanStart();
    const observation = new AbortController();
    // A retry timeout cannot rule out pickup. Keep the enclosing dispatch in flight until
    // this session acknowledges the submission, leaves the registry, or the task settles.
    const timed = liveRun.deadline !== null;
    let submission = instrumented && timed
      ? this.registry.waitForPromptAcceptedAtCwd(cwd, null, observation.signal, sessionId, task.id)
      : null;
    const observeFallbackWrite = !instrumented && timed ? () => {
      submission ??= this.waitForFallbackPromptPickup(sessionId, cwd, task.id, observation.signal);
    } : undefined;
    let submitted = false;
    try {
      // A refused retry says nothing about an earlier write that can still be picked up.
      await this.retryIntentDelivery(sessionId, intent, cwd, instrumented, task, (sent) => { submitted ||= sent; }, observeFallbackWrite);
      if (!instrumented && submission && !(await submission) && this.stillDispatching(task.id)) {
        throw new Error("agent session left before the initial prompt was acknowledged");
      }
    } catch (error) {
      if (!submitted || !submission) throw error;
      if (await submission) return;
      if (!(error instanceof LiveRunDraining)) throw error;
      if (this.stillDispatching(task.id)) this.requireLiveSession(sessionId);
    } finally {
      observation.abort();
    }
  }

  private waitForFallbackPromptPickup(sessionId: string, cwd: string, taskId: string, signal: AbortSignal): Promise<boolean> {
    if (!this.stillDispatching(taskId) || signal.aborted) return Promise.resolve(false);
    const boundaryAt = Date.now();
    const previous = this.registry.getSession(sessionId);
    const previousStart = previous ? this.registry.passiveTurnStartedAt(previous) : null;
    return new Promise<boolean>(resolve => {
      const finish = (pickedUp: boolean) => {
        unsubscribe();
        signal.removeEventListener("abort", abort);
        resolve(pickedUp);
      };
      const abort = () => finish(false);
      const unsubscribe = this.registry.subscribe(event => {
        if ((event.type === "session_remove" && event.id === sessionId)
          || (event.type === "task_remove" && event.id === taskId)
          || (event.type === "task_upsert" && event.task.id === taskId && event.task.status !== "dispatching")) {
          finish(false);
          return;
        }
        if (event.type !== "session_upsert") return;
        const { session } = event;
        if (session.id !== sessionId || session.cwd !== cwd || !session.stateConfirmed || session.state === "exited") return;
        // Discovery presumes working until confirmed. A transcript can also contain an
        // entire fast turn, in which case its fresh start is evidence even on an idle card.
        const startedAt = this.registry.passiveTurnStartedAt(session);
        const freshWorking = session.state === "working" && (session.lastActivity ?? 0) >= boundaryAt &&
          (previous?.state !== "working" || !previous.stateConfirmed || session.lastActivity !== previous.lastActivity);
        if (freshWorking || (startedAt !== null && startedAt >= boundaryAt && startedAt !== previousStart)) finish(true);
      });
      signal.addEventListener("abort", abort, { once: true });
    });
  }

  private async retryIntentDelivery(
    sessionId: string, intent: string, cwd: string, instrumented: boolean, task: Task,
    recordSubmission: (sent: boolean) => void,
    observeFallbackWrite?: () => void,
  ): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      liveRun.assertCanStart();
      // Preflight before subscribing. If the process already exited, there will be no
      // prompt acknowledgement and no reason to retain a listener until its timeout.
      const session = this.requireLiveSession(sessionId);

      // Listen BEFORE typing - the hook can land before the next line runs.
      const acceptanceAbort = instrumented ? new AbortController() : null;
      const accepted = instrumented
        ? this.registry.waitForPromptAcceptedAtCwd(cwd, ACCEPT_MS, acceptanceAbort?.signal, sessionId)
        : null;

      let sent: Awaited<ReturnType<typeof injectPrompt>>;
      let fallbackWriteStarted = false;
      try {
        sent = await (this.deps.inject ?? injectPrompt)(
          session,
          intent,
          undefined,
          (phase) => {
            // Once pasted, finish that admitted submission. A fresh paste or a full prompt
            // retry must still fit the instance window, even after readiness awaited hooks.
            if (phase !== "submit") liveRun.assertCanStart();
            return taskPlanInputProblem(task) ?? this.registry.promptResourceBlockerForSession(session.id);
          },
          (phase) => {
            liveRun.assertCanStart();
            if (phase === "write" && observeFallbackWrite) {
              observeFallbackWrite();
              fallbackWriteStarted = true;
            }
          },
        );
      } catch (err) {
        // After crossing the write boundary an exception cannot prove non-delivery.
        recordSubmission(fallbackWriteStarted);
        acceptanceAbort?.abort();
        throw err;
      }
      recordSubmission(sent.ok || (sent.pasted && !sent.submitRefused));
      if (!sent.ok) {
        // A known refusal gets the bounded pickup window, then reports failure with the
        // terminal retained. An unacknowledged write may still be picked up after that window.
        if (sent.submitRefused && liveRun.deadline !== null && await accepted) return;
        acceptanceAbort?.abort();
        throw new Error(`could not send the initial prompt: ${sent.error ?? "unknown"}`);
      }
      if (!accepted) return;
      if (await accepted) return;
      liveRun.assertCanStart();

      // Still idle after typing at it. Positive evidence the paste went nowhere - but
      // only if it's STILL idle now; a `working` we merely raced past means it landed.
      const now = this.requireLiveSession(sessionId);
      if (now.state !== "idle") return;
      if (attempt >= 2) {
        throw new Error(
          "the agent never acknowledged the initial prompt (it was typed but not ingested)",
        );
      }
    }
  }

  /** A replacement can own the same display name. Only the returned resource identifies the old terminal. */
  private async retireSupersededHome(home: SpawnedHome, priorCleanupError?: string): Promise<void> {
    if (!home.terminalResourceId) return;
    const closed = await (this.deps.killHome ?? killHome)(
      home.homeName, this.deps.homeDeps, home.homeBackend ?? null, home.terminalResourceId,
    ).catch(() => null);
    if (priorCleanupError && !closed?.ok) {
      console.warn(`[dispatch] Could not confirm cleanup of superseded workspace ${home.terminalResourceId}. ${priorCleanupError}`);
    }
  }

  /**
   * A dispatch stays `dispatching` until its own final transition; if the status
   * changed underneath it (a cancel or a mid-flight complete), that transition
   * owns the task and this dispatch must stand down.
   */
  private stillDispatching(taskId: string): boolean {
    return this.registry.getTask(taskId)?.status === "dispatching";
  }

  /** The condition under which task cancel stops this task's claims, asked as one registers. */
  private taskCancelled(taskId: string): boolean {
    return this.registry.getTask(taskId)?.status === "cancelled";
  }

  /**
   * The shaping step of one launch: what it tells the engine, and what it budgets against.
   *
   * Every turn-one variant this launch may send is measured as its path carries it - Pi's
   * terminal turn one with its memory pointer, as the positional message `preparePiLaunch`
   * renders - and a launch argument also with the exact other arguments and environment of
   * this launch. Nothing is measured, and nothing is called, while the flag is off.
   */
  private shapeTurnOne(
    taskId: string,
    provisioned: Task,
    runtime: SessionRuntime,
    standing: StandingInstructionsDelivery,
    standingPrefix: string,
    unshapedTurnOne: (standingBlock: string) => string,
    launch: {
      agentBin: string;
      sdkSessionId: string | null;
      /** Whether the `task-shaping` flag is on for this launch, read once by the caller. */
      enabled: boolean;
      terminal: { stateHome: string; advisorEnv: Record<string, string>; leadingArgs: string[] } | null;
      /** The primary worktree, where Pi's memory pointer is read from. */
      worktreePath: string;
      /** Whether Pi's memory pointer prefixes this launch, read once by the caller. */
      piHasMemory: boolean;
      /** The terminal backend this launch was configured for, or null for an automatic choice. */
      terminalBackend: string | null;
      /** Whether this dispatch is still the task's current attempt. */
      currentAttempt: () => boolean;
      /**
       * This launch's one work unit decision, made where `dispatch` began. The shapers are handed
       * it, and the agent is launched with it, so neither can see the preview differently.
       */
      workUnitId: string | null;
      /** Worktrees whose own task skill for the kind is in this turn one (D14). */
      repositoryTaskSkillWorktrees: readonly string[];
    },
  ): Promise<LaunchShaping> {
    const delivery = harnessFor(provisioned.agent).turnOne[runtime === "sdk" ? "sdk" : "terminal"];
    const variants = [unshapedTurnOne(standingPrefix), ...(!standingPrefix && standing.text ? [unshapedTurnOne(standing.text)] : [])];
    // oxlint-disable-next-line repository/agent-comparison -- Pi terminal input may be delivered at launch.
    const launchArgument = delivery.path === "launch-argument" && provisioned.agent === "pi" && launch.terminal;
    const carried = launchArgument
      // Composed exactly as the terminal arm composes Pi's launch message below.
      ? variants.map((variant) => preparePiLaunch(withRepoMemoryPointer(launch.worktreePath, variant, launch.piHasMemory)).args.at(-1)!)
      : variants;
    return shapeLaunch({
      task: provisioned,
      runtime,
      repositoryTaskSkillWorktrees: launch.repositoryTaskSkillWorktrees,
      workflowName: () => (provisioned.workflowId ? this.deps.workflowName?.(provisioned.workflowId) ?? null : null),
      // Exactly what the agent is launched under: an embedded session's derived context, and
      // none for a terminal launch, which carries none.
      trace: launch.sdkSessionId ? sessionTraceContext(launch.sdkSessionId) : null,
      // The decision itself, never a second reading of the preview: the work unit every shaper
      // call carries is the one this launch's agent is started with, and it stays the task's own
      // when the agent then fails to start.
      workUnitId: launch.workUnitId,
      delivery,
      turnOnes: carried,
      launch: launchArgument
        ? async (): Promise<LaunchArgumentLaunch> => ({
            otherArgs: [
              launch.agentBin,
              ...launch.terminal!.leadingArgs,
              ...preparePiLaunch(carried[0]!).args.slice(0, -1),
            ],
            // What the agent's process holds: the terminal server's environment, which the
            // daemon started and so passed its own, overlaid with what the launch wrapper exports.
            // The wrapper unsets any inherited `WORK_UNIT_ID` and exports only this launch's, so
            // the budget counts exactly that one: a daemon started from an agent's shell must not
            // be charged for a variable its launches never carry (`withWorkUnit`).
            env: withWorkUnit({
              ...process.env,
              ...isolatedAgentEnvironment({
                cwd: provisioned.worktreePath ?? provisioned.repoRoot,
                stateHome: launch.terminal!.stateHome,
                extraEnv: { ...launch.terminal!.advisorEnv },
              }),
            }, launch.workUnitId),
            argMax: await (this.deps.argMax ?? platformArgMax)(),
          })
        : null,
      stillDispatching: () => launch.currentAttempt() && this.stillDispatching(taskId),
      onShaping: (active) => { if (launch.currentAttempt()) this.registry.setTaskShapingContext(taskId, active); },
      // A pane paste that travels as an `osascript` argument shares `ARG_MAX` with the daemon's
      // environment, and its size depends on the exact text, so the shaped turn is checked as
      // the AppleScript backends encode it before it is sent.
      ...(delivery.path === "paste" && runtime !== "sdk" && pasteTravelsAsArgument(launch.terminalBackend)
        ? { finalCheck: async (section: string) => {
            const argMax = await (this.deps.argMax ?? platformArgMax)();
            return variants.every((variant) => appleScriptPasteFits(withTaskContext(variant, section), process.env, argMax))
              ? null
              : "the pane paste travels as an AppleScript argument that would not fit this platform's argument limit with the context";
          } }
        : {}),
    }, { shapeTask: this.deps.shapeTask, enabled: launch.enabled });
  }

  /**
   * Bind the task to the session its turn one reached, `running` on it, and settle this
   * launch's shaping record and delivery id in the same transaction (`commitTaskShaping`), so
   * no stop between them leaves the record and the binding out of step. Runs whether or not
   * shaping ran, so a launch that no shaper applied to - or that ran with the flag off - clears
   * the record an earlier launch left and binds under its own delivery id. A commit that fails
   * is logged by the registry and never fails the launch: the binding still lands, under this
   * delivery's id, so the record an earlier delivery left is never read as this one's.
   */
  private bindLaunch(taskId: string, attempt: symbol, shaping: LaunchShaping, sessionId: string): void {
    const fields = { status: "running" as const, sessionId };
    // Only the current attempt, and only while its worker is the task's: still dispatching, or
    // already running on this session. A cancelled launch whose driver was stopped, or one a
    // requeue replaced while it waited, must not overwrite or clear the record its successor
    // delivered; it binds as it always did, with no record.
    const task = this.registry.getTask(taskId);
    if (this.dispatchAttempts.get(taskId) !== attempt || !task || (task.status !== "dispatching" && task.sessionId !== sessionId)) {
      this.patch(taskId, fields);
      return;
    }
    this.registry.commitTaskShaping(taskId, sessionId, shaping.summary, shaping.section, { ...task, ...fields, updatedAt: Date.now() });
    this.announcePatch(task, fields);
  }

  /**
   * Checkpoint between dispatch steps: if a cancel/complete settled the task in
   * flight, tear down whatever this dispatch already created (it may have run
   * before those resources existed and so couldn't clean them up) and stop.
   */
  private async abortIfSettled(taskId: string): Promise<boolean> {
    if (this.stillDispatching(taskId)) return false;
    // A cancel wants resources gone; a mid-flight complete ("done") explicitly wants
    // them KEPT (Mark done must not discard work). Only tear down for a cancel.
    const cur = this.registry.getTask(taskId);
    if (cur?.status === "cancelled") {
      await this.teardownTaskResources(taskId, cur, cur.error);
    }
    return true;
  }

  /**
   * Provision one worktree per attached repo, or none at all.
   *
   * All-or-nothing, and that is the whole reason this is a method rather than a loop at the
   * call site. A task whose second repo fails to provision has already taken a real tree
   * for its first - a native lease, most likely - and nothing downstream would ever tear that
   * down: the dispatch throws before any of it reaches the task row, so teardown and
   * startup reconciliation, which both read the row, cannot see it. The pool would simply
   * lose a slot per failed dispatch.
   *
   * Unwinding is provider-aware because `teardownWorktree` is: a native lease is returned
   * conditionally through its exact allocator identity, while a Git fallback tree is removed
   * with its `harness/` branch. Mixed providers across one task are ordinary because native
   * policy is per physical repository, so both orderings unwind correctly.
   *
   * A failure during the unwind is logged, never thrown: the caller is already failing, and
   * replacing the cause with a cleanup error would hide the thing that actually went wrong.
   */
  private async provisionAll(
    task: Task,
    taskId: string,
    slug: string,
    shortId: string,
    bases: TaskDispatchBases,
  ): Promise<{
    primary: ProvisionedWorktree;
    extras: TaskRepoEntry[];
    /** Every tree whose dependency claim failed, primary first, for the launch prompt. */
    claimWarnings: Array<{ repoRoot: string; path: string; warning: WorktreeClaimWarning }>;
  }> {
    const primary = await provisionWorktree(
      task.repoRoot,
      taskId,
      slug,
      shortId,
      bases.primary,
      0,
      this.worktrees,
      () => this.taskCancelled(taskId),
    );
    const taken: Array<{ repoRoot: string; position: number; wt: ProvisionedWorktree }> = [
      { repoRoot: task.repoRoot, position: 0, wt: primary },
    ];
    const extras: TaskRepoEntry[] = [];
    try {
      for (const [index, entry] of task.extraRepos.entries()) {
        // A cancel that landed while an earlier tree was claiming stopped that claim; the
        // next repository's claim must not start in its place. The rest stay unprovisioned,
        // and `abortIfSettled` tears down what was taken, exactly as for any cancel it sees.
        if (!this.stillDispatching(taskId)) {
          extras.push(...task.extraRepos.slice(index));
          break;
        }
        // Slot is the entry's position in `task_repos`, offset by one for the primary at
        // slot 0. Its base was frozen alongside every other repository's before this loop
        // started - a pin means nothing in another repository, so a secondary took its own
        // repository's freshly fetched remote default and records where that landed.
        const wt = await provisionWorktree(
          entry.repoRoot,
          taskId,
          slug,
          shortId,
          bases.extras[index] ?? null,
          index + 1,
          this.worktrees,
          () => this.taskCancelled(taskId),
        );
        taken.push({ repoRoot: entry.repoRoot, position: index + 1, wt });
        extras.push({
          ...entry,
          worktreePath: wt.path,
          branch: wt.branch,
          provider: wt.provider,
          worktreeLeaseId: wt.leaseId,
          baseSha: wt.baseSha,
        });
      }
    } catch (err) {
      for (const { repoRoot, position, wt } of taken) {
        await this.teardown({
          repoRoot,
          worktreePath: wt.path,
          branch: wt.branch,
          provider: wt.provider,
          worktreeLeaseId: wt.leaseId,
          taskId,
          position,
          // No terminal home exists yet - nothing has been spawned at this point.
          homeName: null,
        }).catch((cleanupError: unknown) => {
          console.error(
            `[mission-control] could not unwind ${wt.path} after a failed multi-repo ` +
              `provision: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`,
          );
        });
        if (wt.leaseId) this.worktrees.settleDomainLease(wt.leaseId);
      }
      throw err;
    }
    const claimWarnings = taken.flatMap(({ repoRoot, wt }) =>
      wt.claimWarning ? [{ repoRoot, path: wt.path, warning: wt.claimWarning }] : [],
    );
    return { primary, extras, claimWarnings };
  }

  private async teardownTaskResources(
    taskId: string,
    task: Task,
    baseError: string | null,
    stillOwned?: () => boolean,
    checkWorktree?: (path: string) => Promise<string | null>,
    extensions?: TeardownExtensions,
  ): Promise<boolean> {
    try {
      await this.teardown(task, undefined, undefined, undefined,
        stillOwned && (async (path) => {
          const blocked = await checkWorktree?.(path);
          return stillOwned() ? blocked ?? null : "task ownership changed before cleanup";
        }), extensions);
      if (stillOwned && !stillOwned()) return false;
      this.patch(taskId, {
        ...releasedTaskResources(task, null),
        homeName: null,
        homeBackend: null,
        terminalResourceId: null,
      });
      return true;
    } catch (error) {
      if (stillOwned && !stillOwned()) return false;
      const detail = error instanceof Error ? error.message : String(error);
      // The trees that DID come back are released even though the teardown failed overall.
      // Anything still standing keeps its record, so it remains reclaimable; anything gone
      // stops being pinned. Reporting the failure and keeping the whole collection would
      // leave durable rows naming trees that are already back in their pools.
      this.patch(taskId, {
        ...releasedTaskResources(task, reclaimedFrom(error)),
        error: baseError
          ? `${baseError} - resource cleanup failed: ${detail}`
          : `resource cleanup failed: ${detail}`,
      });
      return false;
    }
  }

  private recordDeferredLaunch(before: Task, latest: Task, error: string | null, sessionKept = false): void {
    if (before.status === "failed" || (before.kind === "pipeline" && before.status === "running")) {
      this.patch(latest.id, { status: before.status, error, dispatchedAt: before.dispatchedAt,
        ...(before.status === "failed" ? { launchFailure: before.launchFailure
          ? { ...before.launchFailure, sessionKept: before.launchFailure.sessionKept || sessionKept }
          : sessionKept ? this.launchFailureFor(latest, true) : null } : {}) });
    } else if (taskAllowsBacklog(latest)) {
      this.patch(latest.id, { status: "backlog", error, dispatchedAt: before.dispatchedAt });
    } else {
      const reason = new LiveRunDraining().message;
      this.patch(latest.id, {
        status: "failed",
        error: error ? `${reason} ${error}` : reason,
        launchFailure: this.launchFailureFor(latest, sessionKept),
        dispatchedAt: before.dispatchedAt,
      });
    }
  }

  /** This attempt's launch-failure record, as `cur` stood when it failed. */
  private launchFailureFor(cur: Task, sessionKept = false): TaskLaunchFailure {
    const resident = TASK_KIND_BEHAVIOR[cur.kind].launch === "resident";
    return newLaunchFailure(cur, Date.now(), resident ? this.deps.residentProfileId?.(cur) ?? null : null, sessionKept);
  }

  /**
   * The same work just started, so its earlier launch failures are answered: dismiss them.
   *
   * "The same work" is `launchWorkKey` - the resident profile for a resident, otherwise kind,
   * repository and title - so a retry filed as a new task (a chat, a resident launched again
   * from its profile) clears the failure it was retrying, and an unrelated task that failed
   * the same way, or another profile that happens to share a name, is left alone.
   */
  private settleEarlierLaunchFailures(taskId: string): void {
    const started = this.registry.getTask(taskId);
    if (!started) return;
    // A resident's work is the profile it launched from, which this attempt carries no record
    // of - so it is asked for, the same way a failure records it.
    const resident = TASK_KIND_BEHAVIOR[started.kind].launch === "resident";
    const key = launchWorkKey(started, resident ? this.deps.residentProfileId?.(started) ?? null : null);
    const now = Date.now();
    for (const t of this.registry.listTasks()) {
      if (t.id === taskId || !hasOpenLaunchFailure(t) || launchWorkKey(t) !== key) continue;
      this.registry.upsertTask({ ...t, launchFailure: { ...t.launchFailure!, dismissedAt: now }, updatedAt: now });
    }
  }

  /** Merge fields onto the CURRENT registry task, never a stale local snapshot. */
  private patch(taskId: string, fields: Partial<Task>): void {
    const cur = this.registry.getTask(taskId);
    if (!cur) return;
    this.registry.upsertTask({ ...cur, ...fields, updatedAt: Date.now() });
    this.announcePatch(cur, fields);
  }

  /** What a patch of `fields` onto `cur` sets off beyond the row, however it was written. */
  private announcePatch(cur: Task, fields: Partial<Task>): void {
    // The one transition worth announcing: this task now has a session to be named on.
    // Read off the BEFORE and AFTER rather than off `fields`, so a patch that merely
    // restates the id it already had stays silent and the notification means "newly
    // bound" exactly once.
    if (cur.sessionId === null && typeof fields.sessionId === "string") {
      this.notifySessionBound(cur.id);
    }
    // The other transition with a consequence beyond this row: the launch started. Read here
    // rather than at each launch arm, because there are several - terminal, embedded, managed
    // pipeline host - and an arm that forgot would leave its retried failure on the board.
    if (cur.status === "dispatching" && fields.status === "running") {
      this.settleEarlierLaunchFailures(cur.id);
    }
  }

  private notifySessionBound(taskId: string): void {
    // Never let a cosmetic terminal rename fail an otherwise successful launch.
    try {
      this.deps.onSessionBound?.(taskId);
    } catch (err) {
      console.error(`[dispatch] session-bound listener failed for ${taskId}:`, err);
    }
  }
}

// ---- worktree provisioning ----

/** Cwd may be a run workspace with no Git or allocator identity. */
type DispatchWorkspace = Omit<ProvisionedWorktree, "provider"> & { provider: ProvisionedWorktree["provider"] | null };

export interface ProvisionedWorktree {
  path: string; // realpath, so it matches a pane's reported cwd exactly
  branch: string | null;
  provider: Extract<WorktreeProvider, "mission" | "git">;
  /** Present only for the native provider. */
  leaseId: string | null;
  /**
   * The full 40-character commit this tree was cut at, or null when HEAD could not be
   * read. Recorded for every repo on every dispatch, single-repo included: it costs one
   * column write, keeps one code path, and is the baseline later phases compare a head
   * against to decide whether a repo changed at all.
   */
  baseSha: string | null;
  /**
   * The pool's dependency claim ran in this tree and failed. The tree is still handed over;
   * the agent's launch prompt names the failing step and its output tail.
   */
  claimWarning?: WorktreeClaimWarning;
}

/**
 * How long a read-only `git` preflight gets to answer.
 *
 * `run`'s 4s default was chosen for discovery commands against a terminal multiplexer, and
 * it was never a git budget. A dispatch asks these questions of a git dir that every linked
 * worktree on the machine shares, during a burst, while the agents in those trees are
 * running git of their own - and `teardownWorktree` already pays 15-30s for exactly that
 * reason. A `rev-parse` costs single-digit milliseconds on an idle machine, so this ceiling
 * is only ever reached by a machine that is not idle, which is precisely the moment a wrong
 * answer here is most expensive.
 */
const GIT_PREFLIGHT_TIMEOUT_MS = 15_000;

/**
 * The error for a git preflight that never got an answer.
 *
 * `run` reports a child that DIED - our own timeout, the OOM killer, an operator's `pkill` -
 * as `code: 1` with empty stdout, which is byte-for-byte what a git that ran and said "no"
 * looks like. A caller reading `code` alone therefore converts "we could not find out" into
 * a confident negative FACT, and the callers below go on to state that fact in an
 * operator-facing error that ends the dispatch: "X is not a git repository", "X is not a
 * commit in Y". Neither is something we know.
 *
 * That is not hypothetical. A dispatch died with "is not a git repository" against a
 * checkout that had served a `git pull` twelve seconds earlier and provisioned the next
 * dispatch fifteen seconds later; the operator read it as a broken checkout, and the task
 * that depended on its pull request waited on a merge that could never happen.
 *
 * `RunResult.outcomeUnknown` is the flag this difference already travels on. This is the
 * message that spends it - and it says the tree is untouched, because a read-only check
 * that died provisioned nothing and is therefore safe to try again.
 */
function gitNeverAnswered(question: string, r: RunResult): Error {
  return new Error(
    `could not determine ${question}: git did not answer ` +
      `(${r.stderr.trim() || `exit ${r.code}`}) - nothing was provisioned, so this can be retried`,
  );
}

interface DispatchGitResult {
  command: string[];
  elapsedMs: number;
  timeoutMs: number | null;
  exitCode: number | null;
  signal: string | null;
  timedOut: boolean;
  outcomeUnknown: boolean;
  overflowed: boolean;
}

/** Carry process facts through the error boundary without changing the task's error text. */
class DispatchBaseError extends Error {
  constructor(message: string, readonly repoRoot: string, readonly git: DispatchGitResult | null) {
    super(message);
    this.name = "DispatchBaseError";
  }
}

/**
 * Where an ordinary, unpinned task starts: a freshly fetched remote-default commit.
 *
 * The alternative - the main checkout's current local `HEAD` - is what shipped, and it is
 * wrong for a scheduled task in two ways at once. It is whatever the operator happened to
 * have checked out at that instant, which for a checkout sitting on a feature branch is a
 * base nobody chose; and it is stale by however long it has been since somebody pulled,
 * which for a task scheduled to run after a dependency merged is the specific commit the
 * task exists to build on. Freezing the remote default makes both deterministic, and
 * freezing ONE full id (rather than passing the ref name down) makes it observable: the
 * task records exactly what it started from.
 *
 * Every uncertain answer fails the dispatch instead of falling back. The fallback is the
 * dangerous direction here: refusing costs a retryable error before anything is
 * provisioned, while guessing costs an agent that has already been launched from a base
 * nobody can reconstruct afterwards. So only a `git remote` listing that SUCCEEDED and did
 * not name `origin` may take the local-HEAD path - a probe that timed out cannot.
 */
export async function resolveDispatchBase(repoRoot: string, execute: typeof run = run): Promise<string> {
  let lastCommand: DispatchGitResult | null = null;
  const measured: typeof run = async (bin, args, opts) => {
    const started = performance.now();
    const result = await execute(bin, args, opts);
    lastCommand = {
      command: [bin, ...args],
      elapsedMs: Math.round(performance.now() - started),
      timeoutMs: result.timeoutMs ?? opts?.timeoutMs ?? null,
      // `run` uses a synthetic code 1 for killed children and spawn refusals. It is not
      // an exit status Git reported, so retain the signal/uncertainty instead.
      exitCode: result.outcomeUnknown || result.signal || result.overflowed || result.childPid === null
        ? null : result.code,
      signal: result.signal ?? null,
      timedOut: result.timedOut ?? false,
      outcomeUnknown: result.outcomeUnknown,
      overflowed: result.overflowed,
    };
    return result;
  };
  const origin = await originConfigured(repoRoot, measured);
  if (!origin.ok) {
    throw new DispatchBaseError(
      `could not determine whether ${repoRoot} has an origin remote: ${origin.reason} - ` +
        "nothing was provisioned, so this can be retried",
      repoRoot, lastCommand,
    );
  }
  // A local-only repository is ordinary - a scratch checkout, a fixture, a repo whose
  // remote was never added. Its local HEAD is the only base that exists, so it is not a
  // fallback so much as the whole answer.
  if (!origin.value) {
    const head = await headCommit(repoRoot);
    if (!head) {
      throw new Error(
        `${repoRoot} has no origin remote and its exact HEAD commit could not be resolved`,
      );
    }
    return head;
  }
  const fresh = await freshRemoteDefaultSha(repoRoot, measured);
  if (!fresh.ok) {
    throw new DispatchBaseError(
      `could not freeze ${repoRoot}'s remote default branch: ${fresh.reason} - ` +
        "nothing was provisioned, so this can be retried",
      repoRoot, lastCommand,
    );
  }
  return fresh.value;
}

/** The exact commit each of a task's repositories will be provisioned at, by slot. */
export interface TaskDispatchBases {
  /** Slot 0, the task's own repository. */
  primary: string;
  /** Slot n+1, aligned index-for-index with `task.extraRepos`. */
  extras: string[];
}

/**
 * Freeze every repository's base BEFORE the first worktree is taken.
 *
 * A multi-repository task is all-or-nothing, and resolving lazily inside the provisioning
 * loop would break that in the one case it matters: the second repository's fetch fails,
 * the first repository's lease already exists, and the unwind has to return a tree that
 * should never have been taken. Resolving up front makes a fetch failure cost an error and
 * nothing else.
 *
 * Sequential and memoized rather than concurrent. Two fetches racing in one repository
 * contend for the same lock file for no benefit, and a task may legitimately attach the
 * same repository twice; one resolution per distinct root, in a fixed order, keeps both the
 * cost and the failure order predictable.
 */
export async function resolveTaskBases(
  repoRoots: { primary: string; extras: readonly string[] },
  /** The verified `options.baseSha`, which pins the PRIMARY repository only. */
  pinned: string | null,
  resolve: (repoRoot: string) => Promise<string> = resolveDispatchBase,
): Promise<TaskDispatchBases> {
  const frozen = new Map<string, string>();
  const forRepo = async (repoRoot: string): Promise<string> => {
    const already = frozen.get(repoRoot);
    if (already) return already;
    const resolved = await resolve(repoRoot);
    frozen.set(repoRoot, resolved);
    return resolved;
  };
  // A pin names one commit in one repository. It cannot mean anything in another, so an
  // attached repository resolves its own remote default even on a pinned dispatch - the
  // same rule the old code stated by passing `null` for every secondary.
  const primary = pinned ?? (await forRepo(repoRoots.primary));
  const extras: string[] = [];
  for (const repoRoot of repoRoots.extras) extras.push(await forRepo(repoRoot));
  return { primary, extras };
}

/**
 * Confirm a caller's pinned base is a real commit in this repository, and return it.
 *
 * FULL ids only. A short id or a ref name would resolve here and still be the wrong
 * contract: `main` means a different commit an hour later, which is precisely the drift a
 * pinned base exists to remove, and a caller that persisted "main" would have no record of
 * what its member actually started from. So the id has to name one immutable object and
 * `rev-parse` has to hand back that same object - anything else is refused rather than
 * quietly resolved to something near it.
 */
export async function verifyPinnedBase(repoRoot: string, baseSha: string): Promise<string> {
  if (!/^[0-9a-f]{40}$/.test(baseSha)) {
    throw new Error(`pinned base "${baseSha}" is not a full 40-character commit id`);
  }
  const r = await run(
    "git",
    ["-C", repoRoot, "rev-parse", "--verify", "--quiet", `${baseSha}^{commit}`],
    { timeoutMs: GIT_PREFLIGHT_TIMEOUT_MS },
  );
  // `--quiet` makes a genuine miss an exit 1 with empty stderr, which is exactly the shape a
  // killed child arrives in. Refusing a caller's pinned base is a claim about THEIR commit,
  // so it has to come from git having actually looked.
  if (r.outcomeUnknown) {
    throw gitNeverAnswered(`whether ${baseSha} is a commit in ${repoRoot}`, r);
  }
  const resolved = r.stdout.trim();
  if (r.code !== 0 || resolved !== baseSha) {
    throw new Error(`pinned base ${baseSha} is not a commit in ${repoRoot}`);
  }
  return baseSha;
}

/**
 * Give a task its own isolated tree. Native pooling is the default; a repository whose
 * native policy is disabled or positively refuses an acquisition gets a disposable Git
 * worktree. Either way the tree starts on a fresh `harness/<slug>` branch. An ambiguous native
 * outcome fails closed.
 *
 * `baseSha` pins the tree's starting point. Absent, the current exact HEAD is captured before
 * either provider runs. Both providers start from that immutable commit, because a member
 * that silently started somewhere else is not comparable with its siblings.
 */
export async function provisionWorktree(
  repoRoot: string,
  taskId: string,
  slug: string,
  shortId: string,
  /** The exact commit the tree must start at, verified by `verifyPinnedBase` already. */
  baseSha: string | null = null,
  /**
   * Which of the task's repos this is: 0 is the primary, n > 0 the nth attached secondary.
   *
   * It exists to identify the durable native owner and make the Git fallback destination
   * unique. The fallback path was keyed on the task alone, so a task attaching two repos
   * provisioned the first and then ran
   * `git worktree add` against a directory that already existed. Keyed on the slot rather
   * than on the repo's basename because two attached repos can share one (`~/a/api` and
   * `~/b/api`), while the slot is unique by construction and persisted as the entry's
   * `position`, so the path stays stable across restarts.
   *
   * Defaulted to 0, whose fallback destination is byte-identical to what it always was.
   */
  slot = 0,
  manager?: WorktreeManager,
  abandoned?: () => boolean,
): Promise<ProvisionedWorktree> {
  const check = await run("git", ["-C", repoRoot, "rev-parse", "--is-inside-work-tree", "--is-bare-repository"], {
    timeoutMs: GIT_PREFLIGHT_TIMEOUT_MS,
  });
  // Asked BEFORE `code`, because a killed child and a git that answered "no" are the same
  // `code: 1` with the same empty stdout - see `gitNeverAnswered`.
  if (check.outcomeUnknown) {
    throw gitNeverAnswered(`whether ${repoRoot} is a git repository`, check);
  }
  if (check.code !== 0 || check.overflowed || !check.stdout.trim().split("\n").includes("true")) {
    throw new Error(`${repoRoot} is not a git repository`);
  }

  const exactBase = baseSha ?? await headCommit(repoRoot);
  if (!exactBase) throw new Error(`could not resolve the exact HEAD commit in ${repoRoot}`);

  if (manager) {
    const acquired = await manager.acquire({
      repositoryPath: repoRoot,
      baseSha: exactBase,
      owner: { kind: "task", key: taskOwnerKey(taskId, slot) },
      awaitingDomainRecord: true,
      runClaim: true,
      ...(abandoned ? { abandoned } : {}),
    });
    if (acquired.outcome === "acquired") {
      return {
        path: acquired.lease.path,
        // The allocator grants every slot detached, which is its proof that no earlier task's
        // branch came with it. The task's own branch is therefore cut here, after the grant.
        branch: await startTaskBranch(acquired.lease.path, slug, shortId),
        provider: "mission",
        leaseId: acquired.lease.leaseId,
        baseSha: acquired.lease.baseSha,
        ...(acquired.claimWarning ? { claimWarning: acquired.claimWarning } : {}),
      };
    }
    if (acquired.outcome === "outcomeUnknown") {
      throw new Error(
        `native worktree acquisition outcome is unknown for ${repoRoot}: ${acquired.reason}`,
      );
    }
    if (!/disabled for this repository/.test(acquired.reason)) {
      console.warn(
        `[mission-control] native worktree in ${repoRoot} was not acquired: ${acquired.reason}` +
          " - falling back to a throwaway git worktree",
      );
    }
  }

  mkdirSync(WORKTREES_DIR, { recursive: true });
  const path = worktreeSlotPath(taskId, slot);
  // Deliberately the SAME branch name in every repo the task touches. They live in
  // different repositories, so they cannot collide, and one name across the set is what
  // makes the resulting pull requests legible as one piece of work.
  //
  // A native lease can land on a numbered name, or stay detached, when this one is taken or
  // refused there. The manifest reads the provisioned branches rather than assuming one name.
  const branch = taskBranchName(slug, shortId);
  // A managed return that may still be removing an earlier generation at this exact path owns
  // it until that removal is settled; a new registration here could be mistaken for it. The
  // intent records the canonical path this function returns, so compare that spelling too.
  if (managedRemovalPendingAt(path) || managedRemovalPendingAt(join(realpathSync(WORKTREES_DIR), basename(path)))) {
    throw new Error(`a managed checkout removal at ${path} is not settled yet; retry once Session history shows it returned or held`);
  }
  const add = await run(
    "git",
    ["-C", repoRoot, "worktree", "add", path, "-b", branch, exactBase],
    { timeoutMs: 60000 },
  );
  if (add.code !== 0) throw new Error(`git worktree add failed: ${add.stderr.trim() || "unknown"}`);
  const real = realpathSync(path);
  if (baseSha) {
    try {
      await verifyHeadIs(real, baseSha);
    } catch (err) {
      // Same rule as the pool arm: this tree exists on disk but no task will ever record
      // it, so tear it down here rather than leave an unreferenced worktree and branch
      // behind. `teardownWorktree` is the one owner of that removal, and a removal that
      // itself fails rides along with the real cause instead of replacing or hiding it -
      // somebody has a directory to delete by hand.
      const cause = err instanceof Error ? err.message : String(err);
      const cleanup = await teardownWorktree({
        repoRoot, worktreePath: real, branch, provider: "git", homeName: null,
      }, undefined, undefined, manager).then(() => null, (e: unknown) => (e instanceof Error ? e.message : String(e)));
      throw new Error(cleanup ? `${cause} - and its worktree could not be removed: ${cleanup}` : cause);
    }
  }
  manager?.reportCheckoutChange(real, "created");
  return { path: real, branch, provider: "git", leaseId: null, baseSha: exactBase };
}

/**
 * Where the git fallback puts slot `n`'s tree.
 *
 * Slot 0 is `WORKTREES_DIR/<taskId>` - the path this has always used, unchanged so that
 * every single-repo task, every row written before multi-repo tasks existed, and startup
 * reconciliation all resolve exactly as before.
 *
 * A cross-phase contract: teardown and reconciliation read the RECORDED `worktree_path`
 * rather than recomputing it here, so nothing may renumber a provisioned entry's position
 * without also moving its tree.
 */
export function worktreeSlotPath(taskId: string, slot: number): string {
  return join(WORKTREES_DIR, slot === 0 ? taskId : `${taskId}-${slot}`);
}

/**
 * The checkout's current branch, null when HEAD is detached, or undefined when it cannot be read.
 * `symbolic-ref -q` exits 1 for a detached HEAD and with another status for an error, so a failed
 * read is never mistaken for a detached checkout.
 */
export async function headBranch(dir: string): Promise<string | null | undefined> {
  const r = await run("git", ["-C", dir, "symbolic-ref", "--short", "-q", "HEAD"], {
    timeoutMs: GIT_PREFLIGHT_TIMEOUT_MS,
  });
  const branch = r.stdout.trim();
  if (r.code === 0 && branch) return branch;
  return r.code === 1 ? null : undefined;
}

/**
 * The full object id a freshly provisioned tree stands on, or null if it cannot be read.
 *
 * Null is "unknown", which is the same thing the column already means for every task
 * dispatched before it existed - and it is the only honest answer here. Every rule that
 * consumes a baseline compares a later head against it, so a fabricated value would be
 * indistinguishable from a measured one and would report an untouched repo as changed (or
 * the reverse). A failure to read HEAD is deliberately NOT fatal: the tree is provisioned
 * and the agent can work in it, and refusing the whole dispatch over a baseline that is
 * only consumed by later phases would trade a working session for a bookkeeping field.
 */
export async function headCommit(dir: string): Promise<string | null> {
  const r = await run("git", ["-C", dir, "rev-parse", "HEAD"], {
    timeoutMs: GIT_PREFLIGHT_TIMEOUT_MS,
  });
  const sha = r.stdout.trim();
  return r.code === 0 && FULL_SHA.test(sha) ? sha : null;
}

/**
 * Tear down a task's live resources (best-effort): close the terminal home it was
 * dispatched into and return/remove its worktree + throwaway branch. Provider-aware so a
 * provider-owned lease is returned through its recorded provider rather than leaked or
 * bypassed with a bare `git worktree remove`.
 *
 * `terminalResourceId` addresses the recorded home through its backend. A name alone
 * cannot authorize closing a multiplexer resource.
 */
export async function teardownWorktree(
  task: {
    kind?: Task["kind"];
    workspaceKind?: Task["workspaceKind"];
    taskId?: string;
    /** `Task.id` when the full durable task is passed. */
    id?: string;
    repoRoot: string;
    worktreePath: string | null;
    branch: string | null;
    provider: WorktreeProvider | null;
    worktreeLeaseId?: string | null;
    baseSha?: string | null;
    /** Position when this shape names one tree during provisioning unwind. */
    position?: number;
    homeName: string | null;
    /** Actual creator, including Automatic launches; null/absent keeps legacy Automatic. */
    homeBackend?: string | null;
    terminalResourceId?: string | null;
    /**
     * The task's secondary repos, when it has any. Optional so the handful of callers that
     * build this shape by hand for a single tree - provisioning's own unwind paths - stay
     * unchanged; a `Task` satisfies it as-is and gets the whole collection torn down.
     */
    extraRepos?: readonly {
      repoRoot: string;
      worktreePath: string | null;
      branch: string | null;
      provider: WorktreeProvider | null;
      worktreeLeaseId?: string | null;
      baseSha?: string | null;
    }[];
  },
  legacy: LegacyTreehouseService = new LegacyTreehouseService(),
  /** Startup reconciliation remains a background scheduling hint for focused test seams. */
  _priority: "foreground" | "background" = "foreground",
  /** The daemon's singleton allocator. Required only when a recorded provider is `mission`. */
  manager?: WorktreeManager,
  /** Automatic lifecycle policy, checked before home cleanup and each destructive provider boundary. */
  beforeReturn?: (path: string) => Promise<string | null>,
  /**
   * Automatic retention supplies its orphaned-checkout proofs and any native return targets
   * against which it archived local work.
   */
  extensions: TeardownExtensions = {},
): Promise<void> {
  // Every tree the task holds, primary first. Each is attempted even if an earlier one
  // failed, and the failures are reported together: stopping at the first would leave the
  // remaining trees leased or on disk with nothing left that will ever come back for them.
  //
  // A single-repo task has no extras, so this is one entry and one error message, exactly
  // as it was before.
  const taskId = task.taskId ?? task.id ?? null;
  const trees = taskHasRepository(task) ? [
    {
      repoRoot: task.repoRoot,
      worktreePath: task.worktreePath,
      branch: task.branch,
      provider: task.provider,
      worktreeLeaseId: task.worktreeLeaseId ?? null,
      baseSha: task.baseSha ?? null,
      taskId,
      position: task.position ?? 0,
    },
    ...(task.extraRepos ?? []).map((entry, index) => ({
      repoRoot: entry.repoRoot,
      worktreePath: entry.worktreePath,
      branch: entry.branch,
      provider: entry.provider,
      worktreeLeaseId: entry.worktreeLeaseId ?? null,
      baseSha: entry.baseSha ?? null,
      taskId,
      position: index + 1,
    })),
  ] : [];
  const checkHibernated = () => {
    const owner = hibernatedTaskOwningAny({
      taskId,
      paths: trees.map((tree) => tree.worktreePath),
      allowHibernatedTaskId: extensions.allowHibernatedTaskId,
    });
    if (owner) throw new Error(hibernatedWorktreeRefusal(owner));
  };
  checkHibernated();
  // A repository-free resident can still own a terminal home.
  if (task.homeName) {
    // A newly unsafe tree keeps the home as well as the checkout. Check the whole
    // collection before closing their shared home, then check again at each provider.
    for (const tree of trees) {
      if (!tree.worktreePath) continue;
      const sweep = beforeReturn && tree.provider === "git" ? extensions.disposableIgnored?.(tree.worktreePath) : undefined;
      const blocked = await (sweep ? sweep.guard() : beforeReturn?.(tree.worktreePath));
      if (blocked) throw new Error(blocked);
    }
    if (extensions.beforeHomeClose?.() === false) throw new Error("the terminal must be preserved");
    const killed = await killHome(task.homeName, undefined, task.homeBackend ?? null, task.terminalResourceId ?? null);
    if (!killed.ok) {
      // A refused close is harmless only when the recorded resource is proved absent.
      // Keep the checkout when the terminal is live or its identity cannot be checked.
      const alive = await homeAlive(task.homeName, configuredTerminalDeps, task.homeBackend ?? null, task.terminalResourceId ?? null);
      if (alive !== false && !(await extensions.homeAbsent?.())) {
        throw new Error(`${killed.error ?? `could not close terminal home '${task.homeName}'`}; worktree preserved`);
      }
    }
  }
  if (!trees.length) return;
  // Freeze change evidence after the agent is stopped, before any checkout is removed.
  // Resource cleanup may clear paths and baselines; that cannot make unshipped work vanish.
  const source = taskId ? getDurableTask(taskId) : undefined;
  const binding = source && taskWorkEpisodeForTask(source.id);
  if (source && binding && source.extraRepos.length > 0) {
    const refs = taskRepoRefs(source);
    const changes = await Promise.all(refs.map(async ref => {
      if (!ref.worktreePath || !trees.some(tree => tree.worktreePath === ref.worktreePath)) {
        return binding.repoChanges?.find(v => v.repoRoot === ref.repoRoot) ?? { repoRoot: ref.repoRoot, verdict: "unknown" as const };
      }
      const head = await headCommit(ref.worktreePath);
      return { repoRoot: ref.repoRoot, verdict: head === null ? "unknown" as const : repoChangeVerdict(ref, { prUrl: null, headSha: head }) };
    }));
    const current = getDurableTask(source.id);
    if (!current || JSON.stringify(taskRepoRefs(current)) !== JSON.stringify(refs) || !recordTaskRepoChanges(binding, changes, true)) {
      throw new Error("task repository ownership changed before cleanup");
    }
  }
  checkHibernated();
  const failures: string[] = [];
  const reclaimed: string[] = [];
  for (const tree of trees) {
    await teardownOneWorktree(tree, legacy, manager, beforeReturn, extensions).then(
      () => {
        if (tree.worktreePath) reclaimed.push(tree.worktreePath);
      },
      (err: unknown) => {
        failures.push(err instanceof Error ? err.message : String(err));
      },
    );
  }
  // The reclaimed set rides on the error so a caller can clear exactly the trees that came
  // back. Without it a partial failure reads as a total one and the row goes on naming
  // worktrees that no longer exist - see `releasedTaskResources`.
  if (failures.length > 0) throw new WorktreeTeardownError(failures.join("; "), reclaimed);
}

/** See `teardownWorktree`'s `extensions`. */
export interface TeardownExtensions {
  /** Recheck the caller's cleanup authority immediately before closing a terminal. */
  beforeHomeClose?: () => boolean;
  /** A deferred launch can delete an unused, unchanged fallback branch after returning the tree. */
  deleteFallbackBranch?: boolean;
  /** Delete or move to evidence the preflight's ignored entries, before the strict removal guard. */
  disposableIgnored?: (path: string) => { guard: () => Promise<string | null>; preserve: () => Promise<void> } | undefined;
  /** The exact reset plan used to exclude locally preserved files from the archive. */
  retainedUnder?: ReadonlyMap<string, NativeReturnRetention>;
  /** Recheck retention ownership after a lease-owned reset changes the claimed Git state. */
  beforeLeaseCleanup?: (path: string) => Promise<string | null>;
  /**
   * A disposable Git checkout Git no longer knows cannot be removed by `git worktree remove`.
   * Called after `beforeReturn` passes; `removed`/`absent` means the exact slot directory is
   * gone and the tree counts as released, `registered` hands it back to the ordinary path.
   * Throws to refuse, and the tree keeps its record.
   */
  unregistered?: (path: string) => Promise<"removed" | "absent" | "registered">;
  /** A refused home close is harmless when this positively proves the home absent. */
  homeAbsent?: () => Promise<boolean>;
  /**
   * Automatic worktree cleanup's reversible stage: move a disposable Git checkout that passed
   * every automatic guard into the holding area with `git worktree move`, in place of
   * `git worktree remove`. Throws to refuse, and the tree keeps its record. `beforeMove` is the
   * return guard again, run by the holding area after its preparation and immediately before
   * the move, so a process or a change arriving meanwhile refuses it.
   */
  holdCheckout?: (path: string, repoRoot: string, beforeMove: () => Promise<string | null>) => Promise<void>;
  /**
   * Explicit operator cancel or delete of one specific hibernated task may authorize tearing down
   * that exact task's own worktrees; any other hibernated owner is still refused.
   */
  allowHibernatedTaskId?: string;
}

/**
 * A teardown in which at least one of a task's trees could not be reclaimed.
 *
 * It carries the paths that DID come back, which is the whole reason it is a type rather
 * than a plain Error. `teardownWorktree` attempts every tree even after one fails, so a
 * failure is no longer all-or-nothing - and a caller that treated it as such would leave
 * the row claiming trees that are already gone, and a retry would re-issue release against a
 * resource the provider has already taken back.
 */
export class WorktreeTeardownError extends Error {
  constructor(message: string, readonly reclaimed: readonly string[]) {
    super(message);
    this.name = "WorktreeTeardownError";
  }
}

/** The worktrees a failed teardown did manage to reclaim; everything, on any other error. */
export function reclaimedFrom(error: unknown): readonly string[] {
  return error instanceof WorktreeTeardownError ? error.reclaimed : [];
}

/**
 * The provisioning fields a task should be left holding after a teardown.
 *
 * `reclaimed` is the set of worktree paths that actually came back, or `null` for the
 * ordinary case where every one of them did. A tree that came back has its record cleared;
 * a tree that did not KEEPS it, because a row that stopped naming a worktree still standing
 * is a row nothing can ever reclaim.
 *
 * One function rather than the same five-field literal at each of the six teardown sites.
 * That duplication has now been the cause of two separate defects - a site that forgot
 * `baseSha`, and a site that forgot the collection entirely - and partial reclaim makes the
 * rule too subtle to restate correctly by hand.
 *
 * The repo SET always survives, for both the primary and the secondaries: `repoRoot` stays
 * while the worktree facts go. That is what lets a reclaimed multi-repo task be dispatched
 * again as the task the operator filed rather than silently becoming a single-repo one.
 */
export function releasedTaskResources(
  task: Pick<
    Task,
    "worktreePath" | "branch" | "provider" | "worktreeLeaseId" | "baseSha" | "extraRepos"
  >,
  reclaimed: readonly string[] | null,
): Pick<
  Task,
  "worktreePath" | "branch" | "provider" | "worktreeLeaseId" | "baseSha" | "extraRepos"
> {
  // A tree with no recorded path has nothing to reclaim and nothing to keep.
  const gone = (path: string | null): boolean =>
    path === null || reclaimed === null || reclaimed.includes(path);
  return {
    worktreePath: gone(task.worktreePath) ? null : task.worktreePath,
    branch: gone(task.worktreePath) ? null : task.branch,
    provider: gone(task.worktreePath) ? null : task.provider,
    worktreeLeaseId: gone(task.worktreePath) ? null : task.worktreeLeaseId,
    // The primary's baseline is a fact about the primary's tree, so it goes with it.
    baseSha: gone(task.worktreePath) ? null : task.baseSha,
    extraRepos: task.extraRepos.map((entry) =>
      gone(entry.worktreePath)
        ? {
            ...entry,
            worktreePath: null,
            branch: null,
            provider: null,
            worktreeLeaseId: null,
            baseSha: null,
          }
        : entry,
    ),
  };
}

/** A timed-out terminal may leave a process in a fallback checkout after its wrapper exits. */
export async function inactiveTerminalCheckoutBlocker(
  path: string,
  provider: WorktreeProvider | null | undefined,
  inspectOccupancy = inspectWorktreeOccupancy,
): Promise<string | null> {
  const unsafe = await worktreeReturnBlocker(path, { fetch: true });
  if (unsafe || provider === "mission") return unsafe; // Native leases verify occupancy before reset.
  const occupancy = (await inspectOccupancy([path])).get(path);
  if (occupancy?.status !== "known" || occupancy.occupants.length) return "checkout is occupied or occupancy is unknown";
  // An editor may write or commit and exit before the scan observes it. Compare the
  // checkout again against the just-refreshed refs before handing it back for removal.
  return worktreeReturnBlocker(path);
}

/** One tree's return-or-remove, provider-aware. See `teardownWorktree` for the policy. */
async function teardownOneWorktree(
  task: {
    taskId: string | null;
    position: number;
    repoRoot: string;
    worktreePath: string | null;
    branch: string | null;
    provider: WorktreeProvider | null;
    worktreeLeaseId: string | null;
    baseSha: string | null;
  },
  legacy: LegacyTreehouseService,
  manager?: WorktreeManager,
  beforeReturn?: (path: string) => Promise<string | null>,
  extensions: TeardownExtensions = {},
): Promise<void> {
  if (!task.worktreePath) return;
  // Read once so every provider check and diagnostic names the same requested path.
  const worktreePath = task.worktreePath;
  const hibernatedBlocker = (): string | null => {
    const owner = hibernatedTaskOwningAny({
      taskId: task.taskId,
      leaseId: task.worktreeLeaseId,
      paths: [worktreePath],
      allowHibernatedTaskId: extensions.allowHibernatedTaskId,
    });
    return owner ? hibernatedWorktreeRefusal(owner) : null;
  };
  const initialHibernated = hibernatedBlocker();
  if (initialHibernated) throw new Error(initialHibernated);
  const sweep = beforeReturn && task.provider === "git" ? extensions.disposableIgnored?.(worktreePath) : undefined;
  const blocked = await (sweep ? sweep.guard() : beforeReturn?.(worktreePath));
  if (blocked) throw new Error(blocked);
  if (beforeReturn && extensions.unregistered && task.provider === "git" &&
      (await extensions.unregistered(worktreePath)) !== "registered") return;
  if (sweep && beforeReturn) {
    await sweep.preserve();
    const remaining = await beforeReturn(worktreePath);
    if (remaining) throw new Error(remaining);
  }

  if (task.provider === "mission") {
    if (!manager) throw new Error("native worktree manager is unavailable");
    if (!task.taskId || !task.worktreeLeaseId) {
      throw new Error("native task worktree is missing its task or lease identity");
    }
    const owner = { kind: "task" as const, key: `${task.taskId}:${task.position}` };
    const lookup = manager.lookupLease({
      leaseId: task.worktreeLeaseId,
      path: worktreePath,
      owner,
    });
    if (lookup.state === "missing" || lookup.state === "mismatch") {
      throw new Error(
        lookup.state === "missing"
          ? "native task lease is unknown"
          : `native task lease is stale: ${lookup.reason}`,
      );
    }
    const { beforeLeaseCleanup } = extensions;
    const released = await manager.release(lookup.lease, {
      ownerAuthorized: true,
      allowHibernatedTaskId: extensions.allowHibernatedTaskId,
      retainedUnder: extensions.retainedUnder?.get(worktreePath),
      beforeReset: beforeReturn ? () => beforeReturn(worktreePath) : undefined,
      beforeLeaseCleanup: beforeLeaseCleanup && (() => beforeLeaseCleanup(worktreePath)),
    });
    if (released.outcome === "released" || released.outcome === "alreadyReleased") {
      // The return detaches the slot and leaves every branch behind. Drop the starting branch
      // when the work never used it, so finished tasks do not leave an empty name each.
      if (task.branch) await deleteUnusedTaskBranch(task.repoRoot, task.branch, task.baseSha);
      return;
    }
    throw new Error(`native worktree release ${released.outcome}: ${released.reason}`);
  }

  if (task.provider === "treehouse") {
    if (!task.taskId) throw new Error(`legacy Treehouse task owner is missing for ${worktreePath}`);
    const returned = await legacy.executeReturn({
      kind: "task",
      id: task.taskId,
      position: task.position,
      path: worktreePath,
      leaseId: task.worktreeLeaseId,
    }, beforeReturn ? () => beforeReturn(worktreePath) : undefined, {
      allowHibernatedTaskId: extensions.allowHibernatedTaskId,
    });
    if (returned.outcome !== "returned") {
      throw new Error(
        `legacy Treehouse cleanup refused for ${task.repoRoot} at ${worktreePath} ` +
          `(provider treehouse, lease ${task.worktreeLeaseId ?? "missing"}): ${returned.reason}`,
      );
    }
    return;
  }
  if (beforeReturn && extensions.holdCheckout) {
    await extensions.holdCheckout(worktreePath, task.repoRoot, async () => hibernatedBlocker() ?? await beforeReturn(worktreePath));
    if (!(await pathAbsent(worktreePath))) throw new Error("the checkout's move to the holding area could not be verified");
    manager?.reportCheckoutChange(worktreePath, "removed");
    return;
  }
  const finalHibernated = hibernatedBlocker();
  if (finalHibernated) throw new Error(finalHibernated);
  const removeOptions = beforeReturn ? ["--"] : ["--force"];
  const removed = await run("git", ["-C", task.repoRoot, "worktree", "remove", ...removeOptions, worktreePath], {
    env: beforeReturn ? isolatedGitEnvironment() : undefined,
    // Native worktree removal carries the same minute-long budget. Keep fallback teardown
    // aligned so host contention cannot turn a completed archive capture into a false reclaim
    // failure while preserving the bounded, fail-closed outcome when git never answers.
    timeoutMs: 60_000,
  });
  if (removed.code !== 0 || removed.outcomeUnknown || removed.overflowed) {
    if (beforeReturn) throw new Error("automatic Git worktree removal could not be confirmed");
    // Same budget as the dispatch preflight, and for the same reason: on the 4s default a
    // loaded machine turned "the tree is already gone, nothing to reclaim" into a spurious
    // reclaim failure. A non-zero `code` here already covers `outcomeUnknown` (a killed
    // child never exits 0), and both land on the safe side - re-raising git's real
    // complaint about the removal rather than swallowing it.
    const repo = await run("git", ["-C", task.repoRoot, "rev-parse", "--is-inside-work-tree"], {
      timeoutMs: GIT_PREFLIGHT_TIMEOUT_MS,
    });
    if (repo.code !== 0) {
      throw new Error(`git worktree remove failed: ${removed.stderr.trim() || `exit ${removed.code}`}`);
    }
  }
  if (!(await pathAbsent(worktreePath))) {
    throw new Error(`git worktree remove failed: ${removed.stderr.trim() || "checkout absence could not be verified"}`);
  }
  manager?.reportCheckoutChange(worktreePath, "removed");
  // Our git-fallback trees sit on a throwaway `harness/…` branch; drop it so a
  // retry of the same task can recreate it. Never touch a non-harness branch.
  if (!task.branch?.startsWith("harness/")) return;
  if (extensions.deleteFallbackBranch) {
    // A clean checkout can still have operator commits. Only delete this exact direct
    // ref at the provisioning base, and only if Git lists no checkout using it.
    if (task.provider !== "git" || !task.baseSha || !FULL_SHA.test(task.baseSha)) return;
    const branchBlocked = await beforeReturn?.(worktreePath);
    if (branchBlocked) throw new Error(branchBlocked);
    await deleteUnusedTaskBranch(task.repoRoot, task.branch, task.baseSha);
    return;
  }
  if (!beforeReturn) {
    const deleted = await run("git", ["-C", task.repoRoot, "branch", "-D", task.branch], {
      timeoutMs: 15000,
    });
    if (deleted.code !== 0) {
      const exists = await run("git", ["-C", task.repoRoot, "show-ref", "--verify", `refs/heads/${task.branch}`]);
      if (exists.code === 0) {
        throw new Error(`git branch delete failed: ${deleted.stderr.trim() || `exit ${deleted.code}`}`);
      }
    }
  }
}

// ---- pure helpers (unit-tested) ----

/**
 * The repo manifest (`taskRepoManifest`) prepended to a multi-repo task's intent, or the
 * intent unchanged.
 */
export function intentWithRepoManifest(task: Task, standingBlock = "", publishesWhenAsked = false): string {
  const manifest = taskRepoManifest(task, publishesWhenAsked);
  // Manifest, then standing instructions, then the intent - all three, in that order. The
  // manifest names the checkouts these rules are ABOUT, so putting the instructions above it
  // would invert the reason they are next to each other; putting them below the intent would
  // bury the operator's own words under server-owned prose.
  return `${manifest ? `${manifest}\n\n---\n` : ""}${withStandingInstructions(standingBlock, task.intent)}`;
}

/** A filesystem/git-safe slug from a task title - the branch and worktree name. */
export function slugify(title: string): string {
  const out = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 32)
    .replace(/-+$/g, "");
  return out || "task";
}

/**
 * A human-readable session name from a task title - what the card shows.
 *
 * Unlike `slugify` (which the git branch needs, so it is lowercase and hyphenated), this
 * keeps the title's spaces and capitals so the card reads like a heading rather than a slug.
 * What it STRIPS is the backend's business: the rules that used to live here were tmux's
 * target grammar written out a second time, half a file away from the rejection rules in
 * `validateSessionName` that were supposed to agree with them. They are one `NameRules` now,
 * declared by the adapter, and this asks the backend a dispatch would actually land on
 * (`homeNameRules`) rather than assuming which one that is.
 *
 * Still exported and still named for the session, because the composition it is half of -
 * `sessionLabel(deriveTitle(intent))` - is what an untitled dispatch is named by.
 */
export function sessionLabel(title: string, terminalBackend: string | null = null): string {
  return homeNameRules(undefined, terminalBackend).sanitize(title);
}

/**
 * A sensible default task title from the intent: its first non-empty line, title-cased
 * so a dispatch left untitled still names its card like a heading, capped at
 * `TITLE_MAX_CHARS` - the same bound the model tier clamps to, taken from the same
 * constant so the two tiers cannot drift apart.
 *
 * Keeps its own slice-based clamp rather than adopting `titleLine`'s word-boundary cut:
 * this is the fallback, and changing where it cuts is a behaviour change the model tier
 * does not need.
 */
export function deriveTitle(intent: string): string {
  return deriveTaskTitle(intent);
}

/** Which turn one a Pi wrapper with a fallback ran (`shaped` or `original`), or null if it never said. */
function readTurnOneOutcome(stateHome: string): string | null {
  try {
    return readFileSync(turnOneOutcomePath(stateHome), "utf8").trim();
  } catch {
    return null;
  }
}

/**
 * The wrapper a dispatched terminal launch runs: `isolatedAgentArgv` around the agent, with the
 * fallback launch beside it when there is one. Written into `stateHome`.
 */
export function dispatchLaunchArgv(
  cwd: string,
  agentBin: string,
  agentArgs: readonly string[],
  stateHome: string,
  extraEnv: Readonly<Record<string, string>>,
  fallbackAgentArgs: readonly string[] | null,
): string[] {
  return isolatedAgentArgv([agentBin, ...agentArgs], {
    cwd, stateHome, extraEnv,
    fallbackArgv: fallbackAgentArgs ? [agentBin, ...fallbackAgentArgs] : null,
  });
}

/**
 * Spawn the agent under a session name, closing the check-then-spawn race: if a concurrent
 * dispatch claimed the bare name between our listing and our spawn, retry once under the
 * always-unique `name-shortId`. Returns the complete home record for the caller to persist.
 *
 * A backend that cannot be enumerated (`heldHomeNames` answering null) goes straight to the
 * unique name. "We could not ask" is not "the name is free" - taking the bare label on that
 * basis is how two dispatches end up sharing a home, which for a multiplexer means the second
 * agent's prompt is typed into the first agent's pane.
 *
 * Ordinary dispatch and managed terminal handoff share the name-allocation mechanics
 * below, while keeping their command inputs and resource ownership separate.
 */
export async function spawnUniquely(
  baseName: string,
  shortId: string,
  cwd: string,
  agentBin: string,
  agentArgs: readonly string[] = [],
  stateHome?: string,
  terminalBackend: string | null = null,
  /** Capability-rendered launch variables, written into the wrapper beside the isolation. */
  extraEnv: Readonly<Record<string, string>> = {},
  /** The arguments to launch with instead if `agentArgs` would not fit at exec (a shaped Pi turn one). */
  fallbackAgentArgs: readonly string[] | null = null,
  named?: NamedAgentEnvironment,
  deps?: HomeDeps,
  ownsLaunch?: () => boolean,
  beforeSubmit?: (pending: PendingTerminalLaunch) => void,
): Promise<SpawnedHome> {
  const effectiveStateHome = stateHome ?? createDisposableAgentStateHome();
  let pending: ReturnType<typeof retainPendingTerminalHome> | undefined;
  let exitRecord: ReturnType<typeof observeTerminalWrapperExit> | undefined;
  let receipt: string | undefined;
  let submissionRecorded = false;
  let handoff: Awaited<ReturnType<typeof terminalEnvironmentArgv>> | undefined;
  try {
    exitRecord = observeTerminalWrapperExit(effectiveStateHome);
    let argv: string[];
    if (named) {
      handoff = await terminalEnvironmentArgv([agentBin, ...agentArgs], { cwd, stateHome: effectiveStateHome }, named, {
        wrap: (reader) => isolatedAgentArgv(reader, { cwd, stateHome: effectiveStateHome, extraEnv }),
        fallbackArgv: fallbackAgentArgs && [agentBin, ...fallbackAgentArgs],
      });
      argv = handoff.argv;
      pending = retainPendingTerminalHome(effectiveStateHome, RESUME_START_MS, exitRecord.revokeUnstarted);
    } else {
      argv = dispatchLaunchArgv(cwd, agentBin, agentArgs, effectiveStateHome, extraEnv, fallbackAgentArgs);
    }
    // A pane can run its EXIT trap and remove the source before the backend replies.
    receipt = exitRecord.pinReceipt();
    const submit = () => spawnWrappedUniquely(baseName, shortId, cwd, argv, effectiveStateHome, terminalBackend, deps, ownsLaunch);
    if (beforeSubmit) {
      beforeSubmit({ receipt, deadline: pending?.deadline ?? Date.now() + RESUME_START_MS });
      submissionRecorded = true;
      return await withSubmittedTerminalHome(effectiveStateHome, submit);
    }
    return await submit();
  } catch (error) {
    if (error instanceof TerminalLaunchError && error.outcomeUnknown && exitRecord && receipt) {
      pending ??= retainPendingTerminalHome(effectiveStateHome, RESUME_START_MS, exitRecord.revokeUnstarted);
      const record = exitRecord;
      exitRecord = undefined; // The dispatcher takes ownership of both the descriptor and the pin.
      throw new UnconfirmedDispatchError(error.message, { receipt, deadline: pending.deadline }, pending.unstarted, record);
    }
    await handoff?.dispose();
    if (pending) pending.release();
    else cleanupDisposableAgentStateHome(effectiveStateHome);
    throw error;
  } finally {
    if (exitRecord) {
      exitRecord.close();
      if (receipt && !submissionRecorded) discardTerminalReceipt(receipt);
    }
  }
}

class UnconfirmedDispatchError extends TerminalLaunchError {
  constructor(
    message: string,
    readonly pendingTerminal: PendingTerminalLaunch,
    readonly unstarted: Promise<boolean>,
    readonly exitRecord: ReturnType<typeof observeTerminalWrapperExit>,
  ) { super(message, true); }
}

/** Managed counterpart: preparation is the sole command source and owns launch cleanup. */
export async function spawnManagedResume(
  input: ManagedResumeLaunch & { shortId: string; terminalBackend?: string | null },
  deps?: HomeDeps,
): Promise<SpawnedHome> {
  const result = await launchPreparedResume(input, async ({ name, cwd, argv, stateHome }) => ({
    outcome: "launched",
    value: await spawnWrappedUniquely(name, input.shortId, cwd, argv, stateHome, input.terminalBackend ?? null, deps),
  }));
  return { ...result.value, resumeLeaseId: input.prepared.lease.id, launchOutcome: "launched" };
}

/**
 * Shared backend mechanics. Resource ownership stays with the ordinary or managed caller.
 * Exported for the tests that pin what a spawn returns for discovery to find its worker by.
 */
export async function spawnWrappedUniquely(
  baseName: string, shortId: string, cwd: string, argv: string[], stateHome: string,
  terminalBackend: string | null,
  deps?: HomeDeps,
  ownsLaunch?: () => boolean,
): Promise<SpawnedHome> {
  const held = await heldHomeNames(deps, terminalBackend);
  const unique = `${baseName}-${shortId}`;
  const name = held === null || held.has(baseName) ? unique : baseName;

  const first = await launchHome({ name, cwd, argv, sidePane: true }, deps, terminalBackend, ownsLaunch);
  if (first.ok) {
    return { homeName: name, homeBackend: first.backend.id, terminalResourceId: first.resourceId,
      // On every axis: the wrapper always runs from this home, so a pane whose address the
      // backend could not report is still found by the launch it descends from.
      launchStateHome: stateHome,
      launchProcess: first.backend.axis === "emulator" ? await readLaunchProcess(stateHome) : null };
  }
  if (first.outcomeUnknown || name === unique) throw new TerminalLaunchError(first.error, first.outcomeUnknown ?? false);
  const retry = await launchHome(
    { name: unique, cwd, argv, sidePane: true },
    deps,
    terminalBackend,
    ownsLaunch,
  );
  if (retry.ok) {
    return { homeName: unique, homeBackend: retry.backend.id, terminalResourceId: retry.resourceId,
      launchStateHome: stateHome,
      launchProcess: retry.backend.axis === "emulator" ? await readLaunchProcess(stateHome) : null };
  }
  throw new TerminalLaunchError(retry.error, retry.outcomeUnknown ?? false);
}

/**
 * Whether the binary a given agent would launch is resolvable on this machine.
 *
 * Exported for ensemble creation preflight, which refuses to persist a run whose members name a
 * harness that is not installed - the same resolution `dispatch` does at launch, asked once up
 * front so a whole roster fails visibly before any worktree is cut rather than one member at a time.
 */
export async function agentBinPresent(agent: AgentType): Promise<boolean> {
  return hasBin(resolveAgentBin(agent));
}

/** The Dispatcher's dependency seams, named so an owner can late-bind one of them. */
export type DispatcherDeps = NonNullable<ConstructorParameters<typeof Dispatcher>[2]>;
