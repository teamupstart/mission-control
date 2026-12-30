import { useRef } from "react";
import { ChevronLeft, X } from "lucide-react";
import {
  SESSION_RAIL_MIN_DETAIL_WIDTH,
  SESSION_RAIL_WIDTH_MAX,
  SESSION_RAIL_WIDTH_MIN,
} from "@shared/protocol.ts";
import { useTourTargetRef } from "../../tour/target-context.tsx";
import { Icon } from "../Icon.tsx";
import {
  WorkStreamDiamond,
  WorkStreamRing,
  workStreamAccentStyle,
} from "../work-streams/palette.tsx";
import { taskMatchesWorkStreamFilter } from "../../lib/work-streams-catalogue.ts";
import { WORK_STREAM_DEFAULT_FILTER } from "../../lib/work-streams-catalogue.ts";
import type { Session } from "@shared/types.ts";
import { pipelineRunKeyOf } from "@shared/pipeline.ts";
import { provisioningTasks } from "@shared/session.ts";
import { FailedLaunchList, fleetFailureGroups } from "../LaunchFailures.tsx";
import { latestLaunchFailure } from "@shared/launch-failure.ts";
import {
  clusterFallbackLabel,
  BLOCKED_LABEL,
  fleetRailSections,
  fleetRows,
  idleHeadCounts,
  orderSessions,
  repoSessionTotals,
  type FleetBlock,
  type FleetToneGroup,
  stalledInOrder,
} from "../../lib/fleet-order.ts";
import { NO_STALLED_SESSIONS, stalledCardProps } from "../../lib/stalled.ts";
import { BlockedRailHead } from "../BlockedGroup.tsx";
import { heldSessionIds, newestSessionRun } from "../../lib/held.ts";
import { NO_AWAITING_SESSIONS } from "../../lib/awaiting.ts";
import { pinnedResidentSessions } from "../../residents/marker.ts";
import { repoColor } from "../../lib/repo-color.ts";
import { toggleRepoCollapsed, useRepoCollapsed } from "../../lib/repo-collapse.ts";
import { useUiConfig } from "../../lib/uiConfig.ts";
import { useSessionRailFolded, useSessionRailWidth } from "../../lib/session-rail.ts";
import { ResizablePaneDivider } from "../ResizablePaneDivider.tsx";
import { PendingList } from "../PendingDispatch.tsx";
import { ConsoleDetail } from "./ConsoleDetail.tsx";
import { RailRow } from "./RailRow.tsx";
import { ResidentVisitorCard } from "../../residents/ResidentVisitorCard.tsx";
import {
  blockedMembersIn,
  EnsembleRailGroup,
  FleetSectionHead,
  FoldedSessionRail,
  SessionRailFoldButton,
  PipelineClusterHead,
  RepoGroupHead,
} from "../session-bits.tsx";
import { Tooltip } from "../Tooltip.tsx";
import { LineStageDock, type LineDockProps } from "../LineStrip.tsx";
import {
  ensembleSummaryFor,
  pipelineCommissionForSession,
  type SessionViewProps,
} from "./types.ts";

/**
 * Split-pane master/detail: a dense rail of every session, one always-open detail
 * beside it.
 *
 * The detail is a bespoke, tabbed reading of the session (see ConsoleDetail), built from
 * the shared session leaf pieces (transcript, work queue, action bar, session-bits).
 *
 * Selection means the selected session IS the
 * mounted detail, and only a mounted ActionBar registers the handle the keyboard
 * shortcuts drive. Nothing selected means nothing to send into, so the pane says so
 * rather than silently swallowing a keystroke.
 */
export function ConsoleView(props: SessionViewProps & {
  onBackToBoard?: () => void;
  /**
   * The Line's drawer stages, handed in only while the Line is switched off. The Console has
   * no Backlog column and no other door to the drawers, so the rail carries them instead.
   * A Console-only prop rather than part of `SessionViewProps`: the Board's drill-in renders
   * this view too, and the Board was never cut off from its Backlog.
   */
  lineDock?: LineDockProps;
}): React.JSX.Element {
  const detailTourRef = useTourTargetRef<HTMLElement>("see-work:session-detail");
  // App's one detail lookup, which can name a resident the Drawer placement keeps out of
  // `sessions`: it opens here while no rail row names it.
  const active = props.detailSession !== undefined
    ? props.detailSession
    : props.sessions.find((s) => s.id === props.selectedId) ?? null;
  // The one fleet ordering, so the rail's rows come out in the order the arrow keys walk and
  // an ensemble's siblings sit together under one header. Empty groups are dropped here (and
  // only here - the contract is that `orderSessions` returns them all, because App's board
  // column arrays depend on the indices lining up whether or not a column is on screen).
  // `groupBoardByRepo` from the SAME store BoardView and App read it from. The console rail is
  // what the board's focused column morphs INTO, so a rail that grouped differently would read
  // as the fleet regrouping when only the layout moved - the same reason the free/held rule is
  // drawn by one shared component in both places.
  const { groupBoardByRepo, blockedPlacement } = useUiConfig();
  const order = orderSessions(
    props.sessions,
    heldSessionIds(props.workflowRunsBySession),
    groupBoardByRepo,
    props.pipelineCommissionById,
    props.pipelineRunByKey,
    pinnedResidentSessions(props.residentBySession),
    blockedPlacement,
    // App's one set, on App's one clock, so this draws the order the arrow keys walk.
    props.awaitingIds ?? NO_AWAITING_SESSIONS,
    props.stalledById ?? NO_STALLED_SESSIONS,
    props.workflowInboxLinks,
  );
  // The rows drawn under Idle's Stalled rule, which alone carry the stalled mark.
  const stalledHere = stalledInOrder(order.groups);
  const pending = provisioningTasks(props.tasks).filter((t) =>
    taskMatchesWorkStreamFilter(t, props.workStreams?.filter ?? "all", t.kind === "resident"),
  );
  // Every open failure: the rail has no Backlog column and its rows carry no notices, so a
  // returned or kept failure has nowhere else to be found here.
  const failed = fleetFailureGroups(props.tasks).filter((group) => {
    const latest = latestLaunchFailure(group);
    return taskMatchesWorkStreamFilter(
      latest,
      props.workStreams?.filter ?? "all",
      latest.kind === "resident",
    );
  });
  const starters = pending.length + failed.length;
  // Keep Working mounted for the first dispatch onto an otherwise quiet fleet because its
  // task-backed placeholders live inside that group.
  const sections = order.columns.flatMap(fleetRailSections).filter(
    (section) => section.kind === "blocked"
      || section.group.sessions.length > 0
      || (section.group.tone === "working" && starters > 0),
  );
  // One total per group, read by both rail states - the open rail's group head and the folded
  // strip's pill - so the two can never disagree about what a group holds. A placeholder is a
  // visible row and counts in Working; it is not a free or held agent, which is why the split
  // count below reads `sessions` instead.
  const groupTotal = (g: FleetToneGroup): number =>
    g.sessions.length + (g.tone === "working" ? starters : 0);
  const repoTotals = repoSessionTotals(order);
  // Which repository groups are folded, from the store `App` and the board read too. Shared
  // rather than per-layout: the board's focused column BECOMES this rail on drill-in, so two
  // fold states meant one repository could be open on one side of the morph and folded on the
  // other - and `App` needs the same set to keep the arrow keys off folded rows.
  const repoCollapsed = useRepoCollapsed();
  // The one rail fold and width, from the store the Board's drill-in and App's shortcut read too.
  const [railFolded, setRailFolded] = useSessionRailFolded();
  const [railWidth, setRailWidth] = useSessionRailWidth();
  const consoleRef = useRef<HTMLDivElement>(null);
  const railRef = useRef<HTMLElement>(null);

  // The zone only reads on screen once a session is open beside the rail; with an empty
  // pane there is no reader to hand focus to, so it always presents as the rail.
  const zone = active ? props.consoleZone : "rail";

  const railRow = (s: Session): React.JSX.Element => {
    const visitorMark = props.residentVisitors?.has(s.id) ? props.residentBySession?.get(s.id) : undefined;
    if (visitorMark) {
      return <ResidentVisitorCard
        key={s.id}
        session={s}
        mark={visitorMark}
        variant="rail"
        selected={s.id === props.selectedId}
        registerEl={props.registerEl}
        onOpen={(id) => props.onOpenResident?.(id)}
      />;
    }
    const commission = pipelineCommissionForSession(props, s);
    const commissionRun = commission?.linkedRun
      ? (props.pipelineRunByKey?.get(pipelineRunKeyOf(commission.linkedRun)) ?? null)
      : null;
    return <RailRow
      key={s.id}
      session={s}
      callSignElement={props.cardCallSignElementBySession?.get(s.id)}
      // The rail's own ⌘-number slot, from App's one assignment over the fleet's ordered
      // columns - the same map the Board card reads. Undefined until App hands one down and
      // absent for a row past the twelfth, which `RailRow` draws as no keycap at all.
      shortcutChord={props.cardShortcutBySession?.get(s.id) ?? null}
      selected={s.id === props.selectedId}
      onSelect={() => props.onSelect(s.id)}
      registerEl={props.registerEl}
      workflowRuns={props.workflowRunsBySession?.get(s.id) ?? null}
      workflowBinding={props.workflowBindingBySession?.get(s.id) ?? null}
      workflowRun={newestSessionRun(props.workflowRunsBySession?.get(s.id))}
      onOpenWorkflowRun={props.onOpenWorkflowRun}
      onOpenSchedule={props.onOpenSchedule}
      scheduleNameById={props.scheduleNameById}
      onOpenEnsemble={props.onOpenEnsemble}
      ensembleSummary={ensembleSummaryFor(props, s)}
      onOpenPipelineRun={props.onOpenPipelineRun}
      pipelineRunObserved={Boolean(
        s.task?.pipelineRun && props.pipelineRunByKey?.has(pipelineRunKeyOf(s.task.pipelineRun)),
      )}
      pipelineCommission={commission}
      pipelineCommissionRun={commissionRun}
      onOpenPipelineCommission={props.onOpenPipelineCommission}
      resident={props.residentBySession?.get(s.id) ?? null}
      workStreamMoveEnabled={Boolean(props.workStreams)}
      {...stalledCardProps(props, stalledHere, s.id)}
    />
  };

  /**
   * One rail row that is not a section rule: a loose session, or a run's framed siblings.
   *
   * Extracted so the repository group below renders its contents with the SAME spelling the
   * top level uses. A repository frame containing a second copy of this JSX is a fork waiting
   * to drift - the run frame inside a repository has to be the same frame as one sitting loose
   * beside it, or a pipeline that moved into a grouped column would quietly lose its head.
   */
  const renderBlock = (block: FleetBlock): React.JSX.Element =>
    block.kind === "session" ? (
      railRow(block.session)
    ) : (
      // `block.key`, not the runId: a run split across the free/held boundary frames once per
      // side, and two frames keyed by one run collide.
      <div className="rail-cluster" key={block.key}>
        {block.cluster === "pipeline" ? (
          <PipelineClusterHead
            run={props.pipelineRunByKey?.get(block.runId) ?? null}
            slug={block.sessions[0]!.pipeline!.slug}
            variant="rail"
            onOpen={() => props.onOpenPipelineRun?.(block.sessions[0]!.pipeline!)}
          />
        ) : (
          <EnsembleRailGroup
            summary={props.ensembleSummaryByRun?.get(block.runId) ?? null}
            fallbackLabel={clusterFallbackLabel(block.sessions[0]!)}
            blockedHere={blockedMembersIn(block.sessions)}
            onOpen={() => props.onOpenEnsemble?.(block.runId)}
          />
        )}
        {block.sessions.map(railRow)}
      </div>
    );

  const toneSection = (g: FleetToneGroup): React.JSX.Element => {
    const head = idleHeadCounts(g);
    return (
    <div key={g.tone}>
      <div className={`rail-group tone-${g.tone}`}>
        {g.label}
        {/* The same split the board head draws, in the rail's register: "idle 5" over
            three held agents reads as five free ones, and the rail is the surface a
            dispatch glance actually scans. One number when the group is one kind of
            thing, two when it is not; the free side drops at zero exactly as the
            board's pill and `fleetRows`' free rule do. */}
        {/* A placeholder is a visible row and counts in unsplit Working. It is not a
            free or held agent because the session does not exist yet. */}
        {/* Awaiting agents lead the split, as their section leads the group below it. */}
        {head.awaiting > 0 && (
          <Tooltip label="Idle on purpose until a background process they started reports back">
            <span className="rail-group-n rail-group-split">
              <span className="n-awaiting">{head.awaiting} awaiting</span>
            </span>
          </Tooltip>
        )}
        {head.free === null ? (
          <span className="rail-group-n">
            {groupTotal(g)}
          </span>
        ) : (
          <span className="rail-group-n rail-group-split">
            {head.free! > 0 && (
              <Tooltip label={`${head.free} of ${g.sessions.length} idle agents can take work`}>
                <span className="n-free">{head.free} free</span>
              </Tooltip>
            )}
            {head.stalled !== null && (
              <Tooltip label="Went quiet with work still open - each card says what is open and what would move it">
                <span className="n-stalled">{head.stalled} stalled</span>
              </Tooltip>
            )}
            {/* Split by a wait alone, with nothing held, there is no held side. */}
            {head.held !== null && (
              <Tooltip label="Held by a workflow run that is still open - the run owns the next turn">
                <span className="n-held">{head.held} held</span>
              </Tooltip>
            )}
          </span>
        )}
      </div>
      {/* Not interactive and not part of session navigation: arrow keys continue to
          walk only real session ids while the placeholder occupies the right place. */}
      {g.tone === "working" && <PendingList tasks={pending} variant="rail" />}
      {g.tone === "working" && <FailedLaunchList groups={failed} variant="rail" />}
      {/* Sibling members of one run sit under a header row of their own, inside the
          tone section they belong to. The header is NOT a session row: rail navigation
          walks session ids, so an arrow key steps over it (`layoutNav.ts`). */}
      {/* The same free/held rule the board draws. `orderSessions` sorts held sessions
          last within `idle` for every layout, so without this the rail would reorder
          with nothing on screen saying why. */}
      {fleetRows(g).map((row, at) =>
        row.kind === "section" ? (
          <FleetSectionHead
            key={`section-${row.section}-${at}`}
            kind={row.section}
            count={row.count}
          />
        ) : row.kind === "repo" ? (
          // A repository group, one level above the run frames inside it. `row.key`
          // rather than the root, for the reason the cluster below gives: a repository is
          // grouped once per tone section and once per side of the free/held boundary.
          <div
            className="rail-cluster rail-repo"
            style={{ "--repo-c": repoColor(row.repoRoot) } as React.CSSProperties}
            key={row.key}
          >
            <RepoGroupHead
              repoRoot={row.repoRoot}
              here={row.blocks.reduce(
                (n, b) => n + (b.kind === "session" ? 1 : b.sessions.length),
                0,
              )}
              total={repoTotals.get(row.repoRoot) ?? 0}
              variant="rail"
              expanded={!repoCollapsed.has(row.key)}
              onToggle={() => toggleRepoCollapsed(row.key)}
            />
            {!repoCollapsed.has(row.key) && row.blocks.map(renderBlock)}
          </div>
        ) : (
          renderBlock(row)
        ),
      )}
    </div>
  );
  };

  const ws = props.workStreams;
  const wsFiltered = Boolean(ws && ws.filter !== "all");
  const wsName =
    ws?.filter === WORK_STREAM_DEFAULT_FILTER
      ? "Default"
      : (ws?.stream?.name ?? "Work stream");
  const wsColor = ws?.stream?.color ?? null;
  const foldedWsMark =
    ws?.filter === WORK_STREAM_DEFAULT_FILTER
      ? ("default" as const)
      : ws?.stream
        ? { name: ws.stream.name, color: ws.stream.color }
        : null;

  const savedWidthStyle = !railFolded && railWidth !== null
    ? ({ "--session-rail-saved-width": `${railWidth}px` } as React.CSSProperties)
    : undefined;

  return (
    <div
      ref={consoleRef}
      className="console"
      data-zone={zone}
      data-rail={railFolded ? "folded" : undefined}
      style={savedWidthStyle}
    >
      <nav
        ref={railRef}
        className={`console-rail${railFolded ? " is-folded" : ""}`}
        aria-label="Sessions"
        onFocusCapture={() => props.onConsoleZoneChange("rail")}
      >
        {railFolded ? (
          <>
            <FoldedSessionRail
              label="All sessions"
              workStream={foldedWsMark}
              groups={sections.map((section) => section.kind === "blocked"
                ? { tone: "blocked", label: BLOCKED_LABEL, count: section.sessions.length }
                : { tone: section.group.tone, label: section.group.label, count: groupTotal(section.group) })}
              onUnfold={() => setRailFolded(false)}
            />
            {/* At the strip's foot, outside its button: the strip is one control that
                unfolds, and a button inside a button is not a thing a browser keeps. */}
            {props.lineDock && <LineStageDock {...props.lineDock} orientation="column" />}
          </>
        ) : (
          <>
            {/* The head stays put while the rows scroll under it, so the fold control - and on
                the Board drill-in the way back - is never scrolled out of reach. */}
            <header className="board-col-head console-rail-head">
              {props.onBackToBoard && (
                <Tooltip
                  label={
                    wsFiltered
                      ? `Back to the board (${wsName}) (Esc)`
                      : "Back to the board (Esc)"
                  }
                >
                  <button
                    type="button"
                    className={`board-back${wsFiltered ? " has-stream" : ""}`}
                    aria-label={
                      wsFiltered
                        ? `Back to the board (${wsName})`
                        : "Back to the board"
                    }
                    style={wsColor ? workStreamAccentStyle(wsColor) : undefined}
                    onClick={props.onBackToBoard}
                  >
                    <Icon icon={ChevronLeft} size="sm" />
                    {wsFiltered && (
                      <>
                        {wsColor ? (
                          <span className="ws-dot" aria-hidden="true" />
                        ) : (
                          <WorkStreamRing size={7} />
                        )}
                        <span className="board-back-stream">{wsName}</span>
                      </>
                    )}
                  </button>
                </Tooltip>
              )}
              <h2>All sessions</h2>
              <SessionRailFoldButton onFold={() => setRailFolded(true)} />
            </header>
            {wsFiltered && ws && (
              <div
                className="fc-bar"
                role="region"
                aria-label="Filtered work stream"
                style={wsColor ? workStreamAccentStyle(wsColor) : undefined}
              >
                <span className="fc-bar-mark">
                  {wsColor ? (
                    <WorkStreamDiamond color={wsColor} size={7} />
                  ) : (
                    <WorkStreamRing size={7} />
                  )}
                </span>
                <span className="fc-bar-name">{wsName}</span>
                <span className="fc-bar-count">{props.sessions.length}</span>
                <Tooltip label="Clear stream filter">
                  <button
                    type="button"
                    className="fc-bar-clear"
                    aria-label="Clear stream filter"
                    onClick={ws.onClearFilter}
                  >
                    <Icon icon={X} size="xs" />
                  </button>
                </Tooltip>
              </div>
            )}
            {/* Under the head and outside the scroller, for the head's own reason: the way to
                the queue is never scrolled out of reach. */}
            {props.lineDock && <LineStageDock {...props.lineDock} />}
            <div className="console-rail-rows">
              {sections.map((section) => section.kind === "blocked" ? (
                <div key="blocked">
                  <BlockedRailHead sessions={section.sessions} />
                  {section.sessions.map(railRow)}
                </div>
              ) : toneSection(section.group))}
            </div>
          </>
        )}
      </nav>

      {!railFolded && (
        <ResizablePaneDivider
          containerRef={consoleRef}
          leadingPaneRef={railRef}
          className="session-rail-divider"
          label="Resize session rail"
          sizeProperty="--session-rail-width"
          minLeadingSize={SESSION_RAIL_WIDTH_MIN}
          maxLeadingSize={SESSION_RAIL_WIDTH_MAX}
          minTrailingSize={SESSION_RAIL_MIN_DETAIL_WIDTH}
          overlay
          value={railWidth}
          onCommit={setRailWidth}
        />
      )}

      <section
        ref={active && props.onBackToBoard ? detailTourRef : undefined}
        aria-label={active && props.onBackToBoard ? "Session detail workspace" : undefined}
        className="console-detail"
        onFocusCapture={() => props.onConsoleZoneChange("detail")}
      >
        {active ? (
          // Keyed by id so switching sessions remounts: the tab resets to the
          // conversation and the transcript starts clean, instead of showing the
          // previous session's selected tab.
          <ConsoleDetail
            key={active.id}
            view={props}
            session={active}
            {...stalledCardProps(props, stalledHere, active.id)}
            // A folded rail has no head, so the Board drill-in's way back moves to the detail
            // head. Undefined in the Console layout, which has no board to go back to.
            onBack={railFolded ? props.onBackToBoard : undefined}
          />
        ) : (
          <div className="console-empty">
            <p className="empty-title">No session selected</p>
            <p className="empty-sub">
              Pick one from the list, or press an arrow key. Its conversation, work queue and
              controls open here.
            </p>
          </div>
        )}
      </section>
    </div>
  );
}
