import { useEffect, useState } from "react";
import { stopPluginBackground, usePluginBackgroundStopped } from "./background.ts";
import { PluginFrame, type PluginHost } from "./PluginFrame.tsx";
import { pluginPageUrl, type PluginBackgroundPage } from "./pages.ts";
import { canRestartPluginFrames } from "./restart.ts";

const LOCK = "mission-control:plugin-background";

/** True in one window at a time, so a second one never does every plugin's work again. */
function useOnlyWindow(wanted: boolean): boolean {
  const [mine, setMine] = useState(false);
  useEffect(() => {
    if (!wanted) return;
    const leaving = new AbortController();
    let release = (): void => {};
    void navigator.locks.request(LOCK, { signal: leaving.signal }, () => {
      setMine(true);
      return new Promise<void>((resolve) => { release = resolve; });
    }).catch(() => { /* this window left before its turn came */ });
    return () => {
      leaving.abort();
      release();
      setMine(false);
    };
  }, [wanted]);
  return mine;
}

/**
 * The background page of every plugin that has one, in the desktop app only. Its window hides when
 * closed, so the work goes on until the app quits. A browser tab runs none.
 *
 * A plugin changing does not disturb the others: each page is keyed by its own address.
 */
export function PluginBackground({ pages, host }: { pages: readonly PluginBackgroundPage[]; host: PluginHost }): React.JSX.Element | null {
  const stopped = usePluginBackgroundStopped();
  // Without a way to end a stuck page, one would take every plugin's screen with it.
  const mine = useOnlyWindow(pages.length > 0 && canRestartPluginFrames());
  if (!mine || stopped) return null;
  return (
    <div className="plugin-background" aria-hidden="true">
      {pages.map((page) => (
        // Covered, so it can never take the keyboard or pass one of its keys on.
        <PluginFrame key={pluginPageUrl(page)} page={page} host={host} covered
          onState={(state) => { if (state === "stopped") stopPluginBackground(); }} />
      ))}
    </div>
  );
}
