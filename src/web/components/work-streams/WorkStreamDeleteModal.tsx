import { useState } from "react";
import { AlertTriangle, Trash2, X } from "lucide-react";
import type {
  WorkStreamReferenceDescriptor,
  WorkStreamSummary,
} from "@shared/work-stream.ts";
import { api } from "../../lib/api.ts";
import { Icon } from "../Icon.tsx";
import { OVERLAY_IDS, Overlay } from "../Overlay.tsx";
import { Tooltip } from "../Tooltip.tsx";
import { WorkStreamDiamond } from "./palette.tsx";

export interface WorkStreamDeleteModalProps {
  stream: WorkStreamSummary;
  onDeleted: (streamId: string) => void;
  onMarkCompleteInstead: (stream: WorkStreamSummary) => void;
  onClose: () => void;
}

type DeleteState =
  | { kind: "confirm" }
  | { kind: "has_history" }
  | { kind: "referenced"; references: WorkStreamReferenceDescriptor[] };

/**
 * View 17 Option A: state-aware modal for deleting a work stream.
 * - Never-used streams confirm permanent removal.
 * - Streams with task history refuse deletion and offer "Mark complete instead".
 * - Streams referenced by schedules, task sources, or ensembles list each reference card.
 */
export function WorkStreamDeleteModal({
  stream,
  onDeleted,
  onMarkCompleteInstead,
  onClose,
}: WorkStreamDeleteModalProps) {
  const [state, setState] = useState<DeleteState>(() =>
    stream.firstTaskAt !== null ? { kind: "has_history" } : { kind: "confirm" },
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const handleDelete = async () => {
    if (busy) return;
    setBusy(true);
    setError(null);
    const res = await api.deleteWorkStream(stream.id);
    setBusy(false);
    if (res.ok) {
      onDeleted(stream.id);
      return;
    }
    if (res.reason === "has_history") {
      setState({ kind: "has_history" });
      return;
    }
    if (res.reason === "referenced") {
      setState({ kind: "referenced", references: res.references });
      return;
    }
    setError(res.error);
  };

  const title =
    state.kind === "confirm"
      ? `Delete “${stream.name}”?`
      : `Can't delete “${stream.name}”`;

  return (
    <Overlay
      id={OVERLAY_IDS.workStreamDelete}
      className="modal ws-delete-modal"
      role="dialog"
      ariaLabel={title}
      ariaModal
      closable={!busy}
      onClose={onClose}
    >
      <div className="modal-head">
        <h2 className="ws-modal-title-row">
          <WorkStreamDiamond color={stream.color} size={9} />
          <span>{title}</span>
        </h2>
        <Tooltip label="Close dialog (Escape)">
          <button
            type="button"
            className="icon-btn"
            aria-label="Close"
            disabled={busy}
            onClick={onClose}
          >
            <Icon icon={X} size="md" />
          </button>
        </Tooltip>
      </div>

      <div className="modal-body ws-delete-body">
        {state.kind === "confirm" && (
          <p className="ws-modal-lead">
            This work stream has never held any tasks and will be permanently removed. Its name will
            become available again immediately.
          </p>
        )}

        {state.kind === "has_history" && (
          <p className="ws-modal-lead">
            Work streams that have held tasks cannot be deleted so task history stays intact. Mark
            it complete instead to archive it out of the active list.
          </p>
        )}

        {state.kind === "referenced" && (
          <>
            <p className="ws-modal-lead">
              This work stream is still referenced below. Update or remove these references before
              deleting it.
            </p>
            <div className="ref-list" role="list">
              {state.references.map((ref) => (
                <div key={`${ref.kind}:${ref.id}`} className="ref-item" role="listitem">
                  <span className="ref-item-name">{ref.name}</span>
                  <span className="ref-item-meta">
                    {ref.kind.replace("_", " ")} · {ref.state}
                  </span>
                </div>
              ))}
            </div>
          </>
        )}

        {error && (
          <div className="alert-inline" role="alert">
            <Icon icon={AlertTriangle} size="sm" />
            <span>{error}</span>
          </div>
        )}
      </div>

      <div className="modal-foot">
        {state.kind === "confirm" ? (
          <>
            <Tooltip label="Cancel and keep this work stream">
              <button
                type="button"
                className="btn btn-ghost"
                disabled={busy}
                onClick={onClose}
              >
                Cancel
              </button>
            </Tooltip>
            <Tooltip label={`Permanently delete ${stream.name}`}>
              <button
                type="button"
                className="btn btn-danger"
                disabled={busy}
                onClick={() => void handleDelete()}
              >
                <Icon icon={Trash2} size="xs" />
                {busy ? "Deleting…" : "Delete stream"}
              </button>
            </Tooltip>
          </>
        ) : state.kind === "has_history" ? (
          <>
            <Tooltip label="Close dialog">
              <button type="button" className="btn btn-ghost" onClick={onClose}>
                Close
              </button>
            </Tooltip>
            <Tooltip label={`Open Mark complete for ${stream.name}`}>
              <button
                type="button"
                className="btn btn-primary"
                onClick={() => onMarkCompleteInstead(stream)}
              >
                Mark complete instead
              </button>
            </Tooltip>
          </>
        ) : (
          <Tooltip label="Close dialog">
            <button type="button" className="btn btn-primary" onClick={onClose}>
              Close
            </button>
          </Tooltip>
        )}
      </div>
    </Overlay>
  );
}
