import { useState } from "react";
import { AlertTriangle, Clock, GitBranch, Layers, Trash2, X } from "lucide-react";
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
  /** Open a referencing recurring mission or task source so the operator can reassign it. */
  onOpenReference?: (ref: WorkStreamReferenceDescriptor, stream: WorkStreamSummary) => void;
  onClose: () => void;
}

type DeleteState =
  | { kind: "confirm" }
  | { kind: "has_history" }
  | { kind: "referenced"; references: WorkStreamReferenceDescriptor[] };

function referenceStateLabel(ref: WorkStreamReferenceDescriptor): string {
  if (ref.kind === "schedule") {
    if (ref.state === "paused") return "paused mission";
    if (ref.state === "archived") return "archived mission";
    return "active mission";
  }
  if (ref.kind === "task_source") {
    return ref.state === "disabled" ? "disabled source" : "active source";
  }
  return ref.state;
}

function referenceIcon(kind: WorkStreamReferenceDescriptor["kind"]) {
  if (kind === "schedule") return Clock;
  if (kind === "task_source") return GitBranch;
  return Layers;
}

/**
 * View 17 Option A: state-aware modal for deleting a work stream.
 * - Never-used streams confirm permanent removal.
 * - Streams with task history refuse deletion and offer "Mark complete instead".
 * - Streams referenced by schedules, task sources, or ensembles list each reference card
 *   with direct Reassign links (never silently redirecting to Default).
 */
export function WorkStreamDeleteModal({
  stream,
  onDeleted,
  onMarkCompleteInstead,
  onOpenReference,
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
            This stream has never held a task and is not used by any recurring mission or task
            source. Deleting removes it permanently and frees its name.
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
            <div className="ws-warn-inline" role="status">
              <Icon icon={AlertTriangle} size="sm" />
              <span>
                Still selected by{" "}
                <strong>
                  {state.references.length}{" "}
                  {state.references.length === 1 ? "source" : "sources"}
                </strong>
                . Reassign {state.references.length === 1 ? "it" : "them"} first - Mission Control
                never silently moves them to Default.
              </span>
            </div>
            <div className="ref-list" role="list">
              {state.references.map((ref) => {
                const canReassign =
                  Boolean(onOpenReference) &&
                  (ref.kind === "schedule" || ref.kind === "task_source");
                return (
                  <div key={`${ref.kind}:${ref.id}`} className="ref-item" role="listitem">
                    <span className="ref-item-main">
                      <Icon icon={referenceIcon(ref.kind)} size="xs" />
                      <strong className="ref-item-name">{ref.name}</strong>
                      <span className="ref-item-meta">({referenceStateLabel(ref)})</span>
                    </span>
                    {canReassign && (
                      <Tooltip label={`Open ${ref.name} to reassign its work stream`}>
                        <button
                          type="button"
                          className="btn btn-sm"
                          onClick={() => onOpenReference?.(ref, stream)}
                        >
                          Reassign →
                        </button>
                      </Tooltip>
                    )}
                  </div>
                );
              })}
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
