import type { HomeDispatchForeman, HomeDispatchInbox, InboxState } from "@shared/home-dispatch.ts";
import { backlogOf, needsYouOf } from "@shared/session-figures.ts";
import { TASK_KINDS, type TaskKind } from "@shared/types.ts";

/**
 * What the mod knows about the daemon right now, in the words the banner shows. Every component
 * reads this one value, so the banner and the panel can never disagree about Mission Control.
 *
 * - `connecting`: no answer yet this session.
 * - `healthy`: the daemon answered and the counts are current.
 * - `degraded`: the daemon answered but cannot serve the mod (see `degradedBy`).
 * - `unreachable`: nothing answered at the daemon's address.
 * - `off`: the headless-mode preview flag is off, so the mod shows nothing.
 */
export type DaemonHealth = "connecting" | "healthy" | "degraded" | "unreachable" | "off";

/**
 * Why a daemon that answered is `degraded`: it refused the token, its reply was an error or
 * unreadable, or it needs a newer mod than this one (`minModApi`, see `version.ts`).
 */
export type DegradedBy = "token" | "error" | "modApi";

/**
 * Foreman, the daemon's autopilot worker: `running` (a worker leads it), `stopped` (switched on but
 * nothing leads it, the case worth seeing) or `off`.
 */
export type ForemanState = "running" | "stopped" | "off";

/** The three numbers the banner shows, worded the way an operator thinks about them. */
export interface MissionCounts {
  /** Tasks whose agent is working. */
  running: number;
  /**
   * A count of tasks, one per task, in the two states the daemon's Needs you list holds: waiting on
   * the person's answer (`waiting`) and a workflow run only a person can move (`blocked`). The pane's
   * tab count is the length of that list, which has one entry per pending request, so a task with
   * two pending questions counts once here and appears twice in the pane.
   */
  needsYou: number;
  /**
   * Every backlog task, whether autopilot will dispatch it (`queued`) or it is disabled (`shelved`).
   * `shelved` also holds a hibernated task, which this count cannot yet tell apart.
   */
  backlog: number;
}

/**
 * The live sessions by kind, as the daemon counted them: `total` is the sum of `kinds`, and the daemon
 * sends every kind (`SESSION_FIGURE_KINDS`), so a kind the banner does not know reads as zero. Keyed
 * by string because the mod's stored state type cannot restate the kind set.
 */
export interface SessionCounts {
  total: number;
  kinds: Record<string, number>;
}

/** The task kinds the banner counts, from the shared registry. Chat is a conversation, not work on the go, so it is not counted. The banner's own `ROW_ORDER` says how they are drawn. */
export type CountedKind = Exclude<TaskKind, "chat">;
export const COUNTED_KINDS: readonly CountedKind[] = TASK_KINDS.filter((kind): kind is CountedKind => kind !== "chat");

/** Open tasks of each counted kind. */
export type KindCounts = Record<CountedKind, number>;

/**
 * The states of a task that is not finished: an agent is on it, it waits on the person or a stuck
 * run, or it sits in the backlog. `ready` and `failed` tasks are done, for now, and are not counted.
 */
const OPEN_STATES: readonly InboxState[] = ["running", "waiting", "blocked", "queued", "shelved"];

/** Where the mod reaches the daemon (`http://127.0.0.1:<port>`), known from the environment before any request. */
interface StatusBase {
  daemonUrl: string;
}

/** The daemon answered and the counts are current; the only status that carries any, so no component can draw a stale count. */
export interface HealthyStatus extends StatusBase {
  health: "healthy";
  counts: MissionCounts;
  /** Open tasks by kind, null from a daemon too old to say. */
  kinds: KindCounts | null;
  /**
   * The live sessions by kind, which the banner's `N sessions` and second row read. Null from a daemon
   * too old to send them: the banner then falls back to `counts.running` and `kinds`.
   */
  sessions: SessionCounts | null;
  /** Null from a daemon too old to say. */
  foreman: ForemanState | null;
}

/** The daemon answered but cannot serve the mod, and says why. */
export interface DegradedStatus extends StatusBase {
  health: "degraded";
  degradedBy: DegradedBy;
}

/** No counts: no answer yet, nothing answering, or the preview flag off. */
export interface UncountedStatus extends StatusBase {
  health: "connecting" | "unreachable" | "off";
}

/**
 * One value per health, so the fields that only make sense for one health exist only on its member:
 * a status that is not `healthy` has no counts to misread, and only a `degraded` one has `degradedBy`.
 */
export type MissionStatus = HealthyStatus | DegradedStatus | UncountedStatus;

export function initialStatus(daemonUrl: string): MissionStatus {
  return { health: "connecting", daemonUrl };
}

/** What is drawn before `session.start` has said where the daemon is. */
export const INITIAL_STATUS: MissionStatus = initialStatus("");

/**
 * Maps the inbox's per-state counts onto the banner's three groups. The counts cover every task,
 * whoever started it (`buildInbox` counts before it filters the items), and, unlike the inbox's
 * `global` block and the registration answer's, they include `shelved`.
 */
export function countsFromInbox(counts: HomeDispatchInbox["counts"]): MissionCounts {
  return {
    running: counts.running,
    needsYou: needsYouOf(counts),
    backlog: backlogOf(counts),
  };
}

/** Open tasks of each counted kind, from the inbox's per-kind counts, or null from a daemon that does not send them. */
export function kindsFromInbox(kindCounts: HomeDispatchInbox["kindCounts"]): KindCounts | null {
  if (!kindCounts) return null;
  const open = (kind: CountedKind) => OPEN_STATES.reduce((n, state) => n + kindCounts[kind][state], 0);
  return Object.fromEntries(COUNTED_KINDS.map((kind) => [kind, open(kind)])) as KindCounts;
}

/** The inbox's live-session figures, or null from a daemon that does not send them. */
export function sessionsFromInbox(sessions: HomeDispatchInbox["sessions"]): SessionCounts | null {
  return sessions ? { total: sessions.total, kinds: { ...sessions.kinds } } : null;
}

export function foremanStateOf(foreman: HomeDispatchForeman | undefined): ForemanState | null {
  if (!foreman) return null;
  if (foreman.running) return "running";
  return foreman.enabled ? "stopped" : "off";
}

const sameCounts = (a: MissionCounts, b: MissionCounts): boolean =>
  a.running === b.running && a.needsYou === b.needsYou && a.backlog === b.backlog;

const sameKinds = (a: KindCounts | null, b: KindCounts | null): boolean =>
  a === null || b === null ? a === b : COUNTED_KINDS.every((k) => a[k] === b[k]);

const sameSessions = (a: SessionCounts | null, b: SessionCounts | null): boolean =>
  a === null || b === null
    ? a === b
    : a.total === b.total && new Set([...Object.keys(a.kinds), ...Object.keys(b.kinds)]).size === Object.keys(a.kinds).length
      && Object.keys(a.kinds).every((k) => a.kinds[k] === b.kinds[k]);

/** Whether two statuses would draw the same, so the poller writes `$.state` only on a real change. */
export function sameStatus(a: MissionStatus, b: MissionStatus): boolean {
  if (a.daemonUrl !== b.daemonUrl) return false;
  switch (a.health) {
    case "healthy":
      return b.health === "healthy" && a.foreman === b.foreman && sameCounts(a.counts, b.counts) && sameKinds(a.kinds, b.kinds) && sameSessions(a.sessions, b.sessions);
    case "degraded":
      return b.health === "degraded" && a.degradedBy === b.degradedBy;
    case "connecting":
    case "unreachable":
    case "off":
      return a.health === b.health;
  }
}
