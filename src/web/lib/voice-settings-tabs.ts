import type { FeatureFlagId } from "@shared/feature-flags.ts";
import { VOICE_SPOKEN_REPLIES_FLAG } from "@shared/voice-announcements.ts";
import { VOICE_INBOX_REPLIES_FLAG } from "@shared/voice-replies.ts";

/**
 * Settings > Voice is one category with five tabs, one per job. The status line sits above
 * them, so `voice/mode` belongs to no tab. Every other `voice/*` anchor lives on exactly one
 * tab, and a deep link has to show that tab before the settings page can find the control.
 */
export const VOICE_SETTINGS_TABS = [
  {
    id: "listening",
    label: "Listening",
    hint: "When the microphone listens, which one, and where a spoken message ends",
    anchors: [
      "voice/listening-mode",
      "voice/input-device",
      "voice/hotkey",
      "voice/auto-mute",
      "voice/end-of-speech",
      "voice/capture-duration",
      "voice/separator",
      "voice/cancel-window",
    ],
  },
  {
    id: "routing",
    label: "Names & routing",
    hint: "What happens when a sentence is unclear, and who can be addressed by name",
    anchors: [
      "voice/when-unsure",
      "voice/focus-bring-forward",
      "voice/faster-routing",
      "voice/decision-provider",
      "voice/key-openai",
      "voice/key-jev",
      "voice/roster",
      "voice/custom-words",
    ],
  },
  {
    id: "replies",
    label: "Spoken replies",
    hint: "What is spoken aloud, in which voice, when agents answer and announce, and where replies are filed",
    anchors: ["voice/spoken-replies", "voice/speech-playback", "voice/speech-speed", "voice/focus-spoken", "voice/hold-during-calls", "voice/answer-length", "voice/inbox-announcements", "voice/replies-in-inbox", "voice/plan-forms"],
  },
  {
    id: "screen",
    label: "On screen",
    hint: "The live transcript, the confirmation card, and the indicators in the window",
    anchors: ["voice/transcript", "voice/confirmation", "voice/indicators"],
  },
  {
    id: "heard",
    label: "Recently heard",
    hint: "What voice heard recently, who it matched, and what happened",
    anchors: ["voice/heard-log", "voice/heard"],
  },
] as const;

export type VoiceSettingsTabId = (typeof VOICE_SETTINGS_TABS)[number]["id"];

/** The tab a deep link must show before its control can be found, or null when no tab holds it. */
export function voiceTabForAnchor(anchor: string): VoiceSettingsTabId | null {
  return VOICE_SETTINGS_TABS.find((tab) => (tab.anchors as readonly string[]).includes(anchor))?.id ?? null;
}

/**
 * The Spoken replies tab shows one section at a time, chosen from its own row of section tabs.
 * Each section answers one question a person comes with, and every anchor drawn inside the tab
 * lives in exactly one section, so a deep link opens the section that holds its control.
 * `voice/spoken-replies` names the whole tab and keeps the section already shown.
 *
 * `flags` are the previews a section needs: a section whose previews are off is not offered.
 * Rows inside an offered section that need further previews are hidden by the section itself.
 */
export const SPOKEN_REPLIES_SECTIONS = [
  {
    id: "playback",
    label: "Playback",
    description: "Whether replies are spoken, in which voice and how fast.",
    anchors: ["voice/speech-playback", "voice/speech-speed", "voice/hold-during-calls"],
    flags: [],
  },
  {
    id: "answers",
    label: "Answers",
    description: "When the session or resident you asked answers aloud, and answering forms by voice.",
    anchors: ["voice/answer-length", "voice/plan-forms"],
    flags: [],
  },
  {
    id: "announcements",
    label: "Announcements",
    description: "What sessions and residents say without being asked: progress on your task and new inbox items.",
    anchors: ["voice/inbox-announcements"],
    flags: [VOICE_SPOKEN_REPLIES_FLAG],
  },
  {
    id: "inbox",
    label: "Inbox replies",
    description: "Where a written reply goes when it was not fully spoken, and how long it is kept.",
    anchors: ["voice/replies-in-inbox"],
    flags: [VOICE_SPOKEN_REPLIES_FLAG, VOICE_INBOX_REPLIES_FLAG],
  },
  {
    id: "names",
    label: "Names & captions",
    description: "What sessions call you, how speakers are named, and the speaker overlay.",
    anchors: ["voice/focus-spoken"],
    flags: [],
  },
] as const satisfies readonly { id: string; label: string; description: string; anchors: readonly string[]; flags: readonly FeatureFlagId[] }[];

export type SpokenRepliesSectionId = (typeof SPOKEN_REPLIES_SECTIONS)[number]["id"];

/** The Spoken replies section a deep link must show, or null when no section holds the anchor. */
export function spokenRepliesSectionForAnchor(anchor: string): SpokenRepliesSectionId | null {
  return SPOKEN_REPLIES_SECTIONS.find((section) => (section.anchors as readonly string[]).includes(anchor))?.id ?? null;
}
