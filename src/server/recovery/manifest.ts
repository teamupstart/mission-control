import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { nativePlanFiles } from "../plans/native.ts";

/**
 * Entry manifests for restore workspaces and promoted checkouts, and removal bound to them.
 *
 * A manifest has one line per entry under a root (ignored files and `.git` included): kind, path,
 * inode, mode, size, modification time and change time. An added, removed, replaced or rewritten
 * entry changes it, so a match proves the directory still holds exactly what was recorded. The
 * change time is what catches a same-length rewrite whose modification time was put back
 * (`touch -r`, `cp -p`): the kernel sets it on every write and every time reset, and no program
 * can restore it.
 */

/** The manifest line for one entry, as `manifestLines` records it. */
export function entryLine(target: string, path: string): string {
  const s = lstatSync(target, { bigint: true });
  const kind = s.isDirectory() ? "d" : s.isFile() ? "f" : s.isSymbolicLink() ? "l" : "o";
  return `${kind}\0${path}\0${s.ino}\0${s.mode}\0${kind === "d" ? "" : s.size}\0${s.mtimeNs}\0${s.ctimeNs}\n`;
}

/** One line per entry under `root` (path, kind, inode, mode, size, times), or null when unreadable. */
export function manifestLines(root: string, skip?: string): string[] | null {
  const lines: string[] = [];
  const walk = (dir: string, rel: string): void => {
    for (const name of readdirSync(dir).sort()) {
      if (rel === "" && name === skip) continue;
      const path = join(dir, name);
      const line = entryLine(path, `${rel}${name}`);
      lines.push(line);
      if (line.startsWith("d\0")) walk(path, `${rel}${name}/`);
    }
  };
  try { walk(root, ""); return lines; } catch { return null; }
}

export function digestLines(lines: string[]): string {
  return createHash("sha256").update(lines.join("")).digest("hex");
}

export function contentManifest(root: string, skip?: string): string | null {
  const lines = manifestLines(root, skip);
  return lines === null ? null : digestLines(lines);
}

export const linePath = (line: string) => line.split("\0")[1]!;

export type EntryKind = "d" | "f" | "l" | "o";

/** Each recorded entry's path and kind: directory, file, symbolic link or other. */
export function manifestEntries(lines: string[]): { path: string; kind: EntryKind }[] {
  return lines.map(line => ({ path: linePath(line), kind: line.slice(0, 1) as EntryKind }));
}

/** The lines under top-level entry `name`, relative to it: what `manifestLines(join(root, name))` reads. */
export function linesUnder(lines: string[], name: string): string[] {
  return lines.filter(line => linePath(line).startsWith(`${name}/`))
    .map(line => { const [kind, path, ...rest] = line.split("\0"); return [kind, path!.slice(name.length + 1), ...rest].join("\0"); });
}

/** The lines outside top-level entry `name`: what `manifestLines(root, name)` reads. */
export function linesWithout(lines: string[], name: string): string[] {
  return lines.filter(line => { const path = linePath(line); return path !== name && !path.startsWith(`${name}/`); });
}

/**
 * Whether two lines describe the same entry. A directory matches on kind, path, inode and mode
 * (removing its entries changes its times). Anything else matches exactly, or, once it has been
 * renamed (which sets its change time), on everything but the change time.
 */
function sameEntry(now: string, recorded: string, renamed: boolean): boolean {
  const fields = recorded.startsWith("d\0") ? 4 : renamed ? 6 : 7;
  return now.split("\0").slice(0, fields).join("\0") === recorded.split("\0").slice(0, fields).join("\0");
}

/** True while `path` names the directory held open at `fd`. */
export function heldAt(fd: number, path: string): boolean {
  try {
    const held = fstatSync(fd, { bigint: true });
    const named = lstatSync(path, { bigint: true });
    return named.isDirectory() && held.dev === named.dev && held.ino === named.ino;
  } catch { return false; }
}

/** The directory at `path`, opened without following a final link, while `path` still names it. Null otherwise. */
export function holdDirectory(path: string): number | null {
  let fd: number;
  try { fd = openSync(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW); } catch { return null; }
  if (heldAt(fd, path)) return fd;
  closeSync(fd);
  return null;
}

/** `dev:ino` of the directory held at `fd`, in the form `identity` journals for a directory. */
export function heldIdentity(fd: number): string | null {
  try { const s = fstatSync(fd); return s.isDirectory() ? `${s.dev}:${s.ino}` : null; } catch { return null; }
}

/** The directory `name` in the directory held at `parent`, opened without following a link, or null. */
export function holdDirectoryAt(parent: number, name: string): number | null {
  try { return nativePlanFiles().openPlanDirectory(parent, Buffer.from(name)); } catch { return null; }
}

/** `dev:ino` of the directory `name` in the directory held at `parent`, or null when it is not one. */
export function directoryIdentityAt(parent: number, name: string): string | null {
  const fd = holdDirectoryAt(parent, name);
  if (fd === null) return null;
  try { return heldIdentity(fd); } finally { closeSync(fd); }
}

/**
 * Create the empty directory `name` in the directory held at `parent`, exclusively: it is made
 * under a random private name, proven empty there, and renamed to `name` without replacing
 * anything, so whatever already holds `name` is kept. Returns the new directory's identity while
 * `name` still names it, null otherwise.
 */
export function createDirectoryAt(parent: number, name: string): string | null {
  const native = nativePlanFiles();
  const making = `.mission-control-creating-${randomUUID()}`;
  try { native.makePlanDirectory(parent, making); } catch { return null; }
  const created = directoryIdentityAt(parent, making);
  if (!created || !emptyDirectoryAt(parent, making)) return null;
  try { native.renamePlanEntry(parent, making, name, false); } catch {
    removeEmptyDirectory(parent, making, created);
    return null;
  }
  return directoryIdentityAt(parent, name) === created ? created : null;
}

/** True when the directory `name` in the directory held at `parent` is empty. */
export function emptyDirectoryAt(parent: number, name: string): boolean {
  const native = nativePlanFiles();
  let fd: number;
  try { fd = native.openPlanDirectory(parent, Buffer.from(name)); } catch { return false; }
  try { return native.readPlanDirectory(fd).length === 0; } catch { return false; } finally { closeSync(fd); }
}

/**
 * True when `lines` record the top-level entry `name` as the directory journaled as `identity`
 * (`dev:ino`, as `identity` and `heldIdentity` give it), and, with `empty`, nothing under it.
 * Every ownership decision about a named directory in a manifest goes through here.
 */
export function recordsDirectory(lines: string[], name: string, identity: string | null, { empty = false } = {}): boolean {
  const line = lines.find(candidate => linePath(candidate) === name);
  if (!identity || !line?.startsWith("d\0") || identity.split(":").at(-1) !== line.split("\0")[2]) return false;
  return !empty || !lines.some(candidate => linePath(candidate).startsWith(`${name}/`));
}

/**
 * Remove the empty directory `name` from the directory held at `parent` only while it is the
 * directory journaled as `identity`. Like `removeEntry`, it is checked where it is, moved to a
 * random private name in the same held directory, checked again there and only then removed, so a
 * directory that replaced it in between, or one that gained an entry, is given its name back.
 */
export function removeEmptyDirectory(parent: number, name: string, identity: string, onChecked: () => void = () => {}): boolean {
  const native = nativePlanFiles();
  if (directoryIdentityAt(parent, name) !== identity) return false;
  onChecked();
  const aside = `.mission-control-removing-${randomUUID()}`;
  try { native.renamePlanEntry(parent, name, aside, false); } catch { return false; }
  if (directoryIdentityAt(parent, aside) === identity) {
    try { native.unlinkPlanEntry(parent, aside, true); return true; } catch { /* it gained an entry */ }
  }
  try { native.renamePlanEntry(parent, aside, name, false); } catch { /* kept under its private name */ }
  return false;
}

/**
 * Remove one proven entry from the directory held at `parent` (named `dir`). It is checked where it
 * is, then moved in one rename to a random private name in the same held directory, checked again
 * there (nothing else knows that name, so nothing can replace it in between), and only then
 * unlinked. A replacement that won the rename, or a directory that gained an entry, is given its
 * name back; if that name was taken meanwhile it stays under the private name. Nothing that fails
 * a check is ever unlinked.
 */
function removeEntry(parent: number, dir: string, name: string, line: string, onEntry: (path: string) => void): boolean {
  const native = nativePlanFiles();
  const path = linePath(line);
  // The content proof: read between two checks of every recorded field, change time included, so
  // it is the content of the proven entry. The rename sets the change time, so after it only the
  // other fields can be compared; the content read again must still equal the proof, so a same-size
  // rewrite whose modification time was put back in between is caught.
  let proof: string | null;
  try {
    if (!heldAt(parent, dir) || !sameEntry(entryLine(join(dir, name), path), line, false)) return false;
    proof = contentOf(join(dir, name), line);
    if (proof === null || !sameEntry(entryLine(join(dir, name), path), line, false)) return false;
  } catch { return false; }
  onEntry(path);
  const aside = `.mission-control-removing-${randomUUID()}`;
  try { native.renamePlanEntry(parent, name, aside, false); } catch { return false; }
  let moved: string | null = null;
  try { if (heldAt(parent, dir)) moved = entryLine(join(dir, aside), path); } catch { /* not provable */ }
  if (moved !== null && sameEntry(moved, line, true) && contentOf(join(dir, aside), line) === proof) {
    try { native.unlinkPlanEntry(parent, aside, line.startsWith("d\0")); return true; } catch { /* a directory that gained an entry */ }
  }
  try { native.renamePlanEntry(parent, aside, name, false); } catch { /* kept under its private name */ }
  return false;
}

/** A digest of a file's bytes or a link's target; empty for a directory. Null when unreadable. */
function contentOf(target: string, line: string): string | null {
  try {
    if (line.startsWith("f\0")) return createHash("sha256").update(readFileSync(target)).digest("hex");
    if (line.startsWith("l\0")) return createHash("sha256").update(readlinkSync(target, { encoding: "buffer" })).digest("hex");
    return "";
  } catch { return null; }
}

/**
 * Remove exactly the entries `lines` recorded under `root`, deepest first, then `root` itself.
 * Each entry is removed from its own directory held open, and each held directory is the recorded
 * one (same inode), so a path swapped for a link never redirects a removal. A file or link goes
 * only while every recorded field still matches (inode, mode, size, modification and change time),
 * so one rewritten in place after the proof stays; a directory goes only while it is the same
 * inode and empty. The first mismatch stops the removal. `root` itself must be the directory
 * journaled as `rootIdentity` (`dev:ino`) when it is opened and when it is removed. True when the
 * proven root is gone.
 */
export function removeListed(root: string, lines: string[], rootIdentity: string, onEntry: (path: string) => void = () => {}): boolean {
  const native = nativePlanFiles();
  const top = holdDirectory(root);
  if (top === null) return !existsSync(root);
  // The root is the directory whose ownership was proven, never one that took its path since.
  if (heldIdentity(top) !== rootIdentity) { closeSync(top); return false; }
  const recorded = new Map(lines.map(line => [linePath(line), line]));
  const held = new Map<string, number>([["", top]]);
  // The directory at `rel`, opened from its held parent, and only while it is the recorded one.
  const open = (rel: string): number | null => {
    if (held.has(rel)) return held.get(rel)!;
    const at = rel.lastIndexOf("/");
    const parent = open(at < 0 ? "" : rel.slice(0, at));
    const line = recorded.get(rel);
    if (parent === null || !line?.startsWith("d\0")) return null;
    let fd: number;
    try { fd = native.openPlanDirectory(parent, Buffer.from(basename(rel))); } catch { return null; }
    const s = fstatSync(fd, { bigint: true });
    if (String(s.ino) !== line.split("\0")[2] || String(s.mode) !== line.split("\0")[3]) { closeSync(fd); return null; }
    held.set(rel, fd);
    return fd;
  };
  try {
    for (const line of [...lines].reverse()) {
      const path = linePath(line);
      const at = path.lastIndexOf("/");
      const rel = at < 0 ? "" : path.slice(0, at);
      const parent = open(rel);
      if (parent === null || !removeEntry(parent, join(root, rel), basename(path), line, onEntry)) return false;
    }
    const up = holdDirectory(dirname(root));
    if (up === null) return false;
    try { return removeEmptyDirectory(up, basename(root), rootIdentity); } finally { closeSync(up); }
  } finally { for (const fd of held.values()) closeSync(fd); }
}

/**
 * The entries still under `root` when everything there was already in `before`, unchanged: a
 * removal that stopped part way left only entries it was proven to own. A directory it emptied
 * has new times, so a directory matches on path, inode and mode; every other entry must match
 * exactly. Null when an entry was created meanwhile, rewritten or replaced (not explained by the
 * removal), or when `root` cannot be read. The caller journals this same read, never a later one.
 */
export function onlyRemovedFrom(root: string, before: string[]): string[] | null {
  const after = manifestLines(root);
  if (after === null) return null;
  const known = new Set(before);
  const directories = new Set(before.filter(line => line.startsWith("d\0")).map(line => line.split("\0").slice(0, 4).join("\0")));
  return after.every(line => line.startsWith("d\0") ? directories.has(line.split("\0").slice(0, 4).join("\0")) : known.has(line)) ? after : null;
}
