import type { PluginScreen, PluginScreenKind } from "@shared/plugin-api/v1/manifest.ts";
import type { UiPluginView } from "@shared/ui-plugins.ts";
import type { MissionRoute } from "../workflows/useWorkflowRoute.ts";

export type PluginsRoute = Extract<MissionRoute, { page: "plugins" }>;

/** One screen of a plugin, with what is needed to open it. */
export interface PluginPage {
  pluginId: string;
  pluginName: string;
  fingerprint: string;
  /** It came from a folder on this Mac, whose changes can be loaded while the page is open. */
  fromFolder: boolean;
  screen: PluginScreen;
}

/** The screens of one kind that plugins add now. A plugin that is off, unapproved or changed on disk adds none. */
export function pluginPages(plugins: readonly UiPluginView[], kind: PluginScreenKind = "page"): PluginPage[] {
  return plugins.flatMap((plugin) => {
    const { current } = plugin;
    if (!plugin.enabled || plugin.problem !== null || !current?.manifest) return [];
    return current.manifest.screens
      .filter((screen) => screen.kind === kind)
      .map((screen) => ({
        pluginId: plugin.id, pluginName: plugin.name, fingerprint: current.fingerprint, fromFolder: plugin.source.kind === "folder", screen,
      }));
  });
}

/** The page a plugin works in when none of its screens is open. */
export interface PluginBackgroundPage extends Omit<PluginPage, "screen" | "fromFolder"> {
  background: string;
}

/** The background pages of the plugins that may run now. */
export function pluginBackgroundPages(plugins: readonly UiPluginView[]): PluginBackgroundPage[] {
  return plugins.flatMap(({ id, name, enabled, problem, current }) =>
    enabled && problem === null && current?.manifest?.background
      ? [{ pluginId: id, pluginName: name, fingerprint: current.fingerprint, background: current.manifest.background }] : []);
}

/** What the title bar shows: nothing, the one page by its own name, or a list called Plugins. */
export function pluginsTopbarItem(pages: readonly PluginPage[]): { label: string; hint: string; route: PluginsRoute } | null {
  const [only] = pages;
  if (!only) return null;
  return pages.length === 1
    ? {
      label: only.screen.title,
      hint: `${only.screen.title} - a page from ${only.pluginName}`,
      route: { page: "plugins", pluginId: only.pluginId, screen: only.screen.id },
    }
    : { label: "Plugins", hint: "Plugins - the pages your plugins add", route: { page: "plugins" } };
}

/** Where the daemon serves a page. Each part is encoded, because a file's name can hold `?` or `#`. */
export const pluginPageUrl = (page: PluginPage | PluginBackgroundPage): string =>
  `/api/plugins/${page.pluginId}/files/${page.fingerprint}/${("screen" in page ? page.screen.entry : page.background).split("/").map(encodeURIComponent).join("/")}`;
