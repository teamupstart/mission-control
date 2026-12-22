// The Board's column assignment: the one fleet ordering every layout and the arrow keys read, and
// the rule the Board header counts its columns by (`boardColumnCount`). Which other surfaces are
// planned to read these counts is stated in `figures.ts`.
//
// Browser-safe and React-free, so the daemon can place a fleet exactly as the Board does - which
// is what will let it reproduce the inbox's Stuck rows (`inboxStalls` over `stalledInOrder`) and the
// column counts (`boardColumnCounts`). `src/web/lib/fleet-order.ts` re-exports these names.

import { taskHasRepository } from "../task.ts";
import type { Session, SessionBlocker } from "../types.ts";
import { hasBlocker } from "../session.ts";
import { UI_CONFIG_DEFAULTS, type BlockedPlacement } from "../protocol.ts";
import {
  pipelineRunKey,
  pipelineRunKeyOf,
  type PipelineCommission,
  type PipelineRun,
} from "../pipeline.ts";
import { isIdleStall, type Stall } from "../stall.ts";
import { isStallDismissed, pipelineSessionDisplay } from "./fold.ts";
import { groupByTone, TONE_ORDER, type Tone, type ToneGroup } from "./tone.ts";

/**
 * No held sessions: the default, which reproduces the fleet order before workflow runs could
 * hold a session. `heldSessionIds` (`src/web/lib/held.ts`) builds the real set.
 */
export const NO_HELD_SESSIONS: ReadonlySet<string> = new Set<string>();

/** No awaiting sessions: the default, which reproduces the fleet order before waits existed. */
export const NO_AWAITING_SESSIONS: ReadonlySet<string> = new Set();

/** Soonest due first, then the oldest wait: the order the Awaiting section reads in. */
export function byAwaitingDue(a: Session, b: Session): number {
  return (a.awaiting?.expectedBy ?? Infinity) - (b.awaiting?.expectedBy ?? Infinity)
    || (a.awaiting?.startedAt ?? 0) - (b.awaiting?.startedAt ?? 0);
}

/**
 * Idle's Stalled section: which sessions it draws, and which stalls the inbox keeps.
 *
 * The two answers are one decision split in two, which is why they live together. A stall is
 * drawn in exactly one place: an idle stall (`isIdleStall`) on its card in Idle, every other
 * stall as the inbox's Stuck row. A helper for each side that decided on its own would be one
 * refactor away from a stall drawn twice, or not at all.
 */

/** No stalled sessions: the shared empty answer, so "none" is one stable reference. */
export const NO_STALLED_SESSIONS: ReadonlyMap<string, Stall> = new Map();

/** No session drawn under the Stalled rule, for the same reason. */
export const NO_STALLED_DRAWN: ReadonlySet<string> = new Set();

/**
 * The stalls Idle's Stalled section draws, by session id. Leaves out a stall the operator
 * dismissed: dismissing a Stalled card returns it to free or held until the
 * stall's facts change, exactly as dismissing a Stuck row hides it until then.
 *
 * `dismissed` null means the dismissals have not been read yet, and is read as "nothing
 * dismissed": a card drawn for a moment and then returned to its old place is the honest failure,
 * where hiding every stall until a read lands would hide the ones nobody dismissed.
 */
export function stalledSessions(
  stalls: readonly Stall[] | undefined,
  dismissed: ReadonlyMap<string, string> | null,
  /** Under the `inbox-title-bar` flag, a stall dismissed for its rule stays dismissed here too. */
  rules = false,
): ReadonlyMap<string, Stall> {
  if (!stalls || stalls.length === 0) return NO_STALLED_SESSIONS;
  const out = new Map<string, Stall>();
  for (const stall of stalls) {
    if (!isIdleStall(stall)) continue;
    if (isStallDismissed(stall, dismissed, rules)) continue;
    out.set(stall.sessionId, stall);
  }
  return out.size > 0 ? out : NO_STALLED_SESSIONS;
}

/**
 * The stalls the inbox folds into Stuck rows: every stall except the ones Idle's Stalled section
 * actually draws (`drawn`, the members of the idle group's stalled span: `stalledInOrder`).
 *
 * Keyed on what the fleet ordering DREW rather than on the stall's kind. A pinned resident's stall
 * is drawn (a stall outranks the pin, `orderSessions`), but a resident placed in the residents
 * drawer is not on the fleet at all, so it has an idle stall and no Stalled card: it keeps its
 * Stuck row, where a rule that dropped every idle-kind stall would leave it shown nowhere.
 *
 * Returns the input unchanged when nothing is removed, so the inbox's fold sees the same
 * reference it did before this existed.
 */
export function inboxStalls(stalls: readonly Stall[], drawn: ReadonlySet<string>): readonly Stall[] {
  if (drawn.size === 0 || !stalls.some((stall) => drawn.has(stall.sessionId))) return stalls;
  return stalls.filter((stall) => !drawn.has(stall.sessionId));
}

/** Longest stalled first, then the session id, so the section reads as a queue of the oldest. */
export function byStalledLongest(stalls: ReadonlyMap<string, Stall>) {
  return (a: { id: string }, b: { id: string }): number =>
    (stalls.get(b.id)?.forMs ?? 0) - (stalls.get(a.id)?.forMs ?? 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
}

/**
 * What kind of run a cluster's members share.
 *
 * Two things group sessions on this fleet, and they are genuinely different obligations: an
 * ENSEMBLE is Mission Control's own comparison of several candidates, and a PIPELINE is an
 * external engine walking one feature through a gated sequence. A view has to draw a
 * different header for each - the ensemble's is about a comparison in flight, the pipeline's
 * about a feature's position - so the discriminant travels with the span rather than being
 * re-derived from a member, which is how the frame and its header could come to disagree.
 */
export type FleetClusterKind = "ensemble" | "pipeline";

/**
 * Where one run's sessions sit inside ONE tone group.
 *
 * A span, not a list of ids, because the whole point is that the members are CONTIGUOUS in
 * the group's rendered order: a view slices `sessions` at `[startIndex, startIndex + length)`
 * and draws a frame around exactly what the arrow keys will walk.
 */
export interface FleetClusterSpan {
  kind: FleetClusterKind;
  /**
   * The run this frame belongs to: an ensemble run id, or a `pipelineRunKey`. Opaque here -
   * it is a bucket key and a React key, and only the view that draws the header resolves it.
   */
  runId: string;
  /** Index into the tone group's `sessions`, not into the flat fleet. */
  startIndex: number;
  length: number;
}

/**
 * Where one repository's sessions sit inside ONE tone group.
 *
 * The same span shape as `FleetClusterSpan`, and for the same reason: the members are
 * CONTIGUOUS in the group's rendered order, so a view slices `sessions` at
 * `[startIndex, startIndex + length)` and frames exactly what the arrow keys will walk.
 *
 * A LEVEL ABOVE the run clusters, not a third `FleetClusterKind` beside them. An ai-conductor
 * run is keyed by `(provider, repoRoot, slug)` and an ensemble's members are dispatched into
 * one repository, so a run cluster always sits wholly inside one repository span - the nesting
 * is total rather than a case to handle, which is why this is a separate array instead of a
 * kind that would have had to be mutually exclusive with the others.
 *
 * Only present when the operator has repository grouping on. A group with it off carries an
 * empty array, which is what makes that fleet's order byte-identical to the order this file
 * produced before repository grouping existed.
 */
export interface FleetRepoSpan {
  /** `Session.repoRoot`, exactly as the sessions carry it. Never null - see `repoPartition`. */
  repoRoot: string;
  /** Index into the tone group's `sessions`, not into the flat fleet. */
  startIndex: number;
  length: number;
}

/** A tone group plus where its run clusters are. */
export interface FleetToneGroup extends ToneGroup {
  clusters: FleetClusterSpan[];
  /**
   * Where this group's repository frames are, in rendered order, or empty when the operator
   * has repository grouping off.
   *
   * Sessions outside a repository (`repoRoot === null`) are in NO span and sort after every
   * span, which is what lets a view draw them loose at the foot of the column rather than
   * under an invented heading.
   */
  repos: FleetRepoSpan[];
  /**
   * Index into `sessions` where the sessions held by an open workflow run begin, or null when
   * this group has none.
   *
   * A BOUNDARY rather than a set, for the same reason `clusters` is a span: the held members are
   * contiguous and last, so a view slices at one index and draws its section rule there, and the
   * arrow keys walk the identical sequence. `heldFrom === 0` is a real value - it means every
   * session in the group is held - and is why this is `number | null` rather than a falsy count.
   *
   * Only the `idle` group ever sets it. See `orderSessions`.
   */
  heldFrom: number | null;
  /**
   * Where this group's sessions awaiting a background process are, or null when it has none.
   *
   * A span rather than a boundary because the partition sits in the middle: pinned residents
   * first, then the awaiting sessions soonest-due first, then the free ones, then the held ones.
   * Like `heldFrom`, only the `idle` group ever sets it, and an overdue wait is not in it.
   *
   * It is the section's span, so a pinned resident that is awaiting is NOT in it: the pin keeps
   * it at the top. `awaitingCount` is the number to report.
   */
  awaiting: { startIndex: number; length: number } | null;
  /**
   * How many sessions in the group are inside a declared wait, pinned residents included: the
   * pin decides where a card sits, not whether it is free to take work. Zero outside Idle.
   */
  awaitingCount: number;
  /**
   * Where this group's stalled sessions are, or null when it has none.
   *
   * A span between the free sessions and the held ones: free first, because it is what an
   * operator dispatches to, then stalled, because it is what they act on, then held, which a
   * workflow run will move on its own. Longest stalled first. Like `awaiting`, only the `idle`
   * group ever sets it, and it is kept flat: never grouped by repository or clustered by run, so
   * the section stays the queue of oldest stalls it reads as. Each card names its own repository.
   */
  stalled: { startIndex: number; length: number } | null;
}

/** No pinned sessions: the default, which reproduces the order before pinning existed. */
const NO_PINNED_SESSIONS: ReadonlySet<string> = new Set();

/**
 * Doubles as the id a column's width is saved under (`collapsedBoardColumns`), which is why
 * `"blocked"` is a word and never a `Tone`: a blocker is session state beside the lifecycle,
 * not a sixth lifecycle reading.
 */
export type FleetColumnId = Tone | "blocked";

export const BLOCKED_LABEL = "blocked";

/**
 * `group` and `blocked` are the two things a column can hold, and `sessions` is both of them in
 * the order they are drawn. The setting decides only which column `blocked` lands in and on
 * which side of `group`, so every placement is the same two lists rearranged.
 */
export interface FleetColumn {
  id: FleetColumnId;
  label: string;
  group: FleetToneGroup | null;
  blocked: Session[];
  /** What the arrow keys walk and the ⌘-numbers count: a lane follows the lane above it. */
  sessions: Session[];
}

export interface FleetOrder {
  sessions: Session[];
  /**
   * Every tone group, empty ones included - `groupByTone`'s contract - WITHOUT the sessions
   * the blocked group took. A blocked idle session is in `blocked`, never also here.
   */
  groups: FleetToneGroup[];
  /**
   * The blocked group: idle or unconfirmed sessions standing on a blocker, reply flagged
   * first, then the oldest blocker first. Computed once whatever the placement.
   */
  blocked: Session[];
  blockedPlacement: BlockedPlacement;
  columns: FleetColumn[];
}

/**
 * The ONE fleet ordering: tone first, then the sessions of one run adjacent.
 *
 * "One run" is an ensemble run or an external engine's pipeline - see `clusterOf`. A fleet
 * with neither comes out byte-identical to the old order, which is the same guarantee this
 * gave before pipelines existed and is what keeps an unobserved fleet unchanged.
 *
 * Two facts have to stay one fact here. The grid, the console rail and the board all render
 * this order, and the arrow keys walk index arrays derived from the SAME call - `moveSelection`
 * indexes a flat list (grid, console) and a per-column list (board), so an ordering computed
 * twice by two rules is Up/Down landing somewhere other than where the eye is. That is why this
 * is a pure function over `sessions` and not a rendering decision inside a view.
 *
 * The baseline is exactly what App sorted by before clusters existed - tone, then name, then pid
 * - so a fleet with no ensemble in it comes out byte-identical to the old order. Clustering then
 * moves siblings up to their earliest-placed member, which is the only reordering this does.
 *
 * A CLUSTER NEVER CROSSES A TONE BOUNDARY. A blocked member sits in the attention region with
 * its cluster header repeated there, rather than dragging its working siblings into "needs you":
 * the board treats a column's meaning as load-bearing (`groupByTone`), and a column that fills
 * with agents nobody has to do anything about is a column that stops being read. The header's
 * own rollup line is what ties the halves back together.
 *
 * HELD SESSIONS SORT LAST WITHIN `idle`, AND ONLY WITHIN `idle`. A session an open workflow run
 * owns (`heldSessionIds`) is idle in the only sense the runtime can see, and free in no sense at
 * all: the run sends its next round on its own, and until it does there is nothing an operator
 * can hand that agent. Sorting them below the genuinely free ones makes the agents you can
 * actually dispatch to contiguous and first, which is the order the column is read in.
 *
 * It is confined to `idle` because in every other tone, being held is not the most important
 * thing true about the session. A held session that has stopped to ask a question is in
 * "needs you" and demoting it there would bury the one row on the board that wants a human.
 *
 * REPOSITORIES ARE THE LEVEL ABOVE THE RUN CLUSTERS, and only when `byRepo` is on. The
 * partition happens HERE rather than while rendering, and that is the whole reason this
 * argument exists instead of a flag inside `BoardView`: the arrow keys walk index arrays
 * derived from `groups[].sessions` (`App`'s `boardColumns`), so a grouping applied during
 * render is Up/Down landing somewhere other than where the eye is. Sessions outside a
 * repository sort after every repository within their partition, so they end up loose at the
 * foot of the column.
 *
 * Idempotent, and deliberately so: `App` orders the visible fleet once, and `BoardView` /
 * `ConsoleView` call this again on the list they were handed rather than being passed a
 * pre-split structure. Re-running it on its own output returns the same order, so the two
 * cannot disagree even though each computes it. That extends to `held` and to `byRepo`: both
 * are arguments rather than something read off the session precisely so every side passes the
 * same value - all three call sites read `byRepo` from the one `useUiConfig` store.
 *
 * PINNED RESIDENTS SORT FIRST IN EVERY COLUMN, ahead of free and held. `pinned` is the set of
 * sessions whose resident run's pinned revision says "pin to top of column" - a join, like
 * `held`, so it arrives as an argument (`pinnedResidentSessions`). It is the OUTERMOST
 * partition, inside the tone group and outside everything else: a pinned resident is first
 * in its column whatever its repository, and the tone rule still holds, so a pinned resident
 * that needs you sits at the top of "needs you", not of its old column. A pinned session is
 * never also held - pinned wins - because a resident has no Workflow to hold it. The one thing that
 * outranks the pin is a stall: a pinned resident with an idle stall (`stalled`) leaves its pinned
 * place for Idle's Stalled section, because that section is where an idle stall is drawn at all -
 * the inbox no longer lists it - and a card kept at the top without its facts and fixes would be
 * the stall shown nowhere. A stall outranks a declared wait for the same reason.
 *
 * IDLE BLOCKED SESSIONS ARE ONE GROUP, drawn where `blockedPlacement` says
 * (Settings → Display → Blocked sessions). An idle or unconfirmed session with a blocker
 * (`hasBlocker`) leaves its tone group for `blocked`, ordered reply flagged first and then by
 * the oldest blocker. The placement only decides which column holds that group and on which
 * side of the column's own cards (`columns`), so the Board, both rails, the arrow keys and the
 * ⌘-numbers read one order whichever placement is chosen. Like `held` and `byRepo` it is an
 * argument, and all three call sites read it from the one `useUiConfig` store.
 *
 * `held` defaults to empty, `byRepo` to false and `pinned` to empty, which together reproduce
 * the pre-workflow, pre-repository, pre-resident ordering exactly - so a caller that has none of
 * them (and every test that predates them) is unaffected. A fleet with no blocker is likewise
 * unaffected by `blockedPlacement`, which defaults to the shipped In Needs you.
 */
export function orderSessions(
  sessions: readonly Session[],
  held: ReadonlySet<string> = NO_HELD_SESSIONS,
  byRepo = false,
  pipelineCommissionById?: ReadonlyMap<string, PipelineCommission>,
  pipelineRunByKey?: ReadonlyMap<string, PipelineRun>,
  pinned: ReadonlySet<string> = NO_PINNED_SESSIONS,
  blockedPlacement: BlockedPlacement = UI_CONFIG_DEFAULTS.blockedPlacement,
  /** Sessions inside a declared wait (`awaitingSessionIds`), drawn under Idle's Awaiting rule. */
  awaiting: ReadonlySet<string> = NO_AWAITING_SESSIONS,
  /** Idle stalls by session (`stalledSessions`), drawn under Idle's Stalled rule. */
  stalled: ReadonlyMap<string, Stall> = NO_STALLED_SESSIONS,
  workflowInboxLinks?: ReadonlyMap<string, string>,
): FleetOrder {
  const display = (session: Session) => {
    const commissionId = session.task?.pipelineCommissionId;
    const commission = commissionId ? pipelineCommissionById?.get(commissionId) : null;
    const linkedRun = commission?.linkedRun
      ? pipelineRunByKey?.get(pipelineRunKeyOf(commission.linkedRun)) ?? null
      : null;
    return pipelineSessionDisplay(session, commission, linkedRun);
  };
  const baseline = [...sessions].sort((a, b) => {
    const ta = TONE_ORDER[display(a).tone];
    const tb = TONE_ORDER[display(b).tone];
    return ta - tb || a.name.localeCompare(b.name) || a.pid - b.pid;
  });

  // The blocked group is taken out BEFORE the tone groups are clustered, so it is out of the
  // pinned, held, repository and run partitions alike: blocked wins over held (the held marker
  // stays on the card), and no frame in Idle can straddle a card the Blocked group drew.
  const blocked = baseline
    .filter((s): s is BlockedSession => sitsOnBlocker(s, display(s).tone))
    .sort(byBlockerUrgency);
  const blockedIds = new Set(blocked.map((s) => s.id));
  const rest = blockedIds.size > 0 ? baseline.filter((s) => !blockedIds.has(s.id)) : baseline;

  const groups = groupByTone(rest, (session) => display(session).tone)
    .map((group) => clusterGroup(group, held, byRepo, pinned, awaiting, stalled, workflowInboxLinks));
  const columns = fleetColumns(groups, blocked, blockedPlacement);
  return {
    sessions: columns.flatMap((c) => c.sessions),
    groups,
    blocked,
    blockedPlacement,
    columns,
  };
}

/**
 * Everything besides the sessions that places a fleet on the Board, as one object, so every
 * caller of `orderBoard` and `boardColumnCounts` hands them the same shape (the planned callers
 * are listed in `figures.ts`). Every field is optional and means what `orderSessions`' matching default does.
 */
export interface BoardOrderInputs {
  /** Sessions an open workflow run holds (`heldSessionIds`). */
  held?: ReadonlySet<string>;
  /** Sessions whose resident run pins them to the top of their column. */
  pinnedResidents?: ReadonlySet<string>;
  /** Sessions inside a declared wait (`awaitingSessionIds`). */
  awaiting?: ReadonlySet<string>;
  /** Idle stalls by session (`stalledSessions`). */
  stalls?: ReadonlyMap<string, Stall>;
  /** Parked runs with a visible Inbox destination, grouped under Stalled without stall actions. */
  workflowInboxLinks?: ReadonlyMap<string, string>;
  pipelineCommissionById?: ReadonlyMap<string, PipelineCommission>;
  pipelineRunByKey?: ReadonlyMap<string, PipelineRun>;
  blockedPlacement?: BlockedPlacement;
  /** The operator's repository grouping. */
  groupByRepo?: boolean;
}

/** `orderSessions` with its placement inputs passed as one `BoardOrderInputs` object. */
export function orderBoard(sessions: readonly Session[], inputs: BoardOrderInputs = {}): FleetOrder {
  return orderSessions(
    sessions,
    inputs.held,
    inputs.groupByRepo,
    inputs.pipelineCommissionById,
    inputs.pipelineRunByKey,
    inputs.pinnedResidents,
    inputs.blockedPlacement,
    inputs.awaiting,
    inputs.stalls,
    inputs.workflowInboxLinks,
  );
}

/**
 * A blocked session that is asking you stays in Needs you, and one that is working stays in
 * Working: asking and working both mean it is not sitting on its blocker right now. Both still
 * carry the red flag their tile draws from `hasBlocker`. A gone session stays in Gone.
 */
function sitsOnBlocker(session: Session, tone: Tone): session is BlockedSession {
  return hasBlocker(session) && (tone === "idle" || tone === "neutral");
}

/** A session `sitsOnBlocker` admitted: its blocker is present by that predicate's contract. */
type BlockedSession = Session & { blocker: SessionBlocker };

function byBlockerUrgency(a: BlockedSession, b: BlockedSession): number {
  const flagged = Number(b.blocker.reply !== null) - Number(a.blocker.reply !== null);
  return flagged
    || a.blocker.startedAt - b.blocker.startedAt
    || a.name.localeCompare(b.name)
    || a.pid - b.pid;
}

/**
 * In every placement `sessions` reads top to bottom, so the concatenation of all columns is the
 * Console rail's order, which draws the same group in the same relative place.
 */
export function fleetColumns(
  groups: readonly FleetToneGroup[],
  blocked: Session[],
  placement: BlockedPlacement,
): FleetColumn[] {
  const host: Tone | null = placement === "needs-you" ? "attention" : placement === "idle" ? "idle" : null;
  const columns: FleetColumn[] = [];
  for (const group of groups) {
    const here = group.tone === host ? blocked : [];
    columns.push({
      id: group.tone,
      label: group.label,
      group,
      blocked: here,
      sessions: here.length === 0
        ? group.sessions
        : placement === "idle" ? [...here, ...group.sessions] : [...group.sessions, ...here],
    });
    if (placement === "column" && group.tone === "attention") {
      columns.push({ id: "blocked", label: BLOCKED_LABEL, group: null, blocked, sessions: blocked });
    }
  }
  return columns;
}

/**
 * How a column draws the Blocked sessions it hosts: `lane`, below its own cards with a head and
 * count of its own (In Needs you); `frame`, above its own cards and counted with them (At the top
 * of Idle); or null when it hosts none, which includes the Blocked column itself, whose blocked
 * sessions ARE its cards. The one rule the Board draws by and its counts are read from.
 */
export type BlockedDrawing = "lane" | "frame";

export function blockedDrawingOf(column: FleetColumn, placement: BlockedPlacement): BlockedDrawing | null {
  if (column.group === null || column.blocked.length === 0) return null;
  return placement === "needs-you" ? "lane" : placement === "idle" ? "frame" : null;
}

/** One Board column's counts, as its header reads them. */
export interface BoardColumnCount {
  /**
   * The column's own session cards: their contribution to the header's primary pill. A Blocked
   * lane drawn below the Needs you cards is not among them, while the At the top of Idle frame,
   * which the Idle pill counts, is. Only session cards: `BoardView` adds its starter cards (dispatches
   * still launching and launch-failure groups) to the Working header, so that pill reads this plus
   * the starters.
   */
  sessions: number;
  /** The Blocked lane drawn in the column (`blockedDrawingOf` reads `lane`), else 0. */
  blockedLane: number;
}

/** A column's counts, split by `blockedDrawingOf`. `sessions + blockedLane` is its length. */
export function boardColumnCount(column: FleetColumn, placement: BlockedPlacement): BoardColumnCount {
  return blockedDrawingOf(column, placement) === "lane"
    ? { sessions: column.group!.sessions.length, blockedLane: column.blocked.length }
    : { sessions: column.sessions.length, blockedLane: 0 };
}

/**
 * The column a session is drawn in, for a session the fleet list may not hold - a filtered or
 * resident detail - so the drill-in rail still knows which column to become.
 */
export function fleetColumnOf(
  session: Session,
  tone: Tone,
  placement: BlockedPlacement,
): FleetColumnId {
  if (!sitsOnBlocker(session, tone)) return tone;
  return placement === "column" ? "blocked" : placement === "needs-you" ? "attention" : "idle";
}

/**
 * The sessions an order draws under Idle's Stalled rule: the members of the idle group's stalled
 * span. A view hands a card its stall only when the card is here, so a stalled session the pin or
 * a wait kept elsewhere is not tagged as stalled in a section it does not sit in.
 */
export function stalledInOrder(groups: readonly FleetToneGroup[]): ReadonlySet<string> {
  const idle = groups.find((group) => group.tone === "idle");
  const span = idle?.stalled;
  if (!idle || !span) return NO_IDS;
  return new Set(idle.sessions.slice(span.startIndex, span.startIndex + span.length).map((s) => s.id));
}

const NO_IDS: ReadonlySet<string> = new Set();

/**
 * The run this session's card sits under, or null when it sits loose.
 *
 * An ensemble membership OUTRANKS a pipeline correlation, and the case is real rather than
 * theoretical: a member dispatched into a repository an engine also drives would satisfy
 * both, and the ensemble is the stronger claim - it is an explicit binding Mission Control
 * made, while the correlation is a path coincidence the engine's worktree layout produced.
 * A session can only be in one frame, so the order here IS the precedence.
 */
function clusterOf(session: Session): { kind: FleetClusterKind; runId: string } | null {
  const ensemble = session.task?.ensemble?.runId ?? null;
  if (ensemble !== null) return { kind: "ensemble", runId: ensemble };
  const pipeline = session.pipeline;
  return pipeline
    ? {
        kind: "pipeline",
        runId: pipelineRunKey(pipeline.provider, pipeline.repoRoot, pipeline.slug),
      }
    : null;
}

/**
 * Pull one tone group's run siblings together, anchored where the first of them sat.
 *
 * Anchoring at the FIRST member's baseline position (rather than, say, appending clusters at
 * the end) is what keeps the move small: within a tone group the baseline is already the
 * operator's alphabetical reading order, so a cluster lands where its highest-priority member
 * was and everything else keeps its relative place.
 *
 * Members are ordered by their compiled ordinal inside the frame - "candidate 1, 2, 3" is the
 * run's own vocabulary and the only order the header's counts can be read against - falling
 * back to the baseline tiebreak when two members claim the same ordinal.
 */
function clusterGroup(
  group: ToneGroup,
  held: ReadonlySet<string>,
  byRepo: boolean,
  pinned: ReadonlySet<string>,
  awaitingIn: ReadonlySet<string>,
  stalled: ReadonlyMap<string, Stall> = NO_STALLED_SESSIONS,
  workflowInboxLinks?: ReadonlyMap<string, string>,
): FleetToneGroup {
  // Links alone have no stall age. They follow the timed stalls in session id order.
  const hasStalled = group.tone === "idle" && (stalled.size > 0 || !!workflowInboxLinks?.size);
  const inStalled = (id: string) => stalled.has(id) || workflowInboxLinks?.has(id);
  // A stall outranks a declared wait in Idle, as it outranks the pin below: an idle stall is drawn
  // in the Stalled section and nowhere else (the inbox no longer lists it), so a stalled session
  // kept under the Awaiting rule would be the stall shown nowhere. The daemon reports no stall for
  // a session inside its own wait, so this is the moment a stall and a wait overlap - a poll
  // straddling a new declaration - and the card still draws its wait track.
  const awaiting = hasStalled && awaitingIn.size > 0
    ? new Set([...awaitingIn].filter((id) => !inStalled(id)))
    : awaitingIn;
  // The free/held split happens BEFORE clustering, and each side is then clustered on its own.
  // Clustering the group as a whole and splitting after would not work: the buckets are keyed by
  // run id across everything handed to them, so a run with one free member and one held member
  // would collect both into a single span anchored at the free member - a cluster straddling the
  // boundary, which is exactly the shape `fleetBlocks` and the section rule cannot express.
  //
  // The consequence is the same one the tone-boundary rule already has: such a run is drawn as
  // two frames, one per side, and its header's own rollup is what ties the halves together.
  //
  // Pinned residents are split off first, for the same reason and in the same way: each side is
  // clustered and repository-grouped on its own, so no frame straddles the pinned boundary.
  //
  // Sessions awaiting a background process are split off after the pinned ones, the same way
  // and for the same reason, and sorted soonest-due first: the Awaiting rule reads as a queue
  // of things coming back. Only Idle splits them; a wait anywhere else is drawn on its card.
  // That queue is kept as it is, never grouped by repository or clustered by run (see below).
  // A stall outranks the pin in Idle: a pinned resident with an idle stall sorts under the Stalled
  // rule like any other stalled session (see `orderSessions`). Removed from the pinned set here, so
  // the rest of the partitioning treats it as the unpinned stalled session it is drawn as. Every
  // stalled idle session reaches the Stalled span, a waiting one included (above), so dropping the
  // pin never leaves a card in neither place.
  const pinnedHere = hasStalled && pinned.size > 0
    ? new Set([...pinned].filter((id) => !inStalled(id)))
    : pinned;
  const pinnedPart = pinnedHere.size > 0 ? group.sessions.filter((s) => pinnedHere.has(s.id)) : [];
  // Pinned residents inside a wait are their own partition, ahead of the other pinned ones, so
  // the Free rule can start below them rather than drawing them as free (`fleetRows`). Split
  // rather than sorted, so repository grouping inside the pinned side cannot reorder them.
  const pinnedWaiting = group.tone === "idle" && awaiting.size > 0 ? pinnedPart.filter((s) => awaiting.has(s.id)) : [];
  const pinnedRest = pinnedWaiting.length > 0 ? pinnedPart.filter((s) => !awaiting.has(s.id)) : pinnedPart;
  const unpinnedAll = pinnedPart.length > 0 ? group.sessions.filter((s) => !pinnedHere.has(s.id)) : group.sessions;
  const awaitingPart = group.tone === "idle" && awaiting.size > 0
    ? unpinnedAll.filter((s) => awaiting.has(s.id)).sort(byAwaitingDue)
    : [];
  // A pinned resident inside a wait keeps its pinned place but still counts as awaiting.
  const pinnedAwaiting = pinnedWaiting.length;
  const afterWait = awaitingPart.length > 0 ? unpinnedAll.filter((s) => !awaiting.has(s.id)) : unpinnedAll;
  // Stalled sessions leave the free and held sides alike for a span of their own between them.
  // Stalled wins over held, as blocked does: a parked run's session is stalled precisely because
  // the run did not move it, so "a workflow owns the next turn" would be the wrong thing to say.
  // A stalled pinned or waiting session was already taken out of those partitions above.
  const stalledPart = hasStalled
    ? afterWait.filter((s) => inStalled(s.id)).sort(byStalledLongest(stalled))
    : [];
  const rest = stalledPart.length > 0 ? afterWait.filter((s) => !inStalled(s.id)) : afterWait;
  const freePart = group.tone === "idle" ? rest.filter((s) => !held.has(s.id)) : rest;
  const heldPart = group.tone === "idle" && freePart.length < rest.length ? rest.filter((s) => held.has(s.id)) : [];
  // The free side is kept even when empty while anything follows it, so the partition indices
  // below stay fixed: an empty partition pushes no sessions and draws nothing.
  const unpinned = [freePart, ...(stalledPart.length > 0 ? [stalledPart] : []), ...(heldPart.length > 0 ? [heldPart] : [])];
  const leading = [
    ...(pinnedWaiting.length > 0 ? [pinnedWaiting] : []),
    ...(pinnedRest.length > 0 ? [pinnedRest] : []),
  ];
  const partitions = [
    ...leading,
    ...(awaitingPart.length > 0 ? [awaitingPart] : []),
    ...unpinned,
  ];
  const awaitingPartition = awaitingPart.length > 0 ? leading.length : -1;
  const heldPartition = heldPart.length > 0 ? partitions.length - 1 : -1;
  const stalledPartition = stalledPart.length > 0 ? partitions.length - 1 - (heldPart.length > 0 ? 1 : 0) : -1;

  const sessions: Session[] = [];
  const clusters: FleetClusterSpan[] = [];
  const repos: FleetRepoSpan[] = [];
  let heldFrom: number | null = null;
  let awaitingSpan: FleetToneGroup["awaiting"] = null;
  let stalledSpan: FleetToneGroup["stalled"] = null;
  for (const [index, partition] of partitions.entries()) {
    if (index === heldPartition) heldFrom = sessions.length;
    if (index === stalledPartition) {
      // Kept flat and longest first, like the Awaiting queue above it and for the same reason.
      stalledSpan = { startIndex: sessions.length, length: partition.length };
      sessions.push(...partition);
      continue;
    }
    if (index === awaitingPartition) {
      awaitingSpan = { startIndex: sessions.length, length: partition.length };
      // The Awaiting section is a deadline queue, so it keeps its soonest-due order even with
      // repository grouping on: a repository span, or a run cluster, would pull one
      // repository's later deadline ahead of another's sooner one. Each card names its own
      // repository and run, so nothing is lost by not framing them here.
      sessions.push(...partition);
      continue;
    }
    // Repositories partition INSIDE the free/held split and OUTSIDE the run clustering, which
    // is the only order the three can compose in. Outside the held split, a repository span
    // would straddle the boundary and swallow the section rule, exactly as a run cluster
    // would. Inside the run clustering, a run's members would be split by a repository they
    // all share. So a repository is grouped four times for a repository whose sessions are
    // spread across three tone columns and both sides of one boundary - and each header's own
    // rollup is what ties those parts back together.
    for (const bucket of repoPartition(partition, byRepo)) {
      if (bucket.repoRoot !== null) {
        repos.push({
          repoRoot: bucket.repoRoot,
          startIndex: sessions.length,
          length: bucket.sessions.length,
        });
      }
      const run = clusterPartition(bucket.sessions);
      for (const cluster of run.clusters) {
        clusters.push({ ...cluster, startIndex: cluster.startIndex + sessions.length });
      }
      sessions.push(...run.sessions);
    }
  }
  return {
    ...group, sessions, clusters, repos, heldFrom, awaiting: awaitingSpan,
    awaitingCount: awaitingPart.length + pinnedAwaiting,
    stalled: stalledSpan,
  };
}

/**
 * One partition split into repository buckets, in first-appearance order, unowned last.
 *
 * With `byRepo` off this is one bucket carrying the whole partition under a null root, which
 * is what makes the surrounding loop a no-op relative to the previous implementation: one
 * `clusterPartition` call over the same array, and `repos` left empty.
 *
 * First-appearance order rather than alphabetical, so a repository lands where its
 * highest-priority member already sat - the same "smallest move" rule `clusterPartition` uses
 * for a run. Within a bucket the baseline order is preserved untouched, so the alphabetical
 * reading order an operator already has inside a repository is not disturbed.
 *
 * The null bucket is emitted LAST and carries no span. A session outside a repository has no
 * repository to be grouped under, and inventing an "(none)" heading for it would be a frame
 * around the one thing these sessions have in common, which is nothing.
 */
interface RepoBucket {
  repoRoot: string | null;
  sessions: Session[];
}

function repoPartition(partition: readonly Session[], byRepo: boolean): RepoBucket[] {
  if (!byRepo) return [{ repoRoot: null, sessions: [...partition] }];

  const buckets = new Map<string, Session[]>();
  const unowned: Session[] = [];
  for (const session of partition) {
    if (session.repoRoot === null || !taskHasRepository(session.task ?? {})) {
      unowned.push(session);
      continue;
    }
    const existing = buckets.get(session.repoRoot);
    if (existing) existing.push(session);
    else buckets.set(session.repoRoot, [session]);
  }

  // Annotated rather than inferred, so appending the null bucket below needs no cast. A `Map`'s
  // iteration order is insertion order, which is what makes this first-appearance order.
  const out: RepoBucket[] = [...buckets].map(([repoRoot, sessions]) => ({ repoRoot, sessions }));
  if (unowned.length > 0) out.push({ repoRoot: null, sessions: unowned });
  return out;
}

/** One contiguous run of sessions, with the siblings of one run pulled together. */
function clusterPartition(
  input: readonly Session[],
): { sessions: Session[]; clusters: FleetClusterSpan[] } {
  // Keyed by kind AND id, so an ensemble run id could never collide with a pipeline run key.
  // They cannot today - one is a uuid, the other a unit-separated triple - but a bucket map
  // that relies on two vocabularies staying disjoint is one nobody would think to check.
  const buckets = new Map<string, Session[]>();
  const slots: (Session | Session[])[] = [];
  for (const session of input) {
    const cluster = clusterOf(session);
    if (cluster === null) {
      slots.push(session);
      continue;
    }
    const key = `${cluster.kind}:${cluster.runId}`;
    const existing = buckets.get(key);
    if (existing) {
      existing.push(session);
      continue;
    }
    const bucket = [session];
    buckets.set(key, bucket);
    slots.push(bucket);
  }

  const sessions: Session[] = [];
  const clusters: FleetClusterSpan[] = [];
  for (const slot of slots) {
    if (!Array.isArray(slot)) {
      sessions.push(slot);
      continue;
    }
    // Ordinal first, which is the ensemble's own vocabulary and the only order its header's
    // counts read against. A pipeline's members have none - the engine runs one step at a
    // time, so a frame with two of them is two agents in one worktree - and fall through to
    // the baseline tiebreak, which is what the group was already sorted by.
    slot.sort(
      (a, b) =>
        (a.task?.ensemble?.ordinal ?? 0) - (b.task?.ensemble?.ordinal ?? 0) ||
        a.name.localeCompare(b.name) ||
        a.pid - b.pid,
    );
    const cluster = clusterOf(slot[0]!)!;
    clusters.push({ ...cluster, startIndex: sessions.length, length: slot.length });
    sessions.push(...slot);
  }
  return { sessions, clusters };
}
