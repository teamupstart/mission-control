import { useCallback, useSyncExternalStore } from "react";
import {
  COPILOT_HEIGHT_MAX_PERCENT,
  COPILOT_HEIGHT_MIN_PERCENT,
  COPILOT_HEIGHT_STEP_PERCENT,
  COPILOT_SIZE_PERCENT,
  clampCopilotLeftWidth,
  type CopilotConsoleConfig,
  type CopilotConsoleDock,
  type CopilotConsoleSize,
} from "@shared/copilot-console.ts";
import type { CopilotPendingTip } from "@shared/copilot.ts";
import { uiConfig, updateUiConfig, useUiConfig } from "../lib/uiConfig.ts";

/**
 * The Copilot console's store (C9 in `docs/plans/copilot/phased-plan.md`).
 *
 * Two halves. The layout - open, size, dock side, the left dock's width and a dragged height - is
 * the persisted `ui.copilot` record and nothing else: `useCopilotLayout` reads it from the UI
 * config and every change writes it back, so a reload, a navigation and another window all read
 * the one record. The rest - the unread count, the pending tip and the
 * not-found line - lives only in this window, in the small external store below.
 */

// ---- layout (persisted) ----

export type CopilotLayoutAction =
  | { type: "open" }
  | { type: "close" }
  | { type: "toggle" }
  | { type: "size"; size: CopilotConsoleSize }
  | { type: "dock"; dock: CopilotConsoleDock }
  /** The grab handle's arrow keys: one 5% step up (+1) or down (-1), or 20px on the left dock. */
  | { type: "nudge"; direction: 1 | -1 }
  /** A pointer drag of the bottom dock ended at this share of the window, in percent. */
  | { type: "height"; percent: number }
  /** A pointer drag of the left dock ended at this width, in pixels. */
  | { type: "left-width"; width: number };

/** How far one arrow-key step moves the left dock's edge. */
export const COPILOT_LEFT_STEP_PX = 20;

/** The named size a dragged height reads as: the nearer of Half and Tall. */
export function sizeForPercent(percent: number): CopilotConsoleSize {
  return percent >= (COPILOT_SIZE_PERCENT.half + COPILOT_SIZE_PERCENT.tall) / 2 ? "tall" : "half";
}

/** The bottom dock's height in percent of the window, or null in Peek. */
export function copilotHeightPercent(layout: Pick<CopilotConsoleConfig, "size" | "heightPercent">): number | null {
  if (layout.size === "peek") return null;
  return layout.heightPercent ?? COPILOT_SIZE_PERCENT[layout.size];
}

/** The next layout. Pure: the store writes what this returns. */
export function copilotLayoutReducer(state: CopilotConsoleConfig, action: CopilotLayoutAction): CopilotConsoleConfig {
  switch (action.type) {
    case "open":
      return state.open ? state : { ...state, open: true };
    case "close":
      return state.open ? { ...state, open: false } : state;
    case "toggle":
      return { ...state, open: !state.open };
    case "size":
      // A size button is a fresh choice: it drops any dragged height.
      return { ...state, size: action.size, heightPercent: null };
    case "dock":
      return { ...state, dock: action.dock };
    case "left-width":
      return { ...state, leftWidth: clampCopilotLeftWidth(action.width) };
    case "height": {
      const percent = Math.round(action.percent);
      // Dragged below the smallest share, the console folds to its Peek bar.
      if (percent < COPILOT_HEIGHT_MIN_PERCENT) return { ...state, size: "peek", heightPercent: null };
      const clamped = Math.min(COPILOT_HEIGHT_MAX_PERCENT, percent);
      return { ...state, size: sizeForPercent(clamped), heightPercent: clamped };
    }
    case "nudge": {
      if (state.dock === "left") {
        return { ...state, leftWidth: clampCopilotLeftWidth(state.leftWidth + action.direction * COPILOT_LEFT_STEP_PX) };
      }
      const current = copilotHeightPercent(state);
      if (current === null) {
        // Up from Peek opens at the smallest share; down stays folded.
        return action.direction > 0 ? { ...state, size: "half", heightPercent: COPILOT_HEIGHT_MIN_PERCENT } : state;
      }
      return copilotLayoutReducer(state, { type: "height", percent: current + action.direction * COPILOT_HEIGHT_STEP_PERCENT });
    }
    default: {
      const unhandled: never = action;
      return unhandled;
    }
  }
}

/** The narrow-window rules: the left dock falls back to the bottom, and below 760px the sheet. */
export const COPILOT_LEFT_DOCK_MIN_WIDTH = 900;
export const COPILOT_SHEET_MAX_WIDTH = 760;

/** What the console actually draws at this window width. */
export interface CopilotEffectiveLayout {
  dock: CopilotConsoleDock;
  size: CopilotConsoleSize;
  /** The full-width sheet of a narrow window: Peek and Tall only, chips in the menu. */
  sheet: boolean;
  /** The bottom dock's height in percent, or null in Peek. */
  heightPercent: number | null;
  leftWidth: number;
}

export function effectiveCopilotLayout(layout: CopilotConsoleConfig, windowWidth: number): CopilotEffectiveLayout {
  const sheet = windowWidth < COPILOT_SHEET_MAX_WIDTH;
  const dock: CopilotConsoleDock = layout.dock === "left" && windowWidth >= COPILOT_LEFT_DOCK_MIN_WIDTH ? "left" : "bottom";
  // The sheet has no Half: a Half (or dragged) console is drawn Tall there. The left dock runs
  // the window's height whatever size the bottom dock remembers, so it draws as Tall.
  const size: CopilotConsoleSize = dock === "left" || (sheet && layout.size !== "peek") ? "tall" : layout.size;
  return {
    dock,
    size,
    sheet,
    heightPercent: dock === "left"
      ? null
      : sheet ? copilotHeightPercent({ size, heightPercent: null }) : copilotHeightPercent(layout),
    leftWidth: layout.leftWidth,
  };
}

/** The persisted layout and the one way to change it. */
export function useCopilotLayout(): [CopilotConsoleConfig, (action: CopilotLayoutAction) => void] {
  const layout = useUiConfig().copilot;
  const dispatch = useCallback((action: CopilotLayoutAction) => {
    dispatchCopilotLayout(action);
  }, []);
  return [layout, dispatch];
}

/** Change the persisted layout from anywhere: the shortcut, the palette, voice and the console. */
export function dispatchCopilotLayout(action: CopilotLayoutAction, current?: CopilotConsoleConfig): void {
  const base = current ?? currentLayout();
  const next = copilotLayoutReducer(base, action);
  if (next === base) return;
  void updateUiConfig({ copilot: next });
}

// Read through the UI config module's own snapshot, so a dispatch outside React sees what the
// last render saw.
function currentLayout(): CopilotConsoleConfig {
  return uiConfig().copilot;
}

// ---- this window only ----

export interface CopilotConsoleSession {
  /** Replies that finished while the console was closed. Cleared when it opens. */
  unread: number;
  /** The tip waiting in the console, from `GET /api/copilot/learner` and the `copilot_tip` event. */
  pendingTip: CopilotPendingTip | null;
  /** The not-found line from the last `copilot_show`, shown until the next request or a close. */
  notice: string | null;
  /** Bumped to ask the console to put the caret in its composer. */
  focusNonce: number;
  /** Bumped when the event stream reconnects: a `copilot_tip` sent during the gap was lost, so re-read the learner. */
  learnerNonce: number;
  /** Bumped by every `copilot_tip` event, so a learner read that began before one cannot undo it. */
  tipVersion: number;
}

export type CopilotSessionAction =
  | { type: "reply-finished"; open: boolean }
  | { type: "read" }
  | { type: "notice"; text: string | null }
  | { type: "tip"; tip: CopilotPendingTip | null }
  /** The daemon announced the pending tip (`copilot_tip`): newer than any learner read in flight. */
  | { type: "tip-event"; tip: CopilotPendingTip | null }
  | { type: "focus-composer" }
  | { type: "learner-stale" };

export const COPILOT_SESSION_INITIAL: CopilotConsoleSession = { unread: 0, pendingTip: null, notice: null, focusNonce: 0, learnerNonce: 0, tipVersion: 0 };

export function copilotSessionReducer(state: CopilotConsoleSession, action: CopilotSessionAction): CopilotConsoleSession {
  switch (action.type) {
    case "reply-finished":
      return action.open ? state : { ...state, unread: state.unread + 1 };
    case "read":
      return state.unread === 0 ? state : { ...state, unread: 0 };
    case "notice":
      return state.notice === action.text ? state : { ...state, notice: action.text };
    case "tip":
      return state.pendingTip === action.tip ? state : { ...state, pendingTip: action.tip };
    case "tip-event":
      return { ...state, pendingTip: action.tip, tipVersion: state.tipVersion + 1 };
    case "focus-composer":
      return { ...state, focusNonce: state.focusNonce + 1 };
    case "learner-stale":
      return { ...state, learnerNonce: state.learnerNonce + 1 };
    default: {
      const unhandled: never = action;
      return unhandled;
    }
  }
}

let session: CopilotConsoleSession = COPILOT_SESSION_INITIAL;
const listeners = new Set<() => void>();

export function dispatchCopilotSession(action: CopilotSessionAction): void {
  const next = copilotSessionReducer(session, action);
  if (next === session) return;
  session = next;
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** This window's console session now, outside React (a read completing reads it). */
export function copilotSessionNow(): CopilotConsoleSession {
  return session;
}

export function useCopilotSession(): CopilotConsoleSession {
  return useSyncExternalStore(subscribe, () => session, () => session);
}

/** Open the console and put the caret in its composer: the shortcut, the tab, voice and the palette. */
export function openCopilotConsole(): void {
  dispatchCopilotLayout({ type: "open" });
  dispatchCopilotSession({ type: "read" });
  dispatchCopilotSession({ type: "focus-composer" });
}
