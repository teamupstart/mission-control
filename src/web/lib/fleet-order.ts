import { taskHasRepository } from "@shared/task.ts";
import type { Session } from "@shared/types.ts";
import type {
  FleetClusterKind,
  FleetColumn,
  FleetOrder,
  FleetToneGroup,
} from "@shared/inbox/index.ts";

// The fleet ordering and the Board's column assignment live in `@shared/inbox/columns.ts`,
// browser-safe and React-free, so the daemon can place a fleet exactly as the Board does. This module
// keeps the render helpers that expand an order into rows, and re-exports the rest so web imports
// do not churn.
export {
  BLOCKED_LABEL,
  blockedDrawingOf,
  boardColumnCount,
  boardColumnCounts,
  fleetColumnOf,
  fleetColumns,
  orderBoard,
  orderSessions,
  stalledInOrder,
  type BlockedDrawing,
  type BoardColumnCount,
  type BoardColumnCounts,
  type BoardOrderInputs,
  type FleetClusterKind,
  type FleetClusterSpan,
  type FleetColumn,
  type FleetColumnId,
  type FleetOrder,
  type FleetRepoSpan,
  type FleetToneGroup,
} from "@shared/inbox/index.ts";

/**
 * The Idle head's split, for the Board column head and the console rail head alike: how many are
 * awaiting (pinned residents included), how many are free whenever anything is awaiting or held,
 * and how many are held when anything is. Free never counts an awaiting session, wherever its
 * card sits. `free` null means the group is one kind of thing and the head draws one number.
 */
export function idleHeadCounts(group: FleetToneGroup): {
  awaiting: number;
  free: number | null;
  /** Null when nothing is stalled, so the head draws no stalled pill. */
  stalled: number | null;
  held: number | null;
} {
  const stalled = group.stalled?.length ?? null;
  if (group.heldFrom === null && stalled === null) {
    // Nothing held, but some awaiting: the total beside "N awaiting" would not say how many
    // can take work, so the rest are counted as free, exactly as the Free rules below count them.
    return group.awaitingCount > 0
      ? { awaiting: group.awaitingCount, free: group.sessions.length - group.awaitingCount, stalled: null, held: null }
      : { awaiting: 0, free: null, stalled: null, held: null };
  }
  // Pinned and awaiting sessions all sit before the stalled span and `heldFrom`, never in either.
  const freeEnd = group.stalled?.startIndex ?? group.heldFrom ?? group.sessions.length;
  return {
    awaiting: group.awaitingCount,
    free: freeEnd - group.awaitingCount,
    stalled,
    held: group.heldFrom === null ? null : group.sessions.length - group.heldFrom,
  };
}

/**
 * One tone group's rendered order, as alternating loose sessions and framed clusters.
 *
 * Derived rather than stored so a view cannot draw a frame around a different set of rows than
 * the span says: this is the single expansion of `(sessions, clusters)` into what the board and
 * the two rails render.
 */
export type FleetBlock =
  | { kind: "session"; session: Session }
  | {
      kind: "cluster";
      /** Which header the view draws over this frame. See `FleetClusterKind`. */
      cluster: FleetClusterKind;
      runId: string;
      /**
       * The React key for this frame, computed HERE because `runId` alone is not one: a run
       * with one free member and one held member clusters once per side of the boundary (see
       * `clusterGroup`), and two frames keyed by the same run collide - React matches one
       * fiber and remounts or misassigns the other's header and disclosure state. The first
       * member's id disambiguates, and is as stable as the span itself.
       */
      key: string;
      sessions: Session[];
    };

export type FleetRailSection =
  | { kind: "tone"; group: FleetToneGroup }
  | { kind: "blocked"; sessions: Session[] };

/**
 * One column's rail sections, top to bottom: the Blocked group sits after Needs you for the
 * In Needs you and Own column placements and at the top of Idle for At the top of Idle - the
 * same relative place the Board draws it, so the Console rail mirrors the Board and the
 * drilled-in column morphs into the rail it already resembles. An empty Blocked group is left
 * out; an empty tone group is kept, because whether to draw one is the view's decision.
 */
export function fleetRailSections(column: FleetColumn): FleetRailSection[] {
  const blocked: FleetRailSection[] = column.blocked.length > 0
    ? [{ kind: "blocked", sessions: column.blocked }]
    : [];
  if (column.group === null) return blocked;
  const tone: FleetRailSection = { kind: "tone", group: column.group };
  return column.id === "idle" ? [...blocked, tone] : [tone, ...blocked];
}

/**
 * How many sessions each repository has on the WHOLE board, by root.
 *
 * The denominator in a repository header's `2 of 7`. It has to be counted across every tone
 * group, because the number's entire job is to say that the frame in front of you is a PART -
 * a repository whose sessions are spread over three columns is framed three times, and a
 * header stating only its own three cards would report each part as the whole and leave an
 * operator with no hint that the rest exists.
 *
 * Over `order.sessions`, which is the flat fleet AFTER filtering: the nav-bar filter is applied
 * before `orderSessions` runs, so this counts what is on screen rather than what exists. That
 * is the honest reading of "on this board" - a header claiming 7 while a filter shows 2 would
 * be describing a board nobody is looking at.
 */
export function repoSessionTotals(order: FleetOrder): ReadonlyMap<string, number> {
  const totals = new Map<string, number>();
  for (const session of order.sessions) {
    if (session.repoRoot === null || !taskHasRepository(session.task ?? {})) continue;
    totals.set(session.repoRoot, (totals.get(session.repoRoot) ?? 0) + 1);
  }
  return totals;
}

/**
 * What to call a cluster before its run's SSE summary has arrived.
 *
 * Taken from the member link, which is the only thing guaranteed to be there the instant a
 * cluster exists: the link rides on the session's own task summary, while the run summary is a
 * separate collection that can land a tick later. A header that waited for it would flicker a
 * frame in and out around tiles that never moved.
 */
export function clusterFallbackLabel(session: Session): string {
  return session.task?.ensemble?.strategyLabel ?? "Ensemble";
}

/**
 * A tone group expanded into what a view draws, loose rows and framed clusters in order.
 *
 * A single-member cluster still gets a frame: the member may be the only one of its run in
 * THIS column (the tone-boundary rule above), and the header is precisely what says so.
 */
export function fleetBlocks(group: FleetToneGroup): FleetBlock[] {
  const spanAt = new Map(group.clusters.map((c) => [c.startIndex, c]));
  const blocks: FleetBlock[] = [];
  for (let i = 0; i < group.sessions.length; ) {
    const span = spanAt.get(i);
    if (span) {
      const members = group.sessions.slice(i, i + span.length);
      blocks.push({
        kind: "cluster",
        cluster: span.kind,
        runId: span.runId,
        key: `cluster-${span.kind}-${span.runId}-${members[0]!.id}`,
        sessions: members,
      });
      i += span.length;
      continue;
    }
    blocks.push({ kind: "session", session: group.sessions[i]! });
    i += 1;
  }
  return blocks;
}

/**
 * A rendered row of a tone group: a section rule, a repository frame, a loose session, or a
 * framed run cluster.
 *
 * The repository row NESTS its blocks rather than being a heading followed by siblings, because
 * the frame that draws it has to contain them - a heading row plus flat siblings could not
 * express "these cards are inside this box", and a view left to infer the end of a group from
 * where the next heading starts is a view that can draw the box around the wrong cards.
 */
export type FleetRow =
  | { kind: "section"; section: "free" | "held" | "awaiting" | "stalled"; count: number }
  | {
      kind: "repo";
      repoRoot: string;
      /**
       * The React key, computed here for the reason a cluster's is: `repoRoot` alone is not
       * one. A repository is framed once per tone column and once per side of the free/held
       * boundary, so up to four rows share a root, and two frames keyed the same collide -
       * React matches one fiber and the other inherits its collapse state. The tone and the
       * first member's id disambiguate, and are as stable as the span itself.
       *
       * That per-ROW identity is also what makes collapsing safe: collapsing a repository in
       * the idle column must not fold away the card of its sibling that is waiting for you in
       * "needs you", which a key on the root alone would do.
       */
      key: string;
      blocks: FleetBlock[];
    }
  | FleetBlock;

/**
 * `fleetBlocks` with the free/held section rules laid in at the boundary.
 *
 * The single expansion of `(sessions, clusters, heldFrom)` into rows, so the board column and
 * the console rail cannot draw the rule in different places - they sit either side of the
 * board's drill-in morph, where a disagreement would read as the fleet regrouping when only the
 * layout moved.
 *
 * Counts SESSIONS while walking blocks, because `heldFrom` indexes `sessions` and a cluster
 * occupies several of them. The walk can only ever land exactly ON the boundary rather than
 * stepping past it, and that is a property of `orderSessions` partitioning BEFORE it clusters:
 * a cluster straddling the boundary would swallow the rule entirely. Pinned by test.
 *
 * A group with no held sessions returns its blocks unchanged and gains no rules - a "free"
 * heading over a column where nothing is held would be labelling the absence of a distinction.
 */
export function fleetRows(group: FleetToneGroup): FleetRow[] {
  const blocks = fleetBlocks(group);
  const heldFrom = group.heldFrom;
  const awaiting = group.awaiting;
  const stalled = group.stalled;
  // One kind of thing, drawn without rules: nothing held, nothing waiting (a pinned resident in a
  // wait counts, though it has no span of its own) and no repository frames.
  if (
    heldFrom === null && stalled === null && awaiting === null && group.awaitingCount === 0
    && group.repos.length === 0
  ) return blocks;
  // The Awaiting rule sits on its span, and the free rule moves to where the span ends: the
  // cards below an Awaiting section are the ones that are not waiting on anything, so they are
  // labelled whether or not anything is held. With no awaiting span the free rule sits at the
  // top, after any pinned residents in a wait, whenever something is held or such a resident is
  // waiting, so the head's "N free" always has a rule over exactly those cards.
  const awaitingEnd = awaiting ? awaiting.startIndex + awaiting.length : null;
  // Free runs up to the Stalled span when there is one, else up to the held split.
  const freeEnd = stalled?.startIndex ?? heldFrom ?? group.sessions.length;
  const split = heldFrom !== null || stalled !== null;
  const pinnedAwaiting = group.awaitingCount - (awaiting?.length ?? 0);

  const repoAt = new Map(group.repos.map((span) => [span.startIndex, span]));
  const rows: FleetRow[] = [];
  // Two cursors, because a repository row swallows several blocks: `index` counts SESSIONS,
  // which is what `heldFrom` and every span index are stated in, and `at` walks the block
  // array. Counting only blocks would put the rules and the frames in the wrong places the
  // moment a run cluster occupied more than one session, which is every cluster.
  let index = 0;
  let at = 0;
  const step = (block: FleetBlock): number => (block.kind === "session" ? 1 : block.sessions.length);
  while (at < blocks.length) {
    // Pinned residents that are free sit above the Awaiting rule, after any pinned residents in
    // a wait: they get a Free rule of their own, so every free card sits under a Free rule and
    // the rules' counts add up to the head's free count.
    if (awaiting && index === pinnedAwaiting && awaiting.startIndex > pinnedAwaiting) {
      rows.push({ kind: "section", section: "free", count: awaiting.startIndex - pinnedAwaiting });
    }
    if (awaiting && index === awaiting.startIndex) {
      rows.push({ kind: "section", section: "awaiting", count: awaiting.length });
    }
    if (awaitingEnd !== null && index === awaitingEnd && freeEnd > awaitingEnd) {
      rows.push({ kind: "section", section: "free", count: freeEnd - awaitingEnd });
    }
    // Pinned residents inside a wait lead the group as their own partition (`clusterGroup`) and
    // are not free, so with no Awaiting span the Free rule starts after them and counts only what
    // follows, up to the held split.
    if (
      awaitingEnd === null && index === pinnedAwaiting && (split || pinnedAwaiting > 0)
      && freeEnd > pinnedAwaiting
    ) {
      rows.push({ kind: "section", section: "free", count: freeEnd - pinnedAwaiting });
    }
    if (stalled && index === stalled.startIndex) {
      rows.push({ kind: "section", section: "stalled", count: stalled.length });
    }
    if (heldFrom !== null && index === heldFrom) {
      rows.push({ kind: "section", section: "held", count: group.sessions.length - heldFrom });
    }
    const span = repoAt.get(index);
    if (span) {
      // The frame's own blocks, taken by session count rather than by block count for the
      // reason above. The walk can only land exactly ON the span's end, because a repository
      // partitions before the run clustering does - a cluster straddling a repository boundary
      // cannot exist, so this never steps past `end` and leaves a block orphaned.
      const key = `repo-${group.tone}-${span.repoRoot}-${group.sessions[span.startIndex]!.id}`;
      const end = index + span.length;
      const inner: FleetBlock[] = [];
      while (index < end) {
        const block = blocks[at]!;
        inner.push(block);
        index += step(block);
        at += 1;
      }
      rows.push({ kind: "repo", repoRoot: span.repoRoot, key, blocks: inner });
      continue;
    }
    const block = blocks[at]!;
    rows.push(block);
    index += step(block);
    at += 1;
  }
  return rows;
}
