import { cleanupOwned } from "./cleanup-receipts.ts";
import { join } from "node:path";
import { canHoldMissingSource, observeCaptureSource } from "./cleanup-cases.ts";
import { ArchiveCaptureStore, captureSourceRepos, type ArchiveCaptureJob } from "../archives/capture-store.ts";
import { cleanupDismissals, cleanupSnoozed, readCleanupProjection, writeCleanupProjection } from "./cleanup-projection.ts";
import {
  AUTOMATIC_WORKTREE_CLEANUP_FLAG_ID,
  WORKTREE_CLEANUP_RECOVERY_FLAG_ID,
  WORKTREE_EVIDENCE_CLEANUP_FLAG_ID,
} from "@shared/feature-flag-registry.ts";
import { APP_CONFIG_ENTRIES } from "@shared/app-config-entries.ts";
import { readSweepState, sweepDay } from "@shared/worktree-automatic-cleanup.ts";
import type { Task } from "@shared/types.ts";
import type { SettingsValue } from "@shared/settings-mcp.ts";
import { CHECK_WORKTREES_DIR, STATE_DIR, WORKTREES_DIR } from "../config.ts";
import { isolatedGitEnvironment } from "../git/worktree-tree.ts";
import type { TaskManager } from "../tasks.ts";
import { run } from "../util/exec.ts";
import { getAppConfig, getTask, listTaskWorktreeRetention, setAppConfig } from "../db.ts";
import { featureEnabled } from "../feature-flags/index.ts";
import type { Registry } from "../registry.ts";
import { REPORT_ONLY_ELIGIBLE } from "../task-worktree-retention.ts";
import { removeTree } from "../util/remove-tree.ts";
import { unref } from "../util/timers.ts";
import { WorktreeSweep } from "./automatic-cleanup.ts";
import { normalizePrState, prNumberFromUrl, slotOwnerTaskId } from "./cleanup-attention.ts";
import { getWorktreesConfig } from "./config.ts";
import { WorktreeHolding } from "./holding.ts";
import { IgnoredEvidenceStore } from "./ignored-evidence-store.ts";
import { inspectWorktreeOccupancy } from "./occupancy.ts";
import { automaticRegisteredLeftover } from "./registered-leftover.ts";
import { measureLeftoverBytes } from "./leftovers.ts";
import type { WorktreeManager } from "./manager.ts";
import type { WorktreeOperationsService } from "./operations.ts";

/** The holding area: beside the checkouts it holds, on the state directory's volume. */
export const WORKTREE_HOLDING_DIR = join(STATE_DIR, "worktree-holding");
/** Retained ignored files from disposable Git worktree removal. */
export const WORKTREE_IGNORED_EVIDENCE_DIR = join(STATE_DIR, "worktree-ignored-evidence");

/** Startup and retention can reach capture before the first attention projection. */
export async function missingCaptureSource(job: ArchiveCaptureJob, worktrees: WorktreeManager) {
  const enabled = () => featureEnabled(AUTOMATIC_WORKTREE_CLEANUP_FLAG_ID) && featureEnabled(WORKTREE_CLEANUP_RECOVERY_FLAG_ID);
  if (!enabled() || !job.taskId) return false;
  const task = getTask(job.taskId);
  if (!task) return false;
  for (const source of captureSourceRepos(job)) {
    if (!source.root) continue;
    const observation = await observeCaptureSource(task, source.root);
    if (!observation) continue;
    const slot = worktrees.store.slotByPath(source.root);
    const pool = slot && worktrees.store.poolForSlot(slot.id);
    if (canHoldMissingSource(job, task, source.root, observation, slot, pool)) return enabled();
  }
  return false;
}

/** The daemon's sweep, built from the owners each class already has. */
export function createDaemonWorktreeSweep(input: {
  registry: Pick<Registry, "listTasks" | "sessionList" | "emitWorktreesChanged" | "getSession" | "emitWorktreeCleanupChanged"> & Partial<Pick<Registry, "emitAttentionDismissalsChanged">>;
  worktrees: Pick<WorktreeManager, "store">;
  operations: Pick<WorktreeOperationsService, "leftoverInventoryForSweep" | "automaticLeftover" | "exclusive">;
  tasks: Pick<TaskManager, "departedSessionBlocker" | "settleDepartedTask">;
  now?: () => number;
  holdingRoot?: string;
  ignoredEvidenceRoot?: string;
}): WorktreeSweep {
  const now = input.now ?? Date.now;
  return new WorktreeSweep({
    recovery: () => featureEnabled(WORKTREE_CLEANUP_RECOVERY_FLAG_ID),
    readProjection: readCleanupProjection,
    saveProjection: writeCleanupProjection,
    dismissals: cleanupDismissals,
    snoozed: cleanupSnoozed,
    dismissalsChanged: () => input.registry.emitAttentionDismissalsChanged?.(),
    holdCapture: job => {
      const store = new ArchiveCaptureStore();
      store.holdUnavailable(job);
      const current = store.get(job.operationKey);
      return current?.sourceUnavailable ? current : null;
    },
    captures: () => new ArchiveCaptureStore().unfinished().filter(job => job.kind === "scout"),
    enabled: () => featureEnabled(AUTOMATIC_WORKTREE_CLEANUP_FLAG_ID),
    config: () => getWorktreesConfig().automaticCleanup,
    now,
    facts: () => {
      const slots = input.worktrees.store.slots();
      const retention = listTaskWorktreeRetention();
      const tasks = new Map<string, Task>(input.registry.listTasks().map((task) => [task.id, task]));
      // The registry's map is bounded. A slot's owner missing from it is read from SQLite, so
      // "its owning task no longer exists" is said only of a task that really is gone. A task
      // retention tracks is read the same way, so the operator's record of it names it.
      const owners = [
        ...slots.map(slotOwnerTaskId),
        ...retention.map((row) => row.taskId),
      ];
      for (const id of owners) {
        if (id && !tasks.has(id)) {
          const durable = getTask(id);
          if (durable) tasks.set(id, durable);
        }
      }
      return {
        tasks: [...tasks.values()],
        retention,
        slots,
        pools: input.worktrees.store.pools(),
        liveSessions: input.registry.sessionList()
          .filter((session) => session.state !== "exited")
          .map((session) => ({ id: session.id, cwd: session.cwd })),
        reportOnlyEligible: REPORT_ONLY_ELIGIBLE,
      };
    },
    checkRoot: CHECK_WORKTREES_DIR,
    departedBlocker: (taskId) => input.tasks.departedSessionBlocker(taskId),
    settleDeparted: (taskId) => input.tasks.settleDepartedTask(taskId),
    exclusive: (work) => input.operations.exclusive(work),
    schedule: (work, ms) => {
      const timer = unref(setTimeout(work, ms));
      return () => clearTimeout(timer);
    },
    setAsideRoots: [WORKTREES_DIR, CHECK_WORKTREES_DIR],
    leftovers: () => input.operations.leftoverInventoryForSweep(),
    runLeftover: (request, disposal, beforeRemove) => input.operations.automaticLeftover(request, disposal, beforeRemove),
    runRegistered: (entry, hold) => input.operations.exclusive(async () => cleanupOwned([entry.path])
      ? { kind: "skipped", reasons: ["Inbox cleanup is pending"], targets: [], inconclusive: true }
      : automaticRegisteredLeftover({
      entry, hold,
      inventory: () => input.operations.leftoverInventoryForSweep(),
      deps: {
        occupancy: (paths) => inspectWorktreeOccupancy(paths),
        now,
        git: async (cwd, args) => {
          const result = await run("git", ["-C", cwd, ...args], { env: isolatedGitEnvironment(), timeoutMs: 60_000, maxBuffer: 4 * 1024 * 1024 });
          const ok = result.code === 0 && !result.outcomeUnknown && !result.overflowed;
          return { ok, stdout: result.stdout, detail: ok ? "" : result.stderr.trim() || "exit " + String(result.code) };
        },
      },
    })),
    holding: new WorktreeHolding({
      root: input.holdingRoot ?? WORKTREE_HOLDING_DIR, now, remove: (path) => removeTree(path), measure: measureLeftoverBytes,
      git: async (repoRoot, args) => {
        const result = await run("git", ["-C", repoRoot, ...args], { env: isolatedGitEnvironment(), timeoutMs: 120_000 });
        const ok = result.code === 0 && !result.outcomeUnknown && !result.overflowed;
        return { ok, detail: ok ? "" : result.stderr.trim() || `exit ${result.code}` };
      },
    }),
    evidenceCleanupEnabled: () => featureEnabled(WORKTREE_EVIDENCE_CLEANUP_FLAG_ID),
    ignoredEvidence: new IgnoredEvidenceStore({
      root: input.ignoredEvidenceRoot ?? WORKTREE_IGNORED_EVIDENCE_DIR,
      now,
      remove: (path) => removeTree(path),
      measure: measureLeftoverBytes,
      cacheTtlMs: 5 * 60_000,
    }),
    measure: measureLeftoverBytes,
    readState: () => readSweepState(getAppConfig(APP_CONFIG_ENTRIES.worktreeSweep)),
    writeState: (state) => setAppConfig(APP_CONFIG_ENTRIES.worktreeSweep, state),
    // Tagged, so the retention nudger does not answer a sweep's own summary with another sweep.
    changed: () => input.registry.emitWorktreesChanged("automatic_cleanup"),
    // The task row does not carry its primary pull request; its session does.
    taskPr: (task) => {
      const session = task.sessionId ? input.registry.getSession(task.sessionId) : undefined;
      return session?.prUrl
        ? { prUrl: session.prUrl, prNumber: session.prNumber ?? prNumberFromUrl(session.prUrl), prState: normalizePrState(session.prState) }
        : null;
    },
    attentionChanged: (state) => input.registry.emitWorktreeCleanupChanged(state),
  });
}

/** How long a burst of task and worktree changes is gathered before one re-validation. */
export const CLEANUP_ATTENTION_REVALIDATE_DELAY_MS = 2_000;

/**
 * Keep what automatic worktree cleanup flagged for the operator truthful between sweeps: a
 * worktree change made anywhere but the sweep itself (Settings > Worktrees, a task's own
 * cleanup, retention), and any task change or removal, schedules one cheap re-validation.
 * A change of feature flags re-announces the state, so turning the flag off empties every
 * open dashboard's copy and turning it on fills it. Returns the unsubscriber.
 */
export function subscribeCleanupAttention(
  registry: Pick<Registry, "subscribe" | "emitWorktreeCleanupChanged">,
  sweep: Pick<WorktreeSweep, "revalidateAttention" | "attentionState"> &
    Partial<Pick<WorktreeSweep, "refreshCapability" | "recoveryEnabled" | "refreshDismissals">>,
  options: { delayMs?: number; schedule?: (run: () => void, ms: number) => () => void } = {},
): () => void {
  const delay = options.delayMs ?? CLEANUP_ATTENTION_REVALIDATE_DELAY_MS;
  const schedule = options.schedule ?? ((run, ms) => {
    const timer = unref(setTimeout(run, ms));
    return () => clearTimeout(timer);
  });
  let cancel: (() => void) | null = null;
  let active = sweep.recoveryEnabled?.();
  let enabled = featureEnabled(AUTOMATIC_WORKTREE_CLEANUP_FLAG_ID);
  const unsubscribe = registry.subscribe((event) => {
    if (event.type === "feature_flags") {
      const next = sweep.recoveryEnabled?.();
      const gate = featureEnabled(AUTOMATIC_WORKTREE_CLEANUP_FLAG_ID);
      if (!sweep.refreshCapability) registry.emitWorktreeCleanupChanged(sweep.attentionState());
      else if (active !== next || enabled !== gate) {
        active = next;
        enabled = gate;
        sweep.refreshCapability().catch(error => console.error("[worktrees] cleanup refresh failed", error));
      }
      return;
    }
    if (event.type === "attention_dismissals_changed") {
      sweep.refreshDismissals?.();
      return;
    }
    const relevant = (event.type === "worktrees_changed" && event.source !== "automatic_cleanup") ||
      event.type === "task_upsert" || event.type === "task_remove";
    // Nothing flagged means nothing to re-validate: the common case costs one array read.
    if (!relevant || cancel || (!active && sweep.attentionState().issues.length === 0)) return;
    cancel = schedule(() => {
      cancel = null;
      sweep.revalidateAttention().catch((error) => console.error("[worktrees] cleanup attention re-validation failed:", error));
    }, delay);
  });
  return () => {
    unsubscribe();
    cancel?.();
    cancel = null;
  };
}

/**
 * The daily summary, read over the settings MCP as `worktrees.automaticCleanup.summary`: the
 * last sweep and the last 24 hours, bounded and path-free. Read-only: it is a report, and the
 * mode and holding period are the settings that change what the sweep does.
 */
export function automaticCleanupSummary(now = Date.now()): SettingsValue {
  const { mode, holdDays, pauseRetention } = getWorktreesConfig().automaticCleanup;
  const state = readSweepState(getAppConfig(APP_CONFIG_ENTRIES.worktreeSweep));
  const last = state.runs.at(-1) ?? null;
  return {
    mode,
    holdDays,
    pauseRetention,
    last24Hours: sweepDay(state.recent, now),
    lastSweep: last && {
      finishedAt: new Date(last.finishedAt).toISOString(),
      trigger: last.trigger,
      mode: last.mode,
      reclaimed: last.reclaimed,
      purged: last.purged,
      quarantined: last.quarantined,
      skipped: last.skipped.slice(0, 8).map(({ class: cls, reason, count, needsOperator }) =>
        ({ class: cls, reason: reason.slice(0, 160), count, needsOperator })),
      errors: last.errors.slice(0, 4),
    },
  };
}
