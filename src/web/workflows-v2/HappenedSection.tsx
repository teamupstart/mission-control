import { useState } from "react";
import { Tooltip } from "../components/Tooltip.tsx";
import { relativeTime } from "../lib/format.ts";
import type { V2SectionProps } from "./section.ts";

const SHOWN = 12;

/** What happened in this run, newest first: rounds, reminders, failed turns and what was done about them. */
export function HappenedSection({ details }: V2SectionProps): React.JSX.Element | null {
  const [all, setAll] = useState(false);
  const { length } = details.events;
  if (length === 0) return null;
  const newest = (all ? details.events : details.events.slice(-SHOWN)).toReversed();
  return (
    <section className="wf-run-section" aria-label="What happened">
      <div className="wf-run-section-head">
        <h4>What happened</h4>
        {length > SHOWN && (
          <Tooltip label={all ? "Show only the newest entries" : "Show everything since the run began"}>
            <button type="button" className="btn" aria-expanded={all} onClick={() => setAll(!all)}>
              {all ? "Show fewer" : `Show all ${length}`}
            </button>
          </Tooltip>
        )}
      </div>
      <ol className="wf-v2-list wf-v2-events">
        {newest.map((event) => (
          <li key={event.id}>
            <span>{event.text}</span>
            <time dateTime={new Date(event.at).toISOString()}>{relativeTime(event.at)}</time>
          </li>
        ))}
      </ol>
    </section>
  );
}
