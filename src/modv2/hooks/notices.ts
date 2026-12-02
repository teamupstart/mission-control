import type { HomeDispatchInboxItem, InboxState } from "@shared/home-dispatch.ts";

/**
 * What changed in the inbox between two polls, worded for a toast. Pure: the poller keeps the
 * previous snapshot and hands the new items in, `register.ts` shows what comes out.
 *
 * Three things are worth interrupting for, each a task newly arriving in a state:
 * - `needsYou`: a task begins waiting on the person's answer.
 * - `started`: a task begins running, new or taken off the backlog. A task that resumes after the
 *   person answered it was already started, so it is not announced again.
 * - `backlog`: a task is added to the backlog, queued or shelved.
 */
export type NoticeKind = "needsYou" | "started" | "backlog";

/** Every kind, in the order its toast is shown: what wants the person first. */
export const NOTICE_KINDS = ["needsYou", "started", "backlog"] as const satisfies readonly NoticeKind[];

export interface Notice {
  kind: NoticeKind;
  /** The titles of the tasks behind it, oldest change first, so the toast can name them. */
  titles: readonly string[];
}

/** Each task's state at the last poll, by task id. */
export type InboxSnapshot = ReadonlyMap<string, InboxState>;

type Item = Pick<HomeDispatchInboxItem, "taskId" | "title" | "state" | "changedAt">;

export function snapshotOf(inbox: { items: readonly Pick<Item, "taskId" | "state">[] }): InboxSnapshot {
  return new Map(inbox.items.map((item) => [item.taskId, item.state]));
}

const BACKLOG_STATES: ReadonlySet<InboxState> = new Set<InboxState>(["queued", "shelved"]);

function noticeFor(item: Item, before: InboxState | undefined): NoticeKind | null {
  if (item.state === before) return null;
  if (item.state === "waiting") return "needsYou";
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
  for (const item of [...inbox.items].sort((a, b) => a.changedAt - b.changedAt)) {
    const kind = noticeFor(item, previous.get(item.taskId));
    if (kind) titles.set(kind, [...(titles.get(kind) ?? []), item.title]);
  }
  return NOTICE_KINDS.flatMap((kind) => {
    const found = titles.get(kind);
    return found ? [{ kind, titles: found }] : [];
  });
}

/** The longest a title may run in a toast before it is cut. */
const TITLE_CELLS = 48;

const clip = (title: string): string => (title.length > TITLE_CELLS ? `${title.slice(0, TITLE_CELLS - 1)}…` : title);

const WORDING: Record<NoticeKind, { one: string; many: (n: number) => string }> = {
  needsYou: { one: "Needs you", many: (n) => `${n} tasks need you` },
  started: { one: "Started", many: (n) => `${n} tasks started` },
  backlog: { one: "Added to backlog", many: (n) => `${n} tasks added to the backlog` },
};

/** One line for a toast: the task's title when one task changed, else how many. */
export function noticeText(notice: Notice): string {
  const [only] = notice.titles;
  return notice.titles.length === 1 && only !== undefined
    ? `${WORDING[notice.kind].one}: ${clip(only)}`
    : WORDING[notice.kind].many(notice.titles.length);
}
