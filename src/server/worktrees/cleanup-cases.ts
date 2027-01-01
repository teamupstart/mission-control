import { createHash, randomUUID } from "node:crypto";
import { lstat, readdir, realpath } from "node:fs/promises";
import { basename, dirname, isAbsolute, resolve } from "node:path";
import { submissionDetails } from "../archives/submission-recovery.ts";
import { worktreeRepositoryIdentity } from "../util/git.ts";
import { taskOwner, taskOwnerKey } from "./owners.ts";
import { checkoutRegistration, directoryId, isLegacyDirectoryId } from "./registration.ts";
import { absentSlotIdentity } from "./marker.ts";
import { WORKTREES_DIR } from "../config.ts";
import { canonicalWorktreePath } from "./path.ts";
import { taskRepoRefs } from "@shared/task-repos.ts";
import { isTerminalTask } from "@shared/task-status.ts";
import type { Task } from "@shared/types.ts";
import {
  parseCleanupIssueId, slotCleanupIssueId, taskCleanupIssueId,
  RecoveryIssueSchema, type CleanupCase, type RecoveryIssue, type WorktreeCleanupIssue,
} from "@shared/worktree-automatic-cleanup.ts";
import { taskPositionGeneration, taskResourceGeneration } from "../task-resource-generation.ts";
import { captureSourceRepos, type ArchiveCaptureJob, type ArchiveRepoSlot } from "../archives/capture-store.ts";
import type { SweepFacts } from "./automatic-cleanup.ts";
import {
  finishIssues, mapLimit, NO_PULL_REQUEST, slotHolder, slotOwnerTaskId, taskIssueDraft,
  type CleanupIssueDraft, type CleanupPreviewReader, type TaskPullRequest,
} from "./cleanup-attention.ts";
import { runReadOnlyWorktreeGit } from "./cleanup-preview-facts.ts";

export type CaptureObligation = Pick<ArchiveCaptureJob, "operationKey" | "taskId" | "repos" | "title" | "scope" | "status"> & Partial<ArchiveCaptureJob>;

function digest(...parts: unknown[]): string {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}

/** Bind a row action to the observed owner, lease version and both Git pointers.
 * The dismissal occurrence deliberately does not depend on allocator bookkeeping. */
export function checkoutOffer(task: Task, path: string, slot: SweepFacts["slots"][number] | undefined, occurrence: string) {
  if (task.status !== "done" || task.completedAt === null || task.sessionId || task.extraRepos.length ||
      !path || task.worktreePath !== path || (task.provider !== "mission" && task.provider !== "git")) return;
  if (task.provider === "mission") {
    if (!task.worktreeLeaseId || !slot || slot.state !== "leased" || slot.path !== path ||
        slot.activeOwnerKind !== "task" || slot.activeOwnerKey !== taskOwnerKey(task.id, 0) ||
        slot.activeLeaseId !== task.worktreeLeaseId || slot.heldReason) return;
  } else if (slot || task.worktreeLeaseId || !task.branch || basename(path) !== task.id ||
      dirname(path) !== canonicalWorktreePath(WORKTREES_DIR)) return;
  const repo = worktreeRepositoryIdentity(task.repoRoot);
  const registration = repo && checkoutRegistration(path, repo.gitCommonDirectory);
  if (!registration) return;
  return { provider: task.provider, revision: digest(occurrence, taskResourceGeneration(task), task.completedAt,
    registration, slot && [slot.id, slot.poolId, slot.version]) } as const;
}

/** A stale button must not authorize a different list of local files or commits. */
export function checkoutRevision(revision: string, issue: WorktreeCleanupIssue) {
  return digest(revision, issue.branch, issue.risks, issue.blockingFilesTotal, issue.blockingFiles,
    issue.unpushedCommitsTotal, issue.unpushedCommits, issue.recovery?.checkout?.ignoredPaths,
    issue.recovery?.checkout?.envFiles, issue.recovery?.checkout?.ignoredOnlyHere, issue.recovery?.checkout?.commitsOnBranch,
    issue.recovery?.checkout?.localElsewhere);
}

function archiveIdentity(job: CaptureObligation, source: ArchiveRepoSlot | null) {
  const identity = ["archive", job.operationKey];
  if (source && !source.primary && !job.scope) identity.push(source.slot);
  return identity;
}

export function matchesArchiveCase(job: ArchiveCaptureJob, path: string, caseId: string) {
  return captureSourceRepos(job).some(source => source.root === path &&
    digest("case", digest(...archiveIdentity(job, source))) === caseId);
}

async function directory(path: string) {
  const stat = await lstat(path, { bigint: true });
  if (!stat.isDirectory()) throw new Error("Not a directory");
  return directoryId(stat);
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
    if (!physical && ((await readdir(parent)).includes(basename(path)) || await realpath(parent) !== resolve(parent))) return uncertain;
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

export async function verifiedMissingCheckout(path: string, repoRoot: string, expected: string) {
  const observed = await observe(path, inventory(repoRoot).catch(() => null));
  return observed.presence === "missing" && observed.repository === expected;
}

function sourceReference(task: Task | undefined, path: string) {
  return task && taskRepoRefs(task).find(ref => ref.worktreePath === path);
}

type ObservedPool = NonNullable<SweepFacts["pools"]>[number];

function verifiedPoolAbsence(path: string, pool: ObservedPool | null | undefined) {
  return !!pool?.poolPath && !!absentSlotIdentity(pool.poolPath, pool.id, path);
}

/** Startup observes one source at a time. The sweep reuses its inventory and
 * pool observations. Both require a current task reference to create a hold,
 * but an existing hold survives the subsequent release of that reference. */
export function canHoldMissingSource(job: ArchiveCaptureJob, task: Task | undefined, path: string,
  observation: Observation, slot: SweepFacts["slots"][number] | null | undefined,
  pool: ObservedPool | null | undefined) {
  if (!task || task.id !== job.taskId || !isTerminalTask(task.status) || job.kind !== "scout" ||
      job.status !== "failed" || !job.submission || !observation.presence.startsWith("missing")) return false;
  const ref = sourceReference(task, path);
  if (!ref) return false;
  if (ref.provider !== "mission") return !slot;
  return !!ref.worktreeLeaseId && slot?.activeLeaseId === ref.worktreeLeaseId &&
    pool?.id === slot.poolId && verifiedPoolAbsence(path, pool);
}

export async function observeCaptureSource(task: Task, path: string) {
  const ref = sourceReference(task, path);
  return ref && observe(path, inventory(ref.repoRoot).catch(() => null));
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

const taskIdOf = ({ ownership }: CleanupIssueDraft) =>
  ownership.kind === "task" ? ownership.taskId : ownership.kind === "deleted-task" ? ownership.formerTaskId : null;

export function asDraft(issue: WorktreeCleanupIssue): CleanupIssueDraft {
  return { ...issue, id: issue.recovery?.sourceId ?? issue.id, previews: [{ path: issue.path, label: issue.label }] };
}

/** One observation per resource. A capture is an obligation of the original job,
 * independent of any subsequent lease or task that happens to use its path. */
export async function classifyCleanupCases(
  drafts: CleanupIssueDraft[], facts: SweepFacts, captures: readonly CaptureObligation[],
  prior: readonly WorktreeCleanupIssue[], pending?: ReadonlyMap<string, CleanupCase>,
  hold?: (job: ArchiveCaptureJob) => ArchiveCaptureJob | null,
  pullRequest?: (task: Task, position: number) => TaskPullRequest | null,
) {
  const tasks = new Map(facts.tasks.map(task => [task.id, task]));
  const slots = new Map(facts.slots.map(slot => [slot.id, slot]));
  const sources = new Map<string, CleanupIssueDraft>();
  const add = (draft: CleanupIssueDraft, ...parts: unknown[]) => {
    const resource = digest(...parts);
    if (!sources.has(resource)) sources.set(resource, draft);
  };
  // A row names the pull request of its own checkout's repository.
  const located = (draft: CleanupIssueDraft, task: Task | undefined, position: number): CleanupIssueDraft =>
    pullRequest && task && draft.ownership.kind === "task"
      ? { ...draft, ownership: { ...draft.ownership, ...(pullRequest(task, position) ?? NO_PULL_REQUEST) } } : draft;
  // Retention reports the task-wide archive gate. The failed job's frozen
  // manifest, not today's task paths, determines which sources it covers.
  const jobs = new Map<string, ArchiveCaptureJob>();
  const archiveOwners = new Set<string>();
  const previous = new Map(prior.map(issue => [issue.recovery?.resource, issue]));
  for (const job of captures) {
    if (!job.taskId) continue;
    const task = tasks.get(job.taskId);
    const captureSources = captureSourceRepos(job);
    const reason = "Archive incomplete. The original capture still needs its source.";
    const draft: CleanupIssueDraft = task ? taskIssueDraft(task, "task-checkout", reason, NO_PULL_REQUEST, null) : {
      id: taskCleanupIssueId(job.taskId), targetKind: "task-checkout", sweepClass: "task-checkout",
      ownership: { kind: "deleted-task", formerTaskId: job.taskId }, label: job.title.slice(0, 500),
      repoName: null, repoRoot: null, branch: null, path: "", slotOrdinal: null, diskBytes: null, reason, risks: [], previews: [],
    };
    // Keep existing primary and scoped decisions. Additional unscoped sources
    // use their stable repository slots, even if the manifest is reordered.
    for (const source of captureSources.length ? captureSources : [null]) {
      const identity = archiveIdentity(job, source);
      const path = source?.root ?? "";
      const resource = digest(...identity);
      if (job.submission) jobs.set(resource, job as ArchiveCaptureJob);
      const recorded = previous.get(resource);
      // A first attempt is not a failure. Retain a failed source through
      // retries until the store confirms publication or deletion.
      if (job.status !== "failed" && !recorded && !pending?.has(resource)) continue;
      archiveOwners.add(job.taskId);
      const ref = sourceReference(task, path);
      const repoRoot = ref?.repoRoot ?? (recorded?.path === path ? recorded.repoRoot : null);
      add(located({ ...draft, path, repoRoot, repoName: repoRoot ? basename(repoRoot) : source?.label ?? null,
        sweepClass: ref?.worktreeLeaseId ? "pool-lease" : "task-checkout",
        branch: ref?.branch ?? null, previews: [] }, task, ref?.position ?? 0), ...identity);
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
      const refs = taskRepoRefs(task).filter(ref => ref.worktreePath);
      if (!refs.length && archive) add(draft, "retention", key, taskResourceGeneration(task));
      for (const ref of refs) {
        const path = ref.worktreePath!;
        const slot = ref.worktreeLeaseId && facts.slots.find(s => s.activeLeaseId === ref.worktreeLeaseId &&
          s.activeOwnerKind === "task" && s.activeOwnerKey === key + ":" + ref.position && s.path === path);
        if (!archive && slot && slotDrafts.get(slotCleanupIssueId(slot.id))?.repoRoot === ref.repoRoot) continue;
        // Each position keeps its identity while a sibling is deleted.
        add(located({ ...draft, path, branch: ref.branch, repoRoot: ref.repoRoot, repoName: basename(ref.repoRoot),
          diskBytes: refs.length === 1 ? draft.diskBytes : null, previews: [{ path, label: basename(ref.repoRoot) }] },
        task, ref.position), "task", key, taskPositionGeneration(task, ref.position), ref.position);
      }
    } else if (draft.targetKind === "pool-slot") {
      const slot = slots.get(key);
      if (!slot) continue;
      const holder = slotHolder(slot, id => tasks.get(id));
      const task = tasks.get(slotOwnerTaskId(holder) ?? "");
      const position = (holder.activeOwnerKey && taskOwner(holder.activeOwnerKey)?.position) || 0;
      add(located(draft, task, position), "slot", slot.poolId, key, slot.activeLeaseId, slot.activeOwnerKey,
        task && taskPositionGeneration(task, position), draft.repoRoot, draft.path);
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
    // Identities recorded with a device number cannot be compared after a restart renumbered
    // the disk, so the first reading in the current form keeps the case it was.
    const upgraded = !!old && [old.physical, old.repository].some(id => id !== null && isLegacyDirectoryId(id));
    if (!upgraded && old?.repository && observation.repository && old.repository !== observation.repository) {
      // The recorded path now names another repository. Its inventory cannot
      // establish that an earlier checkout is gone.
      observation.presence = "unknown";
      observation.repository = old.repository;
    }
    const slot = draft.targetKind === "pool-slot" ? slots.get(parseCleanupIssueId(draft.id)?.key ?? "") : undefined;
    const nativeSlot = slot ?? facts.slots.find(row => row.path === path);
    const nativePool = nativeSlot && facts.pools?.find(p => p.id === nativeSlot.poolId);
    if (nativePool?.poolPath && observation.presence.startsWith("missing") && !verifiedPoolAbsence(path, nativePool)) {
      observation.presence = "unknown";
    }
    const blocker = family(draft);
    const archive = blocker === "archive";
    const physical = observation.physical ?? old?.physical ?? null;
    const repository = observation.repository ?? old?.repository ?? null;
    // The frozen job identifies the obligation. Keep its original generation
    // through uncertain reads and path loss, but never across a new directory.
    const generation = old && (upgraded || archive && physical === old.physical)
      ? old.generation : digest(resource, physical, repository);
    const caseId = digest("case", resource);
    // A durable incident lasts until a complete observation omits this case.
    const incident = old ? old.incident : randomUUID();
    const locked = draft.ownership.kind === "task" && !draft.ownership.terminal;
    const missing = observation.presence.startsWith("missing");
    const job = jobs.get(resource);
    const held = job?.sourceUnavailable ? job :
      job?.taskId && canHoldMissingSource(job, tasks.get(job.taskId), path, observation, nativeSlot, nativePool)
        ? hold?.(job) : null;
    const submission = held ? submissionDetails(held) : undefined;
    const repair = slot && slot.activeLeaseId && slot.activeOwnerKind === "task" && slot.state === "quarantined"
      && observation.presence === "missing" && draft.ownership.kind === "task";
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
    const unarchived = captures.some(job => job.status !== "published" && job.status !== "deleted" &&
      captureSourceRepos(job).some(source => source.root === path));
    const candidate = draft.ownership.kind === "task" && draft.targetKind === "task-checkout" &&
      observation.presence === "registered" && !archive && blocker !== "occupancy" && tasks.get(draft.ownership.taskId);
    const save = candidate && candidate.repoRoot === root && !captures.some(job => job.taskId === candidate.id) &&
      checkoutOffer(candidate, path, nativeSlot, occurrence);
    // Delete is offered for everything whose owner has finished. Its removal repeats every use
    // check, so a folder somebody still uses is refused there, with the reason.
    const checkout = !locked && {
      ...(save || { revision: digest("delete", occurrence, unarchived) }),
      ...(unarchived && { unarchived: true as const }),
    };
    cases.set(id, {
      ...(checkout && { checkout }),
      ...(!locked && repair && { recoveryAction: "repair" as const }),
      ...(!locked && submission && { submission, recoveryAction: "recover" as const }),
      caseId, generation, incident, occurrence, sourceId: draft.id, presence: observation.presence,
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
  // One Delete per folder: a task's unfinished archive and its checkout are deleted together.
  // While the folder exists they are one row. A second row stays only for a recovery or repair of
  // its own, or for a folder already gone, and it carries no Delete.
  const folders = new Map<string, CleanupIssueDraft[]>();
  for (const draft of prepared) {
    const taskId = taskIdOf(draft);
    if (!taskId || !draft.path || cases.get(draft.id)!.actionability === "locked") continue;
    const key = digest(taskId, draft.path);
    folders.set(key, [...folders.get(key) ?? [], draft]);
  }
  const merged = new Set<string>();
  const rank = ({ id }: CleanupIssueDraft) => {
    const info = cases.get(id)!;
    return (info.recoveryAction ? 0 : 2) + (info.blocker === "archive" ? 1 : 0);
  };
  for (const rows of folders.values()) {
    for (const draft of rows.sort((a, b) => rank(a) - rank(b)).slice(1)) {
      const info = cases.get(draft.id)!;
      if (info.recoveryAction || info.presence !== "registered" && info.presence !== "unregistered") delete info.checkout;
      else merged.add(draft.id);
    }
  }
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
    return !merged.has(draft.id) && (owner(draft) || !identity || !owned.has(identity));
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
  const issues = await finishIssues(drafts, prior, now, preview, cases);
  return issues.map(issue => {
    const info = issue.recovery!;
    // Offer only what the removal itself allows: a one-off checkout on its task's branch, and
    // unpushed commits only where a branch keeps them.
    const recorded = drafts.find(draft => draft.id === issue.id)?.branch;
    const kept = issue.branch !== null || issue.unpushedCommitsTotal === 0;
    const offBranch = info.checkout?.provider === "git" && issue.branch !== recorded;
    if (info.checkout) {
      const { provider, ...rest } = info.checkout;
      // Save is withdrawn where it cannot keep everything. Delete stays, and names the cost.
      const savable = info.previewKnown && kept && !offBranch;
      info.checkout = { ...rest, ...(savable && provider && { provider }),
        revision: checkoutRevision(info.checkout.revision, issue) };
    }
    // Commits no branch keeps come first: switching back would leave them behind.
    if (info.previewKnown && kept && offBranch) info.offBranch = true;
    const old = prior.find(item => !item.recovery && item.id === issue.recovery?.sourceId &&
      item.path === issue.path && item.repoRoot === issue.repoRoot);
    return RecoveryIssueSchema.parse({ ...issue, cleanable: false, defaultSelected: false, detectedAt: old?.detectedAt ?? issue.detectedAt,
      diskBytes: issue.recovery?.presence.startsWith("missing") ? null : issue.diskBytes });
  });
}
