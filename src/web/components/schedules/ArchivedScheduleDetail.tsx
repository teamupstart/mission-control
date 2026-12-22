import { useEffect } from "react";
import { Archive, Clock } from "lucide-react";
import type { MissionSchedule } from "@shared/schedules.ts";
import { WORK_STREAM_DEFAULT_NAME } from "@shared/work-stream.ts";
import { cadenceSentence, formatInstantLong } from "../../lib/schedules.ts";
import { Icon } from "../Icon.tsx";
import { RepositoryName } from "../RepositoryName.tsx";
import { Tooltip } from "../Tooltip.tsx";
import { WorkStreamDiamond } from "../work-streams/palette.tsx";
import type { WorkStreamsPickerContext } from "../work-streams/WorkStreamCombobox.tsx";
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
  workStreams,
  busy,
  onUnarchive,
  onViewWorkStream,
  onRequestDelete,
  onOpenTask,
  resolveTaskLink,
}: {
  schedule: MissionSchedule;
  /** Shared Work streams lookup when the preview flag is on (View 26). */
  workStreams?: Pick<WorkStreamsPickerContext, "enabled" | "streamsById" | "ensureStreamDetail">;
  /** An unarchive for this mission is in flight. */
  busy: boolean;
  onUnarchive: () => void;
  onViewWorkStream?: () => void;
  onRequestDelete: () => void;
  onOpenTask?: (taskId: string) => void;
  resolveTaskLink?: (taskId: string) => { openable: boolean; blockedReason: string | null };
}): React.JSX.Element {
  const template = schedule.template;
  const workStreamsEnabled = workStreams?.enabled === true;
  const savedWorkStreamId = template?.workStreamId ?? null;
  const savedWorkStream =
    workStreamsEnabled && savedWorkStreamId
      ? workStreams.streamsById.get(savedWorkStreamId) ?? null
      : null;
  const isArchivedStream = savedWorkStream !== null && savedWorkStream.archivedAt !== null;
  const ensureStreamDetail = workStreams?.ensureStreamDetail;

  useEffect(() => {
    if (!workStreamsEnabled || !savedWorkStreamId || savedWorkStream || !ensureStreamDetail) return;
    void ensureStreamDetail(savedWorkStreamId);
  }, [workStreamsEnabled, savedWorkStreamId, savedWorkStream, ensureStreamDetail]);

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
            {workStreamsEnabled && savedWorkStreamId && (
              isArchivedStream && savedWorkStream ? (
                <span className="rm-chip rm-chip-attention">
                  <Icon icon={Archive} size="xs" />
                  <span>{savedWorkStream.name} (archived)</span>
                </span>
              ) : savedWorkStream ? (
                <span className="rm-chip rm-chip-ws">
                  <WorkStreamDiamond color={savedWorkStream.color} size={6} />
                  <span>{savedWorkStream.name}</span>
                </span>
              ) : (
                <span className="rm-chip">{savedWorkStreamId}</span>
              )
            )}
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

        {workStreamsEnabled && savedWorkStreamId && (
          <div className="rm-banner rm-banner-attention rm-ws-archived-banner" role="status">
            <span>
              {isArchivedStream && savedWorkStream ? (
                <>
                  <strong>Retained archived work stream:</strong> “{savedWorkStream.name}” is
                  archived. Unarchive this mission to reassign it or delete this mission.
                </>
              ) : (
                <>
                  <strong>Retained work stream reference:</strong> “
                  {savedWorkStream?.name ?? savedWorkStreamId}” is still selected by this archived
                  mission. Unarchive to reassign it or delete this mission before deleting that
                  stream.
                </>
              )}
            </span>
            {onViewWorkStream && isArchivedStream && (
              <span className="rm-ws-banner-actions">
                <Tooltip label="Open Completed work streams to inspect or reopen this stream">
                  <button
                    type="button"
                    className="btn btn-sm btn-ghost"
                    onClick={onViewWorkStream}
                  >
                    View stream
                  </button>
                </Tooltip>
              </span>
            )}
          </div>
        )}

        {template && (
          <div className="rm-brief">
            <span className="rm-eyebrow">Each run filed this task</span>
            <strong className="rm-brief-title">{template.title}</strong>
            <p className="rm-brief-intent">{template.intent}</p>
          </div>
        )}

        <details className="rm-config">
          <Tooltip label="Show the stored configuration for this archived mission">
            <summary>
              Configuration
              <span className="rm-dim"> - cron, time zone and task defaults</span>
            </summary>
          </Tooltip>
          <dl className="rm-kv">
            <dt>Cron expression</dt>
            <dd className="rm-mono">{schedule.expression}</dd>
            <dt>Time zone</dt>
            <dd>{schedule.timezone} · DST aware</dd>
            {template && (
              <>
                <dt>Repository</dt>
                <dd className="rm-mono">
                  <RepositoryName path={template.repoRoot} />
                </dd>
                <dt>Task defaults</dt>
                <dd>
                  {template.agent ?? "agent follows kind"} · {template.kind}
                  {template.priority ? ` · ${template.priority}` : ""}
                  {template.model ? ` · ${template.model}` : " · model follows harness default"}
                </dd>
                {workStreamsEnabled && (
                  <>
                    <dt>Work stream</dt>
                    <dd>
                      {!savedWorkStreamId
                        ? WORK_STREAM_DEFAULT_NAME
                        : isArchivedStream && savedWorkStream
                          ? `${savedWorkStream.name} (archived)`
                          : savedWorkStream
                            ? savedWorkStream.name
                            : savedWorkStreamId}
                    </dd>
                  </>
                )}
              </>
            )}
          </dl>
        </details>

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
