import type { FeatureFlagId } from "@shared/feature-flags.ts";
import { VOICE_SPOKEN_REPLIES_FLAG } from "@shared/voice-announcements.ts";
import { VOICE_CUSTOM_WORDS_FLAG } from "@shared/voice-custom-words.ts";
import { VOICE_INBOX_REPLIES_FLAG } from "@shared/voice-replies.ts";

/**
 * The Names & routing tab shows one section at a time, chosen from its own row of section pills.
 * Each section owns one distinct job, and every anchor drawn inside the tab lives in exactly one
 * section so a deep link opens the section that holds its control in the same render.
 *
 * `flags` are the previews a section needs: a section whose previews are off is not offered.
 */
export const NAMES_AND_ROUTING_SECTIONS = [
  {
    id: "routing",
    label: "Routing",
    description: "How voice handles ambiguous sentences and spoken focus commands.",
    anchors: ["voice/when-unsure", "voice/focus-bring-forward"],
    flags: [],
  },
  {
    id: "roster",
    label: "Addressable names",
    description: "Every resident and running session you can address by spoken name, and any sound-alike checks.",
    anchors: ["voice/roster"],
    flags: [],
  },
  {
    id: "custom-words",
    label: "Custom words",
    description: "Words voice mishears and what it writes instead, applied to dictation, routed messages and the live preview.",
    anchors: ["voice/custom-words"],
    flags: [VOICE_CUSTOM_WORDS_FLAG],
  },
  {
    id: "decision-model",
    label: "Decision model",
    description: "Optional fast model routing that settles unclear sentences before Mission Control asks or shows a chooser. Audio stays local.",
    anchors: ["voice/faster-routing", "voice/decision-provider", "voice/key-openai", "voice/key-jev"],
    flags: [],
  },
] as const satisfies readonly { id: string; label: string; description: string; anchors: readonly string[]; flags: readonly FeatureFlagId[] }[];

export type NamesAndRoutingSectionId = (typeof NAMES_AND_ROUTING_SECTIONS)[number]["id"];

/** The Names & routing section a deep link must show, or null when no section holds the anchor. */
export function namesAndRoutingSectionForAnchor(anchor: string): NamesAndRoutingSectionId | null {
  return NAMES_AND_ROUTING_SECTIONS.find((section) => (section.anchors as readonly string[]).includes(anchor))?.id ?? null;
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
    anchors: ["voice/speech-playback", "voice/speech-speed", "voice/mute-during-calls", "voice/hold-during-calls"],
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
      "voice/conversation-routing",
      "voice/input-device",
      "voice/hotkey",
      "voice/auto-mute",
      "voice/wake-word",
      "voice/end-of-speech",
      "voice/capture-duration",
      "voice/separator",
      "voice/cancel-window",
    ],
  },
  {
    id: "routing",
    label: "Names & routing",
    hint: "Unclear sentences, focus commands, who can be addressed by name, custom words, and the decision model",
    anchors: NAMES_AND_ROUTING_SECTIONS.flatMap(section => [...section.anchors]),
  },
  {
    id: "replies",
    label: "Spoken replies",
    hint: "What is spoken aloud, in which voice, when agents answer and announce, and where replies are filed",
    anchors: ["voice/spoken-replies", ...SPOKEN_REPLIES_SECTIONS.flatMap(section => [...section.anchors])],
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
    hint: "Held replies, what voice heard recently, who it matched, and what happened",
    anchors: ["voice/heard-log", "voice/heard"],
  },
] as const;

export type VoiceSettingsTabId = (typeof VOICE_SETTINGS_TABS)[number]["id"];

/** The tab a deep link must show before its control can be found, or null when no tab holds it. */
export function voiceTabForAnchor(anchor: string): VoiceSettingsTabId | null {
  return VOICE_SETTINGS_TABS.find((tab) => (tab.anchors as readonly string[]).includes(anchor))?.id ?? null;
}
