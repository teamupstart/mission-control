import { WorkflowHolds } from "../WorkflowHolds.tsx";
import { useCallback, useEffect, useId, useRef } from "react";
import type { Stall } from "@shared/stall.ts";
import { isPrioritySession, useFleetPause } from "../../lib/fleet-pause.ts";
import type { Session } from "@shared/types.ts";
import { costIsNotable } from "@shared/cost.ts";
import { stalledFactRows } from "../../lib/stalled.ts";
import { relativeTime, uptime } from "../../lib/format.ts";
import { ariaKeyshortcuts } from "../../lib/keybindings.ts";
import { useSessionRuntimeDisplay } from "../../lib/interrupting.ts";
import { heldByRun } from "../../lib/held.ts";
import { AwaitingRailMark } from "../SessionAwaiting.tsx";
import {
  AgentDot,
  WorkflowActionWait,
  InspectorRailMark,
  PrRailMark,
  ScheduleOriginRailMark,
  WorkflowRailMark,
  EnsembleRailMark,
  runtimeRailMark,
  TaskPipelineRunRailMark,
  PipelineCommissionRailMark,
} from "../session-bits.tsx";
import type { WorkflowRunSummary } from "@shared/workflow.ts";
import { ShapingRailMark } from "../ShapingChip.tsx";
import type { EnsembleSummary } from "@shared/ensemble.ts";
import type { PipelineCommission, PipelineRun, PipelineRunLink } from "@shared/pipeline.ts";
import { Tooltip } from "../Tooltip.tsx";
import { Keycap } from "../Keycap.tsx";
import { pipelineCommissionLine } from "../../pipelines/pipeline-run-model.ts";
import { pipelineSessionDisplay } from "../../lib/attention.ts";
import { useDisplayChoice, useDisplayItems } from "../../lib/board-card.ts";
import { CallSignMark } from "./CallSignMark.tsx";
import { ResidentChip } from "../../residents/ResidentChip.tsx";
import { residentAccentStyle, residentActionName, residentMarkTitle, type ResidentSessionMark } from "../../residents/marker.ts";

/**
 * One line in a rail: enough to choose by, and nothing more. The goal is the
 * subtitle rather than the path, because the goal is what tells two worktrees of
 * the same repo apart.
 *
 * Shared by the console's always-open rail and the board's drill-in: when you open
 * a board tile, that column becomes a rail of exactly these rows, so the two layouts
 * read identically rather than through two copies that can drift.
 */
export function RailRow({
  session,
  shortcutChord = null,
  selected,
  sectionNavigation = false,
  onSelect,
  registerEl,
  workflowRun = null,
  workflowRuns = null,
  workflowHoldRuns = null,
  onOpenWorkflowRun,
  onOpenSchedule,
  scheduleNameById,
  onOpenEnsemble,
  ensembleSummary = null,
  onOpenPipelineRun,
  pipelineRunObserved = false,
  pipelineCommission = null,
  pipelineCommissionRun = null,
  onOpenPipelineCommission,
  callSignElement,
  resident = null,
  stall = null,
}: {
  session: Session;
  /**
   * The call sign drawn beside the row's title while voice can hear it, as the card draws it
   * (`SessionTile`'s `callSignElement`). The rail has room for one compact form only, so every
   * Call sign style but Off draws it.
   */
  callSignElement?: string;
  /**
   * The ⌘-number jump chord this rail POSITION answers to, or null when it holds no slot -
   * a thirteenth row, or an operator with the display item switched off.
   *
   * Handed down from App off the same ordered arrays the arrow keys walk, exactly as the
   * Board card's keycap is, so the rail and the board never print two different numberings
   * for one fleet. See `lib/card-shortcuts.ts`.
   */
  shortcutChord?: string | null;
  selected: boolean;
  sectionNavigation?: boolean;
  onSelect: () => void;
  registerEl?: (id: string, el: HTMLElement | null) => void;
  workflowRun?: WorkflowRunSummary | null;
  /** Every review this conversation carries; the rail's one glyph still marks the newest. */
  workflowRuns?: readonly WorkflowRunSummary[] | null;
  /** Unfolded open runs, consumed only by the preview hold explanations. */
  workflowHoldRuns?: readonly WorkflowRunSummary[] | null;
  onOpenWorkflowRun?: (runId: string) => void;
  /** Open Recurring Missions from a scheduled task's rail glyph. */
  onOpenSchedule?: (scheduleId: string, occurrenceId?: string, scheduledFor?: number) => void;
  /** Live schedule names by id, for the rail glyph's hover copy. */
  scheduleNameById?: ReadonlyMap<string, string>;
  onOpenEnsemble?: (runId: string) => void;
  /** This member's run summary, for the glyph's hover copy. Null until its SSE summary lands. */
  ensembleSummary?: EnsembleSummary | null;
  onOpenPipelineRun?: (link: PipelineRunLink) => void;
  pipelineRunObserved?: boolean;
  pipelineCommission?: PipelineCommission | null;
  pipelineCommissionRun?: PipelineRun | null;
  onOpenPipelineCommission?: (commissionId: string) => void;
  /** The resident this session is, or null. The same mark and gate the Board card reads. */
  resident?: ResidentSessionMark | null;
  /**
   * The idle stall this row sits under the Stalled rule for, or null. The rail
   * shows the first fact below the name. The session detail carries the full sheet and fixes.
   */
  stall?: Stall | null;
}): React.JSX.Element {
  // The rail draws its own badge, so it asks for the transient stop directly - the Console
  // is where a session is watched while it works, and so where the wait is most visible.
  const runtimeState = useSessionRuntimeDisplay(session);
  const st = pipelineSessionDisplay(
    session,
    pipelineCommission,
    pipelineCommissionRun,
    runtimeState,
  );
  // The same shared sentence the Board tile reads. The rail shows more
  // rows per screen than either, so it is the surface where "the section rule scrolled
  // away" happens soonest - the row has to carry its own answer here most of all.
  const heldBy = heldByRun(workflowRuns, st.tone);
  // A stalled card is not drawn as held: the ordering takes a held and stalled session out of the
  // held partition (`orderSessions`), because "a workflow owns the next turn" is exactly what is no
  // longer true of it. The tag, its tooltip and the held tone would say it anyway.
  const held = heldBy !== null && !stall;
  const ref = useRef<HTMLButtonElement>(null);
  const setRef = useCallback(
    (el: HTMLButtonElement | null) => {
      ref.current = el;
      registerEl?.(session.id, el);
    },
    [registerEl, session.id],
  );

  // Keep the selected row in view as the arrow keys walk the rail. Local to the row
  // because the rail scrolls independently of the detail beside it.
  useEffect(() => {
    const row = ref.current;
    if (!selected || !row) return;
    // A status update can remount a repository group. Leave a focused row or heading
    // visible even if the open conversation's selected row is elsewhere in the Idle rail.
    const rail = row.closest(".has-idle-sections");
    const focused = document.activeElement;
    if (focused !== row && focused?.matches(".rail-row, .idle-rail-section-toggle") && rail?.contains(focused)) return;
    row.scrollIntoView({ block: "nearest" });
  }, [selected]);

  const marks: string[] = [];
  // First, because it is a fact about WHERE this session is rather than about what it
  // needs - a reader scanning the rail for something to act on should not have to step
  // past it, and a reader wondering why Focus is missing should find it immediately.
  const runtime = runtimeRailMark(session);
  if (runtime) marks.push(runtime);
  // Paused or priority: the rail's glyph for the card's flag. The state word beside it
  // already reads "paused", so the glyph is what survives a scan down a narrow rail.
  const priority = isPrioritySession(useFleetPause(), session.id);
  if (session.note) marks.push("◆");
  if (session.queue && session.queue.openCount > 0) marks.push(`≡${session.queue.openCount}`);
  // Cost is the one signal the rail states as a GLYPH rather than a figure, and only once
  // it is notable. The two-line budget below is why: a full "≈$1.24" in `.rail-meta` is
  // honest but spends horizontal room on the tightest surface in the app, on every row,
  // for a number that is usually unremarkable. The trade is real and worth naming - the
  // rail is the one place a routine cost is invisible until it isn't. The other three
  // surfaces carry the figure itself (`CostChip`); `costIsNotable` is shared so all four
  // agree on where the line sits.
  if (costIsNotable(session.cost)) marks.push("≈$");
  // The card's `residentMarker` item governs the rail's accent edge and chip too, the way
  // `cardShortcut` governs both keycaps: one resident marker, drawn on both surfaces.
  const residentMark = useDisplayItems()("residentMarker") ? resident : null;
  // The priority mark is aria-hidden, and the state word says only "working", so the priority
  // session is named here, or a screen reader cannot tell it from the rest of the rail.
  const ordinaryName = session.name || resident?.name || "(unnamed)";
  const cardName = residentActionName(resident, ordinaryName);
  const callSignShown = useDisplayChoice("callSignCardStyle") !== "off" ? callSignElement : undefined;
  const description = `${cardName}${callSignShown ? `. Call sign ${callSignShown}` : ""} - ${st.label}${priority ? ". Priority session" : ""}${
    residentMark ? `. ${residentMarkTitle(residentMark)}` : ""
  }${sectionNavigation ? ". Press Home to focus the section heading." : ""}`;
  const keyshortcuts = [shortcutChord && ariaKeyshortcuts(shortcutChord), sectionNavigation && "Home"]
    .filter(Boolean).join(" ");
  const firstFact = stall && stalledFactRows(session, stall)[0];
  const descriptionId = useId();
  const actionWaitId = useId();
  const actionWaitRuns = (workflowRuns ?? (workflowRun ? [workflowRun] : []))
    .filter(run => run.status === "waiting_for_action" && run.actionWait);

  return (
    <>
      <button
        ref={setRef}
        className={`rail-row tone-${st.tone}${held ? " is-held" : ""}${stall ? " is-stalled" : ""}${
          selected ? " selected" : ""}${
          residentMark ? " is-resident" : ""
        }${session.pause ? " is-paused" : ""}${priority ? " is-priority" : ""}`}
        style={residentMark ? residentAccentStyle(residentMark.colorId) : undefined}
        aria-current={selected}
        aria-label={cardName}
        aria-describedby={[descriptionId, ...actionWaitRuns.map(run => `${actionWaitId}-${run.id}`)].join(" ")}
        /* The keycap this row prints is `aria-hidden`, as every keycap in this app is, so
           the chord is announced here instead - on the control it actually drives, which for
           the rail is the row itself rather than a button stretched over a card. */
        aria-keyshortcuts={keyshortcuts || undefined}
        onClick={onSelect}
      >
        <AgentDot agent={session.agent} />
        <Tooltip label={description}>
          <span className={`rail-name${resident?.sharedListeningTitle ? " rail-name-shared" : ""}${callSignShown ? " has-call-sign" : ""}`}>
            {residentMark && <ResidentChip mark={residentMark} tooltip={false} />}
            {callSignShown ? <span className="rail-name-text">{cardName}</span> : cardName}
            {callSignShown && <CallSignMark name={callSignShown} style="rail" />}
          </span>
        </Tooltip>
        <span className="rail-sub">{firstFact ? `${firstFact.label}: ${firstFact.value}` : session.goal?.text ?? session.activity ?? ""}</span>
        {/* Two lines, never four: the state, then everything else on one line. Given a
            line each, the marks and the PR chip made a row as tall as three, and a rail
            you can only fit six sessions in has stopped being a rail. */}
        <span className="rail-right">
          {/* Beside the state word ON ITS LINE - `.rail-right` is a column, and the row's
              whole two-line budget is the point of it. "held" qualifies the "idle" it sits
              next to, the same pairing the card's head draws. */}
          <span className="rail-state-line">
            {/* FIRST on the state line, so the state word stays flush against the rail's
                right edge and the key reads as qualifying it - the same pairing the `held`
                pill makes, and the placement the operator chose over a left gutter, the meta
                line and an inline key after the name. `.rail-state` carries a min-width for
                it: "working" and "idle" differ in width, and without one the twelve keys sat
                ragged down a rail whose whole affordance is a column of numbers.

                `Keycap` rather than a `<kbd>` here, as on the card: it renders NOTHING when
                keycaps are switched off, and `.rail-state-line` lays out with `gap`, so the
                row closes up instead of keeping a hole. */}
            {shortcutChord && <Keycap chord={shortcutChord} />}
            {held && (
              <Tooltip
                label={`Held by ${heldBy?.workflowName ?? "a workflow"} - the run owns this session's next turn`}
              >
                <span className="rail-held">held</span>
              </Tooltip>
            )}
            {stall && (
              <Tooltip label={`Stalled: ${stall.reason}`}>
                <span className="rail-stalled">stalled</span>
              </Tooltip>
            )}
            {/* A wait qualifies the "idle" beside it the way "held" does: idle on purpose,
                with how long is left, or overdue. Draws nothing without a declared wait. */}
            <AwaitingRailMark session={session} />
            <span className="rail-state">{st.label}</span>
          </span>
          <span className="rail-meta">
            {/* Its own element rather than one more entry in the marks string, which is drawn
                in the attention colour: a pause is the operator's choice, not something asking
                for them. */}
            {(priority || session.pause) && (
              <span className={`rail-pause-mark${priority ? " is-priority" : ""}`} aria-hidden>
                {priority ? "★" : "❚❚"}
              </span>
            )}
            {marks.length > 0 && <span className="rail-marks">{marks.join(" ")}</span>}
            <PrRailMark session={session} />
            {/* The rail is glyph-and-count only - it has one line of room and a name to fit
                in it - so the Inspector shows as ⌕ plus its count, and nothing when there
                is nothing outstanding. The DECISION and the tooltip are the shared ones;
                only the rendering is this terse. */}
            <InspectorRailMark session={session} />
            <ShapingRailMark session={session} />
            <WorkflowRailMark
              run={workflowRun}
              onOpen={workflowRun ? () => onOpenWorkflowRun?.(workflowRun.id) : undefined}
            />
            <ScheduleOriginRailMark
              task={session.task}
              scheduleNames={scheduleNameById}
              onOpen={onOpenSchedule}
            />
            <EnsembleRailMark
              link={session.task?.ensemble ?? null}
              summary={ensembleSummary}
              onOpen={
                session.task?.ensemble
                  ? () => onOpenEnsemble?.(session.task!.ensemble!.runId)
                  : undefined
              }
            />
            <TaskPipelineRunRailMark
              link={pipelineCommission ? null : (session.task?.pipelineRun ?? null)}
              observed={pipelineRunObserved}
              onOpen={
                session.task?.pipelineRun
                  ? () => onOpenPipelineRun?.(session.task!.pipelineRun!)
                  : undefined
              }
            />
            <PipelineCommissionRailMark
              commission={pipelineCommission}
              line={pipelineCommission ? pipelineCommissionLine(pipelineCommission, pipelineCommissionRun) : ""}
              onOpen={
                pipelineCommission
                  ? () => onOpenPipelineCommission?.(pipelineCommission.id)
                  : undefined
              }
            />
            <span className="rail-seen">
              {session.lastActivity ? relativeTime(session.lastActivity) : uptime(session.startedAt)}
            </span>
          </span>
        </span>
        <WorkflowActionWait runs={actionWaitRuns} idPrefix={actionWaitId} />
      </button>
      <WorkflowHolds runs={workflowHoldRuns} blocker={session.blocker} />
      <span id={descriptionId} className="tt-desc">{description}</span>
    </>
  );
}
