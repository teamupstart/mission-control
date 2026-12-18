import test from "node:test";
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { buildSync } from "esbuild";
import { _electron, expect } from "@playwright/test";
import { assertElectronGuiLaunchAllowed } from "./helpers/electron-gui.ts";
import { tempDir } from "./temp-root.mjs";
import { withElectronStartupSlot } from "./helpers/electron-startup-slot.mjs";

test("voice surface placement Electron shell: simultaneous pill + corner rendering, Cmd+Opt+V priority focus (including in-window:top-center & Relaunch offers), and away-mode corner picker notifications across consolidation", {
  skip: process.platform !== "darwin",
  timeout: 60_000,
}, async (t) => {
  assertElectronGuiLaunchAllowed();
  const dir = tempDir("voice-surface-placement-electron-");
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const surfacePreload = join(dir, "surface.cjs");
  const mainPreload = join(dir, "main-preload.cjs");
  const entry = join(dir, "fixture.cjs");

  buildSync({
    entryPoints: ["src/preload/voice-surface.ts"],
    bundle: true,
    platform: "node",
    external: ["electron"],
    outfile: surfacePreload,
  });

  buildSync({
    stdin: {
      resolveDir: resolve("."),
      contents: `
        import { contextBridge, ipcRenderer } from "electron";
        import { focusVoiceCardInDocument } from "./src/shared/voice-focus-runtime.ts";
        import { VoiceAwayNotificationController } from "./src/web/lib/voice-away-notifications.ts";
        ipcRenderer.on("mission:focus-voice-confirmation", (_event, cardId) => {
          focusVoiceCardInDocument(document, typeof cardId === "string" ? cardId : undefined);
        });
        let awayFocused = false;
        let awayPermission = "granted";
        const awayController = new VoiceAwayNotificationController({
          hasFocus: () => awayFocused,
          notificationPermission: () => awayPermission,
          showDesktopNotice: (input) => ipcRenderer.invoke("mission:voice-card-notice", input),
          dismissDesktopNotice: (id) => ipcRenderer.send("mission:voice-card-dismiss", id),
          playInfoChime: () => {},
          now: () => performance.now(),
          newId: () => crypto.randomUUID(),
          runCardAction: () => {},
        });
        contextBridge.exposeInMainWorld("missionDesktop", {
          isDesktop: true,
          showVoiceCardNotice: (input) => ipcRenderer.invoke("mission:voice-card-notice", input),
          dismissVoiceCardNotice: (id) => ipcRenderer.send("mission:voice-card-dismiss", id),
          reportVoiceFocusTarget: (target) => ipcRenderer.send("mission:voice-focus-target", target),
        });
        contextBridge.exposeInMainWorld("awayDriver", {
          setFocus: (focused) => {
            awayFocused = Boolean(focused);
            if (awayFocused) awayController.onFocus();
            else awayController.onBlur();
          },
          setPermission: (permission) => { awayPermission = permission; },
          sync: (state) => {
            awayController.sync({
              enabled: true,
              independentPlacement: true,
              desktopVoice: true,
              desktopFloating: true,
              legacyInWindow: false,
              placements: state.placements,
              cards: new Map(state.cards.map((c) => [c.id, c])),
              sound: false,
              notifications: state.notifications ?? true,
            });
          },
          dispose: () => awayController.dispose(),
        });
      `,
    },
    bundle: true,
    platform: "node",
    external: ["electron"],
    alias: { "@shared": resolve("src/shared") },
    outfile: mainPreload,
  });

  buildSync({
    stdin: {
      resolveDir: resolve("."),
      contents: `
        import { EventEmitter } from "node:events";
        import { createServer } from "node:http";
        import { app, BrowserWindow, ipcMain } from "electron";
        import { attachVoiceWindow, voiceWindowOptions } from "./src/main/voice-windows.ts";
        import { registerVoiceCardNotifications } from "./src/main/voice-card-notification.ts";
        import {
          focusBestVoiceConfirmation,
          installAppMenu,
          registerVoiceFocusHost,
          reportVoiceFocusTarget,
        } from "./src/main/menu.ts";
        import { VoiceFocusTargetReportSchema } from "./src/shared/voice-focus.ts";

        const recordedNotices = [];
        class FakeNotification extends EventEmitter {
          static isSupported() { return true; }
          shown = false;
          closed = false;
          constructor(options) {
            super();
            this.options = options;
            recordedNotices.push(this);
          }
          show() { this.shown = true; }
          close() { this.closed = true; }
        }

        app.whenReady().then(async () => {
          installAppMenu({ onOpenSettings() {}, onCheckForUpdates() {} });
          const server = createServer((req, res) => {
            res.setHeader("Content-Type", "text/html");
            res.end("<!doctype html><title>" + req.url.slice(1) + "</title><style>*{margin:0}</style><div id=root></div>");
          });
          await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
          const origin = "http://127.0.0.1:" + server.address().port;

          let mainFocused = true;
          let dashboardShowCount = 0;

          const main = new BrowserWindow({
            width: 900,
            height: 640,
            show: true,
            webPreferences: {
              preload: ${JSON.stringify(mainPreload)},
              sandbox: true,
              contextIsolation: true,
              nodeIntegration: false,
            },
          });

          main.isFocused = () => mainFocused;
          const origShow = main.show.bind(main);
          main.show = () => {
            dashboardShowCount++;
            origShow();
          };

          registerVoiceCardNotifications(ipcMain, () => main, FakeNotification);
          registerVoiceFocusHost("dashboard", (cardId) => {
            if (main.isDestroyed()) return;
            main.show();
            main.webContents.send("mission:focus-voice-confirmation", cardId);
          });
          ipcMain.on("mission:voice-focus-target", (event, rawTarget) => {
            if (event.sender !== main.webContents || event.senderFrame !== event.sender.mainFrame) return;
            if (rawTarget === null) { reportVoiceFocusTarget(null); return; }
            const parsed = VoiceFocusTargetReportSchema.safeParse(rawTarget);
            if (parsed.success) reportVoiceFocusTarget(parsed.data);
          });

          main.webContents.setWindowOpenHandler(({ frameName }) => ({
            action: "allow",
            overrideBrowserWindowOptions: voiceWindowOptions(frameName, ${JSON.stringify(surfacePreload)}),
          }));
          main.webContents.on("did-create-window", (win, details) => {
            attachVoiceWindow(win, details.frameName, () => undefined, details.url);
          });

          globalThis.fixtureApi = {
            focusBest: () => focusBestVoiceConfirmation(),
            setMainFocused: (v) => { mainFocused = Boolean(v); },
            getDashboardShowCount: () => dashboardShowCount,
            getNotices: () => recordedNotices.map((n, index) => ({
              index,
              title: n.options.title,
              subtitle: n.options.subtitle,
              body: n.options.body,
              silent: n.options.silent,
              hasActions: Array.isArray(n.options.actions) && n.options.actions.length > 0,
              shown: n.shown,
              closed: n.closed,
            })),
            clickNotice: (index) => { recordedNotices[index]?.emit("click"); },
          };

          await main.loadURL(origin + "/Dashboard");
          await main.webContents.executeJavaScript("void window.open('/pill', 'pill')");
        });
      `,
    },
    bundle: true,
    platform: "node",
    external: ["electron"],
    outfile: entry,
  });

  const electronApp = await withElectronStartupSlot(() =>
    _electron.launch({ args: [entry, "--user-data-dir=" + dir] }),
  );
  t.after(() => electronApp.close());

  await expect.poll(async () => Promise.all(electronApp.windows().map((p) => p.title()))).toContain("Dashboard");
  await expect.poll(async () => Promise.all(electronApp.windows().map((p) => p.title()))).toContain("pill");

  const dashboard = electronApp.windows().find((p) => p.url().endsWith("/Dashboard"))!;
  const pill = electronApp.windows().find((p) => p.url().endsWith("/pill"))!;

  // 1. Simultaneous floating pill + in-window bottom-right corner rendering
  await pill.locator("#root").evaluate((el) => {
    el.innerHTML = `<div class="voice-standalone voice-pill">
      <article class="voice-card vc-pending" data-card-id="card-pending" data-card-state="pending" style="height:44px;width:300px">
        <button type="button" class="btn vc-cancel">Cancel</button>
        <button type="button" class="btn btn-send">Send now</button>
      </article>
    </div>`;
  });
  await dashboard.locator("#root").evaluate((el) => {
    el.innerHTML = `<div class="app">
      <div class="voice-card-stack" data-zone="bottom-right">
        <article class="voice-card vc-unsure" data-card-id="card-picker" data-card-state="unsure" data-origin-zone="bottom-right">
          <button type="button" class="vc-roster">Steve</button>
          <button type="button" class="btn vc-cancel">Cancel</button>
        </article>
        <article class="voice-card vc-held" data-card-id="card-held" data-card-state="held" data-origin-zone="bottom-right">
          <button type="button" class="btn">Open question</button>
          <button type="button" class="btn btn-ghost">Cancel message</button>
        </article>
        <article class="voice-card vc-not-running" data-card-id="card-settled" data-card-state="not-running" data-origin-zone="bottom-right">
          <button type="button" class="vc-dismiss" aria-label="Dismiss: Sidekick isn't running"></button>
          <button type="button" class="btn">Relaunch Sidekick</button>
        </article>
      </div>
    </div>`;
  });

  await expect.poll(() =>
    electronApp.evaluate(({ BrowserWindow }) => {
      const pillWin = BrowserWindow.getAllWindows().find((w) => w.getTitle() === "pill");
      return Boolean(pillWin?.isVisible());
    }),
  ).toBe(true);

  // 2. Cmd+Opt+V priority focus across windows: countdown -> picker -> held -> settled offer (Dismiss then Tab to Relaunch)
  await dashboard.evaluate(() => {
    window.missionDesktop?.reportVoiceFocusTarget?.({ host: "floating-pill", cardId: "card-pending", priority: 4 });
  });
  await expect.poll(() => electronApp.evaluate(() => (globalThis as unknown as { fixtureApi: { focusBest(): boolean } }).fixtureApi.focusBest())).toBe(true);
  await expect.poll(() => pill.evaluate(() => document.activeElement?.textContent?.trim())).toBe("Cancel");

  // Picker wins once countdown clears -> focuses first candidate row inside dashboard bottom-right
  await dashboard.evaluate(() => {
    window.missionDesktop?.reportVoiceFocusTarget?.({ host: "dashboard", cardId: "card-picker", priority: 3, zone: "bottom-right" });
  });
  await electronApp.evaluate(() => (globalThis as unknown as { fixtureApi: { focusBest(): boolean } }).fixtureApi.focusBest());
  await expect.poll(() => dashboard.evaluate(() => document.activeElement?.textContent?.trim())).toBe("Steve");

  // Held card wins -> focuses Open question
  await dashboard.evaluate(() => {
    window.missionDesktop?.reportVoiceFocusTarget?.({ host: "dashboard", cardId: "card-held", priority: 2, zone: "bottom-right" });
  });
  await electronApp.evaluate(() => (globalThis as unknown as { fixtureApi: { focusBest(): boolean } }).fixtureApi.focusBest());
  await expect.poll(() => dashboard.evaluate(() => document.activeElement?.textContent?.trim())).toBe("Open question");

  // Settled stopped-agent notice with Relaunch -> focuses button.vc-dismiss first, then Tab reaches Relaunch Sidekick
  await dashboard.evaluate(() => {
    window.missionDesktop?.reportVoiceFocusTarget?.({ host: "dashboard", cardId: "card-settled", priority: 1, zone: "bottom-right" });
  });
  await electronApp.evaluate(() => (globalThis as unknown as { fixtureApi: { focusBest(): boolean } }).fixtureApi.focusBest());
  await expect.poll(() => dashboard.evaluate(() => document.activeElement?.className)).toContain("vc-dismiss");
  await dashboard.keyboard.press("Tab");
  await expect.poll(() => dashboard.evaluate(() => document.activeElement?.textContent?.trim())).toBe("Relaunch Sidekick");

  // Non-floating desktop shell case (desktopFloating === false): card in dashboard in-window:top-center
  await dashboard.locator("#root").evaluate((el) => {
    el.innerHTML = `<div class="app">
      <div class="voice-card-stack" data-zone="top-center">
        <article class="voice-card vc-pending" data-card-id="card-inwin-tc" data-card-state="pending" data-origin-zone="top-center">
          <button type="button" class="btn vc-cancel">Cancel top center</button>
        </article>
      </div>
    </div>`;
  });
  await dashboard.evaluate(() => {
    window.missionDesktop?.reportVoiceFocusTarget?.({ host: "dashboard", cardId: "card-inwin-tc", priority: 4, zone: "top-center" });
  });
  const showsBeforeInWindowFocus = await electronApp.evaluate(() =>
    (globalThis as unknown as { fixtureApi: { getDashboardShowCount(): number } }).fixtureApi.getDashboardShowCount(),
  );
  await electronApp.evaluate(() => (globalThis as unknown as { fixtureApi: { focusBest(): boolean } }).fixtureApi.focusBest());
  await expect.poll(() => dashboard.evaluate(() => document.activeElement?.textContent?.trim())).toBe("Cancel top center");
  const showsAfterInWindowFocus = await electronApp.evaluate(() =>
    (globalThis as unknown as { fixtureApi: { getDashboardShowCount(): number } }).fixtureApi.getDashboardShowCount(),
  );
  assert.ok(showsAfterInWindowFocus > showsBeforeInWindowFocus, "Cmd+Opt+V reveals dashboard window for in-window:top-center");

  // Malformed mission:voice-focus-target IPC payloads are rejected by VoiceFocusTargetReportSchema without clobbering state
  await dashboard.evaluate(() => {
    const send = window.missionDesktop?.reportVoiceFocusTarget as unknown as ((payload: unknown) => void) | undefined;
    send?.({ host: "sidebar", cardId: "bad-host", priority: 4 });
    send?.({ host: "dashboard", cardId: "bad-prio", priority: 99 });
    send?.({ host: "dashboard", cardId: "extra-key", priority: 4, extra: true });
  });
  await electronApp.evaluate(() => (globalThis as unknown as { fixtureApi: { focusBest(): boolean } }).fixtureApi.focusBest());
  await expect.poll(() => dashboard.evaluate(() => document.activeElement?.textContent?.trim())).toBe("Cancel top center");

  // Sending null clears the reported target and falls back to the still-visible floating pill; hiding pill disables focusBest()
  await dashboard.evaluate(() => {
    window.missionDesktop?.reportVoiceFocusTarget?.(null);
  });
  await expect.poll(() => electronApp.evaluate(() => (globalThis as unknown as { fixtureApi: { focusBest(): boolean } }).fixtureApi.focusBest())).toBe(true);
  await expect.poll(() => pill.evaluate(() => document.activeElement?.textContent?.trim())).toBe("Cancel");
  await pill.locator("#root").evaluate((el) => { el.innerHTML = ""; });
  await expect.poll(() =>
    electronApp.evaluate(({ BrowserWindow }) => {
      const pillWin = BrowserWindow.getAllWindows().find((w) => w.getTitle() === "pill");
      return Boolean(pillWin?.isVisible());
    }),
  ).toBe(false);
  assert.equal(
    await electronApp.evaluate(() => (globalThis as unknown as { fixtureApi: { focusBest(): boolean } }).fixtureApi.focusBest()),
    false,
    "with reported target cleared and no visible floating window, Cmd+Opt+V has no target",
  );

  // 3. Away-mode corner picker silent native notification driven end-to-end by the production VoiceAwayNotificationController over Electron IPC
  type AwayDriver = {
    setFocus(focused: boolean): void;
    setPermission(permission: string): void;
    sync(state: {
      placements: { countdown: string; notices: string; picker: string };
      cards: Array<Record<string, unknown>>;
      notifications?: boolean;
    }): void;
    dispose(): void;
  };
  const basePlacements = { countdown: "top-center", notices: "top-center", picker: "bottom-right" };
  const makePickerCard = (id: string, text: string, state: "unsure" | "held" = "unsure") => ({
    id,
    state,
    reason: "addressed",
    deadline: null,
    openQuestions: 0,
    parts: [{ target: null, text, ...(state === "held" ? { outcome: "held" } : {}) }],
    candidates: [],
  });

  // Main-process focused guard: when owner.isFocused() is true, main returns "window-focused" and emits 0 notifications
  await electronApp.evaluate(() => {
    (globalThis as unknown as { fixtureApi: { setMainFocused(v: boolean): void } }).fixtureApi.setMainFocused(true);
  });
  await dashboard.evaluate(({ placements, card }) => {
    const driver = (window as unknown as { awayDriver: AwayDriver }).awayDriver;
    driver.setFocus(false);
    driver.sync({ placements, cards: [card] });
  }, { placements: basePlacements, card: makePickerCard("picker-1", "check the build") });
  await new Promise((resolve) => setTimeout(resolve, 250));
  const noticesWhileMainFocused = await electronApp.evaluate(() =>
    (globalThis as unknown as { fixtureApi: { getNotices(): unknown[] } }).fixtureApi.getNotices(),
  );
  assert.equal(noticesWhileMainFocused.length, 0, "focused Electron owner window must refuse away picker notification");

  // Unfocus main window and trigger controller blur -> production VoiceAwayNotificationController emits 1 silent picker notice via IPC
  await electronApp.evaluate(() => {
    (globalThis as unknown as { fixtureApi: { setMainFocused(v: boolean): void } }).fixtureApi.setMainFocused(false);
  });
  const showsBeforeAway = await electronApp.evaluate(() =>
    (globalThis as unknown as { fixtureApi: { getDashboardShowCount(): number } }).fixtureApi.getDashboardShowCount(),
  );
  await dashboard.evaluate(() => {
    (window as unknown as { awayDriver: AwayDriver }).awayDriver.setFocus(false);
  });

  await expect.poll(async () => {
    const list = await electronApp.evaluate(() =>
      (globalThis as unknown as { fixtureApi: { getNotices(): Array<{ subtitle: string; silent: boolean; hasActions: boolean; shown: boolean; closed: boolean }> } }).fixtureApi.getNotices(),
    );
    return list.length;
  }).toBe(1);

  const firstNotice = (await electronApp.evaluate(() =>
    (globalThis as unknown as { fixtureApi: { getNotices(): Array<{ title: string; subtitle: string; silent: boolean; hasActions: boolean; shown: boolean; closed: boolean }> } }).fixtureApi.getNotices(),
  ))[0]!;
  assert.equal(firstNotice.title, "Who is this for?");
  assert.equal(firstNotice.subtitle, "Click to open Mission Control");
  assert.equal(firstNotice.silent, true);
  assert.equal(firstNotice.hasActions, false);
  assert.equal(firstNotice.closed, false);

  // Consolidate into [data-compact-lane="true"] and restore back to [data-zone="bottom-right"] while re-syncing
  // the production VoiceAwayNotificationController: live notification must stay open without dismissing or duplicating.
  await dashboard.locator("#root").evaluate((el) => {
    el.innerHTML = `<div class="app">
      <div class="voice-card-stack" data-compact-lane="true">
        <article class="voice-card vc-unsure" data-card-id="picker-1" data-origin-zone="bottom-right">Picker 1</article>
      </div>
    </div>`;
  });
  await dashboard.evaluate(({ placements, card }) => {
    (window as unknown as { awayDriver: AwayDriver }).awayDriver.sync({ placements, cards: [card] });
  }, { placements: basePlacements, card: makePickerCard("picker-1", "check the build") });
  await dashboard.locator("#root").evaluate((el) => {
    el.innerHTML = `<div class="app">
      <div class="voice-card-stack" data-zone="bottom-right">
        <article class="voice-card vc-unsure" data-card-id="picker-1" data-origin-zone="bottom-right">Picker 1</article>
      </div>
    </div>`;
  });
  await dashboard.evaluate(({ placements, card }) => {
    (window as unknown as { awayDriver: AwayDriver }).awayDriver.sync({ placements, cards: [card] });
  }, { placements: basePlacements, card: makePickerCard("picker-1", "check the build") });

  const noticesAfterTransition = await electronApp.evaluate(() =>
    (globalThis as unknown as { fixtureApi: { getNotices(): Array<{ closed: boolean }> } }).fixtureApi.getNotices(),
  );
  assert.equal(noticesAfterTransition.length, 1);
  assert.equal(noticesAfterTransition[0]!.closed, false, "consolidation and restoration must not dismiss live picker notice");
  const showsDuringAway = await electronApp.evaluate(() =>
    (globalThis as unknown as { fixtureApi: { getDashboardShowCount(): number } }).fixtureApi.getDashboardShowCount(),
  );
  assert.equal(showsDuringAway, showsBeforeAway, "away picker notice must not steal focus before click");

  // Second corner held card opening while consolidated emits once via its logical corner placement
  await dashboard.evaluate(({ placements, cards }) => {
    (window as unknown as { awayDriver: AwayDriver }).awayDriver.sync({ placements, cards });
  }, {
    placements: basePlacements,
    cards: [
      makePickerCard("picker-1", "check the build", "unsure"),
      makePickerCard("picker-2", "run lint", "held"),
    ],
  });
  await expect.poll(async () => {
    const list = await electronApp.evaluate(() =>
      (globalThis as unknown as { fixtureApi: { getNotices(): unknown[] } }).fixtureApi.getNotices(),
    );
    return list.length;
  }).toBe(2);

  // Clicking the first native picker notification reveals Mission Control
  await electronApp.evaluate(() => {
    (globalThis as unknown as { fixtureApi: { clickNotice(i: number): void } }).fixtureApi.clickNotice(0);
  });
  await expect.poll(() =>
    electronApp.evaluate(() =>
      (globalThis as unknown as { fixtureApi: { getDashboardShowCount(): number } }).fixtureApi.getDashboardShowCount(),
    ),
  ).toBeGreaterThan(showsBeforeAway);

  // Moving picker placement off a corner to a floating surface causes the controller to dismiss notice #2 over IPC
  await dashboard.evaluate(({ placements, cards }) => {
    (window as unknown as { awayDriver: AwayDriver }).awayDriver.sync({ placements, cards });
  }, {
    placements: { countdown: "top-center", notices: "top-center", picker: "top-center" },
    cards: [
      makePickerCard("picker-1", "check the build", "unsure"),
      makePickerCard("picker-2", "run lint", "held"),
    ],
  });
  await expect.poll(async () => {
    const list = await electronApp.evaluate(() =>
      (globalThis as unknown as { fixtureApi: { getNotices(): Array<{ closed: boolean }> } }).fixtureApi.getNotices(),
    );
    return list[1]?.closed;
  }).toBe(true);

  // Moving picker back to bottom-right emits a third notice, and returning window focus dismisses it via controller IPC
  await dashboard.evaluate(({ placements, card }) => {
    (window as unknown as { awayDriver: AwayDriver }).awayDriver.sync({ placements, cards: [card] });
  }, { placements: basePlacements, card: makePickerCard("picker-3", "deploy staging", "unsure") });
  await expect.poll(async () => {
    const list = await electronApp.evaluate(() =>
      (globalThis as unknown as { fixtureApi: { getNotices(): unknown[] } }).fixtureApi.getNotices(),
    );
    return list.length;
  }).toBe(3);
  await dashboard.evaluate(() => {
    (window as unknown as { awayDriver: AwayDriver }).awayDriver.setFocus(true);
  });
  await expect.poll(async () => {
    const list = await electronApp.evaluate(() =>
      (globalThis as unknown as { fixtureApi: { getNotices(): Array<{ closed: boolean }> } }).fixtureApi.getNotices(),
    );
    return list[2]?.closed;
  }).toBe(true);
  await dashboard.evaluate(() => {
    (window as unknown as { awayDriver: AwayDriver }).awayDriver.dispose();
  });
});
