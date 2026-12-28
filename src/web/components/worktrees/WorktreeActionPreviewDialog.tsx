import type { WorktreeActionAffected, WorktreeActionPreview, WorktreeInventory, WorktreeRiskKey } from "@shared/worktrees.ts";
import { formatBytes } from "../../lib/format.ts";
import { blockerCopy, deletedIds, locateWorktrees, riskCopy, worktreeActionCopy } from "../../lib/worktree-action-copy.ts";
import { ownerWords, worktreeStatus } from "../../lib/worktree-view.ts";
import { useActionDialog } from "../../useActionDialog.ts";
import { Overlay, OVERLAY_IDS } from "../Overlay.tsx";
import { Tooltip } from "../Tooltip.tsx";

function sizeOf(affected: readonly WorktreeActionAffected[]): string | null {
  const known = affected.filter((item) => item.diskBytes !== null);
  if (known.length === 0) return null;
  const bytes = known.reduce((sum, item) => sum + item.diskBytes!, 0);
  if (bytes === 0) return null;
  const total = formatBytes(bytes);
  return known.length === affected.length ? total : `at least ${total}`;
}

/**
 * The confirmation every action in the split view goes through. It is the same server preview
 * and the same Execute as everywhere else; only the words differ, and the server's own are in
 * Technical details.
 */
export function WorktreeActionPreviewDialog({ preview, inventory, error, changed, busy, onClose, onExecute, onRefresh }: {
  preview: WorktreeActionPreview;
  inventory: WorktreeInventory | null;
  error: string | null;
  changed: boolean;
  busy: boolean;
  onClose: () => void;
  onExecute: (acks: WorktreeRiskKey[]) => void;
  onRefresh: () => void;
}): React.JSX.Element {
  const { dialog, isAcknowledged, acknowledge, acknowledged, acknowledgements } = useActionDialog(preview);
  const copy = worktreeActionCopy(preview, inventory);
  const byId = locateWorktrees(inventory);
  const spansRepositories = new Set(preview.affected.map((item) => byId.get(item.id)?.repo.id ?? null)).size > 1;
  const deleted = deletedIds(preview, byId);
  const size = sizeOf(preview.affected.filter((item) => deleted.has(item.id)));
  const required = preview.risks.filter((risk) => preview.requiredAcknowledgements.includes(risk.key));
  // Nothing to accept, but still true: said in view when it changes what a person would decide.
  const stated = preview.risks.filter((risk) => !required.includes(risk));
  return (
    <Overlay id={OVERLAY_IDS.worktreeAction} onClose={onClose} className="modal wt-action-modal wtv-dialog" role="dialog" ariaLabel={copy.title} closable={!busy}>
      <div ref={dialog}>
        <header className="modal-head">
          <h3>{copy.title}</h3>
          <Tooltip label="Close without changing anything">
            <button className="btn btn-ghost" type="button" onClick={onClose} disabled={busy}>Close</button>
          </Tooltip>
        </header>
        <div className="modal-body wt-action-body">
          {changed && (
            <div className="wt-changed" role="alert">
              <strong>Something changed since you opened this.</strong>
              <p>Nothing was done. Review it again to see how things are now.</p>
              <Tooltip label="Check again and show what would happen now">
                <button className="btn btn-secondary" type="button" onClick={onRefresh}>Review again</button>
              </Tooltip>
            </div>
          )}
          {!changed && error && <p className="settings-error" role="alert">{error}</p>}
          {preview.blockers.length > 0 && (
            <section className="wt-blockers">
              <h4>This cannot run yet</h4>
              <ul>{[...new Set(preview.blockers.map(blockerCopy))].map((words) => <li key={words}>{words}</li>)}</ul>
            </section>
          )}
          {copy.facts.length > 0 && (
            <dl className="wtv-facts">
              {copy.facts.map((fact) => (
                <div key={fact.term}><dt>{fact.term}</dt><dd>{fact.text}{fact.term === "Deleted" && size && ` Frees ${size}.`}</dd></div>
              ))}
            </dl>
          )}
          {copy.warning && <p className="wtv-warning">{copy.warning}</p>}
          {preview.allowed && stated.some((risk) => risk.key === "occupied") && (
            <p className="wtv-warning">Programs are running in one or more of these folders.</p>
          )}
          {preview.affected.length > 0 && (
            <ul className="wtv-affected" aria-label="What this covers">
              {preview.affected.map((item) => {
                const found = byId.get(item.id);
                return (
                  <li key={`${item.provider}:${item.id}`}>
                    {found && <b>{spansRepositories && `${found.repo.name} `}#{found.slot.ordinal}</b>}
                    <span>
                      <span>{item.owner ? ownerWords(item.owner) : (found ? worktreeStatus(found.slot).what : item.path)}</span>
                      {(found || item.owner) && <code>{item.path}</code>}
                    </span>
                    {deleted.has(item.id) && <small>{item.diskBytes === null ? "" : formatBytes(item.diskBytes)}</small>}
                  </li>
                );
              })}
            </ul>
          )}
          {preview.recovery && (
            <section>
              <h4>Safety checks</h4>
              <ul className="wtv-checks">
                {preview.recovery.checks.map((check) => (
                  <li key={check.label} className={check.status === "passed" ? undefined : "wtv-danger"}>
                    <b>{check.status === "passed" ? "Passed" : check.status === "failed" ? "Failed" : "Could not check"}</b>
                    <span>{check.label}{check.status !== "passed" && <small>{check.detail}</small>}</span>
                  </li>
                ))}
              </ul>
            </section>
          )}
          {required.length > 0 && (
            <fieldset className="wt-acknowledgements">
              <legend>Confirm first</legend>
              {required.map((risk) => (
                <Tooltip key={risk.key} label="Tick to confirm you accept this">
                  <label>
                    <input type="checkbox" checked={isAcknowledged(risk.key)} onChange={(event) => acknowledge(risk.key, event.target.checked)} />
                    {riskCopy(risk)}
                  </label>
                </Tooltip>
              ))}
            </fieldset>
          )}
          {(preview.consequences.length > 0 || stated.length > 0 || preview.recovery) && (
            <details className="wtv-more" open={copy.facts.length === 0}>
              <Tooltip label="Read exactly what Mission Control will do"><summary>Technical details</summary></Tooltip>
              <ul>
                {preview.recovery && <li>Held back: {preview.recovery.reason ?? "reason not recorded"}</li>}
                {preview.recovery && <li>Kind: {preview.recovery.category ?? "not recorded"}. Since: {preview.recovery.quarantinedAt === null ? "not recorded" : new Date(preview.recovery.quarantinedAt).toLocaleString()}</li>}
                {preview.consequences.map((item) => <li key={item}>{item}</li>)}
                {stated.map((risk) => <li key={risk.key}>{risk.label}</li>)}
                {preview.blockers.filter((item) => blockerCopy(item) !== item).map((item) => <li key={item}>{item}</li>)}
              </ul>
            </details>
          )}
          {preview.allowed && !changed && <p className="wtv-note">Everything here is checked again first. If anything changed, nothing is done and you can review it again.</p>}
        </div>
        <footer className="modal-foot">
          <Tooltip label="Go back without changing anything">
            <button className="btn btn-ghost" type="button" onClick={onClose} disabled={busy}>Cancel</button>
          </Tooltip>
          <Tooltip label={!preview.allowed ? "This cannot run until what is listed above is resolved" : acknowledged ? "Runs in the background, so you can keep working" : "Confirm the points above first"}>
            <button data-dialog-default className={`btn ${copy.danger ? "btn-danger" : "btn-send"}`} type="button" disabled={busy || changed || !preview.allowed || !acknowledged}
              onClick={() => onExecute(acknowledgements)}>{busy ? "Starting…" : copy.confirm}</button>
          </Tooltip>
        </footer>
      </div>
    </Overlay>
  );
}
