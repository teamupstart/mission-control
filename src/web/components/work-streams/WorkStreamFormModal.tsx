import { useEffect, useRef, useState } from "react";
import { AlertTriangle, X } from "lucide-react";
import {
  WORK_STREAM_ARCHIVED_NAME_GUIDANCE,
  WORK_STREAM_COLORS,
  WORK_STREAM_NAME_MAX,
  validateWorkStreamName,
  workStreamColorLabel,
  type WorkStreamColor,
  type WorkStreamSummary,
} from "@shared/work-stream.ts";
import { api } from "../../lib/api.ts";
import { Icon } from "../Icon.tsx";
import { OVERLAY_IDS, Overlay } from "../Overlay.tsx";
import { Tooltip } from "../Tooltip.tsx";
import { WORK_STREAM_PALETTE_OPTIONS, WorkStreamTag, workStreamColorCss } from "./palette.tsx";

const FORM_SWATCH_COLS = 3;

function renderedGridColumns(grid: HTMLElement | null, fallback: number): number {
  if (!grid || typeof window === "undefined" || typeof window.getComputedStyle !== "function") {
    return fallback;
  }
  const tracks = window.getComputedStyle(grid).gridTemplateColumns.trim();
  if (!tracks || tracks === "none") return fallback;
  const cols = tracks.split(/\s+/).filter((token) => /^\d+(?:\.\d+)?px$/.test(token)).length;
  return cols > 0 ? cols : fallback;
}

export interface WorkStreamFormModalProps {
  /** Null when creating a new stream; existing summary when editing. */
  stream: WorkStreamSummary | null;
  onSaved: (stream: WorkStreamSummary) => void;
  onClose: () => void;
}

/**
 * View 16 Option A: compact 460px Orca modal for creating or editing a work stream,
 * featuring a live chip preview strip and a 3x6 labelled 18-color radiogroup.
 */
export function WorkStreamFormModal({ stream, onSaved, onClose }: WorkStreamFormModalProps) {
  const isEdit = stream !== null;
  const [name, setName] = useState(stream?.name ?? "");
  const [color, setColor] = useState<WorkStreamColor>(stream?.color ?? WORK_STREAM_COLORS[0]);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const gridRef = useRef<HTMLDivElement>(null);
  const swatchRefs = useRef<Array<HTMLButtonElement | null>>([]);

  useEffect(() => {
    inputRef.current?.focus();
    if (isEdit) inputRef.current?.select();
  }, [isEdit]);

  const trimmed = name.trim();
  const canSubmit = !saving && trimmed.length > 0;

  const submit = async () => {
    if (saving) return;
    const validated = validateWorkStreamName(name);
    if (!validated.ok) {
      setError(validated.error);
      return;
    }
    setSaving(true);
    setError(null);
    const res = isEdit
      ? await api.updateWorkStream(stream.id, { name: validated.name, color })
      : await api.createWorkStream({ name: validated.name, color });
    setSaving(false);
    if (!res.ok) {
      if (res.reason === "archived_name") {
        setError(
          `${validated.name} is archived. ${WORK_STREAM_ARCHIVED_NAME_GUIDANCE.replace("Reopen it", "Reopen it from Completed")}`,
        );
      } else {
        setError(res.error);
      }
      return;
    }
    onSaved(res.stream);
  };

  return (
    <Overlay
      id={OVERLAY_IDS.workStreamForm}
      className="modal ws-form-modal"
      role="dialog"
      ariaLabel={isEdit ? "Edit work stream" : "New work stream"}
      ariaModal
      closable={!saving}
      onClose={onClose}
    >
      <div className="modal-head">
        <h2>{isEdit ? "Edit work stream" : "New work stream"}</h2>
        <Tooltip label="Close without saving (Escape)">
          <button
            type="button"
            className="icon-btn"
            aria-label="Close"
            disabled={saving}
            onClick={onClose}
          >
            <Icon icon={X} size="md" />
          </button>
        </Tooltip>
      </div>

      <form
        onSubmit={(e) => {
          e.preventDefault();
          void submit();
        }}
      >
        <div className="modal-body ws-form-body">
          <div className="ws-preview-strip">
            <span className="ws-preview-label">Preview</span>
            <WorkStreamTag name={trimmed || "Payments v2"} color={color} />
          </div>

          <div className="ws-field">
            <div className="ws-field-head">
              <label htmlFor="ws-form-name">Name</label>
              <span className="ws-char-count">
                {trimmed.length} / {WORK_STREAM_NAME_MAX}
              </span>
            </div>
            <input
              ref={inputRef}
              id="ws-form-name"
              type="text"
              className="ws-text-input"
              placeholder="e.g. Payments v2"
              maxLength={WORK_STREAM_NAME_MAX}
              value={name}
              disabled={saving}
              onChange={(e) => {
                setName(e.target.value);
                if (error) setError(null);
              }}
            />
          </div>

          <div className="ws-field">
            <div className="ws-field-head">
              <span className="ws-field-label">Colour</span>
              <span className="ws-color-selected">{workStreamColorLabel(color)}</span>
            </div>
            <div
              ref={gridRef}
              className="sw-pill-grid"
              role="radiogroup"
              aria-label="Work stream colour"
            >
              {WORK_STREAM_PALETTE_OPTIONS.map((opt, idx) => {
                const selected = color === opt.color;
                const cssColor = workStreamColorCss(opt.color);
                return (
                  <Tooltip key={opt.color} label={`Select ${opt.name}`}>
                      <button
                        ref={(el) => {
                          swatchRefs.current[idx] = el;
                        }}
                        type="button"
                        role="radio"
                        aria-checked={selected}
                        tabIndex={selected ? 0 : -1}
                        className={`sw-pill${selected ? " is-selected" : ""}`}
                        style={{ "--ws-c": cssColor } as React.CSSProperties}
                        disabled={saving}
                        onClick={() => setColor(opt.color)}
                        onKeyDown={(e) => {
                          const count = WORK_STREAM_PALETTE_OPTIONS.length;
                          const cols = renderedGridColumns(gridRef.current, FORM_SWATCH_COLS);
                          let nextIdx = -1;
                          if (e.key === "ArrowRight") {
                            nextIdx = (idx + 1) % count;
                          } else if (e.key === "ArrowLeft") {
                            nextIdx = (idx - 1 + count) % count;
                          } else if (e.key === "ArrowDown") {
                            nextIdx = (idx + cols) % count;
                          } else if (e.key === "ArrowUp") {
                            nextIdx = (idx - cols + count) % count;
                          } else if (e.key === "Home") {
                            nextIdx = 0;
                          } else if (e.key === "End") {
                            nextIdx = count - 1;
                          }
                          if (nextIdx >= 0) {
                            e.preventDefault();
                            setColor(WORK_STREAM_PALETTE_OPTIONS[nextIdx]!.color);
                            swatchRefs.current[nextIdx]?.focus();
                          }
                        }}
                      >
                        <span
                          className="sw-pill-dot"
                          style={{ backgroundColor: cssColor }}
                          aria-hidden="true"
                        />
                        <span className="sw-pill-name">{opt.name}</span>
                      </button>
                  </Tooltip>
                );
              })}
            </div>
          </div>

          {error && (
            <div className="alert-inline" role="alert">
              <Icon icon={AlertTriangle} size="sm" />
              <span>{error}</span>
            </div>
          )}
        </div>

        <div className="modal-foot">
          <Tooltip label="Close without saving">
            <button
              type="button"
              className="btn btn-ghost"
              disabled={saving}
              onClick={onClose}
            >
              Cancel
            </button>
          </Tooltip>
          <Tooltip label={isEdit ? "Save work stream changes" : "Create this work stream"}>
            <button
              type="submit"
              className="btn btn-primary"
              disabled={!canSubmit}
            >
              {saving
                ? isEdit
                  ? "Saving…"
                  : "Creating…"
                : isEdit
                  ? "Save changes"
                  : "Create work stream"}
            </button>
          </Tooltip>
        </div>
      </form>
    </Overlay>
  );
}
