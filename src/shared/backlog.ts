import type { BacklogPlan, BacklogPlanEntry, Task } from "./types.ts";
import type { TaskDependencyInput } from "./protocol.ts";
import { dependencyInputOf, dependencyKey } from "./task-dependency.ts";
import { backlogTasks } from "./session.ts";
import { taskAllowsBacklog } from "./task.ts";
import { taskHoldsLaunchResources } from "./task-repos.ts";
import { stackStartEdge } from "./stacking.ts";

// The backlog autopilot's predicates, defined once - the same reason
// `foremanAllowlisted` and `reportBucket` live in src/shared rather than being
// mirrored by hand on each side.
//
// The scheduler DECIDES with these (src/server/foreman/backlog-machine.ts) and the
// board's Backlog column EXPLAINS that decision with them. A drift between the two
// readers is invisible until it lies to someone: a card marked ready that the machine
// will never take, or a "blocked" chip on the item it is about to launch. The work
// queue's panel has exactly this relationship with `foremanAllowlisted`, for exactly
// this reason.

/** How a dependency is failing to be satisfied. */
export type BlockerState =
  /** Still in the backlog, being provisioned, or running - it will finish. */
  | "waiting"
  /** Cancelled or failed - it will NOT finish on its own; a human has to intervene. */
  | "stopped"
  /**
   * Sitting in the backlog with its enable toggle off, so nothing will start it.
   *
   * Its own state rather than folded into either neighbour, because the sentence a
   * card has to write differs: "waiting" promises the prerequisite is coming and this
   * one will follow, which a parked item does not; "stopped" sends the operator to
   * look at a task that failed, when the fix here is one click on the toggle they
   * themselves turned off.
   */
  | "disabled";

/** One unmet dependency of a backlog task, in the words the card needs. */
export interface BacklogBlocker {
  taskId: string;
  title: string;
  state: BlockerState;
  /** Declared blockers are policy and cannot be manually overridden; inferred ones can. */
  source: "declared" | "inferred";
  /**
   * Set when the blocker is an item in an external tracker (a `source` edge) rather than
   * a task - `taskId` is then the edge's key, which names no task.
   */
  external?: { sourceId: string; externalId: string; url: string | null };
}

/** The plan's entries by task id. Empty map for a missing plan, so callers need no branch. */
export function planEntries(plan: BacklogPlan | null): Map<string, BacklogPlanEntry> {
  const out = new Map<string, BacklogPlanEntry>();
  for (const e of plan?.entries ?? []) out.set(e.taskId, e);
  return out;
}

/**
 * How much of the backlog one plan covers: its head, in the operator's order.
 *
 * Held BELOW `BacklogPlanSchema`'s `.max(500)` (src/shared/protocol.ts) on purpose: a
 * plan larger than the wire schema accepts is a body the daemon refuses every single
 * time, which turns a big backlog into a permanently failing write rather than a slow
 * one. `backlog-plan-http.test.ts` pins the two together, since nothing else would
 * notice them drifting apart.
 *
 * Everything past the limit is simply unplanned, which the readers below already have an
 * answer for: an unnamed item is unblocked, and it sits wherever the operator put it. So a
 * 900-item backlog gets a real dependency read on the part of it that is about to run, and
 * the tail is scheduled in the same order as the head with no dependency information.
 *
 * That tail carries one ACCEPTED cost, written down here rather than left to be
 * rediscovered: `planStale` is coverage, so above the limit every dispatch promotes an
 * unplanned item into the covered head and the plan goes stale again - one dependency
 * read per launched task. It is one model call and not a batch of them, and only on a
 * backlog past the limit, which is the trade taken deliberately over reading the whole
 * backlog in batches on the worker's single shared loop.
 */
export const PLANNABLE_LIMIT = 400;

/**
 * The head of the backlog a plan is expected to cover. See `PLANNABLE_LIMIT`.
 *
 * The enable/disable toggle is deliberately NOT read here, and that is load-bearing
 * rather than an omission. `sanitizePlan` drops any inferred edge whose target is not
 * in the list it was given (`if (!known.has(dep)) continue`), so filtering parked items
 * out of the planner's input silently deletes every inferred dependency POINTING AT a
 * parked task on the next replan - which then makes its dependents ready and launches
 * them on a base that was never laid. Operator-declared edges survive that, because
 * they live on the task; Foreman's inferred graph does not.
 *
 * The tempting version of this filter came with a story - "parking is free, un-parking
 * is what replans" - and the story was not true either. A stored entry survives a park,
 * so re-enabling a task the plan already covered stays covered and replans nothing; and
 * above `PLANNABLE_LIMIT` parking SHIFTS the slice, promoting an unplanned item into the
 * head, so it costs a replan rather than saving one.
 *
 * So a parked item keeps its plan entry and its share of the budget. That is the price
 * of a dependency graph that stays complete, and it is the cheaper of the two mistakes:
 * `readyBacklog` is the single gate that decides what actually runs.
 *
 * The head is the top `PLANNABLE_LIMIT` items BY RANK, which is what makes the limit
 * defensible rather than merely bounded: the items the operator put at the top are the
 * ones that get a dependency read, instead of the ones a priority chip happened to lift.
 */
export function plannableBacklog(tasks: Task[]): Task[] {
  return backlogTasks(tasks).filter((task) => taskAllowsBacklog(task)).slice(0, PLANNABLE_LIMIT);
}

/**
 * True when the stored plan no longer describes the backlog - i.e. some backlog item
 * a plan is allowed to cover has no entry - and must be regenerated before anything is
 * scheduled.
 *
 * Coverage, deliberately, and NOT a fingerprint of the backlog. A plan is a set of
 * statements about the tasks it names, and a task LEAVING the backlog (dispatched,
 * cancelled, removed) invalidates none of them - so a fingerprint would burn a model
 * call on every single dispatch, which is the one moment the backlog always changes.
 * A task ARRIVING is different: it may be the thing everything else waits on, and
 * nothing in the stored plan can say so.
 *
 * Asked over `plannableBacklog` rather than the whole backlog, because the question has
 * to be answerable by a plan that was actually storable. Over the full list, a backlog
 * past the limit could never be covered, so this would stay true forever and the worker
 * would replan on every tick - the unbounded loop of model calls producing nothing that
 * `sanitizePlan`'s missing-entry repair exists to prevent, arriving by the other door.
 */
export function planStale(tasks: Task[], plan: BacklogPlan | null): boolean {
  const entries = planEntries(plan);
  return plannableBacklog(tasks).some((t) => !entries.has(t.id));
}

/**
 * The dependencies of `task` that are not satisfied yet.
 *
 * A dependency counts as satisfied when it reached `done`, or when it is GONE from the
 * task list entirely. The second case is the escape hatch and it is deliberate: a
 * dependency the planner invented, or one whose task the human deleted, must not
 * strand the item behind it forever - and deleting the offending task is a gesture the
 * board already has.
 *
 * `cancelled` and `failed` are NOT satisfied. They are the states that mean "this work
 * did not happen", and letting them pass would start the dependent item on a base that
 * was never laid. They report as `stopped` so the card can say the difference between
 * "wait" and "you need to do something".
 */
export function blockersFor(
  task: Task,
  plan: BacklogPlan | null,
  tasks: Task[],
): BacklogBlocker[] {
  return blockersIn(task, backlogIndex(tasks, plan));
}

/** Operator-declared blockers only, for surfaces that do not render Foreman's plan. */
export function declaredBlockers(task: Task, tasks: Task[]): BacklogBlocker[] {
  return declaredBlockersIn(task, new Map(tasks.map((candidate) => [candidate.id, candidate])));
}

/**
 * Why one unsatisfied prerequisite is not moving, for a dependent card to render.
 *
 * Asked of a task we can still see; a dependency whose task is GONE never reaches
 * here (`blockersIn` treats a missing task as satisfied, and a declared edge to one
 * reports `stopped` at its call site).
 */
function dependencyState(target: Task): BlockerState {
  if (target.status === "cancelled" || target.status === "failed") return "stopped";
  // Only meaningful while it is still in the backlog: `enabled` gates SCHEDULING, so
  // a task that already launched is on its way regardless of what the flag says.
  if (target.status === "backlog" && !target.enabled) return "disabled";
  return "waiting";
}

function declaredBlockersIn(task: Task, byId: Map<string, Task>): BacklogBlocker[] {
  const out: BacklogBlocker[] = (task.pendingDeploymentProofs ?? []).map((title) => ({
    taskId: task.id, title, state: "waiting", source: "declared",
  }));
  // Stacked pull requests: the one unmerged same-repository prerequisite whose edge the daemon
  // stamped ready (open, non-draft pull request; agent finished the episode) does not block
  // STARTING. Its `satisfiedAt` stays null - completion, Mark done and Unblock dependents are
  // unchanged - and an unstamped edge, including one stored before stacking existed, blocks
  // exactly as it always did. See `stackStartEdge`.
  const stackedOn = task.status === "backlog" ? stackStartEdge(task, byId)?.taskId ?? null : null;
  const planProblem = task.planInputError ?? task.planPolicyError;
  if (planProblem) out.push({ taskId: task.id, title: planProblem, state: "stopped", source: "declared" });
  for (const dependency of task.dependencies) {
    if (dependency.type === "plan") {
      if (dependency.satisfiedAt === null) out.push({ taskId: dependency.planId, title: dependency.title, state: "waiting", source: "declared" });
      continue;
    }
    if (dependency.satisfiedAt !== null) continue;
    if (dependency.type === "session") {
      out.push({
        taskId: dependency.sessionId,
        title: dependency.title,
        state: "waiting",
        source: "declared",
      });
      continue;
    }
    if (dependency.type === "source") {
      // Closed as not planned, the item's work will not happen: the same "a human has to
      // act" answer as a cancelled task. Open, it is on its way.
      out.push({
        taskId: dependencyKey(dependency),
        title: dependency.title,
        state: dependency.state === "not_planned" ? "stopped" : "waiting",
        source: "declared",
        external: {
          sourceId: dependency.sourceId,
          externalId: dependency.externalId,
          url: dependency.url,
        },
      });
      continue;
    }
    if (dependency.type === "unknown") {
      // A newer build's edge. Never satisfied here, so an older build cannot release work.
      out.push({
        taskId: dependencyKey(dependency),
        title: dependency.title,
        state: "waiting",
        source: "declared",
      });
      continue;
    }
    if (dependency.taskId === stackedOn) continue;
    const target = byId.get(dependency.taskId);
    out.push({
      taskId: dependency.taskId,
      title: target?.title ?? dependency.title,
      state: target ? dependencyState(target) : "stopped",
      source: "declared",
    });
  }
  return out;
}

/**
 * The two lookups every blocker question needs, built once for a whole pass.
 *
 * Both maps used to be rebuilt inside `blockersFor`, which `readyBacklog` calls once per
 * backlog item - so answering "what can start?" cost a full rebuild per item, on the
 * three hottest paths there are: `/api/foreman/status`, the worker's 4s tick, and every
 * board render. Ask for the index once and the pass is linear again.
 */
export interface BacklogIndex {
  entries: Map<string, BacklogPlanEntry>;
  byId: Map<string, Task>;
  /** Memoized transitive closure of unresolved operator-declared task edges. */
  declaredReachability: Map<string, Set<string>>;
}

/** Build the lookups `blockersIn` reads. See `BacklogIndex`. */
export function backlogIndex(tasks: Task[], plan: BacklogPlan | null): BacklogIndex {
  return {
    entries: planEntries(plan),
    byId: new Map(tasks.map((t) => [t.id, t])),
    declaredReachability: new Map(),
  };
}

/** `blockersFor` against a prebuilt index. Same answer, no rebuild. */
export function blockersIn(task: Task, index: BacklogIndex): BacklogBlocker[] {
  const out = declaredBlockersIn(task, index.byId);
  const declaredTaskIds = new Set(
    task.dependencies.flatMap((dependency) =>
      dependency.type === "task" ? [dependency.taskId] : [],
    ),
  );
  const entry = index.entries.get(task.id);
  if (!entry || entry.dependsOn.length === 0) return out;
  for (const id of entry.dependsOn) {
    // The operator's edge is the stronger statement and has stricter completion
    // semantics for ship tasks. Do not render the same prerequisite twice.
    if (declaredTaskIds.has(id)) continue;
    // The plan may predate an operator edit that added the opposite declared edge.
    // Plans are coverage-based and deliberately do not go stale on every task edit, so
    // enforce the same "model cannot reverse a fact" rule at read time as sanitizer
    // does at write time. This closes the edit-to-next-replan window without burning a
    // model call merely because somebody changed a dependency.
    if (declaredPathReaches(id, task.id, index)) continue;
    const dep = index.byId.get(id);
    if (!dep || dep.status === "done") continue;
    out.push({
      taskId: dep.id,
      title: dep.title,
      state: dependencyState(dep),
      source: "inferred",
    });
  }
  return out;
}

function declaredPathReaches(from: string, target: string, index: BacklogIndex): boolean {
  return declaredReachable(from, index, new Set()).has(target);
}

function declaredReachable(
  from: string,
  index: BacklogIndex,
  visiting: Set<string>,
): Set<string> {
  const cached = index.declaredReachability.get(from);
  if (cached) return cached;
  if (visiting.has(from)) return new Set();
  visiting.add(from);
  const reachable = new Set<string>();
  for (const dependency of index.byId.get(from)?.dependencies ?? []) {
    if (dependency.satisfiedAt !== null || dependency.type !== "task") continue;
    reachable.add(dependency.taskId);
    for (const descendant of declaredReachable(dependency.taskId, index, visiting)) {
      reachable.add(descendant);
    }
  }
  visiting.delete(from);
  index.declaredReachability.set(from, reachable);
  return reachable;
}

/**
 * The backlog items that could start right now, in the order the OPERATOR arranged.
 *
 * A filter, and nothing but a filter. `backlogTasks` supplies the order (`byBacklogRank`),
 * and the stored plan supplies EDGES - `backlogIndex` reads it for the inferred
 * dependencies every blocker question is asked against. What the plan no longer decides is
 * position. This used to walk `plan.entries` first and append the unnamed tail, which meant
 * that for any item the plan covered, the priority chip moved the card and a model decided
 * what Foreman actually took next. See `docs/plans/backlog-manual-order/plan.md`.
 *
 * DROPPING THE PLAN-WALK IS SAFE, AND NOT BY LUCK. The last line filters out every task
 * with an unmet blocker, so a task in this list has ZERO unmet edges - and an edge from one
 * ready item to another is impossible by construction, because the dependent would not be
 * ready. The ready set therefore has no internal edges, and ANY total order over it is
 * dependency-safe. `blockersIn` is the guard that makes that true, and the equivalence is
 * pinned by a test in `test/backlog-plan.test.ts` rather than left as this comment.
 *
 * Disabled items and tasks carrying a launch error are not here at all. An error kept on
 * a backlog card is a manual-retry gate: the operator can launch it normally, and entering
 * dispatch clears the error, but autopilot must not hammer a condition such as broken Git
 * authentication while the card is trying to explain that condition. This is the list the
 * autopilot decides from for both ways it can start work (a fresh worktree and an assign to
 * an idle agent), so neither action path needs a second copy of either scheduling gate.
 */
export function readyBacklog(tasks: Task[], plan: BacklogPlan | null): Task[] {
  const index = backlogIndex(tasks, plan);
  return backlogTasks(tasks)
    .filter((task) => task.enabled && task.error === null && !task.sourceClose && !taskHoldsLaunchResources(task) && taskAllowsBacklog(task))
    .filter((task) => blockersIn(task, index).length === 0);
}

/**
 * The item autopilot would take next, for the board's "next up" marker.
 *
 * Deliberately ignores capacity, the repo allowlist and Foreman's mode - it answers
 * "which item is at the front of the queue", not "will it launch this second". A
 * marker that vanished whenever the fleet was momentarily full would flicker, and
 * would stop answering the question a human actually has when they look at the column.
 */
export function nextUpTaskId(tasks: Task[], plan: BacklogPlan | null): string | null {
  return readyBacklog(tasks, plan)[0]?.id ?? null;
}

/**
 * The backlog items whose own blockers name `task` - what finishing it would release.
 *
 * The mirror image of `blockersIn`, and deliberately built ON it rather than by reading
 * `entry.dependsOn` and `task.dependencies` a second time: those two edge sets are
 * merged, de-duplicated and sanity-checked in one place, and a reverse walk that read the
 * raw fields would count an inferred edge the read-time repair had already discarded. So
 * "unblocks 2 tasks" is exactly "2 rows lose a blocker chip when this one finishes".
 *
 * PARKED dependents count. The question is what the dependency graph is holding, and a
 * parked item is held by a switch rather than by the graph - it is released by this task
 * finishing just the same, and the operator can see the switch on its own row.
 */
export function dependentsIn(task: Task, tasks: Task[], index: BacklogIndex): Task[] {
  return backlogTasks(tasks).filter(
    (t) => t.id !== task.id && blockersIn(t, index).some((b) => b.taskId === task.id),
  );
}

/**
 * The cancelled or failed tasks that stop `task` from ever reaching the front of the
 * queue - directly, or through a chain of still-backlogged prerequisites that are each
 * waiting on the next.
 *
 * `blockersIn` answers only the DIRECT level: a card whose prerequisite is itself a
 * backlog task waiting on a cancelled one shows a plain "after X" and says nothing about
 * the dead root - the one thing a human actually has to act on. This walks the chain and
 * names those roots for the whole downstream, so the warning lands on every dependent and
 * not just the one that happened to declare the dead edge itself.
 *
 * The walk follows only SCHEDULING-GATED edges: it recurses through a prerequisite just
 * while that prerequisite is itself in the backlog, because a `running` or `dispatching`
 * one is already on its way and whatever it once waited on no longer gates anything. It
 * collects a prerequisite the moment it reports `stopped` (cancelled/failed) and does not
 * look past it - that task is the one to reschedule or mark done, and its own
 * prerequisites become its problem again once it is back in play.
 *
 * Returns the dead tasks themselves, deduplicated; empty when nothing dead is upstream.
 * Shared, not inlined in a card, for the reason every predicate here is: the board, the
 * Sitrep and the server must agree on what "blocked by a dead task" means. Built on
 * `blockersIn` rather than a second edge-walk so it can never disagree with what actually
 * gates scheduling.
 */
export function deadBlockersFor(task: Task, index: BacklogIndex): Task[] {
  return walkDeadBlockers(task, index).tasks;
}

/** An external item closed as not planned, blocking a backlog card. */
export interface DeadSourceBlocker {
  /** The task whose `source` edge names the item - the one to edit to drop it. */
  ownerTaskId: string;
  /** The edge's key (`dependencyKey`), which names it in an update body. */
  key: string;
  title: string;
  sourceId: string;
  externalId: string;
  url: string | null;
  /**
   * The edge to remove, and nothing else. A list of the owner's other edges, built when the
   * card rendered, would erase any edge a sweep or another edit added before the click.
   */
  dependency: TaskDependencyInput;
}

/**
 * The external items closed as not planned that stop `task` from ever reaching the front
 * of the queue - on its own edges, or up the same chain `deadBlockersFor` walks.
 *
 * The external twin of `deadBlockersFor`, from the same walk, so the two can never
 * disagree about which chain gates a card. Each names the task that holds the edge,
 * because that is the task an operator's "remove this dependency" has to edit.
 */
export function deadSourceBlockersFor(task: Task, index: BacklogIndex): DeadSourceBlocker[] {
  return walkDeadBlockers(task, index).sources;
}

function walkDeadBlockers(
  task: Task,
  index: BacklogIndex,
): { tasks: Task[]; sources: DeadSourceBlocker[] } {
  const dead = new Map<string, Task>();
  const sources = new Map<string, DeadSourceBlocker>();
  const visiting = new Set<string>();
  const walk = (current: Task): void => {
    if (visiting.has(current.id)) return;
    visiting.add(current.id);
    for (const blocker of blockersIn(current, index)) {
      if (blocker.external) {
        const edge = current.dependencies.find((dependency) => dependencyKey(dependency) === blocker.taskId);
        if (blocker.state === "stopped" && edge) {
          sources.set(`${current.id}\0${blocker.taskId}`, {
            ownerTaskId: current.id,
            key: blocker.taskId,
            title: blocker.title,
            ...blocker.external,
            dependency: dependencyInputOf(edge),
          });
        }
        continue;
      }
      const dep = index.byId.get(blocker.taskId);
      if (!dep) continue; // a declared edge to a task that is GONE - nothing to act on
      if (blocker.state === "stopped") {
        dead.set(dep.id, dep);
        continue;
      }
      // Only a still-backlogged prerequisite keeps gating us; one already dispatching
      // will finish on its own, so its own history is not this card's problem.
      if (dep.status === "backlog") walk(dep);
    }
    visiting.delete(current.id);
  };
  walk(task);
  return { tasks: [...dead.values()], sources: [...sources.values()] };
}
