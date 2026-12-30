import type { HOME_DISPATCH_RESIDENT_ACTIONS, HomeDispatchInbox, HomeDispatchInboxItem, HomeDispatchResident } from "@shared/home-dispatch.ts";
import { isQuestionLike } from "../../mod/pane/needs-you.ts";
import { plain } from "../../mod/pane/text.ts";

/**
 * The inbox pane's three sections, as plain data. Pure: no engine, no daemon, so every rule here is
 * tested without either.
 */

/** The pane's tabs, in the order they are drawn. */
export const INBOX_TABS = ["sessions", "backlog", "needs-you", "residents"] as const;
export type InboxTab = (typeof INBOX_TABS)[number];

export interface InboxSections {
  needsYou: HomeDispatchInboxItem[];
  sessions: HomeDispatchInboxItem[];
  /** Tasks waiting to start: autopilot on (`queued`) first, then autopilot off (`shelved`). */
  backlog: HomeDispatchInboxItem[];
  residents: HomeDispatchResident[];
  /** Every item the inbox listed, for looking one up by task (a followed session that left Running). */
  items: HomeDispatchInboxItem[];
  /** What the keyboard shortcuts number, slot 1 first (`numberedSessions`, `numberedResidents`). */
  numbered: { sessions: HomeDispatchInboxItem[]; residents: HomeDispatchResident[] };
}

/** How Running is ordered: by launch while the keyboard shortcuts number it, else most recently changed first. */
export interface GroupOptions {
  launchOrder?: boolean;
}

/**
 * Oldest launch first, so a session's number holds while it works and moves only when one launched
 * before it ends. An item from a daemon too old to send `startedAt` goes last; ties fall to the title
 * and then the task, so two reads of one inbox always number it alike.
 */
export function byLaunch(a: Pick<HomeDispatchInboxItem, "startedAt" | "title" | "taskId">, b: Pick<HomeDispatchInboxItem, "startedAt" | "title" | "taskId">): number {
  return (a.startedAt ?? Infinity) - (b.startedAt ?? Infinity) || a.title.localeCompare(b.title) || a.taskId.localeCompare(b.taskId);
}

/**
 * The sessions `ctrl+x 1` to `9` open, in launch order: every live session that is not a resident's,
 * whether it is at work or waiting on the person. A session that needs you keeps its number, because
 * that is when it is wanted most; leaving the numbering then would also move every number after it.
 */
export function numberedSessions(inbox: Pick<HomeDispatchInbox, "items" | "needsYou">): HomeDispatchInboxItem[] {
  const needing = new Set(inbox.needsYou);
  return inbox.items
    .filter((item) => !item.resident && item.runtime !== null && (isActiveSession(item) || needing.has(item.taskId)))
    .sort(byLaunch);
}

/**
 * The residents `ctrl+x r 1` to `9` open: every resident still looping, in the daemon's order (oldest
 * launch first), which is how the dashboard's drawer and its ⌥1 to ⌥9 number them. One that needs you
 * keeps its number, as a session does.
 */
export function numberedResidents(residents: readonly HomeDispatchResident[]): HomeDispatchResident[] {
  return residents.filter((run) => run.loopState !== "ended");
}

/**
 * Whether an item is an active session: its agent is at work (`running`) in a session the daemon's
 * registry still holds.
 *
 * `state` alone is not enough. The daemon derives it from the task and its workflow run, never from
 * the session process, so a task finished in the last seven days reads `ready` and one failed in the
 * last day reads `failed` long after their sessions are gone. `runtime` is the registry's answer
 * (`session?.runtime`, null once the session is evicted), the one liveness fact on the wire.
 */
export function isActiveSession(item: Pick<HomeDispatchInboxItem, "state" | "runtime">): boolean {
  return item.state === "running" && item.runtime !== null;
}

/**
 * Whether an item is waiting in the backlog. The daemon derives `queued` from a backlog task Foreman
 * may start (autopilot on) and `shelved` from one it may not (autopilot off), so the state is the
 * whole answer. A task the operator stopped on purpose is `shelved` too: parked, and it resumes only
 * when they say so.
 */
export function isBacklog(item: Pick<HomeDispatchInboxItem, "state">): boolean {
  return item.state === "queued" || item.state === "shelved";
}

/** Whether Foreman will start a backlog item by itself: autopilot is on exactly when it is `queued`. */
export function autopilotOn(item: Pick<HomeDispatchInboxItem, "state">): boolean {
  return item.state === "queued";
}

/**
 * Splits the daemon's inbox and residents into Needs you, Running, Backlog and Residents. Each item appears
 * in at most one section.
 *
 * - **Needs you** is the daemon's own `needsYou` list, in the daemon's order. It is not re-derived
 *   from `state`: the daemon also counts a blocked run and a resident with a request as needing the
 *   person, and that rule lives in one place (`inboxStateFor` and `needsYouOrder`, which ask the
 *   dashboard's `workflowRunWaitsOnOperator` whether a person owes a run anything). A question on a
 *   task whose session is gone is still owed an answer, so it stays. The banner counts tasks in `waiting`
 *   plus `blocked`, the same two states, one per task, so a task with two pending requests is one in the
 *   banner and two here.
 * - **Running** sessions are the remaining non-resident active sessions (`isActiveSession`), most recently
 *   changed first, or oldest launch first while the keyboard shortcuts number them (`launchOrder`).
 *   Backlog, failed and orphaned tasks are left out, and so are finished ones.
 * - **Backlog** is the remaining non-resident tasks that have not started (`isBacklog`): autopilot on
 *   first, in the queue's order, then autopilot off, most recently changed first.
 * - **Residents** are the resident runs still looping and not already in Needs you, in the daemon's
 *   order (oldest launch first, as the dashboard's drawer and its keyboard shortcuts number them).
 */
export function groupInbox(inbox: Pick<HomeDispatchInbox, "items" | "needsYou">, residents: readonly HomeDispatchResident[], options: GroupOptions = {}): InboxSections {
  const byId = new Map(inbox.items.map((item) => [item.taskId, item]));
  // A retro's memory review is answered in the retro band above the prompt (`retro-band.ts`), so it is
  // not listed here: the daemon marks it (`pending.retroReview`), and the dashboard still answers it.
  const inRetroBand = (id: string): boolean => byId.get(id)?.pending?.retroReview === true;
  const needing = new Set(inbox.needsYou.filter((id) => !inRetroBand(id)));

  const needsYou = inbox.needsYou.flatMap((id) => {
    const item = byId.get(id);
    return item && !inRetroBand(id) ? [item] : [];
  });

  // The worker that filed a retro's review is still a live session, so it keeps its row on Running while the
  // review waits in the band: otherwise it would be listed nowhere.
  const sessions = inbox.items
    .filter((item) => !needing.has(item.taskId) && !item.resident && (isActiveSession(item) || (inRetroBand(item.taskId) && item.runtime !== null)))
    .sort(options.launchOrder ? byLaunch : (a, b) => b.changedAt - a.changedAt || a.title.localeCompare(b.title));

  const backlog = inbox.items
    .filter((item) => !needing.has(item.taskId) && !item.resident && isBacklog(item))
    .sort(
      (a, b) =>
        Number(autopilotOn(b)) - Number(autopilotOn(a)) ||
        (a.queuePosition ?? Infinity) - (b.queuePosition ?? Infinity) ||
        b.changedAt - a.changedAt ||
        a.title.localeCompare(b.title),
    );

  const residentsNeeding = new Set(needsYou.flatMap((item) => (item.resident ? [item.resident.runId] : [])));
  const looping = residents.filter((run) => run.loopState !== "ended" && !run.needsYou && !residentsNeeding.has(run.runId));

  const numbered = { sessions: numberedSessions(inbox), residents: numberedResidents(residents) };
  return { needsYou, sessions, backlog, residents: looping, items: [...inbox.items], numbered };
}

export function tabCount(sections: InboxSections, tab: InboxTab): number {
  switch (tab) {
    case "sessions":
      return sections.sessions.length;
    case "backlog":
      return sections.backlog.length;
    case "needs-you":
      return sections.needsYou.length;
    case "residents":
      return sections.residents.length;
  }
}

/** The inbox item the followed task is, when the latest inbox still lists it, and whether it needs the person. */
export function followedItem(sections: InboxSections | null, taskId: string): { item: HomeDispatchInboxItem; needsYou: boolean } | null {
  if (!sections) return null;
  const item = sections.items.find((candidate) => candidate.taskId === taskId);
  if (!item) return null;
  return { item, needsYou: sections.needsYou.some((needing) => needing.taskId === taskId) };
}

type Pending = NonNullable<HomeDispatchInboxItem["pending"]>;

/**
 * Whether the pane answers an item in place, as v1's Needs you does: a question or a resident's
 * request the dashboard does not keep for itself. Plans are decided (`approvable`), not answered;
 * reviews and dashboard-only asks are neither.
 *
 * With `multiSelect`, a question that takes several of its options is answerable too. The daemon keeps
 * such a question `dashboardOnly` for a mod too old to send several.
 */
export function answerable(item: HomeDispatchInboxItem, multiSelect = false): item is HomeDispatchInboxItem & { pending: Pending } {
  if (item.pending === undefined || !isQuestionLike(item.pending.kind)) return false;
  return !item.pending.dashboardOnly || (multiSelect && takesSeveral(item.pending));
}

export function takesSeveral(pending: Pick<Pending, "multiSelect" | "options">): boolean {
  return pending.multiSelect === true && (pending.options?.length ?? 0) > 0;
}

/**
 * Whether the pane decides a plan in place, as v1's Needs you does: a plan the dashboard does not
 * keep for itself, at a revision the decision can name. Approval is sent for that revision only.
 */
export function approvable(item: HomeDispatchInboxItem): item is HomeDispatchInboxItem & { pending: Pending & { revisionHash: string } } {
  return item.pending !== undefined && !item.pending.dashboardOnly && item.pending.kind === "plan" && Boolean(item.pending.revisionHash);
}

/**
 * Whether the run's card has a fix the person can run from the pane. The one test for "this card
 * needs attention for its run": a spent repair budget is a warning only when something can be done
 * about it here.
 */
export function hasRunnableFix(run: Pick<NonNullable<HomeDispatchInboxItem["run"]>, "fixes"> | undefined): boolean {
  return (run?.fixes ?? []).some((fix) => fix.runnable);
}

/** The first eight characters of a plan revision, as v1 names one to the person. */
export function shortRevision(revisionHash: string): string {
  return plain(revisionHash).slice(0, 8);
}

/** One ask at one revision, as v1 keys what it has answered: a revised ask under one review is a new ask. */
export function askKey(pending: Pick<Pending, "reviewId" | "revisionHash">): string {
  return `${pending.reviewId}@${pending.revisionHash ?? ""}`;
}

/**
 * The sections with every ask the person has answered taken out of Needs you, so an answer shows at
 * once rather than at the daemon's next read. The daemon stops listing it soon after.
 */
export function withoutAnswered(sections: InboxSections, answered: ReadonlySet<string>): InboxSections {
  if (answered.size === 0) return sections;
  return { ...sections, needsYou: sections.needsYou.filter((item) => !(item.pending && answered.has(askKey(item.pending)))) };
}

/** What the pane may ask of a resident: the daemon's list, never a second one. */
export type ResidentAction = (typeof HOME_DISPATCH_RESIDENT_ACTIONS)[number];

/**
 * The actions a resident's state allows, in the order they are drawn, mirroring v1's pane and the
 * daemon's loop: Run now unless a turn is already under way (working or compacting) or a run is
 * already requested, Pause while it loops, Resume while it is paused, and nothing once it has ended.
 * Run now on a paused resident resumes it first, as the daemon does.
 */
export function residentActions(run: Pick<HomeDispatchResident, "loopState" | "runRequestedAt">): ResidentAction[] {
  switch (run.loopState) {
    case "ended":
      return [];
    case "paused":
      return run.runRequestedAt === null ? ["run-now", "resume"] : ["resume"];
    case "waiting":
      return run.runRequestedAt === null ? ["run-now", "pause"] : ["pause"];
    case "working":
    case "compacting":
      return ["pause"];
  }
}

export { dotted } from "../../mod/pane/text.ts";

/**
 * How long something has taken, as a card reads it: `<1m`, `12m`, `3h 5m`, `2d 4h`. Coarser as it
 * grows, because a person scanning a list reads the leading unit and nothing after the second.
 */
export function durationLabel(ms: number): string {
  const minutes = Math.floor(Math.max(0, ms) / 60_000);
  if (minutes < 1) return "<1m";
  if (minutes < 60) return `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return minutes % 60 === 0 ? `${hours}h` : `${hours}h ${minutes % 60}m`;
  const days = Math.floor(hours / 24);
  return hours % 24 === 0 ? `${days}d` : `${days}d ${hours % 24}h`;
}

/** What a Needs you item is waiting on, as a few words. */
export const PENDING_LABEL: Readonly<Record<NonNullable<HomeDispatchInboxItem["pending"]>["kind"], string>> = {
  question: "question",
  plan: "plan to approve",
  "plan-decisions": "plan decisions",
  diff: "diff to review",
  "plan-review": "plan review",
  "resident-request": "resident request",
};
