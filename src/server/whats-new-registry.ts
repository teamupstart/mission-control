import {
  ACHIEVEMENTS_FLAG_ID,
  COPILOT_FLAG_ID,
  COST_DASHBOARD_FLAG_ID,
  GITHUB_KIND_MAPPING_EDITOR_FLAG_ID,
  HERDR_DESKTOP_FLAG_ID,
  INBOX_TITLE_BAR_FLAG_ID,
  RESIDENT_STANDING_INSTRUCTIONS_FLAG_ID,
  WORKFLOW_MCP_AUTHORING_FLAG_ID,
  WORKFLOWS_V2_FLAG_ID,
} from "@shared/feature-flag-registry.ts";
import { VOICE_FLAG } from "@shared/voice.ts";
import { VOICE_WAKE_WORD_FLAG } from "@shared/voice-wake-word.ts";
import type { WhatsNewCard } from "@shared/whats-new.ts";

// One entry per approved announcement, in display order. Never change or reuse an id.
export const WHATS_NEW_CARDS: readonly WhatsNewCard[] = [
  {
    id: "workflows-v2-preview",
    introducedIn: "2.11.0",
    featureFlag: WORKFLOWS_V2_FLAG_ID,
    title: "Try Workflows V2",
    body: "Sessions hand in their own work, judges send findings back in one message, and a run asks you only when it can't go on. Choose V2 under Settings > Workflows to move your tasks over, or copy any workflow of yours to V2 in the Library.",
    illustration: "review",
    action: { label: "Open Workflows settings", target: "settings/workflows" },
  },
  {
    id: "voice-wake-word-preview",
    introducedIn: "2.11.0",
    featureFlag: VOICE_WAKE_WORD_FLAG,
    title: "Say a word before voice acts",
    body: "Turn on Require a wake word under Settings > Voice > Listening, and Always-on listening sends a message only when you open with it: “Houston, Steve, check the build.” That keeps everyday talk from starting one by mistake.",
    action: { label: "Open Voice settings", target: "settings/voice" },
  },
  {
    id: "cost-dashboard-preview",
    introducedIn: "2.9.0",
    featureFlag: COST_DASHBOARD_FLAG_ID,
    title: "See what a merged pull request costs",
    body: "Settings > Cost now opens on a dashboard that breaks the cost of your merged pull requests down by model, effort, judge, size and more. Its insight cards point out what is worth looking at, with the numbers behind each one.",
    action: { label: "Open the cost dashboard", target: "settings/cost" },
  },
  {
    id: "herdr-desktop-backend-preview",
    introducedIn: "2.8.0",
    featureFlag: HERDR_DESKTOP_FLAG_ID,
    title: "Run sessions in Herdr Desktop",
    body: "On a Mac, choose Herdr Desktop as a harness's Terminal under Settings > Harnesses, and new sessions open as spaces in its window, where you can type to them, read them and focus them. Its Setup row checks that the window and its core are running and can open the app for you.",
    illustration: "setup",
    action: { label: "Open Setup", target: "settings/setup" },
  },
  {
    id: "github-kind-mapping-preview",
    introducedIn: "2.8.0",
    featureFlag: GITHUB_KIND_MAPPING_EDITOR_FLAG_ID,
    title: "Turn GitHub issue labels into task kinds",
    body: "GitHub Issues sources use labels to file bug fixes, feature work, and documentation tasks. Edit the rules under Advanced settings for each source.",
    action: { label: "Open Task sources", target: "settings/task-sources" },
  },
  {
    id: "resident-standing-instructions-preview",
    introducedIn: "2.8.0",
    featureFlag: RESIDENT_STANDING_INSTRUCTIONS_FLAG_ID,
    title: "Give every resident shared instructions",
    body: "Write shared guidance in Every Resident under Settings > Standing instructions. It reaches resident launches only, and you can restart a running resident to apply an edit.",
    action: { label: "Open Standing instructions", target: "settings/standing-instructions" },
  },
  {
    id: "daemon-timed-live-runs",
    introducedIn: "2.7.0",
    title: "Run for a set time, then finish safely",
    body: "Set MISSION_LIVE_DURATION=1h30m when starting the daemon to limit how long it starts new work. At expiry, active work finishes before shutdown, queued work waits for the next startup, and work waiting for your input can keep the run open; leave the variable unset for an unbounded run.",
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
    id: "inbox-title-bar-default-on",
    introducedIn: "2.6.0",
    featureFlag: INBOX_TITLE_BAR_FLAG_ID,
    title: "One Inbox in the title bar",
    body: "The to answer, snoozed and to read counts are now one Inbox mark at the end of the title bar: click it or press i to open the Inbox. A mute now silences an agent's notifications only, so reports from agents you muted are listed again: dismiss them or choose what reaches the Inbox in Settings > Inbox, or switch Inbox in the title bar off under Settings > Feature flags > Advanced.",
    illustration: "review",
    action: { label: "Open Inbox settings", target: "settings/inbox" },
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
    id: "workflow-library-mcp-reads-preview",
    introducedIn: "2.7.0",
    featureFlag: WORKFLOW_MCP_AUTHORING_FLAG_ID,
    title: "Sessions can read your workflow library",
    body: "A session can list and inspect your workflows, published versions, Personas, Session Actions and Commands through one MCP tool, and check a draft for errors without saving it. To switch it off, use Workflow authoring through MCP under Settings > Feature flags > Advanced.",
    illustration: "library",
  },
  {
    id: "workflow-library-mcp-writes-preview",
    introducedIn: "2.7.0",
    featureFlag: WORKFLOW_MCP_AUTHORING_FLAG_ID,
    title: "Sessions can draft workflows for you",
    body: "A session can create and edit workflow drafts, custom Personas that nothing uses, and custom Session Actions through the same MCP tool, and an open Workflow Builder shows its changes. Publishing a workflow is still yours to do.",
    illustration: "library",
  },
];

/** Append-only. Never reuse an id: installations that saw an earlier release still store it in whatsNewSeen. */
export const RETIRED_WHATS_NEW_CARD_IDS = [
  "voice-conversation-lets-talk",
  "workflow-judge-repair-limits-preview",
  "setup-tours-default-on",
  "voice-inbox-forms-preview",
  "trusted-folders-new-arrivals-preview",
  "setup-skill-every-package",
] as const;
