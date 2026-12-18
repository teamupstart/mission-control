import type { HomeDispatchInbox, HomeDispatchInboxItem, InboxState } from "@shared/home-dispatch.ts";

/**
 * What changed in the inbox between two polls, worded for a toast. Pure: the poller keeps the
 * previous snapshot and hands the new items in, `register.ts` shows what comes out.
 *
 * Three things are worth interrupting for, each a task newly arriving in a state:
 * - `needsYou`: a task begins waiting on the person's answer.
 * - `started`: a task begins running, new or taken off the backlog. A task that resumes after the
 *   person answered it was already started, so it is not announced again.
 * - `backlog`: a task is added to the backlog, queued or shelved.
 * - `failed`: a task fails.
 * - `ready`: a task becomes ready to ship, its pull request waiting on the person.
 */
export type NoticeKind = "needsYou" | "failed" | "ready" | "started" | "backlog";

/** Every kind, in the order its toast is shown: what wants the person first. */
export const NOTICE_KINDS = ["needsYou", "failed", "ready", "started", "backlog"] as const satisfies readonly NoticeKind[];

export interface Notice {
  kind: NoticeKind;
  /** The titles of the tasks behind it, oldest change first, so the toast can name them. */
  titles: readonly string[];
  /**
   * For `ready`: how many of those tasks have a retro worth running, as the daemon's offer says.
   * Absent for every other kind, and when none has one, so the toast says nothing of retros.
   */
  retro?: number;
  /**
   * For `needsYou`: how many of those requests are a retro's memory review, answered in the retro band
   * rather than the pane or the answer dialog. Absent for every other kind, and when none is one.
   */
  retroReview?: number;
}

/** What the last poll saw of one task: its state, and the review it waited on, so a replaced question is told from the same one. */
export interface SeenTask {
  state: InboxState;
  ask: string | null;
}

/** Each task as the last poll saw it, by task id. */
export type InboxSnapshot = ReadonlyMap<string, SeenTask>;

type Item = Pick<HomeDispatchInboxItem, "taskId" | "title" | "state" | "changedAt" | "pending"> & Partial<Pick<HomeDispatchInboxItem, "retro">>;

const askOf = (item: Pick<Item, "state" | "pending">): string | null => (item.state === "waiting" ? (item.pending?.reviewId ?? null) : null);

export function snapshotOf(inbox: { items: readonly Pick<Item, "taskId" | "state" | "pending">[] }): InboxSnapshot {
  return new Map(inbox.items.map((item) => [item.taskId, { state: item.state, ask: askOf(item) }]));
}

const BACKLOG_STATES: ReadonlySet<InboxState> = new Set<InboxState>(["queued", "shelved"]);

function noticeFor(item: Item, seen: SeenTask | undefined, knownAsks: ReadonlySet<string>): NoticeKind | null {
  const before = seen?.state;
  // A question answered and replaced by another between two polls leaves the task `waiting` both
  // times; the review it waits on is what tells a new ask from the one already announced. A review
  // the last poll already listed (as a row of its own) is not new when it becomes this task's.
  const ask = askOf(item);
  if (item.state === "waiting" && before === "waiting") return ask !== null && seen?.ask != null && ask !== seen.ask && !knownAsks.has(ask) ? "needsYou" : null;
  if (item.state === before) return null;
  if (item.state === "waiting") return "needsYou";
  // As v1: a task first read as ready or failed was not seen becoming so, and is not announced.
  if (item.state === "failed") return before === undefined ? null : "failed";
  if (item.state === "ready") return before === undefined ? null : "ready";
  if (item.state === "running") return before === undefined || BACKLOG_STATES.has(before) ? "started" : null;
  // Moving into the backlog from another state (a paused task) is not an addition.
  if (BACKLOG_STATES.has(item.state)) return before === undefined ? "backlog" : null;
  return null;
}

/**
 * The notices for `inbox` given the `previous` snapshot, one per kind that has any. With no previous
 * snapshot (the first poll, or the first after the daemon went away) there is nothing to compare
 * with, so nothing is announced: opening a session must not announce the work already there.
 */
export function noticesBetween(previous: InboxSnapshot | null, inbox: { items: readonly Item[] }): Notice[] {
  if (!previous) return [];
  const titles = new Map<NoticeKind, string[]>();
  let retro = 0;
  let retroReview = 0;
  const knownAsks = new Set([...previous.values()].flatMap((seen) => (seen.ask === null ? [] : [seen.ask])));
  for (const item of [...inbox.items].sort((a, b) => a.changedAt - b.changedAt)) {
    const kind = noticeFor(item, previous.get(item.taskId), knownAsks);
    if (!kind) continue;
    if (kind === "ready" && item.retro) retro += 1;
    if (kind === "needsYou" && item.pending?.retroReview === true) retroReview += 1;
    const found = titles.get(kind);
    if (found) found.push(item.title);
    else titles.set(kind, [item.title]);
  }
  return NOTICE_KINDS.flatMap((kind) => {
    const found = titles.get(kind);
    return found
      ? [{ kind, titles: found, ...(kind === "ready" && retro > 0 ? { retro } : {}), ...(kind === "needsYou" && retroReview > 0 ? { retroReview } : {}) }]
      : [];
  });
}

/**
 * One key per ask waiting on the person: the task and the review it waits on, as v1 keys one. A
 * question replaced under the same task is a new ask; the same one read on every poll is not.
 */
export function askKeys(inbox: Pick<HomeDispatchInbox, "items" | "needsYou">): Set<string> {
  const byId = new Map(inbox.items.map((item) => [item.taskId, item]));
  const keys = new Set<string>();
  for (const id of inbox.needsYou) {
    const item = byId.get(id);
    // A retro's memory review is the retro band's, not the pane's, so it does not open the pane.
    if (item && item.pending?.retroReview !== true) keys.add(`${item.taskId}:${item.pending?.reviewId ?? item.state}`);
  }
  return keys;
}

/**
 * The asks in `now` not in `previous`: what newly needs the person, so the pane opens once per ask
 * and a pane the person closed is not opened again for the same one. With no `previous` (the first
 * read) nothing is new, so a session never opens the pane for work already waiting.
 */
export function freshAsks(previous: ReadonlySet<string> | null, now: ReadonlySet<string>): string[] {
  if (!previous) return [];
  return [...now].filter((key) => !previous.has(key));
}

/** The longest a title may run in a toast before it is cut. */
const TITLE_CELLS = 48;

const clip = (title: string): string => (title.length > TITLE_CELLS ? `${title.slice(0, TITLE_CELLS - 1)}…` : title);

const WORDING: Record<NoticeKind, { one: string; many: (n: number) => string }> = {
  needsYou: { one: "Needs you", many: (n) => `${n} requests need you` },
  failed: { one: "Failed", many: (n) => `${n} tasks failed` },
  ready: { one: "Ready to ship", many: (n) => `${n} tasks ready to ship` },
  started: { one: "Started", many: (n) => `${n} tasks started` },
  backlog: { one: "Added to backlog", many: (n) => `${n} tasks added to the backlog` },
};

/** One line for a toast: the task's title when one task changed, else how many. */
export function noticeText(notice: Notice): string {
  const [only] = notice.titles;
  const line = notice.titles.length === 1 && only !== undefined
    ? `${WORDING[notice.kind].one}: ${clip(only)}`
    : WORDING[notice.kind].many(notice.titles.length);
  const where = "/mission-control-retros";
  // A retro's memory review is answered in the retro band, so the toast says where.
  if (notice.kind === "needsYou" && notice.retroReview) {
    return notice.retroReview === notice.titles.length
      ? `${line} · retro review: ${where}`
      : `${line} · ${notice.retroReview} of them retro ${notice.retroReview === 1 ? "review" : "reviews"}: ${where}`;
  }
  // The retro rides on the ready notice: no toast of its own.
  if (notice.kind !== "ready" || !notice.retro) return line;
  return notice.titles.length === 1 ? `${line} · retro worth running: ${where}` : `${line} · retro worth running on ${notice.retro}: ${where}`;
}
