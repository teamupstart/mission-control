// The desktop app's side of `ui-plugin-background-electron.test.ts`. It prints what happened. The test judges it.
const { app } = require("electron");
const { input, sleep, until, openWindow, driveDashboard, report } = require("./plugin-electron-driver.cjs");

report(async () => {
  const window = await openWindow(input.origin);
  const { webContents, dashboard, pluginFrame, show } = await driveDashboard(window);
  const names = { [input.worker]: "worker", [input.other]: "other" };
  const working = () => webContents.mainFrame.frames.filter(({ url }) => url.endsWith("/background.html"));
  const workers = () => working().map(({ url }) => names[/plugins\/([0-9a-f]{16})\//.exec(url)[1]]).sort();
  const ready = (count) => until(`${count} background pages work`, async () => {
    const frames = working();
    if (frames.length !== count) return false;
    return (await Promise.all(frames.map((frame) => frame.executeJavaScript("window.missionControl?.data != null")))).every(Boolean);
  });
  const setEnabled = async (id, enabled) => {
    await dashboard(`fetch("/api/plugins/${id}/enabled", { method: "PUT", headers: { "content-type": "application/json" }, body: '{"enabled":${enabled}}' }).then(() => harness.refresh())`);
  };
  const results = {};

  await ready(2);
  results.boxes = await dashboard(`[...document.querySelectorAll(".plugin-background iframe")].map((frame) => {
    const { width, height, left, top, right, bottom } = frame.getBoundingClientRect();
    return { width, height, inView: left >= 0 && top >= 0 && right <= innerWidth && bottom <= innerHeight, display: getComputedStyle(frame).display, visible: frame.checkVisibility({ opacityProperty: true }) };
  })`);

  window.hide();
  await sleep(500);
  const ticks = () => Promise.all(working().map((frame) => frame.executeJavaScript("ticks")));
  const from = await ticks();
  await sleep(3_000);
  results.hiddenTicks = (await ticks()).map((count, each) => count - from[each]);

  const second = await driveDashboard(await openWindow(input.origin));
  await sleep(1_500);
  results.secondWindow = second.webContents.mainFrame.frames.length;

  await setEnabled(input.worker, false);
  await ready(1);
  results.afterTurnOff = workers();
  await setEnabled(input.worker, true);
  await ready(2);
  results.afterTurnOn = workers();

  // One of them in a loop, with the plugin's page open beside it.
  const page = await show(input.worker, "page");
  const stuckPid = page.osProcessId;
  working()[0].executeJavaScript("setTimeout(() => { for (;;); }); 0").catch(() => {});
  await until("background work has stopped", () => dashboard("document.querySelector('.plugin-background') === null"), 30_000);
  await until("the page is loaded again", async () => {
    const frame = pluginFrame("page");
    return frame && frame.osProcessId !== stuckPid && await dashboard("document.querySelector('.plugin-page.is-ready') !== null");
  });
  results.stuck = {
    background: working().length,
    stuckAlive: app.getAppMetrics().some(({ pid }) => pid === stuckPid),
    pageAnswers: await pluginFrame("page").executeJavaScript("1 + 1"),
    pageState: await dashboard("document.querySelector('.plugin-page').className"),
  };
  await dashboard("harness.retryBackground()");
  await ready(2);
  results.again = { background: working().length, answers: await working()[0].executeJavaScript("1 + 1") };
  return results;
});
