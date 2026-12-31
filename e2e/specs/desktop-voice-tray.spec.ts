import { join, resolve } from "node:path";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { buildSync } from "esbuild";
import type { ElectronApplication, JSHandle } from "playwright";
import { artifactsDir } from "../fixtures/artifacts.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { expect, test } from "../fixtures/test.ts";
import { say, sayAccepted, beSpeaker, enableVoice, voiceToken } from "../fixtures/voice.ts";
import { captureCard, runningAgent, setupCards } from "../fixtures/voice-cards.ts";
import { api, confirmed, heard, send, test as replyTest } from "../fixtures/voice-replies.ts";
import { downloadSpeakerVoices, openVoiceTab } from "../fixtures/voice-settings.ts";
import { DETAILED_PROBE_ANSWER } from "../fixtures/spoken-reply-probe.mjs";
import type { VoiceState } from "../../src/shared/voice.ts";
import type { CallHoldList } from "../../src/shared/voice-call-holds.ts";
import { consoleScreenLocked } from "../fixtures/native-update-progress.ts";
import { assertElectronGuiLaunchAllowed } from "../../test/helpers/electron-gui.ts";
import { launchTestElectron } from "../../test/helpers/electron-playwright.ts";

test.skip(process.platform !== "darwin", "the voice tray uses the macOS desktop shell");

// Capture the native window. A CSS viewport screenshot crops Electron's zoomed pixels.
async function capturePopover(win: JSHandle<Electron.BrowserWindow>, name: string) {
  if (!process.env.MC_E2E_EVIDENCE) return;
  const dir = artifactsDir("voice-confirmation");
  mkdirSync(dir, { recursive: true });
  const png = await win.evaluate(async win => (await win.webContents.capturePage()).toPNG().toString("base64"));
  writeFileSync(join(dir, name + ".png"), Buffer.from(png, "base64"));
}

async function launchCountsTray(daemon: DaemonHandle, legacyDaemon = false) {
  assertElectronGuiLaunchAllowed();
  const entry = join(daemon.home, "tray-counts.cjs");
  const state = join(daemon.home, "tray-state.json");
  buildSync({ stdin: { resolveDir: resolve("."), loader: "ts", contents: `
    import { app, Tray } from "electron";
    import { renameSync, writeFileSync } from "node:fs";
    import { EventSource } from "eventsource";
    import { createTray, destroyTray } from "./src/main/tray.ts";
    import { REPORT_COUNTS_EVENT } from "./src/shared/daemon-protocol.ts";
    const state = ${JSON.stringify(state)};
    const legacyDaemon = ${legacyDaemon};
    const requests = [];
    const menuAfterCountUpdates = [];
    let summary;
    let backlog;
    let menuInstallations = 0;
    function publish() {
      writeFileSync(state + ".tmp", JSON.stringify({ requests, summary, backlog, menuInstallations, menuAfterCountUpdates }));
      renameSync(state + ".tmp", state);
    }
    const addListener = EventSource.prototype.addEventListener;
    EventSource.prototype.addEventListener = function(type, listener, options) {
      if (type !== REPORT_COUNTS_EVENT) return addListener.call(this, type, listener, options);
      return addListener.call(this, type, event => {
        listener(event);
        const counts = JSON.parse(event.data);
        backlog = counts.backlog;
        // Keep the real daemon's idle update as the baseline, then change one
        // displayed field at a time through the tray's production listener.
        if (counts.idle === 1 && counts.working === 0 && counts.needsYou === 0 && menuAfterCountUpdates.length === 0) {
          menuAfterCountUpdates.push(summary);
          listener({ data: JSON.stringify({ ...counts, needsYou: 1 }) });
          menuAfterCountUpdates.push(summary);
          listener({ data: JSON.stringify({ ...counts, needsYou: 1, working: 1 }) });
          menuAfterCountUpdates.push(summary);
        }
        publish();
      }, options);
    };
    const fetchFromDaemon = globalThis.fetch;
    globalThis.fetch = (url, options) => {
      const path = new URL(url).pathname;
      requests.push(path);
      publish();
      if (legacyDaemon) {
        if (path === "/events") {
          return Promise.resolve(new Response('data: {"type":"snapshot"}\\n\\n', {
            headers: { "content-type": "text/event-stream" },
          }));
        }
        if (path === "/api/report/counts") return Promise.resolve(new Response(null, { status: 404 }));
        if (path === "/api/health") return Promise.resolve(Response.json({ service: "mission-control" }));
      }
      return fetchFromDaemon(url, options);
    };
    const setMenu = Tray.prototype.setContextMenu;
    Tray.prototype.setContextMenu = function(next) {
      setMenu.call(this, next);
      menuInstallations++;
      summary = next?.items[1]?.label;
      publish();
    };
    app.whenReady().then(() => {
      createTray(${JSON.stringify(resolve("build/trayTemplate.png"))}, ${JSON.stringify(resolve("build"))}, {});
      app.on("before-quit", destroyTray);
    });
  ` }, bundle: true, platform: "node", format: "cjs", external: ["electron"], outfile: entry });
  const app = await launchTestElectron({ args: [entry, "--user-data-dir=" + join(daemon.home, "chromium")],
    env: { ...process.env, MISSION_HOME: daemon.home, MISSION_PORT: new URL(daemon.baseURL).port } });
  const readTray = (): {
    requests: string[];
    summary?: string;
    backlog?: number;
    menuInstallations: number;
    menuAfterCountUpdates: string[];
  } => {
    try { return JSON.parse(readFileSync(state, "utf8")); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return { requests: [], menuInstallations: 0, menuAfterCountUpdates: [] };
    }
  };
  return { app, readTray };
}

test("the native tray follows session counts with Voice off and without report polling", async ({ daemon }) => {
  const { app, readTray } = await launchCountsTray(daemon);
  try {
    await expect.poll(() => readTray().summary).toBe("0 need you · 0 working · 0 idle");
    await expect.poll(() => readTray().backlog).toBe(0);
    const initialMenuInstallations = readTray().menuInstallations;
    const saved = await fetch(daemon.baseURL + "/api/tasks", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ repoRoot: daemon.repo, intent: "Later tray work", backlog: true }),
    });
    expect(saved.ok).toBe(true);
    // The fixture records receipt after the tray handler returns.
    await expect.poll(() => readTray().backlog).toBe(1);
    expect(readTray().menuInstallations).toBe(initialMenuInstallations);
    const dispatched = await fetch(daemon.baseURL + "/api/tasks", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({
        repoRoot: daemon.repo, title: "Tray summary", intent: "Check the tray",
        kind: "chat", agent: "claude", runtime: "sdk", workflowId: null,
      }),
    });
    expect(dispatched.ok).toBe(true);
    await expect.poll(() => readTray().menuAfterCountUpdates, { timeout: 20_000 }).toEqual([
      "0 need you · 0 working · 1 idle",
      "1 need you · 0 working · 1 idle",
      "1 need you · 1 working · 1 idle",
    ]);
    expect(readTray().requests).toEqual(["/events"]);
  } finally { await app.close(); }
});

test("the native tray reports unavailable counts for an older daemon", async ({ daemon }) => {
  const { app, readTray } = await launchCountsTray(daemon, true);
  try {
    await expect.poll(() => readTray().summary).toBe("Session counts unavailable · Update daemon");
    expect(readTray().requests).toEqual(["/events", "/api/report/counts", "/api/health"]);
  } finally { await app.close(); }
});

test("the voice tray reports a daemon restart and restores the standard click when Voice is disabled", async ({ daemon }) => {
  assertElectronGuiLaunchAllowed();
  const entry = join(daemon.home, "voice-tray.cjs");
  buildSync({ stdin: { resolveDir: resolve("."), loader: "ts", contents: `
    import { app } from "electron";
    import { createTray, destroyTray, setTrayVoice } from "./src/main/tray.ts";
    import { startShellVoice } from "./src/main/voice-state.ts";
    app.whenReady().then(() => {
      let opens = 0;
      let menu;
      const tray = createTray(${JSON.stringify(resolve("build/trayTemplate.png"))}, ${JSON.stringify(resolve("build"))}, {
        onOpen: () => opens++, setMuted: muted => voice.mute(muted),
      });
      tray.popUpContextMenu = next => { menu = next; };
      const voice = startShellVoice(${JSON.stringify(join(daemon.home, "missing-listener"))}, setTrayVoice);
      globalThis.voiceTrayFixture = {
        menu() { menu = undefined; tray.emit("right-click"); return menu?.items.map(item => item.label) ?? []; },
        click() { tray.emit("click"); return opens; },
      };
      app.on("before-quit", () => { voice.stop(); destroyTray(); });
    });
  ` }, bundle: true, platform: "node", format: "cjs", external: ["electron"], outfile: entry });
  const app = await launchTestElectron({ args: [entry, "--user-data-dir=" + join(daemon.home, "chromium")],
    env: { ...process.env, MISSION_HOME: daemon.home, MISSION_PORT: new URL(daemon.baseURL).port } });
  type Fixture = { voiceTrayFixture?: { menu(): string[]; click(): number } };
  const menu = () => app.evaluate(() => (globalThis as unknown as Fixture).voiceTrayFixture?.menu() ?? []);
  const click = () => app.evaluate(() => (globalThis as unknown as Fixture).voiceTrayFixture!.click());
  try {
    await enableVoice(daemon);
    await expect.poll(menu).toContain("Voice: not listening");
    await daemon.shutdown();
    await expect.poll(menu).toContain("Voice: reconnecting");
    expect(await menu()).toContain("Mute Voice");
    expect(await click()).toBe(0);
    await daemon.restart();
    await expect.poll(menu).toContain("Voice: not listening");
    const disabled = await fetch(daemon.baseURL + "/api/feature-flags", {
      method: "PUT", headers: { "content-type": "application/json" },
      body: JSON.stringify({ kind: "flag", id: "voice", enabled: false }),
    });
    expect(disabled.ok).toBe(true);
    await expect.poll(menu).toEqual([]);
    expect(await click()).toBe(1);
  } finally { await app.close(); }
});

// Select the actual MenuItem on the tray's next refresh so the production click
// callback opens history through the shell and dashboard.
type FixtureTrayGlobal = { fixtureTray?: Electron.Tray };

// The tray menu is rebuilt only when its counts or its voice status change, so waiting for the
// next rebuild can outlast the listener's hello. Keep the instance from the first rebuild that
// follows, and open its menu directly from then on.
async function captureTray(app: ElectronApplication) {
  await app.evaluate(({ Tray }) => {
    const fixture = globalThis as FixtureTrayGlobal;
    if (fixture.fixtureTray) return;
    const setMenu = Tray.prototype.setContextMenu;
    Tray.prototype.setContextMenu = function(menu) {
      fixture.fixtureTray = this;
      Tray.prototype.setContextMenu = setMenu;
      setMenu.call(this, menu);
    };
  });
}

async function trayCaptured(app: ElectronApplication) {
  return app.evaluate(() => !!(globalThis as FixtureTrayGlobal).fixtureTray);
}

async function selectTrayHistory(app: ElectronApplication, label = "Recently Heard") {
  await captureTray(app);
  await expect.poll(() => trayCaptured(app), { message: "the tray menu has not been rebuilt since launch" }).toBe(true);
  await app.evaluate((_electron, label) => new Promise<void>((done, reject) => {
    const tray = (globalThis as FixtureTrayGlobal).fixtureTray!;
    const popUp = tray.popUpContextMenu;
    tray.popUpContextMenu = nativeMenu => {
      const item = nativeMenu?.items.find(row => row.label === label);
      if (!item?.enabled) { reject(new Error(label + " is unavailable")); return; }
      item.click();
      done();
    };
    try { tray.emit("right-click"); } finally { tray.popUpContextMenu = popUp; }
    reject(new Error("The tray did not open its menu: no voice presentation"));
  }), label);
}

/**
 * Preloaded so the shell's call detection follows `globalThis.fixtureCall` (see the fixture). Every
 * full-app launch here takes it: these tests assume no call, and another app holding this Mac's
 * microphone would otherwise auto-mute listening and refuse their utterances.
 */
const FAKE_CALL_DETECTION = resolve("e2e/fixtures/fake-call-detection.cjs");

replyTest("the tray popover holds a Detailed answer and an inbox question during a call and offers them after it, with the count in the title", async ({ daemon }) => {
  assertElectronGuiLaunchAllowed();
  const app = await launchTestElectron({
    // Electron preloads the fixture before the app: `NODE_OPTIONS` does not reach its main process.
    args: ["-r", FAKE_CALL_DETECTION, resolve("."), "--user-data-dir=" + join(daemon.home, "chromium")],
    env: { ...process.env, HOME: daemon.home, MISSION_HOME: daemon.home,
      MISSION_PORT: new URL(daemon.baseURL).port, MISSION_DEV_SERVER_URL: daemon.baseURL },
  });
  let speaker: Awaited<ReturnType<typeof beSpeaker>> | undefined;
  try {
    const dashboard = await app.firstWindow();
    await expect(dashboard.locator(".app")).toBeVisible();
    await setupCards(dashboard, daemon);
    expect((await dashboard.request.put(daemon.baseURL + "/api/feature-flags", { data: {
      kind: "flag", id: "voice-spoken-replies", enabled: true,
    } })).ok()).toBe(true);
    await api(daemon, "/api/voice/config", { listeningMode: "push-to-talk", spokenReplies: { answerLength: "detailed" } }, "PUT");
    speaker = await beSpeaker(daemon, { audioParts: true });
    await openVoiceTab(dashboard, "Spoken replies", daemon.baseURL);
    await downloadSpeakerVoices(dashboard);
    const steve = await runningAgent(dashboard, daemon, "Steve");
    await captureTray(app);
    const summary = async () => (await api<CallHoldList>(daemon, "/api/voice/held")).summary;
    const state = async () => (await api<{ state: VoiceState }>(daemon, "/api/voice/mute")).state;
    const setCall = (active: boolean) => app.evaluate((_electron, active) => { (globalThis as { fixtureCall?: boolean }).fixtureCall = active; }, active);
    const trayTitle = () => app.evaluate(() => (globalThis as FixtureTrayGlobal).fixtureTray?.getTitle() ?? "");

    expect((await summary()).active, "no call yet, whatever else uses this Mac's microphone").toBe(false);
    await setCall(true);
    await expect.poll(async () => (await summary()).active, { timeout: 10_000 }).toBe(true);
    expect((await state()).callHold).toMatchObject({ active: true, unread: 0 });
    const title = "Which tests should run?";
    expect((await dashboard.request.post(daemon.baseURL + "/mcp/reviews", { headers: { "x-harness-token": voiceToken(daemon) },
      data: { kind: "input", sessionId: steve.id, cwd: steve.cwd, env: {}, title, body: title } })).ok()).toBe(true);
    await expect.poll(async () => (await summary()).unread).toBe(1);
    const id = await send(daemon, steve, "Did the probe pass? This is the spoken adapter probe. Answer aloud.");
    await expect.poll(() => confirmed(daemon, id), { timeout: 30_000 }).toBeTruthy();
    expect((await api<CallHoldList>(daemon, "/api/voice/held")).lines.map(line => line.kind)).toEqual(["needs-you", "reply"]);
    expect((await state()).callHold).toMatchObject({ active: true, unread: 2 });
    expect(speaker.audioCount).toBe(0);
    await openVoiceTab(dashboard, "Recently heard", daemon.baseURL);
    await expect(dashboard.getByRole("region", { name: "Held replies" })).toContainText(DETAILED_PROBE_ANSWER);
    await expect.poll(trayTitle).toContain("2 held");

    const opened = app.waitForEvent("window");
    await selectTrayHistory(app, "Held Replies: 2 held");
    const popover = await opened;
    const held = popover.getByRole("region", { name: "Held replies" });
    await expect(held).toContainText("Voice playback held");
    await expect(held).toContainText(/Held since .+ - 2 replies, about 0:\d{2} to play/);
    await expect(held.getByRole("listitem")).toHaveCount(2);
    await expect(held.getByRole("listitem").first()).toContainText("Needs you");
    await expect(held.getByRole("button", { name: "Play all" })).toBeDisabled();
    await expect(popover.getByRole("region", { name: "Recently heard" })).toBeVisible();
    await expect(held).toContainText(DETAILED_PROBE_ANSWER);
    const nativePopover = await app.browserWindow(popover);
    await capturePopover(nativePopover, "tray-held-during-call");

    await setCall(false);
    await expect.poll(async () => (await summary()).active, { timeout: 10_000 }).toBe(false);
    await expect(held).toContainText("Call ended", { timeout: 10_000 });
    await expect(held).toContainText(/2 held replies, about 0:\d{2}/);
    await expect(held.getByRole("button", { name: "Play all" })).toBeEnabled();
    await expect(held.getByRole("button", { name: "Mark read" })).toBeEnabled();
    await expect(held.getByRole("button", { name: "Clear all" })).toBeEnabled();
    await expect.poll(trayTitle).toContain("2 to play");
    expect((await summary()).playing, "nothing plays when the call ends").toBeNull();
    await capturePopover(nativePopover, "tray-held-after-call");

    expect(speaker.audioCount).toBe(0);
    // A Playwright click alone bypasses AppKit's click-through. Feed a forwarded move from
    // transparent space onto Play and check that the native window takes mouse events there.
    const hitTests = await nativePopover.evaluateHandle(win => {
      const ignored: boolean[] = [];
      const setIgnore = win.setIgnoreMouseEvents.bind(win);
      win.setIgnoreMouseEvents = (value, options) => {
        ignored.push(value);
        setIgnore(value, options);
      };
      return ignored;
    });
    const play = held.getByRole("button", { name: "Play the reply from Steve" });
    await play.evaluate(button => {
      const rect = button.getBoundingClientRect();
      const move = (clientX: number, clientY: number) => document.dispatchEvent(new MouseEvent("mousemove", { clientX, clientY }));
      move(0, 0);
      move(rect.x + rect.width / 2, rect.y + rect.height / 2);
    });
    await expect.poll(() => hitTests.jsonValue(), { timeout: 5000 }).toContain(false);
    await play.click();
    const player = speaker;
    await expect.poll(() => player.parts.map(part => heard(part.audio)?.text).join(" ")).toBe(DETAILED_PROBE_ANSWER);
    await expect.poll(trayTitle).toContain("1 to play");
    await held.getByRole("button", { name: "Mark read" }).click();
    await expect(held).toContainText("Every held reply was played or marked read.");
    await expect.poll(trayTitle).not.toContain("to play");
  } finally { await speaker?.exit(); await app.close(); }
});

test("the floating pill opens inactive and the keyboard focus command reaches Cancel and Send now", async ({ daemon }) => {
  assertElectronGuiLaunchAllowed();
  const locked = consoleScreenLocked(daemon.home);
  const app = await launchTestElectron({
    args: ["-r", FAKE_CALL_DETECTION, resolve("."), "--user-data-dir=" + join(daemon.home, "chromium")],
    env: { ...process.env, HOME: daemon.home, MISSION_HOME: daemon.home,
      MISSION_PORT: new URL(daemon.baseURL).port, MISSION_DEV_SERVER_URL: daemon.baseURL },
  });
  try {
    const dashboard = await app.firstWindow();
    await expect(dashboard.locator(".app")).toBeVisible();
    await enableVoice(daemon);
    expect((await dashboard.request.put(daemon.baseURL + "/api/voice/config", { data: { cancelWindow: { enabled: true, seconds: 30 } } })).ok()).toBe(true);
    expect((await dashboard.request.put(daemon.baseURL + "/api/voice/confirmation", { data: { confirmation: "pill" } })).ok()).toBe(true);
    expect((await dashboard.request.post(daemon.baseURL + "/api/residents/profiles", { data: { settings: { loop: { enabled: true },
      identity: { name: "Steve", description: "Builds" }, persona: { personaId: "builtin:code-risk-reviewer" },
    } } })).ok()).toBe(true);
    const main = await app.browserWindow(dashboard);
    await main.evaluate(win => win.minimize());
    await expect.poll(() => main.evaluate(win => win.isMinimized())).toBe(true);
    await say(daemon, "Steve, check the keyboard");
    await expect.poll(() => app.windows().find(w => w.url().endsWith("#/voice/pill"))?.url()).toBeTruthy();
    const pill = app.windows().find(w => w.url().endsWith("#/voice/pill"))!;
    const cancel = pill.getByRole("button", { name: "Cancel", exact: true });
    await expect(cancel).toBeVisible();
    const focused = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getFocusedWindow()?.webContents.getURL().endsWith("#/voice/pill") ?? false);
    expect(await focused()).toBe(false);
    const menuCommand = () => app.evaluate(({ Menu }) => Menu.getApplicationMenu()?.getMenuItemById("focus-voice-confirmation")?.accelerator);
    await expect.poll(menuCommand, { timeout: 4000 }).toBe("CmdOrCtrl+Alt+V");
    const requested = await app.evaluate(({ BrowserWindow, Menu }) => {
      const win = BrowserWindow.getAllWindows().find(w => w.webContents.getURL().endsWith("#/voice/pill"))!;
      let activated = false;
      const show = win.show.bind(win);
      win.show = () => { activated = true; show(); };
      try { Menu.getApplicationMenu()!.getMenuItemById("focus-voice-confirmation")!.click(); }
      finally { win.show = show; }
      return activated && win.isFocusable();
    });
    expect(requested).toBe(true);
    if (locked) test.info().annotations.push({ type: "macOS", description: "The locked console owns native key focus." });
    else await expect.poll(focused).toBe(true);
    await expect(cancel).toBeFocused();
    await captureCard(pill.getByRole("status"), "keyboard-focused-confirmation");
    await pill.keyboard.press("Shift+Tab");
    await expect(pill.getByRole("button", { name: "Send now" })).toBeFocused();
    await pill.keyboard.press("Tab");
    await expect(cancel).toBeFocused();
    await pill.keyboard.press("Space");
    await expect(pill.getByRole("status")).toContainText("Cancelled");
  } finally { await app.close(); }
});

test("Recently Heard from the tray shows history alone and returns to the live popover countdown", async ({ daemon, page: reference }) => {
  assertElectronGuiLaunchAllowed();
  await reference.goto(new URL("../../docs/plans/voice-addressing-for-agents/mockup-recently-heard.html", import.meta.url).href);
  const design = reference.locator("#b .rh-pop").first();
  const app = await launchTestElectron({
    args: ["-r", FAKE_CALL_DETECTION, resolve("."), "--user-data-dir=" + join(daemon.home, "chromium")],
    env: { ...process.env, HOME: daemon.home, MISSION_HOME: daemon.home,
      MISSION_PORT: new URL(daemon.baseURL).port, MISSION_DEV_SERVER_URL: daemon.baseURL },
  });
  try {
    const dashboard = await app.firstWindow();
    await expect(dashboard.locator(".app")).toBeVisible();
    await setupCards(dashboard, daemon);
    expect((await dashboard.request.post(daemon.baseURL + "/api/residents/profiles", { data: { settings: { loop: { enabled: true },
      identity: { name: "Steve", description: "Builds" }, persona: { personaId: "builtin:code-risk-reviewer" },
    } } })).ok()).toBe(true);
    const dashboardWindow = await app.browserWindow(dashboard);
    await dashboardWindow.evaluate(win => win.webContents.setZoomFactor(1.5));
    expect((await dashboard.request.put(daemon.baseURL + "/api/voice/confirmation", { data: { confirmation: "popover" } })).ok()).toBe(true);
    await expect.poll(() => app.windows().some(win => win.url().endsWith("#/voice/popover"))).toBe(true);
    const popover = app.windows().find(win => win.url().endsWith("#/voice/popover"))!;
    const words = "check the release notes";
    // Armed before the first hello: going from not listening to listening rebuilds the menu.
    await captureTray(app);
    await sayAccepted(daemon, "Steve, " + words);
    const card = popover.getByRole("status");
    await expect(card).toContainText(words);
    const nativePopover = await app.browserWindow(popover);
    await expect.poll(() => nativePopover.evaluate(win => win.webContents.getZoomFactor())).toBe(1.5);
    await expect(card.getByRole("button", { name: "Cancel" })).toBeInViewport({ ratio: 1 });
    const countdown = card.getByRole("button", { name: "Send now" });
    await expect(countdown).toHaveText(/^\d+s$/);
    const initialSeconds = parseInt(await countdown.innerText(), 10);
    await capturePopover(nativePopover, "tray-confirmation-at-150-percent");

    await selectTrayHistory(app);
    const history = popover.getByRole("region", { name: "Recently heard" });
    const row = history.getByRole("listitem");
    await expect(row).toContainText("Steve, " + words);
    await expect(card).toBeHidden();
    await expect(popover.getByRole("button", { name: "Cancel" })).toBeHidden();
    await expect(dashboard.locator(".voice-card")).toHaveCount(0);
    await expect(history.locator("header")).toContainText("Listening");
    await expect(history.locator("footer")).toContainText("Text is saved on this Mac for 7 days. Audio is never stored.");
    await expect(history).toHaveCSS("width", await design.evaluate(el => getComputedStyle(el).width));
    // The mockup predates the shared radius scale, so its corner size is not the reference.
    const radius = await history.evaluate(el => getComputedStyle(el).getPropertyValue("--radius-lg").trim());
    expect(radius).toMatch(/^\d+px$/);
    await expect(history).toHaveCSS("border-radius", radius);
    await expect.poll(() => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()
      .some(win => win.webContents.getURL().endsWith("#/voice/popover") && win.isVisible()))).toBe(true);
    await capturePopover(nativePopover, "tray-history-at-150-percent");
    const age = await row.locator("time").innerText();
    await expect(row.locator("time")).not.toHaveText(age);
    await popover.keyboard.press("Escape");
    await expect(history).toBeHidden();
    await expect(card).toContainText(words);
    expect(parseInt(await countdown.innerText(), 10)).toBeLessThan(initialSeconds);
    await popover.reload();
    await expect(card).toContainText(words);
    await card.getByRole("button", { name: "Cancel" }).click();
    await expect(card).toContainText("Cancelled");

    await nativePopover.evaluate(win => win.close());
    await expect.poll(() => popover.isClosed()).toBe(true);
    const replacement = app.waitForEvent("window");
    await selectTrayHistory(app);
    const restored = await replacement;
    await expect(restored.getByRole("region", { name: "Recently heard" })).toContainText("Cancelled");
    await restored.keyboard.press("Escape");

    // History also opens from a cold popover when the card placement is elsewhere.
    expect((await dashboard.request.put(daemon.baseURL + "/api/voice/confirmation", { data: { confirmation: "toast" } })).ok()).toBe(true);
    await expect.poll(() => restored.isClosed()).toBe(true);
    const opened = app.waitForEvent("window");
    await selectTrayHistory(app);
    const reopenedWindow = await opened;
    const reopened = reopenedWindow.getByRole("region", { name: "Recently heard" });
    await expect(reopened.getByRole("listitem")).toContainText(words);
    await expect(reopened.getByRole("listitem")).toContainText("Cancelled");
    const clear = reopened.getByRole("button", { name: "Clear" });
    await clear.click();
    await expect(reopened).toContainText("Nothing heard yet.");
    await expect(clear).toBeDisabled();

    // After a daemon restart the live list is empty while the heard log still holds what was said.
    // The history reads the daemon's answer as a restarted one gives it: no live entries, the saved
    // rows counted. Clear stays available for the saved text, and deletes it. The dashboard renders
    // the popover's content, so its reads leave from the dashboard window.
    await dashboard.route(url => url.pathname === "/api/voice/heard" && !url.search, async route => {
      if (route.request().method() !== "GET") return route.continue();
      const read = await route.fetch();
      await route.fulfill({ response: read, json: { ...await read.json() as object, entries: [] } });
    });
    await sayAccepted(daemon, "Kept in the heard log");
    await expect(reopened.locator("footer")).toContainText("Text is saved on this Mac for 7 days. Audio is never stored.");
    await expect(clear).toBeEnabled();
    await expect(reopened).toContainText("Nothing heard yet.");
    await capturePopover(await app.browserWindow(reopenedWindow), "tray-history-clear-with-saved-text");
    const deletion = dashboard.waitForResponse(response => new URL(response.url()).pathname === "/api/voice/heard"
      && response.request().method() === "DELETE");
    await clear.click();
    expect((await deletion).status()).toBe(204);
    await expect(clear).toBeDisabled();
    const heard = await (await reopenedWindow.request.get(daemon.baseURL + "/api/voice/heard")).json() as { log: { stored: number } };
    expect(heard.log.stored).toBe(0);
  } finally { await app.close(); }
});
