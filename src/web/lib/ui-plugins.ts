import type { ServerEvent } from "@shared/types.ts";
import { NO_UI_PLUGIN_SCREENS, type UiPluginScreens, type UiPluginView } from "@shared/ui-plugins.ts";

/** One shared empty list, so a window with no plugins keeps the same reference across frames. */
export const NO_UI_PLUGINS: UiPluginView[] = [];

/**
 * The plugins a window holds after `msg`, reduced by `useEventStream`. A snapshot replaces them
 * with its `uiPlugins`, absent while the `plugins` flag is off and so read as none. A `ui_plugins`
 * frame replaces them with its list, empty when the flag went off.
 */
export function uiPluginsAfter(current: UiPluginView[], msg: ServerEvent): UiPluginView[] {
  const next = msg.type === "snapshot" ? msg.uiPlugins : msg.type === "ui_plugins" ? msg.plugins : current;
  return next === undefined || next.length === 0 ? NO_UI_PLUGINS : next;
}

/** The chosen plugin screens a window holds after `msg`, by the same rules. */
export function uiPluginScreensAfter(current: UiPluginScreens, msg: ServerEvent): UiPluginScreens {
  if (msg.type === "snapshot") return msg.uiPluginScreens ?? NO_UI_PLUGIN_SCREENS;
  return msg.type === "ui_plugins" ? msg.screens : current;
}
