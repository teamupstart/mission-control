/**
 * The dashboard's "show me" request from voice: a floating pill click, an opened question, or a
 * voice focus ("focus Steve"). Accepted from the main window's own frame only, as before.
 *
 * `activate` comes from "Bring Mission Control forward" (Settings > Voice), which the daemon reads
 * and sends with the focus. Only then may Mission Control take focus from another app: on macOS
 * `app.focus({ steal: true })` runs before the window is shown. Without it the window is revealed
 * as it always was, and macOS keeps the other app in front.
 */
export interface VoiceRevealSender {
  sender: unknown;
  senderFrame: unknown;
}

export interface VoiceRevealDeps {
  /** The main window's webContents, when it exists. */
  owner(): { mainFrame: unknown } | undefined;
  show(): void;
  focusApp(): void;
  platform: NodeJS.Platform;
}

export function voiceRevealHandler(deps: VoiceRevealDeps): (event: VoiceRevealSender, activate?: unknown) => void {
  return (event, activate) => {
    const owner = deps.owner();
    if (!owner || event.sender !== owner || event.senderFrame !== owner.mainFrame) return;
    if (activate === true && deps.platform === "darwin") deps.focusApp();
    deps.show();
  };
}
