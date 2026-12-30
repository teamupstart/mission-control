import type { V2SectionProps } from "./section.ts";

/** What is still open, as the judges and Commands put it. A finding goes away when the one that raised it passes the work. */
export function FindingsSection({ details }: V2SectionProps): React.JSX.Element | null {
  if (details.findings.length === 0) return null;
  return (
    <section className="wf-run-section" aria-label="Open findings">
      <h4>Open findings</h4>
      <ul className="wf-run-cards wf-v2-list">
        {details.findings.map((finding, index) => (
          <li key={`${finding.nodeId}:${index}`} className="wf-run-card wf-run-verdict is-fail">
            <div className="wf-run-card-head">
              <strong>{finding.title}</strong>
              <span>{finding.judge}, round {finding.round}</span>
              {finding.path && <code>{finding.line ? `${finding.path}:${finding.line}` : finding.path}</code>}
            </div>
            <p className="wf-v2-text">{finding.detail}</p>
            {finding.output && <pre className="wf-v2-output" role="region" aria-label={`What ${finding.judge} printed last`} tabIndex={0}>{finding.output}</pre>}
          </li>
        ))}
      </ul>
    </section>
  );
}
