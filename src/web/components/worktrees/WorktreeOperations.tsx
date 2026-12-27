import { worktreeRetryRequest, type WorktreeInventory, type WorktreeOperationView } from "@shared/worktrees.ts";
import { blockerCopy, counted, operationCopy } from "../../lib/worktree-action-copy.ts";
import type { WorktreeActions } from "../../useWorktreeActions.ts";
import { Tooltip } from "../Tooltip.tsx";
import { StatusLabel } from "./parts.tsx";

/** Accepted actions still running, and ones that stopped and nobody has read yet. Shown on every tab. */
export function WorktreeOperations({ operations, inventory, onRequest, onDismiss }: {
  operations: readonly WorktreeOperationView[];
  inventory: WorktreeInventory | null;
  onRequest: WorktreeActions["request"];
  onDismiss: (id: string) => void;
}): React.JSX.Element | null {
  if (operations.length === 0) return null;
  const pending = operations.filter((operation) => operation.state !== "failed");
  const failed = operations.filter((operation) => operation.state === "failed");
  return (
    <section className="wt-operations" aria-label="Background actions">
      {pending.length > 0 && (
        <ul className="wt-operation-list" role="status">
          {pending.map((operation) => (
            <li key={operation.id} className="wt-operation">
              <StatusLabel status={{ label: operation.state === "running" ? "Running" : "Waiting", tone: "working" }} />
              <span>{operationCopy(operation, inventory)}</span>
            </li>
          ))}
        </ul>
      )}
      {failed.length > 0 && (
        <ul className="wt-operation-list">
          {failed.map((operation) => {
            const retry = worktreeRetryRequest(operation);
            const removed = operation.completed.length;
            const left = operation.removals.length - removed;
            return (
              <li key={operation.id} className="wt-operation wt-operation-failed">
                <StatusLabel status={{ label: removed > 0 ? "Partly done" : "Did not finish", tone: "danger" }} />
                <span>
                  <strong>{operationCopy(operation, inventory)}</strong>
                  {operation.changed && removed === 0 && <span>Something changed after you confirmed, so nothing was done.</span>}
                  {removed > 0 && (
                    <>
                      <span>{removed} deleted before this stopped{left > 0 ? `, ${counted(left, "folder")} left in place` : ""}.</span>
                      <ul className="wt-operation-removed" aria-label="Already deleted">
                        {operation.completed.map((target) => <li key={target.id}><code>{target.path}</code></li>)}
                      </ul>
                    </>
                  )}
                  {operation.error && (!operation.changed || removed > 0) && <span className="wt-operation-error">{blockerCopy(operation.error)}</span>}
                </span>
                <span className="wt-operation-actions">
                  {retry && (
                    <Tooltip label={removed > 0 ? "Review only what was left in place" : "Check again and show what would happen now"}>
                      <button className="btn btn-sm" type="button" onClick={(event) => onRequest(retry, event.currentTarget, operation.id)}>Review again</button>
                    </Tooltip>
                  )}
                  <Tooltip label="Hide this message. It does not undo or retry anything">
                    <button className="btn btn-ghost btn-sm" type="button" onClick={() => onDismiss(operation.id)}>Dismiss</button>
                  </Tooltip>
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}
