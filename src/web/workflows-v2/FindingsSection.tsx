import type { Finding } from "@shared/workflow-v2/details.ts";
import type { V2SectionProps } from "./section.ts";

/** What is still open, as the judges and Commands put it. A finding goes away when the one that raised it passes the work. */
export function FindingsSection({ details }: V2SectionProps): React.JSX.Element | null {
  if (details.findings.length === 0) return null;
  return (
    <section className="wf-run-section" aria-label="Open findings">
      <h4>Open findings</h4>
      <ul className="wf-run-cards wf-v2-list">
        {details.findings.map((finding, index) => (
          <FindingCard key={`${finding.nodeId}:${index}`} finding={finding} from={`${finding.judge}, round ${finding.round}`} by={finding.judge} />
        ))}
      </ul>
    </section>
  );
}

/** One finding of `by`. `from` says who raised it and when, where the card around it doesn't. */
export function FindingCard({ finding, by, from = null }: { finding: Finding; by: string; from?: string | null }): React.JSX.Element {
  return (
    <li className="wf-run-card wf-run-verdict is-fail">
      <div className="wf-run-card-head">
        <strong>{finding.title}</strong>
        {from && <span>{from}</span>}
        {finding.path && <code>{finding.line ? `${finding.path}:${finding.line}` : finding.path}</code>}
      </div>
      <p className="wf-v2-text">{finding.detail}</p>
      {finding.output && <pre className="wf-v2-output" role="region" aria-label={`What ${by} printed last`} tabIndex={0}>{finding.output}</pre>}
    </li>
  );
}
