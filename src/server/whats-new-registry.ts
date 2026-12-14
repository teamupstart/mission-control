import { TRUSTED_FOLDERS_FLAG_ID, WORKFLOW_JUDGE_REPAIR_LIMITS_FLAG_ID } from "@shared/feature-flag-registry.ts";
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
    id: "trusted-folders-new-arrivals-preview",
    introducedIn: "2.6.0",
    featureFlag: TRUSTED_FOLDERS_FLAG_ID,
    title: "See what lands in a trusted folder",
    body: "A repository that appears in a trusted folder, whether you cloned it or an agent did, is tagged new in Settings > Trust. It is already trusted, so the tag stays until you choose Mark seen.",
    action: { label: "Open Trust", target: "settings/trust" },
  },
];
