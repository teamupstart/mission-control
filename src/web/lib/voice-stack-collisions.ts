import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { voiceCardSurfaceCategory, type VoiceInWindowZone } from "@shared/voice.ts";
import { voiceCardCanExpire, type VoiceCard } from "@shared/voice-routing.ts";
import type { DashboardVoiceCard } from "./voice-card-clock.ts";

export const MIN_STACK_HEIGHT = 72;
export const MIN_OPERABLE_LANE_HEIGHT = 44;
export const MIN_OPERABLE_LANE_WIDTH = 72;
export const STACK_GAP = 8;
export const VIEWPORT_EDGE = 12;
export const VIEWPORT_VERTICAL_EDGE = 8;
export const RESTING_MIC_LEFT = 12;
export const RESTING_MIC_RIGHT = 48;
export const RESTING_MIC_HEIGHT = 36;
export const MIC_EXPANDED_MAX_WIDTH = 220;
export const MIC_EXPANDED_RIGHT = RESTING_MIC_LEFT + MIC_EXPANDED_MAX_WIDTH; // 232px
export const COMPACT_RESTORE_HYSTERESIS = 16;
export const COMPACT_TRIM_MIN_WIDTH = 180;

const UNAVAILABLE = "The selected session is unavailable.";

/**
 * Pure predicate deciding whether a settled error/notice card renders in the compact horizontal
 * pill/bar shape at Top center (`surface === "pill"` or in-window `zone === "top-center"`),
 * vs. expanding to a full card for preserved transcript words, Relaunch/follow-up offers, or splits.
 */
export function isCompactTopCenterNotice(
  card: Pick<VoiceCard, "state" | "reason" | "parts" | "candidates" | "detail" | "mentions">,
): boolean {
  if (voiceCardSurfaceCategory(card) !== "notices") return false;
  if (!voiceCardCanExpire(card)) return false;
  if (card.parts.length > 1 || (card.mentions?.length ?? 0) > 0) return false;
  const first = card.parts[0];
  if (card.state === "not-running") {
    return !first?.target || first.detail === UNAVAILABLE;
  }
  if (card.reason === "resend-expired" && first) return false;
  if (card.reason === "unaddressed-hold" && card.detail && first?.text) return false;
  if (card.reason === "not-sent" && card.detail && first?.text) return false;
  if (card.reason === "focus-notice" && card.detail) {
    if (first?.text) return false;
    if (first?.target?.kind === "resident" && first.target.state === "not-running") return false;
  }
  return true;
}

export function isWideVoiceCard(
  card: Pick<VoiceCard, "state" | "parts" | "mentions">,
): boolean {
  return card.state === "held"
    || card.state === "not-running"
    || card.state === "unsure"
    || card.parts.length > 1
    || (card.mentions?.length ?? 0) > 0;
}

export function isTopCenterPillCard(
  card: Pick<VoiceCard, "state" | "reason" | "parts" | "candidates" | "detail" | "mentions">,
): boolean {
  const simple = card.parts.length <= 1
    && !(card.mentions?.length)
    && !["voice-answer", "question-notice", "inbox-action"].includes(card.reason);
  if (simple && (card.state === "pending" || card.state === "sent" || card.state === "queued")) {
    return true;
  }
  return isCompactTopCenterNotice(card);
}

export interface OverlayBox {
  left: number;
  right: number;
  top: number;
  bottom: number;
}

export interface ActiveInWindowStackDescriptor {
  zone: VoiceInWindowZone;
  cards: readonly DashboardVoiceCard[];
  hasMuteFailure: boolean;
  /** Highest contained category priority from `VOICE_SURFACE_CATEGORY_PRIORITY`. */
  priority: number;
}

export interface SolverLogicalStackInput {
  zone: VoiceInWindowZone;
  wide: boolean;
  topCenterPill: boolean;
  priority: number;
  naturalHeight: number;
}

export interface VoiceStackCollisionSolverInput {
  viewportWidth: number;
  viewportHeight: number;
  safeTop: number;
  safeBottom: number;
  hasFloatingMic: boolean;
  hasStatusLine: boolean;
  topOverlays: readonly OverlayBox[];
  stacks: readonly SolverLogicalStackInput[];
  previouslyCompactZones?: ReadonlySet<VoiceInWindowZone>;
}

export interface PlacedZoneLayout {
  zone: VoiceInWindowZone;
  edge: "top" | "bottom";
  left: number;
  right: number;
  top: number;
  bottom: number;
  /** Viewport y coordinate for top-anchored stacks (`--voice-stack-collision-top`). */
  collisionTop?: number;
  /** CSS `bottom` offset (`viewportHeight - bottom`) for bottom-anchored stacks (`--voice-stack-collision-bottom`). */
  collisionBottom?: number;
  maxHeight: number;
  placedHeight: number;
}

export interface CompactLaneLayout {
  id: string;
  zones: readonly VoiceInWindowZone[];
  left: number;
  width: number;
  right: number;
  top: number;
  bottom: number;
  maxHeight: number;
  dockMicBottom: boolean;
  intersectsFloatingMic: boolean;
}

export interface VoiceStackCollisionResult {
  zones: ReadonlyMap<VoiceInWindowZone, PlacedZoneLayout>;
  compactLanes: readonly CompactLaneLayout[];
  dockMicBottom: boolean;
  suppressMicExpand: boolean;
  effectiveMicTop: number;
  undockedMicTop: number;
  compactZones: ReadonlySet<VoiceInWindowZone>;
}

const TOP_TIE_ORDER: Record<VoiceInWindowZone, number> = {
  "top-center": 0,
  "top-right": 1,
  "top-left": 2,
  "bottom-right": 3,
  "bottom-left": 4,
};

const BOTTOM_TIE_ORDER: Record<VoiceInWindowZone, number> = {
  "bottom-right": 0,
  "bottom-left": 1,
  "top-center": 2,
  "top-right": 3,
  "top-left": 4,
};

interface CanonicalStack extends SolverLogicalStackInput {
  edge: "top" | "bottom";
  width: number;
  canonicalLeft: number;
  canonicalRight: number;
  baseTop: number;
  baseBottom: number;
}

function clamp(value: number, min: number, max: number): number {
  if (max < min) return min;
  return Math.max(min, Math.min(max, value));
}

function horizontallyConflicts(
  aLeft: number,
  aRight: number,
  bLeft: number,
  bRight: number,
): boolean {
  return aLeft < bRight + STACK_GAP && bLeft < aRight + STACK_GAP;
}

function distributeSeparateBudgets(
  stacks: readonly CanonicalStack[],
  avail: number,
): Map<VoiceInWindowZone, number> {
  const n = stacks.length;
  const budgets = new Map<VoiceInWindowZone, number>();
  if (n === 0) return budgets;
  const floorVal = Math.min(110, Math.floor(avail / n));
  const ordered = [...stacks].sort((a, b) =>
    b.priority - a.priority
    || (a.edge === "top" ? TOP_TIE_ORDER[a.zone] - TOP_TIE_ORDER[b.zone] : BOTTOM_TIE_ORDER[a.zone] - BOTTOM_TIE_ORDER[b.zone]),
  );

  // Start every stack at least at MIN_STACK_HEIGHT, bounded above by floorVal for short stacks.
  let used = 0;
  const overflowing: CanonicalStack[] = [];
  for (const s of ordered) {
    if (s.naturalHeight <= floorVal) {
      const alloc = Math.max(MIN_STACK_HEIGHT, Math.min(floorVal, Math.ceil(s.naturalHeight)));
      budgets.set(s.zone, alloc);
      used += alloc;
    } else {
      budgets.set(s.zone, floorVal);
      used += floorVal;
      overflowing.push(s);
    }
  }

  let remaining = Math.max(0, Math.floor(avail - used));

  // Water-filling across stacks that still need height above their current allocation.
  let hungry = overflowing.filter((s) => s.naturalHeight > (budgets.get(s.zone) ?? 0));
  while (remaining > 0 && hungry.length > 0) {
    const totalDemand = hungry.reduce((sum, s) => sum + (s.naturalHeight - (budgets.get(s.zone) ?? 0)), 0);
    if (totalDemand <= 0) break;
    let allocatedThisRound = 0;
    const nextHungry: CanonicalStack[] = [];
    for (const s of hungry) {
      const cur = budgets.get(s.zone) ?? 0;
      const demand = Math.ceil(s.naturalHeight - cur);
      const share = Math.min(demand, Math.floor((remaining * demand) / totalDemand));
      if (share > 0) {
        budgets.set(s.zone, cur + share);
        allocatedThisRound += share;
      }
      if (cur + share < Math.ceil(s.naturalHeight)) {
        nextHungry.push(s);
      }
    }
    remaining -= allocatedThisRound;
    if (allocatedThisRound === 0) {
      // Distribute leftover rounding pixels 1px at a time by priority.
      for (const s of nextHungry) {
        if (remaining <= 0) break;
        const cur = budgets.get(s.zone) ?? 0;
        if (cur < Math.ceil(s.naturalHeight)) {
          budgets.set(s.zone, cur + 1);
          remaining--;
        }
      }
      break;
    }
    hungry = nextHungry;
  }

  // If surplus remains after every stack fits its natural height, spread it cleanly so stacks can
  // grow slightly before re-budgeting without exceeding `avail`.
  if (remaining > 0) {
    const extraEach = Math.floor(remaining / n);
    let extraRem = remaining - extraEach * n;
    for (const s of ordered) {
      const cur = budgets.get(s.zone) ?? MIN_STACK_HEIGHT;
      const bonus = extraEach + (extraRem > 0 ? 1 : 0);
      if (extraRem > 0) extraRem--;
      budgets.set(s.zone, cur + bonus);
    }
  }

  return budgets;
}

interface WorkingColumn {
  stacks: CanonicalStack[];
}

interface SolvedColumn {
  stacks: CanonicalStack[];
  columnLeft: number;
  columnRight: number;
  columnTop: number;
  columnBottom: number;
  compactLane: boolean;
  dockMicBottom: boolean;
  intersectsFloatingMic: boolean;
  // Separate mode
  placedZones: PlacedZoneLayout[];
  // Compact lane mode
  lane?: CompactLaneLayout;
  // Requested right-neighbor merge from Case 2b
  wantsRightMerge: boolean;
  // Effective placed horizontal span for separation check
  placedLeft: number;
  placedRight: number;
}

/**
 * Pure deterministic 6-zone collision solver implementing Steps A-D of
 * `docs/plans/voice-surface-placement/phase-3-runtime-positioning-collisions-and-electron.md`.
 */
export function solveVoiceStackCollisions(
  input: VoiceStackCollisionSolverInput,
): VoiceStackCollisionResult {
  const {
    viewportWidth,
    viewportHeight,
    safeTop,
    safeBottom,
    hasFloatingMic,
    hasStatusLine,
    topOverlays,
    stacks: rawStacks,
    previouslyCompactZones = new Set<VoiceInWindowZone>(),
  } = input;

  const viewportRight = Math.max(VIEWPORT_EDGE, viewportWidth - VIEWPORT_EDGE);
  const undockedMicTop = viewportHeight - (hasStatusLine ? 38 : 12) - RESTING_MIC_HEIGHT;

  // Step A: Canonical horizontal intervals and overlay-cleared base anchors for EVERY logical stack.
  const canonicalStacks: CanonicalStack[] = rawStacks.map((s) => {
    const targetWidth = s.wide || (s.zone === "top-center" && s.topCenterPill) ? 356 : 300;
    const width = Math.max(0, Math.min(targetWidth, Math.max(0, viewportWidth - 2 * VIEWPORT_EDGE)));
    let canonicalLeft: number;
    if (s.zone === "top-left" || s.zone === "bottom-left") {
      canonicalLeft = VIEWPORT_EDGE;
    } else if (s.zone === "top-center") {
      canonicalLeft = Math.round((viewportWidth - width) / 2);
    } else {
      canonicalLeft = viewportRight - width;
    }
    const canonicalRight = canonicalLeft + width;
    const edge: "top" | "bottom" = s.zone.startsWith("top-") ? "top" : "bottom";

    let baseTop = safeTop;
    if (edge === "top") {
      for (const overlay of topOverlays) {
        if (horizontallyConflicts(canonicalLeft, canonicalRight, overlay.left, overlay.right)) {
          baseTop = Math.max(baseTop, Math.ceil(overlay.bottom) + STACK_GAP);
        }
      }
    }

    let baseBottom = safeBottom;
    if (edge === "bottom" && hasFloatingMic) {
      if (horizontallyConflicts(canonicalLeft, canonicalRight, RESTING_MIC_LEFT, RESTING_MIC_RIGHT)) {
        baseBottom = Math.min(baseBottom, undockedMicTop - STACK_GAP);
      }
    }

    return {
      ...s,
      naturalHeight: Math.max(1, s.naturalHeight),
      edge,
      width,
      canonicalLeft,
      canonicalRight,
      baseTop,
      baseBottom,
    };
  });

  if (canonicalStacks.length === 0) {
    return {
      zones: new Map(),
      compactLanes: [],
      dockMicBottom: false,
      suppressMicExpand: false,
      effectiveMicTop: undockedMicTop,
      undockedMicTop,
      compactZones: new Set(),
    };
  }

  // Step B: Connected horizontal conflict columns under 8px-padded overlap.
  const visited = new Set<number>();
  let columns: WorkingColumn[] = [];
  for (let i = 0; i < canonicalStacks.length; i++) {
    if (visited.has(i)) continue;
    const component: CanonicalStack[] = [];
    const queue = [i];
    visited.add(i);
    while (queue.length > 0) {
      const idx = queue.shift()!;
      const cur = canonicalStacks[idx]!;
      component.push(cur);
      for (let j = 0; j < canonicalStacks.length; j++) {
        if (visited.has(j)) continue;
        const other = canonicalStacks[j]!;
        if (horizontallyConflicts(cur.canonicalLeft, cur.canonicalRight, other.canonicalLeft, other.canonicalRight)) {
          visited.add(j);
          queue.push(j);
        }
      }
    }
    columns.push({ stacks: component });
  }

  const sortColumns = (cols: WorkingColumn[]) =>
    cols.sort((a, b) =>
      Math.min(...a.stacks.map((s) => s.canonicalLeft)) - Math.min(...b.stacks.map((s) => s.canonicalLeft)),
    );
  sortColumns(columns);

  // Step C: Solve each column with fixed-point merge guard (at most N iterations).
  let solvedColumns: SolvedColumn[] = [];
  const maxIterations = canonicalStacks.length + 1;

  for (let iter = 0; iter < maxIterations; iter++) {
    solvedColumns = columns.map((col, colIdx) => {
      const hasRightNeighbor = colIdx < columns.length - 1;
      const columnLeft = Math.min(...col.stacks.map((s) => s.canonicalLeft));
      const columnRight = Math.max(...col.stacks.map((s) => s.canonicalRight));
      const columnIntersectsFloatingMic = hasFloatingMic
        && horizontallyConflicts(columnLeft, columnRight, RESTING_MIC_LEFT, RESTING_MIC_RIGHT);

      const topStacks = col.stacks
        .filter((s) => s.edge === "top")
        .sort((a, b) => b.priority - a.priority || TOP_TIE_ORDER[a.zone] - TOP_TIE_ORDER[b.zone]);
      const bottomStacks = col.stacks
        .filter((s) => s.edge === "bottom")
        .sort((a, b) => b.priority - a.priority || BOTTOM_TIE_ORDER[a.zone] - BOTTOM_TIE_ORDER[b.zone]);

      const nTop = topStacks.length;
      const nBottom = bottomStacks.length;
      const nTotal = nTop + nBottom;

      const columnTop = nTop > 0
        ? Math.max(safeTop, ...topStacks.map((s) => s.baseTop))
        : safeTop;
      const micBottomBound = columnIntersectsFloatingMic
        ? Math.min(safeBottom, undockedMicTop - STACK_GAP)
        : safeBottom;
      const columnBottom = nBottom > 0
        ? Math.min(micBottomBound, ...bottomStacks.map((s) => s.baseBottom))
        : micBottomBound;
      const columnUsableHeight = Math.max(0, columnBottom - columnTop);
      const requiredForSeparate = nTotal * MIN_STACK_HEIGHT + STACK_GAP * Math.max(0, nTotal - 1);
      const wasCompact = col.stacks.some((s) => previouslyCompactZones.has(s.zone));
      const restoreThreshold = requiredForSeparate + (wasCompact ? COMPACT_RESTORE_HYSTERESIS : 0);

      // Branch 1: Separate stacks fit
      if (columnUsableHeight >= restoreThreshold) {
        const avail = columnUsableHeight - STACK_GAP * Math.max(0, nTotal - 1);
        const budgets = distributeSeparateBudgets(col.stacks, avail);
        const placedZones: PlacedZoneLayout[] = [];

        // Top-down anchors from columnTop
        const placedTop: PlacedZoneLayout[] = [];
        for (const s of topStacks) {
          const maxHeight = budgets.get(s.zone) ?? MIN_STACK_HEIGHT;
          const h = Math.min(s.naturalHeight, maxHeight);
          let top = columnTop;
          for (const prev of placedTop) {
            if (horizontallyConflicts(s.canonicalLeft, s.canonicalRight, prev.left, prev.right)) {
              top = Math.max(top, prev.bottom + STACK_GAP);
            }
          }
          const placed: PlacedZoneLayout = {
            zone: s.zone,
            edge: "top",
            left: s.canonicalLeft,
            right: s.canonicalRight,
            top,
            bottom: top + h,
            collisionTop: top,
            maxHeight,
            placedHeight: h,
          };
          placedTop.push(placed);
          placedZones.push(placed);
        }

        // Bottom-up anchors from columnBottom using min-top of intersecting higher-priority bottom stacks
        const placedBottom: PlacedZoneLayout[] = [];
        for (const s of bottomStacks) {
          const maxHeight = budgets.get(s.zone) ?? MIN_STACK_HEIGHT;
          const h = Math.min(s.naturalHeight, maxHeight);
          let bottom = columnBottom;
          for (const prev of placedBottom) {
            if (horizontallyConflicts(s.canonicalLeft, s.canonicalRight, prev.left, prev.right)) {
              bottom = Math.min(bottom, prev.top - STACK_GAP);
            }
          }
          const top = bottom - h;
          const placed: PlacedZoneLayout = {
            zone: s.zone,
            edge: "bottom",
            left: s.canonicalLeft,
            right: s.canonicalRight,
            top,
            bottom,
            collisionBottom: Math.max(0, viewportHeight - bottom),
            maxHeight,
            placedHeight: h,
          };
          placedBottom.push(placed);
          placedZones.push(placed);
        }

        return {
          stacks: col.stacks,
          columnLeft,
          columnRight,
          columnTop,
          columnBottom,
          compactLane: false,
          dockMicBottom: false,
          intersectsFloatingMic: columnIntersectsFloatingMic,
          placedZones,
          wantsRightMerge: false,
          placedLeft: columnLeft,
          placedRight: columnRight,
        };
      }

      // Branch 2: Idempotent compact lane fallback preserving .vi-floating
      const spanWidth = Math.max(0, columnRight - columnLeft);
      const maxStackWidth = Math.max(...col.stacks.map((s) => s.width));
      let laneWidth = Math.min(maxStackWidth, spanWidth, Math.max(0, viewportWidth - 2 * VIEWPORT_EDGE));
      let laneLeft = clamp(
        Math.round(columnLeft + (spanWidth - laneWidth) / 2),
        columnLeft,
        columnRight - laneWidth,
      );
      const intersectsFloatingMic = columnIntersectsFloatingMic;
      const heightA = intersectsFloatingMic
        ? Math.max(0, Math.min(safeBottom, undockedMicTop - STACK_GAP) - safeTop)
        : Math.max(0, safeBottom - safeTop);

      let dockMicBottom = false;
      let compactTop = safeTop;
      let compactBottom = safeBottom;
      let wantsRightMerge = false;

      if (!intersectsFloatingMic || heightA >= MIN_STACK_HEIGHT) {
        // Case 2a
        dockMicBottom = false;
        if (intersectsFloatingMic) {
          compactTop = safeTop;
          compactBottom = Math.min(safeBottom, undockedMicTop - STACK_GAP);
        } else if (safeBottom - safeTop >= MIN_OPERABLE_LANE_HEIGHT) {
          compactTop = safeTop;
          compactBottom = safeBottom;
        } else {
          compactTop = Math.max(VIEWPORT_VERTICAL_EDGE, Math.min(safeTop, safeBottom - MIN_OPERABLE_LANE_HEIGHT));
          compactBottom = Math.min(
            viewportHeight - VIEWPORT_VERTICAL_EDGE,
            Math.max(safeBottom, compactTop + MIN_OPERABLE_LANE_HEIGHT),
          );
        }
      } else if (viewportRight - (RESTING_MIC_RIGHT + STACK_GAP) >= MIN_OPERABLE_LANE_WIDTH) {
        // Case 2b: side-shift right of resting .vi-floating
        dockMicBottom = false;
        laneLeft = Math.max(laneLeft, RESTING_MIC_RIGHT + STACK_GAP);
        if (hasRightNeighbor) {
          if (columnRight - laneLeft >= COMPACT_TRIM_MIN_WIDTH) {
            laneWidth = Math.min(laneWidth, columnRight - laneLeft);
          } else {
            wantsRightMerge = true;
          }
        } else {
          laneWidth = Math.min(laneWidth, Math.max(0, viewportRight - laneLeft));
        }
        if (safeBottom - safeTop >= MIN_OPERABLE_LANE_HEIGHT) {
          compactTop = safeTop;
          compactBottom = safeBottom;
        } else {
          compactTop = Math.max(VIEWPORT_VERTICAL_EDGE, Math.min(safeTop, safeBottom - MIN_OPERABLE_LANE_HEIGHT));
          compactBottom = Math.min(
            viewportHeight - VIEWPORT_VERTICAL_EDGE,
            Math.max(safeBottom, compactTop + MIN_OPERABLE_LANE_HEIGHT),
          );
        }
      } else {
        // Case 2c: ultra-narrow (viewportWidth < 140px)
        laneLeft = VIEWPORT_EDGE;
        laneWidth = Math.max(0, viewportWidth - 2 * VIEWPORT_EDGE);
        if (heightA >= MIN_OPERABLE_LANE_HEIGHT) {
          dockMicBottom = false;
          compactTop = safeTop;
          compactBottom = Math.min(safeBottom, undockedMicTop - STACK_GAP);
        } else {
          compactTop = VIEWPORT_VERTICAL_EDGE;
          dockMicBottom = undockedMicTop - STACK_GAP - compactTop < MIN_OPERABLE_LANE_HEIGHT;
          const localEffectiveMicTop = dockMicBottom
            ? viewportHeight - VIEWPORT_VERTICAL_EDGE - RESTING_MIC_HEIGHT
            : undockedMicTop;
          compactBottom = localEffectiveMicTop - STACK_GAP;
        }
      }

      // Final unconditional horizontal right clamp.
      laneWidth = Math.max(0, Math.min(laneWidth, Math.max(0, viewportRight - laneLeft)));
      const laneRight = laneLeft + laneWidth;
      const maxHeight = Math.max(0, compactBottom - compactTop);
      const zones = col.stacks.map((s) => s.zone);
      const lane: CompactLaneLayout = {
        id: zones.slice().sort().join("+"),
        zones,
        left: laneLeft,
        width: laneWidth,
        right: laneRight,
        top: compactTop,
        bottom: compactBottom,
        maxHeight,
        dockMicBottom,
        intersectsFloatingMic,
      };

      return {
        stacks: col.stacks,
        columnLeft,
        columnRight,
        columnTop,
        columnBottom,
        compactLane: true,
        dockMicBottom,
        intersectsFloatingMic,
        placedZones: [],
        lane,
        wantsRightMerge,
        placedLeft: laneLeft,
        placedRight: laneRight,
      };
    });

    // Check if any column needs a merge (Case 2b < 180px or post-collapse separation < 8px).
    let merged = false;
    const nextColumns: WorkingColumn[] = [];
    for (let i = 0; i < solvedColumns.length; i++) {
      const current = solvedColumns[i]!;
      if (i + 1 < solvedColumns.length) {
        const next = solvedColumns[i + 1]!;
        const overlapsNext = horizontallyConflicts(
          current.placedLeft,
          current.placedRight,
          next.placedLeft,
          next.placedRight,
        );
        if (current.wantsRightMerge || overlapsNext) {
          nextColumns.push({ stacks: [...current.stacks, ...next.stacks] });
          i++; // skip next
          merged = true;
          continue;
        }
      }
      nextColumns.push({ stacks: current.stacks });
    }
    if (!merged) break;
    columns = sortColumns(nextColumns);
  }

  // Step D: Collect final placements and compute unified .vi-floating attributes.
  const zonesMap = new Map<VoiceInWindowZone, PlacedZoneLayout>();
  const compactLanes: CompactLaneLayout[] = [];
  const compactZones = new Set<VoiceInWindowZone>();
  const finalPlacedSurfaces: OverlayBox[] = [];

  for (const col of solvedColumns) {
    if (col.compactLane && col.lane) {
      compactLanes.push(col.lane);
      for (const z of col.lane.zones) compactZones.add(z);
      finalPlacedSurfaces.push({
        left: col.lane.left,
        right: col.lane.right,
        top: col.lane.top,
        bottom: col.lane.bottom,
      });
    } else {
      for (const placed of col.placedZones) {
        zonesMap.set(placed.zone, placed);
        finalPlacedSurfaces.push({
          left: placed.left,
          right: placed.right,
          top: placed.top,
          bottom: placed.bottom,
        });
      }
    }
  }

  const anyDockMicBottom = solvedColumns.some((c) => c.dockMicBottom);
  const effectiveMicTop = anyDockMicBottom
    ? viewportHeight - VIEWPORT_VERTICAL_EDGE - RESTING_MIC_HEIGHT
    : undockedMicTop;
  const suppressMicExpand = hasFloatingMic && finalPlacedSurfaces.some(
    (rect) => rect.bottom > effectiveMicTop - STACK_GAP && rect.left < MIC_EXPANDED_RIGHT + STACK_GAP,
  );

  return {
    zones: zonesMap,
    compactLanes,
    dockMicBottom: anyDockMicBottom,
    suppressMicExpand,
    effectiveMicTop,
    undockedMicTop,
    compactZones,
  };
}

function measureTopOverlays(doc: Document): OverlayBox[] {
  const boxes: OverlayBox[] = [];
  for (const selector of [".speaker-overlay", ".settings-voice[data-settled]"]) {
    for (const el of doc.querySelectorAll<HTMLElement>(selector)) {
      const rect = el.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        boxes.push({ left: rect.left, right: rect.right, top: rect.top, bottom: rect.bottom });
      }
    }
  }
  return boxes;
}

function measureSafeBand(doc: Document, viewportHeight: number): { safeTop: number; safeBottom: number; hasFloatingMic: boolean; hasStatusLine: boolean } {
  const topbar = doc.querySelector<HTMLElement>("header.topbar");
  const edgeTab = doc.querySelector<HTMLElement>(".app > .vi-edge-line .vi-edge");
  const topChromeBottom = Math.max(
    topbar ? Math.ceil(topbar.getBoundingClientRect().bottom) : 0,
    edgeTab ? Math.ceil(edgeTab.getBoundingClientRect().bottom) : 0,
  );
  const safeTop = topChromeBottom > 0 ? topChromeBottom + STACK_GAP : VIEWPORT_EDGE;

  const statusLine = doc.querySelector<HTMLElement>(".app > .vi-status-line");
  const statusRect = statusLine?.getBoundingClientRect();
  const hasStatusLine = Boolean(statusRect && statusRect.height > 0);
  const safeBottom = hasStatusLine && statusRect
    ? Math.min(viewportHeight - VIEWPORT_EDGE, Math.floor(statusRect.top) - STACK_GAP)
    : viewportHeight - VIEWPORT_EDGE;

  const floatingMic = doc.querySelector<HTMLElement>(".app > .vi-floating");
  const hasFloatingMic = Boolean(floatingMic && floatingMic.getBoundingClientRect().height > 0);

  return { safeTop, safeBottom, hasFloatingMic, hasStatusLine };
}

function measureZoneNaturalHeight(doc: Document, zone: VoiceInWindowZone): number {
  const ownStack = doc.querySelector<HTMLElement>(`.voice-card-stack[data-zone="${zone}"]`);
  if (ownStack) {
    const height = ownStack.scrollHeight;
    if (height > 0) return height;
  }
  // When consolidated inside a compact lane, sum `[data-origin-zone="${zone}"]` item heights.
  const laneItems = doc.querySelectorAll<HTMLElement>(
    `.voice-card-stack[data-compact-lane="true"] [data-origin-zone="${zone}"]`,
  );
  if (laneItems.length > 0) {
    let total = 0;
    for (const item of laneItems) {
      total += item.offsetHeight || item.getBoundingClientRect().height;
    }
    total += STACK_GAP * Math.max(0, laneItems.length - 1);
    if (total > 0) return total;
  }
  return MIN_STACK_HEIGHT;
}

function sameCollisionResult(a: VoiceStackCollisionResult | null, b: VoiceStackCollisionResult): boolean {
  if (!a) return false;
  if (
    a.dockMicBottom !== b.dockMicBottom
    || a.suppressMicExpand !== b.suppressMicExpand
    || a.zones.size !== b.zones.size
    || a.compactLanes.length !== b.compactLanes.length
  ) {
    return false;
  }
  for (const [zone, layout] of a.zones) {
    const other = b.zones.get(zone);
    if (
      !other
      || other.collisionTop !== layout.collisionTop
      || other.collisionBottom !== layout.collisionBottom
      || other.maxHeight !== layout.maxHeight
    ) {
      return false;
    }
  }
  for (let i = 0; i < a.compactLanes.length; i++) {
    const la = a.compactLanes[i]!;
    const lb = b.compactLanes[i]!;
    if (
      la.id !== lb.id
      || la.left !== lb.left
      || la.width !== lb.width
      || la.top !== lb.top
      || la.maxHeight !== lb.maxHeight
      || la.dockMicBottom !== lb.dockMicBottom
      || la.zones.length !== lb.zones.length
      || la.zones.some((z, idx) => z !== lb.zones[idx])
    ) {
      return false;
    }
  }
  return true;
}

const useIsomorphicLayoutEffect = typeof document === "undefined" ? useEffect : useLayoutEffect;

/**
 * Live DOM hook wrapping `solveVoiceStackCollisions`.
 *
 * Always consumes logical `activeInWindowStacks` descriptors (even when a column is currently
 * consolidated into `[data-compact-lane="true"]`), measures fixed overlays and rendered card
 * heights, syncs `.app[data-voice-compact-mic-bottom]` and `.app[data-voice-mic-compact]`, and
 * returns the exact per-zone and compact-lane layout state.
 */
export function useVoiceStackCollisions(
  enabled: boolean,
  activeInWindowStacks: readonly ActiveInWindowStackDescriptor[],
): VoiceStackCollisionResult | null {
  const [result, setResult] = useState<VoiceStackCollisionResult | null>(null);
  const resultRef = useRef<VoiceStackCollisionResult | null>(null);
  const compactZonesRef = useRef<ReadonlySet<VoiceInWindowZone>>(new Set());
  const stacksRef = useRef(activeInWindowStacks);
  stacksRef.current = activeInWindowStacks;

  // Build a stable signature for descriptor changes (zones, card counts/ids/states, mute failure).
  const stackKey = enabled
    ? activeInWindowStacks
        .map((s) => `${s.zone}:${s.priority}:${s.hasMuteFailure ? 1 : 0}:${s.cards.map((c) => `${c.id}@${c.state}@${c.parts.length}`).join(",")}`)
        .join("|")
    : "";

  useIsomorphicLayoutEffect(() => {
    const doc = typeof document !== "undefined" ? document : null;
    const appEl = doc?.querySelector<HTMLElement>(".app") ?? null;
    if (!enabled || !doc || stacksRef.current.length === 0) {
      compactZonesRef.current = new Set();
      resultRef.current = null;
      appEl?.removeAttribute("data-voice-compact-mic-bottom");
      appEl?.removeAttribute("data-voice-mic-compact");
      setResult(null);
      return;
    }

    let disposed = false;
    let raf = 0;

    const syncAppAttrs = (next: VoiceStackCollisionResult) => {
      const target = doc.querySelector<HTMLElement>(".app");
      if (!target) return;
      if (next.dockMicBottom) target.setAttribute("data-voice-compact-mic-bottom", "true");
      else target.removeAttribute("data-voice-compact-mic-bottom");
      if (next.suppressMicExpand) target.setAttribute("data-voice-mic-compact", "true");
      else target.removeAttribute("data-voice-mic-compact");
    };

    const measure = () => {
      if (disposed) return;
      const view = doc.defaultView;
      if (!view) return;
      const viewportWidth = view.innerWidth;
      const viewportHeight = view.innerHeight;
      const { safeTop, safeBottom, hasFloatingMic, hasStatusLine } = measureSafeBand(doc, viewportHeight);
      const topOverlays = measureTopOverlays(doc);

      const logicalInputs: SolverLogicalStackInput[] = stacksRef.current.map((s) => ({
        zone: s.zone,
        wide: s.cards.some(isWideVoiceCard),
        topCenterPill: s.hasMuteFailure || s.cards.some(isTopCenterPillCard),
        priority: s.priority,
        naturalHeight: measureZoneNaturalHeight(doc, s.zone),
      }));

      const next = solveVoiceStackCollisions({
        viewportWidth,
        viewportHeight,
        safeTop,
        safeBottom,
        hasFloatingMic,
        hasStatusLine,
        topOverlays,
        stacks: logicalInputs,
        previouslyCompactZones: compactZonesRef.current,
      });

      compactZonesRef.current = next.compactZones;
      syncAppAttrs(next);
      if (!sameCollisionResult(resultRef.current, next)) {
        resultRef.current = next;
        setResult(next);
      }
    };

    const schedule = () => {
      if (disposed || raf) return;
      const view = doc.defaultView;
      if (!view) return;
      raf = view.requestAnimationFrame(() => {
        raf = 0;
        measure();
      });
    };

    const resizeObserver = new ResizeObserver(schedule);
    const observeTargets = () => {
      resizeObserver.disconnect();
      for (const selector of [
        ".voice-card-stack[data-zone]",
        ".voice-card-stack[data-compact-lane=\"true\"]",
        ".speaker-overlay",
        ".settings-voice[data-settled]",
        ".app > .vi-status-line",
        "header.topbar",
        ".app > .vi-edge-line",
      ]) {
        for (const el of doc.querySelectorAll(selector)) {
          resizeObserver.observe(el);
        }
      }
    };

    const mutationObserver = new MutationObserver(() => {
      observeTargets();
      schedule();
    });
    if (doc.body) {
      mutationObserver.observe(doc.body, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ["data-settled", "data-zone", "data-compact-lane", "hidden"],
      });
    }

    const view = doc.defaultView;
    const onResize = () => measure();
    view?.addEventListener("resize", onResize);

    observeTargets();
    measure();
    // Run one post-paint measure so newly mounted cards report their exact rendered scrollHeight.
    schedule();

    return () => {
      disposed = true;
      if (raf) view?.cancelAnimationFrame(raf);
      resizeObserver.disconnect();
      mutationObserver.disconnect();
      view?.removeEventListener("resize", onResize);
    };
  }, [enabled, stackKey]);

  return result;
}
