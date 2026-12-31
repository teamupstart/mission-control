// The alert engine: turn session state transitions into notifications. Pure and
// unit-tested - callers just deliver what this produces. Reuses the shared
// bucketing so "who needs you" matches the report exactly.
//
// Lives in shared/ because away mode made the daemon a consumer too: the stall
// detector runs server-side (sessionEqual excludes lastActivity from the SSE
// change comparison, so the client cannot see a session go quiet), and the away
// buffer folds these same alerts into the return digest.
//
// DETECTION IS UNCONDITIONAL. This engine used to take an `afk` flag and emit the
// informational kinds only when it was set, which is backwards: it made away mode
// *louder* than being at the desk. Detection now always reports everything that
// happened, and DELIVERY decides what is worth interrupting for (see
// deliverable/bufferable below). That inversion is the whole point of away mode.

import { agentKeepsWorking, confirmedWorking, openQuestionCount } from "./async-input.ts";
import { agentDisplayName, agentNameLabel, sessionDisplayNameInput, type ResidentNameSource } from "./display-name.ts";
import type { ReviewItem, Session, Task } from "./types.ts";
import { reportAuthorLabel, reportToRead, type ReportItem } from "./reports.ts";
import { goalLine } from "./goal.ts";
import {
  activePaneDialog,
  dialogIdentity,
  paneDialogReason,
  reportBucket,
} from "./session.ts";
import { newWrapupAsk, wrapupAskCopy } from "./queue.ts";
import { workflowOwnsNextMove, type Stall } from "./stall.ts";
import { workflowEngineOf, type WorkflowRunRepeatOffender, type WorkflowRunSummary } from "./workflow.ts";
import { liveWorkflowAttention, type WorkflowAttention } from "./workflow-attention.ts";
import { workflowNameOf } from "./workflow-v2/label.ts";
import type { WorkflowAlerts } from "./protocol.ts";
import { systemAlertItemId, type SystemNotification } from "./system-notifications.ts";
import { blockedPhaseClause } from "./workflow-lifecycle.ts";
import { ensembleIsTerminal, type EnsembleSummary } from "./ensemble.ts";
import {
  pipelineCommissionAttentionEntries,
  type PipelineCommission,
  type PipelineRun,
} from "./pipeline.ts";

export type AlertKind =
  | "needs-input"
  | "review"
  | "task-done"
  | "task-failed"
  | "idle"
  | "stuck"
  | "foreman"
  | "workflow"
  | "workflow-attention"
  /**
   * A workflow member has failed the same work several rounds running.
   *
   * Its own kind rather than another `workflow` transition because it is not a transition at
   * all: the run is progressing normally by every status it reports, and the thing worth
   * saying is that the progress is circular. It became worth SAYING when repair rounds stopped
   * needing a human click - a `resumptionPolicy: "auto"` run can spend its entire repair
   * budget with nobody watching, and five rounds of the same Persona rejecting the same change
   * is a loop to interrupt, not a digest line.
   */
  | "workflow-repeat"
  | "ensemble"
  | "pipeline"
  /**
   * An agent posted a report and has since stopped or kept working. Raised once,
   * on the report's announce stamp, never on the post itself: the post happens mid-turn, so only
   * the stamp knows whether to say "back" or "posted a report".
   */
  | "report"
  /**
   * Mission Control raised an alert about itself (`system-notifications`), or one it already
   * raised now reports a different problem. Repeats of the same problem say nothing new.
   */
  | "system-alert"
  /**
   * An achievement unlocked while away. Never raised by `detectAlerts` and never delivered: the
   * daemon folds one per unlock into the open away window, only so the away card's summary
   * counts it. The return digest reads achievements from their own store.
   */
  | "achievement";
export type AlertSeverity = "attention" | "info";

/**
 * Which "What notifies you" switch an alert answers to. Only these kinds of
 * item have a switch; an alert without a class is delivered exactly as `deliverable` decides.
 */
export type AlertNotifyClass = "blocking-question" | "filed-question" | "report" | "stuck" | "system-alert";

/** The notify switches, as `ui.alerts.notify` stores them. */
export interface NotifySwitches {
  blockingQuestions: boolean;
  filedQuestions: boolean;
  reports: boolean;
  stuck: boolean;
  /** Opt in: the one switch that ships off. */
  systemAlerts: boolean;
}

const SWITCH_FOR: Record<AlertNotifyClass, keyof NotifySwitches> = {
  "blocking-question": "blockingQuestions",
  "filed-question": "filedQuestions",
  report: "reports",
  stuck: "stuck",
  "system-alert": "systemAlerts",
};

export interface Alert {
  /** Session transition titles retained by Away until the digest is displayed. */
  sessionTitles?: { spoken: string; fallback: string };
  /** Stable per (kind, subject) so a repeat replaces its toast via the Notification tag. */
  id: string;
  kind: AlertKind;
  title: string;
  body: string;
  sessionId: string | null;
  workflowRunId?: string | null;
  workflowNeed?: WorkflowAttention["need"];
  /** The occurrence that owns a live workflow notification. */
  workflowStopKey?: string;
  /** The ensemble a `kind === "ensemble"` alert points at, for deep-linking its toast. */
  ensembleId?: string | null;
  /** The switch that may silence this alert; absent for every kind that has none. */
  notify?: AlertNotifyClass;
  /** The report a `kind === "report"` alert announces, which its notification opens. */
  reportId?: string;
  /** The alert a `kind === "system-alert"` alert announces, which its notification opens in the inbox. */
  systemNotificationId?: string;
  /**
   * The display name a `kind === "report"` alert was raised under, the one the report stored when
   * it was posted. The Away digest names who posted from it.
   */
  agentName?: string;
  /**
   * The author key a `kind === "report"` alert's report carries (`ReportAuthor.key`), which a
   * mute is keyed by: `shouldDeliver` delivers nothing for a muted author.
   */
  authorKey?: string;
  severity: AlertSeverity;
}

export interface AlertScope {
  sessions: Session[];
  tasks: Task[];
  /** Existing review snapshot, used to describe the newest pending ask in its toast. */
  reviews?: ReviewItem[];
  /**
   * Currently-stalled sessions, from the daemon's stall detector. Optional because
   * nothing but the daemon can COMPUTE it - the elapsed-time signal never reaches
   * the client, which fetches the result instead (see useStalls) - so a scope built
   * before that read lands simply carries no stalls and emits no `stuck` alerts.
   */
  stalls?: Stall[];
  workflowRuns?: WorkflowRunSummary[];
  /** Desktop workflow alerts use the current stop. Away keeps its transition history. */
  liveWorkflowAttention?: boolean;
  /**
   * Workflow members failing consecutive rounds, from the daemon's own derivation.
   *
   * On its own channel for the reason `stalls` is: nothing but the daemon can COMPUTE it. The
   * derivation walks every submission and attempt of a run, which is why it lives on
   * `WorkflowRunDetail` and deliberately NOT on `WorkflowRunSummary` - summaries travel over
   * SSE for every run in the fleet and must stay compact. Absent therefore means "not read
   * yet", exactly as it does for stalls, and a scope without it emits no repeat alerts rather
   * than reporting every offender as newly resolved.
   */
  workflowRepeatOffenders?: WorkflowRunRepeatOffender[];
  /**
   * The compact ensemble catalog projection, from the same SSE snapshot the rest of the
   * scope comes from. Optional for the reason `workflowRuns` is: a scope built before the
   * first snapshot lands simply carries none and emits no `ensemble` alerts. Only the
   * bounded `EnsembleSummary` enters here - never a member, artifact, patch or evaluation,
   * so an ensemble alert or an Away digest can never carry run detail.
   */
  ensembleSummaries?: EnsembleSummary[];
  pipelineCommissions?: PipelineCommission[];
  pipelineRuns?: PipelineRun[];
  /**
   * The live resident runs. Its presence is what makes an alert title name its agent by
   * `agentDisplayName`; absent, a title names the task or session. Both callers pass it, so a
   * toast and an Away digest line name one agent alike.
   */
  names?: readonly ResidentNameSource[];
  /**
   * The `voice` flag: whether a call sign or reference name may name an agent in `names`'s rule.
   * Absent reads as off, so a title names an agent as it did before voice. Both callers pass it
   * from the same flag, for the reason `names` gives.
   */
  spokenNames?: boolean;
  /**
   * Agent reports waiting to be read. Absent means not read, exactly as for `stalls`: a scope
   * without it raises no report alert, and the first scope that has it announces only a report
   * posted after the previous scope's `takenAt`, so nothing already waiting is announced.
   */
  reports?: readonly ReportItem[];
  /**
   * Mission Control's open system alerts. Absent while `system-notifications` is off, exactly as
   * for `stalls`: the first scope that has them is the baseline, so turning the flag on announces
   * nothing that was already open.
   */
  systemNotifications?: readonly SystemNotification[];
  /**
   * When this scope was read. A report can be posted and stamped between two scopes - between
   * two of the Away watcher's timed reads, or inside one batch of the dashboard's events when an
   * agent stops right after posting - so a report the previous scope did not hold, stamped after
   * that scope was read, is news. Unset, such a report never is. Both clocks are this machine's:
   * the daemon writes `announcedAt`, and the dashboard it serves reads the same clock, because
   * the daemon listens on 127.0.0.1 only and refuses a non-loopback Host on `/api/*` and
   * `/events` (`requireLoopback`), so no dashboard runs on another machine.
   */
  takenAt?: number;
}

/**
 * Whether an alert is worth interrupting a human for, even mid-coffee.
 *
 * Attention alerts mean something is BLOCKED on you and will not proceed until you
 * act; info alerts are things that happened and can wait for the digest. Away mode
 * delivers the former and buffers the latter.
 */
export function deliverable(a: Alert): boolean {
  return a.severity === "attention";
}

/** Apply only at desktop delivery. Away records every transition regardless of this preference. */
export function workflowAlertDelivered(alert: Alert, setting: WorkflowAlerts, flagOn: boolean): boolean {
  if (!flagOn || (alert.kind !== "workflow" && alert.kind !== "workflow-repeat" && alert.kind !== "workflow-attention")) return true;
  return setting === "all" || (setting === "hard" && alert.workflowNeed !== "stall");
}

export function workflowAttentionStops(scope: AlertScope): ReadonlyMap<string, {
  run: WorkflowRunSummary;
  attention: WorkflowAttention;
}> {
  const sessions = new Map(scope.sessions.map(session => [session.id, session]));
  const stops = new Map<string, { run: WorkflowRunSummary; attention: WorkflowAttention }>();
  for (const run of scope.workflowRuns ?? []) {
    // A V2 run that asks puts a card in the inbox, and that card has its own alert.
    if (workflowEngineOf(run) === "v2") continue;
    const attention = liveWorkflowAttention(run, run.sessionId ? sessions.get(run.sessionId) : undefined);
    if (attention) stops.set(run.id, { run, attention });
  }
  return stops;
}

const WORKFLOW_STOP_TITLES: Record<WorkflowAttention["need"], string> = {
  hard: "blocked",
  owed: "needs your action",
  failed: "failed",
  stall: "stalled",
};

function liveWorkflowAlerts(prev: AlertScope, next: AlertScope): Alert[] {
  const previous = workflowAttentionStops(prev);
  const alerts: Alert[] = [];
  for (const [id, { run, attention }] of workflowAttentionStops(next)) {
    const before = previous.get(id)?.attention;
    if (before?.stopKey === attention.stopKey && before.need === attention.need) continue;
    alerts.push({
      id: `workflow-attention:${attention.stopKey}`,
      kind: "workflow-attention",
      workflowNeed: attention.need,
      workflowStopKey: attention.stopKey,
      title: `${workflowNameOf(run)} ${WORKFLOW_STOP_TITLES[attention.need]}`,
      body: attention.cause,
      sessionId: run.sessionId,
      workflowRunId: id,
      severity: "attention",
    });
  }
  return alerts;
}

/** The complement: what accumulates into the return digest rather than notifying. */
export function bufferable(a: Alert): boolean {
  return !deliverable(a);
}

/**
 * Whether the dashboard raises a notification for an alert: `deliverable`, refined by the
 * "What notifies you" switches and by Away mode.
 *
 * `notify` null makes this exactly `deliverable`. Otherwise an alert carrying a notify class obeys its switch; a report alert is also held while away, where
 * the return digest summarises it instead (the daemon buffers every alert whatever is delivered
 * here). A system alert is opt in, so without switches to read it is never delivered; the inbox
 * and the digest carry it either way. Every alert without a class is delivered exactly as `deliverable` decides, so a stuck
 * session still breaks through Away mode unless its own switch is off. `muted` holds the author
 * keys whose reports are muted (`report_mutes`); a report alert from one of them is never raised.
 */
export function shouldDeliver(
  a: Alert,
  notify: NotifySwitches | null,
  away: boolean,
  muted: ReadonlySet<string> = NO_MUTES,
): boolean {
  if (a.notify === "system-alert" && notify === null) return false;
  if (notify === null || !a.notify) return deliverable(a);
  if (!notify[SWITCH_FOR[a.notify]]) return false;
  // A muted author's report raises nothing, from the moment of the mute. Decided at delivery, so
  // a notification already shown is never withdrawn: it stays clickable and opens its report.
  if (a.notify === "report") return !away && !(a.authorKey !== undefined && muted.has(a.authorKey));
  return deliverable(a);
}

const NO_MUTES: ReadonlySet<string> = new Set();

/**
 * How far a stamp may predate the previous scope's read and still be news. The dashboard builds a
 * scope when it renders, which can be a moment after the daemon stamped a report whose event was
 * still on its way; a stamp older than this was already waiting.
 */
const REPORT_STAMP_IN_FLIGHT_MS = 5_000;

/**
 * Whether a stamped report the previous scope did not hold is news.
 *
 * While the flag was already on (`prev.reports` present), a report it did not hold was posted and
 * stamped between the two reads, so its stamp landing since that read - allowing for an event
 * still in flight - makes it news. When the previous scope carried no reports at all, the window
 * is being handed every report already waiting for the first time, however recently stamped, so
 * only one CREATED since that read, with no allowance, is new; everything else was already
 * waiting.
 */
function unheldReportIsNews(report: ReportItem, prev: AlertScope): boolean {
  if (prev.takenAt === undefined) return false;
  if (!prev.reports) return report.createdAt >= prev.takenAt;
  return report.announcedAt !== null && report.announcedAt >= prev.takenAt - REPORT_STAMP_IN_FLIGHT_MS;
}

/**
 * Whether a report alert is held until this window knows it is not away (the reports switch
 * on): while Away mode is unknown (`away` null, as during a page load) or reads as
 * on. A window's Away state comes from polling, so "on" can be stale - the window may already
 * have been closed from another tab or device - and a report alert is raised once, so dropping it
 * would lose it for good. Every other alert is never held.
 */
export function heldForAway(a: Alert, notify: NotifySwitches | null, away: boolean | null): boolean {
  return away !== false && notify !== null && notify.reports && a.notify === "report";
}

/**
 * Whether a held report's notification is still owed once this window knows it is not away: the
 * report is still waiting to be read and no return digest counted it (that digest already told
 * you). Read it from the daemon's own copy where possible (see `useNotifier`).
 */
export function reportStillOwed(report: ReportItem): boolean {
  return reportToRead(report) && report.countedInDigestAt === null;
}

/** `reportStillOwed` against the reports this window holds, for when the daemon cannot be read. */
export function heldReportStillDue(a: Alert, reports: readonly ReportItem[] | undefined): boolean {
  const report = reports?.find((r) => r.id === a.reportId);
  return report !== undefined && reportStillOwed(report);
}

/**
 * The alert a report's announce stamp raises, worded by the stamp and named by the name the
 * report stored when it was posted, so it reads the same after its session is gone.
 */
export function reportAlert(report: ReportItem, spokenNames?: boolean): Alert {
  const name = reportAuthorLabel(report.author, spokenNames);
  return {
    id: `report:${report.id}`,
    kind: "report",
    title: report.announcedAs === "back"
      ? `${name}'s back: ${report.title}`
      : `${name} posted a report: ${report.title}`,
    body: goalLine(report.body, 240),
    sessionId: report.sessionId,
    reportId: report.id,
    agentName: name,
    authorKey: report.author.key,
    notify: "report",
    severity: "info",
  };
}

function sessionAlertTitle(
  session: Session | undefined, names: readonly ResidentNameSource[] | undefined, voice: boolean | undefined, suffix: string,
): Pick<Alert, "title" | "sessionTitles"> {
  if (!session || !names) return { title: (session?.task?.title || session?.name || "a session") + suffix };
  const fallback = agentDisplayName(sessionDisplayNameInput(session, names)).name + suffix;
  const spoken = agentNameLabel(agentDisplayName(sessionDisplayNameInput(session, names, true))) + suffix;
  return {
    title: voice ? spoken : fallback,
    ...(spoken !== fallback ? { sessionTitles: { spoken, fallback } } : {}),
  };
}

/**
 * The baseline `next` should be diffed against, given that stalls arrive on their
 * own channel and may land after the one the rest of the scope came in on.
 *
 * An absent `stalls` means NOT READ YET, which is not the same as read-and-empty -
 * and the difference decides whether a stall is news. Without this, the dashboard
 * would re-announce every already-stuck session on page load whenever the SSE
 * snapshot won its race against the stalls fetch (and stay quiet when it lost),
 * making a "looks stuck" notification a coin flip on every refresh. Absent stalls
 * are therefore adopted into the baseline rather than read as N new stalls, which is
 * exactly what the snapshot does for every other alert kind.
 */
export function withKnownStalls(prev: AlertScope, next: AlertScope): AlertScope {
  if (prev.stalls !== undefined || next.stalls === undefined) return prev;
  return { ...prev, stalls: next.stalls };
}

/** Stalls keyed for edge-triggering, so a stall that persists doesn't re-alert. */
function stallKeys(scope: AlertScope): Set<string> {
  return new Set((scope.stalls ?? []).map(stallKey));
}

/**
 * One stall's edge-trigger key. An unstarted workflow is keyed on its binding and intent episode,
 * the same identity as its alert id, so a new episode on a session that was already stuck is
 * news, while the same episode growing older, or changing cause, is not: one alert per episode.
 */
function stallKey(st: Stall): string {
  return st.facts?.kind === "workflow-unstarted"
    ? `${st.sessionId}:${st.kind}:${st.facts.bindingId}:${st.facts.episodeKey}`
    : `${st.sessionId}:${st.kind}`;
}

/**
 * The alert id of one stall. An unstarted workflow's names its intent episode, so the away buffer
 * folds every sighting of one episode into one entry: one alert per episode, however often the
 * row clears and returns inside it.
 */
function stuckAlertId(st: Stall): string {
  return st.facts?.kind === "workflow-unstarted"
    ? `stuck:${st.sessionId}:${st.kind}:${st.facts.bindingId}:${st.facts.episodeKey}`
    : `stuck:${st.sessionId}:${st.kind}`;
}

/**
 * The alert one stall implies, whether or not it is new.
 *
 * Split out because the away watcher re-derives it every tick to refresh the wording
 * already sitting in the buffer (see refreshAlerts): a stall alerts ONCE, so without
 * a second reading the digest would describe it in the words it had when the
 * threshold tripped. Deriving both from here means the refreshed line and the alert
 * that announced it can never diverge.
 */
export function stuckAlert(
  st: Stall,
  sessions: Session[],
  names?: readonly ResidentNameSource[],
  spokenNames = false,
): Alert {
  const s = sessions.find((x) => x.id === st.sessionId);
  return {
    id: stuckAlertId(st),
    kind: "stuck",
    ...sessionAlertTitle(s, names, spokenNames, " looks stuck"),
    body: st.reason,
    sessionId: st.sessionId,
    // Spread, so only the one stall kind that HAS a run carries the key. The toast turns
    // this into a `#/runs/:id` deep link, which is where the control that clears a parked
    // round lives - landing on the session instead would leave a reader to work out which
    // of its runs stopped.
    ...(st.workflowRunId ? { workflowRunId: st.workflowRunId } : {}),
    notify: "stuck",
    severity: "attention",
  };
}

/**
 * The NEW alerts implied by the transition prev -> next. Each attention cause is
 * detected from session FIELDS directly (not the coarse bucket or a reason string),
 * edge-triggered per cause - so a review landing on a session that's already
 * awaiting input still alerts, and the alert kind can't drift from wording changes.
 */
export function detectAlerts(prev: AlertScope, next: AlertScope): Alert[] {
  const alerts: Alert[] = [];
  const prevSessions = new Map(prev.sessions.map((s) => [s.id, s]));
  // Newest pending review per session, split the way the two counts are: a review its agent has
  // stopped on (inside the call, or a filed plan form), and a message-mode question
  // its agent kept working past (`agentKeepsWorking`).
  const latestReviews = new Map<string, ReviewItem>();
  const latestQuestions = new Map<string, ReviewItem>();
  for (const review of next.reviews ?? []) {
    if (review.status !== "pending") continue;
    const into = agentKeepsWorking(review) ? latestQuestions : latestReviews;
    const latest = into.get(review.sessionId);
    if (!latest || review.createdAt >= latest.createdAt) into.set(review.sessionId, review);
  }
  const attentionByCommission = (scope: AlertScope) => {
    return new Map(pipelineCommissionAttentionEntries({
      commissions: scope.pipelineCommissions,
      tasks: scope.tasks,
      runs: scope.pipelineRuns,
      sessions: scope.sessions,
    }).flatMap(({ commission, attention }) => {
      return attention ? [[commission.id, { attention, taskId: commission.taskId }] as const] : [];
    }));
  };
  const nextPipelineAttention = attentionByCommission(next);
  const pipelineAttentionTaskIds = new Set(
    [...nextPipelineAttention.values()].map((entry) => entry.taskId),
  );

  for (const s of next.sessions) {
    const before = prevSessions.get(s.id);
    const titled = (suffix: string) => sessionAlertTitle(s, next.names, next.spokenNames, suffix);

    // needs-input: the agent is blocked on you (awaiting input or a review decision).
    const blocked = (st: Session["state"]) => st === "awaiting_input" || st === "awaiting_review";
    const dialog = activePaneDialog(s);
    const beforeDialog = before ? activePaneDialog(before) : null;
    if (blocked(s.state) && !(before && blocked(before.state))) {
      // A session entering awaiting_review because a question it waits on just arrived is the
      // same blocking question the review alert below announces, so it answers to the same
      // switch. Any other way of becoming blocked has no switch.
      const forBlockingQuestion = s.state === "awaiting_review" && s.pendingReviews > (before?.pendingReviews ?? 0);
      alerts.push({
        id: `input:${s.id}`,
        kind: "needs-input",
        ...titled(" needs you"),
        body: s.state === "awaiting_review" ? "needs review" : "needs input",
        sessionId: s.id,
        ...(forBlockingQuestion ? { notify: "blocking-question" as const } : {}),
        severity: "attention",
      });
    } else if (dialog && (!beforeDialog || dialogIdentity(beforeDialog) !== dialogIdentity(dialog))) {
      // The same "blocked on you" alert, reached the other way: the states above are
      // hook-reported and therefore blank for exactly the uninstrumented session a menu
      // is the only evidence for - the case `reportBucket` and `stateDisplay` were taught
      // to see and this was not, so the board badged it and nothing rang.
      //
      // Edge-triggered on a DIFFERENT question rather than on a dialog merely being
      // present: answering a permission prompt only for the next one to open inside the
      // same 1.5s poll leaves a menu on both sides of the transition, and a presence test
      // reads that as "still parked" and says nothing about the new question.
      //
      // `else if` rather than its own block: an instrumented session hits both paths on
      // the same tick (the Notification hook flips the state as the dialog is captured),
      // and one blocked session is one alert. Same id for the same reason - kind and
      // subject match, so a repeat replaces its toast rather than stacking a second.
      //
      // Worded off the dialog rather than through `needsYouReason`, whose ranking is
      // built for triage and puts an open review first: the event being announced here
      // is the menu, so a session that also has reviews waiting must not get a toast
      // that says "to review" about a question that just opened.
      alerts.push({
        id: `input:${s.id}`,
        kind: "needs-input",
        ...titled(" needs you"),
        body: paneDialogReason(dialog),
        sessionId: s.id,
        severity: "attention",
      });
    }

    // A new question/review needs attention even if an older one is still pending.
    // Stable counts and answers stay silent; retries reuse the existing review.
    if (s.pendingReviews > (before?.pendingReviews ?? 0)) {
      const review = latestReviews.get(s.id);
      const description = review?.kind === "input" ? review.body : review?.title;
      alerts.push({
        id: `review:${s.id}`,
        kind: "review",
        ...titled(` ${review?.kind === "input" ? "needs your answer" : "needs review"}`),
        body: goalLine(description ?? "", 240)
          || (s.pendingReviews > 1 ? `${s.pendingReviews} to review` : "to review"),
        sessionId: s.id,
        notify: "blocking-question",
        severity: "attention",
      });
    } else if (openQuestionCount(s) > (before ? openQuestionCount(before) : 0)) {
      // The same alert for a message-mode question, raised by `openQuestions` growing. Its title
      // says whether the agent is still working past it or has stopped on it; no second alert
      // fires when a working session later stops. `else if` with the same id: one session, one
      // toast for one frame.
      const question = latestQuestions.get(s.id);
      alerts.push({
        id: `review:${s.id}`,
        kind: "review",
        ...titled(` ${confirmedWorking(s) ? "has a question, still working" : "needs your answer"}`),
        body: goalLine(question?.body ?? "", 240) || "a question is open",
        sessionId: s.id,
        notify: "filed-question",
        severity: "attention",
      });
    }

    // foreman: the auto-responder handed a decision back to you (a design fork or
    // a risky ask it declined to answer). Edge-triggered on the note flipping to
    // escalated, so it fires once when Foreman escalates.
    if (s.note?.disposition === "escalated" && before?.note?.disposition !== "escalated") {
      alerts.push({
        id: `foreman:${s.id}`,
        kind: "foreman",
        ...titled(" - Foreman needs your call"),
        body: s.note.lastAction ?? "a decision was escalated to you",
        sessionId: s.id,
        severity: "attention",
      });
    }

    // queue: an item Foreman was driving needs you (it escalated), or the batch
    // drained and it's asking whether to ship. Read from the ITEM state rather
    // than overloading the note to get this for free: the note is triage's record
    // for a prompt episode, and a queue write there would skew its tallies.
    const esc = s.queue?.escalatedCount ?? 0;
    if (esc > (before?.queue?.escalatedCount ?? 0)) {
      alerts.push({
        id: `queue:${s.id}`,
        kind: "foreman",
        ...titled(" - Foreman is stuck on a queued item"),
        body: "an item couldn't be finished and needs you",
        sessionId: s.id,
        severity: "attention",
      });
    }
    // Which trigger raised this decides the wording, and the answer is the row itself:
    // the `prompted` trigger fires only on a checkout with NO queued work, so a
    // zero-item row is a wrap-up about a prompt, not about a batch. `wrapupAskCopy` is
    // the same call the Ship it? card makes, so the toast and the card it points at
    // cannot describe the same ask two different ways.
    //
    // Edge-detected per EPISODE by `newWrapupAsk`, not on the timestamp appearing from
    // null - see there for why the null transition is the drain path's property alone
    // and silently drops every prompted episode after the first.
    if (newWrapupAsk(s.queue, before?.queue)) {
      alerts.push({
        id: `wrapup:${s.id}`,
        kind: "foreman",
        ...titled(` - ${wrapupAskCopy((s.queue?.totalCount ?? 0) > 0).alert}`),
        body: "ship it? Foreman is waiting on you",
        sessionId: s.id,
        severity: "attention",
      });
    }

    // idle: finished a burst of work and is now waiting. Informational - it means
    // something FINISHED, which is digest material rather than an interruption.
    if (
      before &&
      !pipelineAttentionTaskIds.has(s.task?.id ?? "") &&
      reportBucket(s) === "idle" &&
      reportBucket(before) === "working"
    ) {
      alerts.push({
        id: `idle:${s.id}`,
        kind: "idle",
        ...titled(" went idle"),
        // `activity` is the last hook one-liner, which on a Stop is literally
        // "idle" - so using it unconditionally yields "X went idle - idle", which
        // adds nothing and reads as noise in the digest (and, fed to the digest
        // model, as though nothing happened at all).
        body: s.activity && s.activity !== "idle" ? s.activity : "",
        sessionId: s.id,
        severity: "info",
      });
    }
  }

  // stuck: the stall detector newly flagged this session. Edge-triggered on
  // (session, kind) so a stall that persists across polls alerts once, not every
  // tick - and a session whose stall CHANGES kind (went quiet, then escalated)
  // legitimately alerts again, because that is new information.
  const before = stallKeys(prev);
  for (const st of next.stalls ?? []) {
    if (before.has(stallKey(st))) continue;
    if (next.liveWorkflowAttention && st.workflowRunId) {
      const run = next.workflowRuns?.find((candidate) => candidate.id === st.workflowRunId);
      // Wait for the summary if the stall arrived first. A known legacy run still uses this alert.
      if (!run || run.attention !== undefined) continue;
    }
    // A parked stall can reach the browser before the run update that parked it.
    // Its sample time is quietSince + the elapsed time the daemon measured.
    const runs = st.kind === "workflow-parked"
      ? next.workflowRuns?.filter((run) => run.id !== st.workflowRunId
        || (st.since !== undefined && run.updatedAt > st.since + st.forMs))
      : next.workflowRuns;
    if (workflowOwnsNextMove(st.sessionId, runs)) continue;
    alerts.push(stuckAlert(st, next.sessions, next.names, next.spokenNames));
  }

  // report: a report's announce stamp landed. Edge-triggered on `announcedAs` leaving null, so a
  // report is announced once, and only while it is still waiting to be read: one read or
  // replaced inside the grace period says nothing, and neither does one a return digest already
  // counted before its stamp landed (`countedInDigestAt`), whichever window sees the stamp and
  // whenever: a live event, a reconnect snapshot, or after a daemon restart.
  // A session that stops without a report raises nothing here. A report the previous scope did not hold is news only when it is new since
  // that scope was read (see `AlertScope.takenAt` and `unheldReportIsNews`).
  if (next.reports && (prev.reports || prev.takenAt !== undefined)) {
    const reportsBefore = new Map((prev.reports ?? []).map((r) => [r.id, r]));
    for (const report of next.reports) {
      if (report.announcedAs === null || !reportToRead(report) || report.countedInDigestAt !== null) continue;
      const before = reportsBefore.get(report.id);
      if (before ? before.announcedAs !== null : !unheldReportIsNews(report, prev)) continue;
      alerts.push(reportAlert(report, next.spokenNames));
    }
  }

  // system-alert: an alert opened, or its problem changed (`occurrenceRevision` grew). A repeat of
  // the same problem only raises its count, so it stays quiet.
  if (prev.systemNotifications && next.systemNotifications) {
    const revisions = new Map(prev.systemNotifications.map((n) => [n.id, n.occurrenceRevision]));
    for (const notification of next.systemNotifications) {
      const known = revisions.get(notification.id);
      if (known !== undefined && notification.occurrenceRevision <= known) continue;
      alerts.push({
        id: systemAlertItemId(notification.id),
        kind: "system-alert",
        title: notification.title,
        body: goalLine(notification.summary, 240),
        sessionId: null,
        systemNotificationId: notification.id,
        notify: "system-alert",
        severity: "attention",
      });
    }
  }

  const prevTasks = new Map(prev.tasks.map((t) => [t.id, t]));
  for (const t of next.tasks) {
    const beforeTask = prevTasks.get(t.id);
    if (
      t.status === "failed" &&
      beforeTask?.status !== "failed" &&
      !pipelineAttentionTaskIds.has(t.id)
    ) {
      alerts.push({
        id: `failed:${t.id}`,
        kind: "task-failed",
        // A launch failure says what it is: the work never started, which is a different
        // thing to act on from a session that ran and failed.
        title: t.launchFailure ? `Did not start: ${t.title}` : `Task failed: ${t.title}`,
        body: t.error ?? "dispatch failed",
        sessionId: t.sessionId,
        severity: "attention",
      });
    } else if (
      t.status === "backlog" &&
      t.launchFailure &&
      beforeTask !== undefined &&
      beforeTask.launchFailure?.at !== t.launchFailure.at
    ) {
      // The dispatch failed while provisioning and the task went back to the Backlog. Its
      // status never passes through `failed`, so without this the only sign was the card
      // moving columns - a launch that failed in silence.
      alerts.push({
        id: `returned:${t.id}:${t.launchFailure.at}`,
        kind: "task-failed",
        title: `Did not start, back in Backlog: ${t.title}`,
        body: t.error ?? "dispatch failed",
        sessionId: null,
        severity: "attention",
      });
    } else if (
      t.status === "done" &&
      beforeTask?.status !== "done" &&
      !pipelineAttentionTaskIds.has(t.id)
    ) {
      alerts.push({
        id: `done:${t.id}`,
        kind: "task-done",
        title: `Task done: ${t.title}`,
        body: t.outcome ?? "completed",
        sessionId: t.sessionId,
        severity: "info",
      });
    }
  }

  if (next.liveWorkflowAttention) alerts.push(...liveWorkflowAlerts(prev, next));
  const previousRuns = new Map((prev.workflowRuns ?? []).map((run) => [run.id, run]));
  for (const run of next.workflowRuns ?? []) {
    // An explicit null verdict is authoritative. Only an omitted verdict uses the legacy path.
    if (next.liveWorkflowAttention && run.attention !== undefined) continue;
    if (workflowEngineOf(run) === "v2" && run.status === "blocked") continue;
    const beforeRun = previousRuns.get(run.id);
    const attention = run.attention;
    if (attention && (attention.need === "owed" || attention.need === "stall")
        && (beforeRun?.attention?.stopKey !== attention.stopKey || beforeRun.attention.need !== attention.need)) {
      alerts.push({
        id: `workflow-attention:${attention.stopKey}`,
        kind: "workflow-attention",
        workflowNeed: attention.need,
        title: `${run.workflowName} ${attention.need === "stall" ? "stalled" : "needs your action"}`,
        body: attention.cause,
        sessionId: run.sessionId,
        workflowRunId: run.id,
        severity: "attention",
      });
    }
    const beforeUncertain = beforeRun?.uncertainDeliveryCount ?? 0;
    const uncertain = run.uncertainDeliveryCount ?? 0;
    let transition: {
      className: string;
      title: string;
      body: string;
      severity: AlertSeverity;
    } | null = null;

    if (uncertain > beforeUncertain) {
      transition = {
        className: "uncertain",
        title: `${run.workflowName} delivery is uncertain`,
        body: "Confirm whether the packet arrived before choosing a resolution.",
        severity: "attention",
      };
    } else if (
      run.status === "blocked"
      && run.phase === "inspector_disabled"
      && (
        beforeRun?.status !== "blocked"
        || beforeRun.phase !== "inspector_disabled"
      )
    ) {
      transition = {
        className: "inspector-enablement",
        title: `${run.workflowName} needs GitHub Inspector enabled`,
        body: "Enable GitHub Inspector for the repository to continue.",
        severity: "attention",
      };
    } else if (
      (run.status === "blocked" || run.status === "failed")
      && run.infrastructureFailure?.retryAt == null
      && (run.status !== beforeRun?.status || beforeRun.infrastructureFailure?.retryAt != null)
    ) {
      transition = {
        className: run.status,
        title: `${run.workflowName} ${run.status}`,
        // The CAUSE, not the phase code. This is the only surface that fires at the moment a
        // run blocks, and it printed `image_evidence_capture` as "image evidence capture" at
        // an operator whose run had stopped 1.27 seconds after it started. `blockedPhaseClause`
        // keeps the same `replaceAll` fallback for a phase no map entry names, so nothing
        // here degrades to `undefined` and this body and the triage column cannot disagree
        // about one field - which they did for as long as the map lived in `src/web/`.
        body: run.infrastructureFailure?.cause ?? blockedPhaseClause(run.phase),
        severity: "attention",
      };
    // NOTE: there is deliberately no arm here for entering `waiting_for_session`.
    //
    // There used to be - a `manual-resubmit` attention alert, edge-triggered the moment the
    // run parked. It was wrong in both directions at once on the configuration this repo
    // ships. It fired the INSTANT the packet was prepared, before the agent had read a word
    // of it, so it named a resubmit that was not yet owed and could not yet be performed;
    // and it fired on `auto` runs the resumption observer picks up fifteen seconds later,
    // because the summary carried no `resumptionPolicy` to tell the two apart. Meanwhile the
    // moment a resubmit genuinely IS owed - the agent finished, went quiet, and nothing
    // reopened the round - is not a status change at all, so nothing fired then.
    //
    // Retimed, not deleted. That moment is a silence rather than a transition, which is what
    // the stall detector is for: `workOutstanding` counts a parked run as outstanding work,
    // and the resulting `workflow-parked` stall arrives on `AlertScope.stalls` and alerts
    // through the `stuck` arm above - on a clock, naming the run, deep-linked to it. The
    // runs that will never resume themselves do not wait for that clock either; they are on
    // the Line strip and in the Review drawer from the instant they park, via
    // `workflowRunWaitsOnOperator`.
    } else if (run.gate === "waiting_pr" && beforeRun?.gate !== "waiting_pr" && attention?.need !== "owed") {
      transition = {
        className: "missing-pr",
        title: `${run.workflowName} needs a pull request`,
        body: "Open or adopt the intended pull request to continue.",
        severity: "attention",
      };
    } else if (run.status === "completed" && beforeRun?.status !== "completed") {
      transition = {
        className: "completed",
        title: `${workflowNameOf(run)} ${run.label ? "finished" : "completed"}`,
        body: run.label ?? `Run ${run.id}`,
        severity: "info",
      };
    } else if (
      ["capturing", "running", "waiting_for_inspector"].includes(run.status)
      && beforeRun?.status === "blocked"
      && beforeRun.infrastructureFailure?.retryAt == null
    ) {
      transition = {
        className: "resumed",
        title: `${workflowNameOf(run)} resumed`,
        /*
         * The same lookup on the way OUT of a block, and it is not merely symmetry.
         *
         * Most phases reachable here are running ones the map has no entry for, so the
         * clause and the old `replaceAll` produce identical text. The one that differs is
         * `inspector_head_mismatch`, which declares `waiting_for_inspector` alongside
         * `blocked`: a run that leaves the block still parked on that phase said "inspector
         * head mismatch" here while every other surface said "head moved".
         */
        body: run.label ?? blockedPhaseClause(run.phase),
        severity: "info",
      };
    }
    if (!transition) continue;
    alerts.push({
      id: `workflow:${run.id}:${transition.className}`,
      kind: "workflow",
      title: transition.title,
      body: transition.body,
      sessionId: run.sessionId,
      workflowRunId: run.id,
      severity: transition.severity,
    });
  }

  // workflow-repeat: the same member has now rejected the same work several rounds running.
  //
  // Edge-triggered on the STREAK GROWING, not on the offender merely existing, so a loop that
  // persists across ticks announces once per round it burns rather than every five seconds -
  // and so the third failure is still news after the second was reported. Keyed per
  // (run, node) for the same reason the workflow loop is keyed per (run, cause): two members
  // stuck on the same run are two different things to look at.
  const previousOffenders = new Map(
    (prev.workflowRepeatOffenders ?? []).map((o) => [`${o.runId}:${o.nodeId}`, o]),
  );
  for (const o of next.liveWorkflowAttention ? [] : next.workflowRepeatOffenders ?? []) {
    const before = previousOffenders.get(`${o.runId}:${o.nodeId}`);
    if (before && before.rounds >= o.rounds) continue;
    alerts.push({
      id: `workflow-repeat:${o.runId}:${o.nodeId}`,
      kind: "workflow-repeat",
      title: `${o.personaName} has failed ${o.rounds} rounds running`,
      body: `${workflowNameOf({ id: o.runId, workflowName: o.workflowName })} is on round ${o.round} of ${o.maxRepairRounds}`,
      sessionId: o.sessionId,
      workflowRunId: o.runId,
      severity: "attention",
    });
  }

  // ensemble: an orchestration run crossed a boundary worth telling you about. Edge-triggered
  // per (run, cause) off the compact summary - never off the full detail, which stays on HTTP -
  // so a reconnect that re-delivers the same summary, or a recovery that re-derives it, does not
  // re-announce a decision you already saw. These three run-owned causes raise attention alerts;
  // `EnsembleSummary.attention` additionally rolls up a blocked member for visible attention, but
  // deliberately leaves its notification to that member's existing session-level alert.
  const previousEnsembles = new Map((prev.ensembleSummaries ?? []).map((e) => [e.id, e]));
  for (const e of next.ensembleSummaries ?? []) {
    const beforeE = previousEnsembles.get(e.id);
    const label = e.title || "an ensemble";
    let transition: {
      className: string;
      title: string;
      body: string;
      severity: AlertSeverity;
    } | null = null;

    if (e.status === "awaiting_decision" && beforeE?.status !== "awaiting_decision") {
      // The one moment an ensemble is genuinely blocked on you: the comparison is done and
      // nothing destructive happens until you confirm a winner (or declare no consensus).
      transition = {
        className: "decision",
        title: `${label} needs your decision`,
        body: "Review the candidates and confirm a winner.",
        severity: "attention",
      };
    } else if (e.unreadable !== null && beforeE?.unreadable == null) {
      // A run this build cannot execute - written by a newer build, or naming a driver this
      // binary no longer has. Actionable in that it will never proceed until it is upgraded or
      // cancelled, and it must never be read as "the only strategy we have".
      transition = {
        className: "unreadable",
        title: `${label} can't be run by this build`,
        body: e.unreadable.reason,
        severity: "attention",
      };
    } else if (
      e.status === "finalizing"
      && e.error != null
      && !(beforeE?.status === "finalizing" && beforeE.error != null)
    ) {
      // Finalization is normally a few milliseconds; a `finalizing` run holding an error is
      // stuck part-way through a destructive, restart-safe sequence and needs `resolve_finalization`.
      transition = {
        className: "finalizing",
        title: `${label} finalization needs attention`,
        body: e.error,
        severity: "attention",
      };
    } else if (e.status === "completed" && beforeE?.status !== "completed") {
      transition = {
        className: "completed",
        title: `${label} completed`,
        body: e.outcomeKind === "selected" ? "A winner was selected." : "The ensemble finished.",
        severity: "info",
      };
    } else if (e.status === "cancelled" && beforeE?.status !== "cancelled") {
      transition = {
        className: "cancelled",
        title: `${label} cancelled`,
        body: "The ensemble was cancelled; its snapshots are kept.",
        severity: "info",
      };
    } else if (e.status === "failed" && beforeE?.status !== "failed") {
      // Informational, not attention: a failed run offers Retry/Restore/Cancel from the
      // dashboard, so it belongs in the digest rather than interrupting you mid-coffee.
      transition = {
        className: "failed",
        title: `${label} failed`,
        body: e.error ?? "The ensemble could not continue.",
        severity: "info",
      };
    }
    if (!transition) continue;
    alerts.push({
      id: `ensemble:${e.id}:${transition.className}`,
      kind: "ensemble",
      title: transition.title,
      body: transition.body,
      sessionId: null,
      ensembleId: e.id,
      severity: transition.severity,
    });
  }

  const previousPipelineAttention = attentionByCommission(prev);
  for (const [commissionId, { attention }] of nextPipelineAttention) {
    const before = previousPipelineAttention.get(commissionId)?.attention;
    if (before?.kind === attention.kind && before.detail === attention.detail) continue;
    alerts.push({
      id: `pipeline:${commissionId}:${attention.kind}`,
      kind: "pipeline",
      title: attention.title,
      body: attention.detail,
      sessionId: null,
      severity: "attention",
    });
  }

  return alerts;
}

/** Compact one-line summary of several alerts, for the reconnect catch-up toast. */
export function summarizeAlerts(alerts: Alert[]): string {
  const titles = alerts.map((a) => a.kind === "review" && a.body ? `${a.title}: ${a.body}` : a.title);
  const shown = titles.slice(0, 3).join(" · ");
  return titles.length > 3 ? `${shown} · +${titles.length - 3} more` : shown;
}

/** The most urgent severity in a batch - an "attention" alert must not be masked. */
export function batchSeverity(alerts: Alert[]): AlertSeverity {
  return alerts.some((a) => a.severity === "attention") ? "attention" : "info";
}

/** Whether anything is worth reporting, so a quiet digest can be skipped. */
export function hasReportable(scope: AlertScope): boolean {
  for (const s of scope.sessions) if (reportBucket(s) !== "exited") return true;
  return scope.tasks.some((t) => t.status === "backlog")
    || (scope.workflowRuns ?? []).some((run) =>
      !["completed", "cancelled", "failed"].includes(run.status))
    || (scope.ensembleSummaries ?? []).some((e) =>
      e.attention || e.status === null || !ensembleIsTerminal(e.status))
    || pipelineCommissionAttentionEntries({
      commissions: scope.pipelineCommissions,
      tasks: scope.tasks,
      runs: scope.pipelineRuns,
      sessions: scope.sessions,
    }).some(({ attention }) => attention !== null);
}

/** Compact scope digest, e.g. "2 need you · 3 working · 1 idle · 1 in backlog". */
export function digestLine(scope: AlertScope): string {
  let needsYou = 0;
  let working = 0;
  let idle = 0;
  for (const s of scope.sessions) {
    const b = reportBucket(s);
    if (b === "needs-you") needsYou++;
    else if (b === "working") working++;
    else if (b === "idle") idle++;
  }
  const backlog = scope.tasks.filter((t) => t.status === "backlog").length;
  const parts = [`${needsYou} need you`, `${working} working`, `${idle} idle`];
  if (backlog > 0) parts.push(`${backlog} in backlog`);
  const stuck = (scope.stalls ?? []).length;
  if (stuck > 0) parts.push(`${stuck} stuck`);
  // `waiting_for_new_head` belongs here for the reason the other parked statuses do, and its
  // absence was the quietest half of the stranded-run bug: it is where the shipped
  // No-Mistakes Review parks Inspector findings under `inspector_only`, it clears only when
  // the Inspector poller observes a PUSHED head, and until it was counted a session that
  // fixed the findings and forgot to push produced no digest line at all.
  const workflowAttention = (scope.workflowRuns ?? []).filter((run) =>
    ["blocked", "failed", "waiting_for_session", "waiting_for_pr", "waiting_for_new_head"]
      .includes(run.status)
    || (run.uncertainDeliveryCount ?? 0) > 0).length;
  if (workflowAttention > 0) parts.push(`${workflowAttention} workflow attention`);
  const ensembleAttention = (scope.ensembleSummaries ?? []).filter((e) => e.attention).length;
  if (ensembleAttention > 0) parts.push(`${ensembleAttention} ensemble attention`);
  const pipelineAttention = pipelineCommissionAttentionEntries({
    commissions: scope.pipelineCommissions,
    tasks: scope.tasks,
    runs: scope.pipelineRuns,
    sessions: scope.sessions,
  }).filter(({ attention }) => attention !== null).length;
  if (pipelineAttention > 0) parts.push(`${pipelineAttention} pipeline attention`);
  return parts.join(" · ");
}
