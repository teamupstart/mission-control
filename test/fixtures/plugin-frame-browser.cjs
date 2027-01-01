// The desktop app's side of `ui-plugin-frame-electron.test.ts`: one window with the app's own
// frame rules and preload, driven with real input. It prints what happened. The test judges it.
const { app, BrowserWindow, ipcMain, session } = require("electron");
const { readFileSync } = require("node:fs");
const { join } = require("node:path");

const { frames, preload, origin, sink, own, other, dir } = JSON.parse(process.argv.at(-1));
const { PLUGIN_FRAME_PREFERENCES, sealPluginFrames, servePluginFrameRestart } = require(frames);
/** The Command key, as DevTools numbers it. */
const META = 4;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const opened = [];
const armed = [];
ipcMain.handle("mission:open-external", (_event, url) => { opened.push(url); });
ipcMain.on("mission:plugin-approval-click", (event, input) => { armed.push(input); event.returnValue = true; });
servePluginFrameRestart(ipcMain);

async function until(what, look, ms = 20_000) {
  const deadline = Date.now() + ms;
  for (;;) {
    const found = await look();
    if (found) return found;
    if (Date.now() > deadline) throw new Error(`Timed out waiting until ${what}`);
    await sleep(50);
  }
}

async function run() {
  const windowFor = async (url, seal = sealPluginFrames) => {
    const window = new BrowserWindow({
      show: false, width: 900, height: 700,
      webPreferences: { ...PLUGIN_FRAME_PREFERENCES, preload, sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false },
    });
    seal(window.webContents);
    window.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
    await window.loadURL(url);
    // Focus as in a window in front, without putting one in front of whoever runs this.
    window.webContents.debugger.attach();
    await window.webContents.debugger.sendCommand("Emulation.setFocusEmulationEnabled", { enabled: true });
    return window;
  };
  const window = await windowFor(origin);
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
  const input = (method, params) => webContents.debugger.sendCommand(`Input.${method}`, params);
  const click = async (x, y) => {
    for (const type of ["mousePressed", "mouseReleased"]) await input("dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 });
  };
  const press = async (key, modifiers = 0) => {
    const code = key.toUpperCase().charCodeAt(0);
    for (const type of ["rawKeyDown", "keyUp"]) await input("dispatchKeyEvent", { type, key, code: `Key${key.toUpperCase()}`, windowsVirtualKeyCode: code, modifiers });
  };
  /** Longer than the browser remembers a click for. */
  const forgetClicks = () => sleep(5_300);
  const activeElement = () => dashboard("document.activeElement.tagName");
  const results = {};

  // A page that says it is ready before React has run the effects of the frame it is in.
  await dashboard(`holdEffects = 1500; harness.show(${JSON.stringify({ page: "plugins", pluginId: own.id, screen: "links" })})`);
  await sleep(6_000);
  results.readyFirst = await dashboard("document.querySelector('.plugin-page').className");
  await dashboard("holdEffects = 0");

  // Every way out of the frame at once, with the names it looks up recorded.
  await session.defaultSession.netLog.startLogging(join(dir, "net.json"), { captureMode: "everything" });
  let frame = await show(own.id, "escape");
  await until("the page has tried everything", () => frame.executeJavaScript("window.tried === true"));
  await sleep(2_000);
  results.escape = await frame.executeJavaScript("window.report");
  results.nested = frame.frames.length;
  results.moved = [];
  // The last is stopped by the dashboard's own policy, which leaves an error page behind.
  for (const target of ["/", other.page, `http://127.0.0.1:${sink}/moved`]) {
    await frame.executeJavaScript(`location = ${JSON.stringify(target)}; 0`).catch(() => {});
    await sleep(400);
    // Asked of the page itself: a stopped frame still reports the address it was sent to.
    results.moved.push(await Promise.all(webContents.mainFrame.frames.map((each) => each.executeJavaScript("location.href"))));
  }
  await session.defaultSession.netLog.stopLogging();
  results.lookedUp = [...new Set(readFileSync(join(dir, "net.json"), "utf8").match(/[a-z0-9-]+\.leak\.example/g))];
  // The same request from the dashboard arrives, so a silent listener above means something.
  await dashboard(`fetch("http://127.0.0.1:${sink}/control", { mode: "no-cors" }).then(() => 0, () => 0)`);

  // Links. `ask` returns whether the page's request to open one was granted.
  frame = await show(own.id, "links");
  const ask = (name) => frame.executeJavaScript(`ask(${JSON.stringify(name)})`);
  results.links = { withoutClick: await ask("no-click") };
  await click(50, 20);
  await frame.executeJavaScript("takeFocus()");
  await until("the frame has taken focus", async () => await activeElement() === "IFRAME");
  results.links.afterDashboardClick = await ask("dashboard-click");
  await dashboard("document.querySelector('button').focus()");
  await press("a");
  await frame.executeJavaScript("takeFocus()");
  await until("the frame has taken focus again", async () => await activeElement() === "IFRAME");
  results.links.afterDashboardKey = await ask("dashboard-key");
  await click(50, 20);
  await sleep(1_500);
  await click(400, 400);
  results.links.clickAfterDashboardClick = await until("the page has its answer", () => frame.executeJavaScript("window.clicked ?? null"));

  // Keys. The page that makes keys up is written without the helper script.
  await dashboard("harness.keys.length = 0");
  await press("k", META);
  await press("u");
  await until("the used key was seen", () => frame.executeJavaScript("window.used === true"));
  await sleep(300);
  results.keys = { passedOn: await dashboard("harness.keys.splice(0)") };
  frame = await show(own.id, "forger");
  await forgetClicks();
  await frame.executeJavaScript("focus(); forge('g')");
  await sleep(300);
  results.keys.forgedAlone = await dashboard("harness.keys.splice(0)");
  await click(400, 400);
  await until("the click arrived", () => frame.executeJavaScript("window.clicked === true"));
  await frame.executeJavaScript("forge('Enter')");
  await until("a made-up key got through", () => dashboard("harness.keys.length > 0"));
  results.keys.forgedAfterClick = await dashboard("harness.keys.splice(0)");
  results.armedByKeys = armed.length;
  await click(150, 20);
  await until("the click approved", () => dashboard("harness.approvals.some(({ by }) => by === 'click')"));
  results.approvals = await dashboard("harness.approvals");

  // A page stuck in a loop.
  frame = await show(own.id, "links");
  /** How long the dashboard takes over 200 short jobs, one after another. */
  const rounds = () => dashboard(`new Promise((resolve) => {
    const from = performance.now(); let left = 200;
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = () => { if (--left === 0) resolve(performance.now() - from); else port2.postMessage(0); };
    port2.postMessage(0);
  })`);
  results.calmMs = await rounds();
  const pids = { dashboard: webContents.mainFrame.osProcessId, stuck: frame.osProcessId };
  frame.executeJavaScript("setTimeout(() => { for (;;); }); 0").catch(() => {});
  await sleep(500);
  results.busyMs = await rounds();
  await until("the notice is there", () => dashboard("document.querySelector('.plugin-stopped') !== null"), 25_000);
  results.notice = await dashboard("document.querySelector('.plugin-stopped').innerText");
  const alive = (pid) => app.getAppMetrics().some((metric) => metric.pid === pid);
  results.stuckAlive = alive(pids.stuck);
  const button = await dashboard(`(() => {
    const { x, y, width, height } = [...document.querySelectorAll('.plugin-stopped button')].find(({ textContent }) => textContent.trim() === 'Try again').getBoundingClientRect();
    return { x: Math.round(x + width / 2), y: Math.round(y + height / 2) };
  })()`);
  await click(button.x, button.y);
  await until("the page is back", () => dashboard("document.querySelector('.plugin-page.is-ready') !== null"));
  frame = await until("its frame is back", () => pluginFrame("links"));
  results.afterTryAgain = { stuckAlive: alive(pids.stuck), sameProcess: frame.osProcessId === pids.stuck, answers: await frame.executeJavaScript("1 + 1") };

  // Left behind while stuck: the next plugin's page still loads.
  const left = frame.osProcessId;
  frame.executeJavaScript("setTimeout(() => { for (;;); }); 0").catch(() => {});
  await sleep(6_500);
  frame = await show(other.id, "other");
  results.afterLeaving = { stuckAlive: alive(left), answers: await frame.executeJavaScript("1 + 1") };
  results.dashboardSurvived = webContents.mainFrame.osProcessId === pids.dashboard;

  // One of its files opened as a page of its own.
  const direct = await windowFor(`${origin}${own.page}`);
  await until("the helper files loaded", () => direct.webContents.executeJavaScript("typeof missionControl === 'object'"));
  results.direct = await direct.webContents.executeJavaScript("probe()");
  results.direct.styled = await direct.webContents.executeJavaScript("getComputedStyle(document.body).backgroundColor");
  results.opened = opened;

  // Which windows may end the plugins' process. A second dashboard may, as the first one may.
  const restarts = async (from) => from.webContents.executeJavaScript("missionDesktop.restartPluginFrames()");
  await dashboard("document.querySelector('iframe').old = true");
  results.restarts = {
    pluginAlone: await restarts(direct),
    unknownWindow: await restarts(await windowFor(origin, () => {})),
    secondDashboard: await restarts(await windowFor(origin)),
  };
  // Sooner than the 15 seconds after which this window would notice by itself.
  await until("the first window's page is loaded again", () => dashboard("document.querySelector('.plugin-page.is-ready iframe')?.old === undefined && document.querySelector('.plugin-page.is-ready') !== null"), 8_000);
  results.firstWindowAnswers = await pluginFrame("other").executeJavaScript("1 + 1");
  return results;
}

app.whenReady().then(run).then(
  (results) => { process.stdout.write(`${JSON.stringify(results)}\n`, () => app.exit(0)); },
  (error) => { console.error(error); app.exit(1); },
);
