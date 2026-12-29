import { z } from "zod";
import { SETTINGS_CATEGORIES, type SettingsCategoryId } from "./settings-registry.ts";
import type { Task } from "./types.ts";

/** Maximum character length for a notification headline. */
export const MAX_TITLE = 160;
/** Maximum character length for a plain-language failure summary. */
export const MAX_SUMMARY = 1000;
/** Maximum character length for optional technical details. */
export const MAX_DETAILS = 4000;
/** Maximum UTF-8 byte length for serialized structured context stored with a notification. */
export const MAX_CONTEXT_BYTES = 8192;
/** Maximum character length for a source label or settings link label. */
export const MAX_LABEL = 80;
/** Maximum character length for a failure fingerprint. */
export const MAX_FINGERPRINT = 256;
/**
 * Maximum number of open system notifications projected into an SSE snapshot.
 * Bounded so reconnect snapshots remain small even if a misbehaving source raises many keys.
 */
export const MAX_OPEN_SYSTEM_NOTIFICATIONS = 100;

export const SYSTEM_NOTIFICATION_SOURCE_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export const SYSTEM_NOTIFICATION_KEY_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
export const SYSTEM_NOTIFICATION_ANCHOR_PATTERN = /^[a-z0-9-]+\/[a-z0-9/_-]+$/;
export const SYSTEM_ALERT_ITEM_PREFIX = "system-alert:";

const SETTINGS_CATEGORY_IDS = SETTINGS_CATEGORIES.map((category) => category.id) as [
  SettingsCategoryId,
  ...SettingsCategoryId[],
];

export const SystemNotificationSettingsLinkSchema = z
  .object({
    category: z.enum(SETTINGS_CATEGORY_IDS),
    anchor: z.string().min(3).max(128).regex(SYSTEM_NOTIFICATION_ANCHOR_PATTERN),
    label: z.string().trim().min(1).max(MAX_LABEL),
  })
  .strict();

export interface SystemNotificationSettingsLink {
  /** Target category in SETTINGS_CATEGORIES (validated against SettingsCategoryId). */
  category: SettingsCategoryId;
  /** Target settings anchor, e.g. "storage/backups". */
  anchor: string;
  /** Button text shown on the card, e.g. "Open backup settings". */
  label: string;
}

export const SystemNotificationSchema = z
  .object({
    id: z.string().min(3).max(193),
    source: z.string().regex(SYSTEM_NOTIFICATION_SOURCE_PATTERN),
    key: z.string().regex(SYSTEM_NOTIFICATION_KEY_PATTERN),
    sourceLabel: z.string().min(1).max(MAX_LABEL),
    title: z.string().min(1).max(MAX_TITLE),
    summary: z.string().min(1).max(MAX_SUMMARY),
    details: z.string().max(MAX_DETAILS).nullable(),
    fingerprint: z.string().min(1).max(MAX_FINGERPRINT),
    occurrenceRevision: z.number().int().min(1),
    occurrenceCount: z.number().int().min(1),
    firstSeenAt: z.number().int().nonnegative(),
    lastSeenAt: z.number().int().nonnegative(),
    settingsLink: SystemNotificationSettingsLinkSchema.nullable(),
    canFix: z.boolean(),
    canRetry: z.boolean(),
    remediationTaskId: z.string().min(1).nullable(),
    remediationSessionId: z.string().min(1).nullable(),
  })
  .strict();

export interface SystemNotification {
  /** Stable deterministic id: `${source}:${key}` (bounded, URL-safe). */
  id: string;
  /** Registered source identifier, e.g. "database-backup". */
  source: string;
  /** Source-scoped deduplication key, e.g. "scheduled". */
  key: string;
  /** Human-readable source label shown on the card, e.g. "Database backup". */
  sourceLabel: string;
  /** Concise headline shown in Inbox list and card header (<= 160 chars). */
  title: string;
  /** Plain-language explanation of what failed and why (<= 1,000 chars). */
  summary: string;
  /** Optional bounded technical details shown in an expandable section (<= 4,000 chars). */
  details: string | null;
  /** Stable fingerprint of the failure reason for repeat/ack suppression. */
  fingerprint: string;
  /** Monotonic integer incremented on each fresh incident or fingerprint reopen. */
  occurrenceRevision: number;
  /** Total failures collapsed into the current incident streak. */
  occurrenceCount: number;
  firstSeenAt: number;
  lastSeenAt: number;
  /** Optional Settings deep-link. */
  settingsLink: SystemNotificationSettingsLink | null;
  /** True when the card can launch a troubleshooting chat session. */
  canFix: boolean;
  /** True when the registered source exposes a server-side retry handler. */
  canRetry: boolean;
  /** Active troubleshooting task id, if a live remediation session is linked. */
  remediationTaskId: string | null;
  /** Active troubleshooting session id, resolved from live task state when available. */
  remediationSessionId: string | null;
}

/** Empty body schema for system notification POST actions that take no browser-supplied payload. */
export const SystemNotificationActionBodySchema = z.object({}).strict();

export const SystemNotificationAckResponseSchema = z
  .object({
    ok: z.literal(true),
  })
  .strict();
export type SystemNotificationAckResponse = z.infer<typeof SystemNotificationAckResponseSchema>;

export interface SystemNotificationFixResponse {
  ok: true;
  task: Task;
  sessionId: string | null;
  existing: boolean;
}

export const SystemNotificationRetryResponseSchema = z
  .object({
    ok: z.boolean(),
    message: z.string().max(MAX_SUMMARY).optional(),
  })
  .strict();
export type SystemNotificationRetryResponse = z.infer<typeof SystemNotificationRetryResponseSchema>;

/** Build and validate the deterministic URL-safe notification id `${source}:${key}`. */
export function systemNotificationId(source: string, key: string): string {
  if (!SYSTEM_NOTIFICATION_SOURCE_PATTERN.test(source)) {
    throw new Error(`Invalid system notification source "${source}"`);
  }
  if (!SYSTEM_NOTIFICATION_KEY_PATTERN.test(key)) {
    throw new Error(`Invalid system notification key "${key}"`);
  }
  return `${source}:${key}`;
}

/** Whether `id` is a well-formed `${source}:${key}` system notification identifier. */
export function isSystemNotificationId(id: string): boolean {
  const sep = id.indexOf(":");
  if (sep <= 0 || sep !== id.lastIndexOf(":")) return false;
  const source = id.slice(0, sep);
  const key = id.slice(sep + 1);
  return SYSTEM_NOTIFICATION_SOURCE_PATTERN.test(source) && SYSTEM_NOTIFICATION_KEY_PATTERN.test(key);
}

/** Deterministic Attention Inbox item id for a system notification. */
export function systemAlertItemId(notificationId: string): string {
  return `${SYSTEM_ALERT_ITEM_PREFIX}${notificationId}`;
}

/** Whether `itemId` is a valid snooze key for a system alert (`system-alert:${source}:${key}`). */
export function isSystemAlertSnoozeId(itemId: string): boolean {
  if (!itemId.startsWith(SYSTEM_ALERT_ITEM_PREFIX)) return false;
  return isSystemNotificationId(itemId.slice(SYSTEM_ALERT_ITEM_PREFIX.length));
}
