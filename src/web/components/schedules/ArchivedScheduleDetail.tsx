import { Clock } from "lucide-react";
import type { MissionSchedule } from "@shared/schedules.ts";
import { cadenceSentence, formatInstantLong } from "../../lib/schedules.ts";
import { Icon } from "../Icon.tsx";
import { RepositoryName } from "../RepositoryName.tsx";
import { Tooltip } from "../Tooltip.tsx";
import { ScheduleSpine } from "./ScheduleSpine.tsx";

/**
 * An archived mission, opened from the rail's Archived view.
 *
 * Archive stops the clock and keeps every row, and before this view existed that was a
 * one-way door: the mission left the live catalog and only a generated task's deep link could
 * reach its history. This is where an archived mission is FOUND, and where it is either
 * brought back or removed for good:
 *
 *  - **Unarchive** returns it to the live list PAUSED. Archive cleared whatever state it had,
 *    and a mission coming back must not start filing work until somebody presses Resume.
 *  - **Delete** removes it and its run history permanently. The panel owns the confirmation.
 *
 * There is no Edit here on purpose: an archived mission is not editable, and unarchiving is
 * one click away when somebody wants to change it.
 */
export function ArchivedScheduleDetail({
  schedule,
  busy,
  onUnarchive,
  onRequestDelete,
  onOpenTask,
  resolveTaskLink,
}: {
  schedule: MissionSchedule;
  /** An unarchive for this mission is in flight. */
  busy: boolean;
  onUnarchive: () => void;
  onRequestDelete: () => void;
  onOpenTask?: (taskId: string) => void;
  resolveTaskLink?: (taskId: string) => { openable: boolean; blockedReason: string | null };
}): React.JSX.Element {
  const template = schedule.template;
  return (
    <div className="rm-detail">
      <div className="rm-detail-id">
        <span className="rm-row-icon" aria-hidden>
          <Icon icon={Clock} size="md" />
        </span>
        <div className="rm-detail-name">
          <h3>{schedule.name}</h3>
          <p className="rm-detail-cadence">
            {cadenceSentence(schedule.expression, schedule.timezone)}
          </p>
          <div className="rm-detail-chips">
            <RepositoryName path={template?.repoRoot} className="rm-chip" />
            {template && <span className="rm-chip">{template.kind}</span>}
            <span className="rm-chip">revision {schedule.revision}</span>
          </div>
        </div>
        <div className="rm-detail-actions">
          <span className="rm-pill rm-pill-paused">Archived</span>
          <Tooltip label="Return this mission to the live list, paused. Resume it there to start its clock.">
            <button className="btn" onClick={onUnarchive} disabled={busy}>
              {busy ? "Unarchiving…" : "Unarchive"}
            </button>
          </Tooltip>
          <Tooltip label="Permanently delete this mission and its run history">
            <button className="btn btn-danger-ghost" onClick={onRequestDelete} disabled={busy}>
              Delete
            </button>
          </Tooltip>
        </div>
      </div>

      <div className="rm-detail-body">
        <p className="rm-banner">
          Archived
          {schedule.archivedAt !== null && (
            <>
              {" "}
              <time dateTime={new Date(schedule.archivedAt).toISOString()}>
                {formatInstantLong(schedule.archivedAt, schedule.timezone)}
              </time>
            </>
          )}
          . It does not run. Unarchive brings it back paused; Delete removes it and its history.
        </p>

        {template && (
          <div className="rm-brief">
            <span className="rm-eyebrow">Each run filed this task</span>
            <strong className="rm-brief-title">{template.title}</strong>
            <p className="rm-brief-intent">{template.intent}</p>
          </div>
        )}

        <ScheduleSpine
          key={schedule.id}
          scheduleId={schedule.id}
          schedule={schedule}
          onOpenTask={onOpenTask}
          resolveTaskLink={resolveTaskLink}
        />
      </div>
    </div>
  );
}
