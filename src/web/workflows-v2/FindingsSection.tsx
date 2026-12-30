import type { Finding } from "@shared/workflow-v2/details.ts";
import type { V2SectionProps } from "./section.ts";

/** What is still open, as the judges put it. A finding goes away when its judge passes the work. */
export function FindingsSection({ details }: V2SectionProps): React.JSX.Element | null {
  if (details.findings.length === 0) return null;
  return (
    <section className="wf-run-section" aria-label="Open findings">
      <h4>Open findings</h4>
      <ul className="wf-run-cards wf-v2-list">
        {details.findings.map((finding, index) => (
          <FindingCard key={`${finding.nodeId}:${index}`} finding={finding} from={`${finding.judge}, round ${finding.round}`} />
        ))}
      </ul>
    </section>
  );
}

export function FindingCard({ finding, from = null }: { finding: Finding; from?: string | null }): React.JSX.Element {
  return (
    <li className="wf-run-card wf-run-verdict is-fail">
      <div className="wf-run-card-head">
        <strong>{finding.title}</strong>
        {from && <span>{from}</span>}
        {finding.path && <code>{finding.line ? `${finding.path}:${finding.line}` : finding.path}</code>}
      </div>
      <p className="wf-v2-text">{finding.detail}</p>
    </li>
  );
}
