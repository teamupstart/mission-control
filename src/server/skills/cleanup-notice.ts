import { homedir } from "node:os";
import { sep } from "node:path";
import { APP_CONFIG_ENTRIES } from "@shared/app-config-entries.ts";
import { GlobalSkillCleanupNoticeSchema, type GlobalSkillCleanupNotice } from "@shared/protocol.ts";
import { missionSkillDirName } from "@shared/skills.ts";
import { getAppConfig, hasAppConfig, setAppConfig } from "../db.ts";

// The one-time notice for the first time Mission Control removes its skill links from the
// machine-wide skills folders (`session-scoped-skills`, D8). This module owns the stored marker
// and the words; the inbox owner the daemon registers (`setGlobalSkillCleanupNoticeSink`) raises
// it. Kept apart from the reconciler so the reconciler stays free of the inbox and the inbox free
// of the reconciler.

const ENTRY = APP_CONFIG_ENTRIES.skillsGlobalCleanupNotice;

export type GlobalSkillLinkRemoval = GlobalSkillCleanupNotice["removals"][number];

/** Raises the notice. Returns whether it was raised; a false answer keeps it pending. */
export type GlobalSkillCleanupNoticeSink = (notice: { title: string; body: string }) => boolean;

let sink: GlobalSkillCleanupNoticeSink | null = null;

function readNotice(): GlobalSkillCleanupNotice | null {
  const parsed = GlobalSkillCleanupNoticeSchema.safeParse(getAppConfig(ENTRY));
  return parsed.success ? parsed.data : null;
}

/** A path under the operator's home, written the way the Skills panel writes it. */
function tildePath(path: string): string {
  const home = homedir();
  return path === home ? "~" : path.startsWith(home + sep) ? `~${path.slice(home.length)}` : path;
}

/** The notice's title and body, in the operator's words. */
export function globalSkillCleanupNoticeText(removals: readonly GlobalSkillLinkRemoval[]): { title: string; body: string } {
  const lines = removals.map(({ folder, skills }) =>
    `- \`${tildePath(folder)}\`: ${skills.map((id) => `\`${missionSkillDirName(id)}\``).join(", ")}`);
  return {
    title: "Mission Control skills are no longer installed globally",
    body: [
      "Sessions Mission Control starts now get Mission Control's skills in their own folders, "
        + "so Mission Control removed the skill links it had created here:",
      "",
      ...lines,
      "",
      "Running Mission Control sessions keep every skill. Sessions you start yourself no longer load them, "
        + "and skills you wrote yourself were not touched.",
      "",
      "To install them for every session again, turn on **Also install for sessions Mission Control didn't start** "
        + "in Settings > Skills.",
    ].join("\n"),
  };
}

/**
 * Record a removal of our global links. Only the first one is ever stored, and only that one
 * raises a notice: a later removal (the switch turned off again) says nothing.
 */
export function recordGlobalSkillLinkCleanup(removals: readonly GlobalSkillLinkRemoval[], now = Date.now()): void {
  const removed = removals.filter((r) => r.skills.length > 0);
  if (removed.length === 0 || hasAppConfig(ENTRY)) return;
  setAppConfig(ENTRY, { removedAt: now, removals: removed.slice(0, 64), deliveredAt: null });
  deliverPendingGlobalSkillCleanupNotice(now);
}

/** Raise the stored notice if it has not been raised yet and an inbox owner is registered. */
export function deliverPendingGlobalSkillCleanupNotice(now = Date.now()): void {
  const notice = readNotice();
  if (!sink || !notice || notice.deliveredAt !== null) return;
  let raised = false;
  try {
    raised = sink(globalSkillCleanupNoticeText(notice.removals));
  } catch (err) {
    console.error("[skills] couldn't raise the global skill cleanup notice:", err);
  }
  if (raised) setAppConfig(ENTRY, { ...notice, deliveredAt: now });
}

/**
 * Called once by the daemon with the inbox owner that raises the notice. A removal made at
 * startup, before the owner exists, is raised as soon as it registers.
 */
export function setGlobalSkillCleanupNoticeSink(next: GlobalSkillCleanupNoticeSink | null, now = Date.now()): void {
  sink = next;
  deliverPendingGlobalSkillCleanupNotice(now);
}

/** The stored notice, for tests and diagnostics. */
export function globalSkillCleanupNotice(): GlobalSkillCleanupNotice | null {
  return readNotice();
}

/**
 * The notice for a runtime that refused a session's private skill folder after Mission Control
 * had retired that harness's global folder. Mission Control put the links back, so the operator
 * learns why the folder holds them again and what brings per-session delivery back.
 */
export function sessionSkillsRefusedNoticeText(harness: string, folder: string, reason: string): { title: string; body: string } {
  return {
    title: `${harness} didn't accept a session's own skill folder`,
    body: [
      `A ${harness} session Mission Control started refused its private skill folder: ${reason}`,
      `So that it still has Mission Control's skills, Mission Control put its skill links back in \`${tildePath(folder)}\`. Until Mission Control restarts, ${harness} sessions load the skills from there, including sessions you start yourself.`,
      `Updating ${harness} lets each session get its skills from its own folder again.`,
    ].join("\n\n"),
  };
}

/**
 * Raise that notice in the attention inbox through the same owner as the cleanup notice. Not
 * stored: the refusal itself lasts only until Mission Control restarts, and so does its notice.
 */
export function raiseSessionSkillsRefusedNotice(harness: string, folder: string, reason: string): boolean {
  if (!sink) {
    console.warn(`[skills] ${harness} refused a session skill folder and no inbox owner is registered yet: ${reason}`);
    return false;
  }
  return sink(sessionSkillsRefusedNoticeText(harness, folder, reason));
}
