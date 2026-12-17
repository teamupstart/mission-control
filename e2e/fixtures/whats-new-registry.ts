import type { WhatsNewCard } from "../../src/shared/whats-new.ts";

export const WHATS_NEW_CARDS: readonly WhatsNewCard[] = [
  // With only flagged releases, disabling the last flag omits whatsNew from the live event.
  process.env.MC_E2E_FLAGGED_CARDS_ONLY === "1" ? {
    id: "badges", introducedIn: "1.9.0", featureFlag: "achievements", title: "Track your achievements",
    body: "Earn badges as you complete tasks in Mission Control.",
  } : {
    id: "board", introducedIn: "1.9.0", title: "Follow work on the Board",
    body: "See which sessions need your attention and which are ready for review.",
    action: { label: "Open Achievements", target: "settings/achievements" },
  },
  ...(process.env.MC_E2E_THREE_CARDS === "1" ? [{
    id: "inbox", introducedIn: "2.0.0", title: "One Inbox in the title bar",
    body: "Review pending questions and reports from a single Inbox control.",
    illustration: "review" as const,
  }, {
    id: "voice", introducedIn: "2.0.0", title: "Talk to your agents by name",
    body: "Use Push-to-talk to address any running session hands-free.",
    illustration: "voice" as const,
  }] : []),
  {
    id: "tours", introducedIn: "2.0.0", featureFlag: "setup-tours", title: "Explore guided tours",
    body: "Choose a walkthrough in Setup to practice a workflow on your own dashboard.",
    illustration: "setup",
    action: { label: "Open Setup", target: "settings/setup" },
  },
  {
    id: "future", introducedIn: "9999.0.0", title: "Future feature", body: "This has not shipped.",
  },
];
