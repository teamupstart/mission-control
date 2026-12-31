// Menu-bar presence. The tray shows a live one-line session summary and a menu of
// app-level actions. Counts arrive on the daemon's counts-only event stream.

import { Tray, Menu, nativeImage, app } from "electron";
import type { MenuItemConstructorOptions } from "electron";
import { existsSync } from "node:fs";
import { BASE_URL } from "@shared/harness-runtime.mjs";

import { join } from "node:path";
import { hotkeySpeechJob } from "./voice-hotkey-tap.ts";
import { heldTray, voiceTray, type HeldTray, type TrayVoiceState } from "./voice-tray.ts";
import { startTrayCounts, type TrayCounts } from "./tray-counts.ts";
import { applyDesktopCounts, clearDesktopCounts, countsChanged, type DesktopCountsSurfaces } from "./desktop-counts.ts";

export interface TrayHandlers {
  setMuted: (muted: boolean) => Promise<boolean>;
  onRecentlyHeard: () => void;
  onOpen: () => void;
  onCheckForUpdates: () => void;
  onInstallIntegrations: () => void;
  onRemoveIntegrations: () => void;
  onQuit: () => void;
}

let presentation: ReturnType<typeof voiceTray> = null;
let held: HeldTray | null = null;
let menu: Menu | null = null;
let muteConfirmation: NodeJS.Timeout | undefined;
let muteError = "";
let stopErrorJob: string | undefined;
let updateImage: ((image: string | undefined) => void) | null = null;
let refreshMenu: (() => void) | null = null;

export function showVoiceMuteError(message: string, speechJob?: string): void {
  if (!presentation) return;
  stopErrorJob = speechJob;
  muteError = message;
  refreshMenu?.();
  if (menu) tray?.popUpContextMenu(menu);
}

export function setTrayVoice(state: TrayVoiceState): void {
  const next = voiceTray(state.mode, state.muted ?? state.mode === "muted", state.pushToTalkSession, state.wakeWord?.word);
  const stopExpired = !!stopErrorJob && stopErrorJob !== hotkeySpeechJob(state);
  if (next?.nextMuted !== presentation?.nextMuted || next?.action !== presentation?.action) {
    clearTimeout(muteConfirmation);
    muteConfirmation = undefined;
    muteError = "";
  }
  if (stopExpired) {
    muteError = "";
    stopErrorJob = undefined;
  }
  if (presentation?.image !== next?.image) updateImage?.(next?.image);
  const nextHeld = next ? heldTray(state.callHold) : null;
  const heldChanged = nextHeld?.title !== held?.title || nextHeld?.menu !== held?.menu;
  held = nextHeld;
  if (!stopExpired && !heldChanged && presentation?.status === next?.status && presentation?.action === next?.action) return;
  presentation = next;
  refreshMenu?.();
}

let tray: Tray | null = null;
let stopCounts: (() => void) | undefined;
let last: TrayCounts | null = { needsYou: 0, working: 0, idle: 0, backlog: 0 };

export function voiceTrayBounds() { return tray?.getBounds(); }

function trayImage(iconPath: string): Electron.NativeImage {
  if (iconPath && existsSync(iconPath)) {
    const img = nativeImage.createFromPath(iconPath);
    if (!img.isEmpty()) {
      img.setTemplateImage(true); // recolors for light/dark menu bars
      return img;
    }
  }
  return nativeImage.createEmpty();
}

async function requestMute(handlers: TrayHandlers, muted: boolean): Promise<void> {
  if (muteConfirmation || presentation?.nextMuted !== muted) return;
  // The POST can succeed before the state event arrives. Keep both click paths
  // disabled until the published mute bit changes, or offer retry after a missed event.
  const deadline = setTimeout(failed, 5000);
  muteConfirmation = deadline;
  muteError = "";
  render(handlers);
  if (!await handlers.setMuted(muted)) failed();

  function failed() {
    if (muteConfirmation !== deadline) return;
    clearTimeout(deadline);
    muteConfirmation = undefined;
    showVoiceMuteError(`${muted ? "Mute" : "Unmute"} not confirmed. Try again.`);
  }
}

/** The tray's own count surfaces, and the dock badge on macOS (`app.dock` is absent elsewhere). */
function countSurfaces(target: Tray): DesktopCountsSurfaces {
  const dock = app.dock;
  return {
    setTitle: (title) => target.setTitle(title),
    setToolTip: (tooltip) => target.setToolTip(tooltip),
    ...(dock ? { setDockBadge: (badge: string) => dock.setBadge(badge) } : {}),
  };
}

function render(handlers: TrayHandlers): void {
  if (!tray) return;
  const { summary } = applyDesktopCounts(last, countSurfaces(tray), held);

  const template: MenuItemConstructorOptions[] = [
    { label: `Mission Control`, enabled: false },
    { label: summary, enabled: false },
    { type: "separator" },
    { label: "Open Dashboard", click: () => handlers.onOpen() },
    { label: "Check for Updates…", click: () => handlers.onCheckForUpdates() },
    { type: "separator" },
    {
      label: "Start at login",
      type: "checkbox",
      checked: app.getLoginItemSettings().openAtLogin,
      click: (item) => app.setLoginItemSettings({ openAtLogin: item.checked }),
    },
    { label: "Install Claude integrations…", click: () => handlers.onInstallIntegrations() },
    { label: "Remove Claude integrations", click: () => handlers.onRemoveIntegrations() },
    { type: "separator" },
    { label: "Quit Mission Control", click: () => handlers.onQuit() },
  ];
  if (presentation) {
    const { status, action, nextMuted } = presentation;
    template.splice(3, 0,
      { label: status, enabled: false },
      ...(muteError ? [{ label: muteError, enabled: false }] : []),
      ...(action ? [{ label: action, enabled: !muteConfirmation, click: () => void requestMute(handlers, nextMuted) }] : []),
      { label: "Recently Heard", click: handlers.onRecentlyHeard },
      // Held replies open in the same popover, above Recently heard.
      ...(held ? [{ label: held.menu, click: handlers.onRecentlyHeard }] : []),
      { type: "separator" },
    );
  }
  menu = Menu.buildFromTemplate(template);
  tray.setContextMenu(presentation ? null : menu);
}

export function createTray(iconPath: string, voiceImageDir: string, handlers: TrayHandlers): Tray {
  tray = new Tray(trayImage(iconPath));
  updateImage = image => tray?.setImage(trayImage(image ? join(voiceImageDir, image) : iconPath));
  refreshMenu = () => render(handlers);
  tray.on("click", () => {
    if (presentation?.action) void requestMute(handlers, presentation.nextMuted);
    else handlers.onOpen();
  });
  tray.on("right-click", () => {
    if (presentation && menu) tray?.popUpContextMenu(menu);
  });
  render(handlers);
  stopCounts = startTrayCounts(BASE_URL, counts => {
    // The Inbox figure or its held state alone re-renders too (`countsChanged`).
    const changed = countsChanged(last, counts);
    last = counts;
    if (changed) render(handlers);
  });
  return tray;
}

export function destroyTray(): void {
  stopCounts?.();
  stopCounts = undefined;
  // On quit: the dock badge must not outlive the counts it showed.
  if (tray) clearDesktopCounts(countSurfaces(tray));
  menu = null;
  clearTimeout(muteConfirmation);
  muteConfirmation = undefined;
  muteError = "";
  stopErrorJob = undefined;
  presentation = null;
  held = null;
  updateImage = refreshMenu = null;
  tray?.destroy();
  tray = null;
}
