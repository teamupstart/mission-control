import { useEffect, useId, useRef, useState } from "react";
import type { ReviewSnoozeDelayId } from "@shared/review-snooze.ts";
import type { SystemNotification, SystemNotificationSettingsLink } from "@shared/system-notifications.ts";
import { relativeTime } from "../lib/format.ts";
import { useNow } from "../useNow.ts";
import { InboxActionButton } from "./AgentName.tsx";
import { InboxHead } from "./InboxHead.tsx";
import { RemindLaterPicker } from "./StuckCard.tsx";

/** The mark a system alert leads with, in the list and in the pane: no agent raised it. */
export const SYSTEM_ALERT_GLYPH = "◈";

/** What a system alert's controls do. Present while `system-notifications` is on. */
export interface SystemAlertControls {
  /** Start, or return, the one troubleshooting session. `sessionId` is null while it launches. */
  onFix: (id: string) => Promise<{ ok: true; taskId: string | null; sessionId: string | null } | { ok: false; error: string }>;
  /** Whether a troubleshooting task has ended. One the dashboard has not heard of yet has not. */
  taskEnded: (taskId: string) => boolean;
  /** Run the source's own retry. A retry that ran and failed is `ok: false`, like a refusal. */
  onRetry: (id: string) => Promise<{ ok: boolean; message: string }>;
  /** Resolves to why the daemon refused, or null. The row leaves on the daemon's event. */
  onAcknowledge: (id: string) => Promise<string | null>;
  onRemindLater: (itemId: string, delay: ReviewSnoozeDelayId) => Promise<string | null>;
  onShowNow: (itemId: string) => Promise<string | null>;
  onOpenSettings: (link: SystemNotificationSettingsLink) => void;
}

/** "Failed 3 times · first seen 2h ago · last 1m ago", or when it was first seen for a single failure. */
export function systemAlertOccurrence(
  notification: Pick<SystemNotification, "occurrenceCount" | "firstSeenAt" | "lastSeenAt">,
  now: number,
): string {
  const first = relativeTime(notification.firstSeenAt, now);
  if (notification.occurrenceCount === 1) return `First seen ${first}`;
  return `Failed ${notification.occurrenceCount} times · first seen ${first} · last ${relativeTime(notification.lastSeenAt, now)}`;
}

/**
 * One alert Mission Control raised about itself, with the ways to settle it.
 *
 * Only the daemon removes the row: Acknowledge, a snooze and a recovery each come back as an
 * event. So every action here reports its own refusal and otherwise leaves the row alone.
 */
export function SystemAlertCard({
  itemId,
  notification,
  controls,
  onOpenSession,
}: {
  itemId: string;
  notification: SystemNotification;
  /** Absent draws the alert without its actions. */
  controls?: SystemAlertControls;
  /** Leave the inbox for this session. */
  onOpenSession: (sessionId: string) => void;
}): React.JSX.Element {
  const { id, title, occurrenceRevision, remediationSessionId, remediationTaskId, settingsLink } = notification;
  const now = useNow(true, 30_000);
  const [busy, setBusy] = useState<"fix" | "retry" | "acknowledge" | "later" | null>(null);
  const inFlight = useRef(false);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const [laterOpen, setLaterOpen] = useState(false);
  // What the last action reported, and the problem it was about: an alert that now reports a
  // different one drops the old outcome.
  const [feedback, setFeedback] = useState<{ ok: boolean; text: string; revision: number } | null>(null);
  const revision = useRef(occurrenceRevision);
  revision.current = occurrenceRevision;
  const shown = feedback?.revision === occurrenceRevision ? feedback : null;
  const report = (ok: boolean, text: string, about = revision.current) => setFeedback({ ok, text, revision: about });

  const act = async (kind: NonNullable<typeof busy>, work: () => Promise<void>) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(kind);
    setFeedback(null);
    try {
      await work();
    } finally {
      inFlight.current = false;
      setBusy(null);
    }
  };

  // Fix with agent opens the session it starts, which usually has no id until the daemon has
  // launched it. The launch is followed by its own task, not by the alert's link to it: a launch
  // that fails at once can lose the link before this card ever draws it.
  const opening = useRef(false);
  const [launchedTask, setLaunchedTask] = useState<string | null>(null);
  const launchEnded = launchedTask !== null && controls?.taskEnded(launchedTask) === true;
  const openSession = useRef(onOpenSession);
  openSession.current = onOpenSession;
  useEffect(() => {
    if (!opening.current) return;
    if (remediationSessionId) {
      opening.current = false;
      openSession.current(remediationSessionId);
    } else if (launchEnded) {
      opening.current = false;
      setFeedback({ ok: false, text: "The troubleshooting session did not start. Try again.", revision: revision.current });
    }
  }, [remediationSessionId, launchEnded]);

  const fix = () => act("fix", async () => {
    opening.current = true;
    setLaunchedTask(null);
    const result = await controls!.onFix(id);
    if (!result.ok) {
      opening.current = false;
      report(false, result.error);
    } else if (result.sessionId && opening.current) {
      opening.current = false;
      openSession.current(result.sessionId);
    } else {
      setLaunchedTask(result.taskId);
    }
  });
  const retry = () => act("retry", async () => {
    const asked = revision.current;
    const result = await controls!.onRetry(id);
    // A success is about the problem it was asked for. A failure is often what reported the new
    // problem, so it is shown with whatever the alert says now.
    report(result.ok, result.message, result.ok ? asked : undefined);
  });
  const acknowledge = () => act("acknowledge", async () => {
    const error = await controls!.onAcknowledge(id);
    if (error) report(false, error);
  });
  const remindLater = (delay: ReviewSnoozeDelayId) => act("later", async () => {
    setLaterOpen(false);
    const error = await controls!.onRemindLater(itemId, delay);
    if (error) report(false, error);
  });

  const cardId = useId();
  const detailsId = `system-alert-details-${cardId}`;
  const laterId = `system-alert-later-${cardId}`;
  const disabled = busy !== null;
  const starting = remediationTaskId !== null && remediationSessionId === null;

  return (
    <section className="inbox-item inbox-system-alert system-alert-card" aria-label={`System alert: ${title}`}>
      <InboxHead
        subject={{ name: title, colorId: null, glyph: SYSTEM_ALERT_GLYPH }}
        facts={[
          "System alert",
          notification.sourceLabel,
          <span key="occurrence" className="system-alert-meta">{systemAlertOccurrence(notification, now)}</span>,
        ]}
        actions={controls && (
          <>
            <InboxActionButton
              action="remind-later"
              name={title}
              label="Remind me later ▾"
              tooltip="Set this alert aside for a while. It comes back at the time you pick, or at once if a different problem is reported"
              disabled={disabled}
              ariaExpanded={laterOpen}
              ariaControls={laterOpen ? laterId : undefined}
              onClick={() => setLaterOpen((open) => !open)}
            />
            <InboxActionButton
              action="acknowledge-system-alert"
              name={title}
              tooltip="Take this alert out of the inbox. It returns only for a different problem, or if this one recovers and then fails again"
              disabled={disabled}
              onClick={() => void acknowledge()}
            />
          </>
        )}
      />
      {laterOpen && <RemindLaterPicker id={laterId} name={title} onPick={(delay) => void remindLater(delay)} />}
      <p className="inbox-line system-alert-summary">{notification.summary}</p>
      {notification.details && (
        <div className="system-alert-details">
          <InboxActionButton
            action="toggle-system-alert-details"
            name={title}
            label={detailsOpen ? "Hide technical details" : "Show technical details"}
            tooltip={detailsOpen ? "Hide the technical details" : "Show what the background service reported"}
            ariaExpanded={detailsOpen}
            ariaControls={detailsOpen ? detailsId : undefined}
            onClick={() => setDetailsOpen((open) => !open)}
          />
          {detailsOpen && (
            // Focusable, so the keyboard can scroll it.
            <pre id={detailsId} tabIndex={0} role="region" aria-label="Technical details">{notification.details}</pre>
          )}
        </div>
      )}
      {controls && (
        <div className="inbox-actions">
          {remediationSessionId ? (
            <InboxActionButton
              action="open-session"
              name={title}
              className="btn btn-primary"
              tooltip="Open the session that is troubleshooting this alert (Cmd+Enter)"
              dialogDefault
              onClick={() => onOpenSession(remediationSessionId)}
            />
          ) : (notification.canFix || starting) && (
            <InboxActionButton
              action="fix-system-alert"
              name={title}
              label={starting || busy === "fix" ? "Starting agent…" : undefined}
              className="btn btn-primary"
              tooltip="Start an agent session on this problem and open it (Cmd+Enter)"
              dialogDefault="keep-open"
              disabled={disabled || starting}
              onClick={() => void fix()}
            />
          )}
          {notification.canRetry && (
            <InboxActionButton
              action="retry-system-alert"
              name={title}
              label={busy === "retry" ? "Retrying…" : undefined}
              className="btn"
              tooltip="Run what failed again now"
              disabled={disabled}
              onClick={() => void retry()}
            />
          )}
          {settingsLink && (
            <InboxActionButton
              action="open-system-alert-settings"
              name={title}
              label={settingsLink.label}
              className="btn"
              tooltip="Open the setting behind this alert"
              onClick={() => controls.onOpenSettings(settingsLink)}
            />
          )}
        </div>
      )}
      {shown && (
        <p className={shown.ok ? "inbox-line" : "inbox-line inbox-error"} role={shown.ok ? "status" : "alert"}>{shown.text}</p>
      )}
    </section>
  );
}
