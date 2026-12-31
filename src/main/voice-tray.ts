import type { ShellVoiceState } from "./voice-state-schema.ts";
import type { VoiceMode } from "../shared/voice.ts";

export type TrayVoiceState = {
  mode: VoiceMode | "reconnecting";
  muted?: boolean;
  pushToTalkSession?: string;
  speech?: ShellVoiceState["speech"];
  callHold?: ShellVoiceState["callHold"];
  wakeWord?: ShellVoiceState["wakeWord"];
};

/** What the tray shows for spoken replies held during a call. */
export interface HeldTray {
  /** Beside the icon: "4 held" while the call holds them, "4 to play" after it. */
  title: string;
  /** The menu row that opens the held list. */
  menu: string;
  tooltip: string;
}

/** The tray's held-replies mark, or null when nothing is waiting to play. */
export function heldTray(callHold: TrayVoiceState["callHold"]): HeldTray | null {
  if (!callHold || callHold.unread === 0) return null;
  const count = callHold.unread;
  const replies = count === 1 ? "reply" : "replies";
  return callHold.active
    ? { title: `${count} held`, menu: `Held Replies: ${count} held`, tooltip: `${count} spoken ${replies} held during the call` }
    : { title: `${count} to play`, menu: `Held Replies: ${count} to play`, tooltip: `${count} held spoken ${replies} to play` };
}

const modes = {
  listening: ["mic", "listening for names"],
  muted: ["mic-off", "muted"],
  unavailable: ["mic-off", "not listening"],
  reconnecting: ["mic-off", "reconnecting"],
  "waiting-for-key": ["mic-off", "waiting for hotkey"],
  "auto-muted": ["phone", "muted for a call"],
  "push-to-talk": ["ptt", "push-to-talk active"],
} as const;

export function voiceTray(mode: TrayVoiceState["mode"], muted: boolean, pushToTalkSession?: string, wakeWord?: string) {
  if (mode === "off") return null;
  const [glyph, status] = modes[mode];
  return {
    image: `voice-${glyph}Template.png`,
    // Heard or not, speech needs the word: naming it all the while keeps the menu from redrawing at each phrase.
    status: `Voice: ${mode === "listening" && wakeWord !== undefined ? `waiting for “${wakeWord}”` : status}`,
    action: pushToTalkSession ? null : muted ? "Unmute Voice" : "Mute Voice",
    nextMuted: !muted,
  };
}
