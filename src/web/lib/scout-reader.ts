import { useCallback } from "react";
import { clampScoutPromptHeight } from "@shared/protocol.ts";
import { uiConfig, updateUiConfig, useUiConfig } from "./uiConfig.ts";

/**
 * How the Scouts reader is laid out, while the `scout-reader-layout` preview is on.
 *
 * Both values are stored in the daemon (`UiConfig`), per machine, for the reason the session
 * rail's fold and width are: how much room someone gives the question and the report is a way of
 * working, so it holds while the arrows walk from report to report and across a reload.
 */

/** Whether the header and prompt context are folded away, giving the report the whole reader. */
export function useScoutHeaderCollapsed(): boolean {
  return useUiConfig().scoutHeaderCollapsed;
}

/**
 * Open or leave full reader view, reading the CURRENT value at call time: the Scouts page's
 * keydown listener would otherwise toggle from the value it closed over.
 */
export function toggleScoutHeader(): void {
  setScoutHeaderCollapsed(!uiConfig().scoutHeaderCollapsed);
}

export function setScoutHeaderCollapsed(collapsed: boolean): void {
  if (uiConfig().scoutHeaderCollapsed === collapsed) return;
  void updateUiConfig({ scoutHeaderCollapsed: collapsed });
}

/**
 * The ceiling a drag of the reader's divider gave the prompt text, in pixels, or `null` for the
 * reader's own cap.
 */
export function useScoutPromptHeight(): [number | null, (height: number | null) => void] {
  const height = useUiConfig().scoutPromptHeight;
  const set = useCallback((next: number | null) => setScoutPromptHeight(next), []);
  return [height, set];
}

/** Persist a dragged prompt height, or `null` to restore the reader's own cap. */
export function setScoutPromptHeight(height: number | null): void {
  const next = height === null ? null : clampScoutPromptHeight(height);
  if (uiConfig().scoutPromptHeight === next) return;
  void updateUiConfig({ scoutPromptHeight: next });
}
