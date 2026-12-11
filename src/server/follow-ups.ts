import { launchFailureOutcome } from "@shared/launch-failure.ts";
import { replyRefusal, reportAuthorLabel, type ReplyTarget, type ReportAuthor } from "@shared/reports.ts";
import type { Task } from "@shared/types.ts";
import { getTask as getDurableTask } from "./db.ts";
import type { Registry } from "./registry.ts";

/**
 * Start a follow-up task: the one state machine for every inbox item whose agent has ended and
 * that can be answered with a new task in its recorded repository. Agent reports
 * (`ReportManager`) and voice Replies (`ReplyManager`) both run on it. Each owner keeps its table
 * and is still its only writer: this module never reads or writes a table itself, and reaches a
 * row only through the owner's `FollowUpOwner`.
 *
 * An item moves through three standings: `waiting` in the inbox, `followed-up` (cleared by a
 * dispatched follow-up), and `cleared` any other way (read, replied to). The rules:
 *
 * - **One task per item**, recorded on the item in the transaction that writes the task row, so
 *   the task never exists without the item naming it.
 * - **Dispatched as a second step.** Only a dispatch that succeeds clears the item as
 *   `followed-up`. A failed one leaves it waiting and naming its task, so calling again (Retry)
 *   dispatches that same task rather than filing a second.
 * - **Words required** for a new task. A wordless call only relaunches a recorded one.
 * - **Offered only once a standard session has ended** and a repository was recorded. A resident
 *   is told to relaunch from the Residents drawer.
 * - **Follows its task.** Cleared once the task has started, however it was started; back to
 *   waiting when its launch failed with no session, or it was cancelled; and a deleted task that
 *   never started is forgotten so the box comes back.
 */

/** Where an item stands, as the follow-up rules read it. */
export type FollowUpStanding = "waiting" | "followed-up" | "cleared";

/** What the state machine reads from an item. */
export interface FollowUpSubject {
  followUpTaskId: string | null;
  standing: FollowUpStanding;
  author: ReportAuthor;
  repository: string | null;
}

/** What the task manager is asked to file: the owner writes the words and the title. */
export interface FollowUpTaskRequest {
  /** The repository recorded on the item. */
  repository: string;
  /** The item's own task, whose agent, model and kind the follow-up takes when still known. */
  originalTaskId: string | null;
  intent: string;
  title: string;
}

/**
 * How a follow-up reaches the task manager, so no owner of an inbox table writes the `tasks`
 * table itself. The routes build it over the same task creation and dispatch the Dispatch form uses.
 */
export interface FollowUpTaskPort {
  /**
   * File the follow-up as a backlog task, and call `record` with its id inside the transaction
   * that writes the task row, so the task never exists without the item naming it. A throw from
   * `record` rolls the task back.
   */
  create(
    request: FollowUpTaskRequest,
    record: (taskId: string) => void,
  ): Promise<{ ok: true; taskId: string } | { ok: false; status: 400 | 404 | 409 | 503; error: string }>;
  /**
   * Whether the task can still be this item's follow-up: it exists and was not cancelled. A
   * cancelled task is never launched by a dispatch, so it is forgotten like a deleted one.
   */
  exists(taskId: string): boolean;
  /**
   * Dispatch the task. The task manager starts the launch in the background, so the task row may
   * still read `backlog` after this resolves; a task already dispatched is answered `ok` and not
   * launched again.
   */
  dispatch(taskId: string): Promise<{ ok: true } | { ok: false; error: string }>;
}

/** What a follow-up came to. A failed dispatch still names the task it created. */
export type FollowUpRun<T> =
  | { ok: true; item: T; taskId: string }
  | { ok: false; status: 400 | 404 | 409 | 503; error: string; item: T | null; taskId: string | null };

/**
 * One owner's half: its rows, read and changed only by it. Every change that a dashboard should
 * see publishes itself, except `stamp`, which the machine publishes once the dispatch has an outcome.
 */
export interface FollowUpOwner<T> {
  get(id: string): T | null;
  subject(item: T): FollowUpSubject;
  /** Where a reply to the item goes now (`replyTarget`). */
  target(item: T): ReplyTarget;
  /** The words and title of a new task for this item. */
  request(item: T, words: string): FollowUpTaskRequest;
  /** Why a new follow-up is refused before anything else is checked, or null. Reports refuse a replaced version. */
  refuseNew(item: T): string | null;
  /** The ids naming this task, in these standings. */
  recording(taskId: string, standings: readonly FollowUpStanding[]): string[];
  /** Every task id named by an item still waiting or followed up, checked once at startup. */
  tracked(): string[];
  /** Record the task on the item when it names none yet. False when one already is. */
  stamp(id: string, taskId: string): boolean;
  /** Clear a waiting item as followed up. */
  markFollowedUp(id: string): void;
  /** Put an item cleared by its follow-up back to waiting. The owner may decline (a Reply past its cap). */
  reopen(id: string): void;
  /** The item stops naming the task, and a clearing that task gave is undone. */
  forget(id: string, taskId: string): void;
  /** Tell every window how the item stands now. */
  publish(id: string): void;
  /** The owner's sentences. */
  readonly text: {
    /** No item with that id. */
    missing: string;
    /** The item was already cleared. */
    alreadyCleared: string;
    /** The item recorded no repository. */
    noRepository: string;
    /** A concurrent call recorded a task first. */
    alreadyStarted: string;
  };
}

/** Thrown from `record` when another call already recorded a task: rolls the second task back. */
class AlreadyStarted extends Error {}

export class FollowUps<T> {
  /**
   * The launch-failure record (its `at`) each follow-up task already carried when this process
   * dispatched it, which is an earlier attempt's and never reopens an item. Cleared once the task
   * no longer carries a record. Lost on restart, when every open record counts, which is right: a
   * task still showing a failure after a restart never got its session.
   */
  private readonly staleFailures = new Map<string, number>();
  /** The follow-up in flight for each item, so two calls for one item run one after the other. */
  private readonly inFlight = new Map<string, Promise<FollowUpRun<T>>>();

  constructor(private readonly registry: Registry, private readonly owner: FollowUpOwner<T>) {}

  /**
   * Follow each item's task: watched from now on, and checked once now for anything that changed
   * while the daemon was down. Answers the unsubscribe.
   */
  watch(): () => void {
    const stop = this.registry.subscribe((event) => {
      if (event.type === "task_upsert") this.reconcile(event.task);
      else if (event.type === "task_remove") this.forgetTask(event.id, "removed");
    });
    for (const taskId of this.owner.tracked()) {
      const task = this.registry.getTask(taskId) ?? getDurableTask(taskId);
      // Deleted while the daemon was down: treated now as `task_remove` would have been.
      if (task) this.reconcile(task);
      else this.forgetTask(taskId, "removed");
    }
    return stop;
  }

  /**
   * An item follows its task, whoever moved it:
   *
   * - **Started** (a session, or dispatching, running, done or hibernated, with no open launch
   *   failure): the item is cleared as followed up, however the task was started. One held by
   *   Pause all and started later from the Backlog leaves the inbox the moment it starts, not only
   *   when someone presses Retry.
   * - **Failed with no session surviving it** (`not-started` or `returned`; a `kept` failure left
   *   an agent that may be working): the item goes back to waiting, still naming its task, so the
   *   card offers Retry, which dispatches that same task.
   *
   * Decided by the task's own record, never by comparing times, so a failure in the same
   * millisecond as the clearing counts. The one record that does not count is the one the task
   * already carried when this process dispatched it (`staleFailures`): a retried task keeps its
   * old record until its relaunch clears it, and that old failure is not this attempt's. A
   * failure that lands before the item is cleared is caught when `run` reconciles right after
   * clearing, so no order of the two leaves a cleared item with no session.
   */
  reconcile(task: Task): void {
    // Cancelled: it will never run, so it is no longer anyone's follow-up.
    if (task.status === "cancelled") {
      this.forgetTask(task.id, "cancelled");
      return;
    }
    const outcome = launchFailureOutcome(task);
    if (outcome === "not-started" || outcome === "returned") {
      if (this.staleFailures.has(task.id) && this.staleFailures.get(task.id) === task.launchFailure!.at) return;
      for (const id of this.owner.recording(task.id, ["followed-up"])) this.owner.reopen(id);
      return;
    }
    // Relaunched or settled: whatever it carried before is no longer a record to ignore.
    if (!task.launchFailure) this.staleFailures.delete(task.id);
    if (!followUpStarted(task)) return;
    for (const id of this.owner.recording(task.id, ["waiting"])) this.owner.markFollowedUp(id);
  }

  /**
   * A follow-up task that no longer answers its item: every item naming it forgets it, so it
   * waits in the inbox and its card offers the instructions box for a new follow-up. Driven by
   * the task itself, since a cleared item has no inbox card through which the route could notice.
   *
   * - `cancelled`: it will never run, so it answers nothing, and a clearing it gave is dropped too.
   * - `removed` (`task_remove`, or gone from the store at startup): a removal says nothing about
   *   what the task did. An item it cleared was dispatched, and one that ran and was later deleted
   *   or pruned did its work, so that clearing stands and the item is left alone. Only an item
   *   still waiting (a held or failed follow-up that never started) forgets the task. Removing a
   *   running task normally follows cancelling it, which reopened the item already.
   */
  forgetTask(taskId: string, why: "cancelled" | "removed"): void {
    const standings: FollowUpStanding[] = why === "cancelled" ? ["waiting", "followed-up", "cleared"] : ["waiting"];
    for (const id of this.owner.recording(taskId, standings)) this.owner.forget(id, taskId);
  }

  /**
   * Start a follow-up task for an item whose agent is gone: a new session in its repository,
   * never the old one resumed. Two calls for one item run one after the other, and every window
   * learns the outcome once, when the run settles.
   */
  run(id: string, words: string, port: FollowUpTaskPort): Promise<FollowUpRun<T>> {
    const previous = this.inFlight.get(id) ?? Promise.resolve(null);
    const run = previous.catch(() => null).then(() => this.runOnce(id, words, port)).finally(() => {
      // Cleared on a dispatched follow-up, or naming its task (the card's Retry) after a refused
      // or failed dispatch. Not before: an item naming a task and still waiting reads as "created
      // but not started", so publishing it while the dispatch is still in flight would flash that
      // on success.
      this.owner.publish(id);
    });
    this.inFlight.set(id, run);
    void run.finally(() => {
      if (this.inFlight.get(id) === run) this.inFlight.delete(id);
    }).catch(() => undefined);
    return run;
  }

  private async runOnce(id: string, words: string, port: FollowUpTaskPort): Promise<FollowUpRun<T>> {
    const { owner } = this;
    const refuse = (status: 404 | 409, error: string, item: T | null): FollowUpRun<T> =>
      ({ ok: false, status, error, item, taskId: item ? owner.subject(item).followUpTaskId : null });
    let item = owner.get(id);
    if (!item) return refuse(404, owner.text.missing, null);
    let subject = owner.subject(item);
    const label = reportAuthorLabel(subject.author);
    if (subject.author.residentProfileId !== null) {
      return refuse(409, `${label} is a resident: launch it again from the Residents drawer and reply to it there.`, item);
    }
    // A task that was deleted or cancelled is normally forgotten the moment it happens, by the
    // task watcher (`forgetTask`). This is the fallback for one it has not seen yet, and it follows
    // the removal rule: an item the follow-up already answered stays answered (it was dispatched
    // and may have done its work), so the call changes nothing and is refused; only an item still
    // waiting forgets the task, and its card goes back to the instructions box.
    if (subject.followUpTaskId !== null && !port.exists(subject.followUpTaskId)) {
      if (subject.standing === "followed-up") return refuse(409, owner.text.alreadyCleared, item);
      this.forgetTask(subject.followUpTaskId, "removed");
      item = owner.get(id)!;
      subject = owner.subject(item);
      if (!words.trim()) {
        return refuse(409, "The follow-up task was deleted or cancelled. Write what the follow-up should do and start a new one.", item);
      }
    }
    let taskId = subject.followUpTaskId;
    if (taskId === null) {
      // A new follow-up answers only an item still waiting: one already cleared would keep its
      // first clearing while a task ran for it. (Relaunching a recorded task, the other branch, is
      // unaffected.)
      const refusal = owner.refuseNew(item);
      if (refusal) return refuse(409, refusal, item);
      if (subject.standing !== "waiting") return refuse(409, owner.text.alreadyCleared, item);
      // A follow-up stands in for a reply only when the session has ended. One that can still
      // take a message is answered with a reply, and one that is still running but cannot take
      // one is not replaced by a second session beside it.
      const target = owner.target(item);
      if (target.kind === "live") {
        return refuse(409, `${label} is still running: reply to it instead of starting a follow-up task.`, item);
      }
      if (target.kind === "unreachable") return refuse(409, replyRefusal(target, label), item);
      if (!subject.repository) return refuse(409, owner.text.noRepository, item);
      // A follow-up task is only ever filed with the operator's instructions. That keeps every
      // wordless call (Retry, a double press after the card went back to its box) from filing a
      // task that would start on the item alone: wordless, this route only relaunches.
      if (!words.trim()) {
        return refuse(409, "Write what the follow-up task should do, then start it.", item);
      }
      let created: Awaited<ReturnType<FollowUpTaskPort["create"]>>;
      try {
        created = await port.create(owner.request(item, words), (newTaskId) => {
          if (!owner.stamp(id, newTaskId)) throw new AlreadyStarted(owner.text.alreadyStarted);
        });
      } catch (error) {
        if (error instanceof AlreadyStarted) return refuse(409, error.message, owner.get(id));
        throw error;
      }
      if (!created.ok) return { ok: false, status: created.status, error: created.error, item: owner.get(id), taskId: null };
      taskId = created.taskId;
      // Not published yet: `run` publishes the item once the dispatch has an outcome.
      item = owner.get(id)!;
      subject = owner.subject(item);
    }
    // A follow-up whose dispatch succeeded cleared the item in the same step, so that standing,
    // not the task row (which the launch updates later), says it was sent.
    if (subject.standing !== "followed-up") {
      // The record the task carries now, if any, belongs to an earlier attempt: remembered so it
      // is never taken for this attempt's failure.
      const before = this.registry.getTask(taskId)?.launchFailure;
      if (before) this.staleFailures.set(taskId, before.at);
      else this.staleFailures.delete(taskId);
      const dispatched = await port.dispatch(taskId);
      if (!dispatched.ok) {
        return { ok: false, status: 409, error: dispatched.error, item: owner.get(id), taskId };
      }
    }
    owner.markFollowedUp(id);
    // The launch runs in the background and may already have failed, before the clearing above,
    // when the task event found nothing to reopen. Reconciled now from the task's record.
    const task = this.registry.getTask(taskId);
    if (task) this.reconcile(task);
    return { ok: true, item: owner.get(id) ?? item, taskId };
  }
}

/** Whether a follow-up's task has started: it has a session, or it has left the backlog to run. */
function followUpStarted(task: Task): boolean {
  if (task.sessionId) return true;
  switch (task.status) {
    case "dispatching":
    case "running":
    case "done":
    case "hibernated":
      return true;
    case "backlog":
    case "cancelled":
    case "failed":
      return false;
  }
}
