import { useEffect, useRef } from "react";
import type { WorkflowAlerts } from "@shared/protocol.ts";
import type { Alert, AlertScope, NotifySwitches } from "@shared/alerts.ts";
import {
  batchSeverity,
  detectAlerts,
  heldForAway,
  reportAlert,
  reportStillOwed,
  shouldDeliver,
  summarizeAlerts,
  workflowAlertDelivered,
  workflowAttentionStops,
  withKnownStalls,
} from "@shared/alerts.ts";
import type { AlertSettings } from "./lib/alertSettings.ts";
import { fetchReport } from "./lib/api.ts";
import { playChime, recordFallbackSound, unlockAudio } from "./lib/chime.ts";

function canNotify(): boolean {
  return typeof Notification !== "undefined" && Notification.permission === "granted";
}

function notify(
  title: string,
  body: string,
  tag: string,
  silent: boolean,
  deepLink?: { workflowRunId?: string | null; ensembleId?: string | null; reportId?: string; openTarget?: () => void },
  onOpenReport?: (reportId: string) => void,
): Notification | null {
  // Some platforms (e.g. Android Chrome) throw from `new Notification` even when
  // permission is granted (they require the service-worker path); never let that
  // escape the effect.
  try {
    const n = new Notification(title, { body, tag, silent });
    n.onclick = () => {
      window.focus();
      // One deep link per toast, the same hash routes the dashboard already owns: a
      // workflow toast opens its Run, an ensemble toast its run detail beside it.
      if (deepLink?.workflowRunId) {
        window.location.hash = `#/runs/${encodeURIComponent(deepLink.workflowRunId)}`;
      } else if (deepLink?.ensembleId) {
        window.location.hash = `#/ensembles/${encodeURIComponent(deepLink.ensembleId)}`;
      } else if (deepLink?.reportId) {
        // A report toast opens the inbox at its report.
        onOpenReport?.(deepLink.reportId);
      } else {
        // A question opens its session, a system alert its inbox row.
        deepLink?.openTarget?.();
      }
      n.close();
    };
    return n;
  } catch {
    // No desktop delivery to record in the sound rate gate.
    return null;
  }
}

export interface NotifierDelivery {
  workflowAlerts?: WorkflowAlerts;
  /**
   * The "What notifies you" switches, or null for delivery exactly as `deliverable` decides (see
   * `shouldDeliver`).
   */
  notify: NotifySwitches | null;
  /**
   * Away mode as last read from the daemon, or still being left. Reports are held while away.
   * Null until the daemon's first answer: a report raised then waits for it, and is delivered
   * then only if you are not away. Every other alert is delivered as it always was.
   */
  away: boolean | null;
  /** What a click on a report notification does, read when the click lands. */
  onOpenReport: (reportId: string) => void;
  onOpenInput?: (sessionId: string) => void;
  /** What a click on a system alert's notification does, read when the click lands. */
  onOpenSystemAlert?: (notificationId: string) => void;
  /**
   * Author keys whose reports are muted: their report alerts are not raised. Read at delivery, so
   * a notification raised before the mute stays where it is, and still opens its report.
   */
  muted?: ReadonlySet<string>;
}

const DELIVER_AS_BEFORE: NotifierDelivery = { notify: null, away: false, onOpenReport: () => undefined };

/**
 * Raise one batch: one chime at its most urgent severity, then a notification per alert. The OS
 * is a fallback only for unavailable audio, never for Sound off or an intentionally throttled
 * chime.
 */
function raiseBatch(
  alerts: Alert[], settings: AlertSettings, openReport: (reportId: string) => void,
  openInput?: (sessionId: string) => void, onNotification?: (alert: Alert, notification: Notification) => void,
  openSystemAlert?: (notificationId: string) => void,
): void {
  if (alerts.length === 0) return;
  const severity = batchSeverity(alerts);
  const fallbackSound = settings.sound && playChime(severity) === "unavailable";
  if (settings.notifications && canNotify()) {
    for (const [index, a] of alerts.entries()) {
      const audible = fallbackSound && index === 0;
      const inputSession = a.kind === "needs-input" ? a.sessionId : null;
      const systemAlert = a.systemNotificationId;
      const notification = notify(a.title, a.body, a.id, !audible, {
        workflowRunId: a.workflowRunId, ensembleId: a.ensembleId, reportId: a.reportId,
        openTarget: inputSession ? () => openInput?.(inputSession)
          : systemAlert ? () => openSystemAlert?.(systemAlert) : undefined,
      }, openReport);
      if (notification) {
        onNotification?.(a, notification);
        if (audible) recordFallbackSound(severity);
      }
    }
  }
}

/**
 * Watches the live scope and, on each transition into an attention state, fires a
 * desktop notification + a chime (per settings). The daemon already detects these
 * events and streams them; this just delivers them - zero extra tokens.
 *
 * ONLY ATTENTION ALERTS ARE DELIVERED. The engine reports everything that happened,
 * including informational events (a session going idle, a task finishing); those
 * are digest material, not interruptions, so they are dropped here and picked up by
 * the daemon's away buffer instead. This is what stops away mode from being louder
 * than being at the desk - the old behaviour, where flipping AFK on ADDED two alert
 * kinds and fired one notification each.
 *
 * `shouldDeliver` refines that: each "What notifies you" switch can
 * silence its own kind, and an agent report - info, but worth hearing at the desk - is
 * delivered unless you are away, when the digest summarises it instead.
 *
 * Stalls are the one part of the scope that does NOT arrive with the snapshot (they
 * are polled separately - see useStalls), so the first batch of them is adopted into
 * the baseline rather than treated as news; see withKnownStalls for why that matters
 * on every page load.
 *
 * `ready` (the SSE snapshot has landed) gates alerting. `useEventStream` returns
 * empty state on the first render and drops `ready` on disconnect, re-raising it on
 * each (re)connect snapshot. On INITIAL open we baseline silently; on RECONNECT we
 * neither storm (one alert per gap change) nor swallow (miss what happened while
 * away) - we coalesce the attention events missed during the gap into one catch-up.
 */
export function useNotifier(
  scope: AlertScope,
  settings: AlertSettings,
  ready: boolean,
  delivery: NotifierDelivery = DELIVER_AS_BEFORE,
): void {
  const prevRef = useRef<AlertScope | null>(null);
  const wasReadyRef = useRef(false);
  const workflowNotices = useRef(new Map<string, { stopKey: string; notification: Notification }>());
  // Read through a ref rather than listed as an effect dependency: flipping a switch or Away mode
  // changes what the NEXT alert does, and must not re-run detection on a scope that did not move.
  const deliveryRef = useRef(delivery);
  deliveryRef.current = delivery;

  useEffect(() => {
    const notices = workflowNotices.current;
    return () => {
      for (const { notification } of notices.values()) notification.close();
      notices.clear();
    };
  }, []);

  // Sound defaults on, but a fresh page load starts a suspended AudioContext that
  // only a user gesture can resume. Unlock on the first interaction anywhere, so
  // chimes aren't silently dropped after a refresh until the alert controls are used.
  useEffect(() => {
    const unlock = (): void => {
      unlockAudio();
      window.removeEventListener("pointerdown", unlock);
      window.removeEventListener("keydown", unlock);
    };
    window.addEventListener("pointerdown", unlock);
    window.addEventListener("keydown", unlock);
    return () => {
      window.removeEventListener("pointerdown", unlock);
      window.removeEventListener("keydown", unlock);
    };
  }, []);

  // Report alerts held while this window was away, or did not know yet (`heldForAway`).
  const heldRef = useRef<Alert[]>([]);
  const settingsRef = useRef(settings);
  settingsRef.current = settings;
  const scopeRef = useRef(scope);
  scopeRef.current = scope;
  const readyRef = useRef(ready);
  readyRef.current = ready;

  // Known not to be away: deliver each held report alert the return digest did not cover. One
  // read or counted meanwhile is dropped; the digest, or the operator, already has it.
  //
  // Read from the daemon rather than this window's state. The daemon marks the reports a digest
  // counted while it closes the window, before it answers the request that ends Away mode, but
  // the mark reaches this window over the event stream, which is not ordered against that
  // answer. So by the time this window knows it is back the daemon's copy already says whether
  // the digest counted the report, and this window's copy may not yet. A report the daemon
  // cannot be asked about is judged by this window's copy instead.
  // The window's copy is only trusted while its event stream is connected: a stale copy lacks the
  // digest's mark, so a report the daemon cannot be asked about while the stream is down waits for
  // the reconnect snapshot, which re-runs this.
  const awayOff = delivery.away === false;
  useEffect(() => {
    if (!awayOff || heldRef.current.length === 0) return;
    const held = heldRef.current;
    heldRef.current = [];
    void Promise.all(held.map(async (alert) => {
      const answer = alert.reportId ? await fetchReport(alert.reportId) : null;
      if (!answer && !readyRef.current) return { hold: alert };
      const report = answer?.report ?? scopeRef.current.reports?.find((r) => r.id === alert.reportId);
      return report && reportStillOwed(report) ? { report } : {};
    })).then((results) => {
      const { notify: switches, away, onOpenReport, muted } = deliveryRef.current;
      const owed: Alert[] = [];
      for (const result of results) {
        if (result.hold) heldRef.current.push(result.hold);
        if (result.report) owed.push(reportAlert(result.report, scopeRef.current.spokenNames));
      }
      // Away again by the time the reads land: hold them once more.
      if (away !== false) {
        heldRef.current.push(...owed);
        return;
      }
      raiseBatch(owed.filter((a) => shouldDeliver(a, switches, false, muted)), settingsRef.current, onOpenReport);
    });
  }, [awayOff, ready]);

  useEffect(() => {
    // A report alert raised while this window is away, or does not know yet, is held (see
    // above); everything else is decided now, exactly as before.
    const deliver = (a: Alert) => {
      const { notify: switches, away, muted, workflowAlerts } = deliveryRef.current;
      if (heldForAway(a, switches, away)) {
        heldRef.current.push(a);
        return false;
      }
      return workflowAlertDelivered(a, workflowAlerts ?? "off", workflowAlerts !== undefined)
        && shouldDeliver(a, switches, away ?? false, muted);
    };
    const openReport = (reportId: string) => deliveryRef.current.onOpenReport(reportId);
    const openSystemAlert = (notificationId: string) => deliveryRef.current.onOpenSystemAlert?.(notificationId);
    const justConnected = ready && !wasReadyRef.current;
    wasReadyRef.current = ready;

    // Do NOT touch prevRef while disconnected: on initial open it must stay null so
    // the snapshot seeds silently; across a disconnect it retains the last baseline
    // so the reconnect catch-up has something to diff against.
    if (!ready) return;

    const notices = workflowNotices.current;
    const stops = scope.liveWorkflowAttention && notices.size > 0 ? workflowAttentionStops(scope) : null;
    for (const [runId, { stopKey, notification }] of notices) {
      if (stops?.get(runId)?.attention.stopKey === stopKey) continue;
      notices.delete(runId);
      notification.close();
    }
    const rememberWorkflowNotice = (alert: Alert, notification: Notification) => {
      const { workflowRunId, workflowStopKey } = alert;
      if (!workflowRunId || !workflowStopKey) return;
      notices.get(workflowRunId)?.notification.close();
      notices.set(workflowRunId, { stopKey: workflowStopKey, notification });
      notification.onclose = () => {
        if (notices.get(workflowRunId)?.notification === notification) notices.delete(workflowRunId);
      };
    };

    if (justConnected) {
      const prev = prevRef.current;
      prevRef.current = scope;
      // Initial open: no prior baseline, so nothing was "missed" - seed silently.
      if (!prev) return;
      // Reconnect: summarize the attention-level events that happened during the
      // gap (coalesced so a long disconnect doesn't storm) instead of dropping them.
      const delivered = detectAlerts(withKnownStalls(prev, scope), scope).filter(deliver);
      // Reports and system alerts need a deep link, and a restarted daemon is exactly when a
      // failure from its boot arrives. Each workflow notice needs to stay independently
      // closable when its stop clears. Other missed alerts share the catch-up.
      const individual = (alert: Alert) => alert.kind === "report" || alert.kind === "system-alert" || alert.workflowStopKey !== undefined;
      const missed = delivered.filter(a => !individual(a));
      if (missed.length > 0) {
        const fallbackSound = settings.sound && playChime("attention") === "unavailable";
        if (settings.notifications && canNotify()) {
          const raised = notify("While the dashboard was disconnected", summarizeAlerts(missed), "reconnect-catchup", !fallbackSound);
          if (raised && fallbackSound) recordFallbackSound("attention");
        }
      }
      raiseBatch(delivered.filter(individual), settings, openReport, undefined, rememberWorkflowNotice, openSystemAlert);
      return;
    }

    const prev = prevRef.current ?? scope;
    prevRef.current = scope;

    raiseBatch(detectAlerts(withKnownStalls(prev, scope), scope).filter(deliver), settings, openReport,
      sessionId => deliveryRef.current.onOpenInput?.(sessionId), rememberWorkflowNotice, openSystemAlert);
  }, [scope, settings, ready]);
}
