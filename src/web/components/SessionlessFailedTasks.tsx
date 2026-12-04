import { useCallback, useEffect, useState } from "react";
import type {
  SessionlessFailedTask,
  SessionlessFailedTaskCursor,
  SessionlessFailedTaskPage,
} from "@shared/sessionless-failed-tasks.ts";
import { api } from "../lib/api.ts";
import { relativeTime } from "../lib/format.ts";
import { DeleteButton } from "./DeleteButton.tsx";
import { Tooltip } from "./Tooltip.tsx";

function FailedTaskRow({ task, onDeleted }: {
  task: SessionlessFailedTask;
  onDeleted: (id: string) => void;
}): React.JSX.Element {
  const [confirming, setConfirming] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function remove(): Promise<void> {
    setDeleting(true);
    setError(null);
    const result = await api.deleteTask(task.id);
    if (result.ok) {
      onDeleted(task.id);
    } else {
      setError(result.error ?? "Could not delete the task");
      setDeleting(false);
      setConfirming(false);
    }
  }

  return (
    <div className="report-row" role="group" aria-label={task.title}>
      <div className="report-row-main report-row-stack">
        <span className="report-line">
          <span className="report-name">{task.title}</span>
          <span className="report-status status-failed">failed</span>
          <span className="report-sub">{relativeTime(task.createdAt)}</span>
        </span>
        {task.error && <span className="report-sub report-failure-detail">{task.error}</span>}
        {confirming && <span className="report-sub report-failure-detail">Delete this task and any retained worktrees?</span>}
        {error && <span className="report-sub report-task-error report-failure-detail" role="alert">{error}</span>}
      </div>
      <div className="report-row-actions">
        {confirming ? (
          <>
            <Tooltip label="Delete this task and reclaim any retained worktrees">
              <button className="btn btn-danger" disabled={deleting} onClick={() => void remove()}>Confirm delete</button>
            </Tooltip>
            <Tooltip label="Keep this task and its worktrees">
              <button className="btn btn-ghost" disabled={deleting} onClick={() => setConfirming(false)}>Keep</button>
            </Tooltip>
          </>
        ) : (
          <DeleteButton className="btn btn-danger-ghost" tooltip="Delete this failed task" onClick={() => setConfirming(true)}>
            Delete
          </DeleteButton>
        )}
      </div>
    </div>
  );
}

/** Fetch history on demand, including records beyond the dashboard's live task window. */
export function SessionlessFailedTasks(): React.JSX.Element {
  const [page, setPage] = useState<SessionlessFailedTaskPage>({ tasks: [], nextCursor: null });
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(async (cursor: SessionlessFailedTaskCursor | null, signal?: AbortSignal) => {
    setLoading(true);
    setError(null);
    const result = await api.sessionlessFailedTasks(cursor, signal);
    if (signal?.aborted) return;
    if (result.ok) {
      setPage((previous) => ({
        tasks: cursor ? [...previous.tasks, ...result.tasks] : result.tasks,
        nextCursor: result.nextCursor,
      }));
    } else {
      setError(result.error ?? "Could not read failed tasks");
    }
    setLoading(false);
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void load(null, controller.signal);
    return () => controller.abort();
  }, [load]);

  function removeFromList(id: string): void {
    setPage((previous) => ({ ...previous, tasks: previous.tasks.filter((task) => task.id !== id) }));
  }

  return (
    <div aria-busy={loading}>
      {page.tasks.map((task) => <FailedTaskRow key={task.id} task={task} onDeleted={removeFromList} />)}
      {loading && <p className="report-empty" role="status">Loading failed tasks…</p>}
      {error && <p className="report-task-error" role="alert">{error}</p>}
      {!loading && !error && page.tasks.length === 0 && !page.nextCursor && (
        <p className="report-empty">No failed tasks without a session.</p>
      )}
      {(page.nextCursor || error) && (
        <Tooltip label={error ? "Retry reading failed tasks" : "Load the next page of failed tasks"}>
          <button className="btn" disabled={loading} onClick={() => void load(page.nextCursor)}>
            {error ? "Retry loading failed tasks" : "Load more failed tasks"}
          </button>
        </Tooltip>
      )}
    </div>
  );
}
