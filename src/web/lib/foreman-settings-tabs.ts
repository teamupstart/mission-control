import { WORKFLOW_AUTO_SUBMIT_FLAG_ID } from "@shared/feature-flag-registry.ts";
import type { FeatureFlagId } from "@shared/feature-flags.ts";

// The Foreman settings groups, in the order the strip renders and the keyboard walks them.
//
// This is the one answer to which tab owns a settings anchor. There is no Models group any
// more: Foreman's provider and its four role models moved to Settings > Models, where every
// app-owned model choice is answerable in one screen, and the panel leaves a pointer above
// the strip rather than an empty tab. The per-harness BACKLOG DISPATCH models under Launches
// did NOT move - they choose what a launched agent runs as, which is the dispatch ladder and
// not a call Foreman makes on its own account. Settings search has to select
// that tab before SettingsPage scrolls and flashes the target; keeping the relationship in a
// pure table makes the routing contract testable without a DOM and keeps later presentation
// work from inventing a second grouping.

export const FOREMAN_SETTINGS_TABS = [
  {
    id: "posture",
    label: "Posture",
    anchors: ["foreman/cheap-tier"],
  },
  {
    id: "launches",
    label: "Launches",
    anchors: [
      "foreman/backlog-model-claude",
      "foreman/backlog-model-codex",
      "foreman/backlog-model-pi",
      "foreman/backlog-model-gemini",
    ],
  },
  {
    id: "safety",
    label: "Safety",
    anchors: [
      "foreman/skip-scout-wrapup",
      "foreman/skip-review-artifact-wrapup",
      "foreman/ship-recovery-minutes",
      "foreman/auto-submit-unstarted-workflows",
    ],
  },
] as const;

/**
 * Grouped anchors the panel draws only under a preview flag. A tab counts one only while its flag
 * is on, so the badge never promises a row the panel leaves out.
 */
export const FOREMAN_FLAGGED_ANCHORS: Readonly<Partial<Record<string, FeatureFlagId>>> = {
  "foreman/auto-submit-unstarted-workflows": WORKFLOW_AUTO_SUBMIT_FLAG_ID,
};

/**
 * Whether the panel draws this anchor under the given flags. The one answer for both a gated
 * row and its tab's count, so adding an entry to `FOREMAN_FLAGGED_ANCHORS` gates both at once.
 */
export function foremanAnchorVisible(anchor: string, flagOn: (id: FeatureFlagId) => boolean): boolean {
  const flag = FOREMAN_FLAGGED_ANCHORS[anchor];
  return flag === undefined || flagOn(flag);
}

/** The group's anchors the panel draws under the given flags. */
export function foremanVisibleAnchors(
  group: (typeof FOREMAN_SETTINGS_TABS)[number],
  flagOn: (id: FeatureFlagId) => boolean,
): readonly string[] {
  return (group.anchors as readonly string[]).filter((anchor) => foremanAnchorVisible(anchor, flagOn));
}

export type ForemanSettingsTabId = (typeof FOREMAN_SETTINGS_TABS)[number]["id"];

export const FOREMAN_DEFAULT_TAB: ForemanSettingsTabId = "posture";

/** Return the group that owns an anchor, or null for deliberate outsiders and unknowns. */
export function foremanTabForAnchor(anchor: string): ForemanSettingsTabId | null {
  for (const tab of FOREMAN_SETTINGS_TABS) {
    if ((tab.anchors as readonly string[]).includes(anchor)) return tab.id;
  }
  return null;
}
