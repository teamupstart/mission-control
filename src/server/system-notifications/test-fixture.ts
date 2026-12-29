import { readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { z } from "zod";
import { envVar } from "../config.ts";
import type { SystemNotificationRetryResult } from "./registry.ts";
import type { SystemNotificationService } from "./service.ts";

/**
 * A mock error source for browser specs, driven by a command file.
 *
 * No daemon operation raises a system alert yet, so a spec has nothing real to break. This lets
 * one raise, resolve and script the retry of an alert in the built daemon. It is not an HTTP route:
 * an endpoint that can put words in front of the operator would be a spoofing surface on every
 * install, however it were guarded. A command has to be written into the state directory instead,
 * and only a daemon whose state directory is itself disposable will read it.
 */
export const SYSTEM_NOTIFICATION_FIXTURE_FILE = "system-notifications-fixture.jsonl";

const POLL_MS = 100;

const CommandSchema = z.discriminatedUnion("do", [
  /** Registers the source with a retry that answers `ok`/`message`, resolving the alert on success. */
  z.object({
    do: z.literal("source"),
    id: z.string(),
    label: z.string(),
    retry: z.object({ ok: z.boolean(), message: z.string().optional() }).optional(),
  }).strict(),
  z.object({
    do: z.literal("raise"),
    source: z.string(),
    key: z.string(),
    fingerprint: z.string(),
    title: z.string(),
    summary: z.string(),
    details: z.string().optional(),
    canFix: z.boolean().optional(),
    settingsLink: z.object({ category: z.string(), anchor: z.string(), label: z.string() }).optional(),
  }).strict(),
  z.object({ do: z.literal("resolve"), source: z.string(), key: z.string() }).strict(),
]);

/** True only when `dir` physically sits inside the OS temp directory; an unreadable path is not. */
export function isDisposableStateDir(dir: string, tempRoot = tmpdir()): boolean {
  try {
    const root = realpathSync(tempRoot);
    return realpathSync(dir).startsWith(root.endsWith(sep) ? root : root + sep);
  } catch {
    return false;
  }
}

/**
 * Follow the command file when `MISSION_TEST_SYSTEM_NOTIFICATIONS_FIXTURE=1` and the state directory
 * is disposable. Returns a stop function, or null when the fixture was not asked for or was refused.
 */
export function startSystemNotificationFixture(
  service: SystemNotificationService,
  stateDir: string,
  requested = envVar("TEST_SYSTEM_NOTIFICATIONS_FIXTURE") === "1",
): (() => void) | null {
  if (!requested) return null;
  if (!isDisposableStateDir(stateDir)) {
    console.warn("[system-notifications] test fixture refused: the state directory is not a temporary one");
    return null;
  }
  const path = join(stateDir, SYSTEM_NOTIFICATION_FIXTURE_FILE);
  const retries = new Map<string, SystemNotificationRetryResult>();
  let applied = 0;

  const apply = (line: string): void => {
    const command = CommandSchema.parse(JSON.parse(line));
    if (command.do === "resolve") {
      service.resolve(command.source, command.key);
    } else if (command.do === "raise") {
      const { do: _do, ...input } = command;
      // The service validates the settings link against the real Settings registry.
      service.raise(input as Parameters<typeof service.raise>[0]);
    } else {
      const known = retries.has(command.id);
      if (command.retry) retries.set(command.id, command.retry);
      if (known) return;
      service.registerSource({
        id: command.id,
        label: command.label,
        ...(command.retry && {
          retry: async (record) => {
            const result = retries.get(command.id)!;
            if (result.ok) service.resolve(record.source, record.key);
            return result;
          },
        }),
      });
    }
  };

  const timer = setInterval(() => {
    let text: string;
    try {
      text = readFileSync(path, "utf8");
    } catch {
      return; // nothing written yet
    }
    // Only whole lines: the last piece is either empty or still being written.
    const lines = text.split("\n").slice(0, -1);
    while (applied < lines.length) {
      const line = lines[applied++]!;
      try {
        apply(line);
      } catch (error) {
        console.error("[system-notifications] test fixture command failed:", error);
      }
    }
  }, POLL_MS);
  timer.unref();
  return () => clearInterval(timer);
}
