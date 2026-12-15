import { constants } from "node:fs";
import { chmod, copyFile, link, lstat, mkdir, mkdtemp, realpath, rename, unlink } from "node:fs/promises";
import { dirname, join, sep } from "node:path";
import { removeTree } from "../util/remove-tree.ts";
import { listIgnoredTopLevel } from "./lease-output.ts";
import { answered, isolatedGit } from "./orphaned-task-checkout.ts";

/**
 * Lease-owned slot state: native leases copy the main checkout's current Git-ignored env files.
 *
 * The copies are placed after the slot's last lease output is deleted and before the slot's
 * `before` listing, so a copy outside the prepared layer is lease output by the layer's own diff
 * rule: it never enters the layer. At or inside a layer path, a copy can replace a file that
 * a saved preservation rule does not cover. Return removes copied files before matching
 * preservation paths, including copies inside prepared directories.
 *
 * File contents are never read into the daemon and never logged; only relative paths are.
 */

/** A larger file is not an env file anyone means to copy. */
export const ENV_FILE_LIMIT_BYTES = 1024 * 1024;
const REASON_LIMIT = 256;

export interface EnvProvisionFailure {
  /** Repository-relative path of the file that was not copied. */
  path: string;
  /** Why, without the file's contents. */
  reason: string;
}

export interface EnvProvisionResult {
  /** Repository-relative paths copied into the slot, sorted. */
  copied: string[];
  /** Files that should have been copied but could not be. A failure never fails the lease. */
  failed: EnvProvisionFailure[];
}

export interface EnvProvisionOptions {
  /** Prepared layer paths in which an existing env file is eligible for replacement. */
  layer?: readonly string[];
  /** Paths matched by saved preservation rules. Existing files at or inside them stay in place. */
  preservedPaths?: readonly string[];
  /** The main checkout's env files, already listed by `mainCheckoutEnvFiles`. */
  candidates?: readonly string[];
  /** Record the completed copies and the next destination before publishing it. */
  beforeCopy?: (paths: readonly string[]) => void;
}

/** `.env` or `.env.<anything>`, matched on the basename at any depth. */
export function isEnvFileName(name: string): boolean {
  return name === ".env" || name.startsWith(".env.");
}

/** A persisted env copy can only name an env file inside the checkout. */
export function isLeaseEnvPath(path: string): boolean {
  const parts = path.split("/");
  return !path.includes("\0") && parts.every(part => part && part !== "." && part !== "..") &&
    isEnvFileName(parts.at(-1)!);
}

function bounded(value: string): string {
  return value.length <= REASON_LIMIT ? value : `${value.slice(0, REASON_LIMIT - 1)}…`;
}

function message(error: unknown): string {
  // Node's fs errors name the syscall and path, never what a file holds.
  return bounded(error instanceof Error ? error.message : String(error));
}

function within(child: string, parent: string): boolean {
  return child === parent || child.startsWith(`${parent}/`);
}

async function lstatOrNull(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException | null)?.code === "ENOENT") return null;
    throw error;
  }
}

/** A working tree, not a bare repository and not a missing path. */
async function workingTree(path: string): Promise<boolean> {
  const info = await lstatOrNull(path).catch(() => null);
  if (!info?.isDirectory()) return false;
  const result = await isolatedGit(["rev-parse", "--is-bare-repository", "--is-inside-work-tree"], path);
  return answered(result) && result.stdout.trim() === "false\ntrue";
}

/**
 * The main checkout's Git-ignored env files, repository-relative and sorted: none when it is
 * a bare repository or not a directory. Throws when Git did not answer.
 */
export async function mainCheckoutEnvFiles(mainCheckout: string): Promise<string[]> {
  return (await workingTree(mainCheckout)) ? ignoredEnvFiles(mainCheckout) : [];
}

/**
 * The main checkout's ignored env files. Git collapses an ignored directory into one entry, so
 * this never descends into `node_modules` or any other ignored tree.
 */
async function ignoredEnvFiles(mainCheckout: string): Promise<string[]> {
  const result = await isolatedGit(["ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"], mainCheckout);
  if (!answered(result) || result.stderr) {
    throw new Error(`git ls-files could not list the main checkout's ignored files: ${result.stderr.slice(0, 256)}`);
  }
  return result.stdout.split("\0")
    .filter((entry) => !entry.includes("�") && isLeaseEnvPath(entry))
    .sort();
}

/**
 * Whether the slot's own ignore rules ignore `path`. A path the slot's commit tracks, or no
 * longer ignores, is not: a copy there would make the slot dirty, and the grant's cleanliness
 * proof would quarantine it. The exit status is the answer, so nothing is parsed back out of
 * Git's quoted output. Throws when Git cannot say, for example beyond a symbolic link.
 */
async function slotIgnores(slot: string, path: string): Promise<boolean> {
  // `./` keeps a name that starts with `:` from being read as pathspec magic.
  const result = await isolatedGit(["check-ignore", "-q", "--", `./${path}`], slot);
  if (answered(result)) return true;
  if (result.code === 1 && !result.stderr && !result.outcomeUnknown && !result.overflowed) return false;
  throw new Error(`git check-ignore could not read the slot's ignore rules: ${result.stderr.trim().slice(0, 256)}`);
}

/**
 * The source file to copy, or null when it is not one: anything but a regular file, a file over
 * 1 MiB, or one that resolves outside the main checkout. Git lists nothing through a symbolic
 * link, but a parent can change after the listing.
 */
async function copyableSource(mainCheckout: string, mainReal: string, relative: string) {
  const info = await lstatOrNull(join(mainCheckout, relative));
  if (!info || !info.isFile() || info.size > ENV_FILE_LIMIT_BYTES) return null;
  const resolved = await realpath(join(mainCheckout, relative));
  return resolved.startsWith(mainReal + sep) ? info : null;
}

/** Look for legacy env files without treating dependency examples as lease configuration. */
export async function hasUnrecordedEnvFiles(slot: string, mainCheckout: string): Promise<boolean> {
  const result = await isolatedGit(["ls-files", "--others", "-z", "--", ":(glob)**/.env", ":(glob)**/.env.*"], slot);
  if (!answered(result) || result.stderr || result.stdout.includes("�") ||
      (result.stdout && !result.stdout.endsWith("\0"))) {
    throw new Error("Git could not verify the slot's untracked env files");
  }
  const paths = result.stdout.split("\0").filter(Boolean);
  if (paths.length === 0) return false;
  if (paths.some(path => !path.endsWith("/.env.example"))) return true;
  // A path the older producer could have copied needs review even inside an ignored directory.
  const candidates = new Set(await mainCheckoutEnvFiles(mainCheckout));
  if (paths.some(path => candidates.has(path))) return true;

  // Git can collapse a directory whose files are all ignored even if the directory itself
  // is not ignored. Check the enclosing directory once, so an ordinary project directory's
  // env example still needs review and a whole dependency tree needs only one Git check.
  const ignored = new Set(await listIgnoredTopLevel(slot));
  const verifiedDirectories = new Set<string>();
  for (const path of paths) {
    let directory = dirname(path);
    while (directory !== "." && !ignored.has(directory)) directory = dirname(directory);
    if (!verifiedDirectories.has(directory)) {
      if (directory === "." || !(await slotIgnores(slot, `${directory}/`))) return true;
      verifiedDirectories.add(directory);
    }
  }
  return false;
}

/**
 * The first directory a copy to `relative` would have to create that the slot ignores whole, or
 * null. Git lists such a directory as one new ignored entry, so it would appear in the lease's
 * `before` listing and hide anything setup or the claim later installs inside it from the
 * prepared layer. One created inside a directory the slot already ignores, such as a layer
 * directory, adds no entry and is allowed.
 */
async function ignoredNewDirectory(slot: string, relative: string): Promise<string | null> {
  const segments = relative.split("/").slice(0, -1);
  for (let depth = 1; depth <= segments.length; depth++) {
    const directory = segments.slice(0, depth).join("/");
    if (await lstatOrNull(join(slot, directory))) continue;
    if (!(await slotIgnores(slot, `${directory}/`))) return null;
    const parent = segments.slice(0, depth - 1).join("/");
    return parent && (await slotIgnores(slot, `${parent}/`)) ? null : directory;
  }
  return null;
}

/**
 * Make the slot directory that will hold `relative`. Every parent that already exists must be a
 * real directory that resolves inside the slot; a missing one is created, one level at a time.
 */
async function slotParent(slot: string, slotReal: string, relative: string, device: number): Promise<void> {
  const segments = relative.split("/").slice(0, -1);
  for (let depth = 1; depth <= segments.length; depth++) {
    const parent = join(slot, ...segments.slice(0, depth));
    const info = await lstatOrNull(parent);
    if (!info) {
      await mkdir(parent);
      continue;
    }
    if (info.isSymbolicLink() || !info.isDirectory()) {
      throw new Error(`${segments.slice(0, depth).join("/")} in the slot is not a real directory`);
    }
    if (info.dev !== device) throw new Error("another volume is mounted on the path to the env file");
    const resolved = await realpath(parent);
    if (resolved !== slotReal && !resolved.startsWith(slotReal + sep)) {
      throw new Error(`${segments.slice(0, depth).join("/")} in the slot resolves outside the slot`);
    }
  }
}

/**
 * Copy the main checkout's Git-ignored env files into `slot` at the same relative paths.
 *
 * - A main checkout that is a bare repository, or not a directory, provides none.
 * - Selected: ignored files whose basename is `.env` or starts with `.env.`, at any depth,
 *   never inside an ignored directory.
 * - Skipped: a symbolic link or anything else that is not a regular file, a file over 1 MiB,
 *   one the slot's commit does not ignore, and an existing destination outside the prepared layer
 *   or covered by a preservation rule.
 * - Staged privately with the source's mode, then published atomically on the slot's volume.
 *
 * Individual copy failures are reported and skipped. An unremovable staging directory fails the
 * reservation, so the slot cannot be leased with partial copies inside it.
 */
export async function provisionEnvFiles(mainCheckout: string, slot: string, options: EnvProvisionOptions = {}): Promise<EnvProvisionResult> {
  const layer = options.layer ?? [];
  const preservedPaths = options.preservedPaths ?? [];
  const copied: string[] = [];
  const failed: EnvProvisionFailure[] = [];
  let candidates: string[];
  let slotReal: string;
  let mainReal: string;
  let device: number;
  try {
    candidates = options.candidates ? [...options.candidates] : await mainCheckoutEnvFiles(mainCheckout);
    if (!candidates.length) return { copied, failed };
    mainReal = await realpath(mainCheckout);
    slotReal = await realpath(slot);
    const slotInfo = await lstat(slot);
    if (!slotInfo.isDirectory()) throw new Error("the slot is not a real directory");
    device = slotInfo.dev;
  } catch (error) {
    return { copied, failed: [{ path: ".", reason: message(error) }] };
  }
  let staging: string | undefined;
  try {
    for (const [index, relative] of candidates.entries()) {
      const source = join(mainCheckout, relative);
      const destination = join(slot, relative);
      try {
        const info = await copyableSource(mainCheckout, mainReal, relative);
        if (!info || !(await slotIgnores(slot, relative))) continue;
        const hidden = await ignoredNewDirectory(slot, relative);
        if (hidden) {
          failed.push({ path: relative, reason: `copying it would create ${hidden}/, which the slot ignores whole, so setup and claim output inside it could not be told apart from the copy` });
          continue;
        }
        await slotParent(slot, slotReal, relative, device);
        const present = await lstatOrNull(destination);
        if (present?.isDirectory() || (present && (preservedPaths.some((path) => within(relative, path)) ||
            !layer.some((path) => within(relative, path))))) continue;
        if (present && present.dev !== device) throw new Error("another volume is mounted at the env file");

        staging ??= await mkdtemp(join(slot, ".mission-env-copy-"));
        const staged = join(staging, String(index));
        await copyFile(source, staged, constants.COPYFILE_EXCL);
        await chmod(staged, info.mode & 0o7777);
        options.beforeCopy?.([...copied, relative]);
        if (present) await rename(staged, destination);
        else await link(staged, destination);
        copied.push(relative);
      } catch (error) {
        failed.push({ path: relative, reason: message(error) });
      }
    }
  } finally {
    if (staging) await removeTree(staging);
  }
  return { copied, failed };
}

/**
 * Find the untracked copies that remain in the slot and, in delete mode, remove them. `paths`
 * are the copies this lease recorded. Checked-in files and directories are left in place.
 * Each parent must be a real directory inside the slot. Symbolic links are never followed.
 */
export async function cleanupEnvCopies(slot: string, paths: readonly string[], mode: "delete" | "observe"): Promise<{
  copies: string[];
  failed: EnvProvisionFailure[];
}> {
  const copies: string[] = [];
  const failed: EnvProvisionFailure[] = [];
  if (!paths.length) return { copies, failed };
  let slotReal: string;
  let device: number;
  try {
    slotReal = await realpath(slot);
    const info = await lstat(slot);
    if (!info.isDirectory()) throw new Error("the slot is not a real directory");
    device = info.dev;
  } catch (error) {
    return { copies, failed: [{ path: ".", reason: message(error) }] };
  }
  for (const relative of [...new Set(paths)].sort()) {
    try {
      const segments = relative.split("/");
      let reachable = true;
      for (let depth = 1; depth < segments.length; depth++) {
        const parent = join(slot, ...segments.slice(0, depth));
        const info = await lstatOrNull(parent);
        if (!info) {
          reachable = false;
          break;
        }
        if (info.isSymbolicLink() || !info.isDirectory()) throw new Error(`${segments.slice(0, depth).join("/")} in the slot is not a real directory`);
        if (info.dev !== device) throw new Error("another volume is mounted on the path to the env file");
        const resolved = await realpath(parent);
        if (resolved !== slotReal && !resolved.startsWith(slotReal + sep)) {
          throw new Error(`${segments.slice(0, depth).join("/")} in the slot resolves outside the slot`);
        }
      }
      if (!reachable) continue;
      const info = await lstatOrNull(join(slot, relative));
      if (!info || info.isDirectory()) continue;
      // The reset can change the path's ignore rule. Only a still-untracked destination can
      // be a copy, even if Git no longer ignores it.
      const untracked = await isolatedGit(["ls-files", "--others", "-z", "--", `:(literal)${relative}`], slot);
      if (!answered(untracked) || untracked.stderr || (untracked.stdout && untracked.stdout !== `${relative}\0`)) {
        throw new Error("Git could not verify that the env copy path is untracked");
      }
      if (!untracked.stdout) continue;
      if (info.dev !== device) throw new Error("another volume is mounted at the env file");
      if (mode === "delete") await unlink(join(slot, relative));
      copies.push(relative);
    } catch (error) {
      failed.push({ path: relative, reason: message(error) });
    }
  }
  return { copies, failed };
}
