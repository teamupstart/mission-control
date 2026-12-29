/** Search metadata shared by the dashboard index and the session setting owner. */
export const SKIN_SETTING = {
  key: "ui.skin",
  label: "Skin",
  anchor: "display/skin",
  keywords: ["skin", "theme", "dark", "light", "daylight", "colour", "color", "appearance"],
} as const;

/** Shared anchor IDs for Display settings controls so search metadata, routing, and markup stay in sync. */
export const DISPLAY_ANCHORS = {
  skin: SKIN_SETTING.anchor,
  layout: "display/layout",
  boardGrouping: "display/board-grouping",
  residents: "display/residents",
  blocked: "display/blocked",
  boardCard: "display/board-card",
  conversationView: "display/conversation-view",
  formatMessages: "display/format-messages",
  conversationHeader: "display/conversation-header",
  workingIndicator: "display/working-indicator",
  pauseControls: "display/pause-controls",
  topbar: "display/topbar",
  lineDensity: "display/line-density",
} as const;

export const SESSION_SETTINGS_ACCESS = {
  key: "sessionSettings.access",
  label: "Allow sessions to access Mission Control settings",
  anchor: "trust/session-settings",
  description: "Let registered sessions read or change supported settings. Turning this off takes effect immediately, including in sessions that are already running.",
  keywords: ["sessions", "settings", "mcp", "access", "revoke", "permission"],
} as const;

/** Settings owners whose existing HTTP views need a bounded invalidation. */
export const SETTINGS_REFRESH_DOMAINS = [
  "ui", "foreman", "inspector", "llm", "shipping", "skills", "cost", "terminals", "workflows", "away", "voice", "repoIndex", "taskSources", "pipelines", "costDashboard",
] as const;
export type SettingsRefreshDomain = (typeof SETTINGS_REFRESH_DOMAINS)[number];

export function settingsRefreshDomain(key: string): SettingsRefreshDomain | undefined {
  return SETTINGS_REFRESH_DOMAINS.find(domain => key.startsWith(`${domain}.`));
}
