import { join } from "node:path";
import { AUTOMATIC_WORKTREE_CLEANUP_FLAG_ID } from "@shared/feature-flag-registry.ts";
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
import { getWorktreesConfig } from "./config.ts";
import { WorktreeHolding } from "./holding.ts";
import { inspectWorktreeOccupancy } from "./occupancy.ts";
import { automaticRegisteredLeftover } from "./registered-leftover.ts";
import { measureLeftoverBytes } from "./leftovers.ts";
import type { WorktreeManager } from "./manager.ts";
import type { WorktreeOperationsService } from "./operations.ts";

/** The holding area: beside the checkouts it holds, on the state directory's volume. */
export const WORKTREE_HOLDING_DIR = join(STATE_DIR, "worktree-holding");

/** The daemon's sweep, built from the owners each class already has. */
export function createDaemonWorktreeSweep(input: {
  registry: Pick<Registry, "listTasks" | "sessionList" | "emitWorktreesChanged">;
  worktrees: Pick<WorktreeManager, "store">;
  operations: Pick<WorktreeOperationsService, "leftoverInventoryForSweep" | "automaticLeftover" | "exclusive">;
  tasks: Pick<TaskManager, "departedSessionBlocker" | "settleDepartedTask">;
  notice: (notice: { title: string; body: string }) => void;
  now?: () => number;
  holdingRoot?: string;
}): WorktreeSweep {
  const now = input.now ?? Date.now;
  return new WorktreeSweep({
    enabled: () => featureEnabled(AUTOMATIC_WORKTREE_CLEANUP_FLAG_ID),
    config: () => getWorktreesConfig().automaticCleanup,
    now,
    facts: () => {
      const slots = input.worktrees.store.slots();
      const tasks = new Map<string, Task>(input.registry.listTasks().map((task) => [task.id, task]));
      // The registry's map is bounded. A slot's owner missing from it is read from SQLite, so
      // "its owning task no longer exists" is said only of a task that really is gone.
      for (const slot of slots) {
        const key = slot.activeOwnerKind === "task" ? slot.activeOwnerKey : null;
        const id = key ? key.slice(0, key.lastIndexOf(":")) : null;
        if (id && !tasks.has(id)) {
          const durable = getTask(id);
          if (durable) tasks.set(id, durable);
        }
      }
      return {
        tasks: [...tasks.values()],
        retention: listTaskWorktreeRetention(),
        slots,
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
    runRegistered: (entry, hold) => input.operations.exclusive(() => automaticRegisteredLeftover({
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
    measure: measureLeftoverBytes,
    readState: () => readSweepState(getAppConfig(APP_CONFIG_ENTRIES.worktreeSweep)),
    writeState: (state) => setAppConfig(APP_CONFIG_ENTRIES.worktreeSweep, state),
    notice: input.notice,
    // Tagged, so the retention nudger does not answer a sweep's own summary with another sweep.
    changed: () => input.registry.emitWorktreesChanged("automatic_cleanup"),
  });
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
