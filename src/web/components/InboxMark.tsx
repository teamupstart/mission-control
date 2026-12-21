import { FOCUSED_INBOX_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { useFeatureFlag } from "../useFeatureFlag.ts";
import { Tooltip } from "./Tooltip.tsx";
import {
  inboxBadgeText,
  inboxMarkName,
  inboxMarkTooltip,
  inboxRingArcs,
  type InboxMarkFigures,
} from "../lib/inbox-title-bar.ts";

/** The ring's box, its stroke and its radius: a 30 px mark with a 3 px ring inside the box. */
const SIZE = 30;
const STROKE = 3;
const RADIUS = (SIZE - STROKE) / 2;
const CIRCUMFERENCE = 2 * Math.PI * RADIUS;

/**
 * The title bar's Inbox mark (the `inbox-title-bar` flag, design E: Orbit ring).
 *
 * A round button at the bar's right edge: an inbox-tray glyph inside a ring whose amber arc is
 * the blocking asks and whose blue arc is the questions an agent is still working past, from 12
 * o'clock clockwise, an amber badge holding the action total, and a smaller neutral badge holding
 * the unread reports. Each badge follows its own count, so zero asks hides only the amber one.
 * While the dismissals cannot be read (`held`), the ring is a dashed amber track and both badges
 * follow the held fold's figures.
 *
 * Everything drawn is `aria-hidden`; the accessible name says it all in words, the full total
 * included, so `99+` on the badge is never the only figure. Never compacted: the words the ladder
 * would shed live in the tooltip and the name.
 */
export function InboxMark({
  figures,
  held,
  replyFailures = 0,
  focusedInbox: focusedInboxProp,
  chord,
  onOpen,
}: {
  figures: InboxMarkFigures;
  held: boolean;
  replyFailures?: number;
  focusedInbox?: boolean;
  /** The formatted `inbox` binding, named in the tooltip; empty when unbound. */
  chord: string;
  onOpen: () => void;
}): React.JSX.Element {
  const focusedInboxFlag = useFeatureFlag(FOCUSED_INBOX_FLAG_ID);
  const focusedInbox = focusedInboxProp ?? focusedInboxFlag;
  const asksBadge = inboxBadgeText(figures.asks);
  const failureBadge = asksBadge === null ? inboxBadgeText(replyFailures) : null;
  const reportsBadge = inboxBadgeText(figures.unreadReports);
  const arcs = inboxRingArcs(figures.blocking, figures.stillWorking);
  const amberLength = arcs.amber * CIRCUMFERENCE;
  const blueLength = arcs.blue * CIRCUMFERENCE;
  const centre = SIZE / 2;
  return (
    <Tooltip label={inboxMarkTooltip(figures, held, chord, replyFailures, { focusedInbox })}>
      <button
        type="button"
        className={`inbox-mark${held ? " is-held" : ""}`}
        aria-label={inboxMarkName(figures, held, replyFailures, { focusedInbox })}
        onClick={onOpen}
      >
        <svg className="inbox-mark-ring" width={SIZE} height={SIZE} viewBox={`0 0 ${SIZE} ${SIZE}`} aria-hidden focusable="false">
          {held ? (
            <circle className="inbox-mark-held" cx={centre} cy={centre} r={RADIUS} strokeWidth={STROKE} fill="none" strokeDasharray="3 3" />
          ) : (
            <>
              <circle className="inbox-mark-track" cx={centre} cy={centre} r={RADIUS} strokeWidth={STROKE} fill="none" />
              {/* Rotated a quarter turn back so both arcs start at 12 o'clock and run clockwise. */}
              <g transform={`rotate(-90 ${centre} ${centre})`}>
                {amberLength > 0 && (
                  <circle
                    className="inbox-mark-arc is-blocking"
                    cx={centre}
                    cy={centre}
                    r={RADIUS}
                    strokeWidth={STROKE}
                    fill="none"
                    strokeDasharray={`${amberLength} ${CIRCUMFERENCE}`}
                  />
                )}
                {blueLength > 0 && (
                  <circle
                    className="inbox-mark-arc is-working"
                    cx={centre}
                    cy={centre}
                    r={RADIUS}
                    strokeWidth={STROKE}
                    fill="none"
                    strokeDasharray={`${blueLength} ${CIRCUMFERENCE}`}
                    strokeDashoffset={-amberLength}
                  />
                )}
              </g>
            </>
          )}
          {/* The inbox tray: an open box with a notch for what lands in it. */}
          <path
            className="inbox-mark-glyph"
            d="M9.5 16.5 L11.2 10.5 H18.8 L20.5 16.5 V20 H9.5 Z M9.5 16.5 H12.8 L13.6 18 H16.4 L17.2 16.5 H20.5"
            fill="none"
            strokeWidth={1.4}
            strokeLinejoin="round"
          />
        </svg>
        {asksBadge !== null && <span className="inbox-mark-badge" aria-hidden>{asksBadge}</span>}
        {failureBadge !== null && <span className="inbox-mark-badge" aria-hidden>{failureBadge}</span>}
        {reportsBadge !== null && <span className="inbox-mark-reports" aria-hidden>{reportsBadge}</span>}
      </button>
    </Tooltip>
  );
}
