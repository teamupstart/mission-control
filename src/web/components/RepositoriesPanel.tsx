import { useRef, useState } from "react";
import { REPOSITORY_CLONE_FLAG_ID } from "@shared/feature-flag-registry.ts";
import type { IndexedDirectoryView } from "@shared/repo-index.ts";
import { SETUP_REPOSITORY_ANCHORS } from "@shared/setup-catalog.ts";
import { firstRunCardVisible } from "../lib/first-run-clone.ts";
import { openSetupFor } from "../lib/clone-setup-link.ts";
import { CLONE_COPY } from "../lib/repo-clone-copy.ts";
import { useCloneConfig } from "../useCloneConfig.ts";
import { useCloneJobs, withoutSupersededAttempts } from "../useCloneJobs.ts";
import { useFeatureFlag } from "../useFeatureFlag.ts";
import type { RepoIndexState } from "../useRepoIndex.ts";
import { CloneJobRow } from "./CloneJobRow.tsx";
import { FirstRunCloneCard } from "./FirstRunCloneCard.tsx";
import { Tooltip } from "./Tooltip.tsx";
import { CONDUCTOR_INTEGRATION_ENABLED } from "@shared/conductor-integration.ts";

function directoryStatus(row: IndexedDirectoryView): string {
  switch (row.status) {
    case "ok": {
      // Null for a readable directory means no scan could count it (a stalled mount) - never
      // "0 repositories", which would read as an empty directory.
      if (row.repoCount === null) return "count unknown";
      return `${row.repoCount} ${row.repoCount === 1 ? "repository" : "repositories"}`;
    }
    case "missing":
      return "not found";
    case "not-a-directory":
      return "not a directory";
    case "unreadable":
      return "unreadable";
    case "unsafe":
      return "unsafe path";
  }
}

function DirectoryRow({
  row,
  environment,
  saved,
  disabled,
  onRemove,
}: {
  row: IndexedDirectoryView;
  environment?: boolean;
  saved?: boolean;
  disabled?: boolean;
  onRemove?: () => void;
}): React.JSX.Element {
  return (
    <li className={`ri-row${row.status === "ok" ? "" : " is-muted"}`}>
      <span className="ri-glyph" aria-hidden>{row.status === "missing" ? "▢" : "▤"}</span>
      <Tooltip
        label={row.resolved
          ? `Resolved path: ${row.resolved}`
          : `${row.path}: ${directoryStatus(row)}`}
      >
        <span className="ri-path">{row.path}</span>
      </Tooltip>
      <span className="ri-meta">
        {row.isDefault && <span className="ri-chip ri-chip-default">default</span>}
        {environment && <span className="ri-chip">from environment</span>}
        {!saved && (
          <span className={`ri-chip ri-chip-${row.status}`}>{directoryStatus(row)}</span>
        )}
      </span>
      {onRemove
        ? (
            <Tooltip label={`Stop indexing ${row.path}`}>
              <button className="ri-remove" type="button" disabled={disabled} onClick={onRemove}>
                Remove
              </button>
            </Tooltip>
          )
        : <span />}
    </li>
  );
}

function scanAge(scannedAt: number): string {
  const seconds = Math.max(0, Math.floor((Date.now() - scannedAt) / 1000));
  if (seconds < 2) return "just now";
  if (seconds < 60) return `${seconds}s ago`;
  const minutes = Math.floor(seconds / 60);
  return `${minutes}m ago`;
}

/**
 * The Clone folder row (`repository-clone` preview): where repositories cloned from GitHub land.
 * Drawn whatever the index holds, because this is where the folder is changed after the first
 * run (D3). Until the operator confirms one it shows the suggestion, marked as not saved.
 */
function CloneFolderRow(): React.JSX.Element {
  const { config, error: readError, save, reload } = useCloneConfig(true);
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const saved = config?.source === "saved";
  const managed = config?.indexManagedBy === "environment";
  /** Which opening of the editor is current, so a save finishing late closes only its own. */
  const edit = useRef(0);

  async function submit(event: React.FormEvent): Promise<void> {
    event.preventDefault();
    if (!draft.trim()) return;
    const mine = edit.current;
    setSaving(true);
    setError(null);
    const refusal = await save(draft.trim());
    setSaving(false);
    if (edit.current !== mine) return;
    if (refusal) setError(refusal);
    else setEditing(false);
  }

  return (
    <div className="ri-clone-folder" data-anchor={SETUP_REPOSITORY_ANCHORS.cloneFolder}>
      <div className="settings-section-head">
        <h3>{CLONE_COPY.cloneFolderHeading}</h3>
        <p className="settings-hint">{CLONE_COPY.cloneFolderHint}</p>
      </div>
      {editing ? (
        <form className="ri-add" onSubmit={(event) => void submit(event)}>
          <input
            className="field-input"
            type="text"
            value={draft}
            aria-label={CLONE_COPY.folderInput}
            spellCheck={false}
            onChange={(event) => setDraft(event.target.value)}
          />
          <Tooltip label="Save this folder as where clones go">
            <button className="btn btn-primary" type="submit" disabled={saving || !draft.trim()}>
              {CLONE_COPY.folderSave}
            </button>
          </Tooltip>
          <Tooltip label="Close this editor without saving">
            <button className="btn btn-ghost" type="button" onClick={() => { edit.current += 1; setEditing(false); setError(null); }}>
              {CLONE_COPY.folderCancel}
            </button>
          </Tooltip>
        </form>
      ) : (
        <p className="ri-clone-folder-line">
          <code>{config?.directory ?? "..."}</code>
          {config && !saved && <span className="frc-folder-note"> {CLONE_COPY.folderSuggestedNote}</span>}
          {config && (
            <>
              {" "}
              <Tooltip label="Choose a different folder for clones">
                <button
                  className="settings-link"
                  type="button"
                  aria-label="Change clone folder"
                  onClick={() => { edit.current += 1; setDraft(config.directory); setError(null); setEditing(true); }}
                >
                  {CLONE_COPY.folderChange}
                </button>
              </Tooltip>
            </>
          )}
        </p>
      )}
      {config === null && readError !== null && (
        <p className="settings-error" role="alert">
          {CLONE_COPY.folderReadFailed(readError)}{" "}
          <Tooltip label="Read the clone folder from Mission Control again">
            <button className="settings-link" type="button" onClick={reload}>{CLONE_COPY.retry}</button>
          </Tooltip>
        </p>
      )}
      {managed && <p className="settings-hint">{CLONE_COPY.folderManagedByEnvironment}</p>}
      {error && <p className="settings-error" role="alert">{error}</p>}
    </div>
  );
}

/**
 * Which directories the daemon walks for repository pickers and name resolution.
 *
 * Rendered inside Setup's Repositories family, under the row that requires at least one
 * detected repository. `onChanged` runs after every write the daemon accepted, so that row
 * re-reads the index instead of reporting the count from before the edit that repaired it.
 */
export function RepositoriesPanel({
  state,
  onChanged,
}: {
  state: RepoIndexState;
  onChanged?: () => void;
}): React.JSX.Element {
  const { view, error, writing } = state;
  const [path, setPath] = useState("");
  const cloneOn = useFeatureFlag(REPOSITORY_CLONE_FLAG_ID);
  const [holdingClone, setHoldingClone] = useState(false);
  const [doneDismissed, setDoneDismissed] = useState(false);
  const cloneJobs = useCloneJobs(cloneOn);
  // The index answered with nothing, or this card holds a clone that has since filled it.
  const firstRun = firstRunCardVisible({ flagOn: cloneOn, repoCount: view?.repoCount ?? null, holdsClone: holdingClone })
    && !(doneDismissed && holdingClone);
  const environment = view?.managedBy === "environment";
  const editable = view !== null && !environment;

  const settle = async (write: Promise<boolean>): Promise<boolean> => {
    const ok = await write;
    if (ok) onChanged?.();
    return ok;
  };

  const add = async (event: React.FormEvent): Promise<void> => {
    event.preventDefault();
    const next = path.trim();
    if (!next) return;
    if (await settle(state.addDirectory(next))) setPath("");
  };

  return (
    <div className="ri-panel setup-repositories">
      <p className="settings-hint settings-blurb">
        The directories this daemon walks looking for git checkouts. The dispatch repo picker,
        {CONDUCTOR_INTEGRATION_ENABLED
          ? " tasks filed by repository name through MCP, and Conductor install candidates all read"
          : " and tasks filed by repository name through MCP both read"}{" "}
        this list. Indexing offers a checkout; it grants nothing. Trust stays separate.
      </p>

      {environment && (
        <div className="settings-warn">
          <strong>Set by the environment.</strong>{" "}
          This daemon was launched with <code>{view.environmentVariable}={view.environmentValue}</code>,
          which takes precedence over anything saved here. Unset it and restart the daemon to
          edit the saved list from this page.
        </div>
      )}

      <div className="settings-section-head">
        <h3>{environment ? "Directories indexed now" : "Indexed directories"}</h3>
        <p className="settings-hint">
          Finds checkouts and bare repositories at any depth unless limited by MISSION_REPOS_MAX_DEPTH.
          Mission Control stops at repository boundaries and skips dependency folders.
        </p>
      </div>

      <div data-anchor={SETUP_REPOSITORY_ANCHORS.directories}>
        {view === null ? (
          <div className="ri-empty">
            <strong>Reading this machine...</strong>
            <span>The directory list is unknown until the daemon answers.</span>
          </div>
        ) : view.directories.length === 0 ? (
          <div className="ri-empty">
            <strong>{environment ? "The environment indexes nothing." : "Nothing is indexed."}</strong>
            <span>
              The dispatch repo picker offers no repositories, and tasks filed by repository name
              cannot resolve until a directory is added or restored.
            </span>
          </div>
        ) : (
          <ul className="ri-rows">
            {view.directories.map((row, index) => (
              <DirectoryRow
                key={`${row.path}-${index}`}
                row={row}
                environment={environment}
                disabled={writing}
                onRemove={editable ? () => void settle(state.removeDirectory(row.path)) : undefined}
              />
            ))}
          </ul>
        )}
      </div>

      {environment && view.savedDirectories.length > 0 && (
        <div className="ri-saved">
          <div className="settings-section-head">
            <h3>Saved here, currently ignored</h3>
            <p className="settings-hint">Kept intact for when the environment override is removed.</p>
          </div>
          <ul className="ri-rows">
            {view.savedDirectories.map((row, index) => (
              <DirectoryRow key={`${row.path}-${index}`} row={row} saved />
            ))}
          </ul>
        </div>
      )}

      {/* The add slot holds the anchor itself, drawn from the first render and kept while the
          index loads, so a jump that lands before the answer keeps its flash whichever way the
          answer goes: the form for a saved index, how to add a directory for one the
          environment owns. */}
      <div className="ri-add-slot" data-anchor={SETUP_REPOSITORY_ANCHORS.add}>
        {/* The first-run card leads this slot, above the add-directory form, so the jump the
            empty Repo field, the fleet and the setup banner make lands on it. The anchor never
            moves with the index read, so a jump that arrives before the answer still flashes. */}
        {firstRun && (
          <FirstRunCloneCard
            index={state}
            onHolding={setHoldingClone}
            onOpenSetup={openSetupFor}
            onDismissDone={() => setDoneDismissed(true)}
            // Setup's checks (the "At least one detected repository" row and the banner) re-read.
            onRepositoriesChanged={onChanged}
          />
        )}
        {environment ? (
          <p className="settings-warn ri-add-env">
            To index another directory, add it to <code>{view.environmentVariable}</code> and
            restart the daemon.
          </p>
        ) : (
          <form className="ri-add" onSubmit={(event) => void add(event)}>
            <input
              className="field-input"
              type="text"
              value={path}
              placeholder="~/another-directory"
              aria-label="Directory to index"
              disabled={!editable || writing}
              onChange={(event) => setPath(event.target.value)}
            />
            <Tooltip label="Add this directory to repository discovery">
              <button className="btn btn-primary" type="submit" disabled={!editable || writing || !path.trim()}>
                Add directory
              </button>
            </Tooltip>
          </form>
        )}
      </div>

      {!environment && (
        <p className="settings-hint ri-add-hint">
          A leading <code>~</code> means your home directory. A path that does not exist yet is
          saved and reported as <em>not found</em> rather than refused.
        </p>
      )}

      {error && <p className="settings-error">{error}</p>}

      {cloneOn && <CloneFolderRow />}
      {cloneOn && cloneJobs.jobs.length > 0 && !(firstRun && holdingClone) && (
        <div className="ri-clones">
          <div className="settings-section-head">
            <h3>{CLONE_COPY.clonesHeading}</h3>
          </div>
          <ul className="ri-rows">
            {withoutSupersededAttempts(cloneJobs.jobs).map((job) => (
              <li key={job.id} className="ri-clone-item">
                <CloneJobRow
                  subject={{ kind: "job", job }}
                  // The action's own answer is kept until the list catches up, so a cancel that
                  // succeeded reads as cancelled and a retry's new job appears, even if a refresh fails.
                  onChanged={(next) => (next ? cloneJobs.record(next) : cloneJobs.refresh())}
                  onOpenSetup={openSetupFor}
                />
              </li>
            ))}
          </ul>
        </div>
      )}

      <div className="ri-actions">
        <Tooltip label="Drop the discovery cache and walk every indexed directory now">
          <button
            className="btn"
            type="button"
            data-anchor={SETUP_REPOSITORY_ANCHORS.rescan}
            disabled={view === null || writing}
            onClick={() => void settle(state.rescan())}
          >
            Rescan now
          </button>
        </Tooltip>
        {editable && view.defaultsMissing.length > 0 && (
          <Tooltip label="Add back missing seeded directories without removing your own">
            <button className="btn" type="button" disabled={writing} onClick={() => void settle(state.restoreDefaults())}>
              Restore defaults
            </button>
          </Tooltip>
        )}
        <span className="ri-count">
          {view === null
            ? "Repository count unknown"
            : view.repoCount === null || view.scannedAt === null
              ? `Repository count unknown - ${view.scanUnavailable ?? "the workspace scan is unavailable"}`
              : `${view.repoCount} ${view.repoCount === 1 ? "repository" : "repositories"} indexed · last scanned ${scanAge(view.scannedAt)}`}
        </span>
      </div>

      {!environment && (
        <p className="ri-footnote">
          <span aria-hidden>ℹ</span>
          <span>
            Four directories are seeded so a fresh install finds common checkout locations.
            Removing any row is durable and never touches files on disk. Restore defaults adds
            only missing seeded rows and leaves your own rows intact.
          </span>
        </p>
      )}
    </div>
  );
}
