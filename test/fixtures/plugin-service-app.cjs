// The desktop app's side of `ui-plugin-service-electron.test.ts`: one window with the app's own
// preload, click and ticket code, showing the panel from a daemon this process did not start. The
// clicks are real input. It prints what happened. The test judges it.
const { app, BrowserWindow, ipcMain } = require("electron");
const { createPrivateKey } = require("node:crypto");
const { readFileSync, writeFileSync } = require("node:fs");

const { main, preload, origin, key, edit, shot } = JSON.parse(process.argv.at(-1));
const { armUiPluginApproval, serveDashboardClick, servePluginApprovalTicket } = require(main);

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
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
  const window = new BrowserWindow({
    show: false, width: 1000, height: 1400,
    webPreferences: { preload, sandbox: true, contextIsolation: true, nodeIntegration: false, backgroundThrottling: false },
  });
  const { webContents } = window;
  serveDashboardClick(ipcMain, "mission:plugin-approval-click", () => webContents, armUiPluginApproval);
  // A disposable key in place of the one the app keeps sealed with the Keychain.
  servePluginApprovalTicket(ipcMain, () => webContents, async () => createPrivateKey(readFileSync(key)));
  await window.loadURL(origin);
  const page = (code) => webContents.executeJavaScript(code);
  const plugins = async () => (await (await fetch(`${origin}/api/plugins`)).json());
  const button = (name) => `[...document.querySelectorAll("button")].find((button) => button.textContent === ${JSON.stringify(name)} && !button.disabled)`;
  const click = async (name) => {
    const { x, y } = await until(`there is a ${name} button`, () => page(`(() => {
      const button = ${button(name)};
      if (!button) return null;
      button.scrollIntoView({ block: "center" });
      const box = button.getBoundingClientRect();
      return { x: Math.round(box.x + box.width / 2), y: Math.round(box.y + box.height / 2) };
    })()`));
    for (const type of ["mouseDown", "mouseUp"]) webContents.sendInputEvent({ type, x, y, button: "left", clickCount: 1 });
  };

  const before = await plugins();
  const results = { approval: before.approval, waiting: before.plugins[0].waiting.fingerprint };
  await click("Review");
  await until("Approve is there", () => page(`!!${button("Approve")}`));
  await page(`${button("Approve")}.click()`);
  results.scripted = await until("the scripted click is refused", () => page(`document.querySelector("[role=dialog] [role=alert]")?.textContent`));
  results.afterScript = (await plugins()).plugins[0].current;
  await click("Approve");
  const approved = await until("it is approved", async () => (await plugins()).plugins[0].current);
  results.approved = approved.fingerprint;

  writeFileSync(edit, "edited");
  await click("Load changes");
  const loaded = await until("the changes are loaded", async () => {
    const [plugin] = (await plugins()).plugins;
    return plugin.current.fingerprint !== approved.fingerprint ? plugin : null;
  });
  results.loaded = { files: loaded.current.fileCount, previous: loaded.previous.fingerprint };
  if (shot) writeFileSync(shot, (await webContents.capturePage()).toPNG());
  process.stdout.write(`${JSON.stringify(results)}\n`);
}

app.whenReady().then(run).then(() => app.exit(0), (error) => { console.error(error); app.exit(1); });
