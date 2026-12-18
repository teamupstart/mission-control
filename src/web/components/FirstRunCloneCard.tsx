import { useEffect, useRef, useState } from "react";
import { parseGitHubRepositoryReference } from "@shared/github-repository.mjs";
import { TRUSTED_FOLDERS_FLAG_ID } from "@shared/feature-flag-registry.ts";
import type { RepoCloneError, RepoCloneErrorCode, RepoCloneJob, RepoCloneLayout, RepoCloneResolution } from "@shared/repo-clone.ts";
import type { TrustedFolderView } from "@shared/trusted-folders.ts";
import { fetchTrustedFolders, resolveClone, startClone } from "../lib/api.ts";
import { cloneFolderGate, trustBox, trustToSend, trustedFolderCovering } from "../lib/first-run-clone.ts";
import { CLONE_COPY } from "../lib/repo-clone-copy.ts";
import { useCloneConfig } from "../useCloneConfig.ts";
import { fresherJob, useCloneJobs } from "../useCloneJobs.ts";
import { useFeatureFlag } from "../useFeatureFlag.ts";
import type { RepoIndexState } from "../useRepoIndex.ts";
import { CloneJobRow, CloneRefusal } from "./CloneJobRow.tsx";
import { Tooltip } from "./Tooltip.tsx";

/** How long typing must pause before `gh` is asked about what was typed. */
export const RESOLVE_DEBOUNCE_MS = 300;

type Resolved =
  | { state: "idle" }
  | { state: "loading"; reference: string }
  | { state: "ok"; reference: string; resolution: RepoCloneResolution }
  | { state: "error"; reference: string; error: RepoCloneError };

/**
 * The first run on an install that indexes no repository: **Clone from GitHub** by name or URL,
 * or **My checkouts are elsewhere**. It is the one place the clone folder is a required choice
 * (D3) and the one place trust is offered in the same click as the clone (D4).
 *
 * `index` is the caller's own read of the repository index, so Setup, which already holds one,
 * does not poll a second copy. `onHolding` tells the caller the card holds a clone, so the caller
 * keeps it mounted when the clone's own success fills the index (G6). `onDone` fires once for each
 * clone that lands, with the job, for the caller to hand the checkout back to the Repo step.
 */
export function FirstRunCloneCard({
  index,
  onHolding,
  onDone,
  onOpenSetup,
  onDismissDone,
  onRepositoriesChanged,
}: {
  index: RepoIndexState;
  onHolding?: (holding: boolean) => void;
  onDone?: (job: RepoCloneJob) => void;
  onOpenSetup?: (code: RepoCloneErrorCode) => void;
  /** Setup lets the done row be put away; Dispatch keeps it until the form closes. */
  onDismissDone?: () => void;
  /**
   * The index gained a repository through this card (a folder indexed, or a clone landed), for a
   * surface that must re-read what depends on it. Apart from `onDone`, which also hands the checkout back.
   */
  onRepositoriesChanged?: () => void;
}): React.JSX.Element {
  const trustedFoldersOn = useFeatureFlag(TRUSTED_FOLDERS_FLAG_ID);
  const { config, error: configError, save, reload } = useCloneConfig(true);
  const cloneJobs = useCloneJobs(true);
  const gate = cloneFolderGate(config);
  const configReady = config !== null;

  const [reference, setReference] = useState("");
  const [resolved, setResolved] = useState<Resolved>({ state: "idle" });
  const [layout, setLayout] = useState<RepoCloneLayout>("name");
  const [ticked, setTicked] = useState<boolean | null>(null);
  /**
   * The job the daemon accepted, kept until the jobs list says more. The list is a separate read
   * that can be slow or fail, and a card that forgot its clone then would show the form again and
   * let a second press start another.
   */
  const [started, setStarted] = useState<RepoCloneJob | null>(null);
  const [starting, setStarting] = useState(false);
  const [startError, setStartError] = useState<string | null>(null);
  const [editingFolder, setEditingFolder] = useState(false);
  const [folderDraft, setFolderDraft] = useState("");
  const [folderError, setFolderError] = useState<string | null>(null);
  const [savingFolder, setSavingFolder] = useState(false);
  const [elsewhereOpen, setElsewhereOpen] = useState(false);
  const [elsewhere, setElsewhere] = useState("");
  const [folders, setFolders] = useState<TrustedFolderView[] | null>(null);
  const [resolveAgain, setResolveAgain] = useState(0);
  const reads = useRef(0);
  const handedBack = useRef<string | null>(null);

  const directory = config?.directory ?? "";
  const job = fresherJob(cloneJobs.byId(started?.id ?? null), started);

  // The caller keeps the card while it holds a clone, whatever the index says by then.
  // Held from the moment Clone is pressed, not only once the daemon has answered: an index change in
  // between must not unmount the card that has to report the accepted job.
  useEffect(() => {
    onHolding?.(started !== null || starting);
  }, [started, starting, onHolding]);

  // One hand-back per landed clone, however often the jobs are re-read.
  useEffect(() => {
    if (job?.state === "done" && handedBack.current !== job.id) {
      handedBack.current = job.id;
      onDone?.(job);
      onRepositoriesChanged?.();
    }
  }, [job, onDone, onRepositoriesChanged]);

  // Which trusted folders exist, for "Covered by the trusted folder X" and for a folder saved here.
  useEffect(() => {
    if (!trustedFoldersOn) return;
    let live = true;
    void fetchTrustedFolders().then((answer) => {
      if (live && answer.ok) setFolders(answer.view.folders);
    });
    return () => {
      live = false;
    };
  }, [trustedFoldersOn, directory]);

  // Ask `gh` about what was typed, once typing pauses. A reference that cannot be one is said at once.
  useEffect(() => {
    const typed = reference.trim();
    // Every change of input retires the read in flight, whether or not the new text can be asked
    // about: an answer for text no longer in the field must never reappear under it.
    const mine = ++reads.current;
    setStartError(null);
    setLayout("name");
    setTicked(null);
    if (!typed) {
      setResolved({ state: "idle" });
      return;
    }
    if (!parseGitHubRepositoryReference(typed)) {
      setResolved({
        state: "error",
        reference: typed,
        error: { code: "unparseable", message: "That is not a github.com repository. Use owner/name or paste a https://github.com/owner/name address." },
      });
      return;
    }
    if (!configReady) return;
    setResolved({ state: "loading", reference: typed });
    const timer = setTimeout(() => {
      void resolveClone(typed, directory || undefined).then((answer) => {
        if (reads.current !== mine) return;
        setResolved(answer.ok
          ? { state: "ok", reference: typed, resolution: answer.value }
          : { state: "error", reference: typed, error: { code: answer.code ?? "unknown", message: answer.error, authorizeUrl: answer.authorizeUrl } });
      });
    }, RESOLVE_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [reference, directory, configReady, resolveAgain]);

  const resolution = resolved.state === "ok" ? resolved.resolution : null;
  // A checkout the machine already has is judged where it is, not in the clone folder.
  const existingCheckout = resolution?.onDisk?.path ?? null;
  const covering = trustedFolderCovering(folders, existingCheckout ?? directory);
  const box = trustBox({ trustedFoldersOn, resolution, directory, covering, existingCheckout });
  const isTicked = ticked ?? (box?.kind === "offer" ? box.checked : false);
  const destination = resolution?.destination ?? null;
  // Once the alternative is chosen, the row describes where the clone will go, not the taken name.
  const previewed: RepoCloneResolution | null = resolution && destination && layout === "owner-name" && destination.alternative
    ? { ...resolution, destination: { ...destination, path: destination.alternative, collision: null, alternative: null } }
    : resolution;
  const blockedByOther = destination?.collision === "other" && !resolution?.onDisk && layout === "name";
  const canClone = gate.ready && resolution !== null && !blockedByOther && !starting && job === null;

  async function clone(): Promise<void> {
    if (!resolution) return;
    setStarting(true);
    setStartError(null);
    const answer = await startClone({
      repository: `${resolution.owner}/${resolution.name}`,
      directory,
      layout,
      trust: trustToSend(box, isTicked),
    });
    setStarting(false);
    if (!answer.ok) {
      setStartError(answer.error);
      return;
    }
    setStarted(answer.value.job);
    cloneJobs.refresh();
  }

  /** Which opening of the folder editor is current, so a save finishing late closes only its own. */
  const folderEdit = useRef(0);

  async function saveFolder(path: string): Promise<void> {
    const mine = folderEdit.current;
    setSavingFolder(true);
    setFolderError(null);
    const refusal = await save(path);
    setSavingFolder(false);
    if (folderEdit.current !== mine) return;
    if (refusal) {
      setFolderError(refusal);
      return;
    }
    setEditingFolder(false);
  }

  async function addElsewhere(event: React.FormEvent): Promise<void> {
    event.preventDefault();
    const path = elsewhere.trim();
    if (!path) return;
    if (await index.addDirectory(path)) {
      setElsewhere("");
      reload();
      onRepositoriesChanged?.();
    }
  }

  const folderConfirmed = config?.source === "saved";
  // The folder could not be read: the error and its Retry say so, so "Reading..." must not.
  const readFailed = config === null && configError !== null;

  return (
    <section className="first-run-clone" aria-label={CLONE_COPY.cardTitle}>
      <h3 className="frc-title">{CLONE_COPY.cardTitle}</h3>
      <p className="frc-lead">{CLONE_COPY.cardLead}</p>

      {job ? (
        <CloneJobRow
          subject={{ kind: "job", job }}
          sizeKb={resolution?.diskUsageKb}
          coveredBy={covering?.displayPath ?? null}
          onChanged={(next) => {
            cloneJobs.refresh();
            // Cancel answers with the job as it now is, and a retry with a new one: follow it, so the
            // row keeps showing the clone the person started even if the jobs list cannot be read.
            if (next) setStarted(next);
          }}
          onOpenSetup={onOpenSetup}
          onChangeFolder={() => {
            // The folder editor lives in the form, which a shown job replaces: put the job away
            // (it stays in Setup's Clones list) so the form, with what was typed, is back.
            setStarted(null);
            setFolderDraft(directory);
            setFolderError(null);
            folderEdit.current += 1;
            setEditingFolder(true);
          }}
          onDismiss={job.state === "done" ? onDismissDone : undefined}
          doneNote={onDone ? <span className="cr-line">{CLONE_COPY.handedBack}</span> : undefined}
        />
      ) : (
        <div className="frc-form">
          <label className="field">
            <span className="field-label">{CLONE_COPY.repositoryLabel}</span>
            <input
              className="field-input"
              type="text"
              value={reference}
              placeholder={CLONE_COPY.repositoryPlaceholder}
              aria-label={CLONE_COPY.repositoryLabel}
              spellCheck={false}
              autoComplete="off"
              onChange={(event) => setReference(event.target.value)}
            />
          </label>

          <div className="frc-folder">
            <span className="field-label">{CLONE_COPY.folderLabel}</span>
            {readFailed && (
              <span className="frc-refusal">
                <span className="cr-line is-error" role="alert">{CLONE_COPY.folderReadFailed(configError)}</span>
                <span className="cr-fail-actions">
                  <Tooltip label="Read the clone folder from Mission Control again">
                    <button type="button" className="btn" onClick={reload}>{CLONE_COPY.retry}</button>
                  </Tooltip>
                </span>
              </span>
            )}
            {editingFolder ? (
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
                      setEditingFolder(false);
                      setFolderError(null);
                    }}
                  >
                    {CLONE_COPY.folderCancel}
                  </button>
                </Tooltip>
              </form>
            ) : readFailed ? null : (
              <span className="frc-folder-row">
                <code className="frc-folder-path">{directory || "..."}</code>
                {config && !folderConfirmed && <span className="frc-folder-note">{CLONE_COPY.folderSuggestedNote}</span>}
                {config && !folderConfirmed && (
                  <Tooltip label="Save this folder as where clones go. You can change it later in Setup > Repositories">
                    <button
                      className="btn btn-primary"
                      type="button"
                      disabled={savingFolder}
                      onClick={() => void saveFolder(config.suggested.path)}
                    >
                      {CLONE_COPY.folderUseThis}
                    </button>
                  </Tooltip>
                )}
                {config && (
                  <Tooltip label="Choose a different folder for clones">
                    <button
                      className="settings-link"
                      type="button"
                      onClick={() => {
                        setFolderDraft(directory);
                        setFolderError(null);
                        folderEdit.current += 1;
                        setEditingFolder(true);
                      }}
                    >
                      {CLONE_COPY.folderChange}
                    </button>
                  </Tooltip>
                )}
              </span>
            )}
            {config?.indexManagedBy === "environment" && <span className="frc-folder-note">{CLONE_COPY.folderManagedByEnvironment}</span>}
            {folderError && <span className="cr-line is-error" role="alert">{folderError}</span>}
          </div>

          {resolved.state === "loading" && <p className="frc-status" role="status">Asking GitHub about {resolved.reference}...</p>}
          {resolved.state === "error" && (
            <div className="frc-refusal">
              <CloneRefusal
                error={resolved.error}
                onRetry={() => setResolveAgain((n) => n + 1)}
                onOpenSetup={onOpenSetup}
                onChangeFolder={() => {
                  setFolderDraft(directory);
                  setFolderError(null);
                  folderEdit.current += 1;
                  setEditingFolder(true);
                }}
              />
            </div>
          )}
          {resolution && (
            <CloneJobRow subject={{ kind: "resolved", resolution: previewed ?? resolution }}>
              {destination?.collision === "other" && destination.alternative && layout === "name" && !resolution.onDisk && (
                <Tooltip label="Clone under the owner-and-name folder instead, leaving the existing folder untouched">
                  <button type="button" className="btn" onClick={() => setLayout("owner-name")}>
                    {CLONE_COPY.cloneIntoAlternative(destination.alternative)}
                  </button>
                </Tooltip>
              )}
            </CloneJobRow>
          )}

          {box?.kind === "covered" && <p className="frc-trust">{CLONE_COPY.trustedByFolder(box.folder)}</p>}
          {box?.kind === "offer" && (
            <div className="frc-trust">
              <label className="frc-trust-box">
                <Tooltip label="Give this clone Foreman, Workflows and GitHub Inspector. Never turns on YOLO merges">
                  <input type="checkbox" checked={isTicked} onChange={(event) => setTicked(event.target.checked)} />
                </Tooltip>
                <span>{box.label}</span>
              </label>
              {box.note && <span className="frc-trust-note">{box.note}</span>}
              <span className="frc-trust-note">{CLONE_COPY.trustHint}</span>
            </div>
          )}

          {startError && <p className="cr-line is-error" role="alert">{startError}</p>}
          <div className="frc-actions">
            <Tooltip label={gate.ready ? "Clone this repository and add it to the index" : (gate.reason ?? "")}>
              <button
                className="btn btn-primary"
                type="button"
                disabled={!canClone}
                aria-describedby={gate.ready || readFailed ? undefined : "frc-gate-reason"}
                onClick={() => void clone()}
              >
                {CLONE_COPY.cloneButton}
              </button>
            </Tooltip>
            {!gate.ready && !readFailed && <span id="frc-gate-reason" className="frc-gate-reason">{gate.reason}</span>}
          </div>
        </div>
      )}

      <div className="frc-elsewhere">
        <Tooltip label="Index a folder that already holds your checkouts instead of cloning">
          <button
            type="button"
            className="settings-link"
            aria-expanded={elsewhereOpen}
            onClick={() => setElsewhereOpen((open) => !open)}
          >
            {CLONE_COPY.elsewhereTab}
          </button>
        </Tooltip>
        {elsewhereOpen && (
          <form className="ri-add" onSubmit={(event) => void addElsewhere(event)}>
            <input
              className="field-input"
              type="text"
              value={elsewhere}
              placeholder={CLONE_COPY.elsewherePlaceholder}
              aria-label={CLONE_COPY.elsewhereLabel}
              spellCheck={false}
              disabled={index.writing || index.view?.managedBy === "environment"}
              onChange={(event) => setElsewhere(event.target.value)}
            />
            <Tooltip label="Add this folder to repository discovery. Indexing grants nothing">
              <button className="btn btn-primary" type="submit" disabled={index.writing || !elsewhere.trim()}>
                {CLONE_COPY.elsewhereAdd}
              </button>
            </Tooltip>
          </form>
        )}
        {elsewhereOpen && <p className="frc-trust-note">{CLONE_COPY.elsewhereHint}</p>}
        {elsewhereOpen && index.error && <p className="cr-line is-error" role="alert">{index.error}</p>}
      </div>
    </section>
  );
}
