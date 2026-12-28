import { createHash } from "node:crypto";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { REMEDIATION_WORKSPACES_DIR, STATE_DIR } from "../config.ts";
import type { StoredSystemNotification, SystemNotificationSourceDescriptor } from "./registry.ts";

const MAX_REMEDIATION_TITLE_LENGTH = 120;
const MAX_DIR_SLUG_LENGTH = 96;

/**
 * Convert a deterministic notification id (`${source}:${key}`) into a collision-free,
 * single-segment directory name under `$MISSION_HOME/remediation/`.
 */
export function sanitizeRemediationDirName(notificationId: string): string {
  const hash = createHash("sha256").update(notificationId).digest("hex").slice(0, 8);
  const slug = notificationId
    .replace(/[^a-zA-Z0-9._-]+/g, "-")
    .replace(/^\.+/, "")
    .replace(/-+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, MAX_DIR_SLUG_LENGTH);
  return `${slug || "alert"}-${hash}`;
}

/** Create and return the owner-only repo-less workspace directory for a system alert. */
export function ensureRemediationWorkspace(
  notificationId: string,
  baseDir: string = REMEDIATION_WORKSPACES_DIR,
): string {
  mkdirSync(baseDir, { recursive: true, mode: 0o700 });
  const workspaceDir = join(baseDir, sanitizeRemediationDirName(notificationId));
  mkdirSync(workspaceDir, { recursive: true, mode: 0o700 });
  return workspaceDir;
}

/** Build the concise chat task title for a remediation session. */
export function remediationTaskTitle(record: StoredSystemNotification): string {
  const prefix = "Troubleshoot: ";
  const raw = `${prefix}${record.title.trim()}`;
  if (raw.length <= MAX_REMEDIATION_TITLE_LENGTH) return raw;
  return `${raw.slice(0, MAX_REMEDIATION_TITLE_LENGTH - 1).trimEnd()}…`;
}

/**
 * Compose the server-authored diagnostic brief delivered to a repo-less remediation chat session.
 * Never accepts browser-supplied prompt text: wraps the source's optional `buildFixBrief(record)`
 * (or a safe generic diagnostic guide when the source is unregistered) inside a standard header
 * and explicit read-only-first safety posture.
 */
export function buildRemediationBrief(
  record: StoredSystemNotification,
  descriptor: SystemNotificationSourceDescriptor | undefined,
  options: { stateDir?: string } = {},
): string {
  const stateDir = options.stateDir ?? STATE_DIR;
  const daemonLogPath = join(stateDir, "daemon.log");

  const headerLines = [
    "# Mission Control System Alert Troubleshooting",
    "",
    `A Mission Control daemon subsystem reported an ongoing error that needs diagnosis and remediation.`,
    "",
    "## Alert Details",
    `- **Source:** ${record.sourceLabel} (\`${record.source}\`, key \`${record.key}\`)`,
    `- **Title:** ${record.title}`,
    `- **Summary:** ${record.summary}`,
    `- **Occurrences:** ${record.occurrenceCount} (revision ${record.occurrenceRevision})`,
    `- **First seen:** ${new Date(record.firstSeenAt).toISOString()}`,
    `- **Last seen:** ${new Date(record.lastSeenAt).toISOString()}`,
    `- **Mission Control state directory:** \`${stateDir}\``,
    `- **Daemon log:** \`${daemonLogPath}\``,
  ];

  if (record.details) {
    headerLines.push("", "## Technical Details", "```", record.details, "```");
  }

  headerLines.push(
    "",
    "## Safety Requirements",
    "- Diagnose the root cause first using read-only checks (for example, inspecting disk space, file permissions, configuration files, and `daemon.log`).",
    "- Explain what you found clearly and propose concrete remediation steps.",
    "- **Ask the operator for explicit confirmation before deleting files, altering configuration, modifying state, or running any destructive command.**",
  );

  let sourceBrief: string | null = null;
  if (descriptor?.buildFixBrief) {
    try {
      const built = descriptor.buildFixBrief(record).trim();
      if (built) sourceBrief = built;
    } catch (error) {
      console.error(
        `[system-notifications] buildFixBrief failed for source "${record.source}":`,
        error,
      );
    }
  }

  if (sourceBrief) {
    headerLines.push("", "## Source-Specific Guidance", sourceBrief);
  } else {
    headerLines.push(
      "",
      "## Generic Diagnostic Guidance",
      `Inspect \`${daemonLogPath}\` and the relevant files under \`${stateDir}\` for errors related to \`${record.source}\` (\`${record.key}\`). Summarize the likely root cause and ask the operator how they want to proceed before making changes.`,
    );
  }

  return headerLines.join("\n");
}
