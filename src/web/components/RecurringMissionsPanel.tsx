import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Plus, X } from "lucide-react";
import type { MissionSchedule } from "@shared/schedules.ts";
import type { WorkflowSummary } from "@shared/workflow.ts";
import { Icon } from "./Icon.tsx";
import { Overlay, OVERLAY_IDS } from "./Overlay.tsx";
import { Tooltip } from "./Tooltip.tsx";
import { ArchivedScheduleDetail } from "./schedules/ArchivedScheduleDetail.tsx";
import { ScheduleCatalog } from "./schedules/ScheduleCatalog.tsx";
import { ScheduleDetail } from "./schedules/ScheduleDetail.tsx";
import { ScheduleEditor } from "./schedules/ScheduleEditor.tsx";
import { ScheduleSpine } from "./schedules/ScheduleSpine.tsx";
import type { WorkStreamsPickerContext } from "./work-streams/WorkStreamCombobox.tsx";
import { sortSchedulesForCatalog, type ScheduleCatalogFilter } from "../lib/schedules.ts";
import {
  archiveSchedule,
  deleteSchedule,
  fetchArchivedSchedules,
  unarchiveSchedule,
} from "../lib/api.ts";

/**
 * The Recurring Missions overlay: one mounted surface that routes between catalog/detail,
 * create/edit, and the deep-linked run history.
 *
 * Registered through the shared `<Overlay>` primitive (see Overlay.tsx), so it is counted
 * as open, stands the global shortcuts down, and owns Escape - App never hand-maintains a
 * stand-down list. App owns only the cross-surface state (open, deep-link target, and the
 * callbacks that close a Sitrep/Dispatch surface before opening Missions); the screen a
 * mission is shown on is local here and survives while the overlay is mounted.
 *
 * The catalog is `MissionState.schedules` and nothing else - it is SSE-owned and never
 * polled. History is the one page-oriented read, fetched on demand inside `ScheduleSpine`.
 *
 * **There used to be four screens and now there are three.** Preview and Run history each
 * answered half a question about the mission the operator had just been looking at, and
 * both are now the two halves of one time axis inside the detail. The `history` route
 * survives for a single case the detail cannot serve: a generated task's deep link into a
 * mission the live catalog no longer lists, because it was archived. That route renders the
 * SAME spine, standalone, over the schedule the history page carries with it. When the
 * mission behind that link was DELETED, the spine says so instead of failing to load.
 *
 * Archived missions are listed too, on the rail's Archived view: fetched on demand (they are
 * not in the SSE catalog), each opening a detail that offers Unarchive and Delete. Archive and
 * Delete are confirmed in ONE place - this panel - whether they were asked for from the rail
 * or from the detail header, so the question and its consequences read the same everywhere.
 *
 * One vocabulary throughout: these are recurring MISSIONS. The heading used to say
 * "Recurring missions" under an eyebrow saying "Recurring Missions", beside a topbar button
 * saying "Missions", routing to screens called "Occurrence preview" and "Run history".
 */

/** How long a just-saved or just-unarchived selection waits for its live row. */
const AWAIT_LIVE_ROW_MS = 5_000;
const NO_SCHEDULES: MissionSchedule[] = [];

type Screen =
  | { kind: "catalog" }
  | { kind: "editor"; scheduleId: string | null; focusWorkStream?: boolean }
  | {
      kind: "history";
      scheduleId: string;
      occurrenceId: string | null;
      /** The deep-linked occurrence's instant, so history opens the exact run. */
      scheduledFor: number | null;
    };

export function RecurringMissionsPanel({
  schedules,
  workflowSummaries,
  workStreams,
  connected,
  hasSnapshot,
  initialScheduleId = null,
  initialOccurrenceId = null,
  initialScheduledFor = null,
  initialFilter = "all",
  initialEdit = false,
  initialFocusWorkStream = false,
  onClose,
  onOpenTask,
  onViewWorkStream,
  resolveTaskLink,
}: {
  schedules: MissionSchedule[];
  /**
   * The live Workflow catalog. The editor offers it as the after-work handoff, and the
   * detail names the one a mission stored - both read App's SSE-owned list rather than
   * fetching, so a Workflow published while this overlay is open is offered immediately.
   *
   * Required, and passed straight through to both: this component's whole contribution to
   * the field is plumbing, which is exactly the kind that fails silently. An optional prop
   * would make a dropped `workflowSummaries={...}` compile and render as an empty library.
   */
  workflowSummaries: WorkflowSummary[];
  /** Shared Work streams catalogue when the preview flag is on (Views 25 & 26). */
  workStreams?: WorkStreamsPickerContext;
  connected: boolean;
  hasSnapshot: boolean;
  /** A schedule to open on, from a generated task's provenance deep link. */
  initialScheduleId?: string | null;
  /** An occurrence to open in the mission's spine. */
  initialOccurrenceId?: string | null;
  /** The occurrence's instant, so history can open the exact run without a page cap. */
  initialScheduledFor?: number | null;
  /** Initial catalog filter (e.g. `"archived"` when opened from Delete modal for an archived mission). */
  initialFilter?: ScheduleCatalogFilter;
  /** Open directly into ScheduleEditor for `initialScheduleId` (e.g. Reassign → from Delete modal). */
  initialEdit?: boolean;
  /** Focus the Work stream combobox when opening directly into ScheduleEditor. */
  initialFocusWorkStream?: boolean;
  onClose: () => void;
  /** Open a generated task (backlog edit or finished result) from history. */
  onOpenTask?: (taskId: string) => void;
  /** Navigate to Completed history on the Work streams page (View 26 recovery action). */
  onViewWorkStream?: () => void;
  /** Whether a generated-task link leads anywhere live, and why not when it does not. */
  resolveTaskLink?: (taskId: string) => { openable: boolean; blockedReason: string | null };
}): React.JSX.Element {
  const sorted = useMemo(() => sortSchedulesForCatalog(schedules), [schedules]);

  const [screen, setScreen] = useState<Screen>(() => {
    if (initialEdit && initialScheduleId && schedules.some((s) => s.id === initialScheduleId)) {
      return {
        kind: "editor",
        scheduleId: initialScheduleId,
        ...(initialFocusWorkStream ? { focusWorkStream: true } : {}),
      };
    }
    if (
      initialScheduleId &&
      initialOccurrenceId &&
      !schedules.some((schedule) => schedule.id === initialScheduleId)
    ) {
      return {
        kind: "history",
        scheduleId: initialScheduleId,
        occurrenceId: initialOccurrenceId,
        scheduledFor: initialScheduledFor,
      };
    }
    return { kind: "catalog" };
  });
  const [selectedId, setSelectedId] = useState<string | null>(
    initialScheduleId ?? sorted[0]?.id ?? null,
  );
  const [editorDirty, setEditorDirty] = useState(false);
  const [editorBusy, setEditorBusy] = useState(false);
  const headingRef = useRef<HTMLHeadingElement>(null);
  const keepEditingRef = useRef<HTMLButtonElement>(null);
  // Where a confirmed discard should land: closing the overlay (Escape/✕) or returning to
  // the catalog (the Back/Cancel routes). Null when no confirmation is pending.
  const [confirmDiscard, setConfirmDiscard] = useState<null | "close" | "catalog">(null);

  const [filter, setFilter] = useState<ScheduleCatalogFilter>(initialFilter);
  const [archived, setArchived] = useState<MissionSchedule[] | null>(null);
  const [archivedLoading, setArchivedLoading] = useState(false);
  const [archivedFailed, setArchivedFailed] = useState(false);
  // A mission this panel just saved or unarchived, selected before its live row arrives: the
  // HTTP answer can beat the `schedule_upsert`, and the selection must survive that gap.
  const [awaitingId, setAwaitingId] = useState<string | null>(null);
  // The hold is bounded: if the row never arrives (another window deleted or archived it in
  // the gap), the selection falls back to the top of the list instead of an empty detail.
  useEffect(() => {
    if (awaitingId === null) return;
    const timer = setTimeout(() => setAwaitingId(null), AWAIT_LIVE_ROW_MS);
    return () => clearTimeout(timer);
  }, [awaitingId]);
  // Archive or Delete awaiting the operator's confirmation, and its in-flight state.
  const [pendingAction, setPendingAction] = useState<null | {
    kind: "archive" | "delete";
    schedule: MissionSchedule;
  }>(null);
  const [actionBusy, setActionBusy] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [unarchivingId, setUnarchivingId] = useState<string | null>(null);
  const cancelActionRef = useRef<HTMLButtonElement>(null);
  const archivedView = filter === "archived";
  // Either confirmation seals everything beneath it, so nothing behind the dialog can be
  // clicked or focused while it waits for an answer.
  const sealed = confirmDiscard !== null || pendingAction !== null;

  // The archived list is read on demand. It is refreshed whenever the live catalog changes
  // and whenever the Archived view opens. An archive or unarchive, from here or anywhere
  // else, moves a mission between the two lists, and deleting an archived mission elsewhere
  // still sends `schedule_remove`, which hands this panel a new catalog. So the Archived
  // count and list never lag another window.
  const archivedRequest = useRef(0);
  const refreshArchived = useCallback(async () => {
    const stamp = ++archivedRequest.current;
    setArchivedLoading(true);
    const list = await fetchArchivedSchedules();
    if (stamp !== archivedRequest.current) return;
    setArchivedLoading(false);
    // A failed read keeps the last good list, and says so rather than claiming emptiness.
    setArchivedFailed(list === null);
    if (list) setArchived(list);
  }, []);
  useEffect(() => {
    void refreshArchived();
  }, [schedules, refreshArchived]);
  useEffect(() => {
    if (archivedView) void refreshArchived();
  }, [archivedView, refreshArchived]);

  const railSchedules = useMemo(
    () => (archivedView ? (archived ?? NO_SCHEDULES) : schedules),
    [archivedView, archived, schedules],
  );
  const sortedRail = useMemo(
    () => (archivedView ? railSchedules : sortSchedulesForCatalog(railSchedules)),
    [archivedView, railSchedules],
  );

  // Keep a valid catalog selection as SSE reorders or removes rows: hold the current one
  // if it still exists, otherwise fall to the top of the sorted list (or nothing).
  useEffect(() => {
    if (screen.kind !== "catalog") return;
    if (selectedId && railSchedules.some((s) => s.id === selectedId)) {
      if (selectedId === awaitingId) setAwaitingId(null);
      return;
    }
    // Hold a just-saved or just-unarchived selection until its live row arrives, or an initial
    // archived deep-link until the first archived fetch returns.
    if (selectedId !== null && selectedId === awaitingId && !archivedView) return;
    if (archivedView && archived === null && selectedId !== null) return;
    setSelectedId(sortedRail[0]?.id ?? null);
  }, [railSchedules, sortedRail, selectedId, screen.kind, awaitingId, archivedView, archived]);

  useEffect(() => {
    if (pendingAction) cancelActionRef.current?.focus();
  }, [pendingAction]);

  useEffect(() => {
    headingRef.current?.focus();
  }, []);

  useEffect(() => {
    if (confirmDiscard) keepEditingRef.current?.focus();
  }, [confirmDiscard]);

  const selectedSchedule = useMemo(
    () => railSchedules.find((s) => s.id === selectedId) ?? null,
    [railSchedules, selectedId],
  );

  function requestAction(kind: "archive" | "delete", schedule: MissionSchedule): void {
    setActionError(null);
    setPendingAction({ kind, schedule });
  }

  async function confirmAction(): Promise<void> {
    if (!pendingAction || actionBusy) return;
    const { kind, schedule } = pendingAction;
    setActionBusy(true);
    setActionError(null);
    const result =
      kind === "archive" ? await archiveSchedule(schedule.id) : await deleteSchedule(schedule.id);
    setActionBusy(false);
    if (!result.ok) {
      setActionError(result.error ?? "The request failed.");
      return;
    }
    setPendingAction(null);
    // The live catalog drops the row through `schedule_remove`; the archived list is ours to
    // update. Drop the selection so the reconcile effect picks a neighbour.
    setSelectedId((prev) => (prev === schedule.id ? null : prev));
    if (kind === "delete") {
      setArchived((prev) => prev?.filter((entry) => entry.id !== schedule.id) ?? prev);
    }
    void refreshArchived();
  }

  async function unarchive(schedule: MissionSchedule): Promise<void> {
    setUnarchivingId(schedule.id);
    setActionError(null);
    const result = await unarchiveSchedule(schedule.id);
    setUnarchivingId(null);
    if (!result.ok) {
      setActionError(result.error ?? "The request failed.");
      return;
    }
    // Back in the live list, paused: show it there, selected, so Resume is one click away.
    setArchived((prev) => prev?.filter((entry) => entry.id !== schedule.id) ?? prev);
    setFilter("all");
    setAwaitingId(schedule.id);
    setSelectedId(schedule.id);
    void refreshArchived();
  }
  const routedSchedule = useMemo(() => {
    if (screen.kind === "catalog" || (screen.kind === "editor" && screen.scheduleId === null)) {
      return null;
    }
    return schedules.find((schedule) => schedule.id === screen.scheduleId) ?? null;
  }, [schedules, screen]);

  useEffect(() => {
    if (screen.kind !== "history") return;
    if (!schedules.some((schedule) => schedule.id === screen.scheduleId)) return;
    setSelectedId(screen.scheduleId);
    setScreen({ kind: "catalog" });
  }, [schedules, screen]);

  function handleClose(): void {
    if (editorBusy) return;
    if (pendingAction) {
      if (!actionBusy) setPendingAction(null);
      return;
    }
    if (screen.kind === "editor" && editorDirty) {
      setConfirmDiscard("close");
      return;
    }
    onClose();
  }

  function handleBack(): void {
    if (editorBusy) return;
    if (screen.kind === "editor" && editorDirty) {
      setConfirmDiscard("catalog");
      return;
    }
    toCatalog();
  }

  function toCatalog(id?: string | null): void {
    setEditorBusy(false);
    setEditorDirty(false);
    if (id !== undefined && id !== null) setSelectedId(id);
    setScreen({ kind: "catalog" });
  }

  const title =
    screen.kind === "editor"
      ? screen.scheduleId
        ? "Edit mission"
        : "New mission"
      : screen.kind === "history"
        ? "Run history"
        : "Missions";

  return (
    <Overlay
      id={OVERLAY_IDS.recurringMissions}
      onClose={handleClose}
      className="rm-panel"
      as="aside"
      role="dialog"
      ariaLabel="Recurring missions"
    >
      <header className="rm-topline" inert={sealed}>
        <div className="rm-topline-titles">
          <span className="rm-eyebrow">Recurring missions</span>
          {/* tabIndex -1, so no keyboard user can ever land here by tabbing; the focus
              exists only to move an assistive-tech reader's cursor to the new screen. The
              browser still applied :focus-visible to it, painting a full-width ring across
              the panel on every open - see .rm-topline-titles h2:focus in styles.css. */}
          <h2 ref={headingRef} tabIndex={-1}>
            {title}
          </h2>
        </div>
        <div className="rm-topline-actions">
          {screen.kind === "catalog" ? (
            <Tooltip label="Create a new recurring mission">
              <button
                data-dialog-default
                className="btn btn-primary"
                onClick={() => {
                  setEditorDirty(false);
                  setScreen({ kind: "editor", scheduleId: null });
                }}
              >
                <Icon icon={Plus} size="sm" />
                Create mission
              </button>
            </Tooltip>
          ) : (
            <Tooltip label="Back to the mission list">
              <button className="btn" onClick={handleBack} disabled={editorBusy}>
                ← Missions
              </button>
            </Tooltip>
          )}
          <Tooltip label="Close (Escape)">
            <button
              className="icon-btn"
              aria-label="Close"
              onClick={handleClose}
              disabled={editorBusy}
            >
              <Icon icon={X} size="md" />
            </button>
          </Tooltip>
        </div>
      </header>

      <div className="rm-content" inert={sealed}>
        {screen.kind === "catalog" && (
          <div className="rm-catalog-layout">
            <ScheduleCatalog
              schedules={railSchedules}
              selectedId={selectedId}
              onSelect={setSelectedId}
              connected={connected}
              hasSnapshot={hasSnapshot}
              filter={filter}
              onFilterChange={(next) => {
                setActionError(null);
                setFilter(next);
              }}
              archivedCount={archived?.length ?? null}
              archivedLoading={archivedLoading}
              archivedFailed={archivedFailed}
              onRetryArchived={() => void refreshArchived()}
              onRequestArchive={(schedule) => requestAction("archive", schedule)}
            />
            {selectedSchedule && archivedView ? (
              <div className="rm-detail-stack">
                {actionError && !pendingAction && (
                  <p className="rm-error" role="alert">
                    {actionError}
                  </p>
                )}
                <ArchivedScheduleDetail
                  key={selectedSchedule.id}
                  schedule={selectedSchedule}
                  workStreams={workStreams}
                  busy={unarchivingId === selectedSchedule.id}
                  onUnarchive={() => void unarchive(selectedSchedule)}
                  onViewWorkStream={onViewWorkStream}
                  onRequestDelete={() => requestAction("delete", selectedSchedule)}
                  onOpenTask={onOpenTask}
                  resolveTaskLink={resolveTaskLink}
                />
              </div>
            ) : selectedSchedule ? (
              <ScheduleDetail
                key={selectedSchedule.id}
                schedule={selectedSchedule}
                workflowSummaries={workflowSummaries}
                workStreams={workStreams}
                initialOccurrenceId={
                  selectedSchedule.id === initialScheduleId ? initialOccurrenceId : null
                }
                initialScheduledFor={
                  selectedSchedule.id === initialScheduleId ? initialScheduledFor : null
                }
                onEdit={() => setScreen({ kind: "editor", scheduleId: selectedSchedule.id })}
                onReassignWorkStream={() =>
                  setScreen({
                    kind: "editor",
                    scheduleId: selectedSchedule.id,
                    focusWorkStream: true,
                  })
                }
                onViewWorkStream={onViewWorkStream}
                onOpenTask={onOpenTask}
                resolveTaskLink={resolveTaskLink}
                onRequestArchive={() => requestAction("archive", selectedSchedule)}
                onRequestDelete={() => requestAction("delete", selectedSchedule)}
              />
            ) : (
              <div className="rm-detail rm-detail-empty">
                <p className="rm-empty">
                  {archivedView
                    ? "Select an archived mission to unarchive or delete it."
                    : "Select a mission, or create a new one."}
                </p>
              </div>
            )}
          </div>
        )}

        {screen.kind === "editor" &&
          (screen.scheduleId !== null && !routedSchedule ? (
            <div className="rm-detail rm-detail-empty">
              <p className="rm-empty">This schedule is no longer available.</p>
              <Tooltip label="Return to the mission list">
                <button className="btn" onClick={() => toCatalog()}>
                  Back to catalog
                </button>
              </Tooltip>
            </div>
          ) : (
            <ScheduleEditor
              schedule={routedSchedule}
              workflowSummaries={workflowSummaries}
              workStreams={workStreams}
              focusWorkStream={screen.focusWorkStream === true}
              onDirtyChange={setEditorDirty}
              onBusyChange={setEditorBusy}
              onSaved={(saved) => {
                // A saved mission is live: show it in the live list even if the editor was
                // opened from Archived, and keep it selected until its row arrives.
                setFilter("all");
                setAwaitingId(saved.id);
                toCatalog(saved.id);
              }}
              onCancel={handleBack}
            />
          ))}

        {screen.kind === "history" && (
          <div className="rm-detail rm-detail-standalone">
            <div className="rm-detail-body">
              <ScheduleSpine
                key={screen.scheduleId}
                scheduleId={screen.scheduleId}
                schedule={routedSchedule}
                fallbackName={routedSchedule?.name ?? null}
                initialOccurrenceId={screen.occurrenceId}
                initialScheduledFor={screen.scheduledFor}
                onOpenTask={onOpenTask}
                resolveTaskLink={resolveTaskLink}
              />
            </div>
          </div>
        )}
      </div>

      {pendingAction && (
        <div className="rm-confirm">
          <div
            className="rm-confirm-box"
            role="alertdialog"
            aria-modal="true"
            aria-labelledby="rm-action-confirm-title"
            aria-describedby="rm-action-confirm-body"
          >
            <p id="rm-action-confirm-title" className="rm-confirm-title">
              {pendingAction.kind === "delete"
                ? `Delete “${pendingAction.schedule.name}” permanently?`
                : `Archive “${pendingAction.schedule.name}”?`}
            </p>
            <p id="rm-action-confirm-body" className="rm-confirm-body">
              {pendingAction.kind === "delete"
                ? "This removes the mission, its schedule and its run history. It cannot be undone. Tasks it already filed keep working; their link to this mission will say it was deleted."
                : "Its clock stops and it moves to Archived, with its run history kept. You can unarchive or delete it from there. Tasks it already filed are not affected."}
            </p>
            {actionError && (
              <p className="rm-error" role="alert">
                {actionError}
              </p>
            )}
            <div className="rm-confirm-actions">
              <Tooltip label="Keep this mission as it is">
                <button
                  ref={cancelActionRef}
                  className="btn"
                  onClick={() => !actionBusy && setPendingAction(null)}
                  disabled={actionBusy}
                >
                  Cancel
                </button>
              </Tooltip>
              <Tooltip
                label={
                  pendingAction.kind === "delete"
                    ? "Delete this mission and its run history permanently"
                    : "Archive this mission, keeping its history"
                }
              >
                <button
                  data-dialog-default
                  className="btn btn-danger"
                  disabled={actionBusy}
                  onClick={() => void confirmAction()}
                >
                  {pendingAction.kind === "delete"
                    ? actionBusy
                      ? "Deleting…"
                      : "Delete mission"
                    : actionBusy
                      ? "Archiving…"
                      : "Archive mission"}
                </button>
              </Tooltip>
            </div>
          </div>
        </div>
      )}

      {confirmDiscard && (
        <div className="rm-confirm">
          <div className="rm-confirm-box" role="alertdialog" aria-label="Discard unsaved mission">
            <p>Discard this unsaved mission?</p>
            <div className="rm-confirm-actions">
              <Tooltip label="Keep editing this mission">
                <button
                  ref={keepEditingRef}
                  className="btn"
                  onClick={() => !editorBusy && setConfirmDiscard(null)}
                  disabled={editorBusy}
                >
                  Keep editing
                </button>
              </Tooltip>
              <Tooltip label="Discard the unsaved changes">
                <button
                  data-dialog-default
                  className="btn btn-danger"
                  disabled={editorBusy}
                  onClick={() => {
                    if (editorBusy) return;
                    const target = confirmDiscard;
                    setConfirmDiscard(null);
                    setEditorDirty(false);
                    if (target === "close") onClose();
                    else toCatalog();
                  }}
                >
                  Discard
                </button>
              </Tooltip>
            </div>
          </div>
        </div>
      )}
    </Overlay>
  );
}
