import { randomBytes } from "node:crypto";
import {
  closeSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join } from "node:path";
import { z } from "zod";
import {
  SystemNotificationSettingsLinkSchema,
  type SystemNotificationSettingsLink,
} from "@shared/system-notifications.ts";
import { BOOT_NOTIFICATIONS_PATH } from "../config.ts";

/** Maximum entries retained in the pre-DB boot buffer or handoff file. */
export const MAX_BOOT_SYSTEM_NOTIFICATIONS = 32;

/**
 * Single runtime schema for system notification raise inputs, owned beside `RaiseSystemNotificationInput`
 * so `SystemNotificationService.raise()` and `ingestBootHandoff()` validate once and classify
 * malformed entries consistently.
 */
export const RaiseSystemNotificationInputSchema = z.object({
  source: z.string(),
  key: z.string(),
  sourceLabel: z.string().optional(),
  fingerprint: z.string(),
  title: z.string(),
  summary: z.string(),
  details: z.string().nullable().optional(),
  context: z.unknown().nullable().optional(),
  settingsLink: SystemNotificationSettingsLinkSchema.nullable().optional(),
  canFix: z.boolean().optional(),
  observedAt: z.number().finite().optional(),
});

/** Input accepted by `SystemNotificationService.raise()` and the pre-DB boot handoff helpers. */
export interface RaiseSystemNotificationInput<TContext = Record<string, unknown>> {
  source: string;
  key: string;
  /** Optional display label when the source is not yet registered. */
  sourceLabel?: string;
  fingerprint: string;
  title: string;
  summary: string;
  details?: string | null;
  context?: TContext | null;
  settingsLink?: SystemNotificationSettingsLink | null;
  canFix?: boolean;
  /** Optional observation timestamp (defaults to `Date.now()`). */
  observedAt?: number;
}

/** Per-entry outcome during durable boot-handoff consumption. */
export type BootHandoffEntryOutcome = "persisted" | "drop" | "retry";

const inMemoryBootQueue: RaiseSystemNotificationInput[] = [];

/**
 * Queue a system notification in memory before `openDb()` and `SystemNotificationService` exist.
 * Bounded to `MAX_BOOT_SYSTEM_NOTIFICATIONS` entries (retaining the newest entries).
 */
export function queueBootSystemNotification(input: RaiseSystemNotificationInput): void {
  if (inMemoryBootQueue.length >= MAX_BOOT_SYSTEM_NOTIFICATIONS) {
    inMemoryBootQueue.shift();
  }
  inMemoryBootQueue.push({
    ...input,
    observedAt: input.observedAt ?? Date.now(),
  });
}

/** Clear the in-process boot queue (for tests). */
export function clearBootSystemNotificationQueue(): void {
  inMemoryBootQueue.length = 0;
}

function syncDirectoryBestEffort(dir: string): void {
  let fd: number | null = null;
  try {
    fd = openSync(dir, "r");
    fsyncSync(fd);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    // Directories cannot be synced on every filesystem/platform (e.g. EINVAL, EPERM, EISDIR).
    if (code !== "EINVAL" && code !== "EPERM" && code !== "EISDIR" && code !== "EBADF") {
      throw error;
    }
  } finally {
    if (fd !== null) closeSync(fd);
  }
}

function writeBootFileAtomic(
  filePath: string,
  entries: readonly RaiseSystemNotificationInput[],
): void {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const bounded = entries.slice(-MAX_BOOT_SYSTEM_NOTIFICATIONS);
  const tmpPath = `${filePath}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  try {
    const fd = openSync(tmpPath, "wx", 0o600);
    try {
      writeFileSync(fd, JSON.stringify(bounded, null, 2), { encoding: "utf8" });
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmpPath, filePath);
    syncDirectoryBestEffort(dir);
  } catch (error) {
    try {
      unlinkSync(tmpPath);
    } catch {}
    throw error;
  }
}

/**
 * Persist a pre-DB system notification into `$MISSION_HOME/diagnostics/boot-notifications.json`
 * via an atomic write-and-rename so early-boot failures survive a restart or pre-DB helper exit.
 */
export function recordBootSystemNotificationFile(
  input: RaiseSystemNotificationInput,
  filePath: string = BOOT_NOTIFICATIONS_PATH,
): void {
  const existing = readBootFileEntries(filePath);
  writeBootFileAtomic(filePath, [
    ...existing,
    {
      ...input,
      observedAt: input.observedAt ?? Date.now(),
    },
  ]);
}

function readBootFileEntries(filePath: string): RaiseSystemNotificationInput[] {
  let raw: string;
  try {
    raw = readFileSync(filePath, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code === "ENOENT") return [];
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    console.warn("[system-notifications] ignoring malformed existing boot handoff file:", error);
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  return parsed.filter(
    (entry): entry is RaiseSystemNotificationInput =>
      typeof entry === "object" && entry !== null && !Array.isArray(entry),
  );
}

function listRecoverableConsumingFiles(filePath: string): string[] {
  const dir = dirname(filePath);
  if (!existsSync(dir)) return [];
  const prefix = `${basename(filePath)}.consuming-`;
  try {
    return readdirSync(dir)
      .filter((name) => name.startsWith(prefix))
      .sort()
      .map((name) => join(dir, name));
  } catch (error) {
    console.warn("[system-notifications] could not scan boot handoff directory:", error);
    return [];
  }
}

function safeUnlink(path: string): void {
  try {
    unlinkSync(path);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | null)?.code;
    if (code !== "ENOENT") {
      console.warn("[system-notifications] could not remove consumed boot handoff file:", error);
    }
  }
}

/**
 * Durably consume both the in-process boot buffer and any persisted boot-notifications handoff
 * files (including leftover `.consuming-*` files from an interrupted earlier startup).
 *
 * Each claimed file stays on disk until `handle` has run for every entry:
 * - `"persisted"` counts toward the returned ingested total.
 * - `"drop"` discards permanently malformed entries so they cannot poison future boots.
 * - `"retry"` retains entries for a future startup by writing them back atomically to `filePath`
 *   (falling back to the in-memory queue only if the handoff file cannot be written).
 */
export function consumeBootSystemNotifications(
  handle: (entry: RaiseSystemNotificationInput) => BootHandoffEntryOutcome,
  filePath: string = BOOT_NOTIFICATIONS_PATH,
): number {
  let persisted = 0;
  const inMemoryRetries: RaiseSystemNotificationInput[] = [];

  if (inMemoryBootQueue.length > 0) {
    const batch = inMemoryBootQueue.splice(0, inMemoryBootQueue.length);
    for (const entry of batch) {
      const outcome = handle(entry);
      if (outcome === "persisted") persisted++;
      else if (outcome === "retry") inMemoryRetries.push(entry);
    }
  }

  // Recover any leftover `.consuming-*` files left by an earlier interrupted startup first,
  // then atomically claim the active handoff file if present.
  const claimedPaths = listRecoverableConsumingFiles(filePath);
  if (existsSync(filePath)) {
    const consumingPath = `${filePath}.consuming-${process.pid}-${randomBytes(4).toString("hex")}`;
    try {
      renameSync(filePath, consumingPath);
      claimedPaths.push(consumingPath);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (code !== "ENOENT") {
        console.warn("[system-notifications] could not claim boot handoff file:", error);
      }
    }
  }

  for (const consumingPath of claimedPaths) {
    let raw: string;
    try {
      raw = readFileSync(consumingPath, "utf8");
    } catch (error) {
      // Unreadable is not malformed: leave the file for the next startup to recover.
      console.warn("[system-notifications] could not read boot handoff file:", error);
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch (error) {
      console.warn("[system-notifications] ignoring malformed boot handoff file:", error);
      safeUnlink(consumingPath);
      continue;
    }

    if (!Array.isArray(parsed)) {
      console.warn("[system-notifications] ignoring non-array boot handoff file");
      safeUnlink(consumingPath);
      continue;
    }

    const toRetry: RaiseSystemNotificationInput[] = [];
    for (const entry of parsed.slice(-MAX_BOOT_SYSTEM_NOTIFICATIONS)) {
      if (typeof entry !== "object" || entry === null || Array.isArray(entry)) {
        console.warn("[system-notifications] skipping non-object entry in boot handoff file");
        continue;
      }
      const outcome = handle(entry as RaiseSystemNotificationInput);
      if (outcome === "persisted") persisted++;
      else if (outcome === "retry") toRetry.push(entry as RaiseSystemNotificationInput);
    }

    if (toRetry.length === 0) {
      safeUnlink(consumingPath);
    } else {
      try {
        // Merge unpersisted entries ahead of any newer entries written to `filePath` meanwhile.
        const newer = readBootFileEntries(filePath);
        writeBootFileAtomic(filePath, [...toRetry, ...newer]);
        safeUnlink(consumingPath);
      } catch (error) {
        // Leave `consumingPath` on disk so the next startup recovers it.
        console.warn("[system-notifications] could not requeue unpersisted boot handoff entries:", error);
      }
    }
  }

  if (inMemoryRetries.length > 0) {
    try {
      const existing = readBootFileEntries(filePath);
      writeBootFileAtomic(filePath, [...inMemoryRetries, ...existing]);
    } catch (error) {
      // Fall back to in-memory retention only if the handoff file itself cannot be written.
      const merged = [...inMemoryRetries, ...inMemoryBootQueue].slice(-MAX_BOOT_SYSTEM_NOTIFICATIONS);
      inMemoryBootQueue.splice(0, inMemoryBootQueue.length, ...merged);
      console.warn(
        "[system-notifications] could not persist retried in-memory boot handoff entries:",
        error,
      );
    }
  }

  return persisted;
}

/**
 * Drain both the in-process boot buffer and any persisted boot-notifications handoff files,
 * returning all valid candidate entries and removing consumed files.
 */
export function drainBootSystemNotifications(
  filePath: string = BOOT_NOTIFICATIONS_PATH,
): RaiseSystemNotificationInput[] {
  const drained: RaiseSystemNotificationInput[] = [];
  consumeBootSystemNotifications((entry) => {
    drained.push(entry);
    return "persisted";
  }, filePath);
  return drained;
}
