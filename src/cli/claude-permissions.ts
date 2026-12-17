import { join } from "node:path";
import { keybindingsDir } from "../shared/headless-shortcuts.ts";
import { MCTL_RUN_PERMISSION_RULE } from "../shared/headless-run-gate.ts";
import { readKeybindings, writeKeybindings } from "./keybindings.ts";

/**
 * Claude Code's user settings file, where `mctl setup` pre-approves the one command form Claude is told
 * to use to start a task (`mctl run`). The file is the person's own: every other key and every other
 * rule stays as written, and `--off` takes away only this exact rule. The mod's gate, not this rule,
 * decides when a run may happen; the rule only spares the operator a permission prompt for it.
 */

/** Where Claude Code reads user settings: `$CLAUDE_CONFIG_DIR/settings.json`, else `~/.claude/settings.json`. */
export function claudeSettingsPath(env: Readonly<Record<string, string | undefined>>, home: string): string {
  return join(keybindingsDir(env.CLAUDE_CONFIG_DIR, home) ?? join(home, ".claude"), "settings.json");
}

export type SettingsRead = { kind: "file"; file: Record<string, unknown> } | { kind: "missing" } | { kind: "invalid"; error: string };

/** The settings file, read as an object. A file that is not a JSON object is invalid and is never rewritten. */
export async function readClaudeSettings(path: string): Promise<SettingsRead> {
  const read = await readKeybindings(path);
  if (read.kind !== "file") return read;
  if (read.file === null || typeof read.file !== "object" || Array.isArray(read.file)) return { kind: "invalid", error: "not a JSON object" };
  return { kind: "file", file: read.file as Record<string, unknown> };
}

function allowList(file: Record<string, unknown> | null): { list: unknown[] | null; invalid: boolean } {
  const permissions = file?.permissions;
  if (permissions === undefined) return { list: null, invalid: false };
  if (permissions === null || typeof permissions !== "object" || Array.isArray(permissions)) return { list: null, invalid: true };
  const allow = (permissions as Record<string, unknown>).allow;
  if (allow === undefined) return { list: null, invalid: false };
  return Array.isArray(allow) ? { list: allow, invalid: false } : { list: null, invalid: true };
}

/** Whether the file's `permissions.allow` holds the rule. */
export function hasRunRule(file: Record<string, unknown> | null): boolean {
  return allowList(file).list?.includes(MCTL_RUN_PERMISSION_RULE) === true;
}

/** The file with the rule added once, or `null` when it is already there (or the shape is not one to edit: `invalid`). */
export function withRunRule(file: Record<string, unknown> | null): { next: Record<string, unknown> | null; invalid: boolean } {
  const { list, invalid } = allowList(file);
  if (invalid) return { next: null, invalid: true };
  if (list?.includes(MCTL_RUN_PERMISSION_RULE)) return { next: null, invalid: false };
  const base = file ?? {};
  const permissions = (base.permissions ?? {}) as Record<string, unknown>;
  return { next: { ...base, permissions: { ...permissions, allow: [...(list ?? []), MCTL_RUN_PERMISSION_RULE] } }, invalid: false };
}

/** The file with this rule taken out and nothing else touched, or `null` when it was not there. */
export function withoutRunRule(file: Record<string, unknown> | null): Record<string, unknown> | null {
  const { list } = allowList(file);
  if (!file || !list?.includes(MCTL_RUN_PERMISSION_RULE)) return null;
  const permissions = file.permissions as Record<string, unknown>;
  return { ...file, permissions: { ...permissions, allow: list.filter((rule) => rule !== MCTL_RUN_PERMISSION_RULE) } };
}

/** Writes Claude Code's settings file the way the keybindings file is written: atomically, keeping its mode. */
export function writeClaudeSettings(path: string, file: Record<string, unknown>): Promise<void> {
  return writeKeybindings(path, file);
}
