import { launchAgentEnvironment } from "../agent-environment.ts";
import { withResidentLoopSchedule, type ResidentLoopScheduleEdit } from "@shared/resident-loop-schedule.ts";
import { ensureResidentState, removeResidentState, residentStateDir } from "./state.ts";
import { residentSpokenNameRefusal } from "@shared/voice-practice-names.ts";
import { normalizeSpokenName } from "@shared/voice-names.ts";
import { ResidentWorkspaceError } from "../harness/resident-workspace.ts";
import { residentProfileTasks, setResidentFallbackProblem } from "./store.ts";
import { residentSpendProblem } from "./spend.ts";
import { residentSkillIndex } from "./skill-index.ts";
import { randomUUID } from "node:crypto";
import { capabilitiesFor, harnessOffersRuntime, harnessUnavailableWhy } from "@shared/harness-capabilities.ts";
import { GEMINI_INTEGRATION_FLAG_ID, RESIDENT_MODEL_FALLBACK_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { featureEnabled } from "../feature-flags/index.ts";
import { AGENT_IDENTITY } from "@shared/agent.ts";
import type {
  CreateResidentMcpServer,
  ResidentMcpCatalog,
  ResidentMcpCustomServerView,
  UpdateResidentMcpServer,
} from "@shared/resident-mcp.ts";
import type { ResidentMcpLaunch } from "../harness/types.ts";
import { ResidentMcpCatalogCache, noGlobalMcp } from "./mcp-catalog.ts";
import {
  removeResidentMcpRunState,
  residentMcpStateToRemove,
  resolveMoveMcp,
  resolveResidentMcpSet,
  residentNativeMcpProblem,
  sweepResidentMcpCredentials,
} from "./mcp-launch.ts";
import {
  createResidentMcpServer,
  customSecretValues,
  deleteResidentMcpServer,
  finishedRunsWithMcpState,
  listResidentMcpServers,
  residentMcpServerViews,
  updateResidentMcpServer,
  writeRunMcpSnapshot,
} from "./mcp-store.ts";
import {
  residentOpeningTurn,
  isResidentAgent,
  isSystemResident,
  launchInputsMatch,
  normalizeRunInstructions,
  residentLaunchInput,
  residentRoleProblem,
  residentGrantScope,
  residentSessionMenuScope,
  type SessionGrantScope,
  residentRunControlRecorded,
  residentRepoSetProblem,
  residentFallbackFor,
  residentFallbackSettings,
  residentFallbackWithholdsMcp,
  type ResidentExecutionSlot,
  residentRunSummary,
  type ResidentRunControl,
  type ResidentRunSummary,
  type LaunchResident,
  type ResidentLaunchInput,
  type ResidentLaunchResult,
  type ResidentPersonaSnapshot,
  type ResidentProfile,
  type ResidentProfileRevision,
  type ResidentProfileRevisionRequest,
  type ResidentControlSurface,
  type ResidentRun,
} from "@shared/residents.ts";
import { SESSION_CONTROL_NOT_ALLOWED } from "@shared/home-dispatch-resident-profiles.ts";
import type { StandingInstructionsDelivery } from "@shared/standing-instructions.ts";
import { isTerminalTask } from "@shared/task-status.ts";
import type { Persona } from "@shared/workflow.ts";
import type { ServerEvent, Session, SessionRuntime, Task } from "@shared/types.ts";
import { getTask as getDurableTask, logEvent } from "../db.ts";
import { resolveTaskExtraRepoRoots, resolveTaskRepoRoot } from "../repos.ts";
import { getSdkSession, sdkSessionIdsForTask } from "../sdk/store.ts";
import { residentLaunchAuthorization, type AuthorizeResidentLaunch } from "../session-control-authorization.ts";
import type { CreateTaskInput, InternalCreateOptions } from "../tasks.ts";
import { createResidentWorkspace, removeResidentWorkspace, residentWorkspaceDir } from "./workspace.ts";
import { taskHasRepository } from "@shared/task.ts";
import { composeResidentLaunch, systemResidentHarnessProblem, verifyInitialFallback } from "./launch.ts";
import { BUILTIN_RESIDENTS } from "./builtin-residents.ts";
import {
  coupleExecutionOverride,
  type ResidentProfileOverrides,
  type ResidentProfileOverridesView,
} from "@shared/resident-overrides.ts";
import {
  defaultResidentHarnessAvailability,
  residentLaunchExecution,
  residentPermissionProblem,
  type ResidentHarnessAvailability,
  type ResidentLaunchExecution,
} from "./fallback.ts";
import {
  ResidentNameConflictError,
  ResidentProfileLimitError,
  archiveResidentProfile,
  clearResidentRunControl,
  bindMoveIdentity,
  bindMoveSession,
  commitResidentMove,
  residentMove,
  revokeMove,
  createResidentProfile,
  endResidentRun,
  endedResidentWorkspaces,
  clearResidentWorkspace,
  getAvailableResidentProfile,
  getResidentRun,
  listOpenResidentRuns,
  listPendingResidentRuns,
  markResidentRunFailed,
  markResidentRunLaunched,
  recordResidentRunControlAuthorized,
  recordResidentRunControlGrant,
  reserveResidentRun,
  residentProfileRevision,
  residentRunForTask,
  residentRunIdentityByRequest,
  updateResidentProfile,
  readResidentProfileOverrides,
  writeResidentProfileOverrides,
  type ResidentRunControlIdentity,
  type ResidentRunIdentity,
  type StoredResidentRun,
} from "./store.ts";

/** Why a run whose task was never created ended. */
export const RESIDENT_INTERRUPTED_BEFORE_TASK =
  "interrupted before its task was created";
/** Why a run whose task existed but whose session never started ended. */
export const RESIDENT_INTERRUPTED_BEFORE_SESSION =
  "interrupted before its session started";
/** Why a dispatch that settled without a session failed its run, when the task said nothing. */
export const RESIDENT_SESSION_DID_NOT_START = "the resident's session did not start";

/**
 * The repository a stored run resolved, when a replay spells it exactly as the original request
 * did, or null. It wins over resolving the spelling again: the repository may since have been
 * removed or moved, or a symlink in the spelling retargeted, and an exact replay is the same
 * request whatever the path names now, so it answers with its run instead of a conflict. Any
 * other spelling gets null and is compared by the canonical path it resolves to.
 */
function knownRepoForSpelling(known: ResidentRunIdentity | null, spelling: string): string | null {
  if (!known || !spelling || known.repoSpelling !== spelling) return null;
  const stored = known.launchInput as { repoRoot?: unknown } | null;
  return typeof stored?.repoRoot === "string" ? stored.repoRoot : null;
}

/**
 * The attached repositories a stored run resolved, when a replay spells them exactly as the
 * original request did, or null. The `knownRepoForSpelling` rule for each attachment: it wins
 * over resolving the spellings again, because an attachment named through a symlink may since
 * have stopped resolving or been pointed elsewhere. Any other spelling is compared by the
 * repositories it resolves to.
 */
function knownExtrasForSpelling(known: ResidentRunIdentity | null, spelled: readonly string[]): string[] | null {
  if (!known || spelled.length === 0) return null;
  const original = known.extraRepoSpellings;
  if (original.length !== spelled.length || original.some((path, index) => path !== spelled[index])) return null;
  const stored = (known.launchInput as { additionalRepoRoots?: unknown } | null)?.additionalRepoRoots;
  return Array.isArray(stored) && stored.length === spelled.length && stored.every((path) => typeof path === "string")
    ? (stored as string[])
    : null;
}

/**
 * How long a launch request waits for its dispatch to settle before answering "in progress".
 * The dispatch keeps going; a replay with the same request id reads its outcome.
 */
const DEFAULT_LAUNCH_RESPONSE_WAIT_MS = 120_000;

/**
 * How long a launch that asked to be answered on acceptance waits for its task to exist. Its own
 * bound, not `launchResponseWaitMs`: acceptance is quick, and lowering the session wait must not
 * turn every accepted launch into one answered before its task exists.
 */
const DEFAULT_ACCEPTANCE_WAIT_MS = 120_000;

/** Retries of an uncertain settlement before it is left to startup reconciliation. */
const SETTLEMENT_RETRIES = 6;
const DEFAULT_SETTLEMENT_RETRY_MS = 2_000;

/** The registry surface this manager reads and notifies. */
export interface ResidentRegistry {
  getTask(id: string): Task | undefined;
  subscribe(fn: (event: ServerEvent) => void): () => void;
  onSessionsObserved(fn: () => void): () => void;
  upsertResidentProfile(profile: ResidentProfile): void;
  removeResidentProfile(id: string): void;
  upsertResidentRun(summary: ResidentRunSummary): void;
  removeResidentRun(id: string): void;
  getSession(id: string): Session | undefined;
  // The existing session-control grant machinery, reused unchanged: the identity it binds and
  // rechecks, and the grant itself.
  sessionControlEnabled(id: string, required?: SessionGrantScope): boolean;
  sessionControlGrant(id: string): { scope: SessionGrantScope; grantId: string } | null;
  sessionControlIdentity(id: string): string | null;
  workEpisodeForSession(id: string): { episodeId: string } | null;
  taskForSession(sessionId: string, cwd: string | null): Task | undefined;
  setSessionControlEnabled(id: string, enabled: boolean, scope?: SessionGrantScope, residentRunId?: string): boolean;
}

/**
 * A run whose session-control grant waits for its session to have a full identity.
 *
 * - `launch`: the run's desktop Launch click was consumed. The grant is applied to the run's first
 *   identified session and its identity recorded.
 * - `restore`: the run recorded a grant before a daemon restart. It is applied again only when the
 *   restored session's conversation, working directory, work episode and task all match.
 */
type GrantWatch =
  | { taskId: string; kind: "launch"; scope: SessionGrantScope; surface: ResidentControlSurface }
  | { taskId: string; kind: "restore"; scope: SessionGrantScope; recorded: ResidentRunControl };

export interface ResidentManagerDeps {
  registry: ResidentRegistry;
  refreshOpening?: (conversationId: string) => void;
  postNotice?: (notice: { title: string; body: string }) => void;
  /** `TaskManager.create`, bound, with the resident capability already applied. */
  createTask(input: CreateTaskInput, internal: InternalCreateOptions): Task;
  /** Any Persona the Library can name, built-in or authored, or null. */
  persona(id: string): Persona | null;
  resolveRepoRoot?: typeof resolveTaskRepoRoot;
  /** Every `sdk_sessions` row id carrying this task id: the session-start evidence. */
  sessionRowsForTask?: (taskId: string) => string[];
  /** The supervisor may still own a handle after an exited row or forced Registry retirement. */
  hasLiveDriver?: (sessionId: string) => boolean;
  residentWorkspaceApplied?: (sessionId: string) => boolean;
  refreshResidentWorkspace?: (sessionId: string) => Promise<void> | undefined;
  /** Owned filesystem removal, injectable to exercise in-flight cleanup and shutdown. */
  removeWorkspace?: typeof removeResidentWorkspace;
  /** A task as SQLite holds it, for startup reconciliation of rows the board did not load. */
  durableTask?: (taskId: string) => Task | undefined;
  /** Bound on waiting for acceptance; `DEFAULT_ACCEPTANCE_WAIT_MS` unless a test shortens it. */
  acceptanceWaitMs?: number;
  now?: () => number;
  launchResponseWaitMs?: number;
  /** The first delay before an uncertain settlement is retried; later attempts back off. */
  settlementRetryMs?: number;
  /**
   * Consume the operator's desktop Launch click over the private shell channel. Defaults to the
   * real channel, which a standalone daemon does not have, so it fails closed.
   */
  authorizeLaunch?: AuthorizeResidentLaunch;
  /** The shipped built-ins whose defaults overrides apply to; `BUILTIN_RESIDENTS` unless a test names its own. */
  builtins?: readonly { id: string; settings: ResidentProfileRevision }[];
  /**
   * Each harness's global MCP servers. The daemon passes the real readers
   * (`readGlobalMcp`); without one a manager sees no global servers at all, so a test never
   * reads the operator's harness configuration by accident.
   */
  mcpCatalog?: ResidentMcpCatalogCache;
  /**
   * Whether a harness can run a resident now, for the model fallback's launch-time trigger. The
   * daemon passes the real probes (the default); a test passes its own.
   */
  availability?: ResidentHarnessAvailability;
}

/** How the launch route vouches for its caller. */
export interface ResidentLaunchOptions {
  /**
   * Whether this request may consume a desktop Launch click: never for a tool, an agent or a
   * foreign origin (`sessionControlCallerRefusal`). Off by default.
   */
  mayConsumeControlClick?: boolean;
  /**
   * The operator passed `--control-sessions` to `mctl resident start`: the explicit second key
   * for this one launch. The pinned revision must still allow control, and the grant is recorded
   * with the `cli` surface. It consumes no desktop click and is never implied: only the
   * `/dispatch` launch route sets it, from that flag.
   */
  cliControlGrant?: boolean;
  /**
   * The launch is the system-resident supervisor's (`src/server/copilot/supervisor.ts`). A system
   * resident launches only this way: Dispatch, the dock and Restart on new profile are refused.
   */
  systemLaunch?: boolean;
  /**
   * Daemon-internal: the execution to launch on and the revision to pin, for a model fallback's
   * move between executions (`src/server/residents/fallback.ts`). Absent: the current revision,
   * on its fallback only when the preview is on and the primary harness is unavailable.
   */
  execution?: ResidentLaunchExecution;
}

/** Why a system resident cannot be launched or restarted from Dispatch, the dock or a card. */
export const SYSTEM_RESIDENT_LAUNCH_REFUSAL =
  "Mission Control starts and restarts this resident itself. Customize it on the Residents page instead.";

/** What a profile write answered. */
export type ResidentProfileOutcome =
  | { ok: true; profile: ResidentProfile }
  | { ok: false; status: 400 | 404 | 409; error: string; profile?: ResidentProfile };

/** What a launch answered, with its HTTP status. */
export type ResidentLaunchOutcome =
  | { ok: true; status: 200 | 202; result: ResidentLaunchResult }
  | { ok: false; status: 409; result: Extract<ResidentLaunchResult, { state: "failed" }> }
  | { ok: false; status: 400 | 404 | 409; error: string; code: "invalid" | "not_found" | "conflict" }
  /**
   * A system resident already has an open run, so SQLite refused a second (its live slot). Names
   * that run. The supervisor reads it as success: the resident it wanted running is running.
   */
  | { ok: false; status: 409; error: string; code: "system_resident_live"; runId: string };

/** What an overrides write answered (C5). */
export type ResidentOverridesOutcome =
  | { ok: true; profile: ResidentProfile; changed: boolean }
  | { ok: false; status: 400 | 404 | 409; error: string; profile?: ResidentProfile };

/**
 * Resident profiles and resident runs: the only writer of their tables and the only launch
 * path (`launch`). Every browser Launch affordance reaches this through one route.
 *
 * A run is the resident's durable identity. It is written BEFORE its task, with the task id
 * reserved and the normalized launch input recorded, so:
 *
 * - a repeated or concurrent request with the same id is answered from the run row alone and
 *   never creates a second run, task or SDK dispatch;
 * - a crash at any boundary leaves a `pending` run that startup reconciliation settles from
 *   durable evidence - an `sdk_sessions` row carrying the reserved task id, which the SDK
 *   supervisor writes only after the driver accepted turn one.
 */
/** Why a built-in cannot be written, and the one way to a copy that can. */
function builtinRefusal(profile: ResidentProfile, verb: "edited" | "archived"): string {
  return `${profile.name} ships with Mission Control and cannot be ${verb}; duplicate it to make your own`;
}

/**
 * Why a profile save cannot give the resident a reserved reference name.
 * Checked on save, never at launch, and only when the name changes,
 * so a profile saved with one before the names were reserved still saves and launches; voice
 * ignores that name (`activeReferenceName`).
 */
function reservedReferenceNameProblem(settings: ResidentProfileRevision, previous: string | null): string | null {
  const next = settings.identity.referenceName?.trim();
  if (!next) return null;
  if (previous && normalizeSpokenName(previous) === normalizeSpokenName(next)) return null;
  return residentSpokenNameRefusal(next);
}

export class ResidentManager {
  private readonly now: () => number;
  private readonly resolveRepoRoot: typeof resolveTaskRepoRoot;
  private readonly sessionRowsForTask: (taskId: string) => string[];
  private readonly durableTask: (taskId: string) => Task | undefined;
  private readonly launchResponseWaitMs: number;
  private readonly acceptanceWaitMs: number;
  /** In-process launch settlements, so a concurrent replay can wait on the same outcome. */
  private readonly settling = new Map<string, Promise<void>>();
  /**
   * The same launches' acceptance: resolves once the run's task exists, or the launch settled
   * without one. What a request that asks to be answered on acceptance waits for.
   */
  private readonly accepting = new Map<string, Promise<void>>();
  private readonly settlementRetryMs: number;
  /** Pending retry waits, each with the resolver that ends it early when the manager stops. */
  private readonly retryTimers = new Map<NodeJS.Timeout, (proceed: boolean) => void>();
  private stopped = false;
  private cleanupTimer?: NodeJS.Timeout;
  private readonly cleaningWorkspaces = new Map<string, Promise<void>>();
  private readonly reportedCleanupFailures = new Set<string>();
  private cleanupScanFailed = false;
  private mcpCleanupScanFailed = false;
  private subscriptions: Array<() => void> = [];
  private readonly authorizeLaunch: AuthorizeResidentLaunch;
  readonly mcpCatalog: ResidentMcpCatalogCache;
  /** Runs whose grant waits for their session, by run id. At most one per live resident. */
  private readonly grantWatches = new Map<string, GrantWatch>();
  /** Who waits for a watch to be decided or dropped: a launch answers only once it knows. */
  private readonly grantWaiters = new Map<string, Array<() => void>>();
  /**
   * Runs whose grant this daemon run has already decided - applied, refused or forgotten. A
   * recorded grant is restored at most once per daemon run: a run granted by a Launch click while
   * restore was still settling, or a second sessions-observed callback, never applies it again.
   */
  private readonly decidedGrants = new Set<string>();

  private readonly availability: ResidentHarnessAvailability;

  constructor(private readonly deps: ResidentManagerDeps) {
    this.availability = deps.availability ?? defaultResidentHarnessAvailability;
    this.now = deps.now ?? Date.now;
    this.authorizeLaunch = deps.authorizeLaunch ?? residentLaunchAuthorization();
    this.resolveRepoRoot = deps.resolveRepoRoot ?? resolveTaskRepoRoot;
    this.sessionRowsForTask = deps.sessionRowsForTask ?? sdkSessionIdsForTask;
    this.durableTask = deps.durableTask ?? getDurableTask;
    this.launchResponseWaitMs = deps.launchResponseWaitMs ?? DEFAULT_LAUNCH_RESPONSE_WAIT_MS;
    this.acceptanceWaitMs = deps.acceptanceWaitMs ?? DEFAULT_ACCEPTANCE_WAIT_MS;
    this.settlementRetryMs = deps.settlementRetryMs ?? DEFAULT_SETTLEMENT_RETRY_MS;
    this.mcpCatalog = deps.mcpCatalog ?? new ResidentMcpCatalogCache(noGlobalMcp);
  }

  /**
   * Settle every run a previous process left pending, then follow run ends.
   *
   * Called once the TaskManager has been constructed, whose own startup reconciliation settles
   * the reserved tasks. The launch outcome here depends only on the session-start evidence,
   * so it is the same whichever order the two finish in; the run-end arm follows the task.
   */
  start(): void {
    this.reconcilePendingRuns();
    // Tickets live in memory, so every credential file a previous process left is void.
    try { sweepResidentMcpCredentials(); }
    catch (error) { console.error("[residents] could not remove stale MCP credential files:", error); }
    this.cleanupEndedWorkspaces();
    this.cleanupTimer = setInterval(() => this.cleanupEndedWorkspaces(), 2_000);
    this.cleanupTimer.unref();
    this.subscriptions.push(this.deps.registry.subscribe((event) => this.observe(event)));
    // The startup twin of the `session_remove` arm: once sessions have been observed, end
    // every launched run whose task already settled while this daemon was down. The first
    // observation also follows SDK restore, which is when a recorded grant may be re-applied.
    this.subscriptions.push(this.deps.registry.onSessionsObserved(() => {
      this.reconcileRunEnds();
      this.watchRestoredGrants();
    }));
    try { residentSkillIndex(); }
    catch (error) { console.error("[residents] could not index skill sources at startup:", error); }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    clearInterval(this.cleanupTimer);
    for (const [timer, resolve] of this.retryTimers) {
      clearTimeout(timer);
      resolve(false);
    }
    this.retryTimers.clear();
    for (const unsubscribe of this.subscriptions.splice(0)) unsubscribe();
    for (const runId of Array.from(this.grantWatches.keys())) this.dropGrantWatch(runId);
    await Promise.all(this.cleaningWorkspaces.values());
  }

  // ---- profiles ----

  /**
   * Why these settings cannot be saved or launched, or null.
   *
   * `slot` is the execution a launch takes; a fallback launch passes the settings as its fallback
   * runs them (`residentFallbackSettings`). A fallback whose model cannot be priced does not
   * refuse it: the editor warns that the spend cap is unavailable while the resident runs there,
   * and refusing would leave it with no harness at all.
   */
  settingsProblem(settings: ResidentProfileRevision, slot: ResidentExecutionSlot = "primary"): string | null {
    const role = residentRoleProblem(settings);
    if (role) return role;
    if (settings.persona.personaId !== "") {
      const persona = this.deps.persona(settings.persona.personaId);
      if (!persona) return "the selected Persona no longer exists";
      if (persona.archivedAt !== null) return `the Persona ${persona.name} is archived`;
    }
    const execution = this.executionProblem(settings, slot);
    if (execution) return execution;
    if (slot === "fallback") return null;
    const fallback = settings.execution.fallback && this.executionProblem(this.fallbackSettings(settings), "fallback");
    if (fallback) return `the fallback: ${fallback}`;
    return residentSpendProblem(settings);
  }

  fallbackSettings(settings: ResidentProfileRevision): ResidentProfileRevision {
    return residentFallbackSettings(settings);
  }

  /** Why the harness these settings name cannot run them, or null. */
  private executionProblem(settings: ResidentProfileRevision, slot: "primary" | "fallback" = "primary"): string | null {
    if (!isResidentAgent(settings.execution.agent)) {
      return `${settings.execution.agent} cannot run a resident`;
    }
    const preview = harnessUnavailableWhy(settings.execution.agent, featureEnabled(GEMINI_INTEGRATION_FLAG_ID));
    if (preview) return preview;
    if (!harnessOffersRuntime(settings.execution.agent, "sdk")) {
      return `${settings.execution.agent} has no Agent SDK driver, so it cannot run a resident`;
    }
    // A system resident's read-only boundary covers its harness's own tools too, so it runs only
    // where they can be withheld, or on its fallback held in a read-only sandbox
    // (`residentSystemBoundaryForTask`).
    if (settings.identity.system === true) {
      const harness = systemResidentHarnessProblem(settings.execution.agent, slot);
      if (harness) return harness;
    }
    if (settings.workspace.additionalRepoRoots.length > 0 && !capabilitiesFor(settings.execution.agent).multiRepoDispatch) {
      return `${AGENT_IDENTITY[settings.execution.agent].label} cannot be given write access to more than one repo`;
    }
    return slot === "fallback" ? null : this.mcpProblem(settings);
  }

  /**
   * Why a profile's MCP section cannot be saved for its harness, or null. Global servers are
   * checked again at launch, against the harness's configuration as it is then.
   */
  private mcpProblem(settings: ResidentProfileRevision): string | null {
    const agent = settings.execution.agent;
    const label = AGENT_IDENTITY[agent].label;
    const { inheritDefaults, selected } = settings.mcp;
    const nativeProblem = residentNativeMcpProblem(settings);
    if (nativeProblem) return nativeProblem;
    if (capabilitiesFor(agent).mcpSelection === null && (selected.length > 0 || !inheritDefaults)) {
      return `${label} cannot pin a resident's MCP servers, so a profile on it cannot choose them`;
    }
    const custom = selected.some((ref) => ref.source === "custom") ? listResidentMcpServers() : [];
    for (const ref of selected) {
      if (ref.source === "global") {
        if (ref.agent !== agent) {
          return `the MCP server ${ref.name} is ${AGENT_IDENTITY[ref.agent].label}'s, but this profile runs ${label}`;
        }
        continue;
      }
      const server = custom.find((candidate) => candidate.id === ref.id);
      if (!server) return "a selected custom MCP server no longer exists";
      if (!server.harnesses.includes(agent)) return `the custom MCP server ${server.name} does not apply to ${label}`;
    }
    return null;
  }

  // ---- custom MCP servers and the catalog ----

  /** The browser's catalog: global metadata per harness and the custom servers, never a value. */
  mcpServerCatalog(fresh = false): Promise<ResidentMcpCatalog> {
    return this.mcpCatalog.catalog(residentMcpServerViews(), fresh);
  }

  async createMcpServer(input: CreateResidentMcpServer): Promise<ResidentMcpCustomServerView> {
    return createResidentMcpServer(input, { id: randomUUID(), at: this.now(), globals: await this.mcpCatalog.names(input.harnesses) });
  }

  async updateMcpServer(id: string, input: UpdateResidentMcpServer): Promise<ResidentMcpCustomServerView> {
    return updateResidentMcpServer(id, input, { at: this.now(), globals: await this.mcpCatalog.names(input.harnesses) });
  }

  deleteMcpServer(id: string, expectedRevision: number): void {
    deleteResidentMcpServer(id, expectedRevision);
  }

  createProfile(settings: ResidentProfileRevision): ResidentProfileOutcome {
    const problem = this.settingsProblem(settings) ?? reservedReferenceNameProblem(settings, null);
    if (problem) return { ok: false, status: 400, error: problem };
    try {
      const profile = createResidentProfile({ id: randomUUID(), settings, at: this.now() });
      this.deps.registry.upsertResidentProfile(profile);
      return { ok: true, profile };
    } catch (error) {
      if (error instanceof ResidentNameConflictError || error instanceof ResidentProfileLimitError) {
        return { ok: false, status: 409, error: error.message };
      }
      throw error;
    }
  }

  updateProfile(
    id: string,
    expectedRevision: number,
    request: ResidentProfileRevisionRequest,
    options: { applySavedSchedule?: boolean } = {},
  ): ResidentProfileOutcome {
    // A client that omits the mode inherits it from the immutable revision it edited.
    // The store rejects a missing or stale base before writing.
    const base = residentProfileRevision(id, expectedRevision);
    const nativeSources = request.mcp.nativeSources ?? base?.mcp.nativeSources ?? "pinned";
    // The loop switch is inherited the same way; a revision from before it existed loops.
    const enabled = request.loop.enabled ?? base?.loop.enabled ?? true;
    const settings = { ...request, mcp: { ...request.mcp, nativeSources }, loop: { ...request.loop, enabled } };
    const problem = this.settingsProblem(settings)
      ?? reservedReferenceNameProblem(settings, base?.identity.referenceName ?? null);
    if (problem) return { ok: false, status: 400, error: problem };
    let write;
    try {
      write = updateResidentProfile({ id, expectedRevision, settings, at: this.now(), ...options });
    } catch (error) {
      if (error instanceof ResidentNameConflictError) {
        return { ok: false, status: 409, error: error.message };
      }
      throw error;
    }
    switch (write.status) {
      case "not_found":
        return { ok: false, status: 404, error: "no such resident profile" };
      case "archived":
        return { ok: false, status: 409, error: "this resident profile is archived", profile: write.profile };
      case "builtin":
        return { ok: false, status: 409, error: builtinRefusal(write.profile, "edited"), profile: write.profile };
      case "stale":
        return {
          ok: false,
          status: 409,
          error: `this profile changed since you opened it (now revision ${write.profile.revision})`,
          profile: write.profile,
        };
      case "ok":
        this.deps.registry.upsertResidentProfile(write.profile);
        return { ok: true, profile: write.profile };
    }
  }

  updateLoopSchedule(id: string, expectedRevision: number, edit: ResidentLoopScheduleEdit): ResidentProfileOutcome {
    const profile = getAvailableResidentProfile(id);
    if (!profile) return { ok: false, status: 404, error: "no such resident profile" };
    const { schedule, ...loop } = edit;
    const loopSchedule = { schedule, loop };
    if (!profile.builtin) {
      return this.updateProfile(id, expectedRevision, withResidentLoopSchedule(profile.settings, loopSchedule), { applySavedSchedule: true });
    }
    const write = writeResidentProfileOverrides({
      id, expectedRevision, loopSchedule, defaults: this.shippedDefaults(id) ?? profile.settings,
      at: this.now(), problem: settings => this.settingsProblem(settings),
    });
    switch (write.status) {
      case "not_found":
        return { ok: false, status: 404, error: "no such resident profile" };
      case "not_system":
        return { ok: false, status: 409, error: "the profile does not accept built-in overrides" };
      case "stale":
        return { ok: false, status: 409, error: "the profile changed before the schedule was saved", profile: write.profile };
      case "invalid":
        return { ok: false, status: 400, error: write.error, profile: write.profile };
      case "ok":
        if (write.changed || write.appliedSchedule) this.deps.registry.upsertResidentProfile(write.profile);
        return { ok: true, profile: write.profile };
    }
  }

  archiveProfile(id: string, expectedRevision: number): ResidentProfileOutcome {
    const write = archiveResidentProfile({ id, expectedRevision, at: this.now() });
    switch (write.status) {
      case "not_found":
        return { ok: false, status: 404, error: "no such resident profile" };
      case "archived":
        // Idempotent: a second Archive answers with the row as it stands.
        return { ok: true, profile: write.profile };
      case "builtin":
        return { ok: false, status: 409, error: builtinRefusal(write.profile, "archived"), profile: write.profile };
      case "stale":
        return {
          ok: false,
          status: 409,
          error: `this profile changed since you opened it (now revision ${write.profile.revision})`,
          profile: write.profile,
        };
      case "ok":
        this.deps.registry.removeResidentProfile(id);
        return { ok: true, profile: write.profile };
    }
  }

  // ---- a system resident's overrides on its shipped defaults (C5) ----

  /** This build's shipped settings for a built-in, before any override. */
  private shippedDefaults(id: string): ResidentProfileRevision | null {
    return (this.deps.builtins ?? BUILTIN_RESIDENTS).find((builtin) => builtin.id === id)?.settings ?? null;
  }

  /** What the Residents page's Copilot section edits, or null for any profile but a system resident. */
  profileOverrides(id: string): ResidentProfileOverridesView | null {
    const profile = getAvailableResidentProfile(id);
    const defaults = this.shippedDefaults(id);
    if (!profile || !defaults || !isSystemResident(profile)) return null;
    const stored = readResidentProfileOverrides(id);
    return {
      profileId: id,
      revision: profile.revision,
      defaults,
      overrides: stored?.overrides ?? {},
      overridesRevision: stored?.revision ?? 0,
      updatedAt: stored?.updatedAt ?? null,
    };
  }

  /**
   * Replace a system resident's overrides, or remove them all with null (Reset to defaults), and
   * write the revision they produce. The caller restarts the resident when `changed` (C6). A
   * model override is stored with its harness, and the merged settings must pass every check a
   * profile save does.
   */
  writeProfileOverrides(
    id: string,
    expectedRevision: number,
    overrides: ResidentProfileOverrides | null,
    expectedOverridesRevision?: number,
  ): ResidentOverridesOutcome {
    const profile = getAvailableResidentProfile(id);
    const defaults = this.shippedDefaults(id);
    if (!profile || !defaults) return { ok: false, status: 404, error: "no such resident profile" };
    if (!isSystemResident(profile)) {
      return { ok: false, status: 409, error: `${profile.name} has no overrides: only a system resident is customized this way`, profile };
    }
    const coupled = overrides === null ? null : coupleExecutionOverride(overrides, profile.settings);
    const harness = coupled?.execution?.agent ? systemResidentHarnessProblem(coupled.execution.agent) : null;
    if (harness) return { ok: false, status: 400, error: harness, profile };
    // A system resident's fallback is the one it ships with, the operator's choice of harness and
    // boundary (Phase 5): an override naming another, or none, is refused here, where nothing is stored.
    if (coupled?.execution && Object.hasOwn(coupled.execution, "fallback")) {
      return { ok: false, status: 400, error: `${profile.name}'s model fallback ships with Mission Control and cannot be changed.`, profile };
    }
    if (coupled) {
      const previous = profile.settings.identity.referenceName ?? null;
      const merged = { ...profile.settings, identity: { ...profile.settings.identity, ...coupled.identity } };
      const problem = reservedReferenceNameProblem(merged, previous);
      if (problem) return { ok: false, status: 400, error: problem, profile };
    }
    // Reset to defaults is never refused: it is how a resident with a broken override recovers.
    const write = writeResidentProfileOverrides({
      id, expectedRevision, expectedOverridesRevision, defaults, overrides: coupled, at: this.now(),
      problem: (settings) => this.settingsProblem(settings),
    });
    switch (write.status) {
      case "not_found":
        return { ok: false, status: 404, error: "no such resident profile" };
      case "not_system":
        return { ok: false, status: 409, error: `${write.profile.name} has no overrides`, profile: write.profile };
      case "stale":
        return { ok: false, status: 409, error: `this profile changed since you opened it (now revision ${write.profile.revision})`, profile: write.profile };
      case "invalid":
        return { ok: false, status: 400, error: write.error, profile: write.profile };
      case "ok": {
        const problem = this.settingsProblem(write.profile.settings);
        if (problem && write.changed) console.error(`[residents] ${id} saved with a launch problem: ${problem}`);
        this.deps.registry.upsertResidentProfile(write.profile);
        return { ok: true, profile: write.profile, changed: write.changed };
      }
    }
  }

  private readonly resettingState = new Set<string>();

  async resetState(id: string): Promise<void> {
    const profile = getAvailableResidentProfile(id);
    if (!profile || profile.archivedAt !== null) throw new Error("No live resident profile.");
    if (this.resettingState.has(id)) throw new Error("State reset is already in progress.");
    if (residentProfileTasks(id).some((run) => run.open || this.runtimeStillRunning(run.taskId))) {
      throw new Error("Complete and close every run of this profile before resetting state. Pausing alone keeps its session open.");
    }
    this.resettingState.add(id);
    try {
      await removeResidentState(id, residentStateDir(id));
      ensureResidentState(id);
    } finally { this.resettingState.delete(id); }
  }

  // ---- launch ----

  /**
   * Launch a resident from a profile's current revision. Idempotent on `requestId` and safe
   * across a crash at every boundary; see the class comment.
   */
  async launch(
    profileId: string,
    input: LaunchResident,
    options: ResidentLaunchOptions = {},
  ): Promise<ResidentLaunchOutcome> {
    const spelling = input.repoRoot?.trim() ?? "";
    const extraSpellings = (input.additionalRepoRoots ?? []).map((path) => path.trim());
    const setProblem = residentRepoSetProblem(spelling || null, extraSpellings);
    if (setProblem) return { ok: false, status: 400, code: "invalid", error: setProblem };
    const resolved = spelling
      ? await this.resolveRepoSet(spelling, extraSpellings)
      : { ok: true as const, repoRoot: null, extraRepoRoots: [] };
    // Which execution to take is probed here, before the replay check: nothing may await
    // between that check and the reservation, or a racing request with the same id would read
    // neither the run nor a reason to wait for it.
    const probe = options.execution ?? this.launchExecution(profileId);
    const planned = probe instanceof Promise ? await probe : probe;
    if (this.resettingState.has(profileId)) return { ok: false, status: 409, code: "conflict", error: "State reset is in progress; retry launch." };
    // A replay first, from the run row alone, read AFTER the await: a racing request with the
    // same id may have reserved while this one resolved its repository, and its run - not this
    // request's view of the profile - decides the answer. A known request id never re-validates
    // against the profile as it is now, because what it is compared with is what it recorded,
    // so reusing it for an unknown or archived profile is the typed conflict, not a 404.
    const known = residentRunIdentityByRequest(input.requestId);
    const request = residentLaunchInput(
      knownRepoForSpelling(known, spelling) ?? (resolved.ok ? resolved.repoRoot : spelling),
      input.instructions,
      knownExtrasForSpelling(known, extraSpellings) ?? (resolved.ok ? resolved.extraRepoRoots : extraSpellings),
    );
    if (!options.execution?.move && !options.systemLaunch && /^resident-(fallback|return):/.test(input.requestId)) {
      return { ok: false, status: 409, code: "conflict", error: "This request id is reserved for automatic resident moves." };
    }
    if (known) return this.replay(known, profileId, request, input.answerWhen);
    if (!resolved.ok) return { ok: false, status: 400, code: "invalid", error: resolved.error };

    // A system resident launches only through its supervisor, refused before anything else is
    // read about it: Dispatch, the dock, Restart on new profile and a model-fallback move alike.
    const current = getAvailableResidentProfile(profileId);
    if (current && isSystemResident(current) && !options.systemLaunch) {
      return { ok: false, status: 409, code: "conflict", error: SYSTEM_RESIDENT_LAUNCH_REFUSAL };
    }
    const execution = planned;
    // An initial launch on the fallback starts without session control (its grant is never applied),
    // so an explicit CLI grant is refused here rather than answered as a start without control.
    if (options.cliControlGrant && execution.slot === "fallback" && !execution.move && !options.systemLaunch) {
      return {
        ok: false,
        status: 409,
        code: "conflict",
        error: "this resident would start on its fallback model, and a launch on the fallback cannot be granted session control. Start it again when its primary is available, or without --control-sessions",
      };
    }
    const target = this.launchTarget(profileId, execution, request.additionalRepoRoots.length);
    if (!target.ok) return target;
    const { profile, revision, settings } = target;
    const system = isSystemResident(profile);
    const move = execution.move;
    // The grant is judged against the revision this launch pins, not the profile as the caller read it
    // earlier: an edit in between must refuse here, before a run is reserved without the control asked for.
    if (options.cliControlGrant && !move && !options.systemLaunch && residentGrantScope(settings.authority) !== "control") {
      return { ok: false, status: 409, code: "conflict", error: SESSION_CONTROL_NOT_ALLOWED };
    }
    const source = move && getResidentRun(move.sourceId);
    if (move && (!source || source.run.endedAt !== null || source.run.profileId !== profile.id
      || source.run.launchState !== "launched" || source.run.loopState !== "paused"
      || source.run.profileRevision !== revision || source.run.executionSlot === execution.slot
      || !launchInputsMatch(source.launchInput, request)
      || this.deps.registry.getTask(source.run.taskId)?.sessionId !== move.sessionId)) {
      return { ok: false, status: 409, code: "conflict", error: "The resident or its repositories changed during the move." };
    }
    const persona = settings.persona.personaId === ""
      ? null
      : this.deps.persona(settings.persona.personaId)!;
    const snapshot: ResidentPersonaSnapshot | null = persona && {
      personaId: persona.id,
      name: persona.name,
      guidanceMarkdown: persona.guidanceMarkdown,
    };

    const runId = randomUUID();
    const taskId = randomUUID();
    const reservation = reserveResidentRun({
      id: runId,
      profileId: profile.id,
      profileRevision: revision,
      executionSlot: execution.slot,
      fallbackReason: system && execution.slot === "fallback" && residentFallbackWithholdsMcp(settings)
        ? `${execution.reason ?? "Fallback"}. Connectors are disabled because this harness cannot check wake calls. Use the primary for connectors.`
        : execution.reason,
      usageExhaustedAt: execution.exhaustedAt ?? null,
      taskId,
      launchRequestId: input.requestId,
      launchInput: request,
      repoSpelling: spelling,
      extraRepoSpellings: extraSpellings,
      workspaceDir: request.repoRoot === null ? residentWorkspaceDir(runId) : null,
      persona: source ? source.run.persona : snapshot,
      runInstructions: normalizeRunInstructions(input.instructions),
      at: this.now(),
      move,
      systemLiveSlot: system && !move ? profile.id : null,
    });
    if (!reservation.reserved && reservation.messageConflict) {
      return { ok: false, status: 409, code: "conflict", error: reservation.messageConflict };
    }
    if (!reservation.reserved && reservation.systemLive !== undefined) {
      return {
        ok: false,
        status: 409,
        code: "system_resident_live",
        runId: reservation.systemLive,
        error: `${profile.name} is already running${reservation.systemLive ? ` (run ${reservation.systemLive})` : ""}`,
      };
    }
    if (!reservation.reserved) {
      // Another request with this id reserved between this one's re-read and its insert. The
      // unique index refused the second row; answer as that winner's replay: one run, one task,
      // one dispatch, and never a raw constraint error.
      const winner = residentRunIdentityByRequest(input.requestId);
      if (!winner) {
        return { ok: false, status: 409, code: "conflict", error: "this launch request could not be reserved" };
      }
      return this.replay(winner, profileId, request, input.answerWhen);
    }
    const stored = getResidentRun(runId);
    if (!stored) throw new Error(`resident run ${runId} vanished after its reservation`);
    this.publishRun(runId);

    let accept: () => void = () => {};
    const accepted = new Promise<void>((resolve) => {
      accept = resolve;
    });
    const settlement = this.authorizeAndSettle(stored.run, request, options.mayConsumeControlClick === true, accept, options.cliControlGrant === true);
    const acceptance = Promise.race([accepted, settlement]);
    this.settling.set(runId, settlement);
    this.accepting.set(runId, acceptance);
    void settlement.finally(() => {
      this.settling.delete(runId);
      this.accepting.delete(runId);
    });
    if (input.answerWhen === "accepted") await this.awaitBriefly(acceptance, this.acceptanceWaitMs);
    else await this.awaitBriefly(settlement);
    return this.answer(runId);
  }

  /**
   * Why a launch of this profile on this execution would be refused before it reserves anything,
   * or null. The launch path's own checks, so a model-fallback move can ask before it ends the
   * run it replaces.
   */
  launchProblem(profileId: string, execution: ResidentLaunchExecution, additionalRepoCount: number): string | null {
    const target = this.launchTarget(profileId, execution, additionalRepoCount);
    return target.ok ? null : target.error;
  }

  /** The profile, pinned revision and settings a launch on `execution` runs, or why it cannot. */
  private launchTarget(profileId: string, execution: ResidentLaunchExecution, additionalRepoCount: number):
    | { ok: true; profile: ResidentProfile; revision: number; settings: ResidentProfileRevision }
    | Extract<ResidentLaunchOutcome, { code: string }> {
    const profile = getAvailableResidentProfile(profileId);
    if (!profile) return { ok: false, status: 404, code: "not_found", error: "no such resident profile" };
    if (profile.archivedAt !== null) {
      return { ok: false, status: 409, code: "conflict", error: "this resident profile is archived" };
    }
    // A move between executions pins the revision the replaced run pinned, and a launch-time
    // fallback the revision its probe read.
    const revision = execution.revision ?? profile.revision;
    const pinned = revision === profile.revision ? profile.settings : residentProfileRevision(profile.id, revision);
    if (!pinned) return { ok: false, status: 409, code: "conflict", error: `revision ${revision} of this profile cannot be read` };
    if (execution.slot === "fallback" && !pinned.execution.fallback) {
      return { ok: false, status: 400, code: "invalid", error: "this resident's profile names no fallback" };
    }
    const settings = execution.slot === "fallback" ? this.fallbackSettings(pinned) : pinned;
    if (!isSystemResident(profile) && (execution.slot === "fallback" || execution.move)) {
      if (!execution.move && !this.availability.verifyResidentWorkspace) {
        const label = AGENT_IDENTITY[pinned.execution.agent].label;
        return { ok: false, status: 409, code: "conflict",
          error: `${execution.reason ?? label}. Cannot verify ${label}'s workspace writes, network limits and automatic review before it starts. Install or sign in to ${label} and launch again, or explicitly choose the other harness as primary.` };
      }
      const incompatible = residentPermissionProblem(settings.execution.agent)
        ?? residentPermissionProblem(pinned.execution.agent);
      if (incompatible) return { ok: false, status: 400, code: "invalid", error: incompatible };
    }
    const problem = this.settingsProblem(settings, execution.slot);
    if (problem) return { ok: false, status: 400, code: "invalid", error: problem };
    // Refused here, with the harness named, rather than by the dispatcher after a task exists:
    // a resident that started with fewer repositories than it was sent with would quietly do
    // less than the operator asked for.
    if (additionalRepoCount > 0 && !capabilitiesFor(settings.execution.agent).multiRepoDispatch) {
      const label = AGENT_IDENTITY[settings.execution.agent].label;
      return { ok: false, status: 400, code: "invalid", error: `${label} cannot be given write access to more than one repo` };
    }
    return { ok: true, profile, revision, settings };
  }

  /**
   * The execution an ordinary launch of this profile's current revision takes. Answered without
   * awaiting unless the harness probe has to run: the preview is on and the profile's fallback
   * answers `harness-unavailable`.
   */
  private launchExecution(profileId: string): ResidentLaunchExecution | Promise<ResidentLaunchExecution> {
    const profile = getAvailableResidentProfile(profileId);
    const primary: ResidentLaunchExecution = { slot: "primary", reason: null };
    if (!profile || profile.archivedAt !== null) return primary;
    if (!featureEnabled(RESIDENT_MODEL_FALLBACK_FLAG_ID) || !residentFallbackFor(profile.settings.execution, "harness-unavailable")) return primary;
    return residentLaunchExecution(profile.settings, this.availability, true)
      .then((execution) => execution.slot === "fallback" ? { ...execution, revision: profile.revision } : execution);
  }

  /** Resolve a launch's primary repository and its attached ones, as one answer. */
  private async resolveRepoSet(
    primary: string,
    extras: readonly string[],
  ): Promise<{ ok: true; repoRoot: string; extraRepoRoots: string[] } | { ok: false; error: string }> {
    const resolved = await this.resolveRepoRoot(primary);
    if (!resolved.ok) return resolved;
    const attached = await resolveTaskExtraRepoRoots(resolved.repoRoot, extras, this.resolveRepoRoot);
    if (!attached.ok) return attached;
    return { ok: true, repoRoot: resolved.repoRoot, extraRepoRoots: attached.repoRoots };
  }

  /**
   * Consume the desktop Launch click, when the run may have one, then create and settle.
   *
   * After the reservation, so only the request that reserved the run consumes a click: a racing
   * duplicate is answered as this one's replay and never asks. Before the task, so the session
   * cannot exist before its grant is decided. `accepted` is called once the run's task exists.
   * Never rejects.
   */
  private async authorizeAndSettle(
    run: ResidentRun,
    request: ResidentLaunchInput,
    mayConsumeControlClick: boolean,
    accepted: () => void,
    cliControlGrant = false,
  ): Promise<void> {
    // Authority comes from the run's pinned revision, never the profile as it reads now.
    const initialFallback = !isSystemResident(run) && run.executionSlot === "fallback" && !residentMove(run.id);
    if (!initialFallback && cliControlGrant && residentGrantScope(run.settings.authority) === "control") {
      this.recordCliLaunchGrant(run);
    } else if (!initialFallback && mayConsumeControlClick && residentGrantScope(run.settings.authority)) {
      await this.consumeLaunchClick(run);
    }
    await this.createAndSettle(run, request, accepted, initialFallback && mayConsumeControlClick);
    // The launch answers with the grant's outcome - applied or not - rather than with a consumed
    // click, so Dispatch and the dock can say which. Bounded like the launch itself: a session
    // that never gets an identity leaves the click recorded and the outcome pending.
    await this.awaitBriefly(this.grantDecided(run.id));
  }

  /** The explicit `--control-sessions` grant: recorded like a consumed click, with the `cli` surface. */
  private recordCliLaunchGrant(run: ResidentRun): void {
    const scope = residentGrantScope(run.settings.authority);
    if (!scope) return;
    try {
      if (recordResidentRunControlAuthorized(run.id, this.now(), "cli")) {
        this.grantWatches.set(run.id, { taskId: run.taskId, kind: "launch", scope, surface: "cli" });
      }
    } catch (error) {
      console.error(`[residents] could not record the CLI control grant for resident run ${run.id}; it starts without control:`, error);
    }
  }

  /** Resolves once this run has no grant waiting: decided, dropped, or never armed. */
  private grantDecided(runId: string): Promise<void> {
    if (!this.grantWatches.has(runId)) return Promise.resolve();
    return new Promise((resolve) => {
      this.grantWaiters.set(runId, [...(this.grantWaiters.get(runId) ?? []), resolve]);
    });
  }

  /** Forget a waiting grant and release whoever waits on its decision. */
  private dropGrantWatch(runId: string): void {
    this.grantWatches.delete(runId);
    for (const resolve of this.grantWaiters.get(runId) ?? []) resolve();
    this.grantWaiters.delete(runId);
  }

  /**
   * Ask the shell for the click armed for exactly this launch request, profile and revision, and
   * record it. Anything else - no desktop parent, no click, an expired or replayed one, a different
   * revision, a write that failed - leaves the run ungranted.
   */
  private async consumeLaunchClick(run: ResidentRun): Promise<void> {
    let authorized = false;
    try {
      authorized = await this.authorizeLaunch({
        requestId: run.launchRequestId,
        profileId: run.profileId,
        revision: run.profileRevision,
      });
    } catch (error) {
      console.error(`[residents] could not consume the Launch click for resident run ${run.id}:`, error);
    }
    const scope = residentGrantScope(run.settings.authority);
    if (!authorized || !scope) return;
    try {
      if (recordResidentRunControlAuthorized(run.id, this.now())) {
        this.grantWatches.set(run.id, { taskId: run.taskId, kind: "launch", scope, surface: "desktop" });
      }
    } catch (error) {
      console.error(`[residents] could not record the Launch click for resident run ${run.id}; it starts without control:`, error);
    }
  }

  /** Create the reserved task, wait for its dispatch, and record the outcome in one write. */
  /**
   * Never rejects, and never guesses. A failure while settling - a SQLite error reading the
   * session evidence or writing the outcome - says nothing about whether the session started,
   * so the run is NOT failed: it stays `pending` (answered as in progress) and the settlement
   * is retried from the same evidence on a backoff. If every retry fails, the run is left
   * `pending` for startup reconciliation, which applies the same evidence rule. Only a
   * definitive outcome is ever written, so a live session is never reported as a failed launch.
   */
  private async createAndSettle(
    run: ResidentRun,
    request: ResidentLaunchInput,
    accepted: () => void,
    deferredClick: boolean,
  ): Promise<void> {
    try {
      await this.createAndSettleUnguarded(run, request, accepted, deferredClick);
      return;
    } catch (error) {
      console.error(`[residents] could not settle resident run ${run.id}; it stays pending and is retried:`, error);
    }
    for (let attempt = 1; attempt <= SETTLEMENT_RETRIES; attempt += 1) {
      if (!(await this.retryDelay(this.settlementRetryMs * attempt))) return;
      try {
        this.settleFromEvidence(run, this.deps.registry.getTask(run.taskId) ?? this.durableTask(run.taskId));
        return;
      } catch (error) {
        console.error(`[residents] settlement retry ${attempt} for resident run ${run.id} failed:`, error);
      }
    }
    console.error(`[residents] resident run ${run.id} stays pending until startup reconciliation`);
  }

  /** Wait, unless the manager stops first. Resolves false when it stopped. */
  private retryDelay(ms: number): Promise<boolean> {
    if (this.stopped) return Promise.resolve(false);
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.retryTimers.delete(timer);
        resolve(!this.stopped);
      }, ms);
      timer.unref?.();
      this.retryTimers.set(timer, resolve);
    });
  }

  private async createAndSettleUnguarded(
    run: ResidentRun,
    request: ResidentLaunchInput,
    accepted: () => void,
    deferredClick: boolean,
  ): Promise<void> {
    const execution = run.settings.execution;
    try {
      // Pin explicit definitions before task creation. A move uses the predecessor's
      // snapshot. In all-native mode each driver also loads its own native configuration.
      const deps = {
        globals: (agent: ResidentProfileRevision["execution"]["agent"]) => this.mcpCatalog.read(agent, true),
        custom: listResidentMcpServers,
        customSecrets: customSecretValues,
      };
      const move = residentMove(run.id);
      const primary = residentProfileRevision(run.profileId, run.profileRevision);
      if (!primary) throw new Error("The pinned resident revision is missing.");
      const mcp = move || run.executionSlot === "fallback"
        ? await resolveMoveMcp(primary, run.settings, deps, move?.sourceId)
        : await resolveResidentMcpSet(run.settings, deps);
      if (!mcp.ok) throw new Error(mcp.error);
      if (move) {
        const source = getResidentRun(move.sourceId)?.run;
        const live = this.deps.registry.getSession(move.sessionId);
        if (!source || source.endedAt !== null || source.loopState !== "paused"
          || live?.task?.id !== source.taskId || live.agentSessionId !== move.conversation || live.cwd !== move.cwd
          || this.deps.registry.getTask(source.taskId)?.sessionId !== move.sessionId) {
          throw new Error("The resident session changed before replacement dispatch.");
        }
        if (!isSystemResident(source)) {
          const problem = this.movePermissionProblem(source, live);
          if (problem) throw new Error(problem);
        }
      }
      if (run.workspaceDir) createResidentWorkspace(run.id, run.workspaceDir);
      if (!move && run.executionSlot === "fallback" && !isSystemResident(run)) {
        await verifyInitialFallback(run, {
          cwd: run.workspaceDir ?? request.repoRoot!, extraDirs: request.additionalRepoRoots,
          residentStateDir: ensureResidentState(run.profileId), namedEnvironment: await launchAgentEnvironment(true),
        }, this.availability.verifyResidentWorkspace);
        if (deferredClick && residentGrantScope(run.settings.authority)) await this.consumeLaunchClick(run);
      }
      if (mcp.returnServers) writeRunMcpSnapshot(run.id, mcp.returnServers, this.now(), true);
      else if (mcp.servers) writeRunMcpSnapshot(run.id, mcp.servers, this.now());
      this.deps.createTask(
        {
          repoRoot: run.workspaceDir ?? request.repoRoot!,
          ...(request.additionalRepoRoots.length > 0 ? { extraRepoRoots: request.additionalRepoRoots } : {}),
          intent: residentOpeningTurn(run.settings.loop),
          title: run.settings.identity.name,
          kind: "resident",
          agent: execution.agent,
          ...(execution.model ? { model: execution.model } : {}),
          ...(execution.effort ? { effort: execution.effort } : {}),
          workflowId: null,
          backlog: false,
        },
        { id: run.taskId, resident: { runId: run.id, workspaceDir: run.workspaceDir } },
      );
    } catch (error) {
      markResidentRunFailed(run.id, error instanceof Error ? error.message : String(error), this.now());
      this.publishRun(run.id);
      this.cleanupEndedWorkspaces();
      return;
    }
    // The task exists and its dispatch is under way: from here its outcome surfaces on the task.
    accepted();
    await this.dispatchSettled(run.taskId);
    this.settleFromEvidence(run, this.deps.registry.getTask(run.taskId) ?? this.durableTask(run.taskId));
  }

  /**
   * The one launch-outcome write, from durable evidence. A run is `launched` only when an
   * `sdk_sessions` row carries its task id (and, when the task names a session, that row);
   * the task existing is never evidence.
   */
  private settleFromEvidence(run: ResidentRun, task: Task | undefined): void {
    const at = this.now();
    const started = this.startedSession(run.taskId, task);
    if (started) {
      this.recordStartedLaunch(run, started, task, at);
    } else {
      markResidentRunFailed(run.id, task?.error ?? RESIDENT_SESSION_DID_NOT_START, at);
    }
    this.publishRun(run.id);
    this.cleanupEndedWorkspaces();
  }

  private recordStartedLaunch(run: ResidentRun, started: string, task: Task | undefined, at: number): void {
    bindMoveSession(run.id, started);
    const endedAt = !task || isTerminalTask(task.status) ? at : null;
    // Handoffs report after takeover commits. An initial fallback has no predecessor to settle.
    if (markResidentRunLaunched(run.id, endedAt, at) && endedAt === null
      && run.executionSlot === "fallback" && run.settings.mcp.nativeSources === "all" && !residentMove(run.id)) {
      const primary = residentProfileRevision(run.profileId, run.profileRevision);
      if (primary) this.postNativeMcpNotice(run, primary.execution.agent);
    }
  }

  private postNativeMcpNotice(target: ResidentRun, source: ResidentProfileRevision["execution"]["agent"]): void {
    if (target.settings.mcp.nativeSources !== "all") return;
    const from = AGENT_IDENTITY[source].label;
    const to = AGENT_IDENTITY[target.settings.execution.agent].label;
    try {
      this.deps.postNotice?.({
        title: `${target.settings.identity.name} switched to ${to}`,
        body: `The resident is using all native MCP sources on ${to}. Connectors, tools, logins and access may differ from ${from}.`,
      });
    } catch (error) {
      console.error(`[residents] could not post the native MCP notice for run ${target.id}:`, error);
    }
  }

  /**
   * Announce a run as it now stands, after the write that changed it: its live summary, or
   * its departure from the `residentRuns` collection once it ended or failed. Read back from
   * the row rather than assembled from what the caller wrote, so the frame is the durable
   * state whichever write won.
   */
  private publishRun(runId: string): void {
    const stored = getResidentRun(runId);
    const summary = stored ? residentRunSummary(stored.run) : null;
    if (summary) this.deps.registry.upsertResidentRun(summary);
    else {
      // A run that failed or ended has no session left to grant.
      this.dropGrantWatch(runId);
      this.decidedGrants.delete(runId);
      this.deps.registry.removeResidentRun(runId);
    }
    if (summary?.launchState === "launched") this.applyWaitingGrants();
  }

  private startedSession(taskId: string, task: Task | undefined): string | null {
    const rows = this.sessionRowsForTask(taskId);
    if (rows.length === 0) return null;
    if (task?.sessionId) return rows.includes(task.sessionId) ? task.sessionId : null;
    return rows[rows.length - 1]!;
  }

  /** Resolve once the task has left `dispatching`, or no longer exists. */
  private dispatchSettled(taskId: string): Promise<void> {
    return new Promise((resolve) => {
      const settled = (): boolean => {
        const task = this.deps.registry.getTask(taskId);
        return !task || task.status !== "dispatching";
      };
      // Subscribed BEFORE the first check, so a settle landing between the two is not missed.
      const unsubscribe = this.deps.registry.subscribe((event) => {
        if (
          (event.type === "task_upsert" && event.task.id === taskId) ||
          (event.type === "task_remove" && event.id === taskId)
        ) {
          if (settled()) {
            unsubscribe();
            resolve();
          }
        }
      });
      if (settled()) {
        unsubscribe();
        resolve();
      }
    });
  }

  private async awaitBriefly(settlement: Promise<void>, ms = this.launchResponseWaitMs): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      settlement,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, ms);
        timer.unref?.();
      }),
    ]);
    if (timer) clearTimeout(timer);
  }

  /**
   * Answer a request whose id already names a run. The comparison reads only that row - its
   * profile and its normalized input - so it holds in every launch state, including a run
   * reserved just before a crash that left no task.
   */
  private async replay(
    identity: ResidentRunIdentity,
    profileId: string,
    request: ResidentLaunchInput,
    answerWhen: LaunchResident["answerWhen"],
  ): Promise<ResidentLaunchOutcome> {
    if (identity.profileId !== profileId || !launchInputsMatch(identity.launchInput, request)) {
      return {
        ok: false,
        status: 409,
        code: "conflict",
        error: "this launch request id was already used for a different launch; start a new launch",
      };
    }
    if (answerWhen === "accepted") {
      const accepting = this.accepting.get(identity.id);
      if (accepting) await this.awaitBriefly(accepting, this.acceptanceWaitMs);
    } else {
      const settling = this.settling.get(identity.id);
      if (settling) await this.awaitBriefly(settling);
    }
    return this.answer(identity.id);
  }

  /**
   * A launch's answer once its settlement has finished: launched or failed, or still pending when
   * no settlement is running in this daemon (one a restart interrupted). For a model-fallback move,
   * which ends the run it replaces only once the replacement has launched.
   */
  async settledLaunch(runId: string): Promise<ResidentLaunchOutcome> {
    await this.settling.get(runId)?.catch(() => {});
    return this.answer(runId);
  }

  /** Read the run back and answer by its launch state. */
  private answer(runId: string): ResidentLaunchOutcome {
    const stored = getResidentRun(runId);
    if (!stored) {
      return { ok: false, status: 409, code: "conflict", error: "this launch's run cannot be read by this build" };
    }
    const { run } = stored;
    switch (run.launchState) {
      case "launched":
        return { ok: true, status: 200, result: { state: "launched", run, taskId: run.taskId } };
      case "pending": {
        // Accepted once its task exists, read from the task itself, so a replay after a restart
        // answers the same as the request that created it.
        const accepted = (this.deps.registry.getTask(run.taskId) ?? this.durableTask(run.taskId)) !== undefined;
        return { ok: true, status: 202, result: { state: "pending", run, accepted } };
      }
      case "failed":
        return {
          ok: false,
          status: 409,
          result: { state: "failed", run, error: run.launchError ?? RESIDENT_SESSION_DID_NOT_START },
        };
    }
  }

  // ---- launch composition (the dispatcher's one resident call site) ----

  /**
   * The standing instructions a resident task launches with: the repository block, then the
   * run's resident section. Read from the RUN, never the profile, so what reaches the agent
   * is the revision and persona text it pinned.
   */
  composeLaunch(
    task: Task,
    repository: StandingInstructionsDelivery,
    runtime: SessionRuntime,
  ): StandingInstructionsDelivery {
    const stored = residentRunForTask(task.id);
    if (!stored) throw new Error(`resident task ${task.id} has no resident run`);
    if (!taskHasRepository(task) && stored.run.workspaceDir !== task.repoRoot) {
      throw new Error("resident task does not own its workspace");
    }
    return composeResidentLaunch({ run: stored.run, agent: task.agent, runtime }, repository).standing;
  }

  /**
   * A resident task's pinned MCP set, through the same composer, for the dispatcher and for
   * every resume. Null for a run launched before snapshots existed.
   */
  mcpLaunchForTask(task: Task): ResidentMcpLaunch | null {
    if (task.kind !== "resident") return null;
    const stored = residentRunForTask(task.id);
    if (!stored) throw new Error(`resident task ${task.id} has no resident run`);
    return composeResidentLaunch(
      { run: stored.run, agent: task.agent, runtime: "sdk" },
      { text: "", mechanism: "none", sources: [] },
    ).residentMcp;
  }

  // ---- reconciliation and run end ----

  /** Settle each run a previous process left pending, one write per run. */
  reconcilePendingRuns(): void {
    for (const stored of listPendingResidentRuns()) this.reconcilePending(stored);
  }

  private reconcilePending({ run }: StoredResidentRun): void {
    if (this.settling.has(run.id)) return;
    const task = this.deps.registry.getTask(run.taskId) ?? this.durableTask(run.taskId);
    const at = this.now();
    const started = this.startedSession(run.taskId, task);
    if (started) {
      // The driver accepted turn one before the crash. TaskManager's reconciliation binds the
      // task to that row; whether the session survives restore is the run-end path's question.
      this.recordStartedLaunch(run, started, task, at);
    } else {
      markResidentRunFailed(
        run.id,
        task ? RESIDENT_INTERRUPTED_BEFORE_SESSION : RESIDENT_INTERRUPTED_BEFORE_TASK,
        at,
      );
    }
    this.publishRun(run.id);
  }

  private observe(event: ServerEvent): void {
    // Bind a move to the first complete destination identity, including when the
    // supervisor registers before it publishes the task binding.
    const task = event.type === "task_upsert" ? event.task : event.type === "session_upsert" ? event.session.task : null;
    if (task?.kind === "resident") {
      const run = residentRunForTask(task.id)?.run;
      const move = run && residentMove(run.id);
      const sessionId = this.deps.registry.getTask(task.id)?.sessionId;
      if (run && move && !move.identity && !move.settled && sessionId) {
        const identity = this.grantIdentity(sessionId, task.id);
        if (identity && identity !== "waiting") bindMoveIdentity(run.id, identity);
      }
    }
    switch (event.type) {
      case "task_upsert":
        if (event.task.kind === "resident" && isTerminalTask(event.task.status)) {
          this.endRunForTask(event.task.id);
        }
        this.applyWaitingGrants();
        return;
      case "session_upsert":
        this.applyWaitingGrants();
        return;
      case "task_remove":
        this.endRunForTask(event.id);
        return;
      case "session_remove":
        this.reconcileRunEnds();
        return;
      default:
        return;
    }
  }

  private endRunForTask(taskId: string): void {
    const stored = residentRunForTask(taskId);
    if (stored && stored.run.launchState === "launched" && stored.run.endedAt === null) this.endRun(stored.run.id);
  }

  /**
   * End one launched run while its task and session stay open - Restart on new profile, which
   * leaves completing the replaced session to the operator. The run stops waking at once; its
   * private workspace and MCP state wait, as always, until its runtime has stopped.
   */
  endRun(runId: string): void {
    if (endResidentRun(runId, this.now())) this.publishRun(runId);
    void this.cleanupEndedWorkspaces();
  }

  /** End every launched run whose task has settled or gone. */
  reconcileRunEnds(): Promise<void> {
    for (const { run } of listOpenResidentRuns()) {
      if (run.launchState !== "launched") continue;
      const task = this.deps.registry.getTask(run.taskId) ?? this.durableTask(run.taskId);
      if ((!task || isTerminalTask(task.status)) && endResidentRun(run.id, this.now())) {
        this.publishRun(run.id);
      }
    }
    return this.cleanupEndedWorkspaces();
  }

  /** Completion may precede eviction. Preserve cwd until every owned SDK runtime has stopped. */
  cleanupEndedWorkspaces(): Promise<void> {
    if (this.stopped) return Promise.all(this.cleaningWorkspaces.values()).then(() => {});
    // Independent of the workspace scan below: a store that cannot be read for one must not
    // stop the other. Each reports once while it keeps failing.
    try {
      this.cleanupFinishedMcp();
      this.mcpCleanupScanFailed = false;
    } catch (error) {
      if (!this.mcpCleanupScanFailed) {
        console.error("[residents] could not scan finished runs for MCP state; retrying on the next pass:", error);
        this.mcpCleanupScanFailed = true;
      }
    }
    try {
      for (const run of endedResidentWorkspaces()) {
        if (this.settling.has(run.id) || this.cleaningWorkspaces.has(run.id)) continue;
        if (this.runtimeStillRunning(run.taskId)) continue;
        const cleanup = (async () => {
          try {
            await (this.deps.removeWorkspace ?? removeResidentWorkspace)(run.id, run.workspaceDir);
            clearResidentWorkspace(run.id);
            this.reportedCleanupFailures.delete(run.id);
          } catch (error) {
            if (!this.reportedCleanupFailures.has(run.id)) {
              this.reportedCleanupFailures.add(run.id);
              console.error(`[residents] workspace cleanup remains owed for ${run.id}:`, error);
            }
          }
        })().finally(() => this.cleaningWorkspaces.delete(run.id));
        this.cleaningWorkspaces.set(run.id, cleanup);
      }
      this.cleanupScanFailed = false;
    } catch (error) {
      if (!this.cleanupScanFailed) {
        console.error("[residents] could not scan ended workspaces; retrying on the next pass:", error);
        this.cleanupScanFailed = true;
      }
    }
    return Promise.all(this.cleaningWorkspaces.values()).then(() => {});
  }

  /**
   * Remove the MCP state - snapshot, tickets, credential files, Codex overlay - of every run that
   * finished, once nothing it launched is still running, including state left by a crash. Part of
   * the ended-workspace pass, so it runs at startup, on every run end and on that pass's timer.
   */
  private cleanupFinishedMcp(): void {
    // A read failure throws to the caller, which reports it once and retries on the next pass.
    for (const runId of residentMcpStateToRemove(finishedRunsWithMcpState())) {
      if (this.settling.has(runId)) continue;
      const run = getResidentRun(runId)?.run;
      if (run && this.runtimeStillRunning(run.taskId)) continue;
      try {
        removeResidentMcpRunState(runId);
      } catch (error) {
        console.error(`[residents] could not remove MCP state for ${runId}:`, error);
      }
    }
  }

  /** Whether any SDK runtime this task launched is still alive. */
  private runtimeStillRunning(taskId: string): boolean {
    return this.sessionRowsForTask(taskId).some((id) => {
      if (this.deps.registry.getSession(id) || this.deps.hasLiveDriver?.(id)) return true;
      const row = getSdkSession(id);
      return !!row && row.status !== "exited" && row.status !== "failed";
    });
  }

  // ---- session control: the grant a desktop Launch click gives a run ----

  /**
   * A run's session was reopened after an unexpected exit, so its recorded grant is owed again:
   * watched like a restored one and decided on the reopened session's identity. Call it once the
   * session is registered. With the session absent, the decision reads it as gone and forgets the
   * record.
   */
  rewatchGrantForReopen(runId: string): void {
    this.decidedGrants.delete(runId);
    this.watchRestoredGrants();
  }

  /**
   * After SDK restore, watch every open run that recorded a complete grant. A run missing any of
   * the four recorded fields - including every run from before they existed - stays ungranted.
   *
   * A run holding only a consumed click lost the in-memory watch that would have applied it when
   * the previous daemon stopped, so nothing will ever apply it now. Its record is cleared, so a
   * launch replay reads not granted rather than pending. Runs this daemon run launched or decided
   * are its own watches' business and are left alone.
   */
  watchRestoredGrants(): void {
    for (const { run } of listOpenResidentRuns()) {
      if (run.launchState !== "launched") continue;
      if (this.decidedGrants.has(run.id) || this.grantWatches.has(run.id)) continue;
      const scope = residentGrantScope(run.settings.authority);
      const move = residentMove(run.id);
      if (!residentRunControlRecorded(run.control) || !scope || (move && (!move.settled || move.revoked || move.scope !== scope))) {
        if (run.control.authorizedAt !== null) {
          this.decidedGrants.add(run.id);
          clearResidentRunControl(run.id);
        }
        continue;
      }
      this.grantWatches.set(run.id, { taskId: run.taskId, kind: "restore", scope, recorded: { ...run.control } });
    }
    this.applyWaitingGrants();
  }

  /**
   * Decide every waiting grant whose session now has a full identity. Synchronous from the
   * identity read through the grant, so nothing can replace the conversation in between: what is
   * granted, and what is recorded, is the identity the Registry binds right now.
   */
  private applyWaitingGrants(): void {
    if (this.grantWatches.size === 0) return;
    // Deleting the entry being visited is safe while iterating a Map.
    for (const [runId, watch] of this.grantWatches) {
      const sessionId = this.watchedSession(watch);
      if (!sessionId) continue;
      const identity = this.grantIdentity(sessionId, watch.taskId);
      if (identity === "waiting") continue;
      this.grantWatches.delete(runId);
      try {
        this.decideGrant(runId, sessionId, watch, identity);
      } catch (error) {
        console.error(`[residents] could not decide session control for resident run ${runId}:`, error);
      } finally {
        this.dropGrantWatch(runId);
      }
    }
  }

  /**
   * The session a waiting grant is decided on: the one the run's task is bound to. After a restart
   * the Registry may have bound that session to another task, which unbinds the run's; the run's
   * own `sdk_sessions` row still names the session it launched, so the identity check sees the
   * other task and the grant is forgotten rather than waited on for the rest of the run.
   */
  private watchedSession(watch: GrantWatch): string | null {
    const bound = this.deps.registry.getTask(watch.taskId)?.sessionId ?? null;
    if (bound || watch.kind === "launch") return bound;
    const rows = this.sessionRowsForTask(watch.taskId);
    return rows[rows.length - 1] ?? null;
  }

  private decideGrant(
    runId: string,
    sessionId: string,
    watch: GrantWatch,
    identity: ResidentRunControlIdentity | null,
  ): void {
    this.decidedGrants.add(runId);
    if (watch.kind === "restore") {
      const same = identity !== null
        && identity.conversationId === watch.recorded.conversationId
        && identity.cwd === watch.recorded.cwd
        && identity.episodeId === watch.recorded.episodeId;
      // A clear, a new conversation, a changed working directory or a replacement work episode
      // does not carry the grant, and nothing later can bring it back.
      if (!same) {
        clearResidentRunControl(runId);
        return;
      }
      // A grant this restore cannot apply is forgotten too: otherwise a later restart would apply
      // from a record that this one refused.
      if (!this.deps.registry.setSessionControlEnabled(sessionId, true, watch.scope, runId)) {
        clearResidentRunControl(runId);
        return;
      }
      this.logGrant(sessionId, runId, "restore", watch.scope);
      return;
    }
    // A grant that could not be applied leaves the run with no record at all, so the launch
    // answers - and Dispatch and the dock say - that it started without control.
    if (!identity || !this.deps.registry.setSessionControlEnabled(sessionId, true, watch.scope, runId)) {
      clearResidentRunControl(runId);
      return;
    }
    // Apply, then record, then log. Applying first means no record outlives a grant that never
    // applied; recording before anything else that can fail means a live grant is always one a
    // restart can restore. A record that cannot be written takes the live grant back.
    try {
      if (!recordResidentRunControlGrant(runId, identity)) throw new Error("the run no longer holds its Launch click");
    } catch (error) {
      this.deps.registry.setSessionControlEnabled(sessionId, false);
      clearResidentRunControl(runId);
      throw error;
    }
    this.logGrant(sessionId, runId, watch.surface === "cli" ? "cli_launch" : "launch_click", watch.scope);
  }

  /** The grant's audit line. Best effort: the grant and its record already agree without it. */
  private logGrant(sessionId: string, runId: string, source: "launch_click" | "cli_launch" | "restore" | "handoff", scope: SessionGrantScope): void {
    try {
      logEvent(sessionId, this.now(), "session_control_grant", { enabled: true, residentRun: runId, source, scope });
    } catch (error) {
      console.error(`[residents] could not log the session-control grant for resident run ${runId}:`, error);
    }
  }

  /**
   * The grant identity of a run's session, minus the process id: `waiting` while the Registry has
   * no full identity for it yet, or null when the session cannot take this run's grant - it is
   * gone, or the Registry binds it to a task other than this run's.
   */
  private grantIdentity(sessionId: string, taskId: string): ResidentRunControlIdentity | "waiting" | null {
    const registry = this.deps.registry;
    const session = registry.getSession(sessionId);
    if (!session || session.state === "exited") return null;
    if (registry.sessionControlIdentity(sessionId) === null) return "waiting";
    const episode = registry.workEpisodeForSession(sessionId);
    if (!episode || !session.agentSessionId || !session.cwd) return "waiting";
    if (registry.taskForSession(sessionId, session.cwd)?.id !== taskId) return null;
    return { conversationId: session.agentSessionId, cwd: session.cwd, episodeId: episode.episodeId };
  }

  /** Use the live task's pinned authority for a trusted click on its session menu. */
  sessionControlMenuScope(sessionId: string): SessionGrantScope | null {
    const { registry } = this.deps;
    const session = registry.getSession(sessionId);
    const task = registry.taskForSession(sessionId, session?.cwd ?? null);
    // The supervisor writes the SDK row before publishing the live task binding.
    const sdkTaskId = session?.runtime === "sdk" ? getSdkSession(sessionId)?.taskId : null;
    const sdkRun = sdkTaskId ? residentRunForTask(sdkTaskId)?.run : null;
    const run = sdkRun ?? (task?.kind === "resident" ? residentRunForTask(task.id)?.run : null);
    if (!run) return task?.kind === "resident" ? null : "control";
    return task?.id === run.taskId && task.sessionId === sessionId
      ? residentSessionMenuScope(run.settings.authority)
      : null;
  }

  reportFallbackProblem(runId: string, problem: string | null): void {
    if (setResidentFallbackProblem(runId, problem)) this.publishRun(runId);
  }

  refreshMovePermissions(sessionId: string): Promise<string | null> | undefined {
    // The driver invalidates its attestation before reading mutable rules.
    // The synchronous check below uses the current handle after all awaits.
    const failure = (error: unknown) => error instanceof ResidentWorkspaceError ? error.message
      : "Cannot verify the running command sandbox and tool permissions. Check custom permission rules, update the harness and relaunch.";
    try {
      return this.deps.refreshResidentWorkspace?.(sessionId)?.then(() => null, failure);
    } catch (error) {
      return Promise.resolve(failure(error));
    }
  }

  movePermissionProblem(run: ResidentRun, session: Session): string | null {
    if (isSystemResident(run)) return null;
    return residentPermissionProblem(run.settings.execution.agent, session.permissionMode)
      ?? (this.deps.residentWorkspaceApplied?.(session.id) ? null
        : "Cannot verify the running command sandbox and automatic review. Automatic handoff requires workspace-only writes and no direct network access on both harnesses. Check custom tool permission rules, update the harness and relaunch with a compatible sandbox and automatic review.");
  }

  moveAuthority(sessionId: string) {
    const registry = this.deps.registry;
    const grant = registry.sessionControlGrant(sessionId);
    return { scope: grant?.scope ?? null, grantId: grant?.grantId ?? null,
      sourceEpisode: registry.workEpisodeForSession(sessionId)?.episodeId ?? null };
  }

  /** Decide synchronously at the completion boundary, after all launch and idle waits.
   * A session-menu grant can follow a live move but never creates a restore record. */
  moveGrant(source: ResidentRun, target: ResidentRun, from: string, to: string) {
    const registry = this.deps.registry;
    const move = residentMove(target.id);
    const { scope, grantId, sourceEpisode } = this.moveAuthority(from);
    if (!move || sourceEpisode !== move.sourceEpisode) return "identity-changed";
    const old = this.grantIdentity(from, source.taskId);
    const next = this.grantIdentity(to, target.taskId);
    const recorded = source.control;
    const durable = grantId === source.id;
    if (!old || !next) return "identity-changed";
    if (old === "waiting" || next === "waiting") return null;
    if (move.identity && (next.conversationId !== move.identity.conversationId
      || next.cwd !== move.identity.cwd || next.episodeId !== move.identity.episodeId)) return "identity-changed";
    const transfer = scope && scope === move.scope && grantId && grantId === move.grantId && !isSystemResident(source) && !move.revoked
      && !registry.sessionControlEnabled(to, "read")
      && (!durable || (residentRunControlRecorded(recorded) && residentGrantScope(source.settings.authority) === scope
        && old.conversationId === recorded.conversationId && old.cwd === recorded.cwd && old.episodeId === recorded.episodeId));
    if (transfer && !move.identity) return null;
    // A message, including one reported late, needs a durable destination even
    // when there is no authority to transfer and startup missed the bind event.
    if (!move.identity) bindMoveIdentity(target.id, next);
    const identity = transfer ? next : null;
    return {
      persist: () => commitResidentMove(source, target, durable ? identity : null),
      publish: () => {
        if (scope) registry.setSessionControlEnabled(from, false);
        if (identity && scope && !residentMove(target.id)?.revoked) {
          const current = this.grantIdentity(to, target.taskId);
          if (!current || current === "waiting" || current.conversationId !== identity.conversationId
            || current.cwd !== identity.cwd || current.episodeId !== identity.episodeId
            || !registry.setSessionControlEnabled(to, true, scope, durable ? target.id : undefined)) {
            clearResidentRunControl(target.id);
          } else {
            this.decidedGrants.add(target.id);
            this.logGrant(to, target.id, "handoff", scope);
          }
        }
        // Publish the committed opening only after deciding the live grant.
        if (move.opening) this.deps.refreshOpening?.(next.conversationId);
        this.postNativeMcpNotice(target, source.settings.execution.agent);
      },
    };
  }

  /**
   * The operator is turning this session's control off with the existing toggle, and the route
   * calls this before the live grant goes. When the session is a resident run's, forget the run's
   * grant first, so no later failure can leave a record a restart would give back.
   */
  sessionControlRevoked(sessionId: string): void {
    const session = this.deps.registry.getSession(sessionId);
    const taskId = session?.task?.id ?? this.deps.registry.taskForSession(sessionId, session?.cwd ?? null)?.id;
    if (!taskId) return;
    const stored = residentRunForTask(taskId);
    if (!stored) return;
    revokeMove(stored.run.id);
    this.dropGrantWatch(stored.run.id);
    clearResidentRunControl(stored.run.id);
  }
}
