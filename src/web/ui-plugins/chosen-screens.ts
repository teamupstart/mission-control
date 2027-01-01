import { useEffect, useMemo, useState } from "react";
import {
  UI_PLUGIN_SLOT_KINDS, UI_PLUGIN_UNCHECKED, type UiPluginScreenSlot, type UiPluginScreens, type UiPluginView,
} from "@shared/ui-plugins.ts";
import { pluginPages, pluginPageUrl, type PluginPage } from "./pages.ts";

/**
 * Which plugin screens stand in for the built-in board and conversation window now, and what to
 * say when a chosen one cannot. The saved choice is never changed from here: a screen that cannot
 * be drawn is the built-in one until it can.
 */

const SLOTS = Object.keys(UI_PLUGIN_SLOT_KINDS) as UiPluginScreenSlot[];
type PerSlot<Value> = Record<UiPluginScreenSlot, Value>;

/** What can stand in the way of a chosen screen. `stopped` happened in this window only. */
export type FallbackReason = "stopped" | "off" | "removed" | "problem";

export interface PluginFallback {
  reason: FallbackReason;
  pluginId: string;
  pluginName: string;
  /** What it is about, such as the plugin's own problem. Empty when the reason says it all. */
  detail: string;
}
/** A chosen screen: drawn, or the built-in one in its place, with why when that is worth saying. */
export type ChosenScreen = { page: PluginPage; fallback: null } | { page: null; fallback: PluginFallback | null };
const BUILT_IN: ChosenScreen = { page: null, fallback: null };

/**
 * What one choice means now. `last` is the plugin whose screen this window last had there. Only a
 * plugin it had is said to be off or removed, so one that was off all along is not news every time.
 */
export function chosenScreen(
  slot: UiPluginScreenSlot,
  screens: UiPluginScreens,
  plugins: readonly UiPluginView[],
  last: { id: string; name: string } | null,
  stoppedUrl: string | null,
): ChosenScreen {
  const choice = screens[slot];
  const fallback = (reason: FallbackReason, pluginId: string, pluginName: string, detail = ""): ChosenScreen =>
    ({ page: null, fallback: { reason, pluginId, pluginName, detail } });
  const plugin = plugins.find(({ id }) => id === (choice?.pluginId ?? last?.id));
  // Removing a plugin also clears the choice, so a choice that went with its plugin was not the operator's.
  if (!plugin) return last ? fallback("removed", last.id, last.name) : BUILT_IN;
  if (!choice) return BUILT_IN;
  if (!plugin.enabled) return last?.id === plugin.id ? fallback("off", plugin.id, plugin.name) : BUILT_IN;
  // Read again each time the daemon starts, which takes a moment and is not a fault.
  if (plugin.problem === UI_PLUGIN_UNCHECKED) return BUILT_IN;
  if (plugin.problem !== null) return fallback("problem", plugin.id, plugin.name, plugin.problem);
  const page = pluginPages([plugin], UI_PLUGIN_SLOT_KINDS[slot]).find(({ screen }) => screen.id === choice.screen);
  if (!page) return fallback("problem", plugin.id, plugin.name, "The version you approved does not have this screen.");
  return pluginPageUrl(page) === stoppedUrl ? fallback("stopped", plugin.id, plugin.name) : { page, fallback: null };
}

/** One thing to say about one plugin, for every place it concerns. */
export interface PluginFallbackNotice extends PluginFallback {
  key: string;
  slots: UiPluginScreenSlot[];
}

export function fallbackNotices(chosen: PerSlot<ChosenScreen>, slots: readonly UiPluginScreenSlot[] = SLOTS): PluginFallbackNotice[] {
  const notices = new Map<string, PluginFallbackNotice>();
  for (const slot of slots) {
    const { fallback } = chosen[slot];
    if (!fallback) continue;
    const key = [fallback.reason, fallback.pluginId, fallback.detail].join(" ");
    const known = notices.get(key);
    if (known) known.slots.push(slot);
    else notices.set(key, { ...fallback, key, slots: [slot] });
  }
  return [...notices.values()];
}

export interface ChosenPluginScreens {
  /** The plugin board to draw, or null for the built-in one. */
  board: PluginPage | null;
  /** The plugin conversation window to draw, or null for the built-in one. */
  sessionView: PluginPage | null;
  notices: PluginFallbackNotice[];
  /** The screen in this place did not load, or stopped answering. */
  onStopped: (slot: UiPluginScreenSlot) => void;
  /** Draw the stopped screens again. */
  retry: () => void;
  dismiss: (key: string) => void;
}

export function useChosenPluginScreens({ on, builtInOnly, boardInUse, plugins, screens }: {
  /** The `plugins` flag. Off, there is nothing to draw and nothing to say. */
  on: boolean;
  /** A guided tour points at the built-in screens, and the choice is back when it ends. */
  builtInOnly: boolean;
  /** The layout is Board. In Console a plugin board waits, and what happens to it can too. */
  boardInUse: boolean;
  plugins: readonly UiPluginView[];
  screens: UiPluginScreens;
}): ChosenPluginScreens {
  const [last, setLast] = useState<PerSlot<{ id: string; name: string } | null>>({ board: null, sessionView: null });
  const [stopped, setStopped] = useState<PerSlot<string | null>>({ board: null, sessionView: null });
  const [dismissed, setDismissed] = useState<readonly string[]>([]);
  const chosen = useMemo<PerSlot<ChosenScreen>>(() => ({
    board: on ? chosenScreen("board", screens, plugins, last.board, stopped.board) : BUILT_IN,
    sessionView: on ? chosenScreen("sessionView", screens, plugins, last.sessionView, stopped.sessionView) : BUILT_IN,
  }), [on, screens, plugins, last, stopped]);

  useEffect(() => {
    const names = (now: (typeof last)["board"], slot: UiPluginScreenSlot) => {
      const { page, fallback } = chosen[slot];
      if (page) return now?.id === page.pluginId && now.name === page.pluginName ? now : { id: page.pluginId, name: page.pluginName };
      // The operator chose the built-in one, or plugins are off: nothing of the plugin's is missed.
      return !on || (screens[slot] === null && fallback === null) ? null : now;
    };
    setLast((now) => {
      const next = { board: names(now.board, "board"), sessionView: names(now.sessionView, "sessionView") };
      return SLOTS.every((slot) => next[slot] === now[slot]) ? now : next;
    });
  }, [on, chosen, screens]);

  // A screen is only held back while stopping is the reason. Turned off, chosen again or replaced by
  // another version, it gets a new start. A stop newer than what was drawn here is left alone.
  useEffect(() => {
    const over = SLOTS.filter((slot) => stopped[slot] !== null && chosen[slot].fallback?.reason !== "stopped");
    if (over.length === 0) return;
    setStopped((now) => ({ ...now, ...Object.fromEntries(over.filter((slot) => now[slot] === stopped[slot]).map((slot) => [slot, null])) }));
  }, [chosen, stopped]);

  const all = fallbackNotices(chosen, boardInUse ? SLOTS : ["sessionView"]);
  const present = fallbackNotices(chosen).map(({ key }) => key).join("\n");
  // What is over can be said again when it happens again.
  useEffect(() => {
    const keys = present.split("\n");
    setDismissed((now) => (now.every((key) => keys.includes(key)) ? now : now.filter((key) => keys.includes(key))));
  }, [present]);

  return {
    board: builtInOnly ? null : chosen.board.page,
    sessionView: builtInOnly ? null : chosen.sessionView.page,
    notices: builtInOnly ? [] : all.filter(({ key }) => !dismissed.includes(key)),
    onStopped: (slot) => {
      const { page } = chosen[slot];
      if (page) setStopped((now) => ({ ...now, [slot]: pluginPageUrl(page) }));
    },
    retry: () => setStopped({ board: null, sessionView: null }),
    dismiss: (key) => setDismissed((now) => [...now, key]),
  };
}
