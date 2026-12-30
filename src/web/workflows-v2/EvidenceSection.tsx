import { useState } from "react";
import type { V2EvidenceView } from "@shared/workflow-v2/details.ts";
import { Tooltip } from "../components/Tooltip.tsx";
import { formatBytes } from "../lib/format.ts";
import { fileUrl, type V2SectionProps } from "./section.ts";
import { StoredFile } from "./StoredFile.tsx";

/** What the session attached to show its work is right, as the judges get it. */
export function EvidenceSection({ details }: V2SectionProps): React.JSX.Element | null {
  if (details.evidence.length === 0) return null;
  return (
    <section className="wf-run-section" aria-label="Evidence">
      <h4>Evidence</h4>
      <ul className="wf-run-cards wf-v2-list wf-v2-evidence">
        {details.evidence.map((item) => <Evidence key={item.id} runId={details.summary.id} item={item} />)}
      </ul>
    </section>
  );
}

const from = (item: V2EvidenceView): string =>
  item.earlier ? "From an earlier review" : item.round === null ? "Not used yet" : `Round ${item.round}`;

function Evidence({ runId, item }: { runId: string; item: V2EvidenceView }): React.JSX.Element {
  const [shown, setShown] = useState(false);
  const url = item.fileKey && fileUrl(runId, item.fileKey);
  const caption = item.caption || item.label;
  return (
    <li className="wf-run-card">
      <div className="wf-run-card-head">
        <strong>{item.kind === "command" ? <code>{item.label}</code> : item.label}</strong>
        <span>{from(item)}</span>
        {item.exitCode !== null && <span>Exit code {item.exitCode}</span>}
        <span>{formatBytes(item.bytes)}</span>
        {url && item.kind !== "image" && (
          <Tooltip label={item.kind === "command" ? "Show what the command printed" : "Show the text"}>
            <button type="button" className="btn wf-v2-end" aria-expanded={shown} aria-label={`${shown ? "Hide" : "Show"} ${item.label}`} onClick={() => setShown(!shown)}>
              {shown ? "Hide" : "Show"}
            </button>
          </Tooltip>
        )}
      </div>
      {item.caption && <p className="wf-v2-text">{item.caption}</p>}
      {item.dropped && <p>Not kept: {item.dropped}</p>}
      {url && item.kind === "image" && (
        <Tooltip label="Open the image in a new tab">
          <a className="wf-v2-image" href={url} target="_blank" rel="noreferrer">
            <img src={url} alt={caption} loading="lazy" />
          </a>
        </Tooltip>
      )}
      {url && shown && <StoredFile url={url}>{(text) => <pre>{text || "It printed nothing."}</pre>}</StoredFile>}
    </li>
  );
}
