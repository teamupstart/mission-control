import { relativeTime } from "../lib/format.ts";
import type { V2SectionProps } from "./section.ts";

const SHOWN = 12;

/** What happened in this run, newest first: rounds, reminders, failed turns and what was done about them. */
export function HappenedSection({ details }: V2SectionProps): React.JSX.Element | null {
  const newest = details.events.slice(-SHOWN).reverse();
  if (newest.length === 0) return null;
  return (
    <section className="wf-run-section" aria-label="What happened">
      <h4>What happened</h4>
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
