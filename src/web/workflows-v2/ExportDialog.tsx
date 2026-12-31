import { useState } from "react";
import { X } from "lucide-react";
import { shareFileName, type WorkflowShare } from "@shared/workflow-v2/share.ts";
import type { WorkflowDefinition, WorkflowVersionMetadata } from "@shared/workflow.ts";
import { Icon } from "../components/Icon.tsx";
import { Overlay, OVERLAY_IDS } from "../components/Overlay.tsx";
import { Tooltip } from "../components/Tooltip.tsx";
import { messageOf, workflowRequest } from "../workflows/workflowApi.ts";
import { downloadJson } from "./download.ts";

/** Save a V2 workflow as one file: the saved draft, or a published version. */
export function ExportDialog({ workflow, versions, onClose }: {
  workflow: Pick<WorkflowDefinition, "id" | "name">;
  versions: readonly Pick<WorkflowVersionMetadata, "id" | "version">[];
  onClose: () => void;
}): React.JSX.Element {
  const [version, setVersion] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const save = async (): Promise<void> => {
    setSaving(true);
    setError(null);
    try {
      const file = await workflowRequest<WorkflowShare>(`/api/workflows/${workflow.id}/share${version ? `?version=${version}` : ""}`);
      downloadJson(shareFileName(workflow.name), file);
      onClose();
    } catch (caught) {
      setError(messageOf(caught, "The workflow couldn't be exported."));
      setSaving(false);
    }
  };
  return (
    <Overlay
      id={OVERLAY_IDS.workflowExport}
      onClose={onClose}
      className="modal wf-v2-rounds-dialog"
      role="dialog"
      ariaLabel="Export workflow"
      ariaModal
      closable={!saving}
    >
      <header className="modal-head">
        <h2>Export workflow</h2>
        <Tooltip label="Close without exporting (Escape)">
          <button type="button" className="icon-btn" aria-label="Close" disabled={saving} onClick={onClose}>
            <Icon icon={X} size="sm" />
          </button>
        </Tooltip>
      </header>
      <p>
        One file with everything {workflow.name} needs, for another Mission Control to import. It has the full text of its Personas and
        Session Actions. It never has your Commands, your folders or your trusted repositories.
      </p>
      <label className="wf-v2-field">
        What to export
        <Tooltip label="Save the draft, or a version you published earlier">
          <select className="field-input" value={version} disabled={saving} onChange={(event) => setVersion(event.target.value)}>
            <option value="">The draft as it is now</option>
            {versions.map((item) => <option key={item.id} value={item.version}>Published version {item.version}</option>)}
          </select>
        </Tooltip>
      </label>
      {error && <p className="wf-run-error" role="alert">{error}</p>}
      <footer className="modal-foot">
        <Tooltip label="Close without exporting">
          <button type="button" className="btn btn-ghost" disabled={saving} onClick={onClose}>Cancel</button>
        </Tooltip>
        <Tooltip label="Save the file on this computer">
          <button type="button" className="btn btn-primary" data-dialog-default disabled={saving} onClick={() => void save()}>
            {saving ? "Exporting…" : "Export"}
          </button>
        </Tooltip>
      </footer>
    </Overlay>
  );
}
