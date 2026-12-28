/**
 * Stable logical domains carried by settings snapshots.
 *
 * These ids are persisted in ordinary files that can outlive the build that wrote them.
 * Append new ids and readers; never rename or reorder an existing value.
 */
export const SETTINGS_BACKUP_DOMAINS = [
  { id: "ui", surface: "settings" },
  { id: "harnesses", surface: "settings" },
  { id: "worktrees", surface: "settings" },
  { id: "skills", surface: "settings" },
  { id: "cost", surface: "settings" },
  { id: "foreman", surface: "settings" },
  { id: "foreman-instructions", surface: "settings" },
  { id: "workflow-policy", surface: "settings" },
  { id: "task-sources", surface: "settings" },
  { id: "models", surface: "settings" },
  { id: "standing-instructions", surface: "settings" },
  { id: "inspector", surface: "settings" },
  { id: "shipping", surface: "settings" },
  { id: "pipelines", surface: "settings" },
  { id: "repo-index", surface: "settings" },
  // Which terminal app each multiplexer's sessions open in. Its controls live on the
  // Setup panel's Terminals rows rather than in a settings card of their own.
  { id: "terminals", surface: "settings" },
  // Away thresholds and the current away flag are operator configuration, but their controls
  // live in the top bar rather than Settings. They still participate in typed config coverage.
  { id: "away", surface: "runtime" },
  { id: "personas", surface: "library" },
  { id: "session-actions", surface: "library" },
  { id: "workflow-commands", surface: "library" },
  { id: "workflow-definitions", surface: "library" },
  { id: "workflow-versions", surface: "library" },
  // Resident profiles and their current revisions, authored on the Residents page. Added after
  // the first published format, so a snapshot written before it carries no such domain and
  // restores without touching profiles (see `SETTINGS_BACKUP_CATALOGS`).
  { id: "resident-profiles", surface: "residents" },
  { id: "resident-skill-sources", surface: "residents" },
  // Custom MCP server definitions, without their secret values.
  { id: "resident-mcp-servers", surface: "residents" },
  // Database backup counts and interval, edited in Settings > Storage. Added after format
  // v1 shipped.
  { id: "database-backups", surface: "settings" },
  // Settings > Storage's size limit, free-space floor, warning channels and idle-cache budget.
  { id: "storage-limits", surface: "settings" },
  // Operator choices in Settings > Feature flags.
  { id: "feature-flags", surface: "settings" },
  // Task shaping's registered shapers and settings, edited in Settings > Task shaping. It was
  // `runtime` until that panel landed; the id never changes.
  { id: "shaping", surface: "settings" },
  // Voice settings, edited in Settings > Voice. Mute state and conversation routing consent stay on this machine.
  { id: "voice", surface: "settings" },
  // Settings > Reports' guidance for when an agent posts a report. Added after
  // format v1 shipped, so a snapshot without it leaves the guidance alone.
  { id: "reports", surface: "settings" },
  { id: "agent-environment", surface: "settings" },
  // The cost dashboard's pull request sizes and the files it does not count.
  { id: "cost-dashboard", surface: "settings" },
] as const;

export type SettingsBackupDomainId = (typeof SETTINGS_BACKUP_DOMAINS)[number]["id"];
export type SettingsBackupDomainSurface =
  (typeof SETTINGS_BACKUP_DOMAINS)[number]["surface"];

export const SETTINGS_BACKUP_DOMAIN_IDS = SETTINGS_BACKUP_DOMAINS.map((domain) => domain.id);

export type SettingsBackupCoverage =
  | { kind: "domain"; domains: readonly SettingsBackupDomainId[] }
  | {
      kind: "not-applicable";
      reason: "read-only" | "operational-action" | "derived-status" | "machine-local";
    };

export function backupDomains(
  ...domains: readonly SettingsBackupDomainId[]
): SettingsBackupCoverage {
  return { kind: "domain", domains };
}

export function backupNotApplicable(
  reason: Extract<SettingsBackupCoverage, { kind: "not-applicable" }>["reason"],
): SettingsBackupCoverage {
  return { kind: "not-applicable", reason };
}
