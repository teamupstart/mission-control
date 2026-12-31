import { z } from "zod";
import {
  CleanupTargetResult, type CleanupReason, type ForceLoss, type RecoveryIssue, type WorktreeCleanupTargetKind,
} from "@shared/worktree-automatic-cleanup.ts";
import { unresolvedCleanup } from "./cleanup-receipts.ts";
import { hibernatedTaskOwningAny } from "../hibernation/worktree-guard.ts";

// Providers report what they observed. Only the coordinator can set the
// receipt outcome, target identity and recovery location.
const IncompleteRemoval = z.strictObject({
  presence: CleanupTargetResult.shape.presence,
  reason: CleanupTargetResult.shape.reason.extract(["filesRemain", "slotRemains", "manifestRemains", "recordsRemain"]),
});

export type ForceRemovalResult = "removed" | "changed" | "registration-remains" | "uncertain"
  | z.infer<typeof IncompleteRemoval>;

/** A provider owns its pins and must verify custody, loss inventory and its
 * domain reservations through removal. No pathname fallback is permitted.
 * inspect is read-only. remove must check live() at the point of commitment. */
export interface ForcePin extends Disposable {
  loss: ForceLoss;
  fingerprint: string;
  stagingPath: string;
  inspect(): Promise<string | null>;
  remove(live: () => boolean): Promise<ForceRemovalResult>;
}

export interface ForceOwner {
  supports(issue: RecoveryIssue): boolean;
  pin(issue: RecoveryIssue): ForcePin | CleanupReason;
}

export type ForceOwners = Partial<Record<WorktreeCleanupTargetKind, ForceOwner>>;

// No shipped shared-directory provider excludes another writer through
// unlink, even after exclusive staging. See the native force custody probe.
// This registry is server-only. Flags and request data cannot enroll an owner.
export const forceOwners: ForceOwners = Object.freeze({});

const unsupported = {
  "task-checkout": "position",
  "pool-slot": "lease",
  leftover: "custody",
  "registered-leftover": "registration",
  "unknown-repository": "provenance",
  "holding-entry": "holding",
} as const satisfies Record<WorktreeCleanupTargetKind, CleanupReason>;

export function forceBlocker(issue: RecoveryIssue, owners: ForceOwners, exceptRequest?: string): CleanupReason | null {
  const c = issue.recovery;
  if (c.actionability === "locked" || issue.ownership.kind === "task" &&
      (!issue.ownership.terminal || issue.ownership.active || issue.ownership.sessionId)) return "locked";
  if (hibernatedTaskOwningAny({
    taskId: issue.ownership.kind === "task" ? issue.ownership.taskId : null,
    paths: [issue.path],
  })) return "locked";
  if (c.blocker === "archive" || c.actionability === "recover") return "archive";
  if (c.presence.startsWith("missing") || c.actionability === "repair") return "missing";
  if (c.blocker === "occupancy") return "occupied";
  if (!issue.path || !c.physical || c.presence === "unknown") {
    if (issue.targetKind === "holding-entry") return "holding";
    if (issue.targetKind === "unknown-repository") return "provenance";
    return "inspection";
  }
  if (unresolvedCleanup(issue.path, exceptRequest)) return "uncertain";
  if (issue.targetKind === "holding-entry" && !c.holdingState) return "holding";
  if (issue.targetKind === "registered-leftover" &&
      (!issue.repoRoot || !c.repository || c.presence !== "registered")) return "registration";
  if (issue.targetKind === "leftover" &&
      (issue.ownership.kind !== "unowned" || c.presence !== "unregistered")) return "inspection";
  return owners[issue.targetKind]?.supports(issue) ? null : unsupported[issue.targetKind];
}

export async function removeReviewed(
  target: CleanupTargetResult, pin: ForcePin, fingerprint: string, live: () => boolean,
  journal: (row: CleanupTargetResult) => void,
): Promise<CleanupTargetResult> {
  const skip = { ...target, outcome: "skipped", reason: "changed", presence: "unknown" } as const;
  if (await pin.inspect() !== fingerprint || !live()) return skip;
  const running = { ...target, outcome: "running", stagingPath: pin.stagingPath } as const;
  journal(running);
  const uncertain = { ...running, outcome: "uncertain", presence: "unknown", reason: "uncertain" } as const;
  try {
    const result = await pin.remove(live);
    switch (result) {
      case "changed": return skip;
      // Keep the existing receipt code for a verified stale registration.
      case "registration-remains": return { ...uncertain, presence: "missing-registered", reason: "partial" };
      case "removed": return { ...target, outcome: "removed", presence: "missing", reason: "permanent" };
      case "uncertain": return uncertain;
      default: return { ...uncertain, ...IncompleteRemoval.parse(result) };
    }
  } catch {
    return uncertain;
  }
}
