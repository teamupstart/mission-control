// Preload bridge. The dashboard is a plain web app that talks to the daemon over
// HTTP, so it needs almost nothing from Electron - this exposes a minimal,
// safe surface under `window.missionDesktop` for the few app-level affordances
// (open a link in the system browser, install the Claude integrations, read the
// app version). contextIsolation keeps this the only channel into the renderer.

import { contextBridge, ipcRenderer } from "electron";
import type { UpdateApplyOutcome, UpdateSnapshot } from "../shared/update.ts";
import type { UpdateDialogChoice, UpdateDialogRequest } from "../shared/update-dialog.ts";
import type { VoiceCardNotice, VoiceCardNoticeResult } from "../shared/voice-routing.ts";
import type { VoiceFocusTargetReport } from "../shared/voice-focus-runtime.ts";
import type { UiPluginTicket } from "../shared/ui-plugins.ts";
import type { PluginClickAuthorization, ResidentLaunchAuthorization, SessionControlAuthorization, SessionSettingsAuthorization, UiPluginApproval, WorkflowDecisionAuthorization } from "../shared/session-control-authorization.ts";
import { PLUGIN_CLICK_MS } from "../shared/ui-plugin-click.ts";
import { clickedInFrame, watchDashboardInput } from "../web/ui-plugins/click.ts";

interface ProductIssueAuthorizationInput {
  requestId: string;
  draftIdentity: string;
}
// This preload is sandboxed, so it cannot import arbitrary Node builtins. Web Crypto belongs
// to the isolated renderer world and keeps the capability private from the page just as the
// former Node implementation intended.
const productIssueAuthorizationCapability = globalThis.crypto.randomUUID();
let productIssueAuthorizationClaimed = false;
const sessionControlAuthorizationCapability = globalThis.crypto.randomUUID();
let sessionControlAuthorizationClaimed = false;
// Transient user activation starts on mouse-down and can expire before a held press
// produces its trusted click. Keep the actual dispatch instead: its eventPhase returns
// to NONE afterward, so a past gesture cannot authorize a later script call either.
let trustedClick: MouseEvent | null = null;
window.addEventListener("click", (event) => {
  trustedClick = event;
}, true);
// Review answers and feedback also accept the dialog's default-action chord, but only
// during that exact trusted dispatch. Session-control grants retain their click-only rule.
let trustedDialogShortcut: KeyboardEvent | null = null;
window.addEventListener("keydown", (event) => {
  trustedDialogShortcut = event.key === "Enter" && (event.metaKey || event.ctrlKey)
    && !event.repeat && !event.isComposing ? event : null;
}, true);

function authorizeControlClick(capability: string, channel: string, input: unknown, allowDialogShortcut = false): boolean {
  if (!sessionControlAuthorizationClaimed || capability !== sessionControlAuthorizationCapability
    || !((trustedClick?.isTrusted && trustedClick.eventPhase !== Event.NONE)
      || (allowDialogShortcut && trustedDialogShortcut?.isTrusted && trustedDialogShortcut.eventPhase !== Event.NONE))) return false;
  return ipcRenderer.sendSync(channel, input) === true;
}

const PLUGIN_CLICK_CHANNELS: Record<PluginClickAuthorization["operation"], string> = {
  "set-session-control": "mission:session-control-click",
  "set-session-settings": "mission:session-settings-click",
  "launch-resident": "mission:resident-launch-click",
  "record-decision": "mission:workflow-decision-click",
  "report-issue": "mission:product-issue-report-click",
};
let pluginClickSpentAt = Number.NEGATIVE_INFINITY;

/**
 * Arm one protected action for a click or key press inside a plugin's own frame. Such a click
 * never reaches this window's listeners, so the rule is the one in `shared/ui-plugin-click.ts`.
 * It can take five seconds to say. One click arms one action, for as long as the browser counts it.
 */
async function authorizePluginClick(capability: string, frame: HTMLIFrameElement, click: PluginClickAuthorization): Promise<boolean> {
  if (!sessionControlAuthorizationClaimed || capability !== sessionControlAuthorizationCapability
    || !Object.hasOwn(PLUGIN_CLICK_CHANNELS, click.operation) || !await clickedInFrame(frame)) return false;
  // Nothing is awaited from here on, so two actions asked for together cannot share the click.
  const now = performance.now();
  if (now - pluginClickSpentAt < PLUGIN_CLICK_MS) return false;
  pluginClickSpentAt = now;
  return ipcRenderer.sendSync(PLUGIN_CLICK_CHANNELS[click.operation], click.grant) === true;
}
if (process.isMainFrame) watchDashboardInput();

// The window runs this file in its frames too, for one reason: to take WebRTC away before a
// frame's own scripts start. The content policy that seals a plugin's page does not cover it
// (`src/main/plugin-frames.ts`). No frame ever gets the bridge.
if (!process.isMainFrame) {
  contextBridge.executeInMainWorld({
    func: () => {
      const page = globalThis as unknown as Record<string, unknown>;
      for (const name of Object.getOwnPropertyNames(page)) if (/^(webkit)?RTC/.test(name)) delete page[name];
    },
  });
} else contextBridge.exposeInMainWorld("missionDesktop", {
  isDesktop: true,
  showVoiceCardNotice: (input: VoiceCardNotice): Promise<VoiceCardNoticeResult> => ipcRenderer.invoke("mission:voice-card-notice", input),
  dismissVoiceCardNotice: (id: string) => ipcRenderer.send("mission:voice-card-dismiss", id),
  reportVoiceFocusTarget: (target: VoiceFocusTargetReport | null) => ipcRenderer.send("mission:voice-focus-target", target),
  onFocusVoiceConfirmation: (callback: (cardId?: string) => void) => {
    const listener = (_event: unknown, cardId?: unknown) => callback(typeof cardId === "string" ? cardId : undefined);
    ipcRenderer.on("mission:focus-voice-confirmation", listener);
    return () => ipcRenderer.removeListener("mission:focus-voice-confirmation", listener);
  },
  ...(process.platform === "darwin" && {
    onRecentlyHeard: (callback: () => void) => {
      const listener = () => callback();
      ipcRenderer.on("mission:recently-heard", listener);
      return () => ipcRenderer.off("mission:recently-heard", listener);
    },
    // `activate`: a voice focus with "Bring Mission Control forward" on may take focus from another app.
    revealVoiceDashboard: (options?: { activate?: boolean }) => ipcRenderer.send("mission:voice-reveal-dashboard", options?.activate === true),
    fixVoiceMicrophone: (): Promise<"checked" | "unavailable"> => ipcRenderer.invoke("mission:voice-microphone"),
    checkVoiceMicrophone: (): Promise<"checked" | "unavailable"> => ipcRenderer.invoke("mission:voice-microphone", "check"),
  }),
  version: (): Promise<string> => ipcRenderer.invoke("mission:version"),
  openExternal: (url: string): Promise<void> => ipcRenderer.invoke("mission:open-external", url),
  installIntegrations: (): Promise<{ ok: boolean; message: string }> =>
    ipcRenderer.invoke("mission:install-integrations"),
  removeIntegrations: (): Promise<{ ok: boolean; message: string }> =>
    ipcRenderer.invoke("mission:remove-integrations"),
  binaryInstallation: {
    getState: () => ipcRenderer.invoke("mission:binary-install-state"),
    enroll: () => ipcRenderer.invoke("mission:binary-install-enroll"),
  },
  claimProductIssueAuthorization: (): string | null => {
    if (productIssueAuthorizationClaimed) return null;
    productIssueAuthorizationClaimed = true;
    return productIssueAuthorizationCapability;
  },
  authorizeProductIssue: (
    capability: string,
    input: ProductIssueAuthorizationInput,
  ): boolean => {
    const clickInProgress = trustedClick?.isTrusted === true && trustedClick.eventPhase !== Event.NONE;
    const shortcutInProgress = trustedDialogShortcut?.isTrusted === true
      && trustedDialogShortcut.eventPhase !== Event.NONE;
    if (
      !productIssueAuthorizationClaimed ||
      capability !== productIssueAuthorizationCapability ||
      (!clickInProgress && !shortcutInProgress)
    ) return false;
    return ipcRenderer.sendSync("mission:product-issue-report-click", input) === true;
  },
  claimSessionControlAuthorization: (): string | null => {
    if (sessionControlAuthorizationClaimed) return null;
    sessionControlAuthorizationClaimed = true;
    return sessionControlAuthorizationCapability;
  },
  authorizeSessionControl: (capability: string, input: SessionControlAuthorization): boolean =>
    authorizeControlClick(capability, "mission:session-control-click", input),
  authorizeSessionSettings: (capability: string, input: SessionSettingsAuthorization): boolean =>
    authorizeControlClick(capability, "mission:session-settings-click", input),
  authorizeResidentLaunch: (capability: string, input: ResidentLaunchAuthorization): boolean =>
    authorizeControlClick(capability, "mission:resident-launch-click", input),
  authorizeWorkflowDecision: (capability: string, input: WorkflowDecisionAuthorization): boolean =>
    authorizeControlClick(capability, "mission:workflow-decision-click", input, typeof input === "object" && input !== null && "reviewId" in input),
  authorizePluginApproval: (capability: string, input: UiPluginApproval): boolean =>
    authorizeControlClick(capability, "mission:plugin-approval-click", input),
  authorizePluginClick,
  // Exchange the click just armed for a signed ticket, for a daemon this app did not start.
  pluginApprovalTicket: async (capability: string, input: UiPluginApproval): Promise<UiPluginTicket | null> =>
    sessionControlAuthorizationClaimed && capability === sessionControlAuthorizationCapability
      ? await ipcRenderer.invoke("mission:plugin-approval-ticket", input) : null,
  updates: {
    getState: (): Promise<UpdateSnapshot> => ipcRenderer.invoke("mission:update-get-state"),
    check: (): Promise<UpdateSnapshot> => ipcRenderer.invoke("mission:update-check"),
    setAlpha: (alpha: boolean): Promise<UpdateSnapshot> => ipcRenderer.invoke("mission:update-set-alpha", alpha),
    apply: (): Promise<boolean> => ipcRenderer.invoke("mission:update-apply"),
    install: (): Promise<boolean> => ipcRenderer.invoke("mission:update-install"),
    keepSystem: (): Promise<boolean> => ipcRenderer.invoke("mission:update-keep-system"),
    repairMigration: (): Promise<void> => ipcRenderer.invoke("mission:update-repair-migration"),
    cancel: (): Promise<void> => ipcRenderer.invoke("mission:update-cancel"),
    defer: (): Promise<void> => ipcRenderer.invoke("mission:update-defer"),
    dismissOutcome: (outcome: UpdateApplyOutcome): Promise<boolean> => ipcRenderer.invoke("mission:update-dismiss-outcome", outcome),
    onState: (cb: (snapshot: UpdateSnapshot) => void): (() => void) => {
      const listener = (_event: unknown, snapshot: UpdateSnapshot): void => cb(snapshot);
      ipcRenderer.on("mission:update-state", listener);
      return () => ipcRenderer.removeListener("mission:update-state", listener);
    },
    // Subscribing IS the announcement, and the order matters: the listener is attached
    // first, then main is told a renderer can draw these, so anything still unanswered is
    // re-offered into a listener that already exists. That is what makes a reload - which
    // loses whatever modal was on screen - recoverable rather than a wedged update.
    onDialog: (cb: (request: UpdateDialogRequest) => void): (() => void) => {
      const listener = (_event: unknown, request: UpdateDialogRequest): void => cb(request);
      ipcRenderer.on("mission:update-dialog", listener);
      ipcRenderer.send("mission:update-dialog-ready");
      return () => ipcRenderer.removeListener("mission:update-dialog", listener);
    },
    receivedDialog: (id: string): void => { ipcRenderer.send("mission:update-dialog-received", id); },
    answerDialog: (id: string, choice: UpdateDialogChoice): void => {
      ipcRenderer.send("mission:update-dialog-choice", { id, choice });
    },
  },
  // End the process every plugin's page shares, so a page stuck in a loop can be loaded again.
  // False when it could not be ended.
  restartPluginFrames: (): Promise<boolean> => ipcRenderer.invoke("mission:restart-plugin-frames"),
  // Another window did that, so this window's plugin page is gone too.
  onPluginFramesRestarted: (callback: () => void): (() => void) => {
    const listener = () => callback();
    ipcRenderer.on("mission:plugin-frames-restarted", listener);
    return () => ipcRenderer.removeListener("mission:plugin-frames-restarted", listener);
  },
  // Report whether the Board is claiming ⌘0/⌘-/⌘= for its card jump shortcuts, so the
  // native View menu can hold those zoom accelerators whenever it is not. One boolean
  // rather than the live slot set: see `main/menu-template.ts` for why the answer follows
  // the preference and not the card count.
  setCardJumpKeys: (claimed: boolean): Promise<void> =>
    ipcRenderer.invoke("mission:card-jump-keys", claimed),
  // The applied skin's `--bg` as `#rrggbb`, so the window behind the page matches it. Main
  // validates the colour and only repaints; see `server/window-background.ts`.
  setWindowBackground: (color: string): Promise<void> =>
    ipcRenderer.invoke("mission:set-window-background", color),
  // Main pushes this when the native "Settings…" item (⌘,) is chosen. Returns an
  // unsubscribe so the renderer can detach on unmount.
  onOpenSettings: (cb: () => void): (() => void) => {
    const listener = (): void => cb();
    ipcRenderer.on("mission:open-settings", listener);
    return () => ipcRenderer.removeListener("mission:open-settings", listener);
  },
});
