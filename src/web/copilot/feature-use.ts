import { useEffect } from "react";
import type { CopilotDashboardFeature } from "@shared/copilot.ts";
import { chordFromEvent } from "@shared/keyboard-chords.ts";
import { isTypingTarget } from "../lib/keybindings.ts";
import { reportCopilotFeatureUseRequest } from "../residents/api.ts";

/**
 * The feature uses only a dashboard window sees - the palette opened, a keyboard shortcut used,
 * the inbox opened by its key - reported to Copilot's learner counters
 * (`POST /api/copilot/feature-use`). Counts only, never what was typed or chosen, and only while
 * the `copilot` flag is on. Each feature is reported at most once every ten minutes per window.
 */

const REPORT_EVERY_MS = 10 * 60_000;
let enabled = false;
const lastReported = new Map<CopilotDashboardFeature, number>();

export function reportCopilotFeatureUse(feature: CopilotDashboardFeature): void {
  if (!enabled) return;
  const now = Date.now();
  if (now - (lastReported.get(feature) ?? -Infinity) < REPORT_EVERY_MS) return;
  lastReported.set(feature, now);
  void reportCopilotFeatureUseRequest(feature).catch(() => lastReported.delete(feature));
}

/**
 * Turn the reports on while `on`, and count a keydown that matches one of the bindings outside a
 * text field as a shortcut used, and the inbox's binding as the inbox opened by key.
 */
export function useCopilotFeatureReports(on: boolean, bindings: Readonly<Record<string, string>>): void {
  useEffect(() => {
    enabled = on;
    if (!on) return;
    const chords = new Set(Object.values(bindings));
    const onKey = (event: KeyboardEvent): void => {
      if (isTypingTarget(event.target)) return;
      const chord = chordFromEvent(event);
      if (!chord || !chords.has(chord)) return;
      reportCopilotFeatureUse("shortcut-used");
      if (chord === bindings.inbox) reportCopilotFeatureUse("inbox-opened-by-key");
    };
    window.addEventListener("keydown", onKey);
    return () => {
      enabled = false;
      window.removeEventListener("keydown", onKey);
    };
  }, [on, bindings]);
}
