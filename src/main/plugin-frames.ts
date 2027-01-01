// What the desktop app adds to a plugin's sealed frame.
//
// The daemon's content policy and the frame's `sandbox` attribute do most of the work, and are
// all there is in a browser tab. Three ways out remain there, and this file closes them:
//
// - WebRTC ignores the content policy. The window's traffic rule stops its direct UDP, but
//   Electron 43 still connects to a TURN server over TCP and looks up its name. So the preload
//   also removes the WebRTC classes from every frame before the page's first script runs.
//   Mission Control does not use WebRTC itself.
// - `<link rel="dns-prefetch">` looks up a name the page chose, which can carry text.
// - A frame may move itself. The dashboard's `frame-src` stops other sites; the check here also
//   keeps a plugin's frame on its own approved files.
//
// It also ends the process plugin frames share, which is the only way to stop a page stuck in a
// loop: removing its frame leaves the process, and so every other plugin, stuck.

import { app, webContents, webFrameMain, type IpcMain, type WebContents, type WebPreferences } from "electron";

/** For every window that can show a plugin, beside the usual isolation settings. */
export const PLUGIN_FRAME_PREFERENCES: WebPreferences = {
  // Runs our preload in frames too, where it exposes nothing (see `src/preload/index.ts`).
  nodeIntegrationInSubFrames: true,
  additionalArguments: ["--blink-settings=dnsPrefetchingEnabled=false"],
};

/** The address one approved copy of a plugin is served under, or null for any other page. */
function pluginFiles(url: string): string | null {
  try {
    const { origin, pathname } = new URL(url);
    const [folder] = /^\/api\/plugins\/[0-9a-f]{16}\/files\/[0-9a-f]{64}\//.exec(pathname) ?? [];
    return folder ? `${origin}${folder}` : null;
  } catch {
    return null;
  }
}

/** Processes that have held a plugin's page, with the moment each started: a number can be reused. */
const processes = new Map<number, number>();
const startedAt = (pid: number): number | undefined =>
  app.getAppMetrics().find((metric) => metric.pid === pid && metric.type === "Tab")?.creationTime;

/** Every window that can show a plugin: the main one, and any other the dashboard opened. */
const sealed = new WeakSet<WebContents>();

export function sealPluginFrames(contents: WebContents): void {
  sealed.add(contents);
  contents.setWebRTCIPHandlingPolicy("disable_non_proxied_udp");
  /** Each frame that has been given to a plugin, by the number it keeps across navigations. */
  const frames = new Map<number, string>();
  contents.on("will-frame-navigate", (event) => {
    if (event.isMainFrame || !event.frame) return;
    const target = pluginFiles(event.url);
    const own = frames.get(event.frame.frameTreeNodeId);
    if (own === undefined) {
      if (target) frames.set(event.frame.frameTreeNodeId, target);
    } else if (target !== own) event.preventDefault();
  });
  contents.on("did-frame-navigate", (_event, url, _code, _text, isMainFrame, processId, routingId) => {
    if (isMainFrame) return frames.clear();
    const pid = pluginFiles(url) && webFrameMain.fromId(processId, routingId)?.osProcessId;
    const started = pid && startedAt(pid);
    if (pid && started) processes.set(pid, started);
  });
}

const alive = (pid: number, started: number): boolean => startedAt(pid) === started;

/**
 * End every process holding a plugin's page and wait until it is gone. False when one cannot be
 * ended: it also holds a window of Mission Control's own, or it will not go.
 */
async function endPluginProcesses(waitMs = 5_000): Promise<boolean> {
  const own = new Set(webContents.getAllWebContents().filter((contents) => !contents.isDestroyed()).map((contents) => contents.mainFrame.osProcessId));
  let ended = true;
  const ending: Array<[number, number]> = [];
  for (const [pid, started] of processes) {
    if (!alive(pid, started)) processes.delete(pid);
    else if (own.has(pid)) ended = false;
    else {
      ending.push([pid, started]);
      try { process.kill(pid, "SIGKILL"); } catch { /* it has just gone */ }
    }
  }
  const deadline = Date.now() + waitMs;
  while (ending.some(([pid, started]) => alive(pid, started))) {
    if (Date.now() >= deadline) return false;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  for (const [pid] of ending) processes.delete(pid);
  return ended;
}

/** Try again, for any window showing the dashboard. Never for a frame, or a plugin's page in a window of its own. */
export function servePluginFrameRestart(ipc: Pick<IpcMain, "handle">): void {
  ipc.handle("mission:restart-plugin-frames", async ({ sender, senderFrame }) => {
    if (!sealed.has(sender) || senderFrame === null || senderFrame !== sender.mainFrame || pluginFiles(senderFrame.url) !== null) return false;
    const ended = await endPluginProcesses();
    // The window that asked has its answer. Any other has just lost its plugin's page as well.
    if (ended) {
      for (const contents of webContents.getAllWebContents()) {
        if (contents !== sender && sealed.has(contents) && !contents.isDestroyed()) contents.send("mission:plugin-frames-restarted");
      }
    }
    return ended;
  });
}
