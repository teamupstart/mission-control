import { useEffect, useState } from "react";
import type { PluginOperationName } from "@shared/plugin-api/v1/operations.ts";
import type { UiPluginActivity } from "@shared/ui-plugins.ts";
import { api } from "../lib/api.ts";
import { ConversationTimestamp } from "./ConversationTimestamp.tsx";
import { Tooltip } from "./Tooltip.tsx";

/** Each change as Settings names it. */
const ACTIONS: Record<PluginOperationName, string> = {
  "send-message": "Send a message",
  "interrupt-session": "Interrupt a session",
  "stop-session": "Stop a session",
  "rename-session": "Rename a session",
  "create-task": "Create a task",
  "edit-task": "Edit a task",
  "start-task": "Start a task",
  "reorder-task": "Move a task",
  "answer-question": "Answer a question",
  "dismiss-question": "Dismiss a question",
  "set-session-control": "Change session control",
  "set-session-settings": "Change session settings access",
  "launch-resident": "Launch a resident",
  "record-decision": "Record a workflow decision",
  "report-issue": "Report an issue",
};
const RESULTS: Record<UiPluginActivity["state"], string> = {
  started: "Running…", done: "Done", refused: "Not done", unknown: "Unknown",
};
const READ_EVERY_MS = 3_000;

export function PluginActivityTable({ activity }: { activity: readonly UiPluginActivity[] }): React.JSX.Element {
  if (activity.length === 0) return <p className="settings-hint">This plugin has not changed anything yet.</p>;
  return (
    <div className="plugin-activity-scroll" role="region" aria-label="Recent activity" tabIndex={0}>
      <table>
        <thead><tr><th scope="col">Time</th><th scope="col">Action</th><th scope="col">On</th><th scope="col">Result</th></tr></thead>
        <tbody>
          {activity.map(({ id, at, operation, target, state, reason }) => (
            <tr key={id}>
              <td><ConversationTimestamp at={at} /></td>
              <td>{ACTIONS[operation] ?? operation}</td>
              <td>{target ?? "-"}</td>
              <td className={`is-${state}`}>{RESULTS[state]}{reason && `: ${reason}`}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}

/** What one plugin changed in Mission Control, or was refused. Read only while it is open. */
export function PluginActivity({ pluginId }: { pluginId: string }): React.JSX.Element {
  const [open, setOpen] = useState(false);
  const [activity, setActivity] = useState<readonly UiPluginActivity[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    if (!open) return;
    let left = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const read = async (): Promise<void> => {
      const reply = await api.uiPluginActivity(pluginId);
      if (left) return;
      if (reply.ok && reply.activity) setActivity(reply.activity);
      setError(reply.ok ? null : `Mission Control could not read this. ${reply.error ?? "It did not answer."}`);
      timer = setTimeout(() => void read(), READ_EVERY_MS);
    };
    void read();
    return () => { left = true; clearTimeout(timer); };
  }, [open, pluginId]);
  return (
    <details className="plugin-activity" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <Tooltip label="Show or hide what this plugin changed, or was refused">
        <summary>Recent activity</summary>
      </Tooltip>
      {error && <p className="settings-error" role="alert">{error}</p>}
      {activity ? <PluginActivityTable activity={activity} /> : !error && <p className="settings-hint" role="status">Reading…</p>}
    </details>
  );
}
