// First, on purpose: it fills the installed service's port and state home before harness-runtime reads them.
import "./service-endpoint.ts";
import { logMain } from "./main-log.ts";
import { observeUpdateLaunch, unmanagedLaunchMessage } from "./launch-health.ts";
import { removeMigrationSourceLogin } from "./migration-integration-ports.ts";
import { migrationStartupGate } from "../../scripts/migration-runtime.mjs";
import { repairMigration } from "../../scripts/install-migration.mjs";
import { inspectMigrationIntegrations, repairMigrationIntegrations } from "./migration-integrations.ts";
// Mission Control - macOS desktop shell.
//
// Wraps the existing loopback daemon + React UI in a native app: packaged builds
// supervise the daemon (adopting one that's already running), while development
// leaves it to `dev:server`. The shell shows the dashboard in a window that
// hides-on-close and keeps a menu-bar presence so alerts fire with no window
// open. The daemon and UI are reused unchanged.

import { registerVoiceCardNotifications } from "./voice-card-notification.ts";
import { app, dialog, ipcMain, Notification, session, shell } from "electron";
import { randomUUID } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { stateDir, PORT, BASE_URL } from "@shared/harness-runtime.mjs";
import { featureFlagsAt, stageBundledModAtStart } from "./headless-mod-stage.ts";
import { daemonCompatibility, startDaemon } from "./daemon.ts";
import {
  attachToService, attachedForeman, recoverUnavailableService, restartBackgroundService, serviceRegistered,
  loadMissingServiceJobs, uninstallBackgroundService, watchServiceRemoval,
} from "./background-service.ts";
import type { DaemonController } from "./daemon.ts";
import {
  BACKGROUND_DRAIN_TIMEOUT_MS,
  drainBackgroundStart,
  ownElectronBackgroundStart,
  type BackgroundStartOwnership,
} from "./daemon-policy.ts";
import { announceStartupNotice } from "./startup-notice.ts";
import { showStartupNoticeWindow } from "./startup-notice-window.ts";
import { holdQuitUntilDrained } from "./quit-drain.ts";
import { startForeman, type ForemanController } from "./foreman.ts";
import { foremanLogPath } from "../server/foreman/decision-log.ts";
import { openLinkScript, parseOpenLink } from "./open-link.ts";
import { createWindow, getMainWindow, onMainWindowClosed, onMainWindowLoaded, showWindow, stopWindowStartup } from "./window.ts";
import { voiceRevealHandler } from "./voice-reveal.ts";
import { installAppMenu, registerVoiceFocusHost, reportVoiceFocusTarget, setRendererOwnsNumberRow } from "./menu.ts";
import { VoiceFocusTargetReportSchema } from "../shared/voice-focus.ts";
import { createTray, destroyTray, setTrayVoice } from "./tray.ts";
import { shellVoiceSigner } from "./voice-signing.ts";
import { startShellVoice } from "./voice-state.ts";
import { installIntegrations, removeIntegrations, migrationIntegrationPorts } from "./integrations.ts";
import { serialIntegrationActions } from "./integration-actions.ts";
import { armProductIssueAuthorization } from "./product-issue-authorization.ts";
import { armResidentLaunchAuthorization, armSessionControlAuthorization, armSessionSettingsAuthorization, armWorkflowDecisionAuthorization } from "./session-control-authorization.ts";
import { serveDashboardClick } from "./dashboard-click-ipc.ts";
import { registerWindowBackgroundIpc } from "../server/window-background.ts";
import { isQuitting, setQuitting } from "./lifecycle.ts";
import { askServiceRecovery } from "./service-recovery-dialog.ts";
import {
  createDefaultUpdaterPort,
  requestUpdateQuit,
  UpdateController,
  type UpdateDialogs,
} from "./updater.ts";
import type { UpdateSnapshot } from "../shared/update.ts";
import { UPDATE_DIALOGS } from "../shared/update-dialog.ts";
import type { UpdateDialogChoice, UpdateDialogContent } from "../shared/update-dialog.ts";
import { UpdateDialogPresenter, type DialogDelivery } from "./update-dialog.ts";
import { initializeExecutableEnvironment } from "../server/executables/locator.ts";
import { appSourceCommit, bundleShortVersion } from "./bundle-version.ts";
import { readReceipt } from "../shared/install-receipt.mjs";
import type { InstallReceipt } from "../shared/install-receipt-schema.mjs";
import {
  classifyInstallIdentity,
  identityUpdateBlock,
  type InstallIdentity,
} from "./install-identity.ts";
import { runningBundlePath, startPackagedShell } from "./startup-handover.ts";
import { readBinaryEnrollment, startBinaryEnrollment } from "./binary-enrollment.ts";
import { temporaryInstallLocation } from "../../scripts/binary-install-policy.mjs";
import { confirmBinaryInstallation } from "./binary-install-window.ts";

app.setName("Mission Control");

const appRoot = app.getAppPath();
// Keep the identity of this running process if another installer replaces its path on disk.
const runningCommit = appSourceCommit(appRoot);
const runningBundle = runningBundlePath(appRoot, app.isPackaged);

/**
 * What is installed, and what this process is, from ONE read of the receipt.
 *
 * Re-read on every call rather than cached, because every caller after the first wants the
 * answer as it is now: the receipt is a file another install can rewrite while this app is
 * open, and the updater asks again before it hands a bundle to the helper.
 *
 * The receipt is read once per call and the classification is made from that same value, so a
 * caller can never be handed an eligibility verdict about one receipt and the contents of
 * another. That pairing is the whole reason this returns both.
 */
function readInstallState(): { identity: InstallIdentity; receipt: InstallReceipt | null } {
  const receipt = readReceipt();
  if (!runningBundle) return { identity: { state: "unmanaged" }, receipt };
  return {
    identity: classifyInstallIdentity({
      runningBundle,
      runningCommit,
      receipt,
      home: homedir(),
      exists: existsSync,
      bundleCommit: (path) => appSourceCommit(join(path, "Contents", "Resources", "app")),
      bundleVersion: bundleShortVersion,
    }),
    receipt,
  };
}

// The one decision taken before anything is started, wiring and all: see
// `startup-handover.ts` for why a hand-over asks for no lock at all, and why a failed one
// keeps running. Everything it needs beyond `app` is built there, so the connection between
// the decision and the subprocess that carries it out is covered by that module's tests
// rather than left to this entry point, which no test can import.
let runtimeReady = false;
let migratedStartup = false;
let requireFreshDaemon = false;
const startupGate = (): ReturnType<typeof migrationStartupGate> => runningBundle
  ? migrationStartupGate({stateDirectory: existsSync(stateDir()) ? realpathSync(stateDir()) : stateDir(), runningBundle,
      nonce: process.argv.includes("--mission-migration") ? process.argv[process.argv.indexOf("--mission-migration") + 1] : undefined, port: PORT})
  : Promise.resolve({proceed: true, committed: false, fresh: false});

const paths = {
  serverEntry: join(appRoot, "dist", "server", "index.mjs"),
  foremanEntry: join(appRoot, "dist", "server", "foreman-worker.mjs"),
  webDir: join(appRoot, "dist", "web"),
  preload: join(appRoot, "dist", "preload", "index.cjs"),
  trayIcon: join(appRoot, "build", "trayTemplate.png"),
};

let voice: ReturnType<typeof startShellVoice> | null = null;
let backgroundStart: BackgroundStartOwnership<DaemonController, ForemanController> | null = null;
let updater: UpdateController | null = null;
let stopUpdateSubscription: (() => void) | null = null;

function showIntegrationResult(title: string, message: string): void {
  const win = getMainWindow();
  const opts = { type: "info" as const, title, message };
  if (win) void dialog.showMessageBox(win, opts);
  else void dialog.showMessageBox(opts);
}

/**
 * Every update question, drawn by the dashboard.
 *
 * These were seven `dialog.showMessageBox` calls, which is the one surface in the product
 * that did not look like the product: a grey platform sheet with system buttons, shown for
 * the one job - the app updating itself - where an operator most needs to recognise who is
 * asking. The words and the answers now live in `shared/update-dialog.ts` and the drawing
 * in `web/components/UpdateDialog.tsx`. No platform sheet is left in this path: a second,
 * unthemed auto-update surface is the thing being removed, not a fallback worth keeping.
 */
const updateDialogPresenter = new UpdateDialogPresenter({
  log: logMain,
  canPresent: () => {
    const win = getMainWindow();
    if (!win || win.isDestroyed() || !win.isVisible()) return false;
    return !win.webContents.isLoading();
  },
  reveal: () => showWindow(paths.preload),
  send: (request) => {
    const wc = getMainWindow()?.webContents;
    if (!wc || wc.isDestroyed() || wc.isLoading()) return false;
    wc.send("mission:update-dialog", request);
    return true;
  },
  newId: () => randomUUID(),
  delay: (ms, fn) => {
    const timer = setTimeout(fn, ms);
    return () => clearTimeout(timer);
  },
});

/** Ask, and translate the modal's two words back into the updater's own vocabulary. */
function askUpdate(content: UpdateDialogContent, delivery?: DialogDelivery): Promise<UpdateDialogChoice> {
  return updateDialogPresenter.present(content, delivery);
}

const updateDialogs: UpdateDialogs = {
  async available(release) {
    if ((await askUpdate(UPDATE_DIALOGS.available(release))) !== "confirm") return "defer";
    // Unchanged from the flow this replaced. The build is about to start, and its progress
    // is drawn in the dashboard. Someone who accepted from the menu bar with the window
    // hidden would otherwise get no sign at all - which is the complaint that path exists
    // to answer.
    showWindow(paths.preload);
    return "apply";
  },
  async upToDate(version, pendingVersion) {
    await askUpdate(UPDATE_DIALOGS.upToDate(version, pendingVersion));
  },
  async preparing(version, stage) {
    // Unchanged from the flow this replaced: this phase revealed the window before it said
    // anything, because the progress it is reporting on is drawn there.
    showWindow(paths.preload);
    await askUpdate(UPDATE_DIALOGS.preparing(version, stage));
  },
  async ready(version, migration) {
    const choice = await askUpdate(UPDATE_DIALOGS.ready(version, migration));
    return choice === "confirm" ? "install" : choice === "system" ? "system" : "defer";
  },
  async applying(version) {
    await askUpdate(UPDATE_DIALOGS.applying(version));
  },
  async error(message) {
    await askUpdate(UPDATE_DIALOGS.error(message));
  },
  async outcome(outcome, delivery) {
    await askUpdate(UPDATE_DIALOGS.outcome(outcome), delivery);
  },
};

// A destroyed renderer cannot answer, and `checkForUpdates()` is awaiting one. Settle
// anything outstanding as the dismissal it would have got from "Later", rather than leaving
// the update wedged on an answer that can never arrive. Skipped during a quit, where the
// process is going away and nothing is waiting on the result.
onMainWindowClosed(() => {
  if (!isQuitting()) updateDialogPresenter.detach();
});

// Reveal the dashboard and tell the renderer to open the Settings panel. Backs
// both the native "Settings…" menu item (⌘,) and any future app-level trigger.
function openSettings(): void {
  showWindow(paths.preload);
  const wc = getMainWindow()?.webContents;
  if (!wc) return;
  if (wc.isLoading()) wc.once("did-finish-load", () => wc.send("mission:open-settings"));
  else wc.send("mission:open-settings");
}

function pushUpdateSnapshot(snapshot: UpdateSnapshot): void {
  const wc = getMainWindow()?.webContents;
  if (!wc) return;
  if (wc.isLoading()) wc.once("did-finish-load", () => wc.send("mission:update-state", snapshot));
  else wc.send("mission:update-state", snapshot);
}

// The menu, the tray and the dashboard share one queue, so an Install still waiting on the
// daemon's flags can never land after a Remove asked for later.
const integrationActions = serialIntegrationActions({
  install: async () => installIntegrations(await featureFlagsAt(BASE_URL)),
  remove: () => removeIntegrations(),
});

function registerIpc(updateController: UpdateController): void {
  registerVoiceCardNotifications(ipcMain, getMainWindow, Notification);
  registerVoiceFocusHost("dashboard", (cardId?: string) => {
    const mainWin = getMainWindow();
    if (!mainWin || mainWin.isDestroyed()) return;
    showWindow(paths.preload);
    mainWin.webContents.send("mission:focus-voice-confirmation", cardId);
  });
  onMainWindowClosed(() => reportVoiceFocusTarget(null));
  ipcMain.on("mission:voice-focus-target", (event, rawTarget: unknown) => {
    const mainWin = getMainWindow();
    if (!mainWin || event.sender !== mainWin.webContents || event.senderFrame !== event.sender.mainFrame) return;
    if (rawTarget === null) {
      reportVoiceFocusTarget(null);
      return;
    }
    const parsed = VoiceFocusTargetReportSchema.safeParse(rawTarget);
    if (parsed.success) reportVoiceFocusTarget(parsed.data);
  });
  ipcMain.handle("mission:voice-microphone", (event, action?: string) => {
    if (event.sender === getMainWindow()?.webContents && event.senderFrame === event.sender.mainFrame) {
      if (!voice) return "unavailable";
      return action === "check" ? voice.checkMicrophone() : voice.fixMicrophone();
    }
    return "unavailable";
  });
  ipcMain.on("mission:voice-reveal-dashboard", voiceRevealHandler({
    owner: () => getMainWindow()?.webContents,
    show: () => showWindow(paths.preload),
    focusApp: () => app.focus({ steal: true }),
    platform: process.platform,
  }));
  ipcMain.handle("mission:version", () => app.getVersion());
  ipcMain.handle("mission:open-external", (_e, url: string) => shell.openExternal(url));
  ipcMain.handle("mission:install-integrations", async () => {
    const r = await integrationActions.install();
    showIntegrationResult(r.ok ? "Integrations installed" : "Install failed", r.message);
    return r;
  });
  ipcMain.handle("mission:remove-integrations", async () => {
    const r = await integrationActions.remove();
    showIntegrationResult("Integrations", r.message);
    return r;
  });
  const dashboard = () => getMainWindow()?.webContents;
  serveDashboardClick(ipcMain, "mission:product-issue-report-click", dashboard, armProductIssueAuthorization);
  serveDashboardClick(ipcMain, "mission:session-control-click", dashboard, armSessionControlAuthorization);
  serveDashboardClick(ipcMain, "mission:session-settings-click", dashboard, armSessionSettingsAuthorization);
  serveDashboardClick(ipcMain, "mission:resident-launch-click", dashboard, armResidentLaunchAuthorization);
  serveDashboardClick(ipcMain, "mission:workflow-decision-click", dashboard, armWorkflowDecisionAuthorization);
  ipcMain.handle("mission:update-get-state", () => updateController.getSnapshot());
  ipcMain.handle("mission:update-check", () => updateController.check(true));
  ipcMain.handle("mission:update-set-alpha", (event, alpha: boolean) => {
    if (event.sender !== getMainWindow()?.webContents) throw new Error("Only the dashboard can change alpha mode.");
    return updateController.setAlpha(alpha);
  });
  ipcMain.handle("mission:update-apply", () => updateController.apply());
  ipcMain.handle("mission:update-install", () => updateController.install());
  ipcMain.handle("mission:update-keep-system", (event) => event.sender === getMainWindow()?.webContents ? updateController.keepSystem() : false);
  ipcMain.handle("mission:binary-install-state", (event) => event.sender === getMainWindow()?.webContents && runningBundle ? readBinaryEnrollment(runningBundle, stateDir()) : null);
  ipcMain.handle("mission:binary-install-enroll", (event) => {
    if (event.sender !== getMainWindow()?.webContents || !runningBundle) throw new Error("Enrollment requires the packaged application window");
    return startBinaryEnrollment(runningBundle, stateDir());
  });
  ipcMain.handle("mission:update-repair-migration", (event) => event.sender === getMainWindow()?.webContents ? updateController.retryMigrationRepair(true) : undefined);
  ipcMain.handle("mission:update-cancel", () => updateController.cancel());
  ipcMain.handle("mission:update-defer", () => updateController.defer());
  ipcMain.handle("mission:update-dismiss-outcome", (event, outcome) =>
    event.sender === getMainWindow()?.webContents && updateController.dismissOutcome(outcome));
  // The dialog channels are `on`, not `handle`: main is the one asking, so the renderer
  // pushes an announcement and an answer rather than invoking for a result. Both are
  // refused from any sender but the dashboard's own contents, the way the product-issue
  // authorization above is.
  ipcMain.on("mission:update-dialog-ready", (event) => {
    if (event.sender !== getMainWindow()?.webContents) return;
    updateDialogPresenter.attach();
  });
  ipcMain.on("mission:update-dialog-received", (event, id: unknown) => {
    if (event.sender !== getMainWindow()?.webContents) return;
    updateDialogPresenter.received(id);
  });
  ipcMain.on("mission:update-dialog-choice", (event, payload: unknown) => {
    if (event.sender !== getMainWindow()?.webContents) return;
    const answer = payload as { id?: unknown; choice?: unknown } | null;
    updateDialogPresenter.answer(answer?.id, answer?.choice);
  });
  // Which of ⌘0/⌘-/⌘= the View menu may keep. The dashboard reports whether it is claiming
  // the number row for the fleet's session jumps; the menu holds those accelerators whenever it is
  // not, so switching the preference off gives the keys back to zoom instead of leaving
  // three keys that nothing answers to. See `menu-template.ts`.
  ipcMain.handle("mission:card-jump-keys", (_e, claimed: boolean) => {
    setRendererOwnsNumberRow(claimed === true);
  });
  // The skin's background, reported by `src/web/lib/skin.ts` whenever a skin is applied, and
  // repainted behind the page. The next launch's colour is the daemon's, from the stored skin.
  registerWindowBackgroundIpc(ipcMain, getMainWindow);
}

// `mctl open` hands a dashboard link to the running app (`open -a <bundle> <link>`). Only the
// daemon's own links, in the shapes `mctl open` prints, are followed (`parseOpenLink`), and the window then acknowledges the link to its own daemon.
app.on("open-url", (event, url) => {
  event.preventDefault();
  const link = runtimeReady ? parseOpenLink(url, BASE_URL) : null;
  if (link === null) return;
  showWindow(paths.preload);
  const wc = getMainWindow()?.webContents;
  if (!wc) return;
  const go = (): void => void wc.executeJavaScript(openLinkScript(link)).catch(() => undefined);
  if (wc.isLoading()) wc.once("did-finish-load", go);
  else go();
});

app.on("second-instance", () => { if (runtimeReady) showWindow(paths.preload); });

app.on("activate", () => {
  if (!runtimeReady) return;
  showWindow(paths.preload);
  updater?.onActivate();
});

// The window hides on close and stays resident (menu bar), so we intentionally
// do NOT quit when all windows are gone - the tray keeps the app (and alerts)
// alive until the user explicitly quits.
app.on("window-all-closed", () => {
  /* keep running for the tray */
});

function stopShell(): void {
  setQuitting(true);
  stopWindowStartup();
  stopUpdateSubscription?.();
  stopUpdateSubscription = null;
  updater?.stop();
  destroyTray();
}

/**
 * Stop the daemon and Foreman and wait, bounded, for them to finish their own shutdown - which is
 * where workflow checks are torn down. `holdQuitUntilDrained` (`quit-drain.ts`) says why every
 * quit must wait for it.
 */
async function drainBackground(): Promise<void> {
  return drainBackgroundStart(backgroundStart, BACKGROUND_DRAIN_TIMEOUT_MS, voice).then((result) => {
    if (result === "timed-out") logMain(`background processes did not exit within ${BACKGROUND_DRAIN_TIMEOUT_MS}ms of quitting; leaving them to Electron`);
  });
}

holdQuitUntilDrained(app, {beforeQuit: stopShell, owned: () => backgroundStart !== null, drain: drainBackground});

app.whenReady().then(async () => {
  let temporaryInstall = false;
  try { temporaryInstall = !!runningBundle && temporaryInstallLocation(runningBundle); }
  catch (error) {
    dialog.showErrorBox("Installation location needs attention", error instanceof Error ? error.message : String(error));
    app.exit(1); return;
  }
  if (runningBundle && temporaryInstall) {
    try {
      const enrollment = readBinaryEnrollment(runningBundle, stateDir());
      if (!enrollment?.action) throw new Error(enrollment?.message ?? "Copy this developer app into Applications before opening it.");
      if (await confirmBinaryInstallation(enrollment)) await startBinaryEnrollment(runningBundle, stateDir());
    } catch (error) { dialog.showErrorBox("Installation needs attention", error instanceof Error ? error.message : String(error)); }
    app.exit(0);
    return;
  }
  if (process.argv.includes("--mission-migration-remove-login")) {
    try {
      if (!runningBundle) throw new Error("Login cleanup requires a packaged source app.");
      removeMigrationSourceLogin({stateDirectory: stateDir(), runningBundle,
        nonce: process.argv[process.argv.indexOf("--mission-migration-remove-login") + 1] ?? "", app});
      app.exit(0);
    } catch (error) { console.error("Migration login cleanup failed:", error); app.exit(1); }
    return;
  }
  try {
    const gate = await startupGate();
    if (!gate.proceed) {
      if (gate.notice) {
        await announceStartupNotice(gate.notice, {
          supported: () => Notification.isSupported(),
          show: (body, onShown) => {
            const notice = new Notification({title: "Mission Control", body, silent: true});
            notice.once("show", onShown);
            notice.show();
          },
          fallback: showStartupNoticeWindow,
          log: logMain,
        });
      }
      app.exit(0);
      return;
    }
    migratedStartup = gate.committed;
    requireFreshDaemon = gate.fresh || process.argv.includes("--mission-binary-first-launch");
    const startup = startPackagedShell({app, identity: () => readInstallState().identity, log: (line) => console.error(line)});
    if (!startup.proceed) return;
    if (gate.committed && readInstallState().receipt?.appPath !== runningBundle) {
      throw new Error("The committed personal app could not be opened. Reinstall or reopen that app; the older system runtime will not be started.");
    }
  } catch (error) {
    dialog.showErrorBox("Mission Control installation needs recovery", error instanceof Error ? error.message : String(error));
    app.exit(1);
    return;
  }
  runtimeReady = true;
  // Finder, Dock, and LaunchAgent environments are routinely minimal. Build the same
  // bounded executable snapshot the daemon owns before the shell starts any child process.
  await initializeExecutableEnvironment();
  // Auto-grant the Notification permission for the daemon/Vite origin so the
  // dashboard's "Enable desktop alerts" resolves to `granted` (OS-level delivery
  // is still governed by System Settings → Notifications → Mission Control).
  session.defaultSession.setPermissionRequestHandler((_wc, permission, cb) => {
    cb(permission === "notifications");
  });

  const launchWarning = runningBundle && process.platform === "darwin" ? await unmanagedLaunchMessage(runningBundle) : null;
  if (launchWarning) logMain(`unmanaged app launch: ${launchWarning}`);

  let voiceSigner: Awaited<ReturnType<typeof shellVoiceSigner>>;
  // A registered background service owns the daemon and Foreman: the shell attaches and never stops them.
  const attachedService = !process.env.MISSION_DEV_SERVER_URL && serviceRegistered(process.env.HOME ?? homedir());
  if (attachedService) logMain("background service registered: attaching instead of starting the daemon and Foreman");
  const serviceEnv = { env: process.env, ...(runningBundle ? { appPath: runningBundle } : {}) };
  const requireRestarted = async (): Promise<void> => {
    const result = await restartBackgroundService(serviceEnv);
    if (!result.ok) throw new Error(result.failures.map((f) => `${f.label}: ${f.message}`).join("; "));
  };
  // The Settings controls call the very daemon that is down, so a service that never answers gets a desktop
  // choice that works before any dashboard has loaded.
  const offerServiceRecovery = (): Promise<unknown> => recoverUnavailableService({
    choose: askServiceRecovery,
    restart: () => restartBackgroundService(serviceEnv),
    uninstall: () => uninstallBackgroundService(serviceEnv),
    answered: async () => {
      for (let i = 0; i < 40; i += 1) {
        if (await daemonCompatibility() === "compatible") return true;
        await new Promise((r) => setTimeout(r, 500));
      }
      return false;
    },
    log: logMain,
  }).catch((error: unknown) => logMain(`background service recovery failed: ${error instanceof Error ? error.message : String(error)}`));
  const ownProcesses = (): BackgroundStartOwnership<DaemonController, ForemanController> => ownElectronBackgroundStart(
    process.env.MISSION_DEV_SERVER_URL,
    () => startDaemon({
      serverEntry: paths.serverEntry,
      voiceVerifier: process.platform === "darwin" ? () => voiceSigner?.daemonEnv.MISSION_VOICE_SHELL_PUBLIC_KEY : undefined,
      webDir: paths.webDir,
      // Logs live beside the daemon's own state (honors MISSION_HOME), matching where
      // it keeps its db + token.
      logPath: join(stateDir(), "daemon.log"),
      requireFresh: requireFreshDaemon,
      ...(runningBundle ? { app: { executable: process.execPath, appRoot } } : {}),
    }),
    async () => startForeman({ workerEntry: paths.foremanEntry, cwd: appRoot, logPath: foremanLogPath() }),
  );
  backgroundStart = attachedService
    ? ownElectronBackgroundStart(
      process.env.MISSION_DEV_SERVER_URL,
      () => attachToService({
        compatibility: () => daemonCompatibility(),
        // launchd's refusals are thrown so the attach log says which job and why.
        // Loaded but not answering yet is a daemon that is still starting: load what is missing and never kickstart,
        // which would interrupt work Foreman already picked up.
        load: async () => {
          const result = await loadMissingServiceJobs(serviceEnv);
          if (!result.ok) throw new Error(result.failures.map((f) => `${f.label}: ${f.message}`).join("; "));
        },
        restart: async () => { await requireRestarted(); },
        log: logMain,
      }).then(async (attached) => {
        // A compatible daemon does not mean Foreman's job is loaded; load it without touching the daemon.
        const loaded = await loadMissingServiceJobs(serviceEnv).catch((error: unknown) => ({ ok: false, failures: [{ label: "service", message: error instanceof Error ? error.message : String(error) }] }));
        for (const failed of loaded.failures) logMain(`background service job ${failed.label} did not load: ${failed.message}`);
        if (!attached.answered) void offerServiceRecovery();
        return attached;
      }),
      async () => attachedForeman,
    )
    : ownProcesses();
  // Removing the service while attached must not strand the window: take over with our own processes.
  const stopWatchingService = attachedService
    ? watchServiceRemoval({
      registered: () => serviceRegistered(process.env.HOME ?? homedir()),
      takeOver: async () => {
        if (isQuitting()) return;
        requireFreshDaemon = false;
        // The plist goes before the service's daemon finishes leaving. Starting now would adopt it and then
        // find nothing running, so wait until the port is free.
        for (let i = 0; i < 80 && await daemonCompatibility() !== "unreachable"; i += 1) await new Promise((r) => setTimeout(r, 500));
        // A removal that failed puts the plist back and leaves the daemon running: that daemon is still the
        // service's, so adopting it would leave the app with nothing it can manage. Keep watching instead.
        if (serviceRegistered(process.env.HOME ?? homedir()) || await daemonCompatibility() !== "unreachable") { requireFreshDaemon = true; return false; }
        // Quitting while the old daemon was leaving: the drain already ran against the attached controller, so
        // processes started now would never be stopped.
        if (isQuitting()) return;
        const own = ownProcesses();
        backgroundStart = own;
        await own.ready;
        return true;
      },
      log: logMain,
    })
    : () => undefined;
  void stopWatchingService;

  // The window owns readiness and keeps a local starting screen visible until it can load.
  // Menu and updater setup remain independent of a slow or unavailable daemon.
  let migrationRepairStarted = false;
  onMainWindowLoaded(() => {
    if (!migratedStartup || migrationRepairStarted) return;
    migrationRepairStarted = true;
    void backgroundStart?.ready.then((background) => {
      if (background && !isQuitting()) return updater?.retryMigrationRepair();
    }).catch((error: unknown) => console.error(error));
  });
  const mainWindow = createWindow(paths.preload, launchWarning);
  if (runningBundle) observeUpdateLaunch(mainWindow.webContents, runningBundle, stateDir());
  updater = new UpdateController(
    createDefaultUpdaterPort({
      userDataDirectory: app.getPath('userData'),
      processNames: () => Object.fromEntries(app.getAppMetrics().map((metric) => [
        metric.pid, metric.name || metric.serviceName || metric.type,
      ])),
      packaged: app.isPackaged,
      currentVersion: () => app.getVersion(),
      currentCommit: () => runningCommit,
      installSnapshot: () => {
        const state = readInstallState();
        return { receipt: state.receipt, problem: identityUpdateBlock(state.identity) };
      },
      helperSource: join(appRoot, "scripts", "apply-update.mjs"),
      stateDirectory: stateDir(),
      requestQuit: () => requestUpdateQuit(() => setQuitting(true), () => app.quit()),
      dialogs: updateDialogs,
      migrationInventory: (plan) => inspectMigrationIntegrations(plan, migrationIntegrationPorts()),
      repairMigration: async (confirmLogin) => { await repairMigration(stateDir(), (journal) => repairMigrationIntegrations(journal, migrationIntegrationPorts(), {confirmLogin})); },
    }),
  );
  registerIpc(updater);
  stopUpdateSubscription = updater.subscribe(pushUpdateSnapshot);
  const updaterStart = updater.start();
  if (launchWarning) void updateDialogs.error(launchWarning);
  const onCheckForUpdates = () => void updater?.checkForUpdates();

  installAppMenu({ onOpenSettings: openSettings, onCheckForUpdates });
  createTray(paths.trayIcon, join(appRoot, "dist", "main"), {
    onRecentlyHeard: () => getMainWindow()?.webContents.send("mission:recently-heard"),
    setMuted: async muted => voice?.mute(muted) ?? false,
    onOpen: () => showWindow(paths.preload),
    onCheckForUpdates,
    onInstallIntegrations: async () => {
      const r = await integrationActions.install();
      showIntegrationResult(r.ok ? "Integrations installed" : "Install failed", r.message);
    },
    onRemoveIntegrations: async () => {
      const r = await integrationActions.remove();
      showIntegrationResult("Integrations", r.message);
    },
    onQuit: () => {
      setQuitting(true);
      app.quit();
    },
  });
  if (process.platform === "darwin" && !isQuitting()) {
    voice = startShellVoice(join(appRoot, "dist", "native", "voice-listener"), setTrayVoice, undefined,
      async () => voiceSigner = await shellVoiceSigner());
  }
  void updaterStart;

  // Retain startup failure handling and process ownership; the window owns health polling.
  await backgroundStart.ready;
  // Headless mode: publish the bundled mod once the daemon can say whether the flag is on.
  void stageBundledModAtStart({ appRoot, stateDir: stateDir(), baseUrl: BASE_URL, log: logMain });
}).catch((error: unknown) => {
  console.error(error);
  if (migratedStartup) {
    try {
      dialog.showErrorBox("Personal installation needs recovery", "The personal installation committed, but its runtime could not start. Stop any older background daemon, then reopen the personal app. The retained system app will not be started against the upgraded state.");
    } finally {
      // exit releases the single-instance lock without emitting before-quit.
      // Stop owned workers explicitly, and wait for them, so reopening can attempt a fresh
      // startup instead of meeting a daemon that is still shutting down.
      try { stopShell(); } finally { void drainBackground().finally(() => app.exit(1)); }
    }
  }
});
