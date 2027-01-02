import { CLOSED_WITHOUT_RESUMING } from "@shared/hibernation.ts";
import { SessionTransfers } from "./SessionTransfers.tsx";
import { SessionlessFailedTasks } from "./SessionlessFailedTasks.tsx";
import { SESSIONLESS_FAILED_TASK_HISTORY_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { useFeatureFlag } from "../useFeatureFlag.ts";
import { hasOpenAsks } from "../lib/async-questions.ts";
import type { SessionTransferPage } from "@shared/session-transfer.ts";
import { featureAction } from "../lib/experience.ts";
import { useMemo, useState } from "react";
import { X } from "lucide-react";
import { Icon } from "./Icon.tsx";
import type { BacklogPlan, Session, Task, TaskSummary } from "@shared/types.ts";
import { BACKLOG_DELETE_CLOSE_SOURCE_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { taskHoldsCleanupResources } from "@shared/task-repos.ts";
import { isActiveTask } from "@shared/task-status.ts";
import { taskRequeueRefusal } from "@shared/task.ts";
import {
  RECENT_TASKS_CAP,
  backlogTasks,
  finishedTasks,
  isProviderOwnedTask,
  lostTasks,
  sessionlessRunningTasks,
  needsYouReason,
  reportBucket,
} from "@shared/session.ts";
import {
  backlogIndex,
  declaredBlockers,
  deadBlockersFor,
  deadSourceBlockersFor,
  type DeadSourceBlocker,
} from "@shared/backlog.ts";
import { api } from "../lib/api.ts";
import {
  backlogTaskNotice,
  type BacklogTaskNoticeView,
  type BacklogTrustView,
} from "../lib/backlog-copy.ts";
import { COPY_FEEDBACK_LABEL, useCopyFeedback } from "../lib/clipboard.ts";
import { relativeTime, repoLeaf } from "../lib/format.ts";
import { formatChord, useKeybindings } from "../lib/keybindings.ts";
import {
  AgentDot,
  BacklogTaskNotice,
  DeadBlockerButton,
  LabelChips,
  PriorityChip,
  ScheduleOriginChip,
  ScheduleSwitch,
} from "./session-bits.tsx";
import { Overlay, OVERLAY_IDS } from "./Overlay.tsx";
import { BacklogDeleteModal } from "./BacklogDeleteModal.tsx";
import { RepositoryName } from "./RepositoryName.tsx";
import { Tooltip } from "./Tooltip.tsx";
import { DeleteButton } from "./DeleteButton.tsx";

function BacklogReportRow({
  task,
  tasks,
  deadBlockers,
  deadSources,
  onEditTask,
  onOpenSchedule,
  scheduleNameById,
  notice,
  onManageTrust,
  onDeleteTask,
  onRecoverSourceClose,
}: {
  task: Task;
  tasks: Task[];
  /** Cancelled/failed tasks blocking this row, directly or up its chain. */
  deadBlockers: Task[];
  /** External items closed as not planned blocking this row, directly or up its chain. */
  deadSources: DeadSourceBlocker[];
  onEditTask: (taskId: string) => void;
  onOpenSchedule?: (scheduleId: string, occurrenceId?: string, scheduledFor?: number) => void;
  scheduleNameById?: ReadonlyMap<string, string>;
  notice: BacklogTaskNoticeView | null;
  onManageTrust?: () => void;
  onDeleteTask: () => void;
  onRecoverSourceClose?: () => void;
}): React.JSX.Element {
  const [toggleBusy, setToggleBusy] = useState(false);
  const [toggleError, setToggleError] = useState<string | null>(null);
  const [deadBlockerOpen, setDeadBlockerOpen] = useState(false);
  const blockers = declaredBlockers(task, tasks);

  async function setEnabled(enabled: boolean): Promise<void> {
    if (toggleBusy) return;
    setToggleBusy(true);
    setToggleError(null);
    const result = await api.updateTask(task.id, { enabled });
    if (!result.ok) setToggleError(result.error ?? "Could not change the schedule setting");
    setToggleBusy(false);
  }

  // Resolve a dead prerequisite - the two halves of unblocking this row. The target is
  // the DEAD task, never `task`: fixing it releases every dependent, not just this one.
  async function resolveDead(run: (id: string) => Promise<{ ok: boolean; error?: string }>, id: string): Promise<void> {
    if (toggleBusy) return;
    setToggleBusy(true);
    setToggleError(null);
    const result = await run(id);
    if (!result.ok) setToggleError(result.error ?? "Could not resolve the blocking task");
    setToggleBusy(false);
  }

  return (
    <div
      className={`report-row${task.enabled ? "" : " is-disabled"}${
        deadBlockerOpen ? " is-deadblock-open" : ""
      }`}
      data-delete-shortcut-scope
    >
      <div className="report-row-main report-row-stack">
        <span className="report-line">
          <Tooltip label="Open this task for editing">
            <button className="report-name report-name-btn" onClick={() => onEditTask(task.id)}>
              {task.title}
            </button>
          </Tooltip>
          <PriorityChip priority={task.priority} />
          <span className="task-kind">{task.kind}</span>
          <ScheduleSwitch
            enabled={task.enabled}
            taskTitle={task.title}
            busy={toggleBusy}
            onChange={(enabled) => void setEnabled(enabled)}
          />
          {/* Same resolve affordance the board card carries, for the same dead-prerequisite
              case - so the fix is reachable from whichever backlog surface you are reading. */}
          <DeadBlockerButton
            deadBlockers={deadBlockers}
            deadSources={deadSources}
            busy={toggleBusy}
            onOpenChange={setDeadBlockerOpen}
            onRemoveSource={(blocker) =>
              void resolveDead(
                (ownerId) => api.removeTaskDependency(ownerId, blocker.dependency),
                blocker.ownerTaskId,
              )
            }
            onReschedule={(id) => void resolveDead((deadId) => api.rescheduleTask(deadId), id)}
            onComplete={(id) =>
              void resolveDead(
                (deadId) =>
                  api.completeTask(
                    deadId,
                    "Marked done from a blocked dependent - its work is already in place.",
                    undefined,
                    true,
                    true,
                  ),
                id,
              )
            }
          />
        </span>
        <span className="report-line report-line-sub">
          <LabelChips labels={task.labels} max={3} />
          <RepositoryName path={task.repoRoot} className="report-sub mono" />
          {/* The rest of the repo set, named rather than counted: this row has the width
              the board card does not, and the thing an operator is deciding here is whether
              a backlog item touches a repo they care about. Absent entirely for a
              single-repo task, so the line is exactly what it was. */}
          {task.extraRepos.length > 0 && (
            <Tooltip
              label={`Spans ${task.extraRepos.length + 1} repos: ${[task.repoRoot, ...task.extraRepos.map((entry) => entry.repoRoot)].join(", ")} - one pull request per repo it changes`}
            >
              <span className="report-sub report-repos">
                +{task.extraRepos.map((entry) => repoLeaf(entry.repoRoot)).join(", ")}
              </span>
            </Tooltip>
          )}
          <ScheduleOriginChip
            task={task}
            scheduleNames={scheduleNameById}
            onOpen={onOpenSchedule}
          />
        </span>
        <BacklogTaskNotice
          notice={notice}
          className="report-line report-line-sub report-task-notice"
          onManageTrust={onManageTrust}
          onRecoverSourceClose={onRecoverSourceClose}
        />
        {blockers.length > 0 && (
          <span className="report-line report-line-sub">
            Waiting for{" "}
            {blockers
              .map((blocker) =>
                blocker.state === "disabled" ? `${blocker.title} (disabled)` : blocker.title,
              )
              .join(", ")}
          </span>
        )}
        {toggleError && (
          <span className="report-line report-line-sub report-task-error" role="alert">
            {toggleError}
          </span>
        )}
      </div>
      <div className="report-row-actions">
        <Tooltip
          label={
            blockers.length > 0
              ? "Dependencies must complete first"
              : "Launch an agent on this task now"
          }
        >
          <button
            className="btn btn-send"
            onClick={() => void api.dispatchBacklog(task.id, true)}
            disabled={blockers.length > 0}
          >
            {blockers.length > 0 ? "Waiting" : "Dispatch"}
          </button>
        </Tooltip>
        <DeleteButton
          className="btn btn-danger-ghost"
          tooltip="Delete this task from the backlog"
          onClick={onDeleteTask}
        >
          Delete
        </DeleteButton>
      </div>
    </div>
  );
}

/**
 * The Sitrep panel (`/api/report`): who needs you, who's working, what's idle, the
 * backlog, and recent outcomes - assembled from the same live snapshot the grid
 * uses (so it never flickers or lags), with the SAME bucketing the server uses
 * for its markdown digest.
 *
 * The action id + endpoint still say "roundup"/"report": the id keys persisted
 * keybindings, so renaming it would orphan anyone's saved override.
 */
export function ReportPanel({
  sessionTransfers = { transfers: [], overflow: 0 },
  sessions,
  tasks,
  backlogPlan,
  onClose,
  onOpenReviews,
  onEditTask,
  onOpenSchedule,
  scheduleNameById,
  backlogTrust = null,
  onManageTrust,
}: {
  sessionTransfers?: SessionTransferPage;
  sessions: Session[];
  tasks: Task[];
  /**
   * Foreman's reading of the backlog, or null when it has none. Threaded in for the same
   * reason the board column takes it: without the plan's inferred edges this panel can
   * only see operator-DECLARED dependencies, so a card stranded behind a cancelled task
   * Foreman inferred would show nothing to act on. See `deadBlockersFor`.
   */
  backlogPlan: BacklogPlan | null;
  onClose: () => void;
  onOpenReviews: (sessionId: string) => void;
  /** Close this panel and reopen the dispatch modal over a backlog task. */
  onEditTask: (taskId: string) => void;
  /** Close this panel and open Recurring Missions from a generated task's provenance. */
  onOpenSchedule?: (scheduleId: string, occurrenceId?: string, scheduledFor?: number) => void;
  /** Live schedule names by id, for provenance copy on backlog and recent rows. */
  scheduleNameById?: ReadonlyMap<string, string>;
  backlogTrust?: BacklogTrustView | null;
  /** Close the Sitrep and open the existing Trust matrix. */
  onManageTrust?: () => void;
}): React.JSX.Element {
  const { bindings } = useKeybindings();
  const closeSourceOnDelete = useFeatureFlag(BACKLOG_DELETE_CLOSE_SOURCE_FLAG_ID);
  const [deletingTaskId, setDeletingTaskId] = useState<string | null>(null);
  const [marking, setMarking] = useState<string | null>(null);
  const [outcome, setOutcome] = useState("");
  const [cancelErrors, setCancelErrors] = useState<Array<{ id: string; message: string }>>([]);
  const [cancelling, setCancelling] = useState<string | null>(null);
  const [confirmCancel, setConfirmCancel] = useState<string | null>(null);
  // Its own arm rather than a second use of `confirmCancel`: a stopped row can offer Clean up
  // and Reschedule side by side, and arming one must not arm the other.
  const [confirmReschedule, setConfirmReschedule] = useState<string | null>(null);
  const [rescheduleError, setRescheduleError] = useState<{ id: string; text: string } | null>(null);
  const failedTaskHistoryEnabled = useFeatureFlag(SESSIONLESS_FAILED_TASK_HISTORY_FLAG_ID);
  const [failedTaskHistoryOpen, setFailedTaskHistoryOpen] = useState(false);
  const showFailedTasks = failedTaskHistoryEnabled && failedTaskHistoryOpen;

  // Escape is handled by the Overlay this panel renders into, NOT by App - App
  // suppresses the app's global session keys while any overlay is up, so the overlay layer
  // has to close itself. That invariant is unchanged; it just lives in one place now.

  const { needsYou, working, idle } = useMemo(() => {
    const nY: Session[] = [];
    const wk: Session[] = [];
    const id: Session[] = [];
    for (const s of sessions) {
      const b = reportBucket(s, sessions);
      if (b === "needs-you") nY.push(s);
      else if (b === "working") wk.push(s);
      else if (b === "idle") id.push(s);
    }
    return { needsYou: nY, working: wk, idle: id };
  }, [sessions]);

  const backlog = useMemo(() => backlogTasks(tasks), [tasks]);
  // Split by who will finish the task. A lost one has no session and no provider, so only the
  // operator can close it; a provider-owned one is still settled by its Pipeline run.
  const lost = useMemo(() => lostTasks(tasks, sessions), [tasks, sessions]);
  const providerSessionless = useMemo(
    () => sessionlessRunningTasks(tasks, sessions).filter(isProviderOwnedTask),
    [tasks, sessions],
  );
  const recent = useMemo(() => finishedTasks(tasks).slice(0, RECENT_TASKS_CAP), [tasks]);
  const taskById = useMemo(() => new Map(tasks.map((t) => [t.id, t])), [tasks]);
  const deletingTask = deletingTaskId ? taskById.get(deletingTaskId) ?? null : null;
  // Built once for the whole Backlog section rather than per row, the way the board
  // column does it - the dependency walk is linear off this shared index.
  const backlogDepIndex = useMemo(() => backlogIndex(tasks, backlogPlan), [tasks, backlogPlan]);

  // gitBranch is null when the checkout's .git or HEAD can't be read; fall back to
  // the task's branch (matching the server's markdown digest, so the panel and the
  // copied text agree).
  const branchOf = (s: Session): string | null =>
    s.gitBranch ?? (s.task ? taskById.get(s.task.id)?.branch ?? null : null);

  /*
   * The sitrep's own markdown, fetched and then copied.
   *
   * Both halves used to fail silently into the same empty `catch`, so a daemon that answered
   * 500 and a renderer that refused the clipboard were indistinguishable and neither produced
   * anything on screen. The fetch is the hook's producer now, which puts both failures on one
   * path with one sentence, and the write goes through `copyText` - it called
   * `navigator.clipboard.writeText` directly before, so it had no fallback in the desktop
   * build.
   *
   * The response status is checked because `fetch` resolves for a 500, and copying the body of
   * an error page is the one outcome worse than saying nothing.
   */
  const copy = useCopyFeedback();
  const copyMarkdown = (): void => {
    void copy.copy(async () => {
      const response = await fetch("/api/report.md");
      if (!response.ok) {
        throw new Error(`The sitrep markdown could not be read (${response.status}).`);
      }
      return await response.text();
    }).then((state) => { if (state.copied) featureAction("reports", "complete"); });
  };

  async function markDone(taskId: string): Promise<void> {
    const o = outcome.trim();
    if (!o) return;
    await api.completeTask(taskId, o);
    setMarking(null);
    setOutcome("");
  }

  async function cancel(taskId: string): Promise<void> {
    setCancelErrors([]);
    setCancelling(taskId);
    const result = await api.cancelTask(taskId);
    setCancelling(null);
    setConfirmCancel(null);
    if (!result.ok) setCancelErrors([{ id: taskId, message: `${taskById.get(taskId)?.title ?? "Task"}: ${result.error ?? "could not cancel"}` }]);
  }

  // One at a time through the same endpoint as a row's Cancel, so each task keeps its own
  // refusal: a cleanup still running on one must not hide that the others were cancelled.
  async function cancelAllLost(): Promise<void> {
    setCancelErrors([]);
    setCancelling(CANCEL_ALL_LOST);
    const failures = [];
    for (const task of lost) {
      const result = await api.cancelTask(task.id);
      if (!result.ok) failures.push({ id: task.id, message: `${task.title}: ${result.error ?? "could not cancel"}` });
    }
    setCancelling(null);
    setConfirmCancel(null);
    setCancelErrors(failures);
  }

  async function reclaim(taskId: string): Promise<void> {
    await api.reclaimTask(taskId);
    setConfirmCancel(null);
  }

  // A refusal stays on the row that asked, because the likeliest one is "its resources are
  // being cleaned up - try again in a moment", which is advice about THIS row.
  async function reschedule(taskId: string): Promise<void> {
    setRescheduleError(null);
    const r = await api.rescheduleTask(taskId);
    setConfirmReschedule(null);
    if (!r.ok) setRescheduleError({ id: taskId, text: r.error ?? "could not reschedule" });
  }

  // Abort an active agent and reclaim its worktree. Two-click confirm so a stray
  // click can't take one down. Terminal tasks that still hold a tree are reclaimed
  // from Recent outcomes instead (single surface), so this is active tasks only.
  function cancelControl(task: Pick<TaskSummary, "id" | "status">): React.JSX.Element | null {
    if (!isActiveTask(task.status)) {
      return null;
    }
    if (confirmCancel !== task.id) {
      return (
        <Tooltip label="Abort this agent and reclaim its worktree - asks for a confirming click first">
          <button className="btn btn-danger-ghost" onClick={() => setConfirmCancel(task.id)}>
            Cancel
          </button>
        </Tooltip>
      );
    }
    return (
      <span className="report-cancel">
        <Tooltip label="Abort this agent now and reclaim its worktree">
          <button className="btn btn-danger" disabled={cancelling === task.id} onClick={() => void cancel(task.id)}>
            Confirm cancel
          </button>
        </Tooltip>
        <Tooltip label="Leave this agent running">
          <button className="btn btn-ghost" onClick={() => setConfirmCancel(null)}>
            ✕
          </button>
        </Tooltip>
      </span>
    );
  }

  function cancelAllControl(): React.JSX.Element {
    if (confirmCancel !== CANCEL_ALL_LOST) {
      return (
        <Tooltip label="Cancel every lost task and reclaim their worktrees - asks for a confirming click first">
          <button className="btn btn-danger-ghost" onClick={() => setConfirmCancel(CANCEL_ALL_LOST)}>
            Cancel all {lost.length}
          </button>
        </Tooltip>
      );
    }
    return (
      <span className="report-cancel">
        <Tooltip label="Cancel every lost task now and reclaim their worktrees">
          <button
            className="btn btn-danger"
            disabled={cancelling === CANCEL_ALL_LOST}
            onClick={() => void cancelAllLost()}
          >
            Confirm cancel all {lost.length}
          </button>
        </Tooltip>
        <Tooltip label="Leave the lost tasks as they are">
          <button className="btn btn-ghost" onClick={() => setConfirmCancel(null)}>
            ✕
          </button>
        </Tooltip>
      </span>
    );
  }

  return (
    <>
    <Overlay
      id={OVERLAY_IDS.sitrep}
      onClose={onClose}
      as="aside"
      className="report-panel"
      role="dialog"
      ariaLabel="Sitrep"
    >
      <header className="report-head">
        <h2>Sitrep</h2>
        {/* The topbar button that opens this is a bare glyph, so the shortcut
            is spelled out here instead - where you can read it while the panel
            is up, and act on it next time. */}
        <kbd aria-hidden>{formatChord(bindings.roundup)}</kbd>
        <Tooltip label="Copy this whole sitrep to the clipboard as markdown">
          <button className="btn btn-ghost report-copy" onClick={copyMarkdown}>
            {copy.copied ? COPY_FEEDBACK_LABEL : "Copy as markdown"}
          </button>
        </Tooltip>
        <Tooltip label="Close the sitrep (Escape)">
          <button className="icon-btn" aria-label="Close" onClick={onClose}>
            <Icon icon={X} size="md" />
          </button>
        </Tooltip>
      </header>

      {/* Its own band under the header rather than a fourth item inside it: the header is one
          flex row whose actions are pinned right, and a sentence in there would either squeeze
          the copy button or wrap the row. `role="alert"` because the reader has just pressed a
          button and nothing else on screen changed. */}
      {copy.error && <p className="report-copy-error" role="alert">{copy.error}</p>}

      {cancelErrors.length > 0 && <div className="report-copy-error" role="alert">
        {cancelErrors.map(error => <div key={error.id}>{error.message}</div>)}
      </div>}

      <div className="report-body">
        <SessionTransfers page={sessionTransfers} onEnded={id => setCancelErrors(errors => errors.filter(e => e.id !== id))} />
        {/* First, because the topbar's `lost` segment opens Sitrep to act on exactly these,
            and they are the one thing here nothing else will ever resolve. */}
        {lost.length > 0 && (
          <Section
            title="Lost tasks"
            tone="danger"
            count={lost.length}
            empty=""
            className="report-section-lost"
            action={lost.length > 1 ? cancelAllControl() : null}
          >
            <p className="report-section-note">
              Marked running, but no agent session is attached, so nothing will finish them. Cancel ends
              the task and reclaims its worktree.
            </p>
            {lost.map((task) => (
              <div className="report-row" key={task.id}>
                <div className="report-row-main report-row-stack">
                  <span className="report-line">
                    <AgentDot agent={task.agent} />
                    <Tooltip label={task.title}>
                      <span className="report-name">{task.title}</span>
                    </Tooltip>
                    <span className="report-status status-running">running</span>
                  </span>
                  <span className="report-line report-line-sub">
                    <span className="report-sub">{lostTaskDetail(task)}</span>
                  </span>
                </div>
                <div className="report-row-actions">{cancelControl(task)}</div>
              </div>
            ))}
          </Section>
        )}
        <Section title="Needs you" tone="attention" count={needsYou.length} empty="Nothing blocked on you.">
          {needsYou.map((s) => (
            <SessionRow key={s.id} s={s} branch={branchOf(s)} reason={needsYouReason(s, sessions) ?? "needs you"}>
              {hasOpenAsks(s) && (
                <Tooltip label="Open this session's pending reviews">
                  <button className="btn" onClick={() => onOpenReviews(s.id)}>
                    Review
                  </button>
                </Tooltip>
              )}
              {s.task && cancelControl(s.task)}
              <Tooltip label="Bring this session's terminal pane to the front">
                <button className="btn" onClick={() => void api.focus(s.id)}>
                  Focus
                </button>
              </Tooltip>
            </SessionRow>
          ))}
        </Section>

        <Section title="Working" tone="working" count={working.length} empty="No agents running.">
          {working.map((s) => (
            <SessionRow key={s.id} s={s} branch={branchOf(s)} reason={s.activity ?? ""}>
              {s.task && isActiveTask(s.task.status) ? (
                marking === s.task.id ? (
                  <span className="report-mark">
                    <input
                      className="field-input"
                      autoFocus
                      placeholder="outcome, e.g. opened PR #123"
                      value={outcome}
                      onChange={(e) => setOutcome(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") void markDone(s.task!.id);
                        if (e.key === "Escape") setMarking(null);
                      }}
                    />
                    <Tooltip label="Record this outcome and mark the task done (Enter)">
                      <button className="btn btn-send" onClick={() => void markDone(s.task!.id)}>
                        Save
                      </button>
                    </Tooltip>
                  </span>
                ) : (
                  <Tooltip
                    label={`Record an outcome. The worktree + agent stay until you Clean up, or until the configured retention window passes without a change.`}
                  >
                    <button className="btn" onClick={() => setMarking(s.task!.id)}>
                      Mark done…
                    </button>
                  </Tooltip>
                )
              ) : null}
              {s.task && cancelControl(s.task)}
              <Tooltip label="Bring this session's terminal pane to the front">
                <button className="btn" onClick={() => void api.focus(s.id)}>
                  Focus
                </button>
              </Tooltip>
            </SessionRow>
          ))}
        </Section>

        <Section title="Idle" tone="idle" count={idle.length} empty="Nothing sitting idle.">
          {idle.map((s) => (
            <SessionRow key={s.id} s={s} branch={branchOf(s)} reason="">
              <Tooltip label="Bring this session's terminal pane to the front">
                <button className="btn" onClick={() => void api.focus(s.id)}>
                  Focus
                </button>
              </Tooltip>
            </SessionRow>
          ))}
        </Section>

        {providerSessionless.length > 0 && (
          <Section title="Pipeline runs without sessions" tone="neutral" count={providerSessionless.length} empty="">
            {providerSessionless.map((task) => (
              <div className="report-row" key={task.id}>
                <div className="report-row-main report-row-stack">
                  <span className="report-line">
                    <AgentDot agent={task.agent} />
                    <Tooltip label={task.title}>
                      <span className="report-name">{task.title}</span>
                    </Tooltip>
                    <span className="report-status status-running">running</span>
                  </span>
                  <span className="report-line report-line-sub">
                    <span className="report-sub">No session attached; its Pipeline run still owns it</span>
                  </span>
                </div>
                <div className="report-row-actions">{cancelControl(task)}</div>
              </div>
            ))}
          </Section>
        )}

        <Section title="Backlog" tone="neutral" count={backlog.length} empty="Backlog is empty.">
          {backlog.map((task) => (
            <BacklogReportRow
              key={task.id}
              task={task}
              tasks={tasks}
              deadBlockers={deadBlockersFor(task, backlogDepIndex)}
              deadSources={deadSourceBlockersFor(task, backlogDepIndex)}
              onEditTask={onEditTask}
              onOpenSchedule={onOpenSchedule}
              scheduleNameById={scheduleNameById}
              notice={backlogTaskNotice(task, backlogTrust)}
              onManageTrust={onManageTrust
                ? () => {
                    onClose();
                    onManageTrust();
                  }
                : undefined}
              onDeleteTask={() => {
                if ((closeSourceOnDelete || Boolean(task.sourceClose)) && task.source) setDeletingTaskId(task.id);
                else void api.deleteTask(task.id);
              }}
              onRecoverSourceClose={
                (closeSourceOnDelete || Boolean(task.sourceClose)) && task.source
                  ? () => setDeletingTaskId(task.id)
                  : undefined
              }
            />
          ))}
        </Section>

        <Section
          title="Recent outcomes"
          tone="neutral"
          count={showFailedTasks ? undefined : recent.length}
          empty="No finished tasks yet."
          action={failedTaskHistoryEnabled && (
            <Tooltip label="Browse failed tasks without an attached session">
              <button className="btn" aria-pressed={showFailedTasks} onClick={() => setFailedTaskHistoryOpen((open) => !open)}>
                Failed tasks without a session
              </button>
            </Tooltip>
          )}
        >
          {showFailedTasks ? <SessionlessFailedTasks /> : recent.map((t) => (
            <div className={t.closedHibernation ? "report-row report-closed-hibernation" : "report-row"} key={t.id}>
              <div className="report-row-main">
                <span className="report-name">{t.title}</span>
                <span className={`report-status status-${t.status}`}>{t.status}</span>
                {t.outcome &&
                  (t.outcomeUrl ? (
                    <Tooltip label={`Outcome: ${t.outcome} - open on GitHub`}>
                      <a className="task-outcome" href={t.outcomeUrl} target="_blank" rel="noreferrer">
                        {t.outcome}
                      </a>
                    </Tooltip>
                  ) : (
                    <span className="report-sub">{t.outcome}</span>
                  ))}
                {t.closedHibernation && t.outcome !== CLOSED_WITHOUT_RESUMING && (
                  <span className="report-sub">{CLOSED_WITHOUT_RESUMING}</span>
                )}
                {!t.outcome && t.error && <span className="report-sub dim">{t.error}</span>}
                {/* A finished scheduled task keeps its provenance so its run history is
                    still one click away after it has left the backlog. */}
                <ScheduleOriginChip
                  task={t}
                  scheduleNames={scheduleNameById}
                  onOpen={onOpenSchedule}
                />
              </div>
              {/* Automatic cleanup is retrying. Its own line, deliberately not folded into
                  `outcome` or `error` above: those are the task's own record of what it
                  produced and why it failed, and a maintenance note overwriting either would
                  destroy the only account of the run. */}
              {t.automaticCleanup && (
                <div className="report-row-main report-row-cleanup">
                  <span className="report-sub dim">
                    automatic cleanup is retrying
                    {t.automaticCleanup.detail ? ` - ${t.automaticCleanup.detail}` : ""}
                  </span>
                </div>
              )}
              {/* A cleanly-failed task - one holding NOTHING - can be retried in place, since
                  it re-provisions from scratch. `taskHoldsCleanupResources` rather than the
                  primary path or even the worktree set: a task whose primary tree was released
                  and whose attached repository's tree is still on disk is not resource-free,
                  and neither is one whose last checkout came back but whose terminal home a
                  failed cleanup could not stop. Offering Retry for either re-dispatches on top
                  of a resource the previous attempt still holds, and starts a reschedule
                  against a cleanup that is still retrying. */}
              {/* Any stopped task can go back to the backlog from its own row - not only from a
                  dependent's dead-blocker warning, which a task nothing waits on never has.
                  The same predicate the requeue route refuses on, so a done task, a chat task,
                  and a Pipeline commission are never offered it. */}
              {!taskRequeueRefusal(t) && !(t.closedHibernation && confirmCancel === t.id) && (
                <div className="report-row-actions">
                  {confirmReschedule === t.id ? (
                    <span className="report-cancel">
                      <span className="report-sub">
                        {t.closedHibernation && taskHoldsCleanupResources(t)
                          ? "Rescheduling removes the checkout, including uncommitted and Git-ignored files."
                          : taskHoldsCleanupResources(t)
                          ? "back to backlog? removes its checkout"
                          : "back to backlog?"}
                      </span>
                      <Tooltip label="Put this task back in the backlog at its old position. Any checkout it still holds is removed, uncommitted and unpushed work included.">
                        <button className="btn btn-send" onClick={() => void reschedule(t.id)}>
                          Reschedule
                        </button>
                      </Tooltip>
                      <Tooltip label="Leave this task where it is">
                        <button className="btn btn-ghost" onClick={() => setConfirmReschedule(null)}>
                          ✕
                        </button>
                      </Tooltip>
                    </span>
                  ) : (
                    <Tooltip label="Put this task back in the backlog to run later - asks for a confirming click first">
                      <button className="btn" onClick={() => setConfirmReschedule(t.id)}>
                        Reschedule
                      </button>
                    </Tooltip>
                  )}
                  {rescheduleError?.id === t.id && (
                    <span className="report-sub dim" role="status">{rescheduleError.text}</span>
                  )}
                </div>
              )}
              {t.status === "failed" && !taskHoldsCleanupResources(t) && (
                <div className="report-row-actions">
                  <Tooltip label="Dispatch this failed task again from scratch">
                    <button
                      className="btn btn-send"
                      onClick={() => void api.dispatchBacklog(t.id, true)}
                    >
                      Retry
                    </button>
                  </Tooltip>
                </div>
              )}
              {/* A terminal task that still holds something - a done task awaiting reclaim, a
                  failed-but-alive dispatch whose agent may still be running, an
                  attached-repository tree that survived a partial teardown, or a terminal home
                  a failed cleanup could not stop - is freed here (keeping its status +
                  outcome). The same rule Retry is gated on, so exactly one of the two is
                  offered and a half-released task is never left with neither. */}
              {taskHoldsCleanupResources(t) && !(t.closedHibernation && confirmReschedule === t.id) && (
                <div className="report-row-actions">
                  {confirmCancel === t.id ? (
                    <span className="report-cancel">
                      <span className="report-sub">{t.closedHibernation
                        ? "Remove the checkout, including uncommitted, untracked and Git-ignored files?"
                        : "reclaim worktree & stop agent?"}</span>
                      <Tooltip label="Reclaim this task's worktree and stop any agent still holding it. Uncommitted and unpushed work in it is deleted.">
                        <button className="btn btn-danger" onClick={() => void reclaim(t.id)}>
                          Clean up
                        </button>
                      </Tooltip>
                      <Tooltip label="Keep the worktree">
                        <button className="btn btn-ghost" onClick={() => setConfirmCancel(null)}>
                          ✕
                        </button>
                      </Tooltip>
                    </span>
                  ) : (
                    <Tooltip
                      label={t.closedHibernation
                        ? "Kept until you choose cleanup. Click to review what will be removed."
                        : `Reclaim this task's worktree - asks for a confirming click first. Left alone, it is removed automatically after the configured retention window without a change (Settings > Worktrees).`}
                    >
                      <button className="btn btn-danger-ghost" onClick={() => setConfirmCancel(t.id)}>
                        Clean up
                      </button>
                    </Tooltip>
                  )}
                </div>
              )}
            </div>
          ))}
        </Section>
      </div>
    </Overlay>
    {deletingTask && (
      <BacklogDeleteModal
        task={deletingTask}
        onDeleted={() => setDeletingTaskId(null)}
        onClose={() => setDeletingTaskId(null)}
      />
    )}
    </>
  );
}

/** `confirmCancel`'s arm for the Lost tasks section's bulk action. Never a task id. */
const CANCEL_ALL_LOST = "lost:all";

/** What a lost row says under its title: why it is lost, how long ago, and what it holds. */
export function lostTaskDetail(task: Task, now = Date.now()): string {
  const parts = ["No session attached"];
  const since = relativeTime(task.dispatchedAt ?? task.createdAt, now);
  if (since) parts.push(`dispatched ${since}`);
  if (taskHoldsCleanupResources(task)) parts.push("holds a worktree");
  return parts.join(" · ");
}

function Section({
  title,
  tone,
  count,
  empty,
  className,
  action,
  children,
}: {
  title: string;
  tone: string;
  count?: number;
  empty: string;
  className?: string;
  /** A control for the whole section, pinned to the heading's trailing edge. */
  action?: React.ReactNode;
  children: React.ReactNode;
}): React.JSX.Element {
  return (
    <section className={`report-section${className ? ` ${className}` : ""}`}>
      {/* The action sits beside the heading, never inside it, so it does not become part of
          the heading's accessible name. */}
      <div className="report-section-head">
        <h3 className={`report-section-title tone-${tone}`}>
          {title}{count !== undefined && <> <span className="report-count">{count}</span></>}
        </h3>
        {action}
      </div>
      {count === 0 ? <p className="report-empty">{empty}</p> : children}
    </section>
  );
}

function SessionRow({
  s,
  branch,
  reason,
  children,
}: {
  s: Session;
  branch: string | null;
  reason: string;
  children?: React.ReactNode;
}): React.JSX.Element {
  const label = s.task?.title || s.name;
  return (
    <div className="report-row">
      <div className="report-row-main">
        <AgentDot agent={s.agent} />
        <Tooltip label={label}>
          <span className="report-name">{label}</span>
        </Tooltip>
        {s.task && <span className="task-kind">{s.task.kind}</span>}
        {branch && <span className="report-sub mono branch">{branch}</span>}
        {reason && <span className="report-sub">{reason}</span>}
      </div>
      <div className="report-row-actions">{children}</div>
    </div>
  );
}
