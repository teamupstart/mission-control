// What every script of `test/helpers/ui-plugin-electron.ts` does in the desktop app: open windows
// with the app's own frame rules and preload, and use them with real input.
const { app, BrowserWindow, ipcMain } = require("electron");

const input = JSON.parse(process.argv.at(-1));
const { PLUGIN_FRAME_PREFERENCES, sealPluginFrames, servePluginFrameRestart } = require(input.frames);
servePluginFrameRestart(ipcMain);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(what, look, ms = 20_000) {
  const deadline = Date.now() + ms;
  for (;;) {
    let found = null;
    // A frame can go between being listed and being read, as all of them do when they are restarted.
    try { found = await look(); } catch (error) { if (!/Render frame was disposed/.test(String(error))) throw error; }
    if (found) return found;
    if (Date.now() > deadline) throw new Error(`Timed out waiting until ${what}`);
    await sleep(50);
  }
}

async function openWindow(url, seal = sealPluginFrames) {
  const window = new BrowserWindow({
    show: false, width: 900, height: 700,
    webPreferences: { ...PLUGIN_FRAME_PREFERENCES, preload: input.preload, sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false },
  });
  seal(window.webContents);
  window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  await window.loadURL(url);
  // Focus as in a window in front, without putting one in front of whoever runs this.
  window.webContents.debugger.attach();
  await window.webContents.debugger.sendCommand("Emulation.setFocusEmulationEnabled", { enabled: true });
  return window;
}

/** The dashboard in `window`, with the hands of an operator. */
async function driveDashboard(window) {
  const { webContents } = window;
  const dashboard = (code) => webContents.executeJavaScript(code);
  await until("the dashboard is there", () => dashboard("typeof harness === 'object'"));
  const pluginFrame = (page) => webContents.mainFrame.frames.find(({ url }) => url.endsWith(`/${page}.html`));
  const show = async (pluginId, screen) => {
    await dashboard(`harness.show(${JSON.stringify({ page: "plugins", pluginId, screen })})`);
    await until(`${screen} is ready`, () => dashboard("document.querySelector('.plugin-page.is-ready') !== null"));
    return until(`the frame of ${screen} is there`, () => pluginFrame(screen));
  };
  // Through the browser's own routing, which finds the frame under the pointer or with focus.
  // `sendInputEvent` would hand everything to the dashboard.
  const send = (method, params) => webContents.debugger.sendCommand(`Input.${method}`, params);
  const click = async (x, y) => {
    for (const type of ["mousePressed", "mouseReleased"]) await send("dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 });
  };
  /**
   * Click once in the plugin's page in `frame`. A page that was only just shown may not be under
   * the pointer yet for the browser, which then gives the click to the dashboard behind it. So the
   * pointer moves there first, until the page sees it. Moving is not input that counts as a click.
   */
  const clickPage = async (frame) => {
    await frame.executeJavaScript(`window.pointerSeen = { mousemove: false, mousedown: false };
      for (const type of Object.keys(pointerSeen)) addEventListener(type, () => { pointerSeen[type] = true; }, { capture: true, once: true }); 0`);
    let moves = 0;
    await until("the pointer is over the plugin's page", async () => {
      await send("dispatchMouseEvent", { type: "mouseMoved", x: 400 + (moves++ % 2), y: 400 });
      return frame.executeJavaScript("pointerSeen.mousemove");
    });
    await click(400, 400);
    await until("the click is in the plugin's page", () => frame.executeJavaScript("pointerSeen.mousedown"));
  };
  const press = async (key, modifiers = 0) => {
    const code = key.toUpperCase().charCodeAt(0);
    for (const type of ["rawKeyDown", "keyUp"]) await send("dispatchKeyEvent", { type, key, code: `Key${key.toUpperCase()}`, windowsVirtualKeyCode: code, modifiers });
  };
  const activeElement = () => dashboard("document.activeElement.tagName");
  return { webContents, dashboard, pluginFrame, show, click, clickPage, press, activeElement };
}

/** Longer than the browser remembers a click for. */
const forgetClicks = () => sleep(5_300);

/** Run `work` once the app is ready and print what it returns as one line of JSON. */
const report = (work) => app.whenReady().then(work).then(
  (results) => { process.stdout.write(`${JSON.stringify(results)}\n`, () => app.exit(0)); },
  (error) => { console.error(error); app.exit(1); },
);

module.exports = { input, sleep, until, openWindow, driveDashboard, forgetClicks, report };
