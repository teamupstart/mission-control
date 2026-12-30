import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import type { Hono, MiddlewareHandler } from "hono";
import { HEADLESS_MODE_FLAG_ID } from "@shared/feature-flag-registry.ts";
import {
  HEADLESS_KEYBINDINGS_ROUTE,
  HEADLESS_ROWS,
  HeadlessKeybindingWriteSchema,
  chordWarning,
  headlessRowValues,
  keybindingsShapeError,
  setHeadlessRow,
  type HeadlessKeybindingsView,
} from "@shared/headless-shortcut-settings.ts";
import { keybindingsPath, readKeybindings, writeKeybindings, type KeybindingsRead } from "../cli/keybindings.ts";
import { featureEnabled, requireFeature } from "./feature-flags/index.ts";
import { onePressShortcutsEnabled } from "./home-dispatch/one-press.ts";
import { parseBody } from "./http-body.ts";
import { trustedLoopbackJsonRequest } from "./loopback.ts";
import { controlMetadata } from "./session-settings-specialized.ts";
import type { SettingDescriptor } from "./settings-dispatcher.ts";

/**
 * Settings > Keyboard's headless shortcuts. Claude Code's `keybindings.json` is the only place they
 * are stored: every read parses the file again, so a hand edit shows, and every write edits it.
 */

const path = () => keybindingsPath(process.env, homedir());

function view(file: string, read: KeybindingsRead): HeadlessKeybindingsView {
  const base = { path: file, onePress: onePressShortcutsEnabled() };
  const contents = read.kind === "file" ? read.file : null;
  const error = read.kind === "invalid" ? read.error : keybindingsShapeError(contents);
  return error ? { ...base, status: "invalid", error } : { ...base, status: "ok", rows: headlessRowValues(contents) };
}

/** The rows as the file stands, read synchronously for a session settings owner. Null when unreadable. */
export function headlessRowsNow(): ReturnType<typeof headlessRowValues> | null {
  try {
    const text = readFileSync(path(), "utf8");
    const file: unknown = text.trim() === "" ? null : JSON.parse(text);
    return keybindingsShapeError(file) ? null : headlessRowValues(file);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? headlessRowValues(null) : null;
  }
}

/**
 * What `mission_settings` can find and get. Read only for a session: a write edits Claude Code's own
 * keybindings file, and some keys need the person to confirm what they lose.
 */
export const headlessShortcutSettings: readonly SettingDescriptor[] = HEADLESS_ROWS.map(({ id }) => ({
  ...controlMetadata(`headless-shortcut-${id}`),
  key: `headlessShortcuts.${id}`,
  access: "read-only",
  available: () => featureEnabled(HEADLESS_MODE_FLAG_ID),
  read: () => headlessRowsNow()?.[id].chord ?? null,
}));

export function registerHeadlessKeybindingRoutes(app: Hono, gate: MiddlewareHandler = requireFeature(HEADLESS_MODE_FLAG_ID)): void {
  app.use(HEADLESS_KEYBINDINGS_ROUTE, gate);
  // One write at a time, so two edits never both start from the same contents.
  let queue: Promise<unknown> = Promise.resolve();

  app.get(HEADLESS_KEYBINDINGS_ROUTE, async (c) => {
    const file = path();
    return c.json(view(file, await readKeybindings(file)));
  });

  app.put(HEADLESS_KEYBINDINGS_ROUTE, async (c) => {
    if (!trustedLoopbackJsonRequest(c)) return c.json({ error: "forbidden" }, 403);
    const parsed = await parseBody(c, HeadlessKeybindingWriteSchema);
    if (!parsed.ok) return parsed.res;
    const { row, chord, confirmed } = parsed.data;
    const warning = chordWarning(row, chord);
    if (warning?.level === "refused") return c.json({ error: warning.message }, 400);
    if (warning?.level === "confirm" && !confirmed) return c.json({ error: `${warning.message}. Confirm to save.` }, 409);
    if (row !== "jump" && !onePressShortcutsEnabled()) return c.json({ error: "One-press shortcuts are not enabled." }, 409);

    const work = queue.then(async () => {
      const file = path();
      const read = await readKeybindings(file);
      if (read.kind === "invalid") return c.json({ error: `Not saved: could not read ${file} (${read.error}).` }, 409);
      const edit = setHeadlessRow(read.kind === "file" ? read.file : null, row, chord);
      if (!edit.ok) return c.json({ error: edit.error }, 409);
      if (!edit.next) return c.json(view(file, read));
      await writeKeybindings(file, edit.next);
      return c.json(view(file, { kind: "file", file: edit.next }));
    });
    queue = work.catch(() => undefined);
    return work;
  });
}
