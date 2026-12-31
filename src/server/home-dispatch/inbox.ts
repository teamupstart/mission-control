import { workflowCoverageNotice } from "@shared/workflow-stage-exceptions.ts";
import { projectInboxStageLedger, workflowStageLedgerEnabled } from "../workflows/stage-ledger.ts";
import { realpathSync } from "node:fs";
import { basename } from "node:path";
import type { Handler } from "hono";
import {
  HomeDispatchInboxQuerySchema,
  isScopedStageFix,
  INBOX_STATES,
  type HomeDispatchGlobal,
  type HomeDispatchInbox,
  SESSION_FIGURE_KINDS,
  type HomeDispatchInboxItem,
  type HomeDispatchSessionFigures,
  type InboxState,
  type SessionFigureKind,
} from "@shared/home-dispatch.ts";
import { inboxStateFor, needsYouOrder, runBlockedReason, sessionNeedsYou, workflowItemId, workflowSlug } from "@shared/home-dispatch-inbox.ts";
import { stateDisplay } from "@shared/inbox/tone.ts";
import { activePaneDialog } from "@shared/session.ts";
import { sessionCallSign } from "@shared/display-name.ts";
import { retroOfferReasons, retroReasonWords } from "@shared/retro-offer-rule.ts";
import { answeringCallSign } from "@shared/voice-practice.ts";
import { canMessage } from "@shared/pane.ts";
import { sessionModelLabel } from "@shared/model.ts";
import { VOICE_FLAG } from "@shared/voice.ts";
import { HEADLESS_MODE_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { taskHasRepository } from "@shared/task.ts";
import { isSystemResident, type ResidentProfile, type ResidentRunSummary } from "@shared/residents.ts";
import { TASK_KINDS, type ForemanEpisode, type ReviewItem, type Session, type Task, type TaskKind } from "@shared/types.ts";
import { workflowRoundFigures, workflowRunIsOpen, workflowRunWaitsOnOperator, type WorkflowBindingSummary, type WorkflowRunSummary } from "@shared/workflow.ts";
import type { WorkflowRunDetail } from "@shared/workflow.ts";
import { workflowStageProgress } from "@shared/workflow-stage-status.ts";
import { workflowNameOf } from "@shared/workflow-v2/label.ts";
import { isWorkflowV2Id } from "@shared/workflow-v2/lists.ts";
import type { WorkflowRunRows } from "../workflow-engines/index.ts";
import { openEpisodesByKey } from "../db.ts";
import { featureEnabled } from "../feature-flags/index.ts";
import { onePressShortcutsEnabled } from "./one-press.ts";
import { noteKeyFor } from "../registry.ts";
import { foremanPresence, getForemanConfig } from "../foreman/config.ts";
import { getUiConfig } from "../ui-config.ts";
import { activeAgentCount } from "../foreman/backlog-machine.ts";
import { pendingFor, reviewBelongsTo, taskOwningSession, type InboxPending } from "./approval.ts";
import { resolveCaller, taskOrigins, type ResolvedCaller } from "./caller.ts";
import { fixesFor } from "./fix-offer.ts";
import { isRetroReview, loadRetroKnown, type RetroKnown } from "./retro-review.ts";
import { taskCanMessage, type HomeDispatchCaller, type TaskOrigin } from "./sessions.ts";
import type { HomeDispatchDeps, HomeDispatchHandler } from "./stub.ts";
import { shapingFor, type InboxShaping } from "./shaping.ts";
import { subagentCountsFor } from "./subagent-state.ts";
import { v2Rows, v2Stages } from "./workflow-v2.ts";

// Owner: P4. `GET /dispatch/inbox` (spec 7.7), and the counts the registration answer carries.
// The inbox is a pure read: nothing here writes, so polling it records nothing (D48).

const NO_ORIGIN: TaskOrigin = { originSurface: null, originRepo: null, originSessionId: null };

function realPath(p: string): string | null {
  try {
    return realpathSync(p);
  } catch {
    return null;
  }
}

export function sameRepo(a: string | null, b: string | null): boolean {
  if (a === null || b === null) return false;
  const ra = realPath(a);
  return ra !== null && ra === realPath(b);
}

/**
 * Where an item belongs and whether it is the caller's. The one rule for "this repo" (spec 7.7), used
 * by the inbox, the residents list and the banner's counts, so no reader recomputes it.
 */
export interface RepoIdentity {
  repoRoot: string | null;
  repoName: string | null;
  inThisRepo: boolean;
}

/** The short name of a repository: its last path segment. */
export function repoNameOf(repoRoot: string | null): string | null {
  if (!repoRoot) return null;
  const name = basename(repoRoot.replace(/[\\/]+$/, ""));
  return name || repoRoot;
}

/**
 * `inThisRepo` is true when the item's repository, or one of its attached repositories, is the
 * calling session's repository; when the calling home session started the task itself; and for a
 * resident with no repository at all, which every home session shows (D51). Everything else is
 * false, and is still listed: the inbox is global.
 */
export function repoIdentityFor(
  caller: HomeDispatchCaller,
  input: {
    /** The primary repository first, then attached ones. */
    roots: readonly string[];
    /** Where the task was started from, when a home surface recorded it. */
    originRepo?: string | null;
    startedBySession?: string | null;
    /** A resident with no repository is in every session's repository. */
    resident?: boolean;
  },
): RepoIdentity {
  const roots = input.roots.filter(Boolean);
  const repoRoot = roots[0] ?? input.originRepo ?? null;
  const candidates = [...roots, ...(input.originRepo ? [input.originRepo] : [])];
  const startedHere = caller.surface === "home-session" && input.startedBySession != null && input.startedBySession === caller.sessionId;
  const inThisRepo = startedHere
    || candidates.some((root) => sameRepo(caller.repoRoot, root))
    || (input.resident === true && roots.length === 0);
  return { repoRoot, repoName: repoNameOf(repoRoot), inThisRepo };
}

/** The repositories a task belongs to: its own, when it has one, then its attached ones. */
export function taskRepoRoots(task: Task): string[] {
  return [...(taskHasRepository(task) ? [task.repoRoot] : []), ...task.extraRepos.map((r) => r.repoRoot)]
    .filter((r): r is string => Boolean(r));
}

/** A live resident run (7.24), with what the inbox needs to name it and where it belongs. */
export interface VisibleResident {
  run: ResidentRunSummary;
  name: string;
  builtIn: boolean;
  /** Primary plus attached repositories. */
  repos: number;
  identity: RepoIdentity;
}

/**
 * Every live resident run, each with its repository identity relative to the caller (7.24). The
 * list is global: the local operator sees every resident, and `identity.inThisRepo` says which are
 * this repository's (or have no repository). The residents routes and the inbox share it, so the
 * Residents tab and the inbox's resident requests can never disagree.
 */
export function visibleResidents(
  deps: Pick<HomeDispatchDeps, "registry">,
  caller: HomeDispatchCaller,
): Map<string, VisibleResident> {
  const out = new Map<string, VisibleResident>();
  for (const run of deps.registry.listResidentRuns()) {
    const task = deps.registry.getTask(run.taskId);
    if (!task) continue;
    // A repository-less resident runs in a workspace directory, which is stored as its `repoRoot` but
    // is not a repository (`taskHasRepository` is the codebase's one test for that), so it is left out
    // of the roots. Repositories attached to it still count, and it has none only when it has neither.
    const roots = taskRepoRoots(task);
    const profile: ResidentProfile | undefined = deps.registry.getResidentProfile(run.profileId);
    out.set(run.taskId, {
      run,
      name: profile?.name ?? run.personaName ?? run.profileId,
      builtIn: profile?.builtin === true,
      repos: roots.length,
      identity: repoIdentityFor(caller, { roots, resident: true }),
    });
  }
  return out;
}

/**
 * Every pending review of a session that this task could have asked and that still applies (an
 * inactive Goal amendment or intent card is left out, as everywhere else), oldest first. The first is the
 * item's `pending`; each further one is listed as its own item, so none is left out of `needsYou`.
 * One created before the task started belongs to a task that held the session earlier
 * (`reviewBelongsTo`), and is not attributed to this one.
 */
function pendingOf(deps: Pick<HomeDispatchDeps, "registry">, sessionId: string | null, task: Task): ReviewItem[] {
  if (!sessionId) return [];
  return deps.registry.actionablePendingReviews(sessionId)
    .filter((r) => reviewBelongsTo(task, r.createdAt))
    .sort((a, b) => a.createdAt - b.createdAt);
}

/**
 * How much a run matters to the person: one a person owes something (`workflowRunWaitsOnOperator`,
 * the dashboard's rule) first, then one still going, which includes a wait that clears by itself,
 * then one that ended. A session has one run per repository it changed, so the task shows the most pressing.
 */
function runPriority(run: WorkflowRunSummary): number {
  if (workflowRunWaitsOnOperator(run)) return 2;
  return run.status === "completed" || run.status === "cancelled" || run.status === "failed" ? 0 : 1;
}

/** Every workflow run of each session, for a task to pick its own from. */
export function runsBySession(deps: Pick<HomeDispatchDeps, "workflowRouter">): Map<string, WorkflowRunSummary[]> {
  const out = new Map<string, WorkflowRunSummary[]>();
  for (const summary of deps.workflowRouter?.runs() ?? []) {
    if (!summary.sessionId) continue;
    out.set(summary.sessionId, [...(out.get(summary.sessionId) ?? []), summary]);
  }
  return out;
}

/**
 * The run that belongs to this task. A run records its session, not its task, so one that started
 * before the task did belongs to whichever task held the session earlier and is not shown here. Of
 * the rest, a run needing the person beats a running one, which beats an ended one, and among equals
 * the most recently updated wins, so a completed run in one repository never hides a blocked run in
 * another.
 */
export function runForTask(
  task: Task,
  summaries: readonly WorkflowRunSummary[] | undefined,
  /** When given, only runs of these bindings count: the workflows bound to the task now. */
  boundBindingIds?: ReadonlySet<string>,
): WorkflowRunSummary | undefined {
  const taskStart = task.dispatchedAt ?? task.createdAt;
  let best: WorkflowRunSummary | undefined;
  for (const summary of summaries ?? []) {
    // A summary without a start (an older daemon's) cannot be placed, so it is kept, as before.
    if (summary.startedAt !== undefined && summary.startedAt < taskStart) continue;
    if (boundBindingIds && !boundBindingIds.has(summary.bindingId)) continue;
    const better = !best
      || runPriority(summary) > runPriority(best)
      || (runPriority(summary) === runPriority(best) && summary.updatedAt > best.updatedAt);
    if (better) best = summary;
  }
  return best;
}

/**
 * The run's stages as the dashboard's stage meter draws them, read only for an open run: a finished
 * run's ladder no longer moves, and each read loads the run's attempts. Absent when the run has no
 * stage list, or its detail cannot be read.
 */
function stagesOf(detail: WorkflowRunDetail | null): Pick<NonNullable<HomeDispatchInboxItem["run"]>, "stages" | "stageIndex"> {
  const progress = detail ? workflowStageProgress(detail) : null;
  return progress ? { stages: progress.stages, stageIndex: progress.current } : {};
}

type BoundWorkflow = Pick<WorkflowBindingSummary, "id" | "workflowId" | "workflowName" | "workflowVersion">;

/**
 * The workflows bound to each session now (active bindings only), read once per inbox build. Empty
 * with `headless-mode` off, so the card is then drawn from every run as it always was.
 */
function boundWorkflowsBySession(deps: Pick<HomeDispatchDeps, "workflowRouter">): Map<string, BoundWorkflow[]> {
  const out = new Map<string, BoundWorkflow[]>();
  if (!featureEnabled(HEADLESS_MODE_FLAG_ID)) return out;
  for (const binding of deps.workflowRouter?.bindingSummaries() ?? []) {
    if (binding.state !== "active" || !binding.sessionId) continue;
    out.set(binding.sessionId, [...(out.get(binding.sessionId) ?? []), binding]);
  }
  return out;
}

/** What the card describes for a task: the run of a bound workflow, or the workflow still waiting to start. */
interface TaskWorkflow {
  run?: WorkflowRunSummary;
  waiting?: BoundWorkflow;
  /** The newest run of a workflow that is no longer bound, for the one history line. */
  previous?: WorkflowRunSummary;
}

function workflowOfTask(
  deps: Pick<HomeDispatchDeps, "workflowRouter">,
  task: Task,
  summaries: readonly WorkflowRunSummary[] | undefined,
  bound: readonly BoundWorkflow[] | undefined,
): TaskWorkflow {
  // With the flag off the card is drawn from the runs there are, as it always was.
  if (!featureEnabled(HEADLESS_MODE_FLAG_ID)) return { run: runForTask(task, summaries) };
  const taskStart = task.dispatchedAt ?? task.createdAt;
  const newest = (runs: Iterable<WorkflowRunSummary>): WorkflowRunSummary | undefined => {
    let best: WorkflowRunSummary | undefined;
    for (const summary of runs) {
      if (summary.startedAt !== undefined && summary.startedAt < taskStart) continue;
      if (!best || summary.updatedAt > best.updatedAt) best = summary;
    }
    return best;
  };
  if (!bound || bound.length === 0) {
    // Nothing is bound (the binding was archived, for example by unbinding a replacement that never
    // started). A run a rebind replaced is over for good and never comes back as the main card.
    const replaced = (summaries ?? []).filter((s) => s.status === "cancelled" && deps.workflowRouter?.runReplaced(s.id));
    const kept = (summaries ?? []).filter((s) => !replaced.includes(s));
    const run = runForTask(task, kept);
    const previous = newest(replaced);
    return { ...(run ? { run } : {}), ...(previous ? { previous } : {}) };
  }
  const ids = new Set(bound.map((b) => b.id));
  const run = runForTask(task, summaries, ids);
  const previous = newest((summaries ?? []).filter((s) => !ids.has(s.bindingId)));
  return { ...(run ? { run } : { waiting: bound[0] }), ...(previous ? { previous } : {}) };
}

const HISTORY_OUTCOMES = new Set<string>(["completed", "failed", "cancelled"]);

/** The run's reviewers and Commands, whichever engine it is on. */
function rowsOf(deps: Pick<HomeDispatchDeps, "workflowRouter">, runId: string): WorkflowRunRows {
  const v2 = deps.workflowRouter?.runDetails(runId);
  return v2 ? v2Rows(v2) : deps.workflowRouter?.runRows(runId) ?? { reviewers: [], checks: [] };
}

/**
 * The one history line about the workflow a task had before: how its run ended, the round it ended
 * in and its final checks. Read only for the one run of a task that is rebound and unfinished, so an
 * inbox read of a busy fleet loads no more than it did.
 */
function historyOf(
  deps: Pick<HomeDispatchDeps, "workflowRouter">,
  run: WorkflowRunSummary,
): NonNullable<HomeDispatchInboxItem["history"]> | null {
  const replaced = run.status === "cancelled" && deps.workflowRouter?.runReplaced(run.id);
  if (!replaced && !HISTORY_OUTCOMES.has(run.status)) return null;
  return {
    slug: workflowSlug(workflowNameOf(run)),
    version: run.workflowVersion,
    outcome: replaced ? "replaced" : run.status as "completed" | "failed" | "cancelled",
    round: run.round > 0 ? run.round : null,
    checks: rowsOf(deps, run.id).checks,
  };
}

function runBlock(deps: Pick<HomeDispatchDeps, "workflows" | "registry" | "workflowRouter">, run: WorkflowRunSummary, resolved: ResolvedCaller, contract?: string): NonNullable<HomeDispatchInboxItem["run"]> {
  const open = workflowRunIsOpen(run.status);
  const found = open || run.attention || run.status === "completed" ? deps.workflows?.run(run.id) : null;
  const detail = found?.kind === "found" ? found.detail : null;
  const fixes = fixesFor(deps, run, detail, contract);
  const sameRepository = sameRepo(resolved.caller.repoRoot, run.repoRoot || detail?.binding.sessionRepoRoot || null);
  const visibleFixes = fixes?.fixes.filter(fix => sameRepository || !isScopedStageFix(fix.id));
  const coverageNotice = workflowCoverageNotice(detail?.coverage ?? null, run.status === "completed");
  // V2 keeps no ledger of its stages. Its card says what it asks.
  const wantsLedger = run.attention && !isWorkflowV2Id(run.id) && workflowStageLedgerEnabled() && featureEnabled(HEADLESS_MODE_FLAG_ID)
    && (resolved.allRepos || sameRepo(resolved.caller.repoRoot, run.repoRoot || detail?.binding.sessionRepoRoot || null));
  const stale = detail && (detail.summary.attention?.stopKey !== run.attention?.stopKey || detail.summary.updatedAt !== run.updatedAt);
  const ledger = wantsLedger && deps.workflows && detail && !stale
    ? projectInboxStageLedger(deps.workflows, detail, "session") : null;
  const stageLedgerState = !wantsLedger ? undefined : ledger ? "available"
    : stale ? "stale" : found?.kind === "corrupt" ? "corrupt" : "unavailable";
  const v2 = deps.workflowRouter?.runDetails(run.id);
  const { reviewers, checks } = rowsOf(deps, run.id);
  return {
    workflowId: run.workflowId,
    slug: workflowSlug(workflowNameOf(run)),
    version: run.workflowVersion,
    status: run.status,
    // V2 says where it stands in its own words, which every session client prints as they are.
    phase: run.label ?? (run.phase || null),
    step: run.round > 0 ? run.round : null,
    of: run.maxRepairRounds,
    checks,
    blockedReason: runBlockedReason(run),
    ...(coverageNotice && detail?.coverage && { coverageNotice, coverageCounts: detail.coverage.counts }),
    ...(run.attention ? { attention: run.attention } : {}),
    // Daemon-counted, as the dashboard counts them, so the pane does no round arithmetic.
    ...(featureEnabled(HEADLESS_MODE_FLAG_ID)
      ? { rounds: workflowRoundFigures(run, visibleFixes?.some((fix) => fix.runnable) ?? false) }
      : {}),
    reviewers,
    ...(v2 ? v2Stages(v2) : stagesOf(open ? detail : null)),
    ...(ledger && { stageLedger: ledger }),
    ...(stageLedgerState && { stageLedgerState }),
    ...(fixes && visibleFixes?.length ? { runId: fixes.runId, fixes: visibleFixes } : {}),
  };
}

/**
 * The retro offer, from the one rule the dashboard's Run retro button reads. Nothing for a task
 * with no live session row, for a rule that says no, and (through the session's own `retro`) once a
 * retro has started. A reason this build cannot word is kept by name and left out of `because`.
 */
function retroBlock(session: Session | undefined, run: WorkflowRunSummary | undefined): Pick<HomeDispatchInboxItem, "retro"> {
  const reasons = session ? retroOfferReasons(session, run ?? null) : null;
  return reasons ? { retro: { reasons, because: retroReasonWords(reasons) } } : {};
}

function prBlock(task: Task, session: Session | undefined): HomeDispatchInboxItem["pr"] {
  if (session?.prUrl && session.prNumber !== null) {
    return { number: session.prNumber, url: session.prUrl, checks: session.prChecks ?? null };
  }
  const url = task.outcomeUrl;
  const match = url ? /\/pull\/(\d+)(?:[/?#].*)?$/.exec(url) : null;
  return url && match ? { number: Number(match[1]), url, checks: null } : undefined;
}

/** Backlog positions: the enabled backlog in the operator's order, ranked tasks first. */
function queuePositions(tasks: readonly Task[]): Map<string, number> {
  const queued = tasks
    .filter((t) => t.status === "backlog" && t.enabled)
    .sort((a, b) => (a.backlogRank ?? Infinity) - (b.backlogRank ?? Infinity) || a.createdAt - b.createdAt);
  return new Map(queued.map((t, i) => [t.id, i + 1]));
}

/** A task's pending request as the item carries it, marked when it is a retro's memory review. */
function pendingItemFor(review: ReviewItem, task: Task, resident: boolean, retroKnown: () => RetroKnown): InboxPending {
  const pending = pendingFor(review, resident);
  return !resident && isRetroReview(review, task, retroKnown()) ? { ...pending, retroReview: true } : pending;
}

/** The id prefix of an item that stands for a pending review no task can be named for. */
export const UNATTRIBUTED_ITEM_PREFIX = "review:";

export function workflowTask(deps: Pick<HomeDispatchDeps, "registry">, sessionId: string, startedAt?: number): Task | undefined {
  const owner = taskOwningSession(deps, sessionId, startedAt);
  return owner && "task" in owner && !("unestablished" in owner) ? owner.task : undefined;
}

/**
 * The pending questions no single task can be named for, as dashboard-only items. Two cases: another
 * task took over the session after it was asked (`unestablished`), and more than one active task
 * claims the session (`ambiguous`, which the exclusive session pointer should make impossible, so a
 * request stranded by it is still reported rather than dropped). The inbox is global, so each is
 * listed whatever started the holding task and wherever it was asked; its repository is the asking
 * session's, never the holder's. Found in a pass of its own because the holder is not the owner.
 */
export function unattributedItems(
  deps: Pick<HomeDispatchDeps, "registry">,
  resolved: ResolvedCaller,
  /** The request's own origins map when the caller has one already, so it is read once per request. */
  origins: Map<string, TaskOrigin> = taskOrigins(),
): HomeDispatchInboxItem[] {
  const out: HomeDispatchInboxItem[] = [];
  for (const review of deps.registry.actionablePendingReviews()) {
    const owner = taskOwningSession(deps, review.sessionId, review.createdAt);
    // A review a task owns is listed with that task. One whose session has no task at all is still a
    // question that needs the person, so it is listed here, from the asking session alone.
    if (owner && "task" in owner && !("unestablished" in owner)) continue;
    const holders = !owner ? [] : "unestablished" in owner ? [owner.task] : "ambiguous" in owner ? owner.tasks : [];
    // Prefer a home-dispatched holder for the item's origin; only its origin is read, never its words.
    const holder = holders.find((t) => origins.get(t.id)?.originSurface != null) ?? holders[0];
    const asked = deps.registry.getSession(review.sessionId);
    // With no holder, the asking session is all there is to name the item by; without it, nothing is.
    if (!holder && !asked) continue;
    const identity = repoIdentityFor(resolved.caller, { roots: asked?.repoRoot ? [asked.repoRoot] : [] });
    out.push(unattributedItem(review, holder, asked, (holder && origins.get(holder.id)?.originSurface) || "dashboard", identity));
  }
  return out;
}

function unattributedItem(
  review: ReviewItem,
  holder: Task | undefined,
  session: Session | undefined,
  origin: HomeDispatchInboxItem["origin"],
  identity: RepoIdentity,
): HomeDispatchInboxItem {
  // Only the review's own words and ids are used: nothing of the task that now holds the session.
  return {
    taskId: `${UNATTRIBUTED_ITEM_PREFIX}${review.id}`,
    title: review.title,
    kind: "chat",
    state: "waiting",
    origin,
    ...identity,
    changedAt: review.createdAt,
    canMessage: false,
    agent: (session?.agent ?? holder?.agent)!,
    runtime: session?.runtime ?? null,
    pending: { ...unanswerable(pendingFor(review, false)), dashboardOnly: true, allowsText: false },
  };
}

/**
 * A request no task owns cannot be answered from the pane or the mod's dialog, so it carries no form
 * to walk and no `multiSelect`, which a mod reads as answerable beside `dashboardOnly`.
 */
function unanswerable(pending: InboxPending): InboxPending {
  const { form: _form, multiSelect: _multiSelect, ...rest } = pending;
  return rest;
}

/**
 * A further pending request on a task that already has one. It is its own waiting item, named by the
 * review (`review:{id}`), carrying the task's title, kind and harness, and answerable like the first:
 * the answers route accepts this id for the task that owns the review.
 */
function furtherPendingItem(review: ReviewItem, main: HomeDispatchInboxItem, task: Task, resident: boolean, retroKnown: () => RetroKnown): HomeDispatchInboxItem {
  return {
    taskId: `${UNATTRIBUTED_ITEM_PREFIX}${review.id}`,
    title: main.title,
    kind: main.kind,
    state: "waiting",
    origin: main.origin,
    repoRoot: main.repoRoot ?? null,
    repoName: main.repoName ?? null,
    inThisRepo: main.inThisRepo ?? false,
    changedAt: review.createdAt,
    canMessage: main.canMessage,
    agent: main.agent,
    runtime: main.runtime,
    pending: pendingItemFor(review, task, resident, retroKnown),
    ...(main.resident ? { resident: main.resident } : {}),
  };
}

/**
 * Every live session by what it is, for the banner's `N sessions` (a session that has exited but is
 * not removed yet is left out, the one place this differs from the dashboard top bar's `sessions`
 * segment, which is the registry's whole list). Each session is placed once, by the task that owns it
 * (`taskOwningSession`, as the inbox's own items are): an operator resident under `resident`, as the
 * Residents dock lists it (`withoutSystemResidents`), the system resident under `copilot`, any other
 * task under its kind and a session no task owns under `other`. The kinds always sum to `total`.
 */
export function sessionFiguresOf(
  deps: Pick<HomeDispatchDeps, "registry">,
  residents: ReadonlyMap<string, VisibleResident>,
): HomeDispatchSessionFigures {
  const kinds = Object.fromEntries(SESSION_FIGURE_KINDS.map((k) => [k, 0])) as Record<SessionFigureKind, number>;
  let total = 0;
  for (const session of deps.registry.sessionList()) {
    if (session.state === "exited") continue;
    const owner = taskOwningSession(deps, session.id);
    const task = owner && "task" in owner ? owner.task : undefined;
    const run = task ? residents.get(task.id)?.run : undefined;
    const kind: SessionFigureKind = !task ? "other" : run && isSystemResident(run) ? "copilot" : task.kind;
    kinds[kind] += 1;
    total += 1;
  }
  return { total, kinds };
}

/** Foreman's agent slots: the live agents against the `maxSessions` ceiling. */
function slotsOf(deps: Pick<HomeDispatchDeps, "registry">): HomeDispatchInbox["slots"] {
  const sessions = deps.registry.sessionList();
  return { used: activeAgentCount(sessions, deps.registry.listTasks()), ceiling: getForemanConfig().maxSessions };
}

/** The id prefix of a `pending` the inbox derives from a session's own state, with no review behind it. */
export const SESSION_ASK_PREFIX = "session:";

/**
 * Whether a Foreman episode is about the request the session shows now, so an old recommendation is
 * never printed beside a newer prompt: its recorded menu rows equal the rows on screen, or, with no
 * menu recorded, its question holds the prompt. With nothing on the pane, only an episode that
 * recorded no menu can be the ask.
 */
function episodeIsAboutPrompt(episode: ForemanEpisode, dialog: ReturnType<typeof activePaneDialog>): boolean {
  if (!dialog) return episode.menu === null;
  const prompt = dialog.prompt?.trim();
  const sameQuestion = prompt ? episode.question.includes(prompt) : false;
  if (episode.menu) {
    // Rows alone do not identify a prompt ("Delete staging?" and "Delete production?" both offer
    // Yes and No), so the question must also be the one on screen whenever the screen names it.
    const shown = dialog.options.map((o) => o.label);
    const sameRows = episode.menu.options.length === shown.length && episode.menu.options.every((o, i) => o.label === shown[i]);
    return sameRows && (!prompt || sameQuestion);
  }
  return sameQuestion;
}

/** The latest unresolved Foreman episode of each session that needs the person, in one query. */
function openEpisodesFor(sessions: readonly Session[]): Map<string, ForemanEpisode> {
  return openEpisodesByKey(sessions.filter((s) => sessionNeedsYou(s)).map((s) => noteKeyFor(s)));
}

/**
 * The words a session that needs the person gives, with its prompt's rows, from the dashboard's own
 * readings. Foreman's recommendation is the summary only while its latest unresolved episode for the
 * session is escalated and is about this prompt.
 */
export function sessionAskPending(session: Session, openEpisodes: ReadonlyMap<string, ForemanEpisode> = new Map()): InboxPending {
  const dialog = activePaneDialog(session);
  const label = stateDisplay(session).label;
  const rows = dialog?.options.map((option) => option.label).filter((text) => text.trim() !== "") ?? [];
  const question = dialog ? (dialog.prompt?.trim() || label) : label;
  const open = openEpisodes.get(noteKeyFor(session));
  const recommendation = open?.disposition === "escalated" && episodeIsAboutPrompt(open, dialog) ? open.recommendation?.trim() : undefined;
  return {
    reviewId: `${SESSION_ASK_PREFIX}${session.id}`,
    kind: "question",
    question,
    ...(rows.length > 0 ? { options: rows } : {}),
    allowsText: false,
    ...(recommendation ? { summary: recommendation } : {}),
    link: `/#/fleet?session=${encodeURIComponent(session.id)}`,
    dashboardOnly: true,
  };
}

/**
 * A session no task owns that needs the person is still something the dashboard shows in Needs you,
 * so it is one dashboard-only waiting item of its own, unless a review already stands for it (that
 * review is listed by `unattributedItems`, or by the task that owns it).
 */
export function sessionOnlyItems(
  deps: Pick<HomeDispatchDeps, "registry">,
  resolved: ResolvedCaller,
  openEpisodes: ReadonlyMap<string, ForemanEpisode>,
): HomeDispatchInboxItem[] {
  const out: HomeDispatchInboxItem[] = [];
  for (const session of deps.registry.sessionList()) {
    if (!sessionNeedsYou(session) || taskOwningSession(deps, session.id) !== undefined) continue;
    if (deps.registry.actionablePendingReviews(session.id).length > 0) continue;
    out.push({
      taskId: `${SESSION_ASK_PREFIX}${session.id}`,
      title: session.name,
      kind: "chat",
      state: "waiting",
      origin: "dashboard",
      ...repoIdentityFor(resolved.caller, { roots: session.repoRoot ? [session.repoRoot] : [] }),
      changedAt: session.lastActivity ?? session.lastSeen,
      canMessage: false,
      agent: session.agent,
      runtime: session.runtime ?? null,
      pending: sessionAskPending(session, openEpisodes),
    });
  }
  return out;
}

/**
 * What the inbox knows of one task before it is shaped into an item: its session, the requests it
 * owns, its after-work run and its state. `buildInbox` reads it once per task for the items and for the counts, so
 * the counts and the `global` block cannot disagree about what state a task is in.
 */
function taskFacts(
  deps: Pick<HomeDispatchDeps, "registry" | "workflows" | "workflowRouter">,
  task: Task,
  runs: Map<string, WorkflowRunSummary[]>,
  bound: Map<string, BoundWorkflow[]>,
  now: number,
) {
  const session = task.sessionId ? deps.registry.getSession(task.sessionId) : undefined;
  // A review belongs to the one task that owns its session; a task that merely shares the session
  // (an earlier one) never shows the question, and an ambiguous session shows it on neither.
  const owner = task.sessionId ? taskOwningSession(deps, task.sessionId) : undefined;
  const ownsSession = owner && "task" in owner && owner.task.id === task.id;
  const owned = ownsSession ? pendingOf(deps, task.sessionId, task) : [];
  const [pending, ...furtherPending] = owned;
  // The session the dashboard tones `attention` needs the person with no review behind it, but only
  // for the one task that owns the session, as a review is. A session that still holds a pending
  // review is not asking twice: that review is its own item (the task's, or the unattributed one a
  // taken-over session's is listed as), and it is the ask.
  const sessionAsks = !pending && session !== undefined && owner !== undefined && "task" in owner && owner.task.id === task.id
    && deps.registry.actionablePendingReviews(session.id).length === 0
    && sessionNeedsYou(session);
  // A stop belongs to one task even when a previous task still points to the session.
  const summaries = task.sessionId ? runs.get(task.sessionId) : undefined;
  const { run, waiting, previous } = task.sessionId
    ? workflowOfTask(deps, task, ownsSession ? summaries : summaries?.filter(s => !s.attention), bound.get(task.sessionId))
    : ({} as TaskWorkflow);
  const state = inboxStateFor({
    taskStatus: task.status,
    enabled: task.enabled,
    hasPending: pending !== undefined,
    sessionNeedsYou: sessionAsks,
    run: run ?? null,
    settledAt: task.completedAt ?? task.updatedAt,
    now,
  });
  // The history line leaves with the task: it shows only while the replacement waits or runs.
  const live = (state === "running" || state === "waiting" || state === "blocked") && (task.status === "running" || task.status === "dispatching");
  const history = previous && live && (!run || workflowRunIsOpen(run.status)) ? historyOf(deps, previous) : null;
  return { session, pending, sessionAsk: sessionAsks ? session : undefined, furtherPending, run, waiting, history, state };
}

/**
/**
 * Whether the pane lists this task (7.7): it is in one of the inbox states. A finished task past its
 * ready or failed window is not, and neither is anything the operator could not select. The task-ID
 * routes use it so the wider access of a home session reaches exactly the tasks the pane can show,
 * never one it hides. A resident's task counts: the Residents tab lists it.
 */
export function taskListedInPane(deps: Pick<HomeDispatchDeps, "registry" | "workflowRouter" | "workflows">, task: Task, now: number = Date.now()): boolean {
  return taskFacts(deps, task, runsBySession(deps), boundWorkflowsBySession(deps), now).state !== null;
}

/**
 * Builds the inbox (7.7). It is global: every task and every pending question, whatever started it
 * and whichever repository it is in, each carrying its repository identity and an `inThisRepo`
 * flag relative to the caller, computed here and nowhere else. A resident appears only while it
 * has a request. The counts, `needsYou` and the `global` block are all read from this one list.
 */
export function buildInbox(
  deps: Pick<HomeDispatchDeps, "registry" | "workflowRouter" | "workflows">,
  resolved: ResolvedCaller,
  now: number = Date.now(),
  /** Where an item's `shaping` comes from; the stub until task-shaping Phase 2 lands. Tests inject their own. */
  shapingOf: (task: Task) => InboxShaping | undefined = shapingFor,
  fixContract?: string,
): HomeDispatchInbox {
  const { caller } = resolved;
  const tasks = deps.registry.listTasks();
  const origins = taskOrigins();
  const residents = visibleResidents(deps, caller);
  // Foreman's open episodes for the sessions that need the person, read once for the whole inbox.
  const openEpisodes = openEpisodesFor(deps.registry.sessionList());
  const runs = runsBySession(deps);
  const bound = boundWorkflowsBySession(deps);
  const positions = queuePositions(tasks);
  const shownRuns = new Set<string>();
  // The retro starts, read once and only if a pending review needs them to be told from any other.
  let known: RetroKnown | undefined;
  const retroKnown = (): RetroKnown => (known ??= loadRetroKnown());
  const items: HomeDispatchInboxItem[] = [];
  const noStates = () => Object.fromEntries(INBOX_STATES.map((st) => [st, 0])) as Record<InboxState, number>;
  const counts = noStates();
  const kindCounts = Object.fromEntries(TASK_KINDS.map((k) => [k, noStates()])) as Record<TaskKind, Record<InboxState, number>>;
  const count = (kind: TaskKind, state: InboxState): void => {
    counts[state] += 1;
    kindCounts[kind][state] += 1;
  };

  for (const task of tasks) {
    const origin = origins.get(task.id) ?? NO_ORIGIN;
    const resident = residents.get(task.id);
    const { session, pending, sessionAsk, furtherPending, run, waiting, history, state } = taskFacts(deps, task, runs, bound, now);
    // One count per task, whatever the task is shown as: a task with several pending requests is one
    // waiting task, and a resident without a request is still a running task. The `global` block
    // reads these same counts.
    if (state !== null) count(task.kind, state);
    // A resident run is in the inbox only while it has a request; the Residents tab lists the rest.
    // A request is a question, a session ask or a workflow stop.
    if (resident && !pending && !sessionAsk && !run?.attention) continue;
    if (state === null) continue;

    const started = task.dispatchedAt ?? task.createdAt;
    const inBacklog = state === "queued" || state === "shelved";
    const elapsedMs = inBacklog ? undefined : Math.max(0, (task.completedAt ?? now) - started);
    const costUsd = session?.cost?.costUsd ?? undefined;
    const subagents = subagentCountsFor(session);
    const model = session ? sessionModelLabel(session) : null;
    const pr = prBlock(task, session);
    const shaping = shapingOf(task);
    // Voice's name for the worker, only while voice is on (the dashboard's `spokenNames` rule).
    const callSign = featureEnabled(VOICE_FLAG) ? sessionCallSign({ task: { kind: task.kind, callSign: answeringCallSign(task) ?? undefined } }) : null;
    const item: HomeDispatchInboxItem = {
      taskId: task.id,
      title: task.title,
      ...(callSign ? { callSign } : {}),
      kind: task.kind,
      state,
      origin: resident ? "resident" : origin.originSurface ?? "dashboard",
      ...(resident?.identity ?? repoIdentityFor(caller, {
        roots: taskRepoRoots(task),
        originRepo: origin.originRepo,
        startedBySession: origin.originSessionId,
      })),
      changedAt: !pending && run?.attention ? run.attention.since : Math.max(task.updatedAt, pending?.createdAt ?? 0),
      ...(inBacklog ? {} : { startedAt: started }),
      ...(positions.has(task.id) ? { queuePosition: positions.get(task.id)! } : {}),
      ...(elapsedMs !== undefined ? { elapsedMs } : {}),
      ...(costUsd !== undefined ? { costUsd } : {}),
      ...(subagents ? { subagents } : {}),
      // A home session is offered the message box only where the send route would accept it (7.23).
      canMessage: caller.surface === "home-session" ? taskCanMessage(caller, origin, session) : session ? canMessage(session) : false,
      agent: task.agent,
      runtime: session?.runtime ?? null,
      ...(model ? { model } : {}),
      ...(pr ? { pr } : {}),
      ...(run && !(pending && run.attention) ? { run: runBlock(deps, run, resolved, fixContract) } : {}),
      ...(waiting ? { workflow: { workflowId: waiting.workflowId, slug: workflowSlug(workflowNameOf(waiting)), version: waiting.workflowVersion, state: "waiting" as const } } : {}),
      ...(history ? { history } : {}),
      // A real review always wins over the session-derived ask.
      ...(pending ? { pending: pendingItemFor(pending, task, resident !== undefined, retroKnown) } : sessionAsk ? { pending: sessionAskPending(sessionAsk, openEpisodes) } : {}),
      ...(resident ? { resident: { runId: resident.run.id, name: resident.name } } : {}),
      ...(shaping ? { shaping } : {}),
      ...retroBlock(session, run),
    };
    if (run?.attention && !pending) {
      shownRuns.add(run.id);
      if (run.repoRoot && task.extraRepos.length) item.title += ` · ${repoNameOf(run.repoRoot)}`;
    }
    items.push(item);
    for (const review of furtherPending) items.push(furtherPendingItem(review, item, task, resident !== undefined, retroKnown));
  }

  // A question can occupy the task row, a session can have several repositories, and
  // a manually bound session need not have a task at all. Keep each remaining stop reachable.
  for (const [sessionId, summaries] of runs) {
    for (const run of summaries) {
      if (!run.attention || shownRuns.has(run.id)) continue;
      const session = deps.registry.getSession(sessionId);
      if (!session) continue;
      const task = workflowTask(deps, sessionId, run.startedAt);
      const root = run.repoRoot || session.repoRoot;
      const kind = task?.kind ?? "chat";
      const title = task?.title ?? session.name;
      items.push({
        taskId: workflowItemId(run.id), title: root ? `${title} · ${repoNameOf(root)}` : title,
        kind, state: "blocked", origin: (task && origins.get(task.id)?.originSurface) ?? "dashboard",
        ...repoIdentityFor(caller, { roots: task ? taskRepoRoots(task) : root ? [root] : [] }),
        changedAt: run.attention.since, canMessage: false, agent: session.agent, runtime: null,
        run: runBlock(deps, run, resolved, fixContract),
      });
      count(kind, "blocked");
    }
  }

  // A question no task owns (taken over, ambiguous or taskless) is one waiting item that needs the
  // person, so it is counted too, and `needsYou` and the counts agree.
  const unattributed = [...unattributedItems(deps, resolved, origins), ...sessionOnlyItems(deps, resolved, openEpisodes)];
  for (const item of unattributed) count(item.kind, item.state);
  items.push(...unattributed);

  const needsYou = needsYouOrder(items);
  const byId = new Map(items.map((i) => [i.taskId, i]));
  const dashboardOnly = needsYou.filter((id) => byId.get(id)?.pending?.dashboardOnly).length;
  return { items, needsYou, counts, kindCounts, slots: slotsOf(deps), dashboardOnly, sessions: sessionFiguresOf(deps, residents) };
}

/**
 * The global block of the inbox: the counts of the very list the inbox returns, so the two cannot
 * disagree, with Foreman's slots. A pure read, like the rest of the inbox.
 */
export function globalOf(inbox: Pick<HomeDispatchInbox, "counts" | "slots">): HomeDispatchGlobal {
  const { running, waiting, blocked, queued, ready } = inbox.counts;
  return { running, waiting, blocked, queued, ready, slots: inbox.slots };
}

/**
 * The `{ running, waiting }` a registration answer carries for the banner (7.2, 7.21): the running
 * tasks and what needs the person in this session's own repository, counted from the global inbox
 * by `inThisRepo`. A dashboard task is not counted, as before.
 */
export function registrationCounts(
  deps: Pick<HomeDispatchDeps, "registry" | "workflowRouter" | "workflows">,
  repoRoot: string | null,
  sessionId: string,
): { running: number; waiting: number } {
  const inbox = buildInbox(deps, { caller: { surface: "home-session", sessionId, repoRoot }, sessionId, allRepos: false });
  const mine = inbox.items.filter((i) => i.inThisRepo && i.origin !== "dashboard");
  const waiting = new Set(inbox.needsYou);
  return {
    running: mine.filter((i) => i.state === "running").length,
    waiting: mine.filter((i) => waiting.has(i.taskId)).length,
  };
}

/**
 * The global counts a registration answer carries for the one-line banner (7.21): the same block the
 * inbox answers with, read from the same list, so the banner and the band never disagree.
 */
export function registrationGlobal(
  deps: Pick<HomeDispatchDeps, "registry" | "workflowRouter" | "workflows">,
  repoRoot: string | null,
  sessionId: string,
): HomeDispatchGlobal {
  return globalOf(buildInbox(deps, { caller: { surface: "home-session", sessionId, repoRoot }, sessionId, allRepos: false }));
}

/** `GET /dispatch/inbox?repo=&session=` (7.7). `repo=*` is for `mctl` only. */
export const inboxHandler: HomeDispatchHandler = (deps): Handler => async (c) => {
  const query = HomeDispatchInboxQuerySchema.safeParse(c.req.query());
  if (!query.success) return c.json({ error: "invalid query" }, 400);
  const outcome = await resolveCaller(deps, c, { sessionId: query.data.session, repo: query.data.repo });
  if (!outcome.ok) return c.json({ error: outcome.error }, outcome.status);
  const inbox = buildInbox(deps, outcome.resolved, undefined, undefined, outcome.resolved.sessionId ? query.data.fixContract : undefined);
  return c.json({
    ...inbox,
    global: globalOf(inbox),
    prefs: { idleBandHidden: getUiConfig().idleBandHidden },
    foreman: foremanPresence(),
    keyboardShortcuts: featureEnabled(HEADLESS_MODE_FLAG_ID),
    onePressShortcuts: onePressShortcutsEnabled(),
  });
};
