import { ArrowUpRight, Loader2 } from "lucide-react";
import { ResidentLoopControls, ResidentLoopStatusLine, type ResidentLoopFeedbackBinding } from "../../residents/ResidentLoopControls.tsx";
import { Icon } from "../Icon.tsx";
import { RESIDENT_LOOP_CONTROLS_LABEL } from "../../residents/loop-presentation.ts";
import { SessionToolbarMenu } from "../SessionToolbarMenu.tsx";
import {
  PausedActivityLine,
  PauseCardMenu,
  PauseCornerButtons,
  PauseResumePill,
  PauseRunChip,
  PauseTileFlag,
} from "../PauseControls.tsx";
import { usePauseCardControls } from "../../lib/pause-controls.ts";
import { isPrioritySession, useFleetPause } from "../../lib/fleet-pause.ts";
import { taskHasRepository } from "@shared/task.ts";
import { useCallback, useEffect, useState } from "react";
import type { AssignResetConfirm, Session } from "@shared/types.ts";
import type { WorkflowBindingSummary, WorkflowRunSummary } from "@shared/workflow.ts";
import type { EnsembleSummary } from "@shared/ensemble.ts";
import type { PipelineCommission, PipelineRun, PipelineRunLink } from "@shared/pipeline.ts";
import { liveActivity, sessionWorkspaceRoot } from "@shared/session.ts";
import { subagentActivityLine } from "@shared/subagents.ts";
import { relativeTime, repoLeaf, sessionTitleDetail, uptime } from "../../lib/format.ts";
import { useDisplayChoice, useDisplayItems, useResidentCardNameStyles } from "../../lib/board-card.ts";
import { ariaKeyshortcuts, formatChord } from "../../lib/keybindings.ts";
import { pipelineSessionDisplay } from "../../lib/attention.ts";
import type { RuntimeMetaPart } from "../session-bits.tsx";
import { useSessionRuntimeDisplay } from "../../lib/interrupting.ts";
import { heldByRun } from "../../lib/held.ts";
import { AwaitingTileTrack } from "../SessionAwaiting.tsx";
import { requestComposerFocus } from "../../lib/composer-focus.ts";
import { StalledTileFacts } from "../StalledTileFacts.tsx";
import { STUCK_RULE_LABELS } from "../../lib/stall-actions.ts";
import type { Stall } from "@shared/stall.ts";
import { openQuestionsLabel } from "../../lib/async-questions.ts";
import { openQuestionCount } from "@shared/async-input.ts";
import { BLOCKER_KIND_LABELS, blockerAge, blockerFlagTitle, blockerHref } from "../../lib/blocker.ts";
import { CONTEXT_NOTICE_LABELS } from "@shared/context-fit.ts";
import { isDragSelection } from "../../lib/pointer.ts";
import {
  AgentDot,
  WorkflowActionWait,
  WorkflowBoundWait,
  CostChip,
  InspectorTileFlag,
  PrTileFlag,
  RuntimeMetaRow,
  RuntimeTileFlag,
  ScheduleOriginTileFlag,
  EnsembleTileFlag,
  TaskPipelineRunTileFlag,
} from "../session-bits.tsx";
import { EffortPicker } from "../EffortPicker.tsx";
import { ShapingTileFlag } from "../ShapingChip.tsx";
import { LaunchFailureNotice } from "../LaunchFailures.tsx";
import { Keycap } from "../Keycap.tsx";
import { ModePicker } from "../ModePicker.tsx";
import { RemoteControlTileMark } from "../RemoteControl.tsx";
import { canAcceptTask, dropTaskOnSession } from "./BacklogColumn.tsx";
import { TaskKindMark } from "../TaskKindMark.tsx";
import { CallSignMark } from "./CallSignMark.tsx";
import { SubagentChip } from "./SubagentChip.tsx";
import { Tooltip } from "../Tooltip.tsx";
import { WorkStreamTag } from "../work-streams/palette.tsx";
import { StackLifecycle } from "../StackLifecycle.tsx";
import { WorkflowLadderPanel } from "../../workflows/WorkflowLadder.tsx";
import { PipelinePhaseMeter } from "../../pipelines/PipelinePhaseMeter.tsx";
import type { WorkflowDisclosureHandle } from "./types.ts";
import { useIsTourTask, useTourTaskTargetRef } from "../../tour/target-context.tsx";
import { ResidentChip } from "../../residents/ResidentChip.tsx";
import { ResidentFallbackChip } from "../../residents/ResidentFallbackChip.tsx";
import {
  residentAccentStyle,
  residentActionName,
  residentCardProfileName,
  residentCardTitle,
  residentMarkTitle,
  type ResidentSessionMark,
} from "../../residents/marker.ts";

/**
 * A session shrunk to what you'd triage by, without opening it: who it is, what it's
 * for, what it's doing this second, how much context it has left, and whether it wants
 * something. The conversation and diff are one click away in the console detail.
 *
 * An idle tile is also a drop target for a backlog card - see BacklogColumn.
 *
 * Lives beside BoardView rather than inside it for consistency with the rest of the
 * board layout - BacklogColumn, RailRow and ConsoleDetail are each their own file, and
 * the tile was the one piece still inline. BoardView is left composing the board.
 */
export function SessionTile({
  session,
  selected = false,
  onOpen,
  onOpenQueue,
  onOpenAsks,
  onComplete,
  onCursorTo,
  registerEl,
  draggingRepo,
  onDropped,
  onDropError,
  onDropConfirm,
  workflowRun = null,
  workflowStageDetail = "load",
  workflowRuns = null,
  workflowBinding = null,
  registerWorkflowDisclosure,
  onOpenWorkflowRun,
  onOpenSchedule,
  scheduleNameById,
  onOpenEnsemble,
  ensembleSummary = null,
  onOpenPipelineRun,
  pipelineRunObserved = false,
  pipelineRun = null,
  pipelineCommission = null,
  shortcutChord = null,
  callSignElement,
  resident = null,
  residentLoopFeedback,
  stall = null,
  onOpenWorkflowInbox,
  onDismissStall,
  workStream = null,
  workStreamMoveEnabled = false,
}: {
  session: Session;
  /**
   * The call sign to draw BESIDE the title while Always-on listens or the Push-to-talk shortcut
   * is held, in the operator's `callSignCardStyle`. The title stays the session's own.
   */
  callSignElement?: string;
  /** The board's arrow-key cursor. Selection does not open the tile until Enter. */
  selected?: boolean;
  onOpen: () => void;
  onOpenQueue?: () => void;
  /**
   * Open what this session is asking, from its ask flags (`review`, `N questions open`). The
   * caller decides where: the Inbox on the session's first pending item under the
   * `inbox-title-bar` flag, the session's review queue without it. Absent, the flags are labels.
   */
  onOpenAsks?: () => void;
  onComplete?: () => void;
  /** Make this tile the board's cursor without opening it. See `onSurfaceClick` below. */
  onCursorTo?: () => void;
  registerEl?: (id: string, el: HTMLElement | null) => void;
  draggingRepo: string | null;
  onDropped: () => void;
  onDropError: (message: string) => void;
  /** The drop needs a yes: the handover would take something from this agent. */
  onDropConfirm: (pending: { taskId: string; confirm: AssignResetConfirm }) => void;
  workflowRun?: WorkflowRunSummary | null;
  /**
   * Whether the workflow panel may load the run's stages, passed straight through.
   *
   * `"load"` for the Board, which is showing a live run. `"summary"` is for a host holding
   * a run SUMMARY and no run - the Board card preview in Settings - so the panel draws its
   * settled placeholder instead of fetching an id the daemon can only 404.
   */
  workflowStageDetail?: "load" | "summary";
  /** Every review this conversation carries - one per repository a multi-repo task changed. */
  workflowRuns?: readonly WorkflowRunSummary[] | null;
  /** The workflow this session is armed with, for what it waits for. */
  workflowBinding?: WorkflowBindingSummary | null;
  /** Quiet Work stream marker shown under All streams for non-Default tasks (View 03 Option B). */
  workStream?: { name: string; color: string } | null;
  /** Contribute `Move to work stream…` to the shared ContextMenuHost when true. */
  workStreamMoveEnabled?: boolean;
  /** Register the same disclosure transition the Show/Collapse workflow button drives. */
  registerWorkflowDisclosure?: (id: string, handle: WorkflowDisclosureHandle | null) => void;
  onOpenWorkflowRun?: (runId: string) => void;
  /** Open Recurring Missions from a scheduled task's tile flag. */
  onOpenSchedule?: (scheduleId: string, occurrenceId?: string, scheduledFor?: number) => void;
  /** Live schedule names by id, for the tile flag's hover copy. */
  scheduleNameById?: ReadonlyMap<string, string>;
  onOpenEnsemble?: (runId: string) => void;
  /** This member's run summary, for the flag's hover copy. Null until its SSE summary lands. */
  ensembleSummary?: EnsembleSummary | null;
  onOpenPipelineRun?: (link: PipelineRunLink) => void;
  pipelineRunObserved?: boolean;
  /**
   * The projected run this session's own `pipeline` correlation names, for the phase meter.
   *
   * Joined by the caller against the map it is already holding, and null is an ORDINARY state
   * rather than an error: the link rides the session's own frame while the projection is a
   * separate collection, so a card can know its slug a tick before the run lands. Null on
   * every session no engine is driving, which is every session on a fleet with no pipeline
   * provider enabled - so the meter fails open into drawing nothing.
   */
  pipelineRun?: PipelineRun | null;
  pipelineCommission?: PipelineCommission | null;
  /**
   * This card's ⌘-number jump chord, or null when it holds no slot.
   *
   * Handed down already resolved rather than derived here, because the slot is a fact about
   * the BOARD and not about the session: it comes from the same ordered column arrays App
   * gives the arrow keys (`lib/card-shortcuts.ts`), so the key printed on this card and the
   * key App's handler opens it with are one derivation. A tile computing its own position
   * could not see the columns either side of it, and the two would drift the first time a
   * card changed tone.
   *
   * Null is ordinary: the thirteenth visible card, a card in a folded repository frame, the
   * Console rail, and every card while the operator has the item switched off.
   */
  shortcutChord?: string | null;
  /**
   * The resident this session is, from App's join of its task to the live run, or null. Its
   * marker and pin come from the run's pinned revision, never the profile as it is now.
   */
  resident?: ResidentSessionMark | null;
  residentLoopFeedback?: ResidentLoopFeedbackBinding;
  /**
   * The idle stall this card sits under Idle's Stalled rule for, or null. The
   * view passes it only for a card it draws in that section, so the tag, the fact sheet and the
   * section rule cannot disagree about one card.
   */
  stall?: Stall | null;
  onOpenWorkflowInbox?: () => void;
  /** Dismiss `stall`, returning the card to free or held until its facts change. */
  onDismissStall?: () => void;
}): React.JSX.Element {
  const workspaceRoot = sessionWorkspaceRoot(session);
  const workspaceRepo = session.repoRoot ?? session.gitRoot;
  const workspaceBranch = session.workspace?.branch ?? session.gitBranch;
  // Board tiles draw their own badge rather than `StateBadge`, so the transient stop has to
  // be asked for here too - Ctrl+C works from the board overview, so this is a surface where
  // it is pressed.
  const runtimeState = useSessionRuntimeDisplay(session);
  const st = pipelineSessionDisplay(session, pipelineCommission, pipelineRun, runtimeState);
  // An idle or waiting parent whose background agents are still at work says so, so a card
  // whose own turn is over is not read as finished.
  const ticker = liveActivity(session) ?? subagentActivityLine(session);
  const workflowRunId = workflowRun?.id ?? null;
  // Held reads off the run this tile was already handed, not a second lookup: the section rule
  // above it and this tag have to agree about the same session, and one source is how they do.
  // `heldByRun` is the shared sentence used across supported fleet surfaces, and
  // the run it returns is the one the tooltip names, so the mark cannot credit a sibling
  // review that has already finished.
  const heldBy = heldByRun(workflowRuns, st.tone);
  // A stalled card is not drawn as held: the ordering takes a held and stalled session out of the
  // held partition (`orderSessions`), because "a workflow owns the next turn" is exactly what is no
  // longer true of it. The tag, its tooltip and the held tone would say it anyway.
  const stalled = Boolean(stall || onOpenWorkflowInbox);
  const held = heldBy !== null && !stalled;
  const queueInFactSheet = stall?.facts?.kind === "unfinished-work" && stall.facts.queueOpen > 0;
  // A durable blocker is the card's state, like `held`: the red tone and the `Blocked · age`
  // flag are always drawn, and only the blocker's own facts below are card items.
  const blocker = session.blocker ?? null;
  const blockerLink = blocker ? blockerHref(blocker.referenceUrl) : null;
  const [over, setOver] = useState(false);
  const [workflowExpanded, setWorkflowExpanded] = useState(false);
  const tourTargetRef = useTourTaskTargetRef<HTMLDivElement>("see-work:demo-task", session.task?.id);
  const isTourTask = useIsTourTask(session.task?.id);
  const toggleWorkflowExpanded = useCallback(
    () => setWorkflowExpanded((expanded) => !expanded),
    [],
  );
  const setTileRef = useCallback(
    (el: HTMLDivElement | null) => {
      registerEl?.(session.id, el);
      tourTargetRef(el);
    },
    [registerEl, session.id, tourTargetRef],
  );
  useEffect(() => setWorkflowExpanded(false), [workflowRunId]);

  // The run rides along so a held tile refuses the drop: handing work over resets the agent,
  // and the run owns its next turn. Same source as the `held` flag above, so the tag and the
  // refusal cannot disagree about one tile.
  const droppable = canAcceptTask(session, draggingRepo, workflowRuns);
  const openName = residentActionName(resident, session.name ? sessionTitleDetail(session) : "unnamed session");

  // Which optional items this operator asked the card to draw. ONE registry
  // (`lib/board-card.ts`) owns the ids and the prose the settings panel prints, and this
  // is the only place the board consults it - a private list here would be the second
  // source of truth the whole feature exists to avoid, and `test/board-card-items.test.ts`
  // is what fails when one appears.
  //
  // The attention flags below (`.tile-marks`) are deliberately NOT gated on any of this,
  // and neither are the tone spine, the name and its open button, the agent dot, the
  // `held` tag or the drop hint. See the registry's header for why each is pinned on.
  const shown = useDisplayItems();
  // The board has always drawn the interactive `EffortPicker` as a sibling of the shared
  // runtime row rather than the read-only pill inside it, so `effort` is omitted from the
  // row unconditionally and the operator's choice gates the picker instead.
  const omitRuntime = new Set<RuntimeMetaPart>(["effort"]);
  if (!shown("model")) omitRuntime.add("model");
  if (!shown("context")) omitRuntime.add("context");
  // Gated on the operator's CHOICES, not on the data. Today's card draws both wrappers
  // even when everything inside them happens to be absent, so keeping them while any of
  // their items is switched on is what makes the shipped defaults byte-identical - while
  // an operator who switches a whole row off gets its height back rather than an empty
  // flex line still eating the tile's column gap.
  const runtimeLine =
    shown("model") || shown("context") || shown("effort") || shown("mode") || shown("cost");
  const foot = shown("branch") || shown("worktree") || shown("lastSeen");
  // The ⌘-number jump slot, if this card holds one and the operator wants the keys.
  //
  // Gated here as well as where the chords are handed out, and that is not belt-and-braces:
  // this is the gate the registry OWNS (`test/board-card-items.test.ts` scans for it), and it
  // is what makes the settings preview honest - the preview mounts one tile with a slot and
  // no board behind it, so unchecking the box has to be visible from the tile's own side.
  const jump = shown("cardShortcut") ? shortcutChord : null;
  // The resident's border glow and label chip. Decoration over the tone spine, never instead of
  // it: `--resident` drives the outline and glow, `--tone-color` still draws the state. Gated
  // like every optional item, so Settings > Display can take it off; the PIN is ordering, not
  // ink, and stays whatever this says.
  const residentMark = shown("residentMarker") ? resident : null;
  const workflowDetails = shown("workflowDetails");
  // The expand chord drives the same transition as the disclosure button, so it is offered on
  // exactly the same condition THE PANEL is drawn under. Registering it while the button is
  // switched off, or while `workflow` itself is hidden and the panel below never mounts at
  // all, would leave a key that claims the session and toggles state nobody can see - and
  // `App` treats an unregistered session as unclaimed, which is the honest answer for a card
  // with no disclosure at all.
  const workflowDisclosureAvailable = shown("workflow") && workflowDetails;
  useEffect(() => {
    if (!workflowRunId || !workflowDisclosureAvailable || !registerWorkflowDisclosure) return;
    registerWorkflowDisclosure(session.id, { toggle: toggleWorkflowExpanded });
    return () => registerWorkflowDisclosure(session.id, null);
  }, [
    registerWorkflowDisclosure,
    session.id,
    toggleWorkflowExpanded,
    workflowDisclosureAvailable,
    workflowRunId,
  ]);
  /*
   * Switching EITHER `workflowDetails` or `workflow` itself OFF closes the panel for good,
   * rather than merely hiding it.
   *
   * `workflowVisiblyExpanded` below already masks an open panel the instant either item goes
   * false, and that mask is what stops a frame of ladder from being drawn with no control
   * left to close it (or, for `workflow`, with no panel to draw at all). But masking is not
   * settling: the raw `workflowExpanded` would still be true underneath, so switching the item
   * back ON would spring the tile open into the full ladder with no click - and one tile would
   * reopen while its neighbour, never expanded, stayed shut. Checking either box back on
   * offers the ABILITY to expand. It must not restore an expansion nobody asked for a second
   * time.
   *
   * Separate from the run-keyed reset above because it answers a different question. That one
   * means "this is a different run now"; this one means "you have put this control away".
   *
   * Today's routing hides the difference - `AppPageShell` mounts one page slot, so reaching
   * the checkbox unmounts the board and this state dies with it. That is the routing's
   * accident, not this component's guarantee: the settings surface was a modal over the
   * fleet before it was a page, and `uiConfig.ts` records a `ui_config` ServerEvent as
   * planned follow-up, either of which delivers the flip to a tile that is still mounted.
   */
  useEffect(() => {
    if (!workflowDisclosureAvailable) setWorkflowExpanded(false);
  }, [workflowDisclosureAvailable]);
  /*
   * Whether this tile is VISIBLY showing the expanded ladder - the single owner of that fact.
   *
   * `workflowExpanded` is the raw disclosure state and says nothing on its own: the operator
   * can switch `workflowDetails` OR `workflow` itself off while a tile is already expanded,
   * and the panel has to close rather than sit open with no control to shut it - or, for
   * `workflow`, with nothing left to show at all. That resolution is ONE rule, and this is the
   * only place all of its inputs live, so it is settled here and handed down already resolved.
   * The disclosure component is told the answer rather than the facts, because the outer
   * tile's `workflow-expanded` class - which reserves the layout space - and the inner panel's
   * `is-expanded` content state have to be the same decision. Two separately written AND
   * expressions would be two decisions, and the first change to the condition would strand a
   * reserved-but-empty tile behind a collapsed (or absent) panel.
   *
   * `workflowDetails` still travels on its own past this point, because the disclosure ROW's
   * visibility is a genuinely different question: it is drawn whenever the item is on,
   * expanded or not - and by the time it is asked, `workflow` is already known to be shown,
   * since the row lives inside the panel that condition gates.
   */
  const workflowVisiblyExpanded = workflowExpanded && workflowDisclosureAvailable;

  // The task's kind, in the operator's chosen style, for every kind - `ship` included. A
  // session with no task, or the style set to `off`, draws none.
  // The pause controls the operator chose for cards (Settings > Display > Pause controls).
  // The paused LOOK - spine, flag, frozen activity line - is not a control and is always on.
  const pauseControls = usePauseCardControls();
  const fleetPause = useFleetPause();
  const paused = session.pause != null;
  const priority = isPrioritySession(fleetPause, session.id);
  const kindStyle = useDisplayChoice("taskKindCard");
  const taskKind = session.task?.kind ?? null;
  const kindMark = !stalled && taskKind && kindStyle !== "off" ? kindStyle : null;
  // The board half of the background sub-agent treatment the operator chose. Nested sub-cards
  // hang beneath the tile (`SubagentTree`, drawn by the board beside this card), so only the
  // chip is this tile's to draw.
  const agentsChip = useDisplayChoice("backgroundAgentsStyle") === "chip";
  const agentDot = <AgentDot agent={session.agent} />;
  const residentNameStyles = useResidentCardNameStyles();
  const residentProfileName = residentNameStyles.size > 0 ? residentCardProfileName(resident) : null;
  const nameSubtitle = residentNameStyles.has("subtitle") ? residentProfileName : null;
  const chipName = residentNameStyles.has("chip") ? residentProfileName ?? undefined : undefined;
  const tileName = residentCardTitle(resident, session.name || "(unnamed)");
  const callSignStyle = useDisplayChoice("callSignCardStyle");
  const callSignMark = callSignElement && callSignStyle !== "off" ? callSignStyle : null;
  const callSignTab = callSignMark === "tab" && callSignElement
    ? <CallSignMark name={callSignElement} style="tab" />
    : null;
  const callSignSub = callSignMark === "subtitle" && callSignElement
    ? <CallSignMark name={callSignElement} style="subtitle" />
    : null;
  const nameStacked = !!nameSubtitle || !!callSignSub;

  return (
    <div
      ref={setTileRef}
      className={`tile tone-${st.tone}${st.tone === "attention" ? " attention" : ""}${
        selected ? " selected" : ""
      }${held ? " is-held" : ""}${stalled ? " is-stalled" : ""}${blocker ? " is-blocked" : ""}${
        droppable ? " can-drop" : ""
      }${over ? " drop-over" : ""}${
        workflowVisiblyExpanded ? " workflow-expanded" : ""
      }${
        isTourTask ? " mc-tour-task" : ""
      }${kindMark === "tab" || callSignTab ? " has-kind-tab" : ""}${kindMark === "band" ? " has-kind-band" : ""}${
        residentMark ? " is-resident" : ""
      }${paused ? " is-paused" : ""}${priority ? " is-priority" : ""}`}
      style={residentMark ? residentAccentStyle(residentMark.colorId) : undefined}
      // The pointer half of opening the session; the stretched `.tile-open` button below is
      // the keyboard half, so the root itself has no role to announce.
      role="presentation"
      onDragOver={(e) => {
        if (!droppable) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = "move";
        setOver(true);
      }}
      onClick={() => {
        if (isDragSelection(window.getSelection())) return;
        onOpen();
      }}
      data-work-stream-task-id={
        workStreamMoveEnabled && session.task && !resident ? session.task.id : undefined
      }
      data-work-stream-id={
        workStreamMoveEnabled && session.task && !resident
          ? (session.task.workStreamId ?? "")
          : undefined
      }
      onDragLeave={() => setOver(false)}
      onDrop={(e) => {
        setOver(false);
        if (!droppable) return;
        e.preventDefault();
        // Clear the drag here as well as on dragend: a drop that lands inside a
        // re-rendering board can swallow the dragend, leaving every tile lit.
        onDropped();
        void dropTaskOnSession(e, session, onDropError, onDropConfirm);
      }}
    >
      {/* The tile is not a <button> around its content, because the PR flag has to be a
          real link and a link cannot live inside a button - nested there it could only
          ever have been a span, which is what made clicking a PR open the console and
          cost you a second click on the chip in there.

          So the open action is split. The pointer half lives on the tile root above:
          clicks land on whatever content you aimed at and bubble up, which keeps the
          shared tooltips on the model, effort, and context meter
          hoverable. This stretched button is the keyboard half - focusable, labelled,
          Enter/Space-activatable, which a bare div with onClick would not be. It takes
          no pointer events, so it can never swallow a click meant for the content. The
          PR flag is a real link that stops propagation, so it navigates instead of
          opening the console.

          It opens the session itself rather than letting its click bubble to the root,
          because the root declines clicks that merely end a text selection. Reaching a
          session by keyboard must not depend on whether something happens to be selected
          somewhere on the page. */}
      <Tooltip label={jump ? `Open ${openName} (${formatChord(jump)})` : `Open ${openName}`}>
        <button
          type="button"
          className="tile-open"
          onClick={(e) => {
            e.stopPropagation();
            onOpen();
          }}
          aria-label={`Open ${openName}`}
          aria-current={selected}
          /* The keycap beside the name is `aria-hidden`, as every keycap in this app is, so
             this is where the chord is actually announced - on the control it drives. It is
             also what keeps the shortcut discoverable with keycaps switched off, since the
             tooltip above names it too. */
          aria-keyshortcuts={jump ? ariaKeyshortcuts(jump) : undefined}
        />
      </Tooltip>

      {/* The folder tab rides the tile's top border (absolutely placed), and the band is the
          tile's first row; both come before the head so the head reads under them. */}
      {/* An Always-on call sign tab rides the same border, after the kind tab when there is one:
          both sit in one row so neither has to know how wide the other is. */}
      {callSignTab ? (
        <span className="tile-edge-tabs">
          {kindMark === "tab" && <TaskKindMark kind={taskKind!} variant="tab" />}
          {callSignTab}
        </span>
      ) : kindMark === "tab" && <TaskKindMark kind={taskKind!} variant="tab" />}
      {kindMark === "band" && <TaskKindMark kind={taskKind!} variant="band" />}

      <span className={nameStacked ? "tile-head has-name-sub" : "tile-head"}>
        {kindMark === "medallion" ? (
          <TaskKindMark kind={taskKind!} variant="medallion">
            {agentDot}
          </TaskKindMark>
        ) : (
          agentDot
        )}
        {kindMark === "chip" && <TaskKindMark kind={taskKind!} variant="chip" />}
        {residentMark && (
          <ResidentChip mark={residentMark} title={residentMarkTitle(residentMark)} expandedName={chipName} />
        )}
        {callSignMark === "chip" && callSignElement && <CallSignMark name={callSignElement} style="chip" />}
        <Tooltip label={`Open ${openName}`}>
          {nameStacked ? (
            <span className="tile-name-stack">
              <span className="tile-name">{tileName}</span>
              {nameSubtitle && <span className="tile-name-sub">{nameSubtitle}</span>}
              {callSignSub}
            </span>
          ) : (
            <span className="tile-name">{tileName}</span>
          )}
        </Tooltip>
        {callSignMark === "badge" && callSignElement && <CallSignMark name={callSignElement} style="badge" />}
        {/* Says the same thing as the section rule this tile sits under, and is not redundant
            with it: the rule scrolls off the top of a full column, and a tile dragged into view
            by the arrow keys has to carry its own answer to "why can I not use this one". */}
        {held && (
          <Tooltip
            label={`Held by ${heldBy?.workflowName ?? "a workflow"} - the run owns this session's next turn`}
          >
            <span className="tile-held">held</span>
          </Tooltip>
        )}
        {/* The stalled tag, for the reason the held one has it: the section rule scrolls off. */}
        {stalled && (
          <Tooltip label={stall ? `Stalled: ${STUCK_RULE_LABELS[stall.kind]}` : "Workflow in your Inbox"}>
            <span className="tile-stalled">stalled</span>
          </Tooltip>
        )}
        {/* Last in the head, which is the card's top-right corner: the name above it takes
            the remaining width, so this lands where a reader's eye finishes the title and
            never pushes the title's ellipsis around. `Keycap` is the shared component every
            other printed chord in the app uses, so these switch off with the rest of them
            and cannot come to look like a different kind of thing. */}
        {pauseControls.has("corner") && <PauseCornerButtons session={session} />}
        {pauseControls.has("menu") && <PauseCardMenu session={session} />}
        {stall && <span className="tile-stalled-age">{Math.floor(stall.forMs / 60_000)}m</span>}
        {jump && <Keycap chord={jump} />}
      </span>

      {/* The menu's popover is portalled, and React still bubbles a portal's clicks through
          this tree, so without the stop every menu action would also open the session. */}
      <ResidentFallbackChip fallback={resident?.fallback} problem={resident?.fallbackProblem} />
      {resident?.loop && <span className="resident-card-loop">
        <ResidentLoopStatusLine loop={resident.loop} session={session} />
        <span className="resident-card-loop-menu" role="presentation" onClick={(event) => event.stopPropagation()}>
          <SessionToolbarMenu label={RESIDENT_LOOP_CONTROLS_LABEL} title={RESIDENT_LOOP_CONTROLS_LABEL} icon={<span aria-hidden>⋯</span>}>
            {() => <ResidentLoopControls mark={resident} menu feedback={residentLoopFeedback} sessionId={session.id} onTalk={onOpen} />}
          </SessionToolbarMenu>
        </span>
      </span>}

      {stalled && (
        <span className="tile-stalled-repo">
          {taskHasRepository(session.task ?? {})
            ? [workspaceRepo && repoLeaf(workspaceRepo), workspaceBranch].filter(Boolean).join(" · ") || "No repository reported"
            : "No repository"}
        </span>
      )}
      {!stalled && shown("goal") && session.goal?.text && (
        <span className="tile-goal">{session.goal.text}</span>
      )}

      {blocker && (shown("blockerKind") || shown("blockerReason") || shown("blockerWaitingOn")
        || (shown("blockerLink") && blockerLink) || (shown("blockerReply") && blocker.reply)) && (
        <span className="tile-blocker">
          {shown("blockerKind") && (
            <span className="tile-blocker-kind">{BLOCKER_KIND_LABELS[blocker.kind]}</span>
          )}
          {shown("blockerReason") && <span className="tile-blocker-reason">{blocker.reason}</span>}
          {shown("blockerWaitingOn") && (
            <span className="tile-blocker-waiting">waiting on {blocker.waitingOn}</span>
          )}
          {shown("blockerLink") && blockerLink && (
            <Tooltip label={`Open ${blockerLink}`}>
              <a
                className="tile-blocker-link"
                href={blockerLink}
                target="_blank"
                rel="noreferrer"
                aria-label="Open blocker link"
                onClick={(e) => e.stopPropagation()}
              >
                <Icon icon={ArrowUpRight} size="xs" />
              </a>
            </Tooltip>
          )}
          {shown("blockerReply") && blocker.reply && (
            <span className="tile-blocker-reply">Reply flagged</span>
          )}
        </span>
      )}

      {/* Why the session started without its connectors, and why its last turn was refused as
          too long for the model, in plain words. Each is drawn while it stands: until someone
          changes what the session sends, every turn it takes is refused the same way. */}
      {[session.connectorsNotice, session.contextNotice].map((notice) => notice && (
        <Tooltip key={notice.kind} label={notice.message}>
          <span className="tile-context" role="status">
            <span className="tile-context-kind">{CONTEXT_NOTICE_LABELS[notice.kind]}</span>
            <span className="tile-context-message">{notice.message}</span>
          </span>
        </Tooltip>
      ))}

      {/* A wait the session declared on its own background process: what, when it is due,
          and how far through the window it is. Always drawn while it stands, like the blocker
          state above, because it is why this idle card is quiet; nothing for any other card. */}
      <AwaitingTileTrack session={session} />

      {/* Why this card sits under Stalled, and the fix. Always drawn while it does, like the
          blocker above: it is the whole reason the card is in that section. */}
      {stall ? (
        <StalledTileFacts
          session={session}
          stall={stall}
          onOpenWorkflowInbox={onOpenWorkflowInbox}
          onMessage={() => {
            requestComposerFocus(session.id);
            onOpen();
          }}
          onOpenQueue={onOpenQueue}
          onComplete={onComplete}
          onOpenRun={onOpenWorkflowRun}
          onDismiss={onDismissStall}
        />
      ) : onOpenWorkflowInbox && (
        <StalledTileFacts session={session} onOpenWorkflowInbox={onOpenWorkflowInbox} />
      )}

      {/* What it's doing right now - the board's only live signal past "6s ago", and what
          tells an actively-editing session apart from one stalled on a prompt. `liveActivity`
          is where the gate's reasoning lives: it answers with the line only while there is
          something happening for it to describe, which is also what the conversation's
          in-progress row asks. This tile established the rule; the shared predicate is what
          stops the two from drifting apart. */}
      {/* Frozen: say when it stopped and what it was doing, instead of a ticker that would
          go on naming work that is not happening. Always drawn, like the paused spine. */}
      {session.pause?.phase === "frozen" && <PausedActivityLine session={session} />}
      {shown("activity") && ticker && session.pause?.phase !== "frozen" && (
        <span className="tile-activity">
          <span className="ta-glyph" aria-hidden="true">
            <Icon icon={Loader2} size="xs" />
          </span>
          <span className="ta-txt">{ticker}</span>
        </span>
      )}

      {/* How far the engine's run has got, for a session an engine is driving. Gated on the
          registry AND on both halves of the join, so the overwhelmingly common session - one
          with no correlation at all - renders nothing rather than an empty bar. The cluster
          head above this tile already names the run; this says what the run has done. */}
      {shown("pipelinePhases") && ((session.pipeline && pipelineRun) || pipelineCommission) && (
        <PipelinePhaseMeter
          run={pipelineRun}
          link={session.pipeline ?? undefined}
          commission={pipelineCommission}
        />
      )}

      {/* D′ is a cropped rung of the same Stage Ladder the Console detail draws. The summary
          arrives over SSE; this panel loads the existing run detail, shows the consequential rung
          while collapsed, and reuses the real actionable ladder when disclosed. Its wrapper owns
          click propagation so neither action accidentally drills into the Console: the compact
          preview opens the exact run, while the disclosure control expands in place.

          The disclosure control and the peek's one sentence about WHY are the operator's
          choice (`workflowDetails`, off by default); the rung, the stage track and the repair
          budget are not. So the collapsed peek is what a card says about a run unless someone
          asks it for more. */}
      <WorkflowActionWait runs={workflowRuns ?? (workflowRun ? [workflowRun] : [])} />
      <WorkflowBoundWait binding={workflowBinding} />

      {shown("workflow") && workflowRun && (
        <WorkflowLadderPanel
          run={workflowRun}
          session={session}
          stageDetail={workflowStageDetail}
          progressMeter={shown("workflowProgressBar")}
          workflowDetails={workflowDetails}
          onOpenRun={() => onOpenWorkflowRun?.(workflowRun.id)}
          tileDisclosure={{
            expanded: workflowVisiblyExpanded,
            onExpandedChange: setWorkflowExpanded,
            // Two clicks, because this panel's background has two honest meanings and the
            // tile's own selection is what tells them apart. An expanded ladder is most of
            // the tile, and a click into it used to mean nothing at all - the tile you
            // aimed at did not even become the cursor. So the first click selects it, the
            // way a click on the goal line or the activity ticker above it would.
            //
            // Selects rather than opens, and that is the whole reason `onCursorTo` exists:
            // drilling in morphs this column into the console rail, which replaces the tile
            // - and the ladder being read - with a rail row, leaving the second click
            // nowhere to land. Once the tile IS the cursor that question is answered, and
            // the next click into the same area can only be about the run on screen: it
            // follows that run into Runs, the same destination as the collapsed peek link
            // and the ladder's own "Open run" button.
            onSurfaceClick: () =>
              selected ? onOpenWorkflowRun?.(workflowRun.id) : (onCursorTo ?? onOpen)(),
          }}
        />
      )}

      <span className="tile-marks">
        {/* Work stream neutral hairline tag (View 03 Option B): only shown under All streams
            for non-Default tasks when the Work stream card item is enabled. */}
        {shown("workStream") && workStream && (
          <WorkStreamTag name={workStream.name} color={workStream.color} />
        )}
        {/* Paused or priority: an attention-class fact, so it leads the flags whatever
            controls are on. Card menu adds its one-click way back beside it. */}
        <PauseTileFlag session={session} />
        {pauseControls.has("menu") && <PauseResumePill session={session} />}
        {/* With the runtime row switched off, the run chip still needs somewhere to live. */}
        {pauseControls.has("chip") && !runtimeLine && <PauseRunChip session={session} />}
        {/* Where this session lives, in the tile's flag vocabulary. Nothing renders for a
            pane-backed one, which is every session until an operator turns the runtime on.
            The DECISION and the tooltip are shared with the card chip and the rail glyph
            (`RuntimeTileFlag`), so the three cannot drift on what it is called. */}
        {!stalled && <RuntimeTileFlag session={session} />}
        {blocker && (
          <Tooltip label={blockerFlagTitle(blocker)}>
            <span className="tile-flag tf-blocked">Blocked · {blockerAge(blocker.startedAt)}</span>
          </Tooltip>
        )}
        {session.note && (!stalled || session.note.disposition === "escalated") && (
          <span className={`tile-flag tf-${session.note.disposition}`}>
            {session.note.disposition === "escalated" ? "◆ decision" : "✎ draft"}
          </span>
        )}
        {session.pendingReviews > 0 && <AskTileFlag className="tf-review" label="review" onOpenAsks={onOpenAsks} />}
        {/* Message-mode questions: listed while the agent keeps working, in the
            working blue rather than amber. Once the agent stops on them the tile's tone turns
            amber through `stateDisplay`, and the flag stays to say what it is waiting on. */}
        {openQuestionCount(session) > 0 && (
          <AskTileFlag className="tf-question" label={openQuestionsLabel(openQuestionCount(session))} onOpenAsks={onOpenAsks} />
        )}
        {!queueInFactSheet && session.queue && session.queue.openCount > 0 && (
          <span className="tile-flag tf-queue">{session.queue.openCount} queued</span>
        )}
        {/* A PR the operator can reach in one click, from the board, without a detour
            through the console. The DECISION and the tooltip are shared (`PrTileFlag`);
            only the presentation differs, matching how the Inspector flag beside it works. */}
        <PrTileFlag session={session} />
        {/* Background sub-agents, as one chip beside the PR when the operator chose Chip and
            popover. Draws nothing for a session without background agents. */}
        {agentsChip && <SubagentChip session={session} />}
        {/* The Inspector, in the tile's own flag vocabulary. The DECISION and the tooltip
            are shared (`InspectorTileFlag`); only the presentation differs, so the three
            surfaces can't drift on what a state means or how it's explained on hover. */}
        <InspectorTileFlag session={session} />
        <ShapingTileFlag session={session} />
        {/* Stacked pull requests: why this child is held and what moves it - the same
            component, label and actions as its merge-queue row. */}
        {session.inspector?.stack?.label && (
          <StackLifecycle prKey={session.inspector.prKey} standing={session.inspector.stack} />
        )}
        {/* A generated task's recurring-mission origin, in the tile's flag vocabulary.
            The DECISION and the tooltip are shared (`ScheduleOriginTileFlag`) with the
            card chip and rail glyph, so the four surfaces can't drift. */}
        <ScheduleOriginTileFlag
          task={session.task}
          scheduleNames={scheduleNameById}
          onOpen={onOpenSchedule}
        />
        <EnsembleTileFlag
          link={session.task?.ensemble ?? null}
          summary={ensembleSummary}
          onOpen={
            session.task?.ensemble
              ? () => onOpenEnsemble?.(session.task!.ensemble!.runId)
              : undefined
          }
        />
      <TaskPipelineRunTileFlag
        link={pipelineCommission ? null : (session.task?.pipelineRun ?? null)}
          observed={pipelineRunObserved}
          onOpen={
            session.task?.pipelineRun
              ? () => onOpenPipelineRun?.(session.task!.pipelineRun!)
              : undefined
          }
        />
      </span>

      {/* Only rendered while a compatible card is in the air, so it costs the tile
          nothing the rest of the time. */}
      {droppable && <span className="tile-drop-hint">↳ drop to hand this over</span>}

      {/* The same runtime row the card shows - model, thinking level, and a context meter
          that now carries its number. The board used to draw only the bare meter here; the
          percentage is the triage signal (a session near full is about to compact). */}
      {/* Beside the runtime row, deliberately NOT up in `.tile-marks` above: that row
          means "things that want your attention", and a routine estimate is not an
          alert. When it stops being routine the chip's own tone says so (costTone), which
          keeps one spelling of the number per surface rather than two. */}
      {!stalled && runtimeLine && (
        <span className="tile-runtime-line">
          {/* Leads the row: the same kind of thing as the mode chip beside it - what this
              session may do right now, changeable from here. */}
          {pauseControls.has("chip") && <PauseRunChip session={session} />}
          <RuntimeMetaRow meta={session.meta} session={session} omit={omitRuntime} />
          {shown("effort") && <EffortPicker session={session} />}
          {/* On this row rather than in `.tile-foot`: a
              tile's foot is branch-and-timestamp, while mode is the same kind of thing as
              the effort chip beside it - what this session is allowed to do right now, and
              changeable from here. This is the shared picker the Board tile and Console detail
              mount, so the two cannot drift on what a mode is called or how it is driven; it draws
              nothing for a harness with no permission modes, and degrades to a read-only
              chip when there is no pane to drive its native control. */}
          {shown("mode") && <ModePicker session={session} />}
          {shown("cost") && <CostChip cost={session.cost} />}
        </span>
      )}

      {/* A launch that failed after this session was created: the session stays, and this is
          the one place its card can say why. Draws nothing for every other session. */}
      <LaunchFailureNotice sessionId={session.id} />

      {!stalled && foot && (
        <span className="tile-foot">
          {/* The branch, with its fallback intact: a session with no branch prints where its
              NAME came from instead, so hiding "branch" hides the branch and does not empty
              the cell for a session that never had one. */}
          {shown("branch") && (
            <span className="tile-branch">{taskHasRepository(session.task ?? {}) ? workspaceBranch ?? session.nameSource : "no repository"}</span>
          )}
          {/* Which checkout this is - the one fact on this card that the console detail used
              to be the only place to read. The LEAF, not the path: a pool worktree path is
              sixty characters of bookkeeping, and this row is two cells sharing one line's
              width. The whole path is on hover, which is the same bargain every other
              shortened path in the app makes. */}
          {shown("worktree") && workspaceRoot && taskHasRepository(session.task ?? {}) && (
            <Tooltip label={workspaceRoot}>
              <span className="tile-worktree">{repoLeaf(workspaceRoot)}</span>
            </Tooltip>
          )}
          {/* Remote Control, beside the branch (picked mock-up view 5): nothing while it is off. */}
          <RemoteControlTileMark session={session} />
          {shown("lastSeen") && (
            <span className="tile-seen">
              {session.lastActivity ? relativeTime(session.lastActivity) : uptime(session.startedAt)}
            </span>
          )}
        </span>
      )}
    </div>
  );
}

/**
 * One of the tile's ask flags. With `onOpenAsks` it is a button that opens what the session is
 * asking; it stops the click there, as the PR flag does, so the tile behind it does not also open
 * the session. Without it, the same flag as a plain label.
 */
function AskTileFlag({
  className,
  label,
  onOpenAsks,
}: {
  className: string;
  label: string;
  onOpenAsks: (() => void) | undefined;
}): React.JSX.Element {
  if (!onOpenAsks) return <span className={`tile-flag ${className}`}>{label}</span>;
  return (
    <Tooltip label="Answer what this session is asking">
      <button
        type="button"
        className={`tile-flag tile-flag-link tile-flag-button ${className}`}
        onClick={(e) => {
          e.stopPropagation();
          onOpenAsks();
        }}
      >
        {label}
      </button>
    </Tooltip>
  );
}
