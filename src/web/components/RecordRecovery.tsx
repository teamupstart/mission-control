import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { cleanupReasons, type CleanupPreviewRequest, type CleanupReview, type WorktreeCleanupIssue } from "@shared/worktree-automatic-cleanup.ts";
import { cancelCleanupReview, checkCleanupAgain, CleanupPreviewError, executeCleanup, prepareCleanup } from "../lib/api.ts";
import { Overlay, OVERLAY_IDS } from "./Overlay.tsx";
import { Tooltip } from "./Tooltip.tsx";

type Copy = NonNullable<CleanupPreviewRequest["copy"]>;

async function readCopy(files: File[], expected: string[]): Promise<Copy["files"]> {
  const selected = new Map(files.map(file => [file.webkitRelativePath.split("/").slice(1).join("/"), file]));
  if (selected.size !== files.length || files.length !== expected.length ||
      files.reduce((size, file) => size + file.size, 0) > 8 * 1024 * 1024) throw new Error();
  return Promise.all(expected.map(async name => {
    const file = selected.get(name);
    if (!file) throw new Error();
    const bytes = new Uint8Array(await file.arrayBuffer());
    let raw = "";
    for (let i = 0; i < bytes.length; i += 8192) raw += String.fromCharCode(...bytes.subarray(i, i + 8192));
    return { name, data: btoa(raw) };
  }));
}

export function RecordRecovery({ issue }: { issue: WorktreeCleanupIssue }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [review, setReview] = useState<CleanupReview>();
  const [files, setFiles] = useState<File[]>([]);
  const [confirmed, setConfirmed] = useState(false);
  const held = useRef<CleanupReview | null>(null);
  const opener = useRef<HTMLButtonElement>(null);
  const info = issue.recovery;
  const action = info?.recoveryAction;
  const submission = info?.submission;
  const title = action === "repair" ? "Review record repair" : "Review archive recovery";
  const target = review?.targets[0];
  useEffect(() => {
    if (!open) return;
    return () => {
      if (held.current) void cancelCleanupReview(held.current);
      held.current = null;
    };
  }, [open]);
  if (!info || (!action && !info.presence.startsWith("missing") && info.presence !== "unknown")) return null;
  const close = () => {
    if (busy) return;
    setOpen(false);
    setFiles([]);
    setConfirmed(false);
    setReview(undefined);
    opener.current?.focus();
  };
  async function prepare() {
    if (!action || !info) return;
    setBusy(true);
    setMessage("");
    try {
      let copy: Copy | undefined;
      if (submission && confirmed) {
        const selected = await readCopy(files, submission.files).catch(() => null);
        if (!selected) {
          setMessage(cleanupReasons.invalidCopy);
          return;
        }
        copy = { fingerprint: submission.fingerprint, originalConfirmed: true, files: selected };
      }
      const next = await prepareCleanup(action, [{ id: issue.id, generation: info.generation }], copy);
      if (!opener.current) { await cancelCleanupReview(next); return; }
      if (next.targets[0]?.outcome !== "ready") {
        setMessage(cleanupReasons[next.targets[0]?.reason ?? "inspection"]);
        return;
      }
      held.current = next;
      setReview(next);
    } catch (error) {
      const status = error instanceof CleanupPreviewError ? error.status : null;
      if (status === 409) setMessage(cleanupReasons.changed);
      else if (submission && (status === 400 || status === 413)) setMessage(cleanupReasons.invalidCopy);
      else setMessage("Could not load the review. Check your connection and try again.");
    } finally {
      setBusy(false);
    }
  }
  async function execute() {
    if (!review) return;
    setBusy(true);
    held.current = null;
    try {
      const receipt = await executeCleanup(review);
      const result = receipt && receipt !== "rejected" && receipt.targets[0];
      setMessage(result ? cleanupReasons[result.reason] : receipt === "rejected" ? cleanupReasons.changed : cleanupReasons.uncertain);
    } catch {
      setMessage(cleanupReasons.uncertain);
    } finally {
      setBusy(false);
      setOpen(false);
      setReview(undefined);
      setFiles([]);
      setConfirmed(false);
    }
  }
  return <>
    {submission && <strong>Source unavailable</strong>}
    {info.presence === "missing-registered" && <span>{cleanupReasons.registration}</span>}
    <div className="wt-slot-actions">
      {action && <Tooltip label={title + " for this checkout"}>
        <button type="button" ref={opener} className="btn" disabled={busy} onClick={() => {
          setOpen(true);
          setMessage("");
          if (action === "repair") void prepare();
        }}>{title}</button>
      </Tooltip>}
      <Tooltip label="Refresh ownership and Git registration without cleanup">
        <button className="btn" type="button" disabled={busy} onClick={async () => {
          setBusy(true);
          const ok = await checkCleanupAgain().catch(() => false);
          setMessage(ok ? "Check complete." : cleanupReasons.inspection);
          setBusy(false);
        }}>Check again</button>
      </Tooltip>
    </div>
    {!open && message && <span role="status">{message}</span>}
    {open && createPortal(<Overlay id={OVERLAY_IDS.worktreeAction} onClose={close} closable={!busy}
      className="modal wt-force-modal" role="dialog" ariaLabel={title} ariaModal>
      <header className="modal-head"><h3>{title}</h3></header>
      <div className="modal-body wt-case-details">
        <strong>{issue.label}</strong>
        <code>{issue.repoRoot}</code>
        <code>{issue.path}</code>
        {submission ? <>
          <strong>Source unavailable. Force cannot recreate missing files.</strong>
          <span>Archive {submission.archiveId} · Episode {submission.episode ?? "unrecorded"}</span>
          {!submission.files.length ? <p>The original file list is incomplete. This submission stays on hold.</p> : <>
            <span>Use a folder containing only these original files, under the listed repository folders. Maximum 8 MiB total.</span>
            {submission.files.map(name => <code key={name}>{name}</code>)}
            <span>{submission.hasDigests ? "Saved digests must match." :
              "No original digests were saved. Verify the source and episode yourself before continuing."}</span>
            {review ? <p>Publish this copy as the immutable archive for this submission. Other archives stay unchanged.</p> : <>
              <label>Recovered folder <input type="file" {...{ webkitdirectory: "" }} disabled={busy}
                onChange={e => { setFiles(Array.from(e.currentTarget.files ?? [])); setConfirmed(false); }} /></label>
              <Tooltip label="Confirm the source of the selected files before reviewing the copy">
                <label><input type="checkbox" checked={confirmed} disabled={busy || !files.length}
                  onChange={e => setConfirmed(e.currentTarget.checked)} /> I verified these files came from this submission.</label>
              </Tooltip>
            </>}
          </>}
        </> : <>
          <strong>{target?.record}</strong>
          <p>Clear this missing slot, its lease and the matching task checkout reference. Keep the task outcome, other checkouts and all files. Archive obligations stay open.</p>
          {target?.archiveIds?.map(id => <code key={id}>Archive {id}</code>)}
        </>}
        {message && <span role="alert">{message}</span>}
      </div>
      <footer className="modal-foot">
        {busy && <span role="status">Checking records…</span>}
        <Tooltip label="Leave records unchanged">
          <button className="btn" type="button" disabled={busy} onClick={close}>Cancel</button>
        </Tooltip>
        {review ? <Tooltip label="Confirm this reviewed action">
          <button className="btn btn-primary" type="button" disabled={busy} onClick={() => void execute()}>
            {submission ? "Publish recovered copy" : "Repair record"}
          </button>
        </Tooltip> : submission && !!submission.files.length && <Tooltip label="Check selected files against the submission">
          <button className="btn" type="button" disabled={!confirmed || busy} onClick={() => void prepare()}>Review copy</button>
        </Tooltip>}
      </footer>
    </Overlay>, document.body)}
  </>;
}
