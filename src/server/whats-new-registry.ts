import {
  ACHIEVEMENTS_FLAG_ID,
  COPILOT_FLAG_ID,
  INBOX_TITLE_BAR_FLAG_ID,
  SETUP_TOURS_FLAG_ID,
  TRUSTED_FOLDERS_FLAG_ID,
  WORKFLOW_JUDGE_REPAIR_LIMITS_FLAG_ID,
} from "@shared/feature-flag-registry.ts";
import { VOICE_FLAG, VOICE_FORM_FILL_FLAG } from "@shared/voice.ts";
import type { WhatsNewCard } from "@shared/whats-new.ts";

// One entry per approved announcement, in display order. Never change or reuse an id.
export const WHATS_NEW_CARDS: readonly WhatsNewCard[] = [
  {
    id: "workflow-judge-repair-limits-preview",
    introducedIn: "2.6.0",
    featureFlag: WORKFLOW_JUDGE_REPAIR_LIMITS_FLAG_ID,
    title: "Repair limits for individual judges",
    body: "Built-in workflows allow 15 repair rounds overall and skip each judge after 7 unsuccessful repair rounds. In Workflow settings, you can change either limit or pause the run for your decision when a judge reaches its limit.",
  },
  {
    id: "copilot-default-on",
    introducedIn: "2.6.0",
    featureFlag: COPILOT_FLAG_ID,
    title: "Ask Copilot how to do anything",
    body: "Copilot, Mission Control's built-in guide, now runs for everyone. Open its tab at the bottom of the page or press Shift+C, and it answers with links to the docs. To switch it off, use Copilot under Settings > Feature flags > Advanced.",
  },
  {
    id: "achievements-default-on",
    introducedIn: "2.6.0",
    featureFlag: ACHIEVEMENTS_FLAG_ID,
    title: "Track your achievements",
    body: "Achievements and your Mission Control level are now on, counted on this machine from what you have already done and never sent through telemetry. Open the ✦ in the title bar to see your track, or hide them in Settings > Achievements.",
    action: { label: "Open Achievements settings", target: "settings/achievements" },
  },
  {
    id: "setup-tours-default-on",
    introducedIn: "2.6.0",
    featureFlag: SETUP_TOURS_FLAG_ID,
    title: "Guided tours moved to Setup",
    body: "Help & tours has moved from the Settings sidebar to a Guided tours tab in Settings > Setup, with a card and a Start button for each tour. Browse tours in the command palette still opens the picker.",
    illustration: "setup",
    action: { label: "Open Setup", target: "settings/setup" },
  },
  {
    id: "inbox-title-bar-default-on",
    introducedIn: "2.6.0",
    featureFlag: INBOX_TITLE_BAR_FLAG_ID,
    title: "One Inbox in the title bar",
    body: "The to answer, snoozed and to read counts are now one Inbox mark at the end of the title bar: click it or press i to open the Inbox. A mute now silences an agent's notifications only, so reports from agents you muted are listed again: dismiss them or choose what reaches the Inbox in Settings > Inbox, or switch Inbox in the title bar off under Settings > Feature flags > Advanced.",
    illustration: "review",
    action: { label: "Open Inbox settings", target: "settings/inbox" },
  },
  {
    id: "voice-inbox-forms-preview",
    introducedIn: "2.6.0",
    featureFlag: VOICE_FORM_FILL_FLAG,
    illustration: "voice",
    title: "Answer Inbox questions by voice",
    body: "Say “Inbox” outside a text field, choose a question or plan if prompted, then speak your answers. Say “send it” to submit or “stop” to cancel the two-second countdown.",
  },
  {
    id: "trusted-folders-new-arrivals-preview",
    introducedIn: "2.6.0",
    featureFlag: TRUSTED_FOLDERS_FLAG_ID,
    title: "See what lands in a trusted folder",
    body: "A repository that appears in a trusted folder, whether you cloned it or an agent did, is tagged new in Settings > Trust. It is already trusted, so the tag stays until you choose Mark seen.",
    action: { label: "Open Trust", target: "settings/trust" },
  },
  {
    id: "voice-on-by-default",
    introducedIn: "2.6.0",
    featureFlag: VOICE_FLAG,
    title: "Talk to your agents by name",
    body: "Voice addressing is on by default on Mac. If you already downloaded the speech model and allowed microphone access, listening may resume after this update. Mute the microphone or turn off Voice addressing in Feature flags to stop listening.",
    illustration: "voice",
    action: { label: "Set up voice", target: "settings/setup" },
  },
  {
    id: "setup-skill-every-package",
    introducedIn: "2.6.0",
    illustration: "setup",
    title: "Set up every package for agents",
    body: "In a session that can start subagents, /setup now covers every code package of a repository in one run. You choose the patterns agents follow in each package, and the session records them in that package's AGENTS.md.",
    action: { label: "Open Skills settings", target: "settings/skills" },
  },
];
