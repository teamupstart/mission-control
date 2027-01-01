import { X } from "lucide-react";
import type { WorkflowEngine } from "@shared/workflow.ts";
import { Icon } from "../components/Icon.tsx";
import { Overlay, OVERLAY_IDS } from "../components/Overlay.tsx";
import { Tooltip } from "../components/Tooltip.tsx";

const ENGINES: ReadonlyArray<{ engine: WorkflowEngine; label: string; detail: string }> = [
  {
    engine: "v1",
    label: "V1 workflow",
    detail: "Has every setting, and can be used everywhere a workflow can.",
  },
  {
    engine: "v2",
    label: "V2 workflow (preview)",
    detail: "Fewer rules. The session submits its work, judges review it, and their findings go back in one message.",
  },
];

/** Asked before a workflow is made, because it belongs to one engine for good. */
export function NewWorkflowEngineModal({ onChoose, onClose }: {
  onChoose: (engine: WorkflowEngine) => void;
  onClose: () => void;
}): React.JSX.Element {
  return (
    <Overlay
      id={OVERLAY_IDS.workflowEngine}
      onClose={onClose}
      className="modal wf-engine-choice"
      role="dialog"
      ariaLabel="New workflow"
      ariaModal
    >
      <header className="modal-head">
        <h2>New workflow</h2>
        <Tooltip label="Close without making a workflow (Escape)">
          <button type="button" className="icon-btn" aria-label="Close" onClick={onClose}>
            <Icon icon={X} size="sm" />
          </button>
        </Tooltip>
      </header>
      <p>Which engine runs it? This can't be changed later.</p>
      <div className="wf-engine-choices">
        {ENGINES.map(({ engine, label, detail }) => (
          <Tooltip key={engine} label={`Make a ${engine === "v2" ? "V2" : "V1"} draft and open it`}>
            <button type="button" className="wf-engine-option" onClick={() => onChoose(engine)}>
              <strong>{label}</strong>
              <span>{detail}</span>
            </button>
          </Tooltip>
        ))}
      </div>
    </Overlay>
  );
}
