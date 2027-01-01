import { createHash, randomBytes } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { lstat, mkdir, open, readdir, realpath, rename, rm } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import {
  PLUGIN_MANIFEST_FILE, PLUGIN_MANIFEST_MAX_BYTES, readManifest, type ManifestReading,
} from "@shared/plugin-api/v1/manifest.ts";

/**
 * Reading a plugin's folder and keeping an exact copy of it. Nothing in the folder is run, and
 * nothing is written to it.
 */

export interface PluginFileLimits {
  files: number;
  fileBytes: number;
  totalBytes: number;
}
export const PLUGIN_FILE_LIMITS: PluginFileLimits = { files: 2_000, fileBytes: 5 * 1024 * 1024, totalBytes: 25 * 1024 * 1024 };
/** Folders inside folders. A plugin is a few levels deep; this only bounds the walk. */
const MAX_DEPTH = 32;

/** One regular file, by its path from the plugin's folder with `/` between parts. */
export interface PluginFile {
  path: string;
  size: number;
  sha256: string;
}

/** One exact set of files, wherever they were read from. */
export interface PluginFiles {
  fingerprint: string;
  files: PluginFile[];
  bytes: number;
  /** `plugin.json`, exactly as written. */
  manifestText: string;
  reading: ManifestReading;
  /** Read each file once more, for the copy. Refuses when they are no longer the same files. */
  again: () => Promise<(file: PluginFile) => Promise<Buffer>>;
}

export interface PluginFolder extends PluginFiles {
  /** The folder's real path, with every link in it resolved. */
  root: string;
}

/** A plugin that cannot be read or copied. Each problem is a sentence for the operator. */
export class PluginFilesError extends Error {
  constructor(readonly problems: string[]) {
    super(problems.join(" "));
    this.name = "PluginFilesError";
  }
}
const refuse: (problem: string) => never = (problem) => { throw new PluginFilesError([problem]); };
const megabytes = (bytes: number): string => `${bytes / (1024 * 1024)} MB`;
const errorCode = (error: unknown): string | undefined => (error as NodeJS.ErrnoException | null)?.code;

const isMissing = (error: unknown): boolean => errorCode(error) === "ENOENT" || errorCode(error) === "ENOTDIR";

/** A refusal as it is, and any other failure to read `root` as one. */
const refuseUnreadable = (root: string, error: unknown): never => {
  if (error instanceof PluginFilesError) throw error;
  return refuse(`Mission Control cannot read ${root}${errorCode(error) ? ` (${errorCode(error)})` : ""}.`);
};

const isLeftOut = (path: string, name: string): boolean => name === ".DS_Store" || path === ".git";
const refuseLink = (path: string): never => refuse(`"${path}" is a link. Plugins can only contain ordinary files.`);
const refuseSubmodule = (path: string): never => refuse(`"${path}" is another Git repository. Plugins cannot include submodules.`);

/** What the names and sizes of a plugin's files must be, whether they come from a folder or from Git. */
class FileRules {
  private readonly names = new Map<string, string>();
  private files = 0;
  private bytes = 0;

  constructor(private readonly limits: PluginFileLimits) {}

  /** One folder or file, by its path from the plugin's folder. */
  name(path: string): void {
    const name = path.slice(path.lastIndexOf("/") + 1);
    if (name === ".git") refuseSubmodule(path.slice(0, -"/.git".length));
    // A name that means different things to different file systems could stand for another file.
    if (name === "" || name === "." || name === ".." || /[\p{Cc}\\\uFFFD]/u.test(name)) {
      refuse(`"${path.replace(/\p{Cc}/gu, "?")}" has characters a plugin's file name cannot use.`);
    }
    const folded = path.normalize("NFC").toLowerCase();
    const twin = this.names.get(folded);
    if (twin !== undefined) refuse(`"${twin}" and "${path}" differ only in capital letters.`);
    this.names.set(folded, path);
  }

  file(path: string, size: number): void {
    if (++this.files > this.limits.files) refuse(`This folder has more than ${this.limits.files.toLocaleString("en-US")} files.`);
    if (size > this.limits.fileBytes) refuse(`"${path}" is larger than ${megabytes(this.limits.fileBytes)}.`);
    this.bytes += size;
    if (this.bytes > this.limits.totalBytes) refuse(`This folder is larger than ${megabytes(this.limits.totalBytes)}.`);
  }
}

interface FoundFile {
  path: string;
  stat: BigIntStats;
}

/**
 * Every file under `root`, without following a link. `.git` at the top and `.DS_Store` anywhere
 * are left out. Anything else that is not a regular file or a folder is refused, and so is a
 * second `.git` further down, which marks another repository's files.
 */
async function walk(root: string, limits: PluginFileLimits): Promise<FoundFile[]> {
  const found: FoundFile[] = [];
  const rules = new FileRules(limits);
  let folders = 0;
  const visit = async (folder: string, depth: number): Promise<void> => {
    if (depth > MAX_DEPTH || ++folders > limits.files) refuse("This folder has too many folders inside it.");
    const entries = await readdir(folder === "" ? root : join(root, folder));
    entries.sort();
    for (const name of entries) {
      const path = folder === "" ? name : `${folder}/${name}`;
      if (isLeftOut(path, name)) continue;
      rules.name(path);
      const stat = await lstat(join(root, path), { bigint: true });
      if (stat.isDirectory()) {
        await visit(path, depth + 1);
        continue;
      }
      if (stat.isSymbolicLink()) refuseLink(path);
      if (!stat.isFile()) refuse(`"${path}" is not an ordinary file.`);
      rules.file(path, Number(stat.size));
      found.push({ path, stat });
    }
  };
  await visit("", 0);
  return found;
}

const sameFile = (a: BigIntStats, b: BigIntStats): boolean =>
  a.dev === b.dev && a.ino === b.ino && a.size === b.size && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;

/**
 * Read one file found by `walk`, or say it changed. The open file must still be the one the walk
 * saw and still sit inside the folder, so a link swapped in after the walk is not followed.
 */
async function readFound(root: string, file: FoundFile): Promise<Buffer> {
  const changed = () => refuse(`"${file.path}" changed while Mission Control was reading it. Add the plugin again.`);
  const full = join(root, file.path);
  const handle = await open(full, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch((error: unknown) => {
    if (errorCode(error) === "ENOENT" || errorCode(error) === "ELOOP") return changed();
    throw error;
  });
  try {
    if (!sameFile(await handle.stat({ bigint: true }), file.stat) || await realpath(dirname(full)) !== dirname(full)) changed();
    const size = Number(file.stat.size);
    // One byte more than expected, so a file that grew is seen without reading all of it.
    const buffer = Buffer.alloc(size + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    if (length !== size || !sameFile(await handle.stat({ bigint: true }), file.stat)) changed();
    return buffer.subarray(0, size);
  } finally {
    await handle.close();
  }
}

const sha256 = (data: Buffer | string): string => createHash("sha256").update(data).digest("hex");
const byPath = (a: { path: string }, b: { path: string }): number => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path));

/**
 * The name of one exact set of files: SHA-256 over every path, size and content hash, in the
 * order of the paths' bytes. A path cannot contain the NUL that ends it, so no two sets of files
 * give the same input. The first line is part of the contract: a different way of counting must
 * use a different line, or an old approval could name new files.
 */
export function pluginFingerprint(files: readonly PluginFile[]): string {
  const hash = createHash("sha256").update("mission-control-plugin 1\n");
  for (const file of [...files].sort(byPath)) hash.update(`${file.path}\0${file.size}\0${file.sha256}\n`);
  return hash.digest("hex");
}

/** Name and check a set of files already read, in any order. */
function describeFiles(contents: readonly { path: string; data: Buffer }[], where: string): Omit<PluginFiles, "again"> {
  const files = contents.map(({ path, data }) => ({ path, size: data.length, sha256: sha256(data) })).sort(byPath);
  const manifest = contents.find((file) => file.path === PLUGIN_MANIFEST_FILE) ?? refuse(`There is no ${PLUGIN_MANIFEST_FILE} in ${where}.`);
  const manifestText = manifest.data.toString("utf8");
  return {
    fingerprint: pluginFingerprint(files),
    files,
    bytes: files.reduce((sum, file) => sum + file.size, 0),
    manifestText,
    reading: readManifest(manifestText, files.map((file) => file.path)),
  };
}

const isInside = (path: string, folder: string): boolean => {
  const from = relative(folder, path);
  return from === "" || (from !== ".." && !from.startsWith(`..${sep}`) && !isAbsolute(from));
};

/**
 * Read and check a plugin's folder without changing anything. Used by the daemon before it copies
 * a plugin and by `mctl plugin check`. Throws `PluginFilesError` when the folder itself cannot be
 * used; what is wrong with `plugin.json` is in `reading`.
 */
export async function inspectPluginFolder(
  path: string,
  options: { limits?: PluginFileLimits; avoid?: string } = {},
): Promise<PluginFolder> {
  const limits = options.limits ?? PLUGIN_FILE_LIMITS;
  if (!isAbsolute(path)) refuse("Enter the full path of the plugin's folder.");
  let root: string;
  try {
    root = await realpath(path);
    if (!(await lstat(root)).isDirectory()) return refuse(`${path} is not a folder.`);
  } catch (error) {
    if (error instanceof PluginFilesError) throw error;
    return refuse(isMissing(error)
      ? `There is no folder at ${path}.`
      : `Mission Control cannot read ${path}.`);
  }
  // Mission Control's own copies are not a place to install from, and would copy themselves.
  if (options.avoid) {
    const avoid = await realpath(options.avoid).catch(() => options.avoid!);
    if (isInside(root, avoid) || isInside(avoid, root)) refuse("This folder holds Mission Control's own plugin files. Add the plugin from its original folder.");
  }
  try {
    // Before the walk, so choosing a home folder by mistake says what is wrong straight away.
    const manifestStat = await lstat(join(root, PLUGIN_MANIFEST_FILE)).catch((error: unknown) => {
      if (errorCode(error) === "ENOENT") return refuse(`There is no ${PLUGIN_MANIFEST_FILE} in ${root}.`);
      throw error;
    });
    if (manifestStat.size > PLUGIN_MANIFEST_MAX_BYTES) refuse(`${PLUGIN_MANIFEST_FILE} is larger than ${PLUGIN_MANIFEST_MAX_BYTES / 1024} KB.`);
    const found = await walk(root, limits);
    const contents: { path: string; data: Buffer }[] = [];
    for (const file of found) contents.push({ path: file.path, data: await readFound(root, file) });
    return { root, ...describeFiles(contents, root), again: () => readFolderAgain(root, found.length) };
  } catch (error) {
    return refuseUnreadable(root, error);
  }
}

async function readFolderAgain(root: string, count: number): Promise<(file: PluginFile) => Promise<Buffer>> {
  const changed = () => refuse("The folder changed while Mission Control was copying it. Add the plugin again.");
  const found = new Map((await walk(root, PLUGIN_FILE_LIMITS)).map((file) => [file.path, file]));
  if (found.size !== count) changed();
  return (file) => readFound(root, found.get(file.path) ?? changed());
}

/** One file as Git lists it in a commit, and how to read it from Git's own storage. */
export interface GitPluginEntry {
  path: string;
  mode: string;
  size: number;
  read: () => Promise<Buffer>;
}

/** Reading many small files one process at a time would be slow, and all at once would be a storm. */
const GIT_READERS = 8;

/**
 * A plugin's files from one commit, held to the same rules as a folder. Every name and size is
 * checked before any content is read, and nothing is written to disk.
 */
export async function inspectGitFiles(
  entries: readonly GitPluginEntry[],
  where: string,
  limits: PluginFileLimits = PLUGIN_FILE_LIMITS,
): Promise<PluginFiles> {
  const rules = new FileRules(limits);
  const folders = new Set<string>();
  const wanted: GitPluginEntry[] = [];
  for (const entry of entries) {
    const parts = entry.path.split("/");
    if (isLeftOut(parts[0]!, parts.at(-1)!)) continue;
    if (parts.length - 1 > MAX_DEPTH) refuse("This folder has too many folders inside it.");
    for (let depth = 1; depth < parts.length; depth++) {
      const folder = parts.slice(0, depth).join("/");
      if (folders.has(folder)) continue;
      folders.add(folder);
      // The plugin's own folder counts too, as it does in `walk`, which reads the copy back.
      if (folders.size + 1 > limits.files) refuse("This folder has too many folders inside it.");
      rules.name(folder);
    }
    rules.name(entry.path);
    if (entry.mode === "160000") refuseSubmodule(entry.path);
    if (entry.mode === "120000") refuseLink(entry.path);
    if (!entry.mode.startsWith("100")) refuse(`"${entry.path}" is not an ordinary file.`);
    rules.file(entry.path, entry.size);
    wanted.push(entry);
  }
  const manifest = wanted.find((entry) => entry.path === PLUGIN_MANIFEST_FILE) ?? refuse(`There is no ${PLUGIN_MANIFEST_FILE} in ${where}.`);
  if (manifest.size > PLUGIN_MANIFEST_MAX_BYTES) refuse(`${PLUGIN_MANIFEST_FILE} is larger than ${PLUGIN_MANIFEST_MAX_BYTES / 1024} KB.`);
  const contents = new Map<string, Buffer>();
  const queue = [...wanted];
  await Promise.all(Array.from({ length: GIT_READERS }, async () => {
    for (let entry = queue.shift(); entry; entry = queue.shift()) contents.set(entry.path, await entry.read());
  }));
  const described = describeFiles([...contents].map(([path, data]) => ({ path, data })), where);
  return { ...described, again: async () => async (file) => contents.get(file.path)! };
}

/**
 * What a plugin's folder holds now, asked again and again while somebody edits it. Names, sizes
 * and times are compared first, and the files are read only when one of those differs.
 */
export class PluginFolderLook {
  private last: { found: FoundFile[]; folder: PluginFolder } | null = null;

  constructor(private readonly path: string, private readonly avoid?: string) {}

  /** Null when there is no folder there, such as a disk that is not connected. */
  async read(): Promise<PluginFolder | null> {
    const root = await realpath(this.path).catch((error: unknown) => isMissing(error) ? null : refuseUnreadable(this.path, error));
    if (!root) return null;
    let found: FoundFile[];
    try {
      if (!(await lstat(root)).isDirectory()) return null;
      // Listed before the files are read, so an edit made meanwhile shows as a difference next time.
      found = await walk(root, PLUGIN_FILE_LIMITS);
    } catch (error) {
      return refuseUnreadable(root, error);
    }
    const last = this.last;
    if (last && found.length === last.found.length
      && found.every((file, index) => file.path === last.found[index]!.path && sameFile(file.stat, last.found[index]!.stat))) return last.folder;
    const folder = await inspectPluginFolder(root, { avoid: this.avoid });
    this.last = { found, folder };
    return folder;
  }
}

/** Half-finished copies and replaced ones. Neither name is a fingerprint, so neither can run. */
const UNFINISHED = ".incoming-";
const REPLACED = ".replaced-";

/**
 * Keep an exact copy of a plugin's files as `<store>/<fingerprint>/` and return that path. The copy is
 * built beside its final place, read back and compared with the fingerprint, and only then given
 * its name, so a folder with that name is always complete. A copy already there is kept when it is
 * still exact and replaced when it is not.
 */
export async function keepPluginCopy(plugin: PluginFiles, store: string): Promise<string> {
  await mkdir(store, { recursive: true, mode: 0o700 });
  const target = join(store, plugin.fingerprint);
  const incoming = await uniqueFolder(store, UNFINISHED);
  try {
    const read = await plugin.again();
    for (const file of plugin.files) {
      const data = await read(file);
      if (data.length !== file.size || sha256(data) !== file.sha256) {
        refuse("The folder changed while Mission Control was copying it. Add the plugin again.");
      }
      const copy = join(incoming, file.path);
      await mkdir(dirname(copy), { recursive: true, mode: 0o700 });
      const handle = await open(copy, "wx", 0o400);
      try {
        await handle.writeFile(data);
        await handle.sync();
      } finally {
        await handle.close();
      }
    }
    if (!await new PluginCopyCheck(incoming, plugin.files).exact()) {
      refuse("Mission Control could not make an exact copy of this folder. Check the free disk space and add the plugin again.");
    }
    if (await new PluginCopyCheck(target, plugin.files).exact()) return target;
    const old = await uniqueFolder(store, REPLACED);
    try {
      await rename(target, join(old, "copy")).catch((error: unknown) => {
        if (errorCode(error) !== "ENOENT") throw error;
      });
      await rename(incoming, target);
    } finally {
      await rm(old, { recursive: true, force: true });
    }
    return target;
  } finally {
    await rm(incoming, { recursive: true, force: true });
  }
}

async function uniqueFolder(store: string, prefix: string): Promise<string> {
  const path = join(store, `${prefix}${randomBytes(8).toString("hex")}`);
  await mkdir(path, { mode: 0o700 });
  return path;
}

/** Delete every copy no version names, and what an interrupted copy left behind. */
export async function deleteOtherCopies(store: string, keep: ReadonlySet<string>): Promise<void> {
  const names = await readdir(store).catch((error: unknown) => {
    if (errorCode(error) === "ENOENT") return [];
    throw error;
  });
  for (const name of names) {
    // Only names this file makes. Anything else in the folder is not ours to delete.
    const ours = /^[0-9a-f]{64}$/.test(name) || name.startsWith(UNFINISHED) || name.startsWith(REPLACED);
    if (ours && !keep.has(name)) await rm(join(store, name), { recursive: true, force: true });
  }
}

/**
 * Whether a kept copy is still exactly the files it was made from. The first check reads every
 * file. Later ones look at every name and read again only a file whose size, times or inode
 * changed since it was last read.
 */
export class PluginCopyCheck {
  private readonly seen = new Map<string, BigIntStats>();

  constructor(private readonly dir: string, private readonly files: readonly PluginFile[]) {}

  async exact(): Promise<boolean> {
    try {
      // The state home may itself be reached through a link. The copy's own folder may not.
      if (!(await lstat(this.dir)).isDirectory()) return false;
      const root = await realpath(this.dir);
      const wanted = new Map(this.files.map((file) => [file.path, file]));
      const found = await walk(root, PLUGIN_FILE_LIMITS);
      if (found.length !== wanted.size) return false;
      for (const file of found) {
        const expected = wanted.get(file.path);
        if (!expected || file.stat.size !== BigInt(expected.size)) return false;
        const last = this.seen.get(file.path);
        if (last && sameFile(last, file.stat)) continue;
        this.seen.delete(file.path);
        if (sha256(await readFound(root, file)) !== expected.sha256) return false;
        this.seen.set(file.path, file.stat);
      }
      return true;
    } catch {
      // Missing, unreadable, a link, or changed while being read: none of those is the approved copy.
      return false;
    }
  }
}

/**
 * One file of a kept copy, or null when it is not byte for byte the file that was approved. Read
 * and compared on every use, so what is served is the approved content whatever happened to the
 * file since the last whole check.
 */
export async function readKeptFile(dir: string, file: PluginFile): Promise<Buffer | null> {
  const handle = await open(join(dir, file.path), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => null);
  if (!handle) return null;
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size !== file.size) return null;
    const data = await handle.readFile();
    return data.length === file.size && sha256(data) === file.sha256 ? data : null;
  } catch {
    return null;
  } finally {
    await handle.close();
  }
}
