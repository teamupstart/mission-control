// Where clones are in flight, written down before each one starts. A clone's hidden folder
// (`.<name>.mission-clone-<id>`) can sit in any folder a caller was allowed to name, not only the
// saved clone folder, so a daemon that dies mid-clone needs to remember which folders to look in
// when it starts again: otherwise the partial checkout stays there for good. The journal holds
// hidden-folder paths only, never repository names, and an entry leaves it as soon as its folder
// has been renamed into place or removed. A clone whose entry cannot be saved is never started:
// recovery for its folder could not be guaranteed.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { STATE_DIR } from "../config.ts";

/** More than any daemon holds at once; the journal never grows past it. */
const MAX_ENTRIES = 200;

function journalPath(): string {
  return join(STATE_DIR, "repo-clone-journal.json");
}

function read(): string[] {
  try {
    const parsed: unknown = JSON.parse(readFileSync(journalPath(), "utf8"));
    const hidden = parsed && typeof parsed === "object" ? (parsed as { hidden?: unknown }).hidden : undefined;
    return Array.isArray(hidden) ? hidden.filter((entry): entry is string => typeof entry === "string") : [];
  } catch {
    return [];
  }
}

/** Whether the journal now holds exactly `hidden`; a failure is logged, and the caller decides what it costs. */
function write(hidden: readonly string[]): boolean {
  const path = journalPath();
  try {
    mkdirSync(dirname(path), { recursive: true });
    const temporary = `${path}.${process.pid}.tmp`;
    writeFileSync(temporary, JSON.stringify({ hidden: hidden.slice(-MAX_ENTRIES) }), { mode: 0o600 });
    renameSync(temporary, path);
    return true;
  } catch (error) {
    console.warn(`[repo-clone] could not update the in-flight clone journal: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  }
}

/**
 * Write down a hidden clone folder before anything is cloned into it. False when the entry could
 * not be saved, in which case the clone must not start: nothing would remember to clean it up.
 */
export function recordHiddenClone(hidden: string): boolean {
  const held = read();
  return held.includes(hidden) || write([...held, hidden]);
}

/** Take a hidden clone folder off the journal, once it is renamed into place or gone. */
export function forgetHiddenClone(hidden: string): void {
  const held = read();
  if (held.includes(hidden)) write(held.filter((entry) => entry !== hidden));
}

/** The hidden folders a previous run left written down. */
export function journaledHiddenClones(): string[] {
  return read();
}

/** After a startup sweep: keep only the entries whose folder is still on disk, so a failed removal is retried next start. */
export function settleJournal(): void {
  const held = read();
  const remaining = held.filter((entry) => existsSync(entry));
  if (remaining.length !== held.length) write(remaining);
}
