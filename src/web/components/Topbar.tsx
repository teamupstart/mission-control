import { FOCUSED_INBOX_FLAG_ID } from "@shared/feature-flag-registry.ts";
import { VoiceIndicator } from "./VoiceIndicators.tsx";
import type { Ref, RefObject } from "react";
import {
  Clock,
  Compass,
  LayoutGrid,
  Library,
  MessageSquare,
  Play,
  Plus,
  Puzzle,
  Search,
  Settings,
  Sparkles,
  X,
  type LucideIcon,
} from "lucide-react";
import { useFeatureFlag } from "../useFeatureFlag.ts";
import { Icon } from "./Icon.tsx";

import { FleetPauseControl } from "./FleetPauseControl.tsx";
import type { AwayConfig } from "@shared/protocol.ts";
import type { AwayBufferSummary } from "@shared/away-buffer.ts";
import type { FleetCost, KeepAwakeStatus, Session } from "@shared/types.ts";
import { workflowActivityTip, type WorkflowActivityTotals } from "@shared/workflow-activity.ts";
import type { AlertSettings } from "../lib/alertSettings.ts";
import { formatChord, useKeybindingHints, useKeybindings } from "../lib/keybindings.ts";
import type { Tone } from "../lib/format.ts";
import type { SettingsDotTone } from "../lib/settings-dots.ts";
import {
  isTopbarItemCompact,
  isTopbarItemShown,
  PAGE_SEGMENTS,
  type PageSegmentId,
  type TopbarLayout,
} from "../lib/topbar-items.ts";
import type { ForemanState } from "../useForeman.ts";
import { AlertBar } from "./AlertBar.tsx";
import { ForemanBar } from "./ForemanBar.tsx";
import { ResidentsDock, type ResidentsDockProps } from "../residents/ResidentsDock.tsx";
import { KeepAwakeControl } from "./KeepAwakeControl.tsx";
import { LostTasksControl } from "./LostTasksControl.tsx";
import { Keycap } from "./Keycap.tsx";
import { SpendChip } from "./SpendChip.tsx";
import { Tooltip } from "./Tooltip.tsx";
import { InboxMark } from "./InboxMark.tsx";
import type { InboxMarkFigures } from "../lib/inbox-title-bar.ts";

/**
 * The topbar, as one component with everything it draws handed in.
 *
 * Lifted out of `App` so the Display category's Top bar panel can mount the REAL bar against
 * a fixture, the way the Board card panel mounts the real `SessionTile` - a drawing of the bar
 * would be a second source of truth for the thing being configured, and it would drift on the
 * first change to it. `App` still owns every piece of state below; this file owns markup.
 *
 * `layout` is the operator's Top bar preference (`lib/topbar-items.ts`). An optional item it
 * hides is not rendered at all, so it costs no width and the ladder never has to shed it. A
 * control it minimizes carries `.tb-compact`, which draws it the way ladder rungs 1 and 4 do
 * at every width; the ladder still applies on top of that as the window narrows.
 *
 * `preview` renders a `<div>` rather than the page's `<header>` landmark, because the preview
 * is a picture of the bar inside Settings rather than a second banner on the page.
 */
export interface TopbarProps {
  layout: TopbarLayout;
  preview?: boolean;
  barRef?: Ref<HTMLElement>;
  page: string;
  onNavigatePage: (page: PageSegmentId) => void;
  filter: string;
  onFilterChange: (value: string) => void;
  filterRef?: RefObject<HTMLInputElement | null>;
  connected: boolean;
  keepAwake: KeepAwakeStatus | null;
  sessions: number;
  attention: number;
  working: number;
  /**
   * What is at work in workflows, over every run. Absent while the `top-bar-workflows` preview is
   * off. Its figure counts runs, so a session at work under a running workflow adds one here and
   * one to `working`.
   */
  workflows?: WorkflowActivityTotals;
  onOpenWorkflows?: () => void;
  inbox: number;
  /**
   * Questions the operator chose "Remind me later" on that have not come back yet. Counted
   * apart from `inbox`, which is what is waiting on them NOW, and opening the same inbox, whose
   * Snoozed section lists them. Optional so a caller without the feature draws no segment.
   */
  snoozed?: number;
  /**
   * Agent reports waiting to be read. Counted apart from `inbox`, because a
   * report asks to be read rather than answered, and opening the same inbox, whose Reports
   * section lists them. Optional so a caller without the feature draws no segment.
   */
  toRead?: number;
  /** Content-free Reply delivery failures waiting in the inbox under Focused Inbox. */
  replyFailures?: number;
  onOpenInbox: () => void;
  /**
   * The attention inbox cannot be shown yet: the dashboard's read of the operator's dismissals
   * has failed and is being retried. `inbox` is then 0 by design, because unknown dismissals are
   * not "nothing dismissed", so this is what keeps the pulse from implying all clear.
   */
  inboxUnavailable?: boolean;
  /**
   * The `inbox-title-bar` flag's Inbox mark. Present only while the flag is on: the mark is
   * then the bar's last control, and the pulse drops its `to answer`, `snoozed`, `to read` and
   * `inbox unavailable` segments, whose figures and held state the mark carries. Absent, the bar
   * is exactly what it was.
   */
  inboxMark?: {
    figures: InboxMarkFigures;
    /** The dismissals cannot be read, so the inbox is held: the ring draws a dashed track. */
    held: boolean;
    /** Undismissed Reply delivery failure notices under Focused Inbox. */
    replyFailures?: number;
  };
  /**
   * The `need you` segment's tooltip under the preview, which says what it counts and why a
   * Needs you session adds nothing to the badge. Absent, the segment keeps today's wording.
   */
  needYouTip?: string;
  /**
   * Open launch failures, counted by group - the failed tiles and notices waiting on the
   * operator. Optional so the Display preview, which has no fleet behind it, draws none.
   */
  didNotStart?: number;
  onShowDidNotStart?: () => void;
  /** The `inbox-launch-failures` flag: the figure opens the inbox on the newest failure. */
  didNotStartOpensInbox?: boolean;
  /**
   * Running tasks with no agent session attached - nothing will finish them, so they wait on
   * the operator to cancel them from Sitrep. Optional for the same reason as `didNotStart`.
   */
  lostTasks?: number;
  onOpenLostTasks?: () => void;
  fleetActionError?: string | null;
  fleetCost: FleetCost | null;
  selectedUsage?: Pick<Session, "agent" | "cost"> | null;
  costView: "usd" | "plan";
  onOpenCostSettings: () => void;
  onOpenCostDashboard?: () => void;
  scheduleAttentionCount: number;
  onOpenMissions: () => void;
  foreman: ForemanState;
  foremanOpenRequest?: number;
  onOpenModels: () => void;
  onOpenForemanSettings: () => void;
  /**
   * The Residents dock's data and destinations, beside Foreman. Optional so the Display
   * preview, which has no fleet behind it, still draws the button with nothing live.
   */
  residents?: Omit<ResidentsDockProps, "compact">;
  onOpenDispatch: () => void;
  dispatchRef?: Ref<HTMLButtonElement>;
  onOpenFeedback: () => void;
  /**
   * Opens `#/achievements`. Present only while achievements are available - the `achievements`
   * preview flag is on and Settings > Achievements has not turned them off - so an absent
   * handler draws no ✦ glyph, whatever the operator's Top bar choice says.
   */
  onOpenAchievements?: () => void;
  /** The last page segment. Absent unless a plugin adds a page: then that page, or the list of them. */
  plugins?: { label: string; hint: string; onOpen: () => void };
  gearDot: SettingsDotTone | null;
  gearPhrase: string | null;
  onGear: () => void;
  gearRef?: Ref<HTMLButtonElement>;
  alertSettings: AlertSettings;
  updateAlerts: (patch: Partial<AlertSettings>) => void;
  away: AwayConfig | null;
  setAway: (patch: Partial<AwayConfig>) => Promise<void>;
  buffered: AwayBufferSummary | null;
}

/** One Lucide icon per page segment, keyed exhaustively on PageSegmentId (src/shared/ stays icon-free). */
export const PAGE_SEGMENT_ICONS: Record<PageSegmentId, LucideIcon> = {
  fleet: LayoutGrid,
  library: Library,
  runs: Play,
  scouts: Compass,
};

/** The dock as the Display preview draws it: the real button, with nothing live behind it. */
const PREVIEW_RESIDENTS_DOCK: Omit<ResidentsDockProps, "compact"> = {
  runs: [],
  profiles: [],
  sessions: [],
  onOpenSession: () => {},
  onOpenLaunch: () => {},
  onManage: () => {},
};

export function Topbar(props: TopbarProps): React.JSX.Element {
  const { layout, page, filter, onFilterChange, filterRef } = props;
  const { bindings } = useKeybindings();
  const [keybindingHints] = useKeybindingHints();
  const compact = (id: Parameters<typeof isTopbarItemCompact>[1]): string =>
    isTopbarItemCompact(layout, id) ? " tb-compact" : "";

  const body = (
    <>
      <div className="brand">
        <img className="brand-mark" src="/favicon.svg" alt="" width={20} height={20} />
        <h1>Mission Control</h1>
      </div>
      {/* The three primary pages as one control: sessions, reusable authoring, and run
          history. Each segment has its own direct chord, so its label and keycap keep
          the same meaning from every page. `aria-current` rather than `aria-pressed`:
          these are navigation, and only one of them is where you are. */}
      <nav className="page-seg" aria-label="Pages">
        {PAGE_SEGMENTS.map(({ id, action, label, hint }) => {
          const current = page === id;
          const chord = formatChord(bindings[action]);
          return (
            <Tooltip
              key={id}
              label={chord ? `${hint} (${chord})` : hint}
            >
              <button
                className={`page-seg-btn${current ? " is-current" : ""}${compact(id)}`}
                {...(current ? { "aria-current": "page" as const } : {})}
                onClick={() => props.onNavigatePage(id)}
              >
                <Icon icon={PAGE_SEGMENT_ICONS[id]} size="sm" />
                <span className="tb-label">{label}</span>
                <Keycap action={action} />
              </button>
            </Tooltip>
          );
        })}
        {props.plugins && (
          <Tooltip label={props.plugins.hint}>
            <button
              className={`page-seg-btn page-seg-plugins${page === "plugins" ? " is-current" : ""}${compact("plugins")}`}
              {...(page === "plugins" ? { "aria-current": "page" as const } : {})}
              onClick={props.plugins.onOpen}
            >
              <Icon icon={Puzzle} size="sm" />
              <span className="tb-label">{props.plugins.label}</span>
            </button>
          </Tooltip>
        )}
      </nav>
      {/* A <label>, not a <div>: at narrow widths the input collapses to zero and the
          box is just its search icon, so the click that opens it lands on the glyph rather
          than on the field. An implicit label makes that click focus the input, which is
          what makes the collapse a control instead of a dead icon. */}
      {isTopbarItemShown(layout, "search") && (
        <label className="filter-box">
          <span className="filter-icon" aria-hidden="true">
            <Icon icon={Search} size="sm" />
          </span>
          <input
            ref={filterRef}
            className="filter-input"
            type="text"
            placeholder={`Filter (${formatChord(bindings.filter)})`}
            aria-label={page === "library"
              ? "Filter Library cards"
              : "Filter sessions and resident cards"}
            value={filter}
            onChange={(e) => onFilterChange(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.stopPropagation();
                if (filter) onFilterChange("");
                else e.currentTarget.blur();
              }
            }}
          />
          {filter && (
            <Tooltip label="Clear the filter">
              <button
                className="filter-clear"
                aria-label="Clear filter"
                onClick={() => {
                  onFilterChange("");
                  filterRef?.current?.focus();
                }}
              >
                <Icon icon={X} size="xs" />
              </button>
            </Tooltip>
          )}
        </label>
      )}
      <FleetPulse
        connected={props.connected}
        keepAwake={props.keepAwake}
        sessions={isTopbarItemShown(layout, "sessions") ? props.sessions : null}
        attention={isTopbarItemShown(layout, "needYou") ? props.attention : 0}
        working={isTopbarItemShown(layout, "working") ? props.working : 0}
        workflows={isTopbarItemShown(layout, "workflows") ? props.workflows ?? null : null}
        onOpenWorkflows={props.onOpenWorkflows ?? (() => {})}
        // Under the preview the Inbox mark carries these, so the pulse draws none of them.
        inbox={props.inboxMark ? 0 : props.inbox}
        snoozed={props.inboxMark ? 0 : props.snoozed ?? 0}
        toRead={props.inboxMark ? 0 : props.toRead ?? 0}
        replyFailures={props.inboxMark ? 0 : props.replyFailures ?? 0}
        inboxUnavailable={props.inboxMark ? false : props.inboxUnavailable ?? false}
        {...(props.needYouTip !== undefined ? { needYouTip: props.needYouTip } : {})}
        onOpenInbox={props.onOpenInbox}
        didNotStart={props.didNotStart ?? 0}
        onShowDidNotStart={props.onShowDidNotStart ?? (() => {})}
        didNotStartOpensInbox={props.didNotStartOpensInbox ?? false}
        lostTasks={props.lostTasks ?? 0}
        onOpenLostTasks={props.onOpenLostTasks ?? (() => {})}
      />
      {props.fleetActionError && (
        <span className="launch-flash is-error" role="status">
          {props.fleetActionError}
        </span>
      )}
      {/* A READOUT, so it sits with the pulse rather than inside the action cluster
          below - which is three ranked groups of CONTROLS, and a figure dropped into
          them would break the rank it teaches. The bar's whole right-hand side is
          this phase's; the page segment arriving on the left is another's. */}
      {isTopbarItemShown(layout, "cost") && (
        <SpendChip
          fleet={props.fleetCost}
          selectedUsage={props.selectedUsage}
          view={props.costView}
          onOpenCostSettings={props.onOpenCostSettings}
          onOpenCostDashboard={props.onOpenCostDashboard}
        />
      )}
      {/* Twelve peers at one weight is what made this bar unreadable, so the
          cluster is THREE groups with a rank, not one rhythm: destinations you
          navigate to, the two controls that act on the fleet (Foreman's posture and
          the primary Dispatch), and the glyph tools. The groups sit at 16px from each
          other and 8px within, which is what lets the eye find four things instead of
          counting twelve. `live` is no longer stranded past the end of it - it moved
          into the pulse, where the rest of the status lives.

          Each degradable label is a `.tb-label`: at narrow container widths it goes
          visually-hidden rather than `display: none`, so the button keeps its
          accessible name and only its glyph is drawn. Dispatch has no `.tb-label` -
          the one control you would hunt for keeps its word at every width. */}
      <div className="topbar-actions">
        <div className="tb-group">
          <Tooltip label="Recurring missions - schedule tasks on a cadence, preview, and audit run history">
            <button
              className={`ghost-btn missions-btn${compact("missions")}`}
              onClick={props.onOpenMissions}
              aria-label={
                props.scheduleAttentionCount > 0
                  ? `Recurring missions - ${props.scheduleAttentionCount} need attention`
                  : "Recurring missions"
              }
            >
              <Icon icon={Clock} size="sm" />
              <span className="tb-label">Missions</span>
              {props.scheduleAttentionCount > 0 && (
                <span className="ghost-badge">{props.scheduleAttentionCount}</span>
              )}
            </button>
          </Tooltip>
        </div>
        <div className="tb-group">
          {/* First among the controls that act on the whole fleet, and glyph-only so it costs
              the bar its glyph at every width. Hidden with the rest of the optional items. */}
          {isTopbarItemShown(layout, "pauseAll") && <FleetPauseControl />}
          <ForemanBar
            state={props.foreman}
            compact={isTopbarItemCompact(layout, "foreman")}
            {...(props.foremanOpenRequest !== undefined ? { openRequest: props.foremanOpenRequest } : {})}
            onOpenModels={props.onOpenModels}
            onOpenSettings={props.onOpenForemanSettings}
          />
          {/* Beside Foreman, inside the group of controls that act on the fleet: a resident
              is an agent you keep running, and the dock is where you reach one. */}
          <ResidentsDock
            {...(props.residents ?? PREVIEW_RESIDENTS_DOCK)}
            compact={isTopbarItemCompact(layout, "residents")}
          />
          <Tooltip label={`Dispatch a new agent (${formatChord(bindings.dispatch)})`}>
            <button className="dispatch-btn" onClick={props.onOpenDispatch} ref={props.dispatchRef}>
              {/* The keycap REPLACES the decorative glyph rather than sitting beside
                  it: the default chord is "+", so drawing both put a ＋ on each end of
                  one word and read as a rendering fault. Any other chord takes the
                  same slot, which is the one place on this button an operator is
                  already looking. */}
              {keybindingHints ? <Keycap action="dispatch" /> : <Icon icon={Plus} size="sm" />}
              Dispatch
            </button>
          </Tooltip>
        </div>
        <div className="tb-group tb-tools">
          {/* Glyph-only, like its two peers, and so it adds the same ~30px at every rung
              rather than a word that has to be shed. The accessible name is the same
              phrase the palette row uses, at every width, because this button is the
              one an unhappy person hunts for and it must not go quiet. */}
          {isTopbarItemShown(layout, "feedback") && (
            <Tooltip label="Report product feedback - file a public GitHub issue about Mission Control">
              <button
                className="ghost-btn glyph-btn feedback-btn"
                onClick={props.onOpenFeedback}
                aria-label="Report product feedback"
              >
                <Icon icon={MessageSquare} size="md" />
              </button>
            </Tooltip>
          )}
          {/* Before the gear, carrying no level, count or dot: the level never rides persistent
              chrome. Tinted like the gear while its page is open. */}
          {props.onOpenAchievements && isTopbarItemShown(layout, "achievements") && (
            <Tooltip label="Achievements">
              <button
                className={`ghost-btn glyph-btn achievements-btn${page === "achievements" ? " is-active" : ""}`}
                onClick={props.onOpenAchievements}
                aria-label="Achievements"
                {...(page === "achievements" ? { "aria-current": "page" as const } : {})}
              >
                <Icon icon={Sparkles} size="md" />
              </button>
            </Tooltip>
          )}
          <Tooltip
            label={
              page === "settings"
                ? "Return to the fleet of running sessions"
                : props.gearPhrase
                  ? `Settings (⌘,) - ${props.gearPhrase}`
                  : "Settings (⌘,)"
            }
          >
            <button
              ref={props.gearRef}
              className={`ghost-btn glyph-btn gear-btn${page === "settings" ? " is-active" : ""}`}
              onClick={props.onGear}
              // The label changes with what the click will do, the way the Workflows
              // button's does. No `aria-pressed` beside it: a toggle button that
              // renames itself and reports a pressed state announces the same fact
              // twice, and the second telling contradicts the first ("Return to Fleet,
              // pressed"). The worst-status phrase rides the label so the dot's meaning
              // is not carried by colour alone.
              aria-label={
                page === "settings"
                  ? "Return to Fleet"
                  : props.gearPhrase
                    ? `Settings - ${props.gearPhrase}`
                    : "Settings"
              }
            >
              <Icon icon={Settings} size="md" />
              {/* The gear inherits the worst rail dot, so a subsystem needing attention
                  is visible without opening Settings. Purely visual - the phrase above
                  carries it to assistive tech. */}
              {props.gearDot && <span className={`gear-dot settings-dot-${props.gearDot}`} aria-hidden />}
            </button>
          </Tooltip>
          {isTopbarItemShown(layout, "alerts") && (
            <AlertBar
              settings={props.alertSettings}
              update={props.updateAlerts}
              away={props.away}
              setAway={props.setAway}
              buffered={props.buffered}
            />
          )}
        </div>
        {/* The bar's last control, after the tools group, so it anchors the right edge. */}
        {props.inboxMark && (
          <InboxMark
            figures={props.inboxMark.figures}
            held={props.inboxMark.held}
            replyFailures={props.inboxMark.replyFailures ?? 0}
            chord={formatChord(bindings.inbox)}
            onOpen={props.onOpenInbox}
          />
        )}
      </div>
    </>
  );

  return props.preview ? (
    <div className="topbar topbar-preview">{body}</div>
  ) : (
    <header className="topbar" ref={props.barRef}>
      {body}
    </header>
  );
}

/**
 * One segment of the fleet pulse: a tone dot, a figure, and a word.
 *
 * The word is a `.tb-label`, so the narrow ladder can take it away and leave a dot and a
 * number - which is why every segment carries a Tooltip whether or not it is clickable.
 * Tooltip always renders its label into a hidden `aria-describedby` node, so the meaning
 * survives the collapse for a screen reader as well as for a pointer.
 */
function PulseStat({
  n,
  label,
  tip,
  tone,
  onClick,
}: {
  /** Omitted for a segment that states a condition rather than a count. */
  n?: number;
  label: string;
  tip: string;
  /** A session tone, or `failed` for work that never started, or `workflows` for runs at work. */
  tone?: Tone | "failed" | "workflows";
  onClick?: () => void;
}): React.JSX.Element {
  const cls = `pulse-seg${tone ? ` pulse-${tone}` : ""}`;
  const body = (
    <>
      <span className="pulse-dot" aria-hidden />
      {n !== undefined && <span className="pulse-n">{n}</span>}
      <span className="tb-label">{label}</span>
    </>
  );
  return (
    <Tooltip label={tip}>
      {onClick ? (
        <button type="button" className={`${cls} pulse-btn`} onClick={onClick}>
          {body}
        </button>
      ) : (
        <div className={cls}>{body}</div>
      )}
    </Tooltip>
  );
}

/**
 * The fleet's state as ONE readout.
 *
 * This was four separately-bordered pills plus a `live` indicator stranded on the far side
 * of the action cluster - five bordered boxes for one idea, at the same visual weight as
 * the seven buttons beside them, and the widest thing in the bar. One container with
 * hairline-separated segments says the same in roughly two thirds the width and one
 * border, which is most of what buys the single row at half screen.
 *
 * The connection state leads the readout rather than trailing the actions, because that is
 * what it qualifies: every figure to its right came over the stream, so when the stream is
 * down they are stale and `.is-down` dims them to say so. That is also why the down state
 * keeps its word while the counts give theirs up on the narrow ladder - a lone red dot is
 * the one thing here you cannot afford to have to hover.
 */
function FleetPulse({
  connected,
  keepAwake,
  sessions,
  attention,
  working,
  workflows,
  onOpenWorkflows,
  inbox,
  snoozed,
  toRead,
  replyFailures,
  inboxUnavailable,
  needYouTip,
  onOpenInbox,
  didNotStart,
  onShowDidNotStart,
  didNotStartOpensInbox,
  lostTasks,
  onOpenLostTasks,
}: {
  connected: boolean;
  /** The daemon's Keep Awake observation; null while unknown (pre-snapshot, or SSE down). */
  keepAwake: KeepAwakeStatus | null;
  /** Null when the operator hid the session count; the figure is still a fact, just not drawn. */
  sessions: number | null;
  attention: number;
  working: number;
  /** See `TopbarProps.workflows`. Null when the preview is off or the operator hid the figure. */
  workflows: WorkflowActivityTotals | null;
  onOpenWorkflows: () => void;
  /**
   * How many answers the operator owes - the attention fold's total, not a review count.
   *
   * A separate segment from `attention`, which counts SESSIONS in an attention tone. The two
   * are different UNITS of one set, not different sets: `attention` is how many agents are
   * blocked, `inbox` is how many replies it takes to unblock them, so one session holding
   * three questions reads `1 need you` beside `3 to answer`. It reads "to answer" rather than
   * borrowing "need you" because two segments carrying the same word in one readout is a
   * figure nobody can attribute.
   *
   * `inbox >= attention` always, and `attention-pill-invariant.test.ts` holds the fold to it.
   * The reverse used to be reachable - a session parked on a permission prompt, or one whose
   * `awaiting_input` came from a hook that files no review, counted in `attention` and
   * produced no inbox row - which put `1 need you` next to a click that opened an empty list.
   */
  inbox: number;
  /** See `TopbarProps.snoozed`. */
  snoozed: number;
  /** See `TopbarProps.toRead`. */
  toRead: number;
  /** See `TopbarProps.replyFailures`. */
  replyFailures: number;
  /** See `TopbarProps.inboxUnavailable`. */
  inboxUnavailable: boolean;
  /** See `TopbarProps.needYouTip`. */
  needYouTip?: string;
  onOpenInbox: () => void;
  /**
   * Dispatches that never started, by group. Like `to answer`, not an optional item: it renders
   * only while something is waiting, and it is the way back to a failure drawn on a page the
   * operator is not on.
   */
  didNotStart: number;
  onShowDidNotStart: () => void;
  /** See `TopbarProps.didNotStartOpensInbox`. */
  didNotStartOpensInbox: boolean;
  /** See `TopbarProps.lostTasks`. Last, so its card hangs off the pulse's trailing edge. */
  lostTasks: number;
  onOpenLostTasks: () => void;
}): React.JSX.Element {
  const focusedInbox = useFeatureFlag(FOCUSED_INBOX_FLAG_ID);
  return (
    <div className={`pulse${connected ? "" : " is-down"}`}>
      {/* The connection segment, now the Keep Awake control. It keeps the leading
          position and the live/reconnecting word because the connection fact still
          qualifies every figure to its right; the dropdown it opens is the one place
          host power state is controlled from. */}
      <KeepAwakeControl connected={connected} status={keepAwake} />
      {sessions !== null && (
        <PulseStat
          n={sessions}
          label={sessions === 1 ? "session" : "sessions"}
          tip={`${sessions} session${sessions === 1 ? "" : "s"} on the fleet`}
        />
      )}
      {attention > 0 && (
        <PulseStat
          n={attention}
          label="need you"
          tone="attention"
          onClick={onOpenInbox}
          tip={needYouTip ?? `${attention} session${attention === 1 ? " is" : "s are"} waiting on you. Open the inbox`}
        />
      )}
      {working > 0 && (
        <PulseStat
          n={working}
          label="working"
          tone="working"
          tip={`${working} session${working === 1 ? " is" : "s are"} working`}
        />
      )}
      {/* Work that only waits for a slot or a retry draws nothing by itself: the tooltip names it. */}
      {workflows !== null && workflows.runs > 0 && (
        <PulseStat
          n={workflows.runs}
          label="in workflows"
          tone="workflows"
          onClick={onOpenWorkflows}
          tip={workflowActivityTip(workflows)}
        />
      )}
      {inboxUnavailable && (
        <PulseStat
          label="inbox unavailable"
          tone="attention"
          tip="Your inbox dismissals could not be read yet, so the inbox is held rather than showing rows you dismissed. Retrying"
        />
      )}
      {inbox > 0 && (
        <PulseStat
          n={inbox}
          label="to answer"
          tone="attention"
          onClick={onOpenInbox}
          tip={`${inbox} thing${inbox === 1 ? " is" : "s are"} waiting on you - agents' questions, ensemble decisions and parked gates. Open the inbox`}
        />
      )}
      {snoozed > 0 && (
        <PulseStat
          n={snoozed}
          label="snoozed"
          tone="neutral"
          onClick={onOpenInbox}
          tip={`${snoozed} question${snoozed === 1 ? "" : "s"} you chose Remind me later on, coming back on their own. Open the inbox to see when, or answer now`}
        />
      )}
      {/* Neutral, like `snoozed`: a report is something to read, never something blocking. */}
      {toRead > 0 && (
        <PulseStat
          n={toRead}
          label="to read"
          tone="neutral"
          onClick={onOpenInbox}
          tip={focusedInbox
            ? `${toRead} item${toRead === 1 ? "" : "s"} waiting to be read. Open the inbox`
            : `${toRead} agent report${toRead === 1 ? "" : "s"} waiting to be read. Open the inbox`}
        />
      )}
      {replyFailures > 0 && (
        <PulseStat
          n={replyFailures}
          label={replyFailures === 1 ? "reply failed" : "replies failed"}
          tone="failed"
          onClick={onOpenInbox}
          tip={`${replyFailures} reply delivery failure${replyFailures === 1 ? "" : "s"}. Open the inbox to review or dismiss`}
        />
      )}
      {didNotStart > 0 && (
        <PulseStat
          n={didNotStart}
          label="did not start"
          tone="failed"
          onClick={onShowDidNotStart}
          tip={`${didNotStart} dispatch${didNotStart === 1 ? "" : "es"} did not start. ${
            didNotStartOpensInbox ? "Open the inbox on the newest: why, and what happens next" : "Show the newest"
          }`}
        />
      )}
      {lostTasks > 0 && <LostTasksControl count={lostTasks} onOpenSitrep={onOpenLostTasks} />}
          <VoiceIndicator id="topbar" />
    </div>
  );
}
