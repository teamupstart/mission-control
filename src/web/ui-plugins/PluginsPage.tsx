import { useState } from "react";
import { UI_PLUGIN_UNCHECKED, type UiPluginView } from "@shared/ui-plugins.ts";
import { Tooltip } from "../components/Tooltip.tsx";
import { api } from "../lib/api.ts";
import type { MissionRoute } from "../workflows/useWorkflowRoute.ts";
import { PluginFrame, type PluginFrameState, type PluginHost } from "./PluginFrame.tsx";
import { pluginPageUrl, type PluginPage, type PluginsRoute } from "./pages.ts";
import { canRestartPluginFrames, restartPluginFrames } from "./restart.ts";

/**
 * `#/plugins`: every page the operator's plugins add. `#/plugins/<plugin>/<page>`: one of them.
 * Mounted only while the `plugins` preview is on.
 */
export function PluginsPage({ route, pages, plugins, loaded, host, covered, navigate }: {
  route: PluginsRoute;
  pages: readonly PluginPage[];
  plugins: readonly UiPluginView[];
  /** The daemon's list has arrived, so a plugin missing from it is really missing. */
  loaded: boolean;
  host: PluginHost;
  covered: boolean;
  navigate: (route: MissionRoute) => void;
}): React.JSX.Element {
  if (!route.pluginId) return <PluginPageList pages={pages} loaded={loaded} navigate={navigate} />;
  const page = pages.find((candidate) => candidate.pluginId === route.pluginId && candidate.screen.id === route.screen);
  // Keyed, so another page starts out as loading and never borrows this one's state.
  if (page) return <PluginPageView key={pluginPageUrl(page)} page={page} host={host} covered={covered} />;
  const plugin = plugins.find((candidate) => candidate.id === route.pluginId);
  const checking = !loaded || plugin?.problem === UI_PLUGIN_UNCHECKED;
  return (
    <main className="workflow-page">
      <div className="workflow-empty plugin-page-missing">
        {checking ? <p role="status">Checking this plugin's files…</p> : (
          <>
            <h2>{plugin ? plugin.name : "This page is not here"}</h2>
            <p>{whyMissing(plugin)}</p>
            <Tooltip label="See this plugin and what it needs"><a href="#/settings/plugins">Open Settings › Plugins</a></Tooltip>
          </>
        )}
      </div>
    </main>
  );
}

function whyMissing(plugin: UiPluginView | undefined): string {
  if (!plugin) return "The plugin that added this page is no longer in Mission Control.";
  if (!plugin.current) return "You have not approved this plugin yet.";
  if (!plugin.enabled) return "This plugin is turned off.";
  return plugin.problem ?? "The version you approved has no page with this name.";
}

function PluginPageList({ pages, loaded, navigate }: {
  pages: readonly PluginPage[];
  loaded: boolean;
  navigate: (route: MissionRoute) => void;
}): React.JSX.Element {
  return (
    <main className="workflow-page">
      <header className="workflow-page-head">
        <div>
          <h2>Plugins</h2>
          <p className="workflow-page-blurb">Pages your plugins add to Mission Control.</p>
        </div>
      </header>
      {pages.length === 0 ? (
        <p className="settings-hint">
          {loaded ? "None of your plugins adds a page. " : "Checking your plugins… "}
          <Tooltip label="Add a plugin, or turn one on"><a href="#/settings/plugins">Open Settings › Plugins</a></Tooltip>
        </p>
      ) : (
        <ul className="plugin-page-list" aria-label="Plugin pages">
          {pages.map(({ pluginId, pluginName, screen }) => (
            <li key={`${pluginId}/${screen.id}`}>
              <Tooltip label={`Open ${screen.title}`}>
                <button type="button" onClick={() => navigate({ page: "plugins", pluginId, screen: screen.id })}>
                  <strong>{screen.title}</strong>
                  <span>{pluginName}</span>
                </button>
              </Tooltip>
            </li>
          ))}
        </ul>
      )}
    </main>
  );
}

function PluginPageView({ page, host, covered }: { page: PluginPage; host: PluginHost; covered: boolean }): React.JSX.Element {
  const [state, setState] = useState<PluginFrameState>("loading");
  return (
    <main className={`plugin-page is-${state}`} aria-label={page.screen.title}>
      {/* Kept while it is stopped, out of sight: a page that was only busy comes back by itself. */}
      <PluginFrame page={page} host={host} covered={covered || state === "stopped"} onState={setState} />
      {state === "loading" && <p className="plugin-page-loading" role="status">Loading {page.screen.title}…</p>}
      {state === "stopped" && <PluginStoppedNotice page={page} />}
    </main>
  );
}

/** What to say, and what can be done, when a page has stopped answering. */
export function PluginStoppedNotice({ page }: { page: Pick<PluginPage, "pluginId" | "pluginName"> }): React.JSX.Element {
  return (
    <section className="plugin-stopped" role="alert" aria-label="Plugin stopped responding">
      <h2>{page.pluginName} stopped responding</h2>
      <p>
        {canRestartPluginFrames()
          ? "The rest of Mission Control is not affected. Trying again loads this page afresh, and any other plugin page with it."
          : "The rest of Mission Control is not affected. To load this page again, close this tab and open Mission Control in a new one."}
      </p>
      <PluginStoppedActions page={page} />
    </section>
  );
}

export function PluginStoppedActions({ page, onRetry }: {
  page: Pick<PluginPage, "pluginId">;
  /** The stuck page has ended. Frames still on screen load again by themselves. */
  onRetry?: () => void;
}): React.JSX.Element {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async (action: () => Promise<string | null>): Promise<void> => {
    setBusy(true);
    setError(null);
    setError(await action());
    setBusy(false);
  };
  return (
    <>
      <div className="plugin-stopped-actions">
        {canRestartPluginFrames() && (
          <Tooltip label="End the stuck page and load it again">
            <button type="button" className="btn btn-primary" disabled={busy}
              onClick={() => void run(async () => {
                if (!await restartPluginFrames()) return "The stuck page could not be ended. Quit Mission Control and open it again.";
                onRetry?.();
                return null;
              })}>
              Try again
            </button>
          </Tooltip>
        )}
        <Tooltip label="Stop using this plugin. Your approval is kept">
          <button type="button" className="btn" disabled={busy}
            onClick={() => void run(async () => {
              const reply = await api.setUiPluginEnabled(page.pluginId, false);
              return reply.ok ? null : reply.error ?? "The plugin could not be turned off.";
            })}>
            Turn off
          </button>
        </Tooltip>
      </div>
      {error && <p className="settings-error">{error}</p>}
    </>
  );
}
