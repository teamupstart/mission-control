import { VoiceFocusTargetReportSchema } from "../shared/voice-focus.ts";
import { registerVoiceFocusHost, reportVoiceFocusTarget } from "./menu.ts";

type IpcSource = { sender: unknown; senderFrame: unknown };
type IpcListener = (event: IpcSource, input: unknown) => void;

export interface VoiceFocusWindow {
  isDestroyed(): boolean;
  webContents: {
    mainFrame: unknown;
    send(channel: string, ...args: unknown[]): void;
  };
}

/**
 * Wire the dashboard `Cmd+Opt+V` focus host and the main-frame-guarded
 * `mission:voice-focus-target` IPC channel used by both `src/main/index.ts` and
 * Electron integration tests.
 */
export function registerVoiceFocusIpc(
  ipcMain: { on(channel: string, listener: IpcListener): void },
  getMainWindow: () => VoiceFocusWindow | null,
  showMainWindow: () => void,
  onMainWindowClosed?: (listener: () => void) => void,
): void {
  registerVoiceFocusHost("dashboard", (cardId?: string) => {
    const mainWin = getMainWindow();
    if (!mainWin || mainWin.isDestroyed()) return;
    showMainWindow();
    mainWin.webContents.send("mission:focus-voice-confirmation", cardId);
  });
  onMainWindowClosed?.(() => reportVoiceFocusTarget(null));
  ipcMain.on("mission:voice-focus-target", (event, rawTarget: unknown) => {
    const mainWin = getMainWindow();
    if (!mainWin || event.sender !== mainWin.webContents || event.senderFrame == null || event.senderFrame !== mainWin.webContents.mainFrame) return;
    if (rawTarget === null) {
      reportVoiceFocusTarget(null);
      return;
    }
    const parsed = VoiceFocusTargetReportSchema.safeParse(rawTarget);
    if (parsed.success) reportVoiceFocusTarget(parsed.data);
  });
}
