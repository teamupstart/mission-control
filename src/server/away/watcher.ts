import { envVar } from "../config.ts";
import { unref } from "../util/timers.ts";
import { detectAlerts, stuckAlert } from "@shared/alerts.ts";
import type { Alert, AlertScope } from "@shared/alerts.ts";
import { detectStalls, NO_UNPUSHED, NO_UNSTARTED, stallStillAppliesToSession } from "@shared/stall.ts";
import type { Stall, UnstartedBySession } from "@shared/stall.ts";
import type { UnpushedObserver } from "./unpushed-observer.ts";
import {
  closeBuffer,
  emptyBuffer,
  foldAlerts,
  mergeBuffers,
  reconcileReports,
  refreshAlerts,
} from "@shared/away-buffer.ts";
import type { AwayBuffer } from "@shared/away-buffer.ts";
import { getAwayConfig, stallThresholds } from "./config.ts";
import type { ReviewItem, ServerEvent, Session, Task } from "@shared/types.ts";
import type { WorkflowRunRepeatOffender, WorkflowRunSummary } from "@shared/workflow.ts";
import type { EnsembleSummary } from "@shared/ensemble.ts";
import type { PipelineCommission, PipelineRun } from "@shared/pipeline.ts";
import { mutedAuthorKeys, type ReportItem, type ReportMute } from "@shared/reports.ts";
import type { SystemNotification } from "@shared/system-notifications.ts";
import { withCurrentReferenceNames } from "@shared/display-name.ts";
import { VOICE_FLAG } from "@shared/voice.ts";
import { featureEnabled } from "../feature-flags/index.ts";

/** How long to collect registry changes before diffing the live scope. */
const AWAY_POLL_MS = Number(envVar("AWAY_POLL_MS") ?? 5000);
/** Silence and expired waits can cross a stall threshold without publishing any event. */
const STALL_CLOCK_MS = 60_000;

const AWAY_INPUT_EVENTS = new Set<ServerEvent["type"]>([
  "session_upsert", "session_remove",
  "task_upsert", "task_remove",
  "review_upsert", "review_remove",
  "workflow_run_upsert", "workflow_run_remove",
  "ensemble_upsert", "ensemble_remove",
  "pipeline_upsert", "pipeline_remove", "pipeline_commission_upsert", "pipeline_commission_remove",
  "resident_profile_upsert", "resident_profile_remove", "resident_run_upsert", "resident_run_remove",
  "report_upsert", "report_mutes",
  "system_notification_upsert", "system_notification_remove",
  "feature_flags", "settings_restored",
  // A batch routed to the digest while away: folded below as `achievement` alerts.
  "achievements",
]);

/** Just the slice of the registry this needs - narrowed so tests can supply a fake. */
export interface AwaySource {
  subscribe(fn: (event: ServerEvent) => void): () => void;
  awayScopeView(): {
    sessions: Session[];
    tasks: Task[];
    reviews?: ReviewItem[];
    workflowRunSummaries?: WorkflowRunSummary[];
    ensembleSummaries?: EnsembleSummary[];
    pipelineCommissions?: PipelineCommission[];
    pipelineRuns?: PipelineRun[];
    /** Live resident runs, which name a resident's alerts. */
    residentRuns?: Parameters<typeof withCurrentReferenceNames>[0];
    /** Live resident profiles, whose current reference names those alerts use. */
    residentProfiles?: Parameters<typeof withCurrentReferenceNames>[1];
    /** Agent reports waiting to be read. */
    reports?: ReportItem[];
    /** Muted report authors. Their reports are not counted. */
    reportMutes?: ReportMute[];
    /** Open Mission Control system alerts, absent while their flag is off. */
    systemNotifications?: SystemNotification[];
  };
}

/**
 * The daemon-computed signals that do not travel on the registry snapshot.
 *
 * Injected rather than read, because this module must not import the Workflow store: the
 * derivation walks submissions and attempts, which is exactly why it is detail-only and not a
 * field on `WorkflowRunSummary`. Optional so an embedder (and every existing test) still gets
 * a watcher, which simply emits no repeat alerts - the "not read yet" reading `AlertScope`
 * documents for `stalls`.
 */
export interface AwayDeps {
  workflowRepeatOffenders?: () => WorkflowRunRepeatOffender[];
  /**
   * Commits the parked runs' checkouts have never pushed, so a parked-run stall can name the
   * missing step instead of only naming the wait.
   *
   * Injected for the reason above it is: resolving a run to its checkout means reading the
   * binding, and this module must not import the Workflow store. It is also the only way the
   * git read can be kept OFF this tick - `observe` starts reads and returns, `snapshot` reads
   * what already came back - which matters because `pass()` is synchronous and a hung git must
   * never be able to stop stall detection for the rest of the fleet.
   *
   * Optional, and its absence is not a special case anywhere: an embedder that wires no
   * observer, and every existing test, gets an empty map, which `unpushedClause` already
   * renders as no claim at all.
   */
  unpushedObserver?: UnpushedObserver;
  /**
   * Told, as a window closes, every report waiting to be read that its digest counted, so none
   * raises a notification afterwards in any window (see `ReportItem.countedInDigestAt`).
   */
  reportsCountedInDigest?: (ids: string[]) => void;
  /**
   * Told when a dashboard claims the digest, so the marks `reportsCountedInDigest` set are kept
   * from then on. Until then they live and die with the digest, which is only in memory.
   */
  reportsDigestClaimed?: () => void;
  /**
   * Told after a pass whose stalls differ from the last pass's, in which sessions stall, under
   * which rule, or with which facts (`stallsSignature`). The Inbox figures fold the stalls into
   * Stuck rows, and no registry event carries a stall, so this is how a new or cleared stall
   * reaches the tray.
   */
  stallsChanged?: () => void;
  /**
   * The bound sessions whose Foreman Complete workflow has not started after finished work, by
   * session id (`unstartedProjections`), for the `workflow-unstarted` stall. Injected because
   * reading them means reading the queue rows and the bindings, which this module must not
   * import. The daemon answers an empty map while the `foreman-workflow-auto-submit` preview is
   * off, and an embedder that wires nothing gets the same.
   */
  unstartedWorkflows?: (sessions: readonly Session[], now: number) => UnstartedBySession;
  /**
   * One `achievement` alert per unlock still waiting for the digest, rebuilt from the achievements
   * store each pass. Folded into the open window only, so the away card's summary counts them;
   * the return digest reads its achievement lines from the store itself. Because they are read
   * from the store, a daemon restarted while away folds them into its new window too.
   */
  achievementAlerts?: () => Alert[];
}

/**
 * What the Inbox figures read from the stalls: which sessions stall, under which rule, and the
 * fingerprint their dismissal keys on. Not `forMs`, nor `reason`, whose sentence carries the
 * minutes, so a stall that only ages never re-announces itself.
 */
function stallsSignature(stalls: readonly Stall[]): string {
  return stalls.map((s) => `${s.sessionId}:${s.kind}:${s.fingerprint}:${s.since}`).join("|");
}

export interface AwayWatcher {
  stop: () => void;
  /** Currently-stalled sessions, for the API and the report. */
  stalls: () => Stall[];
  /** What has accumulated since you left, or null when you are not away. */
  buffer: () => AwayBuffer | null;
  /**
   * The closed buffer from the away window you just ended, removed as it is read.
   *
   * Returning has to CLOSE the window and hold it, rather than discard it: the whole
   * promise is that you come back to a summary, and the read that renders that
   * summary necessarily happens after you are no longer away. Read-once so a refresh
   * doesn't re-announce a digest you have already seen.
   */
  takePending: () => AwayBuffer | null;
  /**
   * Close the open window right now, so the digest is ready the instant you return.
   *
   * Called by the route that flips away off, because the poll tick is up to
   * AWAY_POLL_MS behind: without this, the client's follow-up digest read would
   * usually beat the tick that closes the buffer and get nothing.
   */
  flush: () => void;
  /** Run one pass now. Tests use this to drive the watcher directly. */
  tick: () => void;
}

/** The reports waiting to be read whose authors are not muted: what the digest may count. */
function listedReports(snap: Pick<ReturnType<AwaySource["awayScopeView"]>, "reports" | "reportMutes">): ReportItem[] {
  const muted = mutedAuthorKeys(snap.reportMutes);
  return (snap.reports ?? []).filter((report) => !muted.has(report.author.key));
}

export function startAwayWatcher(
  registry: AwaySource,
  now = () => Date.now(),
  deps: AwayDeps = {},
): AwayWatcher {
  let stopped = false;
  let changeTimer: ReturnType<typeof setTimeout> | null = null;
  let clockTimer: ReturnType<typeof setTimeout> | null = null;

  /** The previous scope, to diff against. Null until the first tick seeds it. */
  let prev: AlertScope | null = null;
  let stalls: Stall[] = [];
  /** `stallsSignature` of the last pass's stalls, so only a change is announced. */
  let stallsSeen = "";
  let buffer: AwayBuffer | null = null;
  /** A closed window waiting to be read as a digest. See takePending. */
  let pending: AwayBuffer | null = null;
  /** The `awaySince` the buffer was opened for, so a NEW away window starts fresh. */
  let bufferedSince: number | null = null;
  /**
   * The reports waiting to be read right now. Read fresh rather than from the last tick, because
   * closing the window is not on the tick.
   */
  const waitingReports = (): ReportItem[] => listedReports(registry.awayScopeView());

  // Project at both read boundaries, so a flag change between the last tick, leaving Away,
  // and claiming the digest never needs another occurrence (or a still-live session).
  const displayedBuffer = (source: AwayBuffer | null): AwayBuffer | null => {
    if (!source) return null;
    const variant = featureEnabled(VOICE_FLAG) ? "spoken" : "fallback";
    return { ...source, events: source.events.map((event) =>
      event.sessionTitles ? { ...event, title: event.sessionTitles[variant] } : event) };
  };

  /** Close the open window into `pending`. Idempotent - a second call is a no-op. */
  const closeWindow = (): void => {
    if (buffer === null) return;
    // Merge rather than overwrite: leaving twice before any dashboard claimed the
    // first digest must not silently destroy it - `takePending` is read-once, so
    // there is nowhere else to recover it from.
    const at = now();
    const closed = closeBuffer(buffer, at);
    // The digest's reports are the reports waiting as you return, including one whose
    // announcement has not landed yet and excluding one you read while away: see
    // `reconcileReports`. Reports posted during this window join it before the merge, against
    // this window's own start, so a report posted at the desk between it and an unclaimed earlier
    // window is never counted as away activity. The merge is then pruned, without adding, so the
    // earlier window is brought up to date too.
    const waiting = waitingReports();
    const closedWithReports = reconcileReports(closed, waiting, at, true);
    pending = reconcileReports(pending ? mergeBuffers(pending, closedWithReports) : closedWithReports, waiting, at, false);
    // Closed before anything else can fail: a window left open after being merged into `pending`
    // would be merged again on the next close, doubling every count in the digest.
    buffer = null;
    bufferedSince = null;
    if (deps.reportsCountedInDigest) {
      const counted = new Set(pending.events.filter((e) => e.kind === "report").map((e) => e.key));
      const ids = waiting.filter((r) => counted.has(`report:${r.id}`)).map((r) => r.id);
      // A failed write (a busy database) loses only the marks, so a counted report may notify
      // once more; it must not stop the window closing or the return that closes it.
      try {
        if (ids.length > 0) deps.reportsCountedInDigest(ids);
      } catch (err) {
        console.error("[away] marking reports counted in the digest failed:", err);
      }
    }
  };

  const announceStallsChanged = (): void => {
    const signature = stallsSignature(stalls);
    if (signature === stallsSeen) return;
    stallsSeen = signature;
    try {
      deps.stallsChanged?.();
    } catch (err) {
      console.error("[away] announcing changed stalls failed:", err);
    }
  };

  /** One pass: re-run the stall rules, reconcile the window, fold what changed. */
  const pass = (closing = false): void => {
    try {
      const cfg = getAwayConfig();
      const t = now();
      const snap = registry.awayScopeView();

      // Read ONCE and share. The stall rules and the alert scope must reason about the same
      // runs: a stall saying a run is parked, beside a scope that never saw it, is the
      // daemon disagreeing with itself about one snapshot.
      const workflowRuns = snap.workflowRunSummaries ?? [];

      // Start any git read that is due and take what has already landed. Both halves are
      // synchronous; the reads themselves happen between ticks. On the very first tick the
      // snapshot is empty, which is why the observation may only ever ADD a clause to a
      // sentence that already stands on its own.
      //
      // Inside the `detectStalls` check rather than beside it: an operator who turned stall
      // detection off has asked for no stall sentences, and the only consumer of this read is
      // the sentence. Observing anyway would spend a git subprocess a minute, for ever, on an
      // answer with nowhere to go.
      if (cfg.detectStalls) {
        deps.unpushedObserver?.observe(workflowRuns);
        const unpushed = deps.unpushedObserver?.snapshot() ?? NO_UNPUSHED;
        let unstarted: UnstartedBySession = NO_UNSTARTED;
        try {
          unstarted = deps.unstartedWorkflows?.(snap.sessions, t) ?? NO_UNSTARTED;
        } catch (err) {
          // A failed read costs these rows for one pass, never the rest of the fleet's stalls.
          console.error("[away] reading unstarted workflows failed:", err);
        }
        stalls = detectStalls(snap.sessions, workflowRuns, unpushed, t, stallThresholds(cfg), unstarted);
      } else {
        stalls = [];
      }
      announceStallsChanged();

      const scope: AlertScope = {
        sessions: snap.sessions,
        tasks: snap.tasks,
        reviews: snap.reviews,
        stalls,
        workflowRuns,
        ...(deps.workflowRepeatOffenders
          ? { workflowRepeatOffenders: deps.workflowRepeatOffenders() }
          : {}),
        ensembleSummaries: snap.ensembleSummaries ?? [],
        pipelineCommissions: snap.pipelineCommissions,
        systemNotifications: snap.systemNotifications,
        pipelineRuns: snap.pipelineRuns,
        // Call signs and reference names name an agent only while voice is on, read each pass
        // like the browser's gate, so a toggle names the next alert alike on both sides
        // without a restart.
        //
        // While away a report's alert is buffered rather than delivered, and the digest names
        // who posted. `takenAt` lets a report posted and stamped
        // between two reads still count as news (see `AlertScope.takenAt`).
        //
        // A muted author's reports are left out of this scope, so they are never buffered and the
        // digest never counts them; one buffered before the mute leaves at the next reconcile.
        names: withCurrentReferenceNames(snap.residentRuns ?? [], snap.residentProfiles ?? []),
        spokenNames: featureEnabled(VOICE_FLAG),
        reports: listedReports(snap),
        takenAt: t,
      };

      // Open a buffer when you leave; on return, CLOSE it into `pending` rather than
      // dropping it, because the digest that renders it is necessarily read after you
      // are no longer away.
      let opened = false;
      if (!closing && cfg.away && cfg.awaySince != null) {
        if (buffer === null || bufferedSince !== cfg.awaySince) {
          buffer = emptyBuffer(cfg.awaySince);
          bufferedSince = cfg.awaySince;
          opened = true;
        }
      } else if (!closing) {
        closeWindow();
      }

      // What this pass diffs against.
      //
      // Normally the previous scope. On the pass that OPENS a window its stalls are
      // stripped first, so a session that wedged BEFORE you stood up is reported
      // too: it is already in the baseline, so a plain edge-trigger stays silent
      // about it - and it is precisely the session you most want to hear about.
      // Stripping only `stalls` leaves the session/task diff untouched, so history
      // still cannot flood the buffer.
      //
      // Null on the very first tick, where the scope stands in for itself: with no
      // baseline every live session would read as a brand-new transition and the
      // buffer would open full of history, while anything ALREADY stuck (a daemon
      // restarted mid-away) is still reported.
      const base = opened ? { ...(prev ?? scope), stalls: [] } : prev;
      if (base && buffer) {
        buffer = foldAlerts(buffer, detectAlerts(base, scope), t);
      }
      if (buffer && deps.achievementAlerts) {
        // Only the unlocks not folded yet: each is one occurrence, never a repeat.
        let unlocks: Alert[] = [];
        try {
          unlocks = deps.achievementAlerts();
        } catch (err) {
          console.error("[away] reading achievements for the away window failed:", err);
        }
        const held = new Set(buffer.events.map((e) => e.key));
        buffer = foldAlerts(buffer, unlocks.filter((a) => !held.has(a.id)), t);
      }

      // Stalls are the one buffered thing that keeps getting WORSE after it is
      // announced, and the edge-trigger above deliberately announces each one only
      // once - so its line would otherwise still read "silent for 10m" an hour
      // later. Re-read the live stalls into what is already buffered: wording only,
      // no new alert, no second notification, no repeat count.
      if (buffer) {
        buffer = refreshAlerts(
          buffer,
          stalls.map((st) => stuckAlert(st, snap.sessions, scope.names, scope.spokenNames)),
        );
        // Reports read or replaced since they were buffered leave it, so the Away card's
        // preview does not count them. Unannounced ones join only when the window closes.
        buffer = reconcileReports(buffer, scope.reports ? [...scope.reports] : [], t, false);
      }
      prev = scope;
    } catch (err) {
      console.error("[away] detection pass failed:", err);
    }
  };

  const clearTimers = (): void => {
    if (changeTimer !== null) clearTimeout(changeTimer);
    if (clockTimer !== null) clearTimeout(clockTimer);
    changeTimer = clockTimer = null;
  };

  const tick = (): void => {
    if (stopped) return;
    // A clock pass also sees any changes waiting to be folded, and vice versa.
    clearTimers();
    pass();
    if (!stopped) clockTimer = unref(setTimeout(tick, STALL_CLOCK_MS));
  };

  /**
   * Immediately drop stalls that a live session event has already cleared, without waiting out the
   * 5-second change debounce. Delegates to the shared `stallStillAppliesToSession` predicate so
   * `/api/away/stalls` and the Inbox counts stream stay aligned with `detectStall`.
   */
  const pruneClearedStallsForSession = (session: Session): void => {
    if (stalls.length === 0) return;
    const t = now();
    const remaining = stalls.filter(
      (stall) => stall.sessionId !== session.id || stallStillAppliesToSession(stall, session, t),
    );
    if (remaining.length === stalls.length) return;
    stalls = remaining;
    announceStallsChanged();
  };

  const scheduleChange = (): void => {
    if (!stopped && changeTimer === null) changeTimer = unref(setTimeout(tick, AWAY_POLL_MS));
  };
  const unsubscribe = registry.subscribe((event) => {
    if (event.type === "session_upsert") {
      pruneClearedStallsForSession(event.session);
    } else if (event.type === "session_remove" && stalls.some((stall) => stall.sessionId === event.id)) {
      stalls = stalls.filter((stall) => stall.sessionId !== event.id);
      announceStallsChanged();
    }
    if (AWAY_INPUT_EVENTS.has(event.type) || (event.type === "settings_config_changed" && event.domain === "away")) {
      scheduleChange();
    }
  });
  const unsubscribeUnpushed = deps.unpushedObserver?.subscribeToChanges?.((runId) => {
    if (stalls.some((stall) => stall.workflowRunId === runId)) scheduleChange();
  });
  tick();

  return {
    stop: () => {
      stopped = true;
      unsubscribe();
      unsubscribeUnpushed?.();
      clearTimers();
    },
    stalls: () => stalls,
    buffer: () => displayedBuffer(buffer),
    takePending: () => {
      const p = pending;
      pending = null;
      // A failed write loses only the marks, so a counted report may notify once more after a
      // restart; the digest is still handed over.
      if (p) {
        try {
          deps.reportsDigestClaimed?.();
        } catch (err) {
          console.error("[away] keeping the digest's report marks failed:", err);
        }
      }
      return displayedBuffer(p);
    },
    flush: () => {
      // The setting has already flipped. Fold queued transitions into the open window
      // before closing it so changes from its final batch reach the digest.
      if (buffer && changeTimer !== null) {
        clearTimeout(changeTimer);
        changeTimer = null;
        pass(true);
      }
      closeWindow();
    },
    tick,
  };
}
