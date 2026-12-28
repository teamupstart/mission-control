import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { SystemNotificationSettingsLink } from "@shared/system-notifications.ts";
import { BOOT_NOTIFICATIONS_PATH } from "../config.ts";

/** Maximum entries retained in the pre-DB boot buffer or handoff file. */
export const MAX_BOOT_SYSTEM_NOTIFICATIONS = 32;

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

/**
 * Persist a pre-DB system notification into `$MISSION_HOME/diagnostics/boot-notifications.json`
 * via an atomic write-and-rename so early-boot failures survive a restart or pre-DB helper exit.
 */
export function recordBootSystemNotificationFile(
  input: RaiseSystemNotificationInput,
  filePath: string = BOOT_NOTIFICATIONS_PATH,
): void {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const existing = readBootFileEntries(filePath);
  const next: RaiseSystemNotificationInput[] = [
    ...existing,
    {
      ...input,
      observedAt: input.observedAt ?? Date.now(),
    },
  ].slice(-MAX_BOOT_SYSTEM_NOTIFICATIONS);
  const tmpPath = `${filePath}.tmp-${process.pid}-${randomBytes(4).toString("hex")}`;
  try {
    writeFileSync(tmpPath, JSON.stringify(next, null, 2), { encoding: "utf8", mode: 0o600 });
    renameSync(tmpPath, filePath);
  } catch (error) {
    try {
      unlinkSync(tmpPath);
    } catch {}
    throw error;
  }
}

function readBootFileEntries(filePath: string): RaiseSystemNotificationInput[] {
  if (!existsSync(filePath)) return [];
  try {
    const raw = readFileSync(filePath, "utf8");
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (entry): entry is RaiseSystemNotificationInput =>
        typeof entry === "object" && entry !== null && !Array.isArray(entry),
    );
  } catch {
    return [];
  }
}

/**
 * Drain both the in-process boot buffer and any persisted boot-notifications handoff file.
 * Deletes the handoff file atomically via rename-then-unlink and never throws on corruption.
 */
export function drainBootSystemNotifications(
  filePath: string = BOOT_NOTIFICATIONS_PATH,
): RaiseSystemNotificationInput[] {
  const drained: RaiseSystemNotificationInput[] = [];

  if (inMemoryBootQueue.length > 0) {
    drained.push(...inMemoryBootQueue.splice(0, inMemoryBootQueue.length));
  }

  if (existsSync(filePath)) {
    const consumingPath = `${filePath}.consuming-${process.pid}-${randomBytes(4).toString("hex")}`;
    let claimed = false;
    try {
      renameSync(filePath, consumingPath);
      claimed = true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (code !== "ENOENT") {
        console.warn("[system-notifications] could not claim boot handoff file:", error);
      }
    }
    if (claimed) {
      try {
        const raw = readFileSync(consumingPath, "utf8");
        const parsed: unknown = JSON.parse(raw);
        if (Array.isArray(parsed)) {
          for (const entry of parsed.slice(-MAX_BOOT_SYSTEM_NOTIFICATIONS)) {
            if (typeof entry === "object" && entry !== null && !Array.isArray(entry)) {
              drained.push(entry as RaiseSystemNotificationInput);
            } else {
              console.warn("[system-notifications] skipping non-object entry in boot handoff file");
            }
          }
        } else {
          console.warn("[system-notifications] ignoring non-array boot handoff file");
        }
      } catch (error) {
        console.warn("[system-notifications] ignoring malformed boot handoff file:", error);
      } finally {
        try {
          unlinkSync(consumingPath);
        } catch (error) {
          const code = (error as NodeJS.ErrnoException | null)?.code;
          if (code !== "ENOENT") {
            console.warn("[system-notifications] could not remove consumed boot handoff file:", error);
          }
        }
      }
    }
  }

  return drained;
}
