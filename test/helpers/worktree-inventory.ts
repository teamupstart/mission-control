import type {
  NativeWorktreeSlotView, WorktreeActionPreview, WorktreeActionRequest, WorktreeInventory, WorktreeOperationView,
  WorktreeRepositoryView,
} from "../../src/shared/worktrees.ts";
import type { WorktreesState } from "../../src/web/useWorktrees.ts";

/** One worktree as the inventory reports it: unused, clean and merged unless told otherwise. */
export function slotFixture(ordinal: number, over: Partial<NativeWorktreeSlotView> = {}): NativeWorktreeSlotView {
  const poolId = over.poolId ?? "pool-web";
  return {
    id: `${poolId}-${ordinal}`, poolId, provider: "mission", ordinal, state: "available", version: 1,
    path: `/state/pools/${poolId}/${ordinal}/checkout`, owner: null, leaseAgeMs: null, head: "ab12cd34e".padEnd(40, "0"),
    defaultRelation: "merged", dirty: false, processes: { state: "known", count: 0, reason: null }, diskBytes: null,
    quarantineReason: null, quarantinedAt: null, quarantineRecoverable: null, diagnostic: null, orphaned: false,
    dependencies: null, actions: ["destroy"], ...over,
  };
}

export function heldSlotFixture(ordinal: number, label: string, over: Partial<NativeWorktreeSlotView> = {}): NativeWorktreeSlotView {
  return slotFixture(ordinal, {
    state: "leased", owner: { kind: "task", key: `task-${ordinal}:0`, label }, leaseAgeMs: 2 * 3_600_000,
    actions: ["return", "destroy"], ...over,
  });
}

export function quarantinedSlotFixture(ordinal: number, over: Partial<NativeWorktreeSlotView> = {}): NativeWorktreeSlotView {
  return slotFixture(ordinal, {
    state: "quarantined", quarantineReason: "Process occupancy could not be read.", quarantinedAt: 1,
    quarantineRecoverable: false, actions: ["destroy", "recover"], ...over,
  });
}

/** A repository whose counts follow from its worktrees, the way the daemon computes them. */
export function repositoryFixture(name: string, slots: NativeWorktreeSlotView[], maxSlots = 16, over: Partial<WorktreeRepositoryView> = {}): WorktreeRepositoryView {
  const count = (state: string) => slots.filter((slot) => slot.state === state).length;
  const quarantined = count("quarantined");
  return {
    id: `pool-${name}`, name, root: `/Users/dev/workspace/${name}`, commonDirectory: `/Users/dev/workspace/${name}/.git`,
    poolPath: `/state/pools/${name}`, policy: { enabled: true, maxSlots, setupArgv: null, claim: null }, claimVariables: [],
    counts: {
      total: slots.length, leased: count("leased"), available: count("available"), quarantined,
      overCapacity: Math.max(0, slots.length - quarantined - maxSlots),
    },
    diskBytes: null, lastReconciledAt: 1, reconciliationError: null, status: "ready", slots, ...over,
  };
}

export function inventoryFixture(repositories: WorktreeRepositoryView[], over: Partial<WorktreeInventory> = {}): WorktreeInventory {
  return {
    config: {
      taskRetentionDays: 7, recoveryDiffRetentionDays: 14, enabled: true, maxSlots: 16, repositories: {},
      automaticCleanup: { mode: "on", holdDays: 3, pauseRetention: false },
    },
    observedAt: 1, revision: "a".repeat(64), repositories, operations: [],
    legacy: {
      capability: { kind: "missing", version: null, diagnostic: null },
      totals: { ownedExact: 0, identityUnverifiable: 0, foreign: 0, unreadable: 0 }, items: [],
    },
    ...over,
  };
}

/** A preview of `request` that covers exactly `slots`. */
export function previewFixture(request: WorktreeActionRequest, slots: NativeWorktreeSlotView[], over: Partial<WorktreeActionPreview> = {}): WorktreeActionPreview {
  return {
    token: "token", request, inventoryRevision: "a".repeat(64), expiresAt: 1, risks: [], requiredAcknowledgements: [],
    allowed: true, blockers: [], consequences: [],
    affected: slots.map((slot) => ({
      provider: "mission" as const, id: slot.id, path: slot.path, owner: slot.owner, version: slot.version,
      safetyRevision: "r", diskBytes: slot.diskBytes,
    })),
    ...over,
  };
}

export function operationFixture(request: WorktreeActionRequest, slots: NativeWorktreeSlotView[], over: Partial<WorktreeOperationView> = {}): WorktreeOperationView {
  return {
    id: "op-1", request, state: "queued", error: null, changed: false, completed: [], queuedAt: 1, finishedAt: null,
    targets: slots.map((slot) => ({ provider: "mission" as const, id: slot.id, path: slot.path })),
    removals: slots.map((slot) => ({ id: slot.id, path: slot.path })),
    ...over,
  };
}

export function worktreesStateFixture(inventory: WorktreeInventory | null, over: Partial<WorktreesState> = {}): WorktreesState {
  return {
    inventory, loading: false, error: null, preview: null, previewError: null, previewChanged: false, busy: false, operations: [],
    refresh: async () => {}, updateConfig: async () => ({ ok: true as const }), requestPreview: async () => {},
    executePreview: async () => true, discardPreview: () => {}, dismissOperation: async () => {}, ...over,
  };
}
