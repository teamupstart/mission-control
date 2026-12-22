import { useEffect, useState } from "react";
import { Archive, Compass, RotateCcw, TriangleAlert, X } from "lucide-react";
import type { WorkStreamColor } from "@shared/work-stream.ts";
import { Icon } from "../Icon.tsx";
import { Tooltip } from "../Tooltip.tsx";
import { useClickToDismiss } from "../VoiceCardView.tsx";
import { workStreamAccentStyle } from "./palette.tsx";

/**
 * Floating Orca status notices for Work streams (Views 19 & 20 Option A):
 * - Auto-reopen notice (D21, View 19): left stream accent, selectable text, click-anywhere
 *   dismiss, Filter to <Stream> action, and Tab-reachable Dismiss.
 * - Archived / invalid filter fallback notice (D17, View 20): explains why the window
 *   returned to All streams, with View in Completed (when archived) and non-overlapping Dismiss.
 * - Cross-stream reveal notice (D25): explains why opening a session from another stream
 *   switched this window to All streams.
 */
export type WorkStreamNotice =
  | {
      id: string;
      kind: "reopen";
      streamId: string;
      streamName: string;
      streamColor: WorkStreamColor;
      message: string;
    }
  | {
      id: string;
      kind: "archived";
      streamId: string;
      streamName: string;
      streamColor: WorkStreamColor;
    }
  | {
      id: string;
      kind: "not_found";
      streamId: string;
    }
  | {
      id: string;
      kind: "cross_stream_reveal";
      sessionName: string;
      previousStreamName: string;
    };

const AUTO_DISMISS_MS = 8_000;

function NoticeCard({
  notice,
  onDismiss,
  onFilterStream,
  onViewCompleted,
}: {
  notice: WorkStreamNotice;
  onDismiss: (id: string) => void;
  onFilterStream: (streamId: string) => void;
  onViewCompleted: () => void;
}) {
  const [hovered, setHovered] = useState(false);
  const [focused, setFocused] = useState(false);
  const paused = hovered || focused;
  const clickToDismiss = useClickToDismiss();

  useEffect(() => {
    if (paused) return;
    const timer = window.setTimeout(() => onDismiss(notice.id), AUTO_DISMISS_MS);
    return () => window.clearTimeout(timer);
  }, [notice.id, onDismiss, paused]);

  const dismiss = () => onDismiss(notice.id);
  const dismissHandlers = clickToDismiss(dismiss);

  const accentStyle =
    notice.kind === "reopen"
      ? workStreamAccentStyle(notice.streamColor)
      : notice.kind === "archived"
        ? workStreamAccentStyle("var(--attention)")
        : workStreamAccentStyle("var(--muted)");

  const icon =
    notice.kind === "reopen"
      ? RotateCcw
      : notice.kind === "archived"
        ? Archive
        : notice.kind === "not_found"
          ? TriangleAlert
          : Compass;

  const heading =
    notice.kind === "reopen"
      ? `${notice.streamName} reopened`
      : "Showing All streams";

  const body =
    notice.kind === "reopen"
      ? notice.message
      : notice.kind === "archived"
        ? (
            <>
              <strong>{notice.streamName}</strong> was archived. Switched this window back to All streams.
            </>
          )
        : notice.kind === "not_found"
          ? "That work stream link no longer exists (deleted or unknown)."
          : `Switched this window from ${notice.previousStreamName} to All streams to reveal ${notice.sessionName}.`;

  // oxlint-disable-next-line jsx-a11y/no-noninteractive-element-interactions, jsx-a11y/click-events-have-key-events -- The card stays a status live region: hover/focus pause auto-dismiss, click-to-dismiss ignores text selection, and the Dismiss button is the keyboard path.
  return <div
      className={`sn-card sn-card--${notice.kind}`}
      role="status"
      aria-live="polite"
      style={accentStyle}
      onMouseEnter={() => setHovered(true)}
      onMouseLeave={() => setHovered(false)}
      onFocus={() => setFocused(true)}
      onBlur={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
          setFocused(false);
        }
      }}
      {...dismissHandlers}
    >
      <div className="sn-card-main">
        <div className="sn-card-title">
          <span className="sn-card-icon" aria-hidden="true">
            <Icon icon={icon} size="sm" />
          </span>
          <span>{heading}</span>
        </div>
        <p className="sn-card-body">{body}</p>
        {notice.kind === "reopen" && (
          <div className="sn-card-action">
            <Tooltip label={`Filter Fleet to ${notice.streamName}`}>
              <button
                type="button"
                className="btn btn-sm sn-card-primary"
                onClick={() => {
                  onFilterStream(notice.streamId);
                  dismiss();
                }}
              >
                Filter to {notice.streamName}
              </button>
            </Tooltip>
          </div>
        )}
        {notice.kind === "archived" && (
          <div className="sn-card-action">
            <Tooltip label="Open Completed work streams">
              <button
                type="button"
                className="btn btn-sm sn-card-primary"
                onClick={() => {
                  onViewCompleted();
                  dismiss();
                }}
              >
                View in Completed
              </button>
            </Tooltip>
          </div>
        )}
      </div>
      <Tooltip label="Dismiss this notice">
        <button
          type="button"
          className="btn btn-sm btn-ghost sn-card-dismiss"
          onClick={dismiss}
        >
          Dismiss <Icon icon={X} size="xs" />
        </button>
      </Tooltip>
    </div>;
}

export function WorkStreamNotices({
  notices,
  onDismiss,
  onFilterStream,
  onViewCompleted,
}: {
  notices: readonly WorkStreamNotice[];
  onDismiss: (id: string) => void;
  onFilterStream: (streamId: string) => void;
  onViewCompleted: () => void;
}) {
  if (notices.length === 0) return null;
  return (
    <div className="sn-stack" aria-label="Work stream notices">
      {notices.map((notice) => (
        <NoticeCard
          key={notice.id}
          notice={notice}
          onDismiss={onDismiss}
          onFilterStream={onFilterStream}
          onViewCompleted={onViewCompleted}
        />
      ))}
    </div>
  );
}
