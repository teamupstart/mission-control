import { createHash, randomUUID } from "node:crypto";
import { lstat, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, resolve } from "node:path";
import { taskRepoRefs } from "@shared/task-repos.ts";
import {
  parseCleanupIssueId, slotCleanupIssueId, taskCleanupIssueId,
  RecoveryIssueSchema, type CleanupCase, type RecoveryIssue, type WorktreeCleanupIssue,
} from "@shared/worktree-automatic-cleanup.ts";
import { taskResourceGeneration } from "../task-resource-generation.ts";
import type { ArchiveCaptureJob } from "../archives/capture-store.ts";
import type { SweepFacts } from "./automatic-cleanup.ts";
import {
  finishIssues, mapLimit, NO_PULL_REQUEST, slotOwnerTaskId, taskIssueDraft,
  type CleanupIssueDraft, type CleanupPreviewReader,
} from "./cleanup-attention.ts";
import { runReadOnlyWorktreeGit } from "./cleanup-preview-facts.ts";

export type CaptureObligation = Pick<ArchiveCaptureJob, "operationKey" | "taskId" | "repos" | "title" | "scope" | "status">;

function digest(...parts: unknown[]): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

async function directory(path: string) {
  const stat = await lstat(path, { bigint: true });
  if (!stat.isDirectory()) throw new Error("Not a directory");
  return digest(String(stat.dev), String(stat.ino));
}

// Git can silently search ancestors, so require the recorded checkout itself in a
// complete NUL-delimited inventory. Never infer absence from an empty/error result.
async function inventory(root: string) {
  const repository = await directory(root);
  const result = await runReadOnlyWorktreeGit(root, ["worktree", "list", "--porcelain", "-z"], { timeoutMs: 5000 });
  if (!result.ok || !result.stdout.endsWith("\0\0")) return null;
  const paths = new Set<string>();
  for (const record of result.stdout.slice(0, -2).split("\0\0")) {
    const first = record.split("\0", 1)[0]!;
    if (!first.startsWith("worktree ") || !isAbsolute(first.slice(9))) return null;
    paths.add(resolve(first.slice(9)));
  }
  if (!paths.has(await realpath(root)) || repository !== await directory(root)) return null;
  return { paths, repository };
}

type Observation = Pick<CleanupCase, "presence" | "physical" | "repository">;

async function observe(path: string, git: ReturnType<typeof inventory> | null): Promise<Observation> {
  const uncertain: Observation = { presence: "unknown", physical: null, repository: null };
  try {
    if (!path || !isAbsolute(path)) return uncertain;
    const parent = dirname(path);
    const before = await directory(parent);
    const actual = resolve(await realpath(parent), basename(path));
    const listing = await git;
    const physical = await directory(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (before !== await directory(parent)) return uncertain;
    if (!listing) return { ...uncertain, physical };
    const registered = listing.paths.has(actual);
    return {
      physical, repository: listing.repository,
      presence: physical ? registered ? "registered" : "unregistered" : registered ? "missing-registered" : "missing",
    };
  } catch {
    return uncertain;
  }
}

function family(draft: CleanupIssueDraft): CleanupCase["blocker"] {
  if (draft.targetKind === "holding-entry") return "holding";
  if (draft.targetKind === "unknown-repository") return "repository";
  if (/archive/i.test(draft.reason)) return "archive";
  if (/occup|process|in use/i.test(draft.reason)) return "occupancy";
  if (draft.risks.includes("local-changes")) return "local-work";
  if (draft.risks.includes("unpushed-commits")) return "unpushed";
  if (draft.targetKind === "pool-slot") return draft.risks.includes("quarantined") ? "quarantine" : "lease";
  return "inspection";
}

export function asDraft(issue: WorktreeCleanupIssue): CleanupIssueDraft {
  return { ...issue, id: issue.recovery?.sourceId ?? issue.id, previews: [{ path: issue.path, label: issue.label }] };
}

/** One observation per resource. A capture is an obligation of the original job,
 * independent of any subsequent lease or task that happens to use its path. */
export async function classifyCleanupCases(
  drafts: CleanupIssueDraft[], facts: SweepFacts, captures: readonly CaptureObligation[],
  prior: readonly WorktreeCleanupIssue[], pending?: ReadonlyMap<string, CleanupCase>,
) {
  const tasks = new Map(facts.tasks.map(task => [task.id, task]));
  const slots = new Map(facts.slots.map(slot => [slot.id, slot]));
  const sources = new Map<string, CleanupIssueDraft>();
  const add = (draft: CleanupIssueDraft, ...parts: unknown[]) => {
    const resource = digest(...parts);
    if (!sources.has(resource)) sources.set(resource, draft);
  };
  // Retention reports the task-wide archive gate. The failed job's frozen
  // manifest, not today's task paths, determines which sources it covers.
  const archiveOwners = new Set<string>();
  const previous = new Map(prior.map(issue => [issue.recovery?.resource, issue]));
  for (const job of captures) {
    if (!job.taskId) continue;
    const task = tasks.get(job.taskId);
    const refs = task ? taskRepoRefs(task) : [];
    const captureSources = job.scope ? job.repos.filter(repo => repo.slot === job.scope?.slot) : job.repos;
    const reason = "Archive incomplete. The original capture still needs its source.";
    const draft: CleanupIssueDraft = task ? taskIssueDraft(task, "task-checkout", reason, NO_PULL_REQUEST, null) : {
      id: taskCleanupIssueId(job.taskId), targetKind: "task-checkout", sweepClass: "task-checkout",
      ownership: { kind: "deleted-task", formerTaskId: job.taskId }, label: job.title.slice(0, 500),
      repoName: null, repoRoot: null, branch: null, path: "", slotOrdinal: null, diskBytes: null, reason, risks: [], previews: [],
    };
    // Keep existing primary and scoped decisions. Additional unscoped sources
    // use their stable repository slots, even if the manifest is reordered.
    for (const source of captureSources.length ? captureSources : [null]) {
      const identity = ["archive", job.operationKey];
      if (source && !source.primary && !job.scope) identity.push(source.slot);
      const path = source?.root ?? "";
      const resource = digest(...identity);
      const recorded = previous.get(resource);
      // A first attempt is not a failure. Retain a failed source through
      // retries until the store confirms publication or deletion.
      if (job.status !== "failed" && !recorded && !pending?.has(resource)) continue;
      archiveOwners.add(job.taskId);
      const ref = refs.find(repo => repo.worktreePath === path);
      const repoRoot = ref?.repoRoot ?? (recorded?.path === path ? recorded.repoRoot : null);
      add({ ...draft, path, repoRoot, repoName: repoRoot ? basename(repoRoot) : source?.label ?? null,
        sweepClass: ref?.worktreeLeaseId ? "pool-lease" : "task-checkout",
        branch: ref?.branch ?? null, previews: [] }, ...identity);
    }
  }
  // Slots win over a retention alias only with the same position, lease, path and repository.
  const slotDrafts = new Map(drafts.filter(d => d.targetKind === "pool-slot").map(d => [d.id, d]));
  for (const draft of drafts) {
    const key = parseCleanupIssueId(draft.id)?.key;
    if (!key) continue;
    if (draft.targetKind === "task-checkout") {
      const task = tasks.get(key);
      if (!task) continue;
      const archive = family(draft) === "archive";
      if (archive && archiveOwners.has(key)) continue;
      const generation = taskResourceGeneration(task);
      const refs = taskRepoRefs(task).filter(ref => ref.worktreePath);
      if (!refs.length && archive) add(draft, "retention", key, generation);
      for (const ref of refs) {
        const path = ref.worktreePath!;
        const slot = ref.worktreeLeaseId && facts.slots.find(s => s.activeLeaseId === ref.worktreeLeaseId &&
          s.activeOwnerKind === "task" && s.activeOwnerKey === key + ":" + ref.position && s.path === path);
        if (!archive && slot && slotDrafts.get(slotCleanupIssueId(slot.id))?.repoRoot === ref.repoRoot) continue;
        add({ ...draft, path, branch: ref.branch, repoRoot: ref.repoRoot, repoName: basename(ref.repoRoot),
          diskBytes: refs.length === 1 ? draft.diskBytes : null, previews: [{ path, label: basename(ref.repoRoot) }] },
        "task", key, generation, ref.position);
      }
    } else if (draft.targetKind === "pool-slot") {
      const slot = slots.get(key);
      if (!slot) continue;
      const task = tasks.get(slotOwnerTaskId(slot) ?? "");
      add(draft, "slot", slot.poolId, key, slot.activeLeaseId, slot.activeOwnerKey,
        task && taskResourceGeneration(task), draft.repoRoot, draft.path);
    } else {
      if (draft.targetKind === "holding-entry") add(draft, "holding", key, draft.repoRoot);
      else add(draft, "leftover", key, draft.repoRoot, draft.path);
    }
  }
  const inventories = new Map<string, ReturnType<typeof inventory>>();
  const cases = new Map<string, CleanupCase>();
  const prepared = await mapLimit([...sources], 4, async ([resource, draft]) => {
    const old = pending?.get(resource) ?? previous.get(resource)?.recovery;
    const root = draft.repoRoot;
    if (root && !inventories.has(root)) inventories.set(root, inventory(root).catch(() => null));
    const path = draft.previews[0]?.path ?? draft.path;
    const observation = await observe(path, root ? inventories.get(root)! : null);
    if (old?.repository && observation.repository && old.repository !== observation.repository) {
      // The recorded path now names another repository. Its inventory cannot
      // establish that an earlier checkout is gone.
      observation.presence = "unknown";
      observation.repository = old.repository;
    }
    const blocker = family(draft);
    const archive = blocker === "archive";
    const physical = observation.physical ?? old?.physical ?? null;
    const repository = observation.repository ?? old?.repository ?? null;
    // The frozen job identifies the obligation. Keep its original generation
    // through uncertain reads and path loss, but never across a new directory.
    const generation = archive && old && physical === old.physical
      ? old.generation : digest(resource, physical, repository);
    const caseId = digest("case", resource);
    // A durable incident lasts until a complete observation omits this case.
    const incident = old ? old.incident : randomUUID();
    const locked = draft.ownership.kind === "task" && !draft.ownership.terminal;
    const missing = observation.presence.startsWith("missing");
    const actionability = locked ? "locked" : archive ? "recover" : missing ? "repair" : "inspect";
    // A failed manifest read carries the last operation. A newly observed
    // operation is material even when Git cannot verify the checkout.
    const holdingState = draft.holdingState ?? old?.holdingState;
    const materialBlocker = holdingState ? [blocker, holdingState] : blocker;
    // Report uncertainty to the UI, but compare a changed blocker against the
    // last confirmed registration of this generation, including after restart.
    const confirmedPresence = observation.presence !== "unknown" ? observation.presence
      : old?.generation !== generation ? undefined
      : old.presence === "unknown" ? old.confirmedPresence : old.presence;
    const materialAction = !locked && !archive && confirmedPresence?.startsWith("missing") ? "repair" : actionability;
    // Earlier projections used the material fingerprint itself as the occurrence.
    // Keep it through an inconclusive read, including a restart before Git recovers.
    const previousFingerprint = old?.materialFingerprint ?? old?.occurrence;
    const inconclusive = observation.presence === "unknown" && old?.generation === generation &&
      old.blocker === blocker && old.holdingState === holdingState && (old.actionability === "locked") === locked;
    const materialFingerprint = inconclusive && previousFingerprint ? previousFingerprint
      : digest(generation, materialBlocker, materialAction, confirmedPresence ?? "unknown", ...(incident ? [incident] : []));
    // Chain each confirmed transition to its predecessor. Returning to a prior
    // blocker must never make that blocker's old dismissal match again.
    let occurrence = materialFingerprint;
    if (old) {
      occurrence = materialFingerprint === previousFingerprint
        ? old.occurrence : digest(old.occurrence, materialFingerprint);
    }
    const id = digest(caseId, generation);
    cases.set(id, { caseId, generation, incident, occurrence, sourceId: draft.id, presence: observation.presence,
      ...(observation.presence === "unknown" && confirmedPresence && { confirmedPresence }),
      ...(occurrence !== materialFingerprint && { materialFingerprint }),
      physical, repository, resource, blocker, ...(holdingState && { holdingState }), actionability, previewKnown: false });
    const reason = archive ? "Archive incomplete. The original capture still needs its source."
      : missing && draft.targetKind === "pool-slot" ? "The pool still reserves this slot."
      : blocker === "occupancy" ? "Couldn’t verify whether the checkout is in use."
      : draft.reason.replace(/\bpid\s*[:=]?\s*\d+/gi, "process").slice(0, 200);
    return { ...draft, id, path, reason, diskBytes: missing ? null : draft.diskBytes,
      previews: observation.physical ? [{ path, label: draft.label }] : [] };
  });
  // A leftover can also be listed under its current owner or a holding
  // manifest during a handoff. Match both physical directory and repository.
  const owned = new Set<string>();
  const alias = (draft: CleanupIssueDraft) => {
    const info = cases.get(draft.id)!;
    return info.repository && info.physical && info.blocker !== "archive"
      ? digest(info.repository, info.physical) : null;
  };
  const owner = (draft: CleanupIssueDraft) => ["pool-slot", "task-checkout", "holding-entry"].includes(draft.targetKind);
  for (const draft of prepared) {
    const identity = alias(draft);
    if (owner(draft) && identity) owned.add(identity);
  }
  const distinct = prepared.filter(draft => {
    const identity = alias(draft);
    return owner(draft) || !identity || !owned.has(identity);
  });
  distinct.sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  const observations = new Map<string, CleanupCase>();
  for (const draft of distinct) {
    const info = cases.get(draft.id)!;
    observations.set(info.resource, info);
  }
  return { drafts: distinct, observations, cases };
}

export async function previewCleanupCases(
  { drafts, cases }: Awaited<ReturnType<typeof classifyCleanupCases>>,
  prior: readonly WorktreeCleanupIssue[], now: number, preview?: CleanupPreviewReader,
): Promise<RecoveryIssue[]> {
  const issues = await finishIssues(drafts, prior, now, preview, (draft, known) => ({
    ...cases.get(draft.id)!, previewKnown: known,
  }));
  return issues.map(issue => {
    const old = prior.find(item => !item.recovery && item.id === issue.recovery?.sourceId &&
      item.path === issue.path && item.repoRoot === issue.repoRoot);
    return RecoveryIssueSchema.parse({ ...issue, cleanable: false, defaultSelected: false, detectedAt: old?.detectedAt ?? issue.detectedAt,
      diskBytes: issue.recovery?.presence.startsWith("missing") ? null : issue.diskBytes });
  });
}
