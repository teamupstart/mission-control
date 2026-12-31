import type { V2SectionProps } from "./section.ts";

/** Anything skipped, switched off or left open. A run that passed with notes passed with these. */
export function NotesSection({ details }: V2SectionProps): React.JSX.Element | null {
  if (details.notes.length === 0) return null;
  return (
    <section className="wf-run-section" aria-label="Notes">
      <h4>Notes</h4>
      <ul className="wf-v2-notes">
        {details.notes.map((note) => <li key={note}>{note}</li>)}
      </ul>
    </section>
  );
}
