import { useEffect, useState } from "react";
import { Archive, Clock, Moon } from "lucide-react";
import type { MissionSchedule } from "@shared/schedules.ts";
import { WORK_STREAM_DEFAULT_NAME } from "@shared/work-stream.ts";
import { Icon } from "../Icon.tsx";
import { scheduleIsRunnable } from "@shared/schedules.ts";
import type { WorkflowSummary } from "@shared/workflow.ts";
import { runScheduleNow, setScheduleEnabled } from "../../lib/api.ts";
import {
  SCHEDULE_HEALTH_REASON_LABELS,
  afterWorkLabel,
  cadenceSentence,
  completionPolicyLabel,
  executionModeLabel,
  formatInstantLong,
  missedPolicyLabel,
  occurrenceStatusView,
  overlapPolicyLabel,
  scheduleHealthLabel,
  scheduleHealthTone,
} from "../../lib/schedules.ts";
import { RepositoryName } from "../RepositoryName.tsx";
import { Tooltip } from "../Tooltip.tsx";
import { WorkStreamDiamond } from "../work-streams/palette.tsx";
import type { WorkStreamsPickerContext } from "../work-streams/WorkStreamCombobox.tsx";
import { ScheduleSpine } from "./ScheduleSpine.tsx";

/**
 * Everything about the selected mission, arranged around its time axis.
 *
 * The order is the argument. WHAT this mission does (its name, its cadence as a sentence,
 * and the task every run files) comes first because that is what an operator came to read;
 * WHEN it has run and will run is the spine below it; and the exact stored configuration -
 * the cron string, the zone, the policies, the machine-readable instants - sits in a
 * disclosure, because it is an audit view rather than a headline. It used to be eleven
 * `dt`/`dd` pairs at one weight, where the agent instructions carried exactly as much
 * emphasis as a UTC restatement of a value printed 200px above them.
 *
 * The daemon still owns every judgement shown here - health, the next instant, the policy
 * outcomes - and this reads them. What it adds is the action surface: Pause/Resume, Edit,
 * Archive and Delete in the header, where they are visible without scrolling past the spine,
 * and Run now in the foot. Archive and Delete only REQUEST the action: the panel owns their
 * confirmation, so the rail and this header ask the same question in the same words. Each
 * mutation here disables its control while it is in flight and surfaces a structured error
 * rather than a blank failure. Run now is explicit that it
 * FILES A BACKLOG TASK - it never dispatches or types into a pane; Foreman remains the only
 * autonomous path to execution.
 */
export function ScheduleDetail({
  schedule,
  workflowSummaries,
  workStreams,
  initialOccurrenceId,
  initialScheduledFor,
  onEdit,
  onReassignWorkStream,
  onViewWorkStream,
  onRequestArchive,
  onRequestDelete,
  onOpenTask,
  resolveTaskLink,
}: {
  schedule: MissionSchedule;
  /**
   * The live catalog, so the stored after-work handoff is named rather than shown as an id.
   *
   * Required for the reason `ScheduleEditor`'s is: without it a stored selection reads as
   * "Unavailable Workflow", which is a real state this surface must be able to report - so
   * an absent catalog would be indistinguishable from an archived Workflow.
   */
  workflowSummaries: WorkflowSummary[];
  /** Shared Work streams lookup when the preview flag is on (View 26). */
  workStreams?: Pick<WorkStreamsPickerContext, "enabled" | "streamsById" | "ensureStreamDetail">;
  initialOccurrenceId?: string | null;
  initialScheduledFor?: number | null;
  onEdit: () => void;
  /** Open the editor directly focused on the Work stream field (View 26 recovery action). */
  onReassignWorkStream?: () => void;
  /** Open Completed work streams on the Work streams page (View 26 recovery action). */
  onViewWorkStream?: () => void;
  /** Ask the panel to confirm and archive this mission. */
  onRequestArchive: () => void;
  /** Ask the panel to confirm and permanently delete this mission. */
  onRequestDelete: () => void;
  /** Open a generated task from the spine's history half. */
  onOpenTask?: (taskId: string) => void;
  resolveTaskLink?: (taskId: string) => { openable: boolean; blockedReason: string | null };
}): React.JSX.Element {
  const [busy, setBusy] = useState<null | "enable" | "run">(null);
  const [message, setMessage] = useState<{ tone: "ok" | "error"; text: string } | null>(null);

  const runnable = scheduleIsRunnable(schedule);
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

  async function toggleEnabled(): Promise<void> {
    setBusy("enable");
    setMessage(null);
    const result = await setScheduleEnabled(schedule.id, !schedule.enabled);
    setBusy(null);
    if (!result.ok) setMessage({ tone: "error", text: result.error ?? "The request failed." });
  }

  async function runNow(): Promise<void> {
    setBusy("run");
    setMessage(null);
    const result = await runScheduleNow(schedule.id);
    setBusy(null);
    if (!result.ok) {
      setMessage({ tone: "error", text: result.error ?? "The request failed." });
      return;
    }
    const status = result.occurrence?.status ?? null;
    const view = occurrenceStatusView(status);
    setMessage({
      tone: "ok",
      text:
        status === "created"
          ? "Filed a backlog task. Foreman may dispatch it once its gates pass."
          : `Recorded a manual occurrence: ${view.label.toLowerCase()}.`,
    });
  }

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
            {template && (
              <span className="rm-chip">{template.agent ?? "agent follows kind"}</span>
            )}
            {template && <span className="rm-chip">{template.kind}</span>}
            {template?.model && <span className="rm-chip">{template.model}</span>}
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
          <span className={`rm-pill rm-pill-${scheduleHealthTone(schedule.health)}`}>
            {scheduleHealthLabel(schedule.health)}
          </span>
          {/* Pause stays available even for an unreadable schedule (an operator must always
              be able to stop one), but Resume is disabled when !runnable: resuming would set
              the durable enabled flag on a config this build cannot run, and a later
              compatible build would then start it without anyone re-enabling it. */}
          <Tooltip
            label={
              schedule.enabled
                ? "Pause this mission; future occurrences stop, history is kept"
                : runnable
                  ? "Resume this mission from the next instant, not the one it was parked on"
                  : "This mission was written by a newer build and cannot be resumed until opened in a compatible build"
            }
          >
            <button
              className="btn"
              onClick={toggleEnabled}
              disabled={busy !== null || (!schedule.enabled && !runnable)}
            >
              {schedule.enabled ? "Pause" : "Resume"}
            </button>
          </Tooltip>
          <Tooltip
            label={
              runnable
                ? "Edit this mission; saving creates a new immutable revision"
                : "This mission was written by a newer build and cannot be edited safely"
            }
          >
            <button className="btn" onClick={onEdit} disabled={busy !== null || !runnable}>
              Edit
            </button>
          </Tooltip>
          {/* Archive and Delete live HERE, beside Pause and Edit, and are offered in every
              state - paused, needing attention, or unreadable. Archive used to sit in the
              foot, below the whole spine, where a mission with any history pushed it out of
              sight; an operator looking for a way to retire a mission did not find one. */}
          <Tooltip label="Archive this mission: its clock stops and it moves to Archived, with its history kept">
            <button className="btn" onClick={onRequestArchive} disabled={busy !== null}>
              Archive
            </button>
          </Tooltip>
          <Tooltip label="Permanently delete this mission and its run history">
            <button
              className="btn btn-danger-ghost"
              onClick={onRequestDelete}
              disabled={busy !== null}
            >
              Delete
            </button>
          </Tooltip>
        </div>
      </div>

      <div className="rm-detail-body">
        {schedule.unreadable && (
          <p className="rm-banner rm-banner-attention" role="alert">
            This schedule was written by a newer build and cannot be run as read:{" "}
            {schedule.unreadable.reason}
          </p>
        )}
        {workStreamsEnabled && isArchivedStream && savedWorkStream && (
          <div className="rm-banner rm-banner-attention rm-ws-archived-banner" role="status">
            <span>
              <strong>Retained archived work stream:</strong> “{savedWorkStream.name}” is archived.
              Next run will reopen it unless reassigned.
            </span>
            <span className="rm-ws-banner-actions">
              <Tooltip label="Open this mission in Edit focused on Work stream">
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={busy !== null || !runnable}
                  onClick={onReassignWorkStream ?? onEdit}
                >
                  Reassign in Edit
                </button>
              </Tooltip>
              {onViewWorkStream && (
                <Tooltip label="Open Completed work streams to inspect or reopen this stream">
                  <button
                    type="button"
                    className="btn btn-sm btn-ghost"
                    onClick={onViewWorkStream}
                  >
                    View stream
                  </button>
                </Tooltip>
              )}
            </span>
          </div>
        )}
        {schedule.health === "attention" && schedule.healthReasons.length > 0 && (
          <ul className="rm-attention-reasons">
            {schedule.healthReasons.map((reason) => (
              <li key={reason}>{SCHEDULE_HEALTH_REASON_LABELS[reason] ?? reason}</li>
            ))}
          </ul>
        )}

        {template && (
          <div className="rm-brief">
            <span className="rm-eyebrow">Each run files this task</span>
            <strong className="rm-brief-title">{template.title}</strong>
            <p className="rm-brief-intent">{template.intent}</p>
          </div>
        )}

        <details className="rm-config">
          <Tooltip label="Show the exact stored configuration this mission runs on">
            <summary>
              Configuration
              <span className="rm-dim"> - cron, time zone, policies and task defaults</span>
            </summary>
          </Tooltip>
          <dl className="rm-kv">
            <dt>Cron expression</dt>
            <dd className="rm-mono">{schedule.expression}</dd>
            <dt>Time zone</dt>
            <dd>{schedule.timezone} · DST aware</dd>
            <dt>Next occurrence</dt>
            <dd>
              {/* The exact instant rides `dateTime`, so the audit value stays in the document
                  without a second UTC restatement competing with the sentence beside it. */}
              {schedule.nextRunAt != null ? (
                <time dateTime={new Date(schedule.nextRunAt).toISOString()}>
                  {formatInstantLong(schedule.nextRunAt, schedule.timezone)}
                </time>
              ) : schedule.enabled ? (
                "None is scheduled"
              ) : (
                "Paused · none is scheduled"
              )}
            </dd>
            <dt>Execution mode</dt>
            <dd>
              {executionModeLabel(schedule.executionMode)}
              {schedule.executionMode && (
                <span className="rm-dim rm-mono"> {schedule.executionMode}</span>
              )}
            </dd>
            <dt>Overlap</dt>
            <dd>{overlapPolicyLabel(schedule.overlapPolicy)}</dd>
            <dt>Missed runs</dt>
            <dd>{missedPolicyLabel(schedule.missedPolicy)}</dd>
            <dt>Completion</dt>
            <dd>{completionPolicyLabel(schedule.completionPolicy)}</dd>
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
                {/* Shown even when it is None. "No Workflow runs after this mission" is the
                    answer an operator comes here for as often as the opposite one, and a row
                    that appears only when something is armed makes its absence unreadable. */}
                <dt>After work</dt>
                <dd>{afterWorkLabel(template.workflowId, workflowSummaries)}</dd>
                {workStreamsEnabled && (
                  <>
                    <dt>Work stream</dt>
                    <dd>
                      {!savedWorkStreamId
                        ? WORK_STREAM_DEFAULT_NAME
                        : isArchivedStream && savedWorkStream
                          ? `${savedWorkStream.name} (archived - next run will reopen)`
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
          initialOccurrenceId={initialOccurrenceId}
          initialScheduledFor={initialScheduledFor}
          onOpenTask={onOpenTask}
          resolveTaskLink={resolveTaskLink}
        />

        <div className="rm-guarantee">
          <span className="rm-guarantee-mark" aria-hidden>
            <Icon icon={Moon} size="sm" />
          </span>
          <div>
            <strong>Durable local catch-up · best effort</strong>
            No work runs while this laptop is asleep or powered off; overdue instants are
            accounted for exactly once when Mission Control resumes, and the run is created
            late by the actual delay. It is not promised to run at the original wall-clock
            instant.
          </div>
        </div>

        {message && (
          <p
            className={message.tone === "error" ? "rm-error" : "rm-note-ok"}
            role={message.tone === "error" ? "alert" : "status"}
          >
            {message.text}
          </p>
        )}

        <div className="rm-detail-foot">
          <span className="rm-spacer" />
          <Tooltip label="Files this mission's work now as a backlog task - it does not run an agent. Works while paused.">
            <button
              className="btn btn-primary"
              onClick={() => void runNow()}
              disabled={busy !== null || !runnable}
            >
              {busy === "run" ? "Filing…" : "Run now"}
            </button>
          </Tooltip>
        </div>
      </div>
    </div>
  );
}
