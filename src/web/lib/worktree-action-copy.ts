import type {
  NativeWorktreeSlotView,
  WorktreeActionAffected,
  WorktreeActionPreview,
  WorktreeActionRequest,
  WorktreeActionRisk,
  WorktreeInventory,
  WorktreeOperationView,
  WorktreeRepositoryView,
} from "@shared/worktrees.ts";
import { heldByFinishedTask, stopsRunningTask } from "./worktree-view.ts";

/**
 * The split view's words for a server preview: what goes, what stays and what stops. The words
 * come from the preview's own fixed set, so a dialog never names a worktree the server did not.
 * The server's exact statements stay readable in the dialog's Technical details.
 */
export interface WorktreeActionCopy {
  title: string;
  facts: Array<{ term: string; text: string }>;
  /** Work this stops, which is said on its own line. */
  warning: string | null;
  confirm: string;
  /** Whether confirming removes something. */
  danger: boolean;
}

export interface LocatedWorktree {
  slot: NativeWorktreeSlotView;
  repo: WorktreeRepositoryView;
}

/** Every listed worktree by id, so a preview's paths can be named by repository and number. */
export function locateWorktrees(inventory: WorktreeInventory | null): ReadonlyMap<string, LocatedWorktree> {
  return new Map(inventory?.repositories.flatMap((repo) => repo.slots.map((slot) => [slot.id, { slot, repo }] as const)) ?? []);
}

export function counted(count: number, noun: string, many = `${noun}s`): string {
  return `${count} ${count === 1 ? noun : many}`;
}

type ById = ReadonlyMap<string, LocatedWorktree>;

function removedIds(request: WorktreeActionRequest, preview: WorktreeActionPreview, byId: ById): Set<string> {
  if (request.action === "destroy") {
    const target = request.target;
    if (target.kind === "slot") return new Set([target.slotId]);
    if (target.kind === "slots") return new Set(target.slotIds);
    return new Set(preview.affected.filter((item) => byId.get(item.id)?.repo.id === target.poolId).map((item) => item.id));
  }
  return new Set(preview.affected.map((item) => item.id));
}

/**
 * The affected entries whose whole folder goes. A task's other worktrees are only freed, and
 * clearing dependencies keeps the folder, so neither counts towards the space a delete frees.
 */
export function deletedIds(preview: WorktreeActionPreview, byId: ById): Set<string> {
  switch (preview.request.action) {
    case "destroy": case "prune": case "trimIdle": case "removeLeftovers": case "removeEmptyOrdinals":
      return removedIds(preview.request, preview, byId);
    default: return new Set();
  }
}

/**
 * Who holds an affected worktree. The preview says, because the inventory can be older than it.
 * Only the inventory knows that a task has finished, so that is added when both name one holder.
 */
function holderOf(item: WorktreeActionAffected | undefined, byId: ById): Pick<NativeWorktreeSlotView, "owner"> {
  if (!item?.owner) return { owner: null };
  const listed = byId.get(item.id)?.slot.owner;
  return { owner: listed?.key === item.owner.key ? { ...listed, ...item.owner } : item.owner };
}

/** "in web", "in 3 repositories", or nothing when no worktree could be located. */
function place(ids: Iterable<string>, byId: ById): string {
  const repos = new Map([...ids].flatMap((id) => {
    const found = byId.get(id);
    return found ? [[found.repo.id, found.repo.name] as const] : [];
  }));
  if (repos.size === 0) return "";
  return repos.size === 1 ? ` in ${[...repos.values()][0]}` : ` in ${repos.size} repositories`;
}

function stopWarning(preview: WorktreeActionPreview, byId: ById): string | null {
  const tasks = new Set<string>();
  const checks = new Set<string>();
  for (const item of preview.affected) {
    const holder = holderOf(item, byId);
    // A task's key names one of its repositories (`<task>:<position>`), and it stops once.
    if (stopsRunningTask(holder)) tasks.add(holder.owner!.key.replace(/:\d+$/, ""));
    if (holder.owner?.kind === "check") checks.add(holder.owner.key);
  }
  const parts = [
    ...(tasks.size ? [counted(tasks.size, "task")] : []),
    ...(checks.size ? [counted(checks.size, "check")] : []),
  ];
  return parts.length ? `${parts.join(" and ")} will stop.` : null;
}

function destroyCopy(preview: WorktreeActionPreview, byId: ById): WorktreeActionCopy {
  const request = preview.request as Extract<WorktreeActionRequest, { action: "destroy" }>;
  const ids = removedIds(request, preview, byId);
  const count = ids.size;
  const one = count === 1 ? byId.get([...ids][0]!) : undefined;
  const title = request.target.kind === "pool"
    ? `Delete all ${counted(count, "worktree")}${place(ids, byId)}?`
    : one ? `Delete worktree #${one.slot.ordinal} in ${one.repo.name}?`
      : `Delete ${counted(count, "worktree")}${place(ids, byId)}?`;
  const others = preview.affected.filter((item) => !ids.has(item.id)).length;
  const ownedByTask = preview.affected.some((item) => item.owner?.kind === "task");
  return {
    title,
    facts: [
      { term: "Deleted", text: `${count === 1 ? "This folder" : `${count} folders`} and everything in ${count === 1 ? "it" : "them"}, including installed dependencies.` },
      ...(others > 0 ? [{ term: "Also freed", text: `${counted(others, "other worktree")} used by the same ${others === 1 ? "task" : "tasks"}.` }] : []),
      { term: "Kept", text: ownedByTask
        ? "Your main checkout and every worktree not listed here. Task work is archived first."
        : "Your branches, your main checkout and every worktree not listed here." },
    ],
    warning: stopWarning(preview, byId),
    confirm: `Delete ${count === 1 ? "worktree" : counted(count, "worktree")}`,
    danger: true,
  };
}

function pruneCopy(preview: WorktreeActionPreview, byId: ById, inventory: WorktreeInventory | null): WorktreeActionCopy {
  const request = preview.request as Extract<WorktreeActionRequest, { action: "prune" }>;
  const repo = inventory?.repositories.find((entry) => entry.id === request.poolId);
  const where = repo ? ` in ${repo.name}` : place(preview.affected.map((item) => item.id), byId);
  const count = preview.affected.length;
  const over = repo?.counts.overCapacity ?? 0;
  const after = repo ? repo.counts.total - repo.counts.quarantined - count : 0;
  const limit = repo?.policy.maxSlots ?? 0;
  const trims = request.mode === "rightSize" && repo;
  if (count === 0) {
    return {
      title: `Nothing to delete${where}`,
      facts: [{ term: "Why", text: trims
        ? "None of the extra worktrees is unused and safe to delete right now."
        : "No unused worktree is safe to delete right now." }],
      warning: null, confirm: "Delete", danger: true,
    };
  }
  return {
    title: trims && count >= over
      ? `Delete ${counted(count, "worktree")} to get ${repo.name} under its limit?`
      : `Delete ${counted(count, "unused worktree")}${where}?`,
    facts: [
      { term: "Deleted", text: `${counted(count, "folder")} and what is installed in ${count === 1 ? "it" : "them"}. Nothing in ${count === 1 ? "it" : "them"} is unsaved or unmerged.` },
      { term: "Kept", text: "Your branches and commits, your main checkout, and every worktree in use or with work in it." },
      ...(trims ? [{ term: "After", text: after > limit
        ? `${after} left, still ${after - limit} over the limit of ${limit}. The others are not safe to delete.`
        : `${after} left, within the limit of ${limit}.` }] : []),
    ],
    warning: null,
    confirm: `Delete ${counted(count, "worktree")}`,
    danger: true,
  };
}

function returnCopy(preview: WorktreeActionPreview, byId: ById): WorktreeActionCopy {
  const request = preview.request as Extract<WorktreeActionRequest, { action: "return" }>;
  const found = byId.get(request.slotId);
  const slot = found?.slot;
  const holder = holderOf(preview.affected.find((item) => item.id === request.slotId), byId);
  const owner = holder.owner?.kind ?? null;
  const where = found ? ` #${found.slot.ordinal} in ${found.repo.name}` : "";
  const others = preview.affected.filter((item) => item.id !== request.slotId).length;
  const title = owner === "task" && !heldByFinishedTask(holder) ? `Stop this task and free worktree${where}?`
    : owner === "check" ? `Stop this check and free worktree${where}?`
      : owner === "manual" ? `Release worktree${where}?`
        : `Free worktree${where}?`;
  const confirm = title.startsWith("Stop") ? `Stop ${owner} and free` : owner === "manual" ? "Release worktree" : "Free worktree";
  // An ordinary return resets the folder for the next task. One Mission Control is holding back
  // is only released, and what happens to it is said in the server's own words.
  const ordinary = (slot?.state === "leased" || (slot?.state === "available" && owner !== null)) && !slot.orphaned;
  return {
    title,
    facts: ordinary ? [
      { term: "Cleared", text: owner === "task"
        ? "Files in this worktree that are not on a branch. The task's work is archived first."
        : "Files in this worktree that are not on a branch." },
      ...(others > 0 ? [{ term: "Also freed", text: `${counted(others, "other worktree")} used by the same task.` }] : []),
      { term: "Kept", text: "The folder, cleaned and ready for the next task." },
    ] : [],
    warning: stopWarning(preview, byId),
    confirm,
    danger: true,
  };
}

/** What the split view says about one preview. */
export function worktreeActionCopy(preview: WorktreeActionPreview, inventory: WorktreeInventory | null): WorktreeActionCopy {
  const byId = locateWorktrees(inventory);
  const request = preview.request;
  const quiet = { warning: null, danger: false };
  const poolName = (poolId: string) => inventory?.repositories.find((entry) => entry.id === poolId)?.name ?? "this repository";
  const slotName = (slotId: string) => {
    const found = byId.get(slotId);
    return found ? `worktree #${found.slot.ordinal} in ${found.repo.name}` : "this worktree";
  };
  switch (request.action) {
    case "destroy": return destroyCopy(preview, byId);
    case "prune": return pruneCopy(preview, byId, inventory);
    case "return": return returnCopy(preview, byId);
    case "recover": return {
      ...quiet, title: `Reuse ${slotName(request.slotId)}?`, confirm: "Reuse worktree",
      facts: [
        { term: "Changes", text: "If every check below passes, the next task can use it again." },
        { term: "Kept", text: "Every file in it, and what is installed. Nothing is deleted." },
      ],
    };
    case "rebuildLayer": return {
      warning: null, danger: true, title: `Reinstall dependencies in ${slotName(request.slotId)}?`, confirm: "Clear dependencies",
      facts: [
        { term: "Deleted", text: "Installed dependencies and other setup files. The next task that uses it runs setup again." },
        { term: "Kept", text: "The worktree, and the paths you chose to keep between tasks." },
      ],
    };
    case "reconcile": return {
      ...quiet, title: `Recheck ${poolName(request.poolId)}?`, confirm: "Recheck",
      facts: [
        { term: "Changes", text: "Compares this list with what is on disk and corrects each status." },
        { term: "Kept", text: "Everything. No file or worktree is deleted." },
      ],
    };
    case "removeEmptyOrdinals": return {
      warning: null, danger: true, confirm: "Remove folders",
      title: `Remove ${counted(preview.affected.length, "empty folder")} in ${poolName(request.poolId)}?`,
      facts: [
        { term: "Deleted", text: "Folders with nothing in them, left behind by deleted worktrees." },
        { term: "Kept", text: "Every worktree. A folder that has gained a file is left alone." },
      ],
    };
    case "removeLeftovers": return {
      warning: null, danger: true,
      title: `Delete ${counted(request.entries.length, "leftover folder")}?`,
      confirm: `Delete ${counted(request.entries.length, "folder")}`,
      facts: [
        { term: "Deleted", text: request.entries.length === 1 ? "This folder, which belongs to no task or check." : "These folders, which belong to no task or check." },
        { term: "Kept", text: "Files that Git does not have are archived to the library first." },
      ],
    };
    case "pruneRegistrations": return {
      ...quiet, confirm: "Remove from list",
      title: `Remove ${counted(request.registrationIds.length, "missing worktree")} from Git's list?`,
      facts: [
        { term: "Changes", text: "Git stops listing worktrees whose folders are already gone." },
        { term: "Kept", text: "Every file, branch and commit." },
      ],
    };
    // Storage and older builds ask for these. Neither starts here, but a retry must still read well.
    case "trimIdle": return {
      warning: null, danger: true,
      title: `Delete ${counted(request.slotIds.length, "unused worktree")}?`,
      confirm: `Delete ${counted(request.slotIds.length, "worktree")}`, facts: [],
    };
    case "legacyReturn": return { warning: null, danger: true, title: "Free this worktree?", confirm: "Free worktree", facts: [] };
  }
}

/** A required acknowledgement in plain words. A risk without its own words keeps the server's. */
export function riskCopy(risk: WorktreeActionRisk): string {
  switch (risk.key) {
    case "dirty": return "Uncommitted files in these worktrees will be removed.";
    case "unlanded": return "Some commits are not merged yet. Any that no branch holds will be lost.";
    case "unverifiable": return "Git cannot read one of these folders, so unsaved work in it cannot be checked. It is deleted anyway.";
    default: return risk.label;
  }
}

const BLOCKERS: Array<[RegExp, string]> = [
  [/^No clean, merged, process-free, unreferenced slots/, "Every unused worktree still has unsaved work, unmerged commits or a program running in it."],
  [/^Known processes must exit/, "A program is still running in one of these folders. Close it, then try again."],
  [/^Process occupancy is unknown/, "Could not tell whether a program is running in one of these folders."],
  [/^Domain ownership is referenced or unknown/, "Mission Control still has a record of something using this worktree."],
  [/^Exact native pool, marker/, "Could not prove this folder is Mission Control's own, so it is left alone."],
  [/^Git cleanliness is unknown for slot (\d+)/, "Could not check worktree #$1 for uncommitted files."],
  [/^Default-branch relationship is unknown for slot (\d+)/, "Could not tell whether the commits in worktree #$1 are merged."],
  [/^A cleanup for this slot is already queued/, "Another action on this worktree is already waiting."],
  [/^The fixed pool target contains no slots/, "This repository has no worktrees to delete."],
  [/^Only an available slot holding no lease can rebuild/, "Only an unused worktree can have its dependencies cleared."],
  [/^This slot has no recorded prepared layer/, "Nothing is recorded as installed in this worktree, so there is nothing to clear."],
];

/** Why a preview cannot run, in plain words where they are known and the server's own otherwise. */
export function blockerCopy(blocker: string): string {
  for (const [pattern, words] of BLOCKERS) {
    const match = pattern.exec(blocker);
    if (match) return words.replace("$1", match[1] ?? "");
  }
  return blocker.replace(/\bslots\b/g, "worktrees").replace(/\bSlot (\d+)\b/g, "Worktree #$1").replace(/\bslot (\d+)\b/g, "worktree #$1").replace(/\bslot\b/g, "worktree");
}

const VERBS: Record<WorktreeActionRequest["action"], [present: string, noun: string]> = {
  return: ["Free", "worktree"],
  rebuildLayer: ["Clear dependencies in", "worktree"],
  prune: ["Delete", "unused worktree"],
  reconcile: ["Recheck", "worktree"],
  recover: ["Check and reuse", "worktree"],
  destroy: ["Delete", "worktree"],
  legacyReturn: ["Free", "worktree"],
  trimIdle: ["Delete", "unused worktree"],
  removeLeftovers: ["Delete", "leftover folder"],
  pruneRegistrations: ["Remove", "missing worktree"],
  removeEmptyOrdinals: ["Remove", "empty folder"],
};

/**
 * One line naming an accepted cleanup. A removal is counted by its removal set, never by every
 * path it touches: a task's other worktrees are freed with it, not deleted.
 */
export function operationCopy(operation: WorktreeOperationView, inventory: WorktreeInventory | null): string {
  const byId = locateWorktrees(inventory);
  const request = operation.request;
  const [verb, noun] = VERBS[request.action];
  if (request.action === "reconcile") {
    return `${verb} ${inventory?.repositories.find((repo) => repo.id === request.poolId)?.name ?? "a repository"}`;
  }
  const items = operation.removals.length ? operation.removals : operation.targets;
  const primary = request.action === "return" ? items.find((item) => item.id === request.slotId) ?? items[0] : items[0];
  if (!primary) return `${verb} ${noun}s`;
  if (items.length > 1 && request.action !== "return") {
    return `${verb} ${counted(items.length, noun)}${place(items.map((item) => item.id), byId)}`;
  }
  const found = byId.get(primary.id);
  return found ? `${verb} ${noun} #${found.slot.ordinal} in ${found.repo.name}` : `${verb} ${primary.path}`;
}
