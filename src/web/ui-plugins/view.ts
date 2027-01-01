import { SKINS } from "@shared/skins.ts";
import type { PluginView } from "@shared/plugin-api/v1/data.ts";
import { uiConfig } from "../lib/uiConfig.ts";

/**
 * The names a plugin has for the skin's values, and the dashboard token each one reads. A token
 * can be renamed freely; a name on the left is part of the plugin API.
 */
const SKIN_VALUES: Record<string, string> = {
  background: "--bg",
  panel: "--panel",
  "panel-raised": "--panel-2",
  border: "--border",
  text: "--fg",
  "text-strong": "--fg-strong",
  "text-muted": "--muted",
  "text-dim": "--dim",
  accent: "--working",
  button: "--primary-fill",
  "button-text": "--primary-ink",
  focus: "--focus-ring",
  working: "--working",
  idle: "--idle",
  attention: "--attention",
  danger: "--danger",
  exited: "--exited",
  radius: "--radius-md",
  font: "--sans",
  "font-mono": "--mono",
};

/** The skin in force now, read from the document so it is what the operator sees around the page. */
export function pluginSkin(root: HTMLElement = document.documentElement): PluginView["skin"] {
  const { id, colorScheme } = SKINS.find((skin) => skin.id === uiConfig().skin) ?? SKINS[0];
  const style = getComputedStyle(root);
  const values: Record<string, string> = {};
  for (const [name, token] of Object.entries(SKIN_VALUES)) {
    const value = style.getPropertyValue(token).trim();
    if (value) values[name] = value;
  }
  return { id, scheme: colorScheme, values };
}
