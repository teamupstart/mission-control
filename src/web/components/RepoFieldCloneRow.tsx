import { useRef, useState } from "react";
import type { RepoCloneErrorCode } from "@shared/repo-clone.ts";
import { CLONE_COPY } from "../lib/repo-clone-copy.ts";
import type { RepoFieldClone } from "../useRepoFieldClone.ts";
import { CloneJobRow, CloneRefusal } from "./CloneJobRow.tsx";
import { Tooltip } from "./Tooltip.tsx";

/**
 * The Repo field's clone row (`repository-clone` preview), drawn under the field while it names a
 * GitHub repository that is not on this machine: what `gh` says it is, where it will land with a
 * **change** control, the trust box for that one repository, and the choices a taken folder or a
 * checkout already on disk call for. Once a clone starts it is phase 3's `CloneJobRow` in its job
 * states, through done and its agent-config notice. The footer's Clone and dispatch is what starts
 * it; this row starts nothing on its own except a Retry.
 *
 * A sibling of the Repo `<label>`, never inside it, so its controls do not rename the field.
 */
export function RepoFieldCloneRow({
  clone,
  className = "",
  disabled,
  onUseCheckout,
  onOpenSetup,
}: {
  clone: RepoFieldClone;
  /** Extra classes for the row's wrapper, such as Guided's dimming. */
  className?: string;
  disabled: boolean;
  /** The repository is already on disk: make that checkout the Repo value. */
  onUseCheckout: (path: string) => void;
  onOpenSetup?: (code: RepoCloneErrorCode) => void;
}): React.JSX.Element | null {
  const { config, resolved, previewed, job, box } = clone;
  const [folderDraft, setFolderDraft] = useState("");
  const [folderError, setFolderError] = useState<string | null>(null);
  const [savingFolder, setSavingFolder] = useState(false);
  const folderEdit = useRef(0);
  if (!clone.shown) return null;

  const view = config.config;
  const directory = view?.directory ?? "";

  function openFolderEditor(): void {
    setFolderDraft(directory);
    setFolderError(null);
    folderEdit.current += 1;
    clone.setEditingFolder(true);
  }

  async function saveFolder(path: string): Promise<void> {
    const mine = folderEdit.current;
    setSavingFolder(true);
    setFolderError(null);
    const refusal = await config.save(path);
    setSavingFolder(false);
    if (folderEdit.current !== mine) return;
    if (refusal) {
      setFolderError(refusal);
      return;
    }
    clone.setEditingFolder(false);
  }

  if (job) {
    return (
      <div className={`repo-field-clone${className}`} role="group" aria-label="Clone from GitHub">
        <CloneJobRow
          subject={{ kind: "job", job }}
          sizeKb={previewed?.diskUsageKb}
          coveredBy={clone.coveredBy}
          onChanged={clone.follow}
          onOpenSetup={onOpenSetup}
          onChangeFolder={openFolderEditor}
          doneNote={<span className="cr-line">{CLONE_COPY.handedBack}</span>}
        />
      </div>
    );
  }

  const resolution = resolved.state === "ok" ? resolved.resolution : null;
  const destination = resolution?.destination ?? null;

  return (
    <div className={`repo-field-clone${className}`} role="group" aria-label="Clone from GitHub">
      {!resolution?.onDisk && (
        <div className="frc-folder">
          {clone.editingFolder ? (
            <form
              className="frc-folder-edit"
              onSubmit={(event) => {
                event.preventDefault();
                if (folderDraft.trim()) void saveFolder(folderDraft.trim());
              }}
            >
              <input
                className="field-input"
                type="text"
                value={folderDraft}
                aria-label={CLONE_COPY.folderInput}
                spellCheck={false}
                onChange={(event) => setFolderDraft(event.target.value)}
              />
              <Tooltip label="Save this folder as where clones go">
                <button className="btn btn-primary" type="submit" disabled={savingFolder || !folderDraft.trim()}>
                  {CLONE_COPY.folderSave}
                </button>
              </Tooltip>
              <Tooltip label="Close this editor without saving">
                <button
                  className="btn btn-ghost"
                  type="button"
                  onClick={() => {
                    folderEdit.current += 1;
                    clone.setEditingFolder(false);
                    setFolderError(null);
                  }}
                >
                  {CLONE_COPY.folderCancel}
                </button>
              </Tooltip>
            </form>
          ) : view ? (
            <span className="frc-folder-row">
              <span>{CLONE_COPY.folderLabel}</span>
              <code className="frc-folder-path">{directory}</code>
              {view.source !== "saved" && <span className="frc-folder-note">{CLONE_COPY.folderSuggestedNote}</span>}
              <Tooltip label="Choose a different folder for clones">
                <button className="settings-link" type="button" disabled={disabled} onClick={openFolderEditor}>
                  {CLONE_COPY.folderChange}
                </button>
              </Tooltip>
            </span>
          ) : config.error ? (
            <span className="frc-refusal">
              <span className="cr-line is-error" role="alert">{CLONE_COPY.folderReadFailed(config.error)}</span>
              <span className="cr-fail-actions">
                <Tooltip label="Read the clone folder from Mission Control again">
                  <button type="button" className="btn" onClick={config.reload}>{CLONE_COPY.retry}</button>
                </Tooltip>
              </span>
            </span>
          ) : null}
          {view?.indexManagedBy === "environment" && <span className="frc-folder-note">{CLONE_COPY.folderManagedByEnvironment}</span>}
          {folderError && <span className="cr-line is-error" role="alert">{folderError}</span>}
        </div>
      )}

      {resolved.state === "loading" && <p className="frc-status" role="status">Asking GitHub about {resolved.reference}...</p>}
      {resolved.state === "error" && (
        <div className="frc-refusal">
          <CloneRefusal
            error={resolved.error}
            onRetry={clone.retryResolve}
            onOpenSetup={onOpenSetup}
            onChangeFolder={openFolderEditor}
          />
        </div>
      )}
      {resolution && previewed && (
        <CloneJobRow subject={{ kind: "resolved", resolution: previewed }}>
          {resolution.onDisk && (
            <Tooltip label="Dispatch into the checkout this machine already has, instead of cloning it again">
              <button type="button" className="btn btn-primary" disabled={disabled} onClick={() => onUseCheckout(resolution.onDisk!.path)}>
                {CLONE_COPY.useIt}
              </button>
            </Tooltip>
          )}
          {!resolution.onDisk && destination?.collision === "other" && destination.alternative && clone.layout === "name" && (
            <Tooltip label="Clone under the owner-and-name folder instead, leaving the existing folder untouched">
              <button type="button" className="btn" disabled={disabled} onClick={clone.chooseAlternative}>
                {CLONE_COPY.cloneIntoAlternative(destination.alternative)}
              </button>
            </Tooltip>
          )}
        </CloneJobRow>
      )}

      {resolution && box?.kind === "covered" && <p className="frc-trust">{CLONE_COPY.trustedByFolder(box.folder)}</p>}
      {resolution && box?.kind === "offer" && (
        <div className="frc-trust">
          <label className="frc-trust-box">
            <Tooltip label="Give this clone Foreman, Workflows and GitHub Inspector. Never turns on YOLO merges">
              <input type="checkbox" checked={clone.ticked} disabled={disabled} onChange={(event) => clone.setTicked(event.target.checked)} />
            </Tooltip>
            <span>{box.label}</span>
          </label>
          {box.note && <span className="frc-trust-note">{box.note}</span>}
          <span className="frc-trust-note">{CLONE_COPY.trustHint}</span>
        </div>
      )}
      {clone.startError && <p className="cr-line is-error" role="alert">{clone.startError}</p>}
    </div>
  );
}
