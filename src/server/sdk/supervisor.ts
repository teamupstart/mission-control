import { guidanceSetupLaunchTools } from "../shaping/guidance/launch-tools.ts";
import { liveRun, LiveRunDraining } from "../live-run.ts";
import { createSdkChildOwner } from "./child-lifetime.ts";
import { managedRestoreState, managedDeparture } from "../managed-episodes.ts";
import { factoryDispatchEnabled } from "../harness/factory.ts";
import { dispatchHarnessUnavailable } from "../harness/dispatch-availability.ts";
import { ResumeDeferred } from "../harness/restore-deferred.ts";
import { FactoryDiagnostic, FactoryMissionToolsError } from "../factory-droid/diagnostics.ts";
import { OPERATOR_INPUT_TOOLS } from "../ask-channel-prompt.ts";
import { canonicalWorktreePath } from "../worktrees/path.ts";
import { reserveWorktreeUse } from "../worktrees/use-reservation.ts";
import type { NamedAgentEnvironment } from "../executables/named-variable.ts";
import { launchAgentEnvironment } from "../agent-environment.ts";
import { residentOpeningForTask, residentOpeningHeld } from "../residents/store.ts";
import { residentRemoteControlLaunch, residentRemoteControlNameForTask } from "../residents/remote-control.ts";
import { estimatedContextDecision, residentContextPreflightForTask, residentNativeCompactionForTask, residentStateForTask, residentSystemBoundaryForTask, systemResidentWakeToolRefusal, type SystemResidentBoundary } from "../residents/launch.ts";
import { voicePracticeLaunch } from "../voice-practice/launch.ts";
import { launchWorkUnitId } from "../work-unit.ts";
import type { PauseRelease } from "../pause/release.ts";
import { taskHasRepository } from "@shared/task.ts";
import { transferForSource, transferRetiredSource, TRANSFER_HOLD_REASON } from "../session-transfers/store.ts";
import { randomUUID } from "node:crypto";
import { darwinCheckIdentity } from "../../../scripts/darwin-process-identity.mjs";
import { existsSync } from "node:fs";
import { basename, resolve } from "node:path";
import { MISSION_SESSION_ID_ENV, SCOUT_SESSION_LOCATOR_ENV, stateDir } from "@shared/harness-runtime.mjs";
import { MISSION_MCP_ALLOWED_CALLS_ENV } from "@shared/mission-mcp-calls.ts";
import { sessionScoutCredentialLocator } from "../scouts/submission-auth.ts";
import { capabilitiesFor, carriesMissionMcp } from "@shared/harness-capabilities.ts";
import { modelBelongsToAnotherHarness } from "@shared/model.ts";
import type {
  AdvisorChoice,
  AgentType,
  PermissionMode,
  RestoringSession,
  SdkSendDisposition,
  Session,
  SessionContextNotice,
  Task,
  ThinkingLevel,
} from "@shared/types.ts";
import type { Registry, SdkSessionRegistration } from "../registry.ts";
import type { RemoteApprovalGate, ResidentMcpLaunch, LaunchedSdkSession, SdkEvent, SdkLaunchReceipt, SdkModelSelector, SdkRemoteControlResult, SdkSessionHandle, SdkTurn, SdkTurnFailure, SessionRequestAnswer } from "../harness/types.ts";
import { sdkFor, transcriptFor } from "../harness/index.ts";
import {
  COPILOT_MISSION_MCP_TOOLS,
  copilotRequirementTools,
  intentMissionMcpTools,
  missionMcpDescriptor,
  missionMcpDescriptorForPipelineTask,
  newPipelineCallerCredential,
  submitWorkTools,
  verifyMissionMcpTools,
  type MissionMcpDescriptor,
} from "../mission-mcp.ts";
import { featureEnabled } from "../feature-flags/index.ts";
import { EDITABLE_INTENT_FLAG_ID, REMOTE_CONTROL_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { sessionSubmitsWork } from "../workflow-engines/submits-work.ts";
import { remoteControlNameForSession, remoteControlSessionName, REMOTE_CONTROL_SDK_MISSING, REMOTE_CONTROL_TIMEOUT_MESSAGE } from "@shared/remote-control.ts";
import { noteKeyFor, SDK_SESSION_ID_PREFIX } from "../registry.ts";
import type { LaunchPresentationInput } from "../launch-presentation.ts";
import { sleep } from "../util/timers.ts";
import {
  CAPACITY_CONTINUATION_PROMPT,
  capacityRetryActivity,
  capacityRetryPlan,
} from "./capacity-retry.ts";
import { listProcessesSnapshot } from "../discovery/processes.ts";
import { reapSessionLeftovers, type LeftoverOptions } from "./session-leftovers.ts";
import { processBirth } from "../util/process-birth.ts";
import {
  confirmHumanEcho,
  confirmReservedInjection,
  expectHumanEcho,
  markHumanEchoCaptured,
  rekeyHumanEchoes,
  releaseHumanEcho,
  releaseInjection,
  reserveInjection,
  type HumanEchoTicket,
} from "../injections.ts";
import { gitInfo } from "../util/git.ts";
import { standingInstructionsForResume } from "../instructions/resume.ts";
import { getTask as getDurableTask, taskIdForSession, taskSessionClosureForSession } from "../db.ts";
import type { RepoTaskSkillRecord, StandingInstructionsDelivery } from "@shared/standing-instructions.ts";
import { noteSessionRestoring, observeSessionRestore, sessionTraceContext } from "../telemetry/index.ts";
import { prepareSessionSkills, refusedSessionSkills, undeliveredSkillProblem } from "../skills/delivery.ts";
import {
  cleanupDisposableAgentStateHome,
  createDisposableAgentStateHome,
  restoreMissingLoopbackToken,
} from "../agent-subprocess-env.ts";
import {
  getSdkSession,
  listSdkSessions,
  recordSdkSessionBinding,
  setSdkSessionConversation,
  recordSdkSessionProcess,
  recordSdkRuntimeClosed,
  sdkSessionIsLive,
  setSdkSessionEffort,
  setSdkSessionModel,
  setSdkSessionPermissionMode,
  setSdkSessionStatus,
  markSdkSessionEndedUnexpectedly,
  clearSdkSessionUnexpectedEnd,
  sdkSessionEndedUnexpectedly,
  noteSdkSessionResumeDeferred,
  clearSdkSessionResumeDeferrals,
  setSdkSessionTurnInProgress,
  upsertSdkSession,
  recordSdkSessionContextFixed,
  lowerSdkSessionContextFixed,
  restoreSdkSessionContextFixed,
  getSdkSessionRemoteControl,
  markSdkSessionRemoteControlUnclosed,
  sdkSessionIdsForTask,
  noteSdkSessionRemoteBridge,
  setSdkSessionRemoteControl,
  type SdkSessionRow,
  type SdkSessionStatus,
} from "./store.ts";

/**
 * What an interrupt FOUND, as distinct from whether the driver took the call.
 *
 * `idle` is the case that needs a name. A driver accepts an interrupt that arrives after its
 * turn already ended, so a successful call is not evidence that anything was stopped - and
 * the follow-through the operator asked for (dropping the messages queued behind that turn)
 * is destructive, so it has to know the difference. See `SdkSupervisor.interrupt`.
 */
export type SdkInterruptOutcome = "interrupted" | "idle";

/** A human prompt whose driver acknowledgement may seed the Goal for this conversation. */
export interface AcceptedGoalPrompt {
  prompt: string;
  noteKey: string;
}

/** Allocate the exact dashboard identity before an SDK driver can invoke launch-scoped MCP. */
export function newSdkSessionId(): string {
  return `${SDK_SESSION_ID_PREFIX}${randomUUID()}`;
}

/**
 * Exported for the tests that pin its authorship record. `recordInjection` matches on exact
 * text, so a test asserting "this delivery was written down" - or that a refused one was not -
 * has to hold the same bytes the supervisor sends, and a second copy is a second thing to
 * drift.
 */
export const RESTART_CONTINUATION_PROMPT =
  "Mission Control restarted while your previous turn was still in progress. " +
  "Continue that work from the current checkout and conversation. Inspect the current " +
  "state before acting, do not repeat completed work, and ask again for any approval or " +
  "input you still need.";

/** Managed Pi SDK dispatch requires a healthy extension even for kinds with no MCP
 * requirement, such as ship and document. Keep that launch policy
 * on restore and /new via the durable task association, without a second setting. */
function requiresInstalledMissionTools(agent: AgentType, taskId: string | null): boolean {
  return taskId !== null && capabilitiesFor(agent).missionTools?.mechanism === "installed-extension";
}

function missionToolCaller(sessionId: string) {
  return { sessionId, locator: sessionScoutCredentialLocator(sessionId) };
}

/** Bind one launch-scoped MCP process to the SDK session Mission Control registered. */
function missionMcpForSession(
  descriptor: MissionMcpDescriptor | null,
  sessionId: string,
  allowedCalls?: readonly string[],
): MissionMcpDescriptor | null {
  if (!descriptor) return null;
  const caller = missionToolCaller(sessionId);
  return {
    ...descriptor,
    env: {
      ...descriptor.env,
      [MISSION_SESSION_ID_ENV]: caller.sessionId,
      [SCOUT_SESSION_LOCATOR_ENV]: caller.locator,
      // A system resident's server makes only its own calls, and none without its credential, so
      // its read-only boundary does not rest on the daemon recognising that credential.
      ...(allowedCalls ? { [MISSION_MCP_ALLOWED_CALLS_ENV]: allowedCalls.join(",") } : {}),
    },
  };
}

/** The Mission MCP calls a launch is held to: Copilot's for a system resident, on either boundary. */
function systemResidentMissionCalls(boundary: SystemResidentBoundary | undefined): readonly string[] | undefined {
  return boundary ? COPILOT_MISSION_MCP_TOOLS : undefined;
}

/** A system resident's calls, else the harness's own scoped subset; undefined keeps every tool. */
function launchMissionCalls(agent: AgentType, boundary: SystemResidentBoundary | undefined): readonly string[] | undefined {
  return systemResidentMissionCalls(boundary) ?? capabilitiesFor(agent).scopedMissionMcp?.calls;
}

/**
 * The size of the last request a resumed conversation sent, from the harness's own transcript
 * (`RuntimeMetaRead.contextTokens`: what occupied the window, input and cache). Read before a
 * resident resumes on a harness that cannot measure itself, so a conversation that has outgrown
 * the window is not resumed into a refusal.
 *
 * - `tokens`: the recorded size, or null when no request is on record, which is an empty
 *   conversation only when the session never had an answered turn.
 * - `unreadable`: the session had an answered turn (`contextRequestRecorded`), but its transcript
 *   could not be found, read, or gave no size: the conversation's size is unknown, not empty.
 */
function resumedRequestSize(row: SdkSessionRow): { tokens: number | null; unreadable: boolean } {
  const known = (tokens: number | null) => ({ tokens, unreadable: tokens === null && row.contextRequestRecorded === true });
  if (!row.agent || !row.agentSessionId || !row.cwd) return known(null);
  try {
    const transcript = transcriptFor({ agent: row.agent });
    const path = transcript?.locateByConversation?.({
      agent: row.agent, id: row.id, cwd: row.cwd, agentSessionId: row.agentSessionId, startedAt: row.createdAt, transcriptPath: null,
    });
    const meta = path ? transcript!.passiveRead(path).meta : null;
    // What that request held, and the response to it, which the next request carries too.
    const held = meta?.contextTokens ?? null;
    return known(held === null ? null : held + (meta?.responseTokens ?? 0));
  } catch (error) {
    console.warn(`[sdk] could not read the resumed conversation's size for ${row.id}:`, error);
    return known(null);
  }
}

/**
 * The launch options that hold a system resident's own harness tools inside its boundary, and
 * refuse its connectors on a wake turn wherever the harness asks before each call.
 */
async function systemResidentLaunch(boundary: SystemResidentBoundary | undefined, missionServer: string | null): Promise<{
  builtinTools?: readonly string[];
  systemSandbox?: true;
  refuseToolCall?: (toolName: string) => string | null;
}> {
  if (!boundary) return {};
  // With no Mission server named, no tool is Mission Control's, so every call is held to the wake rule.
  const refuseToolCall = await systemResidentWakeToolRefusal(boundary.runId, missionServer ?? "");
  return boundary.kind === "builtin-tools"
    ? { builtinTools: boundary.builtinTools, refuseToolCall }
    : { systemSandbox: true, refuseToolCall };
}

/**
 * The Mission tools a launch pre-approves. A system resident's are its own requirement tools, so
 * none of them waits on a permission answer nobody gives when automatic dispatch permissions are
 * off: it relaunches on its own, and a held call would keep its one live run occupied.
 */
function preapprovedMissionToolsFor(boundary: SystemResidentBoundary | undefined, preapproved: readonly string[]): readonly string[] {
  return boundary ? copilotRequirementTools() : preapproved;
}

/** The block a pair with an out-of-band channel carries there, or `""` for one without. */
function outOfBandStandingText(delivery: StandingInstructionsDelivery | undefined): string {
  if (!delivery || delivery.mechanism === "prompt-prefix" || delivery.mechanism === "none") {
    return "";
  }
  return delivery.text;
}

/**
 * The owner of every embedded (SDK-runtime) session: its handle, its row, and its events.
 *
 * IN THE DAEMON, and for the Inspector's two reasons rather than by default. A packaged
 * Electron build never starts the Foreman worker, so a feature living there would silently
 * not exist in the shipped app; and every piece of this state has to survive a restart,
 * which means it has to sit next to the process that owns the database. The Foreman stays
 * HTTP-only and reaches these sessions through routes like any other client.
 *
 * What it is FOR, put another way: `applyDiscovery` exists because the OS can rebuild a
 * pane-backed session, and this exists because nothing can rebuild one of these. There is no
 * process on a tty to re-find - the subprocess is our child, its conversation lives in the
 * harness's own session file, and the only thing that knows the two belong together is the
 * row this class keeps.
 */
/**
 * A resume that could not be confirmed safe NOW, for a reason that can clear by itself. Restore
 * leaves such a row `suspended` for the next restore instead of failing it.
 */

/**
 * How many consecutive restores may defer a row before it is refused like any other failure.
 * Enough to ride out a rebuild or a loaded boot; few enough that a bundle that never builds
 * is reported within a handful of restarts rather than retried, unseen, for ever.
 */
export const MAX_RESUME_DEFERRALS = 3;

/** What the supervisor needs of the daemon's `PauseManager`. */
export interface SupervisorPause extends PauseRelease {
  frozenRefusal(sessionId: string): string | null;
}

/** How often a capacity retry held by a frozen session looks again for the thaw. */
const PAUSED_RETRY_RECHECK_MS = 15_000;

interface CapacityRetry {
  /** Null while a control holds this retry, invalidating even a queued send. */
  token: object | null;
  timer: ReturnType<typeof setTimeout>;
  attempt: number;
  reason: string;
}

/**
 * A write refused because the operator's pause holds the session - its child stopped, or (for an
 * agent with no process of its own, Pi) held without one. Its own type, so a caller that owns
 * unfinished work - the capacity retry - can tell "wait for the resume" from a refusal that ends
 * the work, from the refusal itself rather than by asking the pause again.
 */
class SessionFrozenError extends Error {}

/** The refusal an automated turn meets on a paused session, held or frozen. */
const SESSION_HELD = "this session is paused - its automated turns wait until it resumes";

interface TurnAcceptance {
  observedWorking?: boolean;
  deferredIdle?: boolean;
  deferredDrain?: Extract<SdkEvent, { kind: "turn_done" }>;
  recoverySettled?: boolean;
  capacityFailure?: { reason: string; continuing: boolean; retryScheduled: boolean };
}

// `ps lstart` has whole-second resolution, and Linux derives it from boot time plus elapsed
// ticks, so a driver's own start can read up to a second after the moment it was observed.
const PROCESS_START_SLACK_MS = 2_000;

/** A stored remote session that an earlier run could not confirm closed: off, with its id kept. */
function isUnclosedRemoteControl(stored: { wanted: boolean; bridgeId: string | null } | null | undefined): boolean {
  return !!stored && !stored.wanted && stored.bridgeId !== null;
}

/** How long a session's end waits for its driver to close Remote Control before stopping anyway. */
const REMOTE_CONTROL_END_MS = 5_000;

export class SdkSupervisor {
  /** Live handles by session id. The only reference to a running driver. */
  private handles = new Map<string, SdkSessionHandle>();
  /** Remote Control enables queued or waiting on claude.ai, per session (`setRemoteControl`). */
  private remoteEnabling = new Map<string, number>();
  /** A session-end close in flight, which a second ending stop awaits rather than cutting off. */
  private remoteEnding = new Map<string, Promise<void>>();
  /**
   * The order of Remote Control requests per session: the sequence number of the latest enable and
   * of the latest disable (a session end counts as one). A request overtaken by a newer one of the
   * other kind neither reaches the driver late nor writes its answer over the newer one's.
   */
  private remoteOrder = new Map<string, { enable: number; disable: number }>();
  private remoteSeq = 0;
  /**
   * Resident runs reattaching the remote session of the run they replaced (Phase 6), by the new
   * session's id: the replaced session and that remote session's id. Reserved by `start` as soon as
   * it reads that remote session, so the replaced session cannot close it while the new one is still
   * launching; dropped if that launch fails. Settled by the new session's first enable answer other
   * than a timeout (`settleRemoteHandover`), or by the new session ending first.
   */
  private remoteHandovers = new Map<string, { sessionId: string; bridgeId: string }>();
  /**
   * The handle last adopted for each session id, kept past teardown while its process scans
   * finish. A scan may record a lifetime only for its own handle, so a later adoption under
   * the same id never inherits a predecessor's absence proof.
   */
  private lifetimeOwners = new Map<string, SdkSessionHandle>();
  /**
   * The tail of each session's delivery chain.
   *
   * This is the pane lock's job without the pane: two turns delivered concurrently to one
   * conversation is the same interleaving hazard as two pastes into one composer, minus the
   * screen. Per session rather than global, because sessions are genuinely independent here -
   * unlike panes, which can be nested.
   */
  private sends = new Map<string, Promise<unknown>>();
  private pumps = new Map<string, Promise<void>>();
  /** Disposable state owned until the corresponding driver event stream ends. */
  private stateHomes = new Map<string, string>();
  /**
   * Every checkout an embedded agent has run in since this daemon started, kept after its session
   * ends: what its agent started can outlive the handle (`stopAll` sweeps for it).
   */
  private sessionRoots = new Set<string>();
  /** The sweep `stopAll` started for what the agents left running, which shutdown awaits (`leftoversStopped`). */
  private leftoverSweep: Promise<void> = Promise.resolve();
  /**
   * The fixed part a start counted, held until a turn it sent ends: only then is the transcript's
   * last request known to carry it (`commitContextFixed`). Until then the row holds the smaller of
   * it and the earlier figure (`lowerSdkSessionContextFixed`).
   */
  private pendingContextFixed = new Map<string, number | undefined>();
  private unfinishedTurns = new Map<string, number>();

  hasInFlightWork(): boolean {
    return this.startOwnership.size > 0 || this.acceptingTurns.size > 0
      || [...this.unfinishedTurns.values()].some(count => count > 0);
  }

  /** Restore a missing `loopback-token` file in any live embedded session's disposable home. */
  restoreLiveLoopbackTokens(): number {
    let restored = 0;
    for (const [id, stateHome] of this.stateHomes) {
      if (restoreMissingLoopbackToken(stateHome)) {
        restored += 1;
        console.log(`[launch] restored missing loopback-token for live SDK session ${id}`);
      }
    }
    return restored;
  }
  private acceptingTurns = new Map<string, TurnAcceptance>();
  /** The retiring prefix of unfinishedTurns until the driver reports a cleared binding. */
  private pendingClears = new Map<string, { retiringTurns: number; accepted: boolean }>();
  /**
   * Accepted launch-window prompts held until the driver reports their native Goal key, each
   * with its follow-up's expected-echo ticket (none for the launch prompt itself).
   */
  private pendingLaunchGoalPrompts = new Map<string, Array<{ prompt: string; ticket: HumanEchoTicket | null }>>();
  /** Native key for the original launch generation; absence means a clear discarded it. */
  private launchGoalNoteKeys = new Map<string, string | null>();
  private stopping = new Set<string>();
  private stopPromises = new Map<string, Promise<void>>();
  /** Consecutive capacity failures per session; any turn that ends without one clears it. */
  private capacityAttempts = new Map<string, number>();
  /**
   * A capacity retry waiting for backoff or for its serialized send to start.
   *
   * While one is present the failed turn has NOT been reported complete: the card stays
   * working, the durable row keeps `turn_in_progress` so a restart continues the work, and
   * nothing waiting on the turn (a workflow review, Foreman's completion check) is released
   * with half-done work. `token` lets a fired timer tell whether it is still the current one;
   * `attempt` and `reason` let a control that set the retry aside and then failed re-arm it.
   */
  private capacityRetries = new Map<string, CapacityRetry>();
  /** Exact readable live rows captured once before HTTP starts serving. */
  private preparedRestoreRows: SdkSessionRow[] | null = null;
  /** One serial startup pass, retained so shutdown can join its ownership boundary. */
  private restorePromise: Promise<void> | null = null;
  /** Fresh launches that still own a prospective handle or its cleanup. */
  private startOwnership = new Set<Promise<void>>();
  /** Sessions with a terminal handoff in flight. See `beginHandoff`. */
  private handingOff = new Set<string>();
  /**
   * Sessions whose task is being hibernated (`@shared/hibernation.ts`). Their driver's end is
   * written `hibernated` rather than `exited`, which is the one thing that keeps the row
   * resumable by `wake` and out of every automatic restore.
   */
  private hibernating = new Set<string>();
  /** Hibernated sessions a `wake` is relaunching, so a second Resume cannot launch it twice. */
  private waking = new Set<string>();
  /** Exited sessions `reopenAfterExit` is relaunching, so a second attempt cannot launch it twice. */
  private reopeningExited = new Set<string>();
  /** Deferral counts (`countResumeDeferral`) of the sessions this daemon has already counted once. */
  private resumeDeferrals = new Map<string, number>();
  /**
   * Woken drivers whose task has not been bound back to them yet. One that ends in that window,
   * stopped by a Resume that refused it or exiting on its own, leaves its row `hibernated` as it
   * was before the Resume, so the next Resume can still reopen the conversation. Cleared only by
   * `wakeBound`, once the task is running on it.
   */
  private unboundWakes = new Set<string>();
  /**
   * The conversation each driver has itself reported binding since it was adopted - the
   * driver's own word, never the id the adoption was handed - and who is waiting to hear it.
   */
  private reportedConversations = new Map<string, string>();
  private conversationWaiters = new Map<string, Set<(conversation: string | null) => void>>();
  /**
   * Set once the daemon is going down, and read by the event pump.
   *
   * It decides ONE thing, and that thing is the whole of resume-on-restart: whether a
   * driver ending gets written as `exited` (it finished, or it broke) or as `suspended` (we
   * ended it, and promised to pick it up). Without the distinction, a clean restart would
   * be indistinguishable from an agent that completed, and `reconcileOnStartup` would
   * reclaim the worktree of work that was merely interrupted.
   */
  private shuttingDown = false;
  /** A resident task's pinned MCP set, installed once `ResidentManager` exists. */
  private residentMcp?: (task: Task) => ResidentMcpLaunch | null;

  /** Install the resident MCP reader the resume path renders a resident's servers from. */
  registerResidentMcp(read: (task: Task) => ResidentMcpLaunch | null): void {
    this.residentMcp = read;
  }

  /** The phone inbox's approval gate for one session, installed once the daemon builds it. */
  private remoteApprovals?: (sessionId: string) => RemoteApprovalGate;

  /** Install the phone inbox's approval gate (D22) every launch and relaunch hands its driver. */
  registerRemoteApprovals(gateFor: (sessionId: string) => RemoteApprovalGate): void {
    this.remoteApprovals = gateFor;
  }

  /**
   * The gate a launch hands its driver while the Remote Control preview is on. Read at launch, so a
   * session started with the preview off holds its tool calls as before until its next relaunch.
   * Never for Copilot, which has no Remote Control in this release (D27).
   */
  private remoteApprovalsFor(sessionId: string, systemResident: boolean): { remoteApprovals?: RemoteApprovalGate } {
    if (!this.remoteApprovals || systemResident || !featureEnabled(REMOTE_CONTROL_FLAG_ID)) return {};
    return { remoteApprovals: this.remoteApprovals(sessionId) };
  }

  constructor(
    private readonly registry: Registry,
    private readonly deps: {
      missionMcpDescriptor?: typeof missionMcpDescriptor;
      verifyMissionMcpTools?: typeof verifyMissionMcpTools;
      processSnapshot?: typeof listProcessesSnapshot;
      /** Stops what the sessions' agents left running when the daemon goes down. Absent, `reapSessionLeftovers`. */
      reapLeftovers?: (roots: readonly string[], options: LeftoverOptions) => ReturnType<typeof reapSessionLeftovers>;
      /**
       * The daemon's `PauseManager`: why a write must not reach a frozen child, and the thaw
       * every stop starts with. Absent, nothing is ever frozen, so neither has anything to do.
       */
      pause?: SupervisorPause;
    } = {},
  ) {}

  /**
   * Read and classify persisted SDK rows once, before the first HTTP snapshot can answer.
   *
   * Resumable entries are inert display projections. Concluded mission runs enter ordinary
   * eviction without a driver, so no unrelated restore can postpone their removal. Calling this twice
   * returns the same prepared count and never re-reads SQLite or republishes a row, which is
   * what prevents one daemon from launching the same conversation twice.
   */
  prepareRestore(): number {
    if (this.preparedRestoreRows !== null) return this.preparedRestoreRows.length;
    const prepared: SdkSessionRow[] = [];
    for (const row of listSdkSessions()) {
      if (row.status === null) {
        // Written by a build that knows a status this one does not. Left exactly as it is:
        // failing a row we cannot read would discard a session a newer daemon could resume.
        console.warn(
          `[sdk] leaving ${row.id} alone: unreadable status ${JSON.stringify(row.statusRaw)}`,
        );
        continue;
      }
      if (!sdkSessionIsLive(row) || transferForSource(row.id) || transferRetiredSource(row.id)) continue;
      const launchTask = row.taskId ? getDurableTask(row.taskId) : null;
      if (launchTask?.status === "hibernated" && launchTask.hibernation?.sessionId === row.id) {
        // The daemon stopped between recording a hibernation and its driver ending, or between
        // a Resume relaunching it and the task taking it back. The operator's last word was
        // hibernate, so the row says so and waits for their Resume rather than coming back.
        setSdkSessionStatus(row.id, "hibernated");
        continue;
      }
      if (launchTask?.status === "cancelled" && launchTask.sessionId !== row.id && !taskIdForSession(row.id)
        && !this.registry.outcomePrecedesSessionWork(launchTask, row.id)) {
        // task_id is launch provenance, not current ownership. Reuse by another task
        // wins over that history, as does a retained pointer or a newer work episode
        // (Reset & clear cancels the old task while keeping the replacement agent).
        // A detached cancellation with no owner must not launch or receive continuation.
        setSdkSessionTurnInProgress(row.id, false);
        this.registerAndEvict(row, "cancelled task no longer owns this session", "exited");
        continue;
      }
      const episodeState = managedRestoreState(row.id);
      if (episodeState && (episodeState !== "live" || row.status !== "suspended")) {
        // Still marked live: the previous daemon died without suspending it, so its end was
        // unexpected rather than one anybody asked for.
        if (episodeState === "live" || episodeState === "recoverable") markSdkSessionEndedUnexpectedly(row.id);
        managedDeparture(row.id);
        setSdkSessionStatus(row.id, "exited");
        continue;
      }
      const closure = taskSessionClosureForSession(row.id);
      const completedTask = closure ? getDurableTask(closure.taskId) : null;
      if (completedTask?.status === "done" && completedTask.sessionId === row.id) {
        // Completion survived the interruption. Do this before serial restore can wait on
        // an unrelated driver: a concluded run needs eviction, never a continuation prompt.
        setSdkSessionTurnInProgress(row.id, false);
        this.registerAndEvict(row, "recurring mission run already concluded", "exited");
        continue;
      }
      prepared.push(row);
      this.registry.upsertRestoringSession(this.restoringView(row));
    }
    this.preparedRestoreRows = prepared;
    return prepared.length;
  }

  /**
   * Restore what the previous daemon left behind - BEFORE the discovery poller starts.
   *
   * That ordering is a contract, not a nicety. `registry.onSessionsObserved` is the moment
   * task and workflow reconciliation runs, and it fires on the first COMPLETED sweep; a
   * session registered after it has already fired is invisible to the reconciliation that
   * would have settled its task, so an embedded session's task would sit `running` with
   * nothing able to see it. Registering first makes an SDK session look exactly like a
   * rediscovered terminal one to every restart twin.
   *
   * A row that cannot be resumed - no driver for its harness any more, no identity to
   * resume from, or a relaunch that threw - is still REGISTERED and then evicted through
   * the ordinary sequence, rather than quietly failed in the database. That is what makes
   * `TaskManager.reconcileTasksBoundTo` settle its task visibly; a row marked `failed` with
   * no card ever appearing leaves the task `running` for ever with nothing to look at.
   */
  async restore(): Promise<void> {
    using _operation = liveRun.track();
    this.prepareRestore();
    if (this.restorePromise) return await this.restorePromise;
    const rows = this.preparedRestoreRows!;
    const restoring = (async () => {
      for (const row of rows) {
        // Shutdown owns the in-flight row below. It must also prevent the next prepared row
        // from launching, which is why this check sits immediately before each serial step.
        if (this.shuttingDown || !liveRun.allowsStart()) break;
        // BEFORE the resume, so the card this row produces is recognised as a continuation
        // rather than reported as a session somebody just started. An inert restoring
        // projection is not yet a usable session, and the two must not share one count.
        noteSessionRestoring(row.id, row.taskId);
        const restoreStartedAt = Date.now();
        // The restore's one work unit decision, made here so the launch and the span that
        // reports this attempt carry the same value whether or not the agent comes back. Inside
        // the `try`: the owner lookup reads SQLite, and a throw there must reach this row's
        // failure handling rather than abort every row after it. A decision that could not be
        // made is reported as none, never guessed.
        let workUnitId: string | null = null;
        try {
          if (row.agent && capabilitiesFor(row.agent).interactiveDispatchOnly && !factoryDispatchEnabled()) {
            // An off preview is not a native resume failure. Keep the conversation for a later boot.
            setSdkSessionStatus(row.id, "suspended");
            continue;
          }
          workUnitId = this.restoreWorkUnitId(row);
          await this.resume(row, null, workUnitId);
          clearSdkSessionResumeDeferrals(row.id);
          observeSessionRestore({
            sessionId: row.id,
            taskId: row.taskId,
            // A row whose harness this build no longer has is the documented unresumable
            // case. It still gets an observation - the restoration was attempted and it
            // failed - and `claude` is the catalog's fallback rather than a claim about
            // which harness it was; the outcome is what the fact is for.
            agent: row.agent ?? "claude",
            // `shuttingDown` here means the resume returned without adopting anything,
            // because a signal arrived mid-handshake. That is not a success and not a
            // failure of the row, and folding it into either would misreport how often
            // restoration actually works.
            outcome: this.shuttingDown ? "interrupted" : "succeeded",
            durationMs: Date.now() - restoreStartedAt,
            turnInProgress: row.turnInProgress,
            workUnitId,
          });
        } catch (err) {
          const reason = err instanceof Error ? err.message : String(err);
          // Counted first, so the log and the eviction both say whether this was a deferral
          // and, past the bound, how long it waited. NOT counted while shutting down: a daemon
          // restarted again and again during boot - exactly when a handshake is slow or the
          // bundle is mid-rebuild - would otherwise spend the whole bound without the bundle
          // ever being checked in a calm restore. That row is simply left live, as shutdown
          // leaves every row it does not finish.
          const draining = err instanceof LiveRunDraining;
          const counted = err instanceof ResumeDeferred && !this.shuttingDown;
          const deferrals = counted ? this.countResumeDeferral(row.id) : 0;
          const deferred = draining || (err instanceof ResumeDeferred && (this.shuttingDown || deferrals < MAX_RESUME_DEFERRALS));
          const why = err instanceof ResumeDeferred && !deferred ? `${reason} (after ${deferrals} restores)` : reason;
          if (!deferred) console.error(`[sdk] could not resume ${row.id}: ${why}`);
          observeSessionRestore({
            sessionId: row.id,
            taskId: row.taskId,
            // A row whose harness this build no longer has is the documented unresumable
            // case. It still gets an observation - the restoration was attempted and it
            // failed - and `claude` is the catalog's fallback rather than a claim about
            // which harness it was; the outcome is what the fact is for.
            agent: row.agent ?? "claude",
            outcome: draining ? "interrupted" : "failed",
            durationMs: Date.now() - restoreStartedAt,
            turnInProgress: row.turnInProgress,
            workUnitId,
          });
          if (deferred) {
            // Not a verdict on this session: keep it live for the next restore, which is the
            // same treatment a row shutdown interrupted gets, rather than lose the conversation.
            setSdkSessionStatus(row.id, "suspended");
            console.warn(
              `[sdk] left ${row.id} suspended for the next restore (${counted ? `${deferrals} of ${MAX_RESUME_DEFERRALS}` : draining ? "draining, not counted" : "shutting down, not counted"}): ${why}`,
            );
          } else if (!this.shuttingDown) {
            // A deferral that has not cleared in `MAX_RESUME_DEFERRALS` restores is no longer
            // transient. It takes the ordinary refusal from here: a card, an eviction that says
            // why, and the task settled visibly - never a silent retry on every restart.
            // Nobody asked for this end, so resident recovery acts on it as it does on a crash.
            try {
              markSdkSessionEndedUnexpectedly(row.id);
            } catch (error) {
              console.error(`[sdk] could not record that ${row.id} ended unexpectedly:`, error);
            }
            this.registerAndEvict(row, why);
          }
        } finally {
          // Success has already emitted `session_upsert`; failure has already registered and
          // begun ordinary eviction. The browser suppresses overlap by id as a second guard.
          this.registry.removeRestoringSession(row.id);
        }
      }
    })();
    this.restorePromise = restoring;
    return await restoring;
  }

  /**
   * Launch a new embedded session and put its card on the dashboard.
   *
   * The order is load-bearing at both ends. The DRIVER starts first, because a launch that
   * throws must leave nothing behind - no row, no card, no SSE frame anyone has to unsay -
   * and `SdkSpec.launch` is documented to reject rather than degrade for exactly this. The
   * handle is then adopted, and an adoption that refuses stops the driver it could not take
   * ownership of rather than leaking a subprocess nothing is pumping.
   */
  async start(input: {
    /** Preallocated when launch-scoped capabilities need the exact host identity. */
    sessionId?: string;
    agent: AgentType;
    /** What the card is called. The dispatcher passes the task's label. */
    name: string;
    cwd: string;
    /** Turn one. There is no separate "type the prompt" step for an embedded session. */
    prompt: string;
    /**
     * Human-authored part of turn one to preserve as Goal. Dispatch prompts also carry
     * server-owned manifests and execution contracts, which belong in the driver's context
     * but not in the objective a card shows. Defaults to the whole prompt for direct callers.
     */
    acceptedGoalPrompt?: string;
    /**
     * How the DASHBOARD should present turn one, when the composed prompt is not what a
     * person should have to read. The dispatcher supplies the operator's own request; a
     * direct caller supplies nothing and its turn one renders literally, as it always has.
     */
    launchPresentation?: LaunchPresentationInput;
    model: string | null;
    effort: ThinkingLevel | null;
    /**
     * The task's advisor pin. Optional so every existing caller is unchanged; omitted or
     * null inherits the operator's Claude settings, as every launch before it did.
     */
    advisorModel?: AdvisorChoice | null;
    permissionMode: PermissionMode | null;
    mcp: MissionMcpDescriptor | null;
    /** Mission tools allowed without a prompt beyond the operator input tools (`SdkLaunchOptions`). */
    preapprovedMissionTools?: readonly string[];
    /** A resident run's pinned MCP set; absent for every other launch. */
    residentMcp?: ResidentMcpLaunch | null;
    /**
     * Secondary worktrees this session must be able to write to (multi-repo tasks).
     * Optional so every existing caller is unchanged; omitted means the ordinary
     * single-checkout session.
     */
    extraDirs?: readonly string[];
    /**
     * Skills turn one tells the agent to run (a plan's skills, Grill me first's). The launch is
     * refused, before the driver starts, when its session skill folder could not be prepared
     * and no global link delivers one of them. Omitted: nothing is required.
     */
    requiredSkills?: readonly string[];
    /**
     * What the operator's repository standing instructions resolved to for this launch.
     *
     * The WHOLE delivery rather than the text, because this class is the only place that
     * learns what the driver actually did with it: a pair with an out-of-band channel can
     * still find that channel unusable at launch and fall back to turn one, and the launch
     * snapshot has to record the channel that really carried the block. So the snapshot is
     * written here rather than by the dispatcher.
     *
     * Optional, so every existing caller launches exactly as it did and records nothing.
     */
    standingInstructions?: {
      /** What the operator's rules resolved to for these checkouts, and by which channel. */
      delivery: StandingInstructionsDelivery;
      /**
       * Turn one with the block composed into its ordered slot, for a driver that finds its
       * out-of-band channel unusable. `""` for a pair with no such channel, whose `prompt`
       * already carries the block.
       *
       * Paired with the delivery in ONE field rather than sitting beside it, so a caller
       * cannot hand over the delivery and forget the fallback - which would look like a
       * working launch and deliver the operator's rules nowhere.
       */
      fallbackPrompt: string;
      /** What repository task skills this launch included or skipped; recorded with the snapshot. */
      repoTaskSkills?: RepoTaskSkillRecord | null;
    };
    taskId: string | null;
    /**
     * The launch's one work unit decision (`launchWorkUnitId`, made by the caller where its
     * launch began). The agent gets it as `WORK_UNIT_ID`, and it becomes the session's launch
     * record once the driver has started. Omitted or null launches with none.
     */
    workUnitId?: string | null;
    gitBranch?: string | null;
    gitRoot?: string | null;
    repoRoot?: string | null;
  }): Promise<Session & SdkLaunchReceipt> {
    using _operation = liveRun.track();
    liveRun.assertCanStart();
    const extraDirs = (input.extraDirs ?? []).map((path) => canonicalWorktreePath(resolve(input.cwd, path)));
    using reservation = reserveWorktreeUse([input.cwd], extraDirs);
    if (!reservation) throw new Error("automatic cleanup currently owns this checkout");
    if (this.shuttingDown) throw new Error("the SDK supervisor is shutting down");
    const spec = sdkFor(input.agent);
    if (!spec) throw new Error(`${input.agent} has no embedded driver`);
    if (capabilitiesFor(input.agent).interactiveDispatchOnly) {
      const task = input.taskId ? this.registry.getTask(input.taskId) : null;
      const refused = dispatchHarnessUnavailable(input.agent, task?.kind === "document" && task.status === "dispatching"
        && !!task.worktreePath && task.worktreePath === input.cwd && task.agent === input.agent);
      if (refused) throw new Error(refused);
    }
    const id = input.sessionId ?? newSdkSessionId();
    const childOwner = createSdkChildOwner(id);
    const stateHome = input.mcp?.env.MISSION_HOME ?? createDisposableAgentStateHome();
    // Out of band only when this pair HAS a channel. A pair without one already carries the
    // block inside `prompt`, and sending it here as well would have the agent read the same
    // rule twice on its first turn.
    const outOfBandStanding = outOfBandStandingText(input.standingInstructions?.delivery);
    let releaseOwnership = (): void => {};
    const ownership = new Promise<void>((resolve) => {
      releaseOwnership = resolve;
    });
    this.startOwnership.add(ownership);
    const releaseStartOwnership = (): void => {
      releaseOwnership();
      this.startOwnership.delete(ownership);
    };
    let deferResidentOpening: ReturnType<typeof residentOpeningForTask>;
    /** Why an estimating harness's start went ahead with Mission Control's server alone. */
    let launchContextNotice: SessionContextNotice | undefined;
    /** What an estimating harness's start counted as sent before any conversation. */
    let launchContextFixed: number | undefined;
    let handle: LaunchedSdkSession;
    let namedEnvironment: NamedAgentEnvironment | undefined;
    /** A profile resident's Remote Control at its first start (Phase 6), through Phase 3's launch option. */
    let residentRemote: ReturnType<typeof residentRemoteControlLaunch> = null;
    try {
      residentRemote = residentRemoteControlLaunch(
        input.taskId,
        input.agent,
        (taskId) => this.registry.getTask(taskId)?.sessionId ?? sdkSessionIdsForTask(taskId).at(-1) ?? null,
      );
      // Reserved from here, not from `adopt`: a stop that ends the replaced session while this one
      // is still launching must leave the remote session open for it (`endRemoteControl`).
      if (residentRemote?.handoverFrom) this.remoteHandovers.set(id, residentRemote.handoverFrom);
      const residentStateDir = await residentStateForTask(input.taskId);
      const boundary = await residentSystemBoundaryForTask(input.agent, input.taskId);
      const preapproved = preapprovedMissionToolsFor(boundary, input.preapprovedMissionTools ?? []);
      namedEnvironment = await launchAgentEnvironment(!!residentStateDir || !!input.residentMcp);
      const scriptedAgent = voicePracticeLaunch(input.taskId ? this.registry.getTask(input.taskId) : null);
      // Keyed by this session's id, minted above before the driver exists.
      const sessionSkills = prepareSessionSkills(input.agent, "sdk", { kind: "session", sessionId: id });
      const undeliveredSkills = undeliveredSkillProblem(input.agent, sessionSkills, input.requiredSkills ?? []);
      if (undeliveredSkills) throw new Error(undeliveredSkills);
      deferResidentOpening = residentOpeningForTask(input.taskId, id);
      const contextPreflight = await residentContextPreflightForTask(input.taskId);
      const estimated = estimatedContextDecision({
        agent: input.agent, preflight: contextPreflight, model: input.model ?? null, standingInstructions: outOfBandStanding || null,
        missionServer: input.mcp?.serverName ?? null, residentMcp: input.residentMcp ?? null,
        openingPrompt: input.prompt || null,
      });
      if (estimated.kind === "refuse") throw new Error(estimated.message);
      if (estimated.kind === "mission-only") launchContextNotice = estimated.notice;
      launchContextFixed = estimated.fixedTokens;
      const launchResidentMcp = estimated.kind === "mission-only" ? estimated.residentMcp : input.residentMcp ?? null;
      const residentCompaction = await residentNativeCompactionForTask(input.taskId);
      const residentLaunch = await systemResidentLaunch(boundary, input.mcp?.serverName ?? null);
      liveRun.assertCanStart();
      handle = await spec.launch({
        deferResidentOpening,
        ...(contextPreflight ? { contextPreflight } : {}),
        childOwner,
        ...(scriptedAgent ? { scriptedAgent } : {}),
        cwd: input.cwd,
        stateHome,
        prompt: input.prompt,
        assertCanStart: () => liveRun.assertCanStart(),
        residentStateDir,
        ...residentLaunch,
        namedEnvironment,
        residentCompaction,
        // A profile resident whose revision (or the run it replaces) has Remote Control on starts
        // with it, with no confirmation: the operator confirmed when saving the profile (D18).
        ...(residentRemote ? { remoteControl: residentRemote.remoteControl } : {}),
        model: input.model,
        effort: input.effort,
        advisorModel: input.advisorModel,
        permissionMode: input.permissionMode,
        mcp: missionMcpForSession(input.mcp, id, launchMissionCalls(input.agent, boundary)),
        ...(preapproved.length ? { preapprovedMissionTools: preapproved } : {}),
        ...(requiresInstalledMissionTools(input.agent, input.taskId) ? { missionToolsRequired: true } : {}),
        ...(capabilitiesFor(input.agent).missionTools?.mechanism === "installed-extension"
          ? { missionToolCaller: missionToolCaller(id) } : {}),
        residentMcp: launchResidentMcp,
        extraDirs,
        sessionSkillsDir: sessionSkills.directory,
        // A runtime that refuses the folder leaves its skills undelivered: discard it, and refuse
        // a launch that required one of them, exactly as if the folder had never been made.
        sessionSkillsRefused: (reason) => {
          const undelivered = refusedSessionSkills(input.agent, id, reason, input.requiredSkills ?? []);
          if (undelivered) throw new Error(undelivered);
        },
        standingInstructions: outOfBandStanding,
        // What to send instead if that channel turns out to be unusable. Composed by the
        // DISPATCHER, which is the only place that can put the block in the same slot the
        // channel-less pairs use - below the repository manifest and above the request - because
        // that ordering is produced by `intentWithRepoManifest`, not by wrapping a finished
        // prompt. Empty unless there is an out-of-band delivery to fall back FROM.
        standingInstructionsPrompt: outOfBandStanding ? input.standingInstructions!.fallbackPrompt : "",
        resume: null,
        // Decided here, before the card exists, because the agent reads it once at launch.
        // `mission.session.started` is captured under the same derived ids when this id is
        // first published, so the agent's spans join that span's trace.
        traceContext: sessionTraceContext(id),
        workUnitId: input.workUnitId ?? null,
        ...this.remoteApprovalsFor(id, !!boundary),
      });
    } catch (error) {
      // A replacement that never started takes nothing over: the replaced session keeps its own.
      this.remoteHandovers.delete(id);
      try {
        cleanupDisposableAgentStateHome(stateHome);
      } catch (cleanupError) {
        console.warn(`[sdk] ${id}: could not clean up refused launch state:`, cleanupError);
      } finally {
        releaseStartOwnership();
      }
      throw error;
    }
    if (this.shuttingDown) {
      this.remoteHandovers.delete(id);
      try {
        await handle.stop().catch(() => {});
        cleanupDisposableAgentStateHome(stateHome);
      } finally {
        releaseStartOwnership();
      }
      // A returned driver has accepted the opening turn unless it was held.
      // Only an unstarted turn may be replayed by the backlog dispatcher.
      if (deferResidentOpening || !input.prompt) liveRun.assertCanStart();
      throw new Error("the SDK supervisor is shutting down");
    }
    let started: Session;
    try {
      if (deferResidentOpening && (!input.taskId || !residentOpeningHeld(input.taskId))) {
        throw new Error("The replacement driver did not hold its opening turn. Update the harness before retrying.");
      }
      started = this.adopt({
        ...(launchContextNotice ? { contextNotice: launchContextNotice } : {}),
        ...(launchContextFixed !== undefined ? { contextFixedTokens: launchContextFixed } : {}),
        registration: {
          id,
          agent: input.agent,
          ...(deferResidentOpening && { initialState: "idle" }),
          missingEnvironment: namedEnvironment?.missing,
          unreadEnvironment: namedEnvironment?.unread,
          name: input.name,
          cwd: input.cwd,
          permissionMode: input.permissionMode,
          gitBranch: input.gitBranch ?? null,
          gitRoot: input.gitRoot ?? null,
          repoRoot: input.repoRoot ?? null,
          // The driver has started, so this is what the agent carries.
          launchWorkUnitId: input.workUnitId ?? null,
        },
        handle,
        stateHome,
        acceptedInitialPrompt: deferResidentOpening ? undefined : input.acceptedGoalPrompt ?? input.prompt,
        launchPresentation: input.launchPresentation
          ? {
              ...input.launchPresentation,
              prompt: handle.acceptedPromptText ?? input.launchPresentation.prompt,
            }
          : undefined,
        durable: {
          driverInstance: childOwner.driverInstance,
          trackedChildDaemon: childOwner.trackedChildDaemon,
          taskId: input.taskId,
          extraDirs,
          model: input.model,
          effort: input.effort,
          advisorModel: input.advisorModel,
          // A scoped replacement binds without a turn. Its opening is owed
          // by the handoff, so crash recovery must not inject a continuation.
          turnInProgress: !deferResidentOpening && input.prompt.length > 0,
          ...(residentRemote ? { remoteControl: { bridgeId: residentRemote.remoteControl.bridgeId ?? null } } : {}),
        },
        ...(residentRemote?.handoverFrom ? { remoteHandover: residentRemote.handoverFrom } : {}),
      });
    } catch (error) {
      this.remoteHandovers.delete(id);
      try {
        await handle.stop().catch(() => {});
        cleanupDisposableAgentStateHome(stateHome);
      } finally {
        releaseStartOwnership();
      }
      throw error;
    }
    // What this session was ACTUALLY sent, recorded once. The driver's
    // own report wins over what was requested: a Codex launch whose `config/read` could not
    // be used delivers the block in turn one instead, and a snapshot claiming the durable
    // channel would later tell an assignment the rule was still installed on the process
    // when it was only ever turn-one prose.
    try {
      if (input.standingInstructions) {
        this.registry.recordStandingInstructions(
          started.id,
          {
            ...input.standingInstructions.delivery,
            mechanism:
              handle.standingInstructionsMechanism ?? input.standingInstructions.delivery.mechanism,
          },
          // A start is a launch: no record on the input means this launch had none.
          input.standingInstructions.repoTaskSkills ?? null,
        );
      }
      return { ...started, acceptedPromptFingerprint: handle.acceptedPromptFingerprint };
    } finally {
      releaseStartOwnership();
    }
  }

  /**
   * Take ownership of a launched handle: persist it, put the card on the dashboard, then pump.
   *
   * Refusal comes first because an invalid id must not leave an orphan row and a duplicate
   * must not erase a live row's binding with null and `starting`. The row comes next because
   * registration emits an SSE frame that cannot be rolled back if SQLite then refuses the
   * write. The pump starts last so its first `bound` cannot race the card into existence.
   */
  adopt(input: {
    registration: SdkSessionRegistration;
    handle: SdkSessionHandle;
    /** Disposable launch state, when this handle came through a production launch boundary. */
    stateHome?: string;
    /** A fresh launch's already-accepted turn one, held until `bound` supplies its key. */
    acceptedInitialPrompt?: string;
    /**
     * Why the start preflight started this session with Mission Control's server alone, on a
     * harness whose driver does not measure itself (`estimatedContextDecision`). Applied once the
     * card exists, as a driver's own `context_notice` would be.
     */
    contextNotice?: SessionContextNotice;
    /**
     * What an estimating harness's start counted as sent before any conversation; a driver that
     * measures itself reports its own (`SdkSessionHandle.contextFixedTokens`). The row is lowered
     * to it at once and set to it once a turn this start sent ends (`commitContextFixed`).
     */
    contextFixedTokens?: number;
    /**
     * How the dashboard should present turn one. Persisted BEFORE registration - see the
     * write below for why that ordering is the contract and not a preference.
     */
    launchPresentation?: LaunchPresentationInput;
    /**
     * What only the ROW needs: the facts a resume has to be cut from, which the dashboard
     * has no question to ask of. Kept apart from the registration rather than folded into
     * it, so nothing durable is inferred from what a card happens to render.
     */
    durable: {
      driverInstance?: string;
      trackedChildDaemon?: string | null;
      taskId: string | null;
      extraDirs?: readonly string[];
      model: string | null;
      effort: ThinkingLevel | null;
      advisorModel?: AdvisorChoice | null;
      /** Carried on a RESUME, so the row keeps the identity it is being picked up from. */
      agentSessionId?: string | null;
      /** Carried on a resume; adopting a fresh handle must not forgive unfinished work. */
      turnInProgress: boolean;
      acceptedTurns?: number;
      /**
       * A profile resident's first start with Remote Control on (Phase 6): recorded as wanted, with
       * the remote session it reattaches, before the pump reads the driver's first report. Every
       * later relaunch then reattaches from this row, as for an operator's own enable.
       */
      remoteControl?: { bridgeId: string | null };
    };
    /** The replaced resident run's session whose remote session this one reattaches (`remoteHandovers`). */
    remoteHandover?: { sessionId: string; bridgeId: string };
  }): Session {
    const { registration, handle, durable } = input;
    const refusal = this.registry.sdkRegistrationRefusal(registration.id);
    if (refusal) {
      // The handle is ours and nothing will ever pump it, so let it go rather than leaving
      // a subprocess alive with no card, no row and no way for anyone to find it.
      void handle.stop().catch(() => {});
      throw new Error(refusal);
    }
    // A new driver for this id has reported nothing yet, whatever an earlier one said.
    this.reportedConversations.delete(registration.id);
    // BEFORE `registerSdkSession` and before the pump, and that ordering is the whole
    // reason this is here rather than at the dispatcher's call site. Registration is what
    // makes a session streamable, and the pump's first frames can carry turn one; a marker
    // written after either of them races its own transcript and the conversation opens
    // showing the launch contract until something else redraws it.
    //
    // Under the PROVISIONAL key, which for a fresh SDK session is the registration id -
    // nothing has bound yet. `Registry.moveLaunchTurnOnInitialBind` carries it to the
    // native conversation key when `bound` arrives.
    //
    // Best-effort, and deliberately so: the driver has already accepted turn one by this
    // line. A presentation row that could sink an adoption would trade a live agent session
    // for a display detail.
    if (input.launchPresentation) {
      try {
        this.registry.recordLaunchTurnForKey(
          registration.id,
          input.launchPresentation.prompt,
          input.launchPresentation.displayText,
        );
      } catch (err) {
        console.error(
          `[sdk] could not record the launch presentation for ${registration.id}:`,
          err instanceof Error ? err.message : String(err),
        );
      }
    }
    const instance = upsertSdkSession({
      driverInstance: durable.driverInstance,
      trackedChildDaemon: durable.trackedChildDaemon,
      id: registration.id,
      agent: registration.agent,
      agentSessionId: durable.agentSessionId ?? null,
      cwd: registration.cwd,
      extraDirs: durable.extraDirs,
      taskId: durable.taskId,
      model: durable.model,
      effort: durable.effort,
      advisorModel: durable.advisorModel,
      permissionMode: registration.permissionMode ?? null,
      status: "starting",
      turnInProgress: durable.turnInProgress,
      residentCompactionTokenLimit: handle.residentCompactionTokenLimit,
    });
    if (durable.remoteControl) {
      setSdkSessionRemoteControl(registration.id, { wanted: true, bridgeId: durable.remoteControl.bridgeId, url: null });
    }
    if (input.remoteHandover) this.remoteHandovers.set(registration.id, input.remoteHandover);
    const session = this.registry.registerSdkSession({
      ...registration,
      taskId: durable.taskId,
      configuredModel: durable.model,
      agentSessionId: durable.agentSessionId ?? null,
    });
    if (input.contextNotice) this.registry.applyDriverEvent(registration.id, { kind: "context_notice", notice: input.contextNotice });
    this.pendingContextFixed.set(registration.id, input.contextFixedTokens);
    const startFixed = handle.contextFixedTokens ?? input.contextFixedTokens;
    if (startFixed !== undefined) lowerSdkSessionContextFixed(registration.id, startFixed);
    this.handles.set(registration.id, handle);
    this.sessionRoots.add(registration.cwd);
    // A multi-repository task's agent works in these too.
    for (const dir of durable.extraDirs ?? []) this.sessionRoots.add(dir);
    this.lifetimeOwners.set(registration.id, handle);
    if (input.stateHome) this.stateHomes.set(registration.id, input.stateHome);
    this.unfinishedTurns.set(
      registration.id,
      durable.acceptedTurns ?? (durable.turnInProgress ? 1 : 0),
    );
    if (input.acceptedInitialPrompt?.trim()) {
      this.pendingLaunchGoalPrompts.set(registration.id, [{ prompt: input.acceptedInitialPrompt, ticket: null }]);
      this.launchGoalNoteKeys.set(registration.id, null);
    }
    const pump = this.pump(registration.id, handle, instance);
    this.pumps.set(registration.id, pump);
    void pump.catch((err) => {
      console.error(`[sdk] detached event pump for ${registration.id} failed:`, err);
    });
    return session;
  }

  /** The live handle for a session, or null when nothing is driving it. */
  handleFor(id: string): SdkSessionHandle | null {
    return this.handles.get(id) ?? null;
  }

  /** A send can reserve work before the first working event, or finish before its acknowledgement. */
  hasOutstandingTurn(id: string): boolean {
    return this.acceptingTurns.has(id) || !!this.unfinishedTurns.get(id) || this.capacityRetries.has(id);
  }

  /**
   * Claim this session for a terminal handoff, or refuse because one is already under way.
   *
   * The pane lock's job again, for the one operation that is neither a send nor a stop.
   * A handoff is NOT idempotent: it clears the task binding, stops the driver, and spawns
   * `claude --resume` on the conversation. Two of them racing would each pass their own
   * preflight, both stop a driver only one of them actually stopped, and both spawn - two
   * agents continuing ONE conversation in one checkout, with the task binding reachable by
   * only one of them. So the second is REFUSED rather than queued: waiting would just run
   * the same duplicate spawn a moment later.
   *
   * Lives here rather than in `handoff.ts` because per-session exclusion is what this class
   * already owns (`sends`, `stopping`), and a second place that serializes one session is a
   * second place to get it wrong.
   */
  beginHandoff(id: string): boolean {
    if (this.handingOff.has(id) || this.acceptingTurns.has(id) || transferForSource(id)) return false;
    this.handingOff.add(id);
    return true;
  }

  /** Release the claim. Safe to call whether the handoff succeeded or not. */
  endHandoff(id: string): void {
    this.handingOff.delete(id);
  }

  /**
   * Deliver a turn, serialized behind whatever this session is already being sent.
   *
   * Rejects when there is no handle rather than resolving: "delivered to nobody" is the
   * shape of failure the acked send exists to remove, so it must not be reintroduced here.
   */
  send(
    id: string,
    turn: SdkTurn,
    beforeSend?: () => string | null,
    acceptedGoal?: AcceptedGoalPrompt,
  ): Promise<SdkSendDisposition> {
    // A woken driver has not yet shown it reopened the task's conversation (`unboundWakes`), so a
    // turn now could land in a conversation Resume is about to refuse. Refused before anything
    // is recorded, and accepted again the moment the task is bound to it.
    if (this.holdsDelivery(id)) {
      return Promise.reject(new Error("its conversation is still being reopened. Send again once it has resumed"));
    }
    return this.serialize(id, async (handle) => {
      liveRun.assertCanStart();
      const blocked = transferForSource(id) ? TRANSFER_HOLD_REASON : beforeSend?.();
      if (blocked) throw new Error(blocked);
      const unfinished = this.unfinishedTurns.get(id) ?? 0;
      const deferredRecovery = unfinished === 0 && getSdkSession(id)?.turnInProgress === true;
      // Cross the durable boundary BEFORE the driver can accept the turn. If this write
      // fails, delivery must reject without invoking the driver; accepting first leaves a
      // crash window where restart reads an idle row and silently drops acknowledged work.
      setSdkSessionTurnInProgress(id, true);
      this.unfinishedTurns.set(id, unfinished + 1);
      const acceptance: TurnAcceptance = {};
      this.acceptingTurns.set(id, acceptance);
      let humanEcho: HumanEchoTicket | null = null;
      const retry = this.capacityRetries.get(id);
      try {
        // A human follow-up has a second door: the agent's prompt hook reports the same text
        // back, possibly before `handle.send` resolves. Registered here, inside the serialized
        // boundary, so the work cycle it is stamped with is the one the driver sees. A
        // follow-up sent in the launch window (`noteKey === id`) is registered too, under the
        // key its echo will carry. The launch prompt itself never comes through here and keeps
        // `isSeededLaunchEcho`.
        const echoKey = acceptedGoal ? this.followUpEchoKey(id, acceptedGoal) : null;
        if (acceptedGoal && echoKey !== null) {
          humanEcho = expectHumanEcho(id, acceptedGoal.prompt, {
            noteKey: echoKey,
            cycle: this.registry.getSession(id)?.workCycle,
          });
        }
        const disposition = await handle.send(turn, () => liveRun.assertCanStart());
        if (this.handles.get(id) !== handle || this.acceptingTurns.get(id) !== acceptance) {
          if (humanEcho) releaseHumanEcho(humanEcho);
          return disposition;
        }
        this.settleAcceptance(id, handle, retry, acceptance, disposition);
        if (acceptedGoal) this.captureAcknowledgedGoal(id, acceptedGoal, humanEcho, disposition);
        if (disposition === "steered") {
          const outstanding = this.unfinishedTurns.get(id) ?? 0;
          // A steer uses the active turn's completion. If the driver already began a
          // continuation after capacity failure, the outstanding reservation now owns it.
          const clear = this.pendingClears.get(id);
          const shared = unfinished > 0 && !acceptance.capacityFailure?.continuing;
          // Each completion resets observedWorking. Activity since then needs one
          // slot, even if a drain left only the provisional one. Activity from the
          // steered turn itself must not prevent releasing a duplicate reservation.
          const remaining = Math.max(acceptance.observedWorking ? 1 : 0, outstanding - (shared ? 1 : 0));
          // A steer into otherwise untracked work is not an independent replacement turn.
          if (clear && unfinished === 0 && remaining > 0) clear.retiringTurns = 1;
          this.unfinishedTurns.set(id, remaining);
          if (remaining === 0 && !this.restoreCapacityRetry(id, handle, acceptance)) {
            this.recordTurnInProgress(id, false);
            if (!this.shuttingDown && this.handles.get(id) === handle) {
              // The event pump already logged the completion. Only restore idle if the
              // pessimistic reservation caused it to defer that projection.
              this.registry.applyDriverEvent(id, { kind: "state", state: "idle", activity: null });
            }
          }
        }
        return disposition;
      } catch (err) {
        // The driver rejected the turn, so no echo is coming for it either.
        if (humanEcho) releaseHumanEcho(humanEcho);
        // The driver rejected the turn, so it will not produce a completion for the slot we
        // reserved. Retire exactly that slot; any older accepted turn remains recoverable.
        const keepRecovery = deferredRecovery || err instanceof LiveRunDraining && acceptance.capacityFailure !== undefined;
        this.releaseTurnReservation(id, handle, acceptance, keepRecovery);
        throw err;
      } finally {
        if (this.acceptingTurns.get(id) === acceptance) this.acceptingTurns.delete(id);
      }
    });
  }

  /**
   * Start a turn only if the driver remains idle at its own acceptance boundary.
   *
   * This is intentionally not implemented as `registry says idle` followed by `send`:
   * Codex would steer if work began in that gap, and Claude would accept into its private
   * queue. A null rolls back the durable reservation and leaves the caller's outbox row
   * untouched for the next confirmed idle transition.
   */
  sendWhenIdle(
    id: string,
    turn: SdkTurn,
    beforeSend?: () => string | null,
  ): Promise<"started" | null> {
    // Not idle for this purpose until its task is bound (`holdsDelivery`): the caller keeps the
    // row for the next idle transition, which the binding produces.
    if (this.holdsDelivery(id)) return Promise.resolve(null);
    return this.serialize(id, async (handle) => {
      liveRun.assertCanStart();
      const blocked = transferForSource(id) ? TRANSFER_HOLD_REASON : beforeSend?.();
      if (blocked) throw new Error(blocked);
      const unfinished = this.unfinishedTurns.get(id) ?? 0;
      const deferredRecovery = unfinished === 0 && getSdkSession(id)?.turnInProgress === true;
      setSdkSessionTurnInProgress(id, true);
      this.unfinishedTurns.set(id, unfinished + 1);
      const acceptance: TurnAcceptance = {};
      this.acceptingTurns.set(id, acceptance);
      const retry = this.capacityRetries.get(id);
      try {
        const disposition = await handle.sendIfIdle(turn, () => liveRun.assertCanStart());
        if (this.handles.get(id) !== handle || this.acceptingTurns.get(id) !== acceptance) return disposition;
        if (disposition === "started") this.settleAcceptance(id, handle, retry, acceptance, disposition);
        if (disposition === null) this.releaseTurnReservation(id, handle, acceptance, deferredRecovery);
        return disposition;
      } catch (err) {
        const keepRecovery = deferredRecovery || err instanceof LiveRunDraining && acceptance.capacityFailure !== undefined;
        this.releaseTurnReservation(id, handle, acceptance, keepRecovery);
        throw err;
      } finally {
        if (this.acceptingTurns.get(id) === acceptance) this.acceptingTurns.delete(id);
      }
    });
  }

  /** Wait behind earlier sends and exclude new turns until the checkout is stable. */
  withIdleCheckout<T>(id: string, restore: () => Promise<T>): Promise<T> {
    return this.serialize(id, async () => {
      // Sends clear acceptingTurns before this serialized operation can run. A deferred
      // continuation still owns this checkout even with no live turn or retry timer.
      if (this.unfinishedTurns.get(id) || this.capacityRetries.has(id) || getSdkSession(id)?.turnInProgress) {
        throw new Error("Wait for the winning SDK turn to finish before retrying.");
      }
      return restore();
    });
  }

  /** Maintenance stays inside the same serialized driver boundary as human and loop input. */
  compact(id: string, focus: string, beforeSend?: () => string | null): Promise<number> {
    return this.serialize(id, async (handle) => {
      liveRun.assertCanStart();
      const blocked = transferForSource(id) ? TRANSFER_HOLD_REASON : beforeSend?.();
      if (blocked) throw new Error(blocked);
      if (!handle.compact) throw new Error("This harness cannot compact between iterations.");
      using _operation = liveRun.track();
      const result = await handle.compact(focus);
      const current = this.registry.getSession(id);
      const window = result.contextWindow ?? current?.meta?.contextWindow;
      if (!current || !window || window <= 0) throw new Error("Compaction context window could not be measured.");
      const pct = result.contextTokens / window * 100;
      this.registry.applyRuntimeMeta(id, {
        modelId: current.meta?.modelId ?? null, contextTokens: result.contextTokens, contextWindow: window,
        contextPct: pct, longContext: window >= 1_000_000, thinkingLevel: current.meta?.thinkingLevel ?? null,
        effortRevision: null,
      }, "transcript");
      // The driver stream is pumped independently. Give its queued turn_done to the Registry.
      await new Promise<void>((resolve) => setImmediate(resolve));
      return pct;
    });
  }

  /** Resolve a pending request. Serialized with sends - it is input to the same turn. */
  answer(id: string, requestId: string, answer: SessionRequestAnswer): Promise<void> {
    return this.serialize(id, (handle) => handle.answer(requestId, answer));
  }

  setPermissionMode(id: string, mode: PermissionMode): Promise<void | "reported"> {
    return this.serialize(id, async (handle) => {
      if (!handle.setPermissionMode) {
        throw new Error("this session's embedded driver cannot change permission mode");
      }
      let observation: void | "reported";
      let effective: PermissionMode | null;
      try {
        observation = await handle.setPermissionMode(mode);
      } finally {
        // The driver observes ACP frames even when the registry event pump is behind.
        if (handle.getEffectivePermissionMode) {
          effective = handle.getEffectivePermissionMode();
          this.registry.applyDriverEvent(id, { kind: "permission_mode", mode: effective });
        } else {
          effective = this.registry.getSession(id)?.permissionMode ?? null;
        }
      }
      // The driver can publish a newer observation while the write is pending.
      // Validate and persist in the same serialized operation.
      if (observation === "reported") {
        if (effective !== mode) {
          throw new Error(`The session reports ${effective ?? "an unknown mode"} after the request for ${mode}.`);
        }
      }
      setSdkSessionPermissionMode(id, mode);
      return observation;
    });
  }

  setEffort(id: string, effort: ThinkingLevel): Promise<void> {
    return this.serialize(id, async (handle) => {
      if (!handle.setEffort) {
        throw new Error("this session's embedded driver cannot change reasoning effort");
      }
      await handle.setEffort(effort);
      setSdkSessionEffort(id, effort);
    });
  }

  /** Whether this session's live driver can turn Remote Control on (`SdkSessionHandle.remoteControlAvailable`). */
  offersRemoteControl(id: string): boolean {
    const handle = this.handles.get(id);
    return !!handle?.setRemoteControl && handle.remoteControlAvailable !== false;
  }

  /**
   * The operator turned Remote Control on or off (`POST /api/sessions/:id/remote-control`). Asked of
   * the driver first and persisted only once it answered, like the other live controls: the row is
   * what `resume` reattaches after a restart, so it must never promise a remote session the CLI
   * refused. A disable forgets the remote session, so the next enable makes a new link.
   */
  setRemoteControl(id: string, enabled: boolean): Promise<SdkRemoteControlResult> {
    const seq = this.noteRemoteRequest(id, enabled);
    // A newer request of the other kind owns the stored value from here on.
    const overtaken = () => {
      const order = this.remoteOrder.get(id);
      return !!order && (enabled ? order.disable : order.enable) > seq;
    };
    const apply = async (handle: SdkSessionHandle): Promise<SdkRemoteControlResult> => {
      if (!handle.setRemoteControl) throw new Error(REMOTE_CONTROL_SDK_MISSING);
      // An enable that waited in the queue behind a later disable never turns it back on.
      if (enabled && overtaken()) return { state: "off" };
      const session = this.registry.getSession(id);
      const name = this.remoteControlName(session?.task?.id, () => session ? remoteControlNameForSession(session) : remoteControlSessionName({ sessionName: id }));
      // A remote session an earlier run could not confirm closed (`markSdkSessionRemoteControlUnclosed`)
      // belongs to no live driver: this driver's off does not reach it, so its id is kept.
      const unclosed = isUnclosedRemoteControl(getSdkSessionRemoteControl(id));
      const result = await handle.setRemoteControl(enabled, name);
      if (!overtaken()) {
        if (result.state === "on") setSdkSessionRemoteControl(id, { wanted: true, bridgeId: result.bridgeId, url: result.url });
        else if (unclosed) markSdkSessionRemoteControlUnclosed(id);
        else setSdkSessionRemoteControl(id, { wanted: false, bridgeId: null, url: null });
      }
      return result;
    };
    // A disable never queues behind an enable still waiting on claude.ai (up to 60 seconds): it
    // goes straight to the driver, which drops the overtaken enable's answer as off.
    const handle = this.handles.get(id);
    if (!enabled && handle && this.remoteEnabling.has(id)) return apply(handle);
    if (!enabled) return this.serialize(id, apply);
    this.remoteEnabling.set(id, (this.remoteEnabling.get(id) ?? 0) + 1);
    return this.serialize(id, apply).finally(() => {
      const left = (this.remoteEnabling.get(id) ?? 1) - 1;
      if (left > 0) this.remoteEnabling.set(id, left);
      else this.remoteEnabling.delete(id);
    });
  }

  /** Record a Remote Control request for `id` as the newest of its kind, and return its number. */
  private noteRemoteRequest(id: string, enabled: boolean): number {
    const seq = ++this.remoteSeq;
    const order = this.remoteOrder.get(id) ?? { enable: 0, disable: 0 };
    this.remoteOrder.set(id, enabled ? { ...order, enable: seq } : { ...order, disable: seq });
    return seq;
  }

  /**
   * A resident replacement run's enable answered (Phase 6). Back on the replaced run's own remote
   * session: the replaced session lets go of it, with no call to the CLI, so its end neither closes
   * the remote session nor re-enables it, and the phone stays on the one remote session. On a new
   * remote session (the reattach was refused, D16), or after a refusal or an off, nothing was taken
   * over and the replaced session keeps its own, closing it when it ends. A timeout settles nothing:
   * the enable may still answer on, late, on the replaced run's remote session, and until it does
   * the replaced session must not close it. The handover then lasts until a later answer, or until
   * the new session ends.
   */
  private settleRemoteHandover(id: string, evt: Extract<SdkEvent, { kind: "remote_control" }>): void {
    const handover = this.remoteHandovers.get(id);
    if (!handover || evt.state === "connecting") return;
    if (evt.state === "error" && evt.error === REMOTE_CONTROL_TIMEOUT_MESSAGE) return;
    this.remoteHandovers.delete(id);
    if (evt.state !== "on" || evt.bridgeId !== handover.bridgeId) return;
    this.releaseRemoteControl(handover.sessionId, handover.bridgeId);
  }

  /**
   * The replaced session's remote session now belongs to its replacement: forget it here. Only
   * while the replaced session still holds that same remote session; one the operator has since
   * turned off or on again is theirs.
   */
  private releaseRemoteControl(sessionId: string, bridgeId: string): void {
    const stored = getSdkSessionRemoteControl(sessionId);
    if (!stored?.wanted || stored.bridgeId !== bridgeId) return;
    setSdkSessionRemoteControl(sessionId, { wanted: false, bridgeId: null, url: null });
    this.handles.get(sessionId)?.releaseRemoteControl?.(bridgeId);
    console.log(`[sdk] Remote Control of ${sessionId} moved to its resident's replacement run`);
  }

  /** The replacement run still waiting to take over this session's remote session, if any. */
  private pendingHandoverFrom(sessionId: string): { successor: string; bridgeId: string } | null {
    for (const [successor, handover] of this.remoteHandovers) {
      if (handover.sessionId === sessionId) return { successor, bridgeId: handover.bridgeId };
    }
    return null;
  }

  /**
   * The remote session name for a session (D19): a profile resident's run is named from its pinned
   * revision, every other session from its card, else its task, else its id.
   */
  private remoteControlName(taskId: string | null | undefined, fallback: () => string): string {
    return residentRemoteControlNameForTask(taskId) ?? fallback();
  }

  /**
   * What a relaunch of this row should re-enable: the stored Remote Control, while the preview flag
   * is on. Off, a stored value is inert and the session starts without it.
   */
  private remoteControlForRelaunch(row: SdkSessionRow): { remoteControl?: { wanted: true; bridgeId?: string; name: string } } {
    if (!featureEnabled(REMOTE_CONTROL_FLAG_ID)) return {};
    const stored = getSdkSessionRemoteControl(row.id);
    if (!stored?.wanted) return {};
    // The card's own name when it is registered (the same name the operator's enable sent),
    // else the task's call sign and title, else the stored name.
    const card = this.registry.getSession(row.id);
    const task = row.taskId ? this.registry.getTask(row.taskId) : undefined;
    const name = this.remoteControlName(row.taskId, () => card
      ? remoteControlNameForSession(card)
      : remoteControlSessionName({ callSign: task?.callSign ?? null, taskTitle: task?.title ?? null, sessionName: restoredName(row, task?.title ?? null) }));
    return { remoteControl: { wanted: true, ...(stored.bridgeId ? { bridgeId: stored.bridgeId } : {}), name } };
  }

  /**
   * End Remote Control because the session itself is ending (D17): its task completed, was
   * cancelled, rescheduled, reclaimed or removed, the operator killed it, or it moved to a terminal
   * (the callers that pass `endRemoteControl`; docs/sessions.md#remote-control). Asks the driver to
   * close the remote session, bounded: a driver that does not answer must not hold the stop. The
   * stored value is cleared only once the driver confirms. A close that fails or does not answer in
   * time turns it off but keeps the remote session id, so nothing re-enables it and the record of a
   * remote session that may still be open is not lost. A second ending stop awaits the close in flight. The end counts as the
   * newest disable, so an enable still waiting neither turns it on nor is stored. Null when Remote
   * Control was never on and no enable is waiting, which keeps every ordinary stop exactly as
   * synchronous as it was.
   */
  private endRemoteControl(id: string): Promise<void> | null {
    const inFlight = this.remoteEnding.get(id);
    if (inFlight) return inFlight;
    const stored = getSdkSessionRemoteControl(id);
    // An enable still queued or waiting on claude.ai counts: the row says off until it answers.
    // A remote session an earlier run left unclosed does not: this driver cannot reach it, and its
    // id stays recorded.
    const enabling = this.remoteEnabling.has(id);
    if (!stored?.wanted && !enabling) return null;
    // A resident replacement run is reattaching this session's remote session (Phase 6): it is not
    // this session's to close. Turned off here and its id kept, as for a remote session this
    // session could not confirm closed, so nothing re-enables it here.
    const handover = this.pendingHandoverFrom(id);
    if (handover && !enabling && stored?.bridgeId === handover.bridgeId) {
      markSdkSessionRemoteControlUnclosed(id);
      console.log(`[sdk] Remote Control of ${id} left open for its resident's replacement run as the session ended`);
      return null;
    }
    // The end is the newest request: an enable that answers after it neither runs nor is stored.
    const seq = this.noteRemoteRequest(id, false);
    // And a later enable (a reopened session the operator turned on again) is newer than the end:
    // this close's late answer must not write over what that enable stored.
    const overtaken = () => (this.remoteOrder.get(id)?.enable ?? 0) > seq;
    const handle = this.handles.get(id);
    if (!handle?.setRemoteControl) {
      // No live driver to tell: the remote session cannot be closed now, and must not come back.
      markSdkSessionRemoteControlUnclosed(id);
      return null;
    }
    const session = this.registry.getSession(id);
    const name = this.remoteControlName(session?.task?.id, () => session ? remoteControlNameForSession(session) : id);
    let settled = false;
    const closing = handle.setRemoteControl(false, name).then(() => {
      settled = true;
      if (overtaken()) return;
      // Only a remote session this driver held is confirmed closed; an earlier unclosed one stays.
      if (stored?.wanted || !isUnclosedRemoteControl(stored)) setSdkSessionRemoteControl(id, { wanted: false, bridgeId: null, url: null });
      else markSdkSessionRemoteControlUnclosed(id);
      console.log(`[sdk] Remote Control off for ${id}: the session ended`);
    }, (error: unknown) => {
      settled = true;
      if (!overtaken()) markSdkSessionRemoteControlUnclosed(id);
      // Never the link: the CLI's refusal names no URL, and this line names the session alone.
      console.warn(`[sdk] Remote Control could not be turned off for ${id} as it ended: ${error instanceof Error ? error.message : String(error)}`);
    });
    const ending = Promise.race([closing, sleep(REMOTE_CONTROL_END_MS)]).then(() => {
      if (settled || overtaken()) return;
      markSdkSessionRemoteControlUnclosed(id);
      console.warn(`[sdk] Remote Control did not confirm it was off for ${id} as it ended`);
    }).finally(() => {
      this.remoteEnding.delete(id);
    });
    this.remoteEnding.set(id, ending);
    return ending;
  }

  /**
   * The third control, completing the pair above.
   *
   * All three follow one order and it is the order that matters: ask the DRIVER first, and
   * persist only once it accepted. A row written first would promise a posture across a
   * restart that the live session refused - and Codex refuses a mode whose sandbox its
   * running thread cannot move to, so that is a real branch rather than a hypothetical.
   *
   * The durable write is what carries an accepted change through a restart: `resume`
   * relaunches from these columns, so a change made while a session is idle is re-asserted
   * on its next turn rather than lost. That is deliberately SEPARATE from the card's
   * observed value, which the routes leave alone until the harness confirms the change -
   * one says what the session will run under, the other what it is running under now.
   */
  setModel(id: string, model: string): Promise<void> {
    return this.serialize(id, async (handle) => {
      const session = this.registry.getSession(id);
      if (!session || modelBelongsToAnotherHarness(session.agent, model)) {
        throw new Error("this model is not available for this session's harness");
      }
      const change = async (selectModel: SdkModelSelector) => {
        // A prior partial acceptance may have published an unsaved runtime choice.
        // Only the durable row tells us which model a restart can actually restore.
        const durable = getSdkSession(id);
        if (!durable) throw new Error("this session has no saved model configuration");
        const previous = durable.model;
        const select = async (modelId: string) => {
          const selection = await selectModel(modelId);
          return { modelId: selection?.modelId ?? modelId, effort: selection?.effort };
        };
        const accepted = await select(model);
        try {
          setSdkSessionModel(id, model);
        } catch (cause) {
          // Keep compensation inside the session's control queue, before another turn
          // can use a model whose persistence failed. A failed rollback is not a refusal.
          let restored: typeof accepted | null = null;
          if (previous) {
            try {
              restored = await select(previous);
            } catch { /* Publish the accepted runtime choice below instead of claiming rollback. */ }
          }
          if (restored) {
            this.registry.recordConfiguredModel(id, restored.modelId, restored.effort);
            throw new Error("The model change could not be saved. The previous model was restored.", { cause });
          }
          this.registry.recordConfiguredModel(id, accepted.modelId, accepted.effort);
          throw new Error("The model changed in this session but could not be saved, and the previous model could not be restored. A restart may use the previous model. Retry the selection to save it.", { cause });
        }
        this.registry.recordConfiguredModel(id, accepted.modelId, accepted.effort);
      };
      if (handle.withModelChange) return handle.withModelChange(change);
      if (handle.setModel) return change(handle.setModel.bind(handle));
      throw new Error("this session's embedded driver cannot change model");
    });
  }

  /**
   * Wipe this session's conversation, and say whether the driver could.
   *
   * Serialized with sends because it IS one on every driver that implements it by sending a
   * command: a clear that overtook a queued turn would wipe the context that turn was
   * written for.
   *
   * A false is the honest answer for a driver whose transport cannot clear, and it lands on
   * the byte-identical `cleared: false` a pane-less terminal session has always produced -
   * the tested degradation, not a new branch. It REJECTS only when there is no live driver
   * at all, which is a different fact and the caller's to report as one.
   */
  clearContext(id: string): Promise<boolean> {
    return this.serialize(id, async (handle) => {
      if (!handle.clearContext) return false;
      // A retry would continue the conversation being wiped, so it is set aside for the
      // clear. The failed turn is NOT reported finished yet: a completion cannot be taken
      // back, and a refused clear leaves that conversation live with its work unfinished.
      const held = this.holdCapacityRetry(id);
      // Arm before calling the driver: it can report the replacement before returning.
      const priorClear = this.pendingClears.get(id);
      const clear = priorClear ?? { retiringTurns: this.unfinishedTurns.get(id) ?? 0, accepted: false };
      this.pendingClears.set(id, clear);
      try {
        await handle.clearContext();
      } catch (err) {
        if (!priorClear && this.pendingClears.get(id) === clear) this.pendingClears.delete(id);
        if (held) this.rearmCapacityRetry(id, handle, held);
        throw err;
      }
      // While the driver has only acknowledged the clear, a retry could have appeared
      // during the await. Do not retire a retry from the replacement after binding.
      if (this.pendingClears.get(id) === clear) {
        clear.accepted = true;
        if (this.cancelCapacityRetry(id)) this.settleCapacityRetry(id);
      }
      return true;
    });
  }

  /**
   * Stop the turn this session is running right now, and leave the session alive.
   *
   * The thing `stop` is not. Kill and Complete end the conversation; this ends only what the
   * agent is doing, so the context worth keeping survives and the next instruction can be
   * typed into the same session. Both shipped drivers already implement the primitive
   * (`claude/sdk.ts` calls the vendor `query.interrupt()`, `codex/sdk.ts` issues
   * `turn/interrupt`) and both tolerate arriving a moment after the turn finished; this
   * method is the first caller above them that is not `stop()` or `clearContext()`.
   *
   * Two decisions here look like oversights and are not:
   *
   * NOT SERIALIZED. `send()` runs a per-session FIFO and this deliberately does not enter
   * it, reading `this.handles` directly the way `stop(id)` does. An interrupt queued behind
   * the turn it exists to cancel would be delivered after that turn ended, which is the
   * same as not delivering it.
   *
   * NO TURN BOOKKEEPING. `unfinishedTurns` and `sdk_sessions.turn_in_progress` look like
   * state an interrupt should clear, and clearing them here would be a double-count. They
   * are maintained by the event pump on `turn_done`, and both drivers emit `turn_done`
   * after an interrupt - Claude on the CLI's `result` message, Codex through
   * `turn/completed`. The reconciliation is theirs; touching it from here would leave the
   * counter negative-clamped at zero with a turn still outstanding, and restart recovery
   * reads exactly those two values.
   *
   * WHAT IT REPORTS is not whether the call succeeded. Both drivers accept an interrupt that
   * arrives after the turn already ended - Codex returns early with a comment saying a late
   * one must not error - so "the driver took it" says nothing about whether anything was
   * stopped. The distinction is not academic: everything the caller does NEXT is destructive
   * (it drops the session's queued messages) and must not happen on a stop that found
   * nothing. `unfinishedTurns` is the daemon's own answer to "is a turn outstanding", the
   * same value restart recovery is cut from, so it is the one to ask.
   *
   * Read BEFORE the driver call, deliberately. A turn can still finish inside the await, so
   * this is not a race that can be closed - only narrowed, from the seconds between a card
   * rendering `working` and an operator's keypress reaching the daemon, down to the length of
   * one RPC. Reading after would be strictly worse: it would report `idle` for every
   * interrupt that WORKED, since a successful one ends the turn.
   *
   * The driver is asked either way. It is idempotent, both adapters document tolerating it,
   * and doing so covers the opposite race - a turn that started in a gap our accounting has
   * not seen yet.
   *
   * Null means there is no live driver at all, which is a different fact and the caller's to
   * report as one.
   */
  async interrupt(id: string): Promise<SdkInterruptOutcome | null> {
    const handle = this.handles.get(id);
    if (!handle) return null;
    const running = (this.unfinishedTurns.get(id) ?? 0) > 0;
    // A waiting capacity retry IS the session's unfinished work, and the card says working
    // because of it. Stopping it is what the operator asked for; the driver itself is idle,
    // so the failed turn is reported finished here or nothing ever would.
    const held = this.holdCapacityRetry(id);
    try {
      await handle.interrupt();
    } catch (err) {
      // The driver may have accepted the continuation while the interrupt was pending.
      if (held) this.rearmCapacityRetry(id, handle, held);
      throw err;
    }
    if (held && this.cancelCapacityRetry(id, held)) this.settleCapacityRetry(id);
    return running || held ? "interrupted" : "idle";
  }

  /** Queue-preserving interruption for an outbox claim, serialized with other input. */
  interruptForDelivery(id: string, beforeInterrupt: () => string | null): Promise<void> {
    return this.serialize(id, async (handle) => {
      const blocked = beforeInterrupt();
      if (blocked) throw new Error(blocked);
      await handle.interrupt();
    });
  }

  /**
   * Accept an operator stop without making the HTTP request wait for driver exit.
   *
   * `stop()` remains the draining primitive used by terminal handoff and daemon shutdown.
   * This method changes only who waits: it marks the card unavailable synchronously, starts
   * that same stop path, and lets the existing pump own `exited` and eviction. If asking the
   * handle to stop rejects before the handle disappears, put the card back rather than leave
   * a live driver permanently presented as stopping.
   */
  requestStop(id: string, options: { endRemoteControl?: boolean } = {}): boolean {
    const handle = this.handles.get(id);
    if (!handle) return false;
    const previous = this.registry.markSessionStopping(id);
    if (!previous) return false;
    const stopping = this.stop(id, options);
    // A repeated Complete sees the presentation written by the first one. That first caller
    // already owns failure restoration; attaching another handler with `stopping` as its
    // previous state would undo the correct restoration when the shared drain rejects.
    if (previous.state === "stopping") return true;
    void stopping.catch((err) => {
      console.error(`[sdk] accepted stop for ${id} failed:`, err);
      if (this.handles.get(id) !== handle) return;
      this.stopping.delete(id);
      this.registry.restoreSessionAfterStopFailure(id, previous);
    });
    return true;
  }

  /**
   * Stop a session's driver.
   *
   * Deliberately NOT queued behind pending sends: stopping is what a caller asks for when
   * it no longer wants them delivered. The handle then emits `exited`, and the pump turns
   * that into the ordinary eviction sequence - this method never removes a card itself,
   * because `session_remove` has exactly one owner (see `Registry.beginEviction`).
   *
   * Awaits the PUMP, not just the handle: a caller that stops a session in order to do
   * something else with its conversation - the terminal handoff is the one that matters -
   * has to know the harness has finished writing that conversation's file before it hands
   * the id to another process.
   */
  stop(id: string, options: { endRemoteControl?: boolean } = {}): Promise<void> {
    // Every stop - Kill, task completion, handoff, dispatch cleanup - starts by thawing: a
    // stopped child never answers the interrupt `handle.stop()` opens with, so a thaw that did
    // not happen refuses the stop rather than waiting on a driver that cannot answer. Ending
    // the session ends its pause too.
    const stuck = this.deps.pause?.releaseNow(id) ?? null;
    if (stuck) return Promise.reject(new Error(`this session is paused and could not be resumed first: ${stuck}`));
    // Remote Control ends only with the session (D17): the callers that end it say so
    // (`endRemoteControl`), which are a settled, cancelled, rescheduled or reclaimed task, the
    // operator's Kill and Continue in terminal. Every other stop keeps the remote session, so a
    // hibernation, a dispatch cleanup or a resident relaunch reattaches it.
    const ending = options.endRemoteControl ? this.endRemoteControl(id) : null;
    return ending ? ending.then(() => this.drain(id)) : this.drain(id);
  }

  /**
   * The conversation this session's driver has reported binding since it was adopted, waiting
   * up to `timeoutMs` for the report, or null when none came (or the driver ended first).
   *
   * Resume asks this before it binds a task to a woken driver: the id the relaunch was handed is
   * only what was ASKED for, and a driver that opened something else must not inherit the task.
   */
  reportedConversation(id: string, timeoutMs: number): Promise<string | null> {
    const known = this.reportedConversations.get(id);
    if (known) return Promise.resolve(known);
    if (!this.handles.has(id)) return Promise.resolve(null);
    return new Promise((resolve) => {
      const waiters = this.conversationWaiters.get(id) ?? new Set();
      this.conversationWaiters.set(id, waiters);
      const done = (conversation: string | null): void => {
        clearTimeout(timer);
        waiters.delete(done);
        resolve(conversation);
      };
      const timer = setTimeout(() => done(null), timeoutMs);
      timer.unref?.();
      waiters.add(done);
    });
  }

  private noteReportedConversation(id: string, conversation: string | null): void {
    if (conversation) this.reportedConversations.set(id, conversation);
    else this.reportedConversations.delete(id);
    const waiters = this.conversationWaiters.get(id);
    if (!waiters) return;
    this.conversationWaiters.delete(id);
    for (const waiter of Array.from(waiters)) waiter(conversation);
  }

  /**
   * Stop a session's driver because its task is being hibernated.
   *
   * The ordinary `stop` - thaw first, then drain until the harness has finished writing the
   * conversation file - except that the row it leaves says `hibernated`, so no restore picks it
   * back up and `wake` can reopen it under the same id. The caller records the task's
   * hibernation BEFORE calling this; a stop that rejects leaves the driver running and the
   * caller puts the task back.
   */
  async hibernate(id: string): Promise<void> {
    if (!this.handles.has(id)) throw new Error("its agent is not running here");
    this.hibernating.add(id);
    try {
      // Hibernation is not the session's end: `wake` reattaches the same remote session.
      await this.stop(id);
    } finally {
      // After the pump has written the row, or after a rejected stop left the driver live.
      this.hibernating.delete(id);
    }
  }

  /** A woken session's task is bound to it: from here on its end is an ordinary one. */
  wakeBound(id: string): void {
    this.unboundWakes.delete(id);
  }

  /**
   * Whether queued turns must wait: a woken driver has not yet shown it reopened its task's
   * conversation. `PendingTurnManager` holds rows on this rather than having a send refused, so
   * nothing is retried in a loop; the binding's `session_upsert` releases them.
   */
  holdsDelivery(id: string): boolean {
    if (this.unboundWakes.has(id)) return true;
    const task = this.registry.getSession(id)?.task;
    return task?.kind === "resident" && residentOpeningHeld(task.id);
  }

  /**
   * Point a hibernated row back at `conversation`, the task's saved one. A woken driver reports
   * the conversation it opened (`bound`), and that report is written to the row whether or not
   * Resume accepts it, so one Resume refuses must not leave the next one reopening it.
   */
  keepConversation(id: string, conversation: string): void {
    const row = getSdkSession(id);
    if (row && row.agentSessionId !== conversation) setSdkSessionConversation(id, conversation);
  }

  /**
   * Reopen a hibernated session: relaunch its driver under the SAME id with its conversation,
   * exactly as a daemon restart does (`resume`), on the operator's Resume.
   *
   * Throws with the reason when the conversation could not be reopened, leaving the row
   * `hibernated` so the operator can retry. On success the session is registered idle and the
   * row is live again; binding it back to its task is the caller's.
   */
  async wake(id: string, conversation: string, ownerTaskId: string | null = null): Promise<Session> {
    using _operation = liveRun.track();
    liveRun.assertCanStart();
    if (this.shuttingDown) throw new Error("Mission Control is shutting down");
    if (this.handles.has(id)) throw new Error("its agent is already running");
    if (this.waking.has(id)) throw new Error("it is already resuming");
    // The stopped card lingers for a few seconds before it leaves (`Registry.beginEviction`),
    // and one id is one card: relaunching under it now would be refused only after the driver
    // had already started.
    if (this.registry.getSession(id)) throw new Error("it is still shutting down. Try again in a few seconds");
    const row = getSdkSession(id);
    if (!row) throw new Error("its embedded session record is gone");
    if (row.status !== "hibernated") {
      throw new Error(`its embedded session is ${row.status ?? row.statusRaw}, not hibernated`);
    }
    // Asked here rather than left to the harness, whose refusal would not name the checkout.
    if (!existsSync(row.cwd)) throw new Error(`its checkout ${row.cwd} no longer exists`);
    // The task's saved conversation, never whatever an earlier refused wake left on the row.
    this.keepConversation(id, conversation);
    this.waking.add(id);
    // Before the driver starts, so not even an immediate exit can write its row `exited`.
    this.unboundWakes.add(id);
    try {
      // No continuation turn is owed: only an idle session is hibernated.
      await this.resume({ ...row, agentSessionId: conversation, turnInProgress: false }, ownerTaskId);
    } catch (error) {
      // Adopted, then something after the adoption threw: the conversation IS open again and
      // its pump owns it from here, so this is a resume, not a failure to report.
      if (this.handles.has(id)) {
        console.error(`[sdk] ${id} resumed, but a step after adoption failed:`, error);
      } else {
        // `adopt` may have written the row before refusing; nothing is running, so the
        // conversation stays hibernated for the next attempt.
        setSdkSessionStatus(id, "hibernated");
        this.unboundWakes.delete(id);
        throw error;
      }
    } finally {
      this.waking.delete(id);
    }
    const session = this.registry.getSession(id);
    if (!session) {
      // Its driver may be running though no card holds it. It is stopped and drained before this
      // fails, so no agent is left on the conversation with nothing to show or end it. Its end is
      // written `hibernated` (`unboundWakes`), and so is the row here, whatever the stop did.
      let stopFailure: string | null = null;
      if (this.handles.has(id)) {
        try {
          // A relaunch that did not register is retried; its Remote Control is not over.
          await this.stop(id);
        } catch (error) {
          stopFailure = error instanceof Error ? error.message : String(error);
        }
      }
      setSdkSessionStatus(id, "hibernated");
      throw new Error(stopFailure === null
        ? "its agent started but did not register"
        : `its agent started but did not register, and could not be stopped (${stopFailure}). It may still be running: Retry stops it first`);
    }
    return session;
  }

  /**
   * Whether this session's runtime went away without anybody asking: a driver that ended on its
   * own, a live row a dead daemon left behind, or a restore that was refused. Durable across restarts
   * (`sdk_sessions.ended_unexpectedly_at`). An operator's Kill, a hibernation, a handoff and a
   * clean shutdown never set it, so automatic recovery acting only on these never undoes a
   * deliberate end.
   */
  endedUnexpectedly(id: string): boolean {
    return sdkSessionEndedUnexpectedly(id);
  }

  /**
   * Whether the last restore left this session suspended for the next one (`ResumeDeferred`), with
   * no driver now. That is a resume still owed, not an end somebody asked for.
   */
  resumeDeferred(id: string): boolean {
    return !this.handles.has(id) && getSdkSession(id)?.status === "suspended";
  }

  /** Count this daemon's deferral of a session once, however often its resume is tried again. */
  private countResumeDeferral(id: string): number {
    const counted = this.resumeDeferrals.get(id) ?? noteSdkSessionResumeDeferred(id);
    this.resumeDeferrals.set(id, counted);
    return counted;
  }

  /** The unexpected end has been dealt with: reopened, replaced or left to the operator. */
  settleUnexpectedEnd(id: string): void {
    clearSdkSessionUnexpectedEnd(id);
  }

  /** Whether a `wake` or `reopenAfterExit` is relaunching this session right now. */
  reopening(id: string): boolean {
    return this.waking.has(id) || this.reopeningExited.has(id);
  }

  /**
   * Relaunch a session whose driver ended unexpectedly under the SAME id and conversation,
   * exactly as a daemon restart does (`resume`). The row is `exited` or `failed`: a previous
   * daemon died without suspending it, its restore was refused, or its runtime went away while
   * this daemon ran. Or it is `suspended`: its restore was deferred.
   *
   * The caller owns the proof that the old runtime is gone and the claim on the session's work
   * episode; this owns only the relaunch. A relaunch that does not adopt throws with the reason and
   * leaves the row as it found it, except that a refused `suspended` row becomes an unexpected end.
   * With `keepDeferred`, one that was only deferred leaves the row `suspended`, still owed
   * (`resumeDeferred`), until `MAX_RESUME_DEFERRALS` daemons have deferred it. On success the session is registered and its task,
   * which an unexpected exit leaves bound to it, carries on with it.
   */
  async reopenAfterExit(id: string, { keepDeferred = false }: { keepDeferred?: boolean } = {}): Promise<Session> {
    using _operation = liveRun.track();
    if (this.shuttingDown) throw new Error("Mission Control is shutting down");
    if (this.handles.has(id)) throw new Error("its agent is already running");
    if (this.reopening(id)) throw new Error("it is already resuming");
    if (this.registry.getSession(id)) throw new Error("it is still shutting down. Try again in a few seconds");
    const row = getSdkSession(id);
    if (!row) throw new Error("its embedded session record is gone");
    if (row.status !== "exited" && row.status !== "failed" && row.status !== "suspended") {
      throw new Error(`its embedded session is ${row.status ?? row.statusRaw}, not exited`);
    }
    const endedAs = row.status;
    // A deferred resume that is refused after all is lost like any other refused one.
    const refused = (): void => {
      if (endedAs === "suspended") markSdkSessionEndedUnexpectedly(id);
      setSdkSessionStatus(id, endedAs === "suspended" ? "failed" : endedAs);
    };
    this.reopeningExited.add(id);
    // A continuation, not a new session, to every count and card that tells the two apart.
    noteSessionRestoring(row.id, row.taskId);
    try {
      if (!existsSync(row.cwd)) throw new Error(`its working directory ${row.cwd} no longer exists`);
      await this.resume(row);
    } catch (error) {
      if (this.handles.has(id)) {
        // Adopted, then a later step threw: the conversation is open again and its pump owns it.
        console.error(`[sdk] ${id} reopened, but a step after adoption failed:`, error);
      } else {
        if (this.shuttingDown || error instanceof LiveRunDraining) {
          setSdkSessionStatus(id, endedAs);
          throw error;
        }
        // The bound a restore has: past it, a deferral is a refusal.
        const deferrals = keepDeferred && error instanceof ResumeDeferred ? this.countResumeDeferral(id) : null;
        if (deferrals !== null && deferrals < MAX_RESUME_DEFERRALS) {
          setSdkSessionStatus(id, "suspended");
          throw error;
        }
        refused();
        throw error;
      }
    } finally {
      this.reopeningExited.delete(id);
    }
    const session = this.registry.getSession(id);
    if (session) {
      // Reopened: adoption cleared the mark, and an end from here on is decided afresh by the new
      // driver's pump.
      this.resumeDeferrals.delete(id);
      clearSdkSessionResumeDeferrals(id);
      return session;
    }
    // A driver no card holds must not keep the conversation open with nothing to show or end it.
    let stopFailure: string | null = null;
    if (this.handles.has(id)) {
      try {
        await this.stop(id);
      } catch (error) {
        stopFailure = error instanceof Error ? error.message : String(error);
      }
    }
    if (this.shuttingDown) setSdkSessionStatus(id, endedAs);
    else refused();
    throw new Error(stopFailure === null
      ? "its agent started but did not register"
      : `its agent started but did not register, and could not be stopped (${stopFailure})`);
  }

  /**
   * The stop itself, without lifting the session's pause. Shutdown's path (`stopAll`): the
   * daemon is going down, not the session, and `PauseManager.stop()` has already continued the
   * driver's processes so it can drain while keeping the pause record, which the next daemon
   * restores and freezes again. Lifting it here would forget the operator's pause on every
   * restart.
   */
  private drain(id: string): Promise<void> {
    const existing = this.stopPromises.get(id);
    if (existing) return existing;
    const handle = this.handles.get(id);
    if (!handle) return Promise.resolve();
    this.stopping.add(id);
    const heldRetry = this.holdCapacityRetry(id);
    const stopping = (async () => {
      await handle.stop();
      await this.pumps.get(id)?.catch(() => {});
    })();
    this.stopPromises.set(id, stopping);
    void stopping.then(
      () => {
        if (this.stopPromises.get(id) === stopping) this.stopPromises.delete(id);
      },
      () => {
        if (this.stopPromises.get(id) !== stopping) return;
        this.stopPromises.delete(id);
        // A rejected stop left this same handle live. Make it reachable again; an
        // interactive join restores the card presentation in its own catch handler.
        if (this.handles.get(id) !== handle) return;
        this.stopping.delete(id);
        // Nothing settled the turn the retry was holding, so the live session needs it back.
        if (heldRetry) this.rearmCapacityRetry(id, handle, heldRetry);
      },
    );
    return stopping;
  }

  /**
   * The driver's own child process, for the pause freezer (`src/server/pause/freezer.ts`), or
   * null when it has none. Pi's driver runs inside the daemon and reports `process.pid` as its
   * recovery process; that is never a process anyone may stop, so it reads as none here.
   */
  driverProcessId(id: string): number | null {
    const pid = this.handles.get(id)?.recoveryProcessId ?? null;
    return pid !== null && Number.isSafeInteger(pid) && pid > 1 && pid !== process.pid ? pid : null;
  }

  /**
   * Stop every driver, gracefully, because the daemon is going down.
   *
   * The graceful-drain half of the source plan's one accepted regression: an embedded
   * session's subprocess dies with us, so the least we can do is interrupt it, let it close
   * its session file, and record that we are the ones who ended it - `suspended`, which is
   * what `restore` picks back up. Bounded, because a shutdown that hangs on one wedged
   * driver is worse than one that leaves it to the OS.
   */
  async stopAll(timeoutMs = 5000): Promise<void> {
    this.shuttingDown = true;
    // Preparation can exist before the listener callback starts the pass. Clear those views
    // immediately, then give in-flight launches the same bounded graceful-drain window as
    // already-adopted handles. A launch that finishes later still sees `shuttingDown` and
    // cleans up its own handle instead of adopting it after teardown.
    for (const row of this.preparedRestoreRows ?? []) {
      this.registry.removeRestoringSession(row.id);
    }
    const ids = [...this.handles.keys()];
    const startupOwnership = Promise.allSettled([
      ...(this.restorePromise ? [this.restorePromise] : []),
      ...this.startOwnership,
    ]);
    const drained = Promise.allSettled(ids.map((id) => this.drain(id)));
    await Promise.race([Promise.allSettled([startupOwnership, drained]), sleep(timeoutMs)]);
    // Whatever did not drain in time is still OUR session and still resumable: the row has
    // to say so before the process goes, because after that nothing will.
    for (const id of ids) {
      if (!this.handles.has(id)) continue;
      try {
        setSdkSessionStatus(id, this.endsHibernated(id) ? "hibernated" : "suspended");
      } catch (err) {
        console.error(`[sdk] could not mark ${id} suspended:`, err);
      }
    }
    // After the rows say who ended these sessions: what the agents started is not tracked by any
    // handle, and the daemon is the last thing that can say which processes were theirs. Started
    // here and awaited by shutdown (`leftoversStopped`), so it runs beside the drains that follow
    // instead of adding its time to them. An agent that did not drain above is still running, with
    // everything it started beneath it, and nothing else will end that once the daemon is gone.
    const stuckDrivers = ids.flatMap((id) => (this.handles.has(id) ? [this.driverProcessId(id)] : []))
      .filter((pid): pid is number => pid !== null)
      // The pid alone says nothing about which process holds it by the time the sweep looks.
      .map((pid) => { try { return { pid, birth: processBirth(pid) }; } catch { return { pid, birth: null }; } });
    this.leftoverSweep = Promise.resolve()
      .then(() => (this.deps.reapLeftovers ?? reapSessionLeftovers)([...this.sessionRoots], { stateDirectory: stateDir(), stuckDrivers }))
      .then(() => undefined, (error) => { console.error("[sdk] could not stop what session agents left running:", error); });
  }

  /** Settles once the sweep `stopAll` started has finished. Shutdown awaits it before it closes the database. */
  get leftoversStopped(): Promise<void> {
    return this.leftoverSweep;
  }

  /**
   * Whether the agent this task was dispatched to is still there - or null if it was never
   * an embedded one.
   *
   * The SDK arm of the three-valued liveness contract `homeAlive` states, and the reason it
   * can be stricter: `homeAlive`'s `null` means "no installed terminal backend could tell
   * us", which is a question this supervisor never has to ask. Either we are holding the
   * handle, or the durable row says what became of it. Null here is not that uncertainty -
   * it means this task has no embedded session at all, so the caller should go on and ask
   * the terminal axis, which is the only other place an answer could come from.
   *
   * Answered from the ROW as well as the map because it is consulted during startup
   * reconciliation, which runs before `restore` has relaunched anything: a row that says it
   * was alive is a session this daemon is about to pick back up, and reading the empty
   * handle map at that moment would reclaim its worktree out from under it.
   */
  taskLiveness(taskId: string): boolean | null {
    const newest = this.newestRowForTask(taskId);
    if (!newest) return null;
    return this.handles.has(newest.id) || sdkSessionIsLive(newest);
  }

  /**
   * The embedded session id this task's agent is (or is about to be) driving, or null.
   *
   * Same row `taskLiveness` reads, and it exists because a caller sometimes needs to bind
   * to that session rather than merely know it is there. Startup reconciliation is the one:
   * a daemon that died between `start()` persisting the row and the dispatcher recording
   * `sessionId` left a `dispatching` task whose agent is real and about to be resumed, and
   * the id is the only thing that can finish that dispatch.
   *
   * Answers only for a LIVE row, so a task whose last embedded session ended is not handed
   * a dead id to bind itself to.
   */
  liveSessionForTask(taskId: string): string | null {
    const newest = this.newestRowForTask(taskId);
    if (!newest) return null;
    return this.handles.has(newest.id) || sdkSessionIsLive(newest) ? newest.id : null;
  }

  /**
   * The row that answers for a task. Newest wins: a task re-dispatched after a failure has
   * two rows, and only the last one is about it now.
   */
  private newestRowForTask(taskId: string): SdkSessionRow | null {
    const rows = listSdkSessions().filter((r) => r.taskId === taskId);
    return rows.length === 0 ? null : rows[rows.length - 1]!;
  }

  /**
   * Record the fixed part this start counted, exactly, once a turn it sent has been answered: from
   * then on the transcript's last request is one sent with it, which the next resume's preflight
   * takes off. Only a turn that ended cleanly with usage proves that; one refused for its size or
   * capacity, or ended with no usage (as when its login closed), may have left the last request as
   * it was, so it commits nothing and the row keeps the smaller figure the start lowered it to.
   * Read from the handle at commit time, so a start that measured itself again (a mission-only
   * restart) records that figure.
   */
  private commitContextFixed(id: string, handle: SdkSessionHandle, failure: SdkTurnFailure | undefined, usage: unknown): void {
    if (!this.pendingContextFixed.has(id)) return;
    if (failure || usage === null || usage === undefined) return;
    const tokens = handle.contextFixedTokens ?? this.pendingContextFixed.get(id);
    // An auxiliary write: a failure is logged and left pending for the next clean turn, never
    // allowed to end the event pump (and the session) before the registry hears this turn ended.
    try {
      if (tokens !== undefined) recordSdkSessionContextFixed(id, tokens);
      this.pendingContextFixed.delete(id);
    } catch (error) {
      console.warn(`[sdk] could not record the context preflight's fixed part for ${id}:`, error);
    }
  }

  /**
   * Best-effort durable mirror of the driver's turn lifecycle.
   *
   * A write failure after delivery cannot change an already-acknowledged turn into a
   * rejection: the caller would reasonably retry text the harness already accepted.
   * Pre-delivery reservation is deliberately stricter and writes directly in `send`, before
   * the driver is invoked. Lifecycle events and rejected-send rollback use this best-effort
   * mirror, preferring an extra recovery prompt over silently losing accepted work.
   */
  private recordTurnInProgress(id: string, turnInProgress: boolean): void {
    try {
      setSdkSessionTurnInProgress(id, turnInProgress);
    } catch (err) {
      console.error(
        `[sdk] could not record turn state for ${id}:`,
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  /**
   * The acknowledging door for a human turn: capture it unless the prompt hook already did.
   *
   * The entry is marked captured only once this door's capture returned a goal. A refused
   * prompt or a failed write leaves it confirmed, so a later echo still records the turn.
   */
  private captureAcknowledgedGoal(
    id: string,
    accepted: AcceptedGoalPrompt,
    humanEcho: HumanEchoTicket | null,
    disposition: SdkSendDisposition,
  ): void {
    if (!humanEcho) {
      this.captureGoalBestEffort(id, accepted);
      return;
    }
    if (confirmHumanEcho(humanEcho, { queued: disposition === "steered" }).captured) return;
    if (this.captureGoalBestEffort(id, accepted, humanEcho)) markHumanEchoCaptured(humanEcho);
  }

  /**
   * The conversation key a follow-up's prompt-hook echo will carry, or null when nothing will
   * record the follow-up.
   *
   * A launch-window follow-up names the session id, which no hook reports. Once the launch
   * generation has bound, that is its native key. Before it, the entry waits under the
   * session id and the bind re-keys it. A clear discarded the generation, so its follow-ups
   * are never recorded and need no expectation.
   */
  private followUpEchoKey(id: string, accepted: AcceptedGoalPrompt): string | null {
    if (accepted.noteKey !== id) return accepted.noteKey;
    if (!this.launchGoalNoteKeys.has(id)) return null;
    return this.launchGoalNoteKeys.get(id) ?? id;
  }

  /**
   * Goal persistence cannot turn an acknowledged driver send into a retryable failure.
   * Answers whether a goal was recorded now; a launch-window prompt held for the bind is not.
   */
  private captureGoalBestEffort(
    id: string,
    accepted: AcceptedGoalPrompt,
    ticket: HumanEchoTicket | null = null,
  ): boolean {
    try {
      if (accepted.noteKey === id) {
        // A direct injection can be acknowledged on either side of the first `bound` event.
        // Before it, preserve ordering behind turn one. After it, use the launch generation's
        // native key rather than the now-stale synthetic key. A clear deletes that generation
        // from `launchGoalNoteKeys`, so its late acknowledgement is discarded instead of
        // leaking into the replacement conversation.
        if (!this.launchGoalNoteKeys.has(id)) return false;
        const launchNoteKey = this.launchGoalNoteKeys.get(id);
        if (launchNoteKey === null || launchNoteKey === undefined) {
          const pending = this.pendingLaunchGoalPrompts.get(id) ?? [];
          pending.push({ prompt: accepted.prompt, ticket });
          this.pendingLaunchGoalPrompts.set(id, pending);
          return false;
        }
        return this.registry.captureAcceptedPrompt(id, accepted.prompt, launchNoteKey) !== null;
      }
      return this.registry.captureAcceptedPrompt(id, accepted.prompt, accepted.noteKey) !== null;
    } catch (err) {
      console.error(
        `[sdk] could not capture accepted Goal prompt for ${id}:`,
        err instanceof Error ? err.message : String(err),
      );
      return false;
    }
  }

  /**
   * Why a write must not reach this session's driver because its child is frozen, or null. A
   * stopped child never answers, so a write queued to it would hold this session's whole send
   * chain until the thaw.
   */
  private pauseGate(id: string): string | null {
    return this.deps.pause?.frozenRefusal(id) ?? null;
  }

  /**
   * Whether the operator's pause holds this session at all, frozen or not. What an AUTOMATED turn
   * asks - `pauseGate` only answers whether a process is stopped, and an agent with none to stop
   * (Pi) is held without ever being frozen. The restart continuation does not ask this: it is how
   * a restored driver comes back, and the pause freezes it again once it has.
   */
  private heldByPause(id: string): boolean {
    return (this.registry.getSession(id)?.pause ?? null) !== null;
  }

  private serialize<T>(id: string, op: (handle: SdkSessionHandle) => Promise<T>): Promise<T> {
    const handle = this.handles.get(id);
    const noLiveDriver = () => new Error(`no live driver for session ${id}`);
    if (transferForSource(id)) return Promise.reject(new Error(TRANSFER_HOLD_REASON));
    const frozen = this.pauseGate(id);
    if (frozen) return Promise.reject(new SessionFrozenError(frozen));
    if (!handle || this.stopping.has(id) || taskSessionClosureForSession(id)) return Promise.reject(noLiveDriver());
    const prior = this.sends.get(id) ?? Promise.resolve();
    // `catch` on the chain, never on the returned promise: a failed delivery must not stop
    // the next one from being attempted, and must still reject for the caller that made it.
    const next = prior.then(() => {
      // Exit deletes the ownership maps but cannot cancel a chain that is already built, and
      // stop keeps the handle until the pump consumes `exited` or the stream ends. Identity
      // alone would let a queued turn land on the half of a terminal handoff being torn down.
      if (transferForSource(id)) throw new Error(TRANSFER_HOLD_REASON);
      const frozenNow = this.pauseGate(id);
      if (frozenNow) throw new SessionFrozenError(frozenNow);
      if (this.handles.get(id) !== handle || this.stopping.has(id) || taskSessionClosureForSession(id)) throw noLiveDriver();
      return op(handle);
    });
    this.sends.set(
      id,
      next.catch(() => {}),
    );
    return next;
  }

  /**
   * The work unit decision for relaunching `row`. A restore or a wake is a start, so it decides
   * again, once. The process it replaces has ended, so what that one carried no longer
   * describes anything. Decided from the task that OWNS the session now, not from `row.taskId`,
   * which is launch provenance: an agent started with no work unit may since have been assigned
   * another unit's task, and the restored agent runs that task, so it must carry that task's id.
   * With no current owner, the launch task is what the session last worked for. A hibernation
   * wake names its task (`ownerTaskId`): hibernating cleared the task's session pointer, so the
   * lookup would otherwise fall back to the launch task.
   */
  private restoreWorkUnitId(row: SdkSessionRow, ownerTaskId: string | null = null): string | null {
    return launchWorkUnitId(this.restoreOwnerTask(row, ownerTaskId));
  }

  /** The task that owns a restored session now, with its launch task only as the fallback. */
  private restoreOwnerTask(row: SdkSessionRow, ownerTaskId: string | null = null): Task | null {
    const ownerId = ownerTaskId ?? taskIdForSession(row.id) ?? row.taskId;
    // The registry first, then SQLite: the registry may already have dropped a finished task.
    return ownerId ? (this.registry.getTask(ownerId) ?? getDurableTask(ownerId) ?? null) : null;
  }

  /**
   * Relaunch one persisted session, continuing the SAME conversation.
   *
   * `resume` is the harness-native id the driver reported when it bound, which is what
   * makes this a continuation rather than a new session wearing an old card: the note,
   * queue, goal and work episode are all keyed on it, and a fresh id would strand every one
   * of them. A row that never got that far has nothing to continue and is refused here.
   *
   * `workUnitId` is that relaunch's decision. The restore loop makes it first, so the span
   * reporting the attempt carries the same value; a wake lets this make it.
   */
  private async resume(
    row: SdkSessionRow,
    ownerTaskId: string | null = null,
    workUnitId: string | null = this.restoreWorkUnitId(row, ownerTaskId),
  ): Promise<void> {
    if (row.extraDirs === null) throw new ResumeDeferred("additional checkout grants could not be read");
    const task = row.taskId ? this.registry.getTask(row.taskId) : null;
    // The owning task decides, like the work unit: launch provenance does not track reassignment.
    const owner = this.restoreOwnerTask(row, ownerTaskId) ?? task;
    // For a system resident these are replaced by its own tools below (`preapprovedMissionToolsFor`).
    const preapprovedMissionTools = [
      ...(owner
        ? [...intentMissionMcpTools(owner, featureEnabled(EDITABLE_INTENT_FLAG_ID)), ...guidanceSetupLaunchTools(owner.id)]
        : []),
      ...(row.agent ? submitWorkTools(row.agent, sessionSubmitsWork(owner?.workflowId, row.agentSessionId ?? row.id)) : []),
    ];
    // Older task-backed rows reconstruct the launch grants once and record them on adoption.
    const extraDirs = row.extraDirs ?? (task?.extraRepos ?? [])
      .flatMap((entry) => entry.worktreePath ? [entry.worktreePath] : []);
    using reservation = reserveWorktreeUse([row.cwd], extraDirs);
    if (!reservation) throw new ResumeDeferred("automatic cleanup currently owns this checkout");
    if (!row.agent) throw new Error("its harness is not one this build knows");
    const agent = row.agent;
    const spec = sdkFor(agent);
    if (!spec) throw new Error(`${row.agent} has no embedded driver in this build`);
    const scoped = capabilitiesFor(agent).interactiveDispatchOnly === true;
    if (scoped && !factoryDispatchEnabled()) throw new Error("Factory Droid preview is unavailable.");
    const continueInterrupted = row.turnInProgress && !scoped;
    if (!row.agentSessionId) {
      throw new Error("it never reported a session id, so there is nothing to continue");
    }
    const stateHome = createDisposableAgentStateHome();
    let mcp: MissionMcpDescriptor | null = null;
    let callerCredential: string | null = null;
    // Only for a harness with an MCP client to register it with - the same capability read
    // `dispatchEmbedded` makes before it composes one. Pi has none, and its driver refuses a
    // descriptor rather than dropping it, so composing one here would fail every restart of
    // a session that launched perfectly well. A managed Pipeline cannot be on such a harness
    // in the first place (`supportsManagedPipelineHost`), so the branch below is unreachable
    // for one rather than weakened by this.
    const scopedMcp = capabilitiesFor(agent).scopedMissionMcp !== undefined;
    const harnessMcp = row.agent ? carriesMissionMcp(row.agent) || scopedMcp : false;
    try {
      if (harnessMcp) {
        mcp = await (this.deps.missionMcpDescriptor ?? missionMcpDescriptor)(
          row.cwd,
          stateHome,
        );
      }
    } catch (err) {
      if (task?.kind === "pipeline") {
        const why = err instanceof Error ? err.message : String(err);
        cleanupDisposableAgentStateHome(stateHome);
        throw new Error(`managed Pipeline resume could not resolve Mission MCP: ${why}`);
      }
      console.error(
        `[sdk] could not resolve Mission MCP while resuming ${row.id}:`,
        err instanceof Error ? err.message : String(err),
      );
    }
    // A conversation that launched with Mission tools must not silently resume without them.
    if (scopedMcp && !mcp) {
      cleanupDisposableAgentStateHome(stateHome);
      throw new ResumeDeferred("its Mission Control tools could not be registered for the resume - rebuild with: npm run build");
    }
    if (task?.kind === "pipeline") {
      callerCredential = newPipelineCallerCredential();
      mcp = missionMcpDescriptorForPipelineTask(mcp, callerCredential, stateHome);
      if (!mcp) {
        cleanupDisposableAgentStateHome(stateHome);
        throw new Error(
          "managed Pipeline resume requires Mission Control's MCP server - rebuild with: npm run build",
        );
      }
      let published: Awaited<ReturnType<typeof verifyMissionMcpTools>>;
      try {
        published = await (this.deps.verifyMissionMcpTools ?? verifyMissionMcpTools)(
          ["adopt_pipeline_run", "report_pipeline_workspace"],
          mcp,
        );
      } catch (error) {
        cleanupDisposableAgentStateHome(stateHome);
        throw error;
      }
      if (!published.ok) {
        cleanupDisposableAgentStateHome(stateHome);
        throw new Error(
          `managed Pipeline resume requires its Pipeline reporting tools, but ${published.reason}`,
        );
      }
    }
    // A resumed MCP-client session needs both tools named by the launch guidance.
    //
    // Unlike a refused dispatch, a refused resume costs a conversation, so only a VERDICT is
    // terminal: a bundle that answered the handshake without a required tool. Everything short of
    // that - no server resolved, a bundle not built (yet), a handshake that threw or never
    // completed - says nothing about the bundle a rebuild or a calmer boot will find, so the
    // row is DEFERRED: left `suspended` for the next restore rather than failed and evicted.
    if (capabilitiesFor(row.agent).missionTools?.mechanism === "mcp-client") {
      // A system resident also needs its own tools, which its standing instructions direct it to
      // use. A harness it cannot run on is still a system resident here; its launch refuses below.
      const systemResident = await residentSystemBoundaryForTask(row.agent, row.taskId).then((boundary) => boundary !== undefined, () => true);
      const required = systemResident ? [...new Set([...OPERATOR_INPUT_TOOLS, ...copilotRequirementTools()])] : OPERATOR_INPUT_TOOLS;
      const ask = systemResident
        ? `this session requires Mission Control's ${required.join(", ")} tools, but`
        : "this session requires Mission Control's request_input and request_plan_decisions tools, but";
      if (!mcp) {
        cleanupDisposableAgentStateHome(stateHome);
        throw new ResumeDeferred(`${ask} its MCP server could not be resolved for the resume - rebuild with: npm run build`);
      }
      let published: Awaited<ReturnType<typeof verifyMissionMcpTools>>;
      try {
        published = await (this.deps.verifyMissionMcpTools ?? verifyMissionMcpTools)(required, mcp);
      } catch (error) {
        cleanupDisposableAgentStateHome(stateHome);
        throw new ResumeDeferred(`${ask} its MCP server could not be checked: ${error instanceof Error ? error.message : String(error)}`);
      }
      if (!published.ok) {
        cleanupDisposableAgentStateHome(stateHome);
        if (published.cause === "missing-tools") throw new Error(`${ask} ${published.reason}`);
        throw new ResumeDeferred(`${ask} ${published.reason}`);
      }
    }
    if (task?.kind === "pipeline") {
      try {
        this.registry.registerManagedPipelineCaller(
          task.id,
          row.id,
          row.cwd,
          callerCredential!,
        );
        this.registry.beginManagedPipelineLaunch(task.id, row.id, row.cwd);
      } catch (error) {
        cleanupDisposableAgentStateHome(stateHome);
        throw error;
      }
    }
    // Read once, here, because both the channel and its prose fallback below carry the same
    // text and must not be able to disagree about what this session was launched under.
    const resumeStanding = standingInstructionsForResume(row.agentSessionId ?? row.id);
    let adopted = false;
    // Held outside the `try` so a failure between launch and adoption can stop the driver it
    // started: nothing else owns it, and a retried wake would start a second one.
    let launched: SdkSessionHandle | null = null;
    // Puts back the fixed part this restore lowers, on every exit that sends nothing.
    let restoreFixed = (): void => {};
    try {
      const residentStateDir = await residentStateForTask(row.taskId);
      const boundary = await residentSystemBoundaryForTask(row.agent, row.taskId);
      const preapproved = preapprovedMissionToolsFor(boundary, preapprovedMissionTools);
      const namedEnvironment = await launchAgentEnvironment(!!residentStateDir || task?.kind === "resident");
      const childOwner = createSdkChildOwner(row.id);
      const scriptedAgent = voicePracticeLaunch(task);
      // Measured again on every restore: native configuration is read again at each start.
      const resumedPreflight = await residentContextPreflightForTask(row.taskId);
      const resumedSize = resumedPreflight ? resumedRequestSize(row) : { tokens: null, unreadable: false };
      const resumedTokens = resumedSize.tokens;
      // An interrupted restore sends its continuation as the resumed conversation's next turn.
      const continuation = continueInterrupted ? RESTART_CONTINUATION_PROMPT : null;
      const contextPreflight = resumedPreflight && {
        ...resumedPreflight, resumedRequestTokens: resumedTokens, resumedFixedTokens: row.contextFixedTokens ?? null,
        ...(resumedSize.unreadable ? { resumedUnreadable: true as const } : {}),
        ...(continuation ? { continuationPrompt: continuation } : {}),
      };
      const snapshotMcp = task ? this.residentMcp?.(task) ?? null : null;
      const estimated = estimatedContextDecision({
        agent: row.agent, preflight: contextPreflight, model: row.model ?? null, standingInstructions: resumeStanding || null,
        missionServer: mcp?.serverName ?? null, residentMcp: snapshotMcp,
        resumedRequestTokens: resumedTokens,
        resumedFixedTokens: row.contextFixedTokens ?? null,
        resumedUnreadable: resumedSize.unreadable,
        openingPrompt: continuation,
      });
      if (estimated.kind === "refuse") throw new Error(estimated.message);
      // Before the driver can send anything on the resumed conversation. Put back if the launch
      // fails, which sends nothing: the earlier figure still describes the last request.
      if (estimated.fixedTokens !== undefined) lowerSdkSessionContextFixed(row.id, estimated.fixedTokens);
      // Best effort, and never throws: it runs on exits whose own cleanup (stopping an unadopted
      // driver, removing its state home) must still happen, often because the database failed.
      restoreFixed = () => {
        if (estimated.fixedTokens === undefined) return;
        try {
          restoreSdkSessionContextFixed(row.id, row.contextFixedTokens ?? null);
        } catch (rollbackError) {
          console.error(`[sdk] could not restore the context preflight's fixed part for ${row.id}:`, rollbackError);
        }
      };
      const restoredMcp = estimated.kind === "mission-only" ? estimated.residentMcp : snapshotMcp;
      const restoredNotice = estimated.kind === "mission-only" ? estimated.notice : undefined;
      // Its options are awaited inside the try, so a refusal or preparation failure puts the figure back too.
      let handle: SdkSessionHandle;
      try {
        const residentCompaction = await residentNativeCompactionForTask(row.taskId, row.residentCompactionTokenLimit);
        const residentLaunch = await systemResidentLaunch(boundary, mcp?.serverName ?? null);
        liveRun.assertCanStart();
        handle = await spec.launch({
          childOwner,
          ...(contextPreflight ? { contextPreflight } : {}),
          ...(scriptedAgent ? { scriptedAgent } : {}),
          namedEnvironment,
          cwd: row.cwd,
          stateHome,
          // No prompt: this is a continuation, and re-sending the original intent would make the
          // agent start the task over on top of whatever it had already done.
          prompt: "",
          assertCanStart: () => liveRun.assertCanStart(),
          residentStateDir,
          ...residentLaunch,
          deferResidentOpening: residentOpeningForTask(row.taskId, row.id, true),
          residentCompaction,
          // Every relaunch of a session whose operator turned Remote Control on (restore, wake,
          // reopen) reattaches the same remote session with no confirmation (D5, D18).
          ...this.remoteControlForRelaunch(row),
          ...this.remoteApprovalsFor(row.id, !!boundary),
          model: row.model,
          effort: row.effort,
          // From the row, not the task: the relaunch renders the flag layer the first launch
          // did, even if somebody has since edited the task's pin.
          advisorModel: row.advisorModel,
          permissionMode: row.permissionMode,
          mcp: missionMcpForSession(mcp, row.id, launchMissionCalls(row.agent, boundary)),
          // Decided again from the task, like the resume of a terminal launch (`resumeContext`).
          ...(preapproved.length ? { preapprovedMissionTools: preapproved } : {}),
          ...(requiresInstalledMissionTools(row.agent, row.taskId) ? { missionToolsRequired: true } : {}),
          ...(capabilitiesFor(row.agent).missionTools?.mechanism === "installed-extension"
            ? { missionToolCaller: missionToolCaller(row.id) } : {}),
          // A resident's MCP set comes from its run's snapshot, never from native configuration,
          // so a restart resumes exactly the servers it launched with.
          residentMcp: restoredMcp,
          extraDirs,
          // Rebuilt for the restored driver under the same session id: a restart may have swept
          // the old folder, and the catalog or the enabled set may have moved since.
          sessionSkillsDir: prepareSessionSkills(row.agent, "sdk", { kind: "session", sessionId: row.id }).directory,
          // A restore has no required skills to enforce; a refused folder is only discarded.
          sessionSkillsRefused: (reason) => void refusedSessionSkills(agent, row.id, reason, []),
          // Replayed from THIS session's launch snapshot, never re-resolved. A daemon restart
          // ends the process that carried the operator's text, so a resume that omitted it
          // would quietly drop a rule the session had been running under - but re-reading live
          // configuration would be worse, because it would hand the session a rule it was
          // never launched with. A session keeps the standing instructions it launched with.
          //
          // Read by note key rather than through the registry: `adopt` has not run yet, so
          // this session has no card to ask.
          standingInstructions: resumeStanding,
          // The SAME text as prose, for a driver that finds its channel unusable on this path
          // too. A resume has no turn one to compose the block into, but that is an argument
          // about where it goes, not about whether it is sent: this session was launched under
          // these rules, the restart is the daemon's doing and not the operator's, and coming
          // back running under none of them is the one outcome the operator cannot see.
          //
          // The block ALONE, without the original intent, because the intent is already in the
          // conversation being reopened - re-sending it would make the agent start the task
          // over on top of work it had already done. And only ever the block a snapshot records
          // as having ridden the durable channel: one that rode turn one is in the transcript
          // this resume reopens, so `standingInstructionsForResume` already returns `""` for it
          // and nothing is repeated.
          standingInstructionsPrompt: resumeStanding,
          resume: row.agentSessionId,
          // The same session id derives the same parent, so the restored process continues the
          // trace its first launch started rather than opening a second one.
          traceContext: sessionTraceContext(row.id),
          workUnitId,
        });
      } catch (error) {
        restoreFixed();
        // A slow or unreachable tool server says nothing about the saved conversation: retry the restore.
        const transient = (error instanceof FactoryDiagnostic && error.code === "mission-tools-delayed")
          || (error instanceof FactoryMissionToolsError && error.retryable);
        throw scopedMcp && transient ? new ResumeDeferred(error.message) : error;
      }
      launched = handle;
      // A signal can arrive while a provider handshake is in flight. The handle is now ours,
      // but no real Registry session has been published yet, so stop and clean it at this
      // existing ownership boundary instead of briefly adopting an actionable card.
      if (this.shuttingDown) {
        await handle.stop().catch(() => {});
        restoreFixed();
        cleanupDisposableAgentStateHome(stateHome);
        if (task?.kind === "pipeline") {
          this.registry.endManagedPipelineCaller(task.id, row.id, callerCredential!);
        }
        return;
      }
      this.adopt({
        ...(restoredNotice ? { contextNotice: restoredNotice } : {}),
        ...(estimated.fixedTokens !== undefined ? { contextFixedTokens: estimated.fixedTokens } : {}),
        registration: {
          id: row.id,
          agent: row.agent,
          missingEnvironment: namedEnvironment?.missing,
          unreadEnvironment: namedEnvironment?.unread,
          name: restoredName(row, task?.title ?? null),
          cwd: row.cwd,
          // An idle resume emits a binding but owes no assistant/result frame, so carry the
          // durable no-turn fact into the card that binding confirms. Fresh launches and
          // interrupted restores stay `starting`; the latter receives its recovery turn below.
          initialState: continueInterrupted ? "starting" : "idle",
          permissionMode: row.permissionMode,
          gitBranch: restoredBranch(row, task),
          gitRoot: task && !taskHasRepository(task) ? null : row.cwd,
          repoRoot: task && taskHasRepository(task) ? task.repoRoot : null,
          launchWorkUnitId: workUnitId,
        },
        handle,
        stateHome,
        durable: {
          driverInstance: childOwner.driverInstance,
          trackedChildDaemon: childOwner.trackedChildDaemon,
          taskId: row.taskId,
          extraDirs,
          model: row.model,
          effort: row.effort,
          advisorModel: row.advisorModel,
          agentSessionId: row.agentSessionId,
          turnInProgress: continueInterrupted,
          acceptedTurns: handle.hasActiveTurn ? 1 : 0,
        },
      });
      adopted = true;
      // What the driver reported about the channel it could actually use THIS time, applied
      // to the snapshot the same way a fresh launch applies it in `start`. A Codex resume can
      // find `developerInstructions` unusable now and send the stored block as prose instead;
      // the text is unchanged, so only the mechanism moves - but that field is what decides
      // whether a later assignment repeats the rule, and a snapshot still naming the durable
      // channel would tell it the rule was installed on a process that only heard it once.
      //
      // AFTER `adopt`, because the snapshot is keyed off the session card and there is none
      // before it.
      if (resumeStanding && handle.standingInstructionsMechanism === "prompt-prefix") {
        this.registry.markStandingInstructionsPrefixed(row.id);
      }
    } catch (error) {
      // Never adopted, so nothing was sent: the earlier fixed part still describes the last request.
      if (!adopted) restoreFixed();
      // A driver that started but was never taken by `adopt` (its row or registration write
      // threw) is stopped before its state home goes, as the shutdown branch does. The home goes
      // even when the stop fails: nothing will ever adopt that driver, and nothing else removes
      // a launch's private home, so keeping it would only strand it. A failed stop is logged.
      if (!adopted && launched && this.handles.get(row.id) !== launched) {
        await launched.stop().catch((stopError: unknown) => {
          console.error(`[sdk] could not stop the unadopted driver for ${row.id}:`, stopError);
        });
      }
      if (!adopted) cleanupDisposableAgentStateHome(stateHome);
      if (task?.kind === "pipeline") {
        this.registry.endManagedPipelineCaller(task.id, row.id, callerCredential!);
      }
      throw error;
    } finally {
      if (task?.kind === "pipeline") {
        this.registry.endManagedPipelineLaunch(task.id, row.id);
      }
    }
    if (continueInterrupted && liveRun.allowsStart()) {
      // BEFORE the send, not after it. This send is the one non-human delivery in the daemon
      // that was never written down at all: `send` already declines to seed a Goal from it -
      // no `acceptedGoal` is passed - but the agent's own prompt hook echoes the text straight
      // back, and the goal path can only tell that echo from a typed prompt by asking who
      // wrote it. Unrecorded, this prompt became a session's ask and was frozen onto the next
      // workflow run as "Original user goal", and it read as the operator's own words in the
      // conversation log.
      //
      // Recording it after the await was not enough. The driver can hand the turn over and the
      // agent can submit it while this call is still unresolved, so the hook reaches the daemon
      // first, finds nothing on file, and captures the continuation as the Goal - the very
      // substitution the record exists to prevent, still reachable through its own path. The
      // reservation closes that window; the release below gives it back when the driver is
      // known to have taken nothing.
      // A reservation refused because its attribution could not be stored
      // (`AutomatedAttributionError`) recorded nothing: the continuation is not sent, and nothing
      // is released, since a release would give back an earlier reservation of the same text.
      try {
        reserveInjection(row.id, RESTART_CONTINUATION_PROMPT, "harness");
      } catch (err) {
        console.error(
          `[sdk] could not continue interrupted turn for ${row.id}:`,
          err instanceof Error ? err.message : String(err),
        );
        return;
      }
      try {
        // Through the ordinary send path AFTER adoption: Codex can resume with an active
        // turn, and its handle must choose `turn/steer` rather than the launch-time seed's
        // unconditional `turn/start`. Claude's handle starts the new continuation turn.
        await this.send(row.id, { text: RESTART_CONTINUATION_PROMPT });
        // Landed. Confirming rather than recording afresh, or the reservation and this call
        // would each owe an echo and the surplus would be spent silencing a later human turn.
        // The journal waits until here on purpose: a reservation describes a send that has not
        // happened, and the durable archive must carry turns that exist.
        confirmReservedInjection(row.id, RESTART_CONTINUATION_PROMPT, "harness");
      } catch (err) {
        // Positive evidence that nothing was delivered: `send` rejects only when the guard
        // refused before the driver was invoked, or the driver refused the turn outright. No
        // echo is coming, so the reservation goes back rather than sitting there waiting to
        // swallow a later turn that happens to repeat the text.
        releaseInjection(row.id, RESTART_CONTINUATION_PROMPT);
        // The conversation itself DID resume, so do not send it through the unresumable
        // eviction path. Keep the durable bit set: another daemon restart may recover it,
        // and the live card still gives the operator an honest place to retry.
        console.error(
          `[sdk] could not continue interrupted turn for ${row.id}:`,
          err instanceof Error ? err.message : String(err),
        );
      }
    }
  }

  /**
   * Show a session that could not be resumed, then take it away again.
   *
   * The point is the `session_remove` at the end of it: two subscribers settle durable state
   * on that event and on nothing else, so a session that simply never came back would leave
   * its task `running` and its workflow binding held, with no card anywhere to explain it.
   * Registering a card for a few seconds is how the ordinary teardown gets to run.
   */
  private registerAndEvict(row: SdkSessionRow, why: string, status: "failed" | "exited" = "failed"): void {
    try {
      setSdkSessionStatus(row.id, status);
      if (!row.agent) return;
      const task = row.taskId ? this.registry.getTask(row.taskId) : null;
      if (this.registry.sdkRegistrationRefusal(row.id)) return;
      this.registry.registerSdkSession({
        id: row.id,
        agent: row.agent,
        taskId: row.taskId,
        name: restoredName(row, task?.title ?? null),
        cwd: row.cwd,
        permissionMode: row.permissionMode,
        gitBranch: restoredBranch(row, task),
        gitRoot: task && !taskHasRepository(task) ? null : row.cwd,
        repoRoot: task && taskHasRepository(task) ? task.repoRoot : null,
      });
      this.registry.applyDriverEvent(row.id, {
        kind: "exited",
        reason: `could not be resumed: ${why}`,
        resumable: false,
      });
    } catch (err) {
      console.error(`[sdk] could not surface the unresumable session ${row.id}:`, err);
    }
  }

  /** The only projection from a durable SDK row into pre-driver presentation. */
  private restoringView(row: SdkSessionRow): RestoringSession {
    const task = row.taskId ? this.registry.getTask(row.taskId) : null;
    return {
      id: row.id,
      agent: row.agent,
      name: restoredName(row, task?.title ?? null),
      cwd: row.cwd,
      repoRoot: task && taskHasRepository(task) ? task.repoRoot : null,
      taskId: row.taskId,
      taskTitle: task?.title ?? null,
      createdAt: row.createdAt,
    };
  }

  /**
   * Feed one handle's events into the registry until they stop.
   *
   * The whole loop is guarded because this runs detached: an adapter that throws mid-stream
   * must not take the daemon with it, and the session must still leave the dashboard.
   * Whatever ends the stream - a clean `exited`, an adapter throwing, or the iterator simply
   * finishing - converges on the same eviction, because a card left behind by a driver that
   * is gone is a card whose Send button lies.
   */
  private async pump(id: string, handle: SdkSessionHandle, instance: string): Promise<void> {
    // The final write covers a stream that returns or throws without an `exited` event; the
    // event path writes earlier too, because a daemon dying between that event and the
    // stream ending must not leave a row claiming the session is still resumable.
    let outcome: SdkSessionStatus = "exited";
    let observedPid: number | null = null;
    // The scans behind the recorded lifetime, in the order they were asked for. Never awaited
    // ahead of an event: a fleet scan takes seconds on a loaded machine, and holding `bound`
    // behind one left the registry without the agent's identity while that agent was already
    // calling Mission Control - a scout's report was then attributed to no work episode, and
    // its completion refused it as never submitted. Unknown is already the safe answer here.
    let lifetime = Promise.resolve();
    const captureProcess = (pid: number | null): void => {
      // A replacement must never inherit its predecessor's absence proof. Null is unknown.
      // Synchronous, so it still lands before the event that revealed the new pid.
      if (pid !== observedPid) recordSdkSessionProcess(id, null);
      observedPid = pid;
      if (!pid || !Number.isSafeInteger(pid) || pid <= 0) return;
      // The driver held this pid when the scan was asked for, so its process started by then.
      // A scan that answers after the driver exited can find the pid reused by a process that
      // started later, and that one must never become this session's lifetime.
      const requestedAt = Date.now();
      lifetime = lifetime.then(async () => {
        try {
          const snapshot = await (this.deps.processSnapshot ?? listProcessesSnapshot)();
          const child = snapshot.processes.find((p) => p.pid === pid && p.startMs > 0
            && p.startMs <= requestedAt + PROCESS_START_SLACK_MS);
          if (!snapshot.unknownReason && child && this.lifetimeOwners.get(id) === handle && handle.recoveryProcessId === pid) {
            // Capture while this driver is owned. Fingerprinting a later lookup would
            // bless a replacement PID; retaining raw argv could disclose credentials.
            const darwinIdentity = process.platform === 'darwin'
              ? darwinCheckIdentity(`${child.startRaw} ${child.command}`) : null;
            recordSdkSessionProcess(id, { pid, startMs: child.startMs, ...(darwinIdentity ? {darwinIdentity} : {}) });
          }
        } catch { /* Missing inventory leaves the lifetime unknown, never a guessed exit. */ }
      });
    };
    try {
      if (handle.recoveryProcessId) captureProcess(handle.recoveryProcessId);
      for await (const evt of handle.events) {
        const pid = handle.recoveryProcessId ?? null;
        // No process scan per token. Binding retries a startup observation, and a changed
        // driver PID invalidates the saved lifetime before that driver's event is published.
        if (pid !== observedPid || (evt.kind === "bound" && pid)) captureProcess(pid);
        let deferIdle = false;
        const acceptance = this.acceptingTurns.get(id);
        const clear = this.pendingClears.get(id);
        if (evt.kind === "bound") {
          const beforeBinding = this.registry.getSession(id);
          const oldConversation = beforeBinding ? noteKeyFor(beforeBinding) : id;
          recordSdkSessionBinding(id, evt.agentSessionId, evt.modelId);
          if (evt.cleared) {
            this.cancelCapacityRetry(id);
            this.capacityAttempts.delete(id);
            if (acceptance) {
              acceptance.capacityFailure = undefined;
              acceptance.deferredDrain = undefined;
              acceptance.observedWorking = false;
              acceptance.deferredIdle = true;
              // A clear can bind after the next send reserved its slot. That send's
              // refusal must not restore recovery for the conversation just replaced.
              acceptance.recoverySettled = true;
            }
            this.pendingClears.delete(id);
            // Claude can accept /clear and the next prompt before reporting the new
            // identity. Drop only retiring work, even if the new send has acknowledged.
            const remaining = clear
              ? (this.unfinishedTurns.get(id) ?? 0) - clear.retiringTurns
              : acceptance ? 1 : 0;
            this.unfinishedTurns.set(id, remaining);
            this.recordTurnInProgress(id, remaining > 0);
            // Complete the old logical cycle, without spending a replacement reservation
            // or completing the replacement context.
            if (!this.shuttingDown) this.registry.applyDriverEvent(id, { kind: "turn_done", usage: null }, {
              workCycleKey: oldConversation, deferIdle: remaining > 0,
            });
          }
        }
        if (evt.kind === "state" && evt.state === "working") {
          if (acceptance) {
            acceptance.observedWorking = true;
            acceptance.deferredDrain = undefined;
            acceptance.deferredIdle = false;
          }
          if (acceptance?.capacityFailure) acceptance.capacityFailure.continuing = true;
          if ((this.unfinishedTurns.get(id) ?? 0) === 0 && (!acceptance || acceptance.capacityFailure)) {
            this.unfinishedTurns.set(id, 1);
            if (clear) clear.retiringTurns = 1;
          }
          this.recordTurnInProgress(id, true);
        }
        let retryPending: string | null = null;
        let holdWorkCycle = false;
        if (evt.kind === "turn_done" && !this.shuttingDown) {
          const outstanding = this.unfinishedTurns.get(id) ?? 0;
          // Spend the oldest reservation. A clear that never rotates must not prevent
          // subsequent results from settling turns once the retiring prefix is gone.
          const retiring = clear !== undefined && (clear.retiringTurns > 0 || outstanding === 0);
          if (clear?.retiringTurns) clear.retiringTurns--;
          // A working backstop can leave a slot no turn will ever finish. Only the
          // driver can disprove a real queue, and only for this exact completion.
          // Preserve the clear's retiring prefix and any provisional send.
          const drained = outstanding > 1 && !clear && handle.isDrainedAfter?.(evt);
          const remaining = drained ? (acceptance ? 1 : 0) : Math.max(0, outstanding - 1);
          this.unfinishedTurns.set(id, remaining);
          const capacityFailure = evt.failure?.kind === "capacity" && !(retiring && clear?.accepted) ? evt.failure : null;
          // An accepted turn still waiting will run anyway and is the retry; only a session
          // with nothing left to run needs one scheduled. Do not retry retiring work.
          if (capacityFailure && remaining === 0) {
            retryPending = this.scheduleCapacityRetry(id, handle, capacityFailure.message);
          } else if (capacityFailure) {
            // The queued turn is the retry, and the work is still unfinished until it ends.
            holdWorkCycle = true;
          } else {
            // A clean turn, or one that ended for a reason no retry answers (`exhausted`): the
            // capacity episode, if any, is over either way.
            this.cancelCapacityRetry(id);
            this.capacityAttempts.delete(id);
          }
          if (acceptance) {
            acceptance.observedWorking = false;
            acceptance.deferredDrain = drained ? evt : undefined;
            acceptance.deferredIdle = remaining > 0;
            acceptance.recoverySettled = remaining === 0 && retryPending === null;
            acceptance.capacityFailure = capacityFailure && remaining <= 1 && (holdWorkCycle || retryPending !== null)
              ? { reason: capacityFailure.message, continuing: false, retryScheduled: retryPending !== null } : undefined;
          }
          this.recordTurnInProgress(id, remaining > 0 || retryPending !== null);
          deferIdle = remaining > 0;
          this.commitContextFixed(id, handle, evt.failure, evt.usage);
        }
        // The driver is idle while a retry waits, but the work is not done. No current driver
        // reports idle after a turn ends; this keeps one that does from releasing it early.
        const heldIdle = evt.kind === "state" && evt.state === "idle" && this.capacityRetries.has(id);
        // Written when we LEARN it, not only when the stream closes: a driver reports its
        // exit and then ends, and a daemon that died between the two must not come back to a
        // row claiming this session is still running and resumable.
        if (evt.kind === "exited") {
          if (acceptance) acceptance.observedWorking = false;
          setSdkSessionStatus(id, this.endStatus(id));
        }
        if (evt.kind === "bound") this.noteReportedConversation(id, evt.agentSessionId);
        // An automatic re-enable (or the new remote session a refused reattach started) is kept, so
        // the next relaunch reattaches it rather than repeating the refusal and its notice.
        if (evt.kind === "remote_control" && evt.state === "on" && evt.bridgeId) {
          noteSdkSessionRemoteBridge(id, evt.bridgeId, evt.url ?? null);
        }
        if (evt.kind === "remote_control") this.settleRemoteHandover(id, evt);
        if (!this.shuttingDown && !heldIdle) {
          const projected = evt.kind === "permission_mode" && handle.getEffectivePermissionMode
            ? { ...evt, mode: handle.getEffectivePermissionMode() }
            : evt;
          this.registry.applyDriverEvent(id, projected, { deferIdle, retryPending, holdWorkCycle });
          if (evt.kind === "bound") {
            // A clear replaces the conversation that accepted these launch-window prompts.
            // Never replay its objective under the replacement's native key.
            if (evt.cleared) this.launchGoalNoteKeys.delete(id);
            else if (this.launchGoalNoteKeys.get(id) === null) {
              this.launchGoalNoteKeys.set(id, evt.agentSessionId);
            }
            // Launch-window follow-ups were expected under the session id; their echoes carry
            // the native key from here on. A clear means nothing will record them.
            rekeyHumanEchoes(id, id, evt.cleared ? null : evt.agentSessionId);
            const prompts = evt.cleared
              ? []
              : (this.pendingLaunchGoalPrompts.get(id) ?? []);
            for (const { prompt, ticket } of prompts) {
              // The hook door may have reached a held follow-up first.
              if (ticket && confirmHumanEcho(ticket).captured) continue;
              const captured = this.captureGoalBestEffort(id, { prompt, noteKey: evt.agentSessionId });
              if (captured && ticket) markHumanEchoCaptured(ticket);
            }
            this.pendingLaunchGoalPrompts.delete(id);
          }
        }
        if (evt.kind === "exited") break;
      }
    } catch (err) {
      console.error(`[sdk] event stream for ${id} failed:`, err);
      outcome = "failed";
    } finally {
      if ((handle.recoveryProcessId ?? null) !== observedPid) captureProcess(handle.recoveryProcessId ?? null);
      // A pipe or event stream may close while its child lives. Only the adapter can
      // acknowledge OS child closure (or disposal for an in-process runtime).
      void handle.runtimeClosed?.then(() => recordSdkRuntimeClosed(id, instance))
        .catch(error => console.warn("[sdk] runtime closure could not be confirmed", id, error));
      this.handles.delete(id);
      // A driver that ended never reports, so nobody waits on it past this point.
      this.noteReportedConversation(id, null);
      this.sends.delete(id);
      this.pumps.delete(id);
      this.cancelCapacityRetry(id);
      this.capacityAttempts.delete(id);
      this.unfinishedTurns.delete(id);
      this.acceptingTurns.delete(id);
      this.pendingClears.delete(id);
      this.pendingLaunchGoalPrompts.delete(id);
      this.launchGoalNoteKeys.delete(id);
      this.pendingContextFixed.delete(id);
      if (!this.remoteEnabling.has(id)) this.remoteOrder.delete(id);
      // A replacement that ended before its enable answered takes nothing over: the replaced
      // session keeps its remote session, and closes it when it ends.
      this.remoteHandovers.delete(id);
      // Decided before `stopping` is forgotten: nobody asked this driver to end. Not a stop, a
      // hibernation, a handoff or the daemon going down, so its runtime went away by itself.
      const unexpected = !this.shuttingDown && !this.stopping.has(id) && !this.endsHibernated(id) && !this.handingOff.has(id);
      this.stopping.delete(id);
      cleanupDisposableAgentStateHome(this.stateHomes.get(id));
      this.stateHomes.delete(id);
      try {
        if (unexpected) markSdkSessionEndedUnexpectedly(id);
        else clearSdkSessionUnexpectedEnd(id);
        // A hibernating driver's conversation is on disk whatever its stream did on the way out.
        setSdkSessionStatus(id, outcome === "failed" && !this.endsHibernated(id) ? "failed" : this.endStatus(id));
      } catch (err) {
        console.error(`[sdk] final status write for ${id} failed:`, err);
      }
      if (!this.shuttingDown) {
        try {
          // Idempotent: an `exited` event already began the eviction, and this repeat is what
          // covers the streams that end without one.
          this.registry.applyDriverEvent(id, {
            kind: "exited",
            reason: "driver ended",
            resumable: false,
          });
        } catch (err) {
          console.error(`[sdk] final eviction for ${id} failed:`, err);
        }
      }
      // Detached, so neither teardown nor a `stop()` awaiting this pump waits on a fleet scan.
      // A stream that ends right after binding still records its lifetime once the scan
      // answers, because ownership is released only after the last scan has.
      void lifetime.then(() => {
        if (this.lifetimeOwners.get(id) === handle) this.lifetimeOwners.delete(id);
      });
    }
  }

  /**
   * Arrange the next capacity retry, and return the card's activity while it waits.
   *
   * Null when the attempts are spent: the turn is then reported complete like any other, so
   * a model that stays down cannot hold a session busy for ever.
   */
  private scheduleCapacityRetry(id: string, handle: SdkSessionHandle, reason: string): string | null {
    this.cancelCapacityRetry(id);
    const attempt = (this.capacityAttempts.get(id) ?? 0) + 1;
    const plan = capacityRetryPlan(attempt);
    if (!plan) {
      this.capacityAttempts.delete(id);
      console.warn(`[sdk] ${id}: model still at capacity after ${attempt - 1} retries; giving up (${reason})`);
      return null;
    }
    this.capacityAttempts.set(id, attempt);
    const token = {};
    const timer = setTimeout(() => void this.fireCapacityRetry(id, handle, token), plan.delayMs);
    timer.unref?.();
    this.capacityRetries.set(id, { token, timer, attempt, reason });
    console.warn(
      `[sdk] ${id}: model at capacity (${reason}); retrying in ${plan.delayMs / 1000}s ` +
        `(attempt ${plan.attempt} of ${plan.maxAttempts})`,
    );
    return capacityRetryActivity(plan);
  }

  /** Release a provisional slot after refusal or confirmed completion. An admitted retry may have already
   * left the timer map, and a late drain refusal leaves that older turn for startup. */
  private releaseTurnReservation(
    id: string,
    handle: SdkSessionHandle,
    acceptance: TurnAcceptance,
    preserveDeferredRecovery = false,
  ): void {
    // The ended driver's pump already released live ownership and preserved its durable
    // recovery state. A late refusal must not alter it, or a replacement handle's state.
    if (this.handles.get(id) !== handle) return;
    // A working event observed during a refused send belongs to a turn already in
    // flight. The pump cannot add a slot while the provisional reservation is present.
    const outstanding = this.unfinishedTurns.get(id) ?? 1;
    const remaining = Math.max(acceptance.observedWorking ? 1 : 0, outstanding - 1);
    const clear = this.pendingClears.get(id);
    if (clear && acceptance.observedWorking && outstanding <= 1) clear.retiringTurns = 1;
    this.unfinishedTurns.set(id, remaining);
    // The driver may finish the older work while the replacement still awaits acceptance.
    // Its refusal must not revive recovery that the event pump already settled.
    const unfinished = remaining > 0 || (preserveDeferredRecovery && !acceptance.recoverySettled)
      || this.capacityRetries.has(id);
    if (unfinished || !this.restoreCapacityRetry(id, handle, acceptance)) {
      this.recordTurnInProgress(id, unfinished);
      if (remaining === 0 && !this.capacityRetries.has(id) && acceptance.deferredIdle &&
          !this.shuttingDown && this.handles.get(id) === handle && this.registry.getSession(id)?.state !== "exited") {
        this.registry.applyDriverEvent(id, { kind: "state", state: "idle", activity: null });
      }
    }
  }

  private settleAcceptance(
    id: string, handle: SdkSessionHandle, prior: CapacityRetry | undefined, acceptance: TurnAcceptance,
    disposition: SdkSendDisposition,
  ): void {
    // A late acknowledgement can retire the retry it replaced, not a newer failure.
    if (acceptance.capacityFailure?.continuing) this.cancelCapacityRetry(id);
    else if (prior && (disposition !== "steered" || !acceptance.capacityFailure)) this.cancelCapacityRetry(id, prior);
    // A start can complete before its acknowledgement. Recheck now that the driver
    // knows what it accepted. If the previous completion still accounts for everything,
    // release just the provisional slot, including any retry it was deferring.
    if (disposition === "started" && acceptance.deferredDrain && handle.isDrainedAfter?.(acceptance.deferredDrain)) {
      this.releaseTurnReservation(id, handle, acceptance);
    }
  }

  /** A provisional send can defer a capacity retry before its disposition is known. */
  private restoreCapacityRetry(id: string, handle: SdkSessionHandle, acceptance: TurnAcceptance): boolean {
    const failure = acceptance.capacityFailure;
    if (!failure || this.shuttingDown || this.handles.get(id) !== handle) return false;
    if (failure.retryScheduled || this.capacityRetries.has(id)) return true;
    const activity = this.scheduleCapacityRetry(id, handle, failure.reason);
    if (activity === null) this.settleCapacityRetry(id);
    else {
      this.recordTurnInProgress(id, true);
      this.registry.applyDriverEvent(id, { kind: "state", state: "working", activity });
    }
    return true;
  }

  /** Send the continuation, through the same idle-only boundary every automated turn uses. */
  private async fireCapacityRetry(id: string, handle: SdkSessionHandle, token: object): Promise<void> {
    const waiting = this.capacityRetries.get(id);
    if (waiting?.token !== token || !liveRun.allowsStart()) return;
    if ((this.pauseGate(id) || this.heldByPause(id)) && this.handles.get(id) === handle && !this.shuttingDown) {
      // Paused by the operator - frozen, or held where there is no process to freeze (Pi, whose
      // driver runs inside the daemon and so never trips `pauseGate`). The retry is an automated
      // turn and belongs to the turn the pause interrupted, so it waits rather than being sent or
      // refused and the turn reported finished; it fires after resume.
      const timer = setTimeout(() => void this.fireCapacityRetry(id, handle, token), PAUSED_RETRY_RECHECK_MS);
      timer.unref?.();
      this.capacityRetries.set(id, { ...waiting, timer });
      return;
    }
    if (this.handles.get(id) !== handle || this.shuttingDown) {
      this.capacityRetries.delete(id);
      return;
    }
    // The timer has fired, but the retry still owns the turn while its send
    // waits on the session chain. sendWhenIdle retires it on acceptance.
    // Harness-authored, like the restart continuation: the agent's prompt echo must not be
    // captured as the operator's Goal or read back to a workflow as their words.
    // A reservation refused because its attribution could not be stored
    // (`AutomatedAttributionError`) recorded nothing: the retry is not sent and is settled as one
    // that could not be delivered, and nothing is released, since a release would give back an
    // earlier reservation of the same text.
    try {
      reserveInjection(id, CAPACITY_CONTINUATION_PROMPT, "harness");
    } catch (err) {
      this.capacityRetries.delete(id);
      console.error(
        `[sdk] capacity retry for ${id} could not be delivered:`,
        err instanceof Error ? err.message : String(err),
      );
      if (this.handles.get(id) === handle) this.settleCapacityRetry(id);
      return;
    }
    const busy = new Error("the driver was already running a turn");
    try {
      // Asked again at send time: the send waits its turn on the session's chain, and a pause can
      // begin meanwhile. Thrown as the paused error, so the catch below re-arms the retry.
      const started = await this.sendWhenIdle(id, { text: CAPACITY_CONTINUATION_PROMPT }, () => {
        if (this.capacityRetries.get(id)?.token !== token) return "The capacity retry was superseded.";
        if (this.heldByPause(id)) throw new SessionFrozenError(SESSION_HELD);
        return null;
      });
      if (started !== "started") throw busy;
    } catch (err) {
      // Both ways in are positive evidence nothing was delivered: `sendWhenIdle` rejects only
      // when its guard or the driver refused the turn, and null is the driver declining an
      // idle-only turn because one was already running.
      releaseInjection(id, CAPACITY_CONTINUATION_PROMPT);
      if (this.capacityRetries.get(id)?.token !== token) return;
      // Nothing started. Keep the checkout owned until shutdown; the continuation is durable.
      if (err instanceof LiveRunDraining) return;
      this.capacityRetries.delete(id);
      // That already-running turn continues the work and its own completion settles the
      // card, so there is nothing left to retry.
      if (err === busy) return;
      // Frozen while this send waited its turn on the session's chain: the turn the pause
      // interrupted is not over, so the retry is put back at the same attempt to wait for the
      // thaw, exactly as the check above would have, rather than the card being settled.
      if (err instanceof SessionFrozenError && this.handles.get(id) === handle && !this.shuttingDown) {
        const timer = setTimeout(() => void this.fireCapacityRetry(id, handle, token), PAUSED_RETRY_RECHECK_MS);
        timer.unref?.();
        this.capacityRetries.set(id, { ...waiting, timer });
        return;
      }
      console.error(
        `[sdk] capacity retry for ${id} could not be delivered:`,
        err instanceof Error ? err.message : String(err),
      );
      if (this.handles.get(id) === handle) this.settleCapacityRetry(id);
      return;
    }
    confirmReservedInjection(id, CAPACITY_CONTINUATION_PROMPT, "harness");
  }

  /** Keep the held entry visible so an in-flight send acknowledgement or turn completion
   * can retire it before a failed control tries to re-arm it. */
  private holdCapacityRetry(id: string): CapacityRetry | null {
    const pending = this.capacityRetries.get(id);
    if (!pending || pending.token === null) return null;
    clearTimeout(pending.timer);
    pending.token = null;
    return pending;
  }

  private cancelCapacityRetry(id: string, expected?: CapacityRetry): boolean {
    const pending = this.capacityRetries.get(id);
    if (!pending || (expected && pending !== expected)) return false;
    clearTimeout(pending.timer);
    this.capacityRetries.delete(id);
    return true;
  }

  /**
   * Put back a retry a control set aside before it failed, at the same attempt, with the
   * wait starting over. Only for a retry nothing has settled: the card is still working.
   */
  private rearmCapacityRetry(
    id: string,
    handle: SdkSessionHandle,
    held: CapacityRetry,
  ): string | null {
    if (this.capacityRetries.get(id) !== held || this.handles.get(id) !== handle || this.shuttingDown) return null;
    this.capacityAttempts.set(id, held.attempt - 1);
    return this.scheduleCapacityRetry(id, handle, held.reason);
  }

  /** Report the turn a cancelled retry was holding open as finished after all. */
  private settleCapacityRetry(id: string): void {
    this.capacityAttempts.delete(id);
    const remaining = this.unfinishedTurns.get(id) ?? 0;
    this.recordTurnInProgress(id, remaining > 0);
    if (!this.shuttingDown && remaining === 0) {
      this.registry.applyDriverEvent(id, { kind: "turn_done", usage: null });
    }
  }

  /** Hibernating, or woken and not yet bound: either way its conversation waits for a Resume. */
  private endsHibernated(id: string): boolean {
    return this.hibernating.has(id) || this.unboundWakes.has(id);
  }

  /** What a driver ending means, which depends entirely on who ended it. */
  private endStatus(id: string): SdkSessionStatus {
    if (this.endsHibernated(id)) return "hibernated";
    return this.shuttingDown ? "suspended" : "exited";
  }
}

/**
 * What a restored card is called.
 *
 * An operator's own rename wins outright, and nothing else here is persisted. That split is
 * the point: it keeps the good property of deriving while fixing what deriving cannot do.
 *
 *  - DERIVED, for a card nobody has renamed: the task's title is the same source the dispatch
 *    named it from, so a task retitled since the launch - which is the ordinary case, because
 *    a dispatch refines its heuristic title with an async model call moments later - comes
 *    back under its current name instead of one a column froze at launch.
 *  - PERSISTED, once someone has typed a name: a rename that a restart reverted would not be
 *    a rename, and the derivation has no way to know it was overruled. `display_name` is
 *    written by nothing but `POST /api/sessions/:id/rename`, so its presence IS the fact that
 *    a human overruled the title.
 *
 * The checkout's directory is the fallback for a session whose task was deleted - never
 * empty, because a nameless card is one nobody can pick out of a rail.
 */
function restoredName(row: SdkSessionRow, taskTitle: string | null): string {
  return row.displayName ?? (taskTitle?.trim() || basename(row.cwd) || row.id);
}

/**
 * The branch a restored session is on: what its checkout has out now, detached included. The task
 * records the branch it started on, so it answers only when the checkout cannot be read.
 */
function restoredBranch(row: SdkSessionRow, task: Task | null | undefined): string | null {
  if (task && !taskHasRepository(task)) return null;
  const live = gitInfo(row.cwd);
  return live.root ? live.branch : task?.branch ?? null;
}

/** How often the daemon checks live embedded SDK sessions for missing `loopback-token` files. */
export const SDK_LOOPBACK_TOKEN_CHECK_INTERVAL_MS = 30_000;

/**
 * Periodically restore any missing `loopback-token` file in live embedded SDK session homes.
 * Returns a cleanup callback that stops the interval.
 */
export function startSdkLoopbackTokenMaintenance(
  supervisor: Pick<SdkSupervisor, "restoreLiveLoopbackTokens">,
  intervalMs = SDK_LOOPBACK_TOKEN_CHECK_INTERVAL_MS,
): () => void {
  const timer = setInterval(() => {
    try {
      supervisor.restoreLiveLoopbackTokens();
    } catch (error) {
      console.error("[launch] could not check live SDK loopback tokens:", error);
    }
  }, intervalMs);
  timer.unref();
  return () => clearInterval(timer);
}
