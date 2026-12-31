const { app, BrowserWindow, ipcMain } = require("electron");

const preload = process.argv.at(-2);
const page = process.argv.at(-1);

app.whenReady().then(async () => {
  let preloadError = null;
  const win = new BrowserWindow({
    show: false,
    webPreferences: {
      contextIsolation: true,
      preload,
      sandbox: true,
    },
  });
  win.webContents.on("preload-error", (_event, _path, error) => {
    preloadError = error instanceof Error ? error.message : String(error);
  });
  ipcMain.on("mission:product-issue-report-click", (event) => {
    event.returnValue = event.sender === win.webContents;
  });
  const pluginApprovals = [];
  ipcMain.on("mission:plugin-approval-click", (event, input) => {
    pluginApprovals.push(input);
    event.returnValue = event.sender === win.webContents;
  });
  let windowBackground = null;
  ipcMain.handle("mission:set-window-background", (event, color) => {
    if (event.sender === win.webContents) windowBackground = color;
  });

  try {
    await win.loadFile(page);
    const result = await win.webContents.executeJavaScript(`({
      isDesktop: window.missionDesktop?.isDesktop === true,
      hasDesktopClass: document.documentElement.classList.contains("is-desktop"),
      capability: window.missionDesktop?.claimProductIssueAuthorization?.() ?? null,
    })`);
    // The skin bridge: the renderer reports a background and main receives exactly it.
    await win.webContents.executeJavaScript(
      `window.missionDesktop?.setWindowBackground?.("#f5f7fa")`,
    );
    result.windowBackground = windowBackground;
    win.webContents.on("console-message", (details) => {
      if (details.message.startsWith("preload-test:key:")) {
        const gesture = details.message.slice("preload-test:key:".length);
        const modifiers = gesture === "plain" ? [] : gesture === "repeat" ? ["meta", "isAutoRepeat"]
          : gesture === "other" ? ["control"] : [gesture];
        const keyCode = gesture === "other" ? "A" : "Enter";
        win.webContents.sendInputEvent({ type: "keyDown", keyCode, modifiers });
        win.webContents.sendInputEvent({ type: "keyUp", keyCode, modifiers });
        return;
      }
      if (details.message !== "preload-test:ready") return;
      win.webContents.sendInputEvent({ type: "mouseDown", x: 30, y: 15, button: "left", clickCount: 1 });
      win.webContents.sendInputEvent({ type: "mouseUp", x: 30, y: 15, button: "left", clickCount: 1 });
    });
    const authorization = await win.webContents.executeJavaScript(`new Promise((resolve) => {
      const capability = ${JSON.stringify(result.capability)};
      const input = {
        requestId: "11111111-2222-4333-8444-555555555555",
        draftIdentity: "a".repeat(64),
      };
      const authorize = (candidate = capability) =>
        window.missionDesktop.authorizeProductIssue(candidate, input);
      const checks = {
        withoutClick: authorize(),
        reclaimedCapability: window.missionDesktop.claimProductIssueAuthorization(),
      };
      const button = document.createElement("button");
      button.textContent = "Report";
      document.body.append(button);
      button.onclick = () => { checks.syntheticClick = authorize(); };
      button.click();
      button.onclick = () => {
        checks.wrongCapability = authorize("wrong-capability");
        checks.duringClick = authorize();
        setTimeout(() => { checks.afterClick = authorize(); resolve(checks); }, 0);
      };
      // Ask the fixture main process to deliver a native input event, without exposing
      // the capability to that event's sender or synthesizing a DOM click.
      console.info("preload-test:ready");
    })`, true);
    const keyboardAuthorization = await win.webContents.executeJavaScript(`new Promise((resolve) => {
      const capability = ${JSON.stringify(result.capability)};
      const input = {
        requestId: "11111111-2222-4333-8444-555555555555",
        draftIdentity: "a".repeat(64),
      };
      const authorize = (candidate = capability) =>
        window.missionDesktop.authorizeProductIssue(candidate, input);
      const checks = {};
      const gestures = ["plain", "other", "repeat", "meta", "control"];
      let gesture = "synthetic";
      window.addEventListener("keydown", () => {
        checks[gesture] = authorize();
        checks[gesture + "WrongCapability"] = authorize("wrong-capability");
        if (gesture === "synthetic") return;
        setTimeout(() => {
          checks[gesture + "After"] = authorize();
          next();
        }, 0);
      });
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", metaKey: true }));
      function next() {
        gesture = gestures.shift();
        if (!gesture) { resolve(checks); return; }
        console.info("preload-test:key:" + gesture);
      }
      next();
    })`, true);
    const click = (x, y) => {
      win.webContents.sendInputEvent({ type: "mouseDown", x, y, button: "left", clickCount: 1 });
      win.webContents.sendInputEvent({ type: "mouseUp", x, y, button: "left", clickCount: 1 });
    };
    const frameClick = async (x, y) => {
      if (!win.webContents.debugger.isAttached()) win.webContents.debugger.attach();
      for (const type of ["mousePressed", "mouseReleased"]) {
        await win.webContents.debugger.sendCommand("Input.dispatchMouseEvent", { type, x, y, button: "left", clickCount: 1 });
      }
    };
    win.webContents.on("console-message", (details) => {
      if (details.message === "preload-test:approve") click(60, 60);
      // The frame has its own process, so the click goes through the debugger, which finds it.
      if (details.message === "preload-test:frame") void frameClick(60, 160);
      if (details.message !== "preload-test:approve-key") return;
      win.webContents.sendInputEvent({ type: "keyDown", keyCode: "Enter", modifiers: ["meta"] });
      win.webContents.sendInputEvent({ type: "keyUp", keyCode: "Enter", modifiers: ["meta"] });
    });
    // Approving a plugin takes a click on the dashboard's own document. A click inside a frame, a
    // key press and a click that is already over must each arm nothing.
    const pluginApproval = await win.webContents.executeJavaScript(`new Promise((resolve) => {
      const capability = window.missionDesktop.claimSessionControlAuthorization();
      const input = { requestId: "11111111-2222-4333-8444-555555555555", pluginId: "0123456789abcdef", fingerprint: "a".repeat(64) };
      const authorize = (candidate = capability) => window.missionDesktop.authorizePluginApproval(candidate, input);
      const checks = { withoutClick: authorize() };
      // A new frame may not take clicks yet, and focus moves between processes in its own time.
      // Ask for each input until it arrives. Every stage counts only the first one.
      let asking;
      const ask = (input) => {
        clearInterval(asking);
        console.info(input);
        asking = setInterval(() => console.info(input), 200);
      };
      document.body.replaceChildren();
      const button = document.createElement("button");
      button.style.cssText = "position:fixed;left:10px;top:40px;width:200px;height:40px";
      const frame = document.createElement("iframe");
      frame.sandbox = "allow-scripts";
      frame.style.cssText = "position:fixed;left:10px;top:120px;width:200px;height:80px;border:0";
      frame.srcdoc = "<body style='margin:0;height:80px'><script>parent.postMessage('ready','*');addEventListener('click',(e)=>parent.postMessage(e.isTrusted?'clicked':'fake','*'))</" + "script>";
      window.addEventListener("message", (event) => {
        if (event.data === "ready") {
          button.onclick = () => { checks.syntheticClick = authorize(); };
          button.click();
          button.onclick = () => {
            button.onclick = null;
            checks.wrongCapability = authorize("wrong-capability");
            checks.duringClick = authorize();
            setTimeout(() => { checks.afterClick = authorize(); ask("preload-test:frame"); }, 0);
          };
          ask("preload-test:approve");
          return;
        }
        if ("frameClick" in checks) return;
        checks.frameClick = event.data === "clicked" ? authorize() : event.data;
        window.addEventListener("keydown", () => { clearInterval(asking); checks.shortcut = authorize(); resolve(checks); }, { once: true });
        window.focus();
        ask("preload-test:approve-key");
      });
      document.body.append(button, frame);
    })`, true);
    result.pluginApproval = pluginApproval;
    result.pluginApprovals = pluginApprovals;
    // Once the result reaches the parent, the fixture has finished with its window.
    // Waiting for graceful app shutdown here can outlast the parent's test deadline.
    process.stdout.write(
      `${JSON.stringify({ ...result, preloadError, authorization, keyboardAuthorization })}\n`,
      (error) => app.exit(error ? 1 : 0),
    );
  } catch (error) {
    console.error(error);
    setImmediate(() => app.exit(1));
  }
});
