import { X } from "lucide-react";
import type { CopyToV2Result } from "@shared/workflow-v2/copy.ts";
import { Icon } from "../components/Icon.tsx";
import { Overlay, OVERLAY_IDS } from "../components/Overlay.tsx";
import { Tooltip } from "../components/Tooltip.tsx";

/** Says what became of a copy: its name, whether sessions can use it yet, and what it goes without. */
export function CopiedToV2Modal({ copied, onClose }: { copied: CopyToV2Result; onClose: () => void }): React.JSX.Element {
  const { summary, leftOut, changed, unpublished } = copied;
  return (
    <Overlay
      id={OVERLAY_IDS.workflowCopied}
      onClose={onClose}
      className="modal wf-copied"
      role="dialog"
      ariaLabel="Copied to V2"
      ariaModal
    >
      <header className="modal-head">
        <h2>Copied to V2</h2>
        <Tooltip label="Close and look at the copy (Escape)">
          <button type="button" className="icon-btn" aria-label="Close" onClick={onClose}>
            <Icon icon={X} size="sm" />
          </button>
        </Tooltip>
      </header>
      <p>
        <strong>{summary.name}</strong>{" "}
        {summary.publishedVersion !== null ? "is published as a V2 workflow." : "is a V2 draft. Publish it before you use it."}{" "}
        The V1 workflow stays as it is.
      </p>
      {unpublished && <p className="settings-warn">It couldn't be published yet: {unpublished}</p>}
      {changed.length > 0 && <p>Edited since the V1 workflow was published, and in the copy as now: {changed.join(", ")}.</p>}
      {leftOut.length === 0 ? <p>Nothing was left out.</p> : (
        <>
          <p>Left out, because V2 doesn't have it:</p>
          <ul>{leftOut.map((item) => <li key={item}>{item}</li>)}</ul>
        </>
      )}
      <footer className="modal-foot">
        <Tooltip label="Close and look at the copy">
          <button type="button" className="btn btn-primary" onClick={onClose}>Open the copy</button>
        </Tooltip>
      </footer>
    </Overlay>
  );
}
