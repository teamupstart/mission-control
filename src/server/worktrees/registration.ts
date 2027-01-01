import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { matchesRecordedDevice } from "../util/recorded-device.ts";

// Linked checkout and private Git directory point at each other. Paths and HEAD alone
// can match a newly registered checkout; include the physical identities on both sides.
function pointer(path: string): string {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size === 0 || stat.size > 4096) throw new Error("invalid Git worktree pointer");
    const bytes = Buffer.alloc(stat.size + 1);
    if (readSync(fd, bytes, 0, bytes.length, 0) !== stat.size) throw new Error("Git worktree pointer changed");
    return bytes.toString("utf8", 0, stat.size).replace(/\r?\n$/, "");
  } finally {
    closeSync(fd);
  }
}

export function checkoutRegistration(path: string, commonDirectory: string): string | null {
  try {
    const dotGit = join(path, ".git");
    const target = pointer(dotGit);
    if (!target.startsWith("gitdir: ") || realpathSync(path) !== path) return null;
    const admin = resolve(path, target.slice("gitdir: ".length));
    if (dirname(admin) !== join(commonDirectory, "worktrees") || realpathSync(admin) !== admin ||
        resolve(admin, pointer(join(admin, "gitdir"))) !== dotGit ||
        resolve(admin, pointer(join(admin, "commondir"))) !== commonDirectory ||
        lstatSync(join(admin, "locked"), { throwIfNoEntry: false })) return null;
    const identities = [path, dotGit, admin, join(admin, "gitdir")].map(entry => {
      const stat = lstatSync(entry, { bigint: true });
      return [String(stat.dev), String(stat.ino), String(stat.birthtimeNs), stat.isFile() ? String(stat.ctimeNs) : null];
    });
    return JSON.stringify([admin, identities]);
  } catch {
    return null;
  }
}

type Identity = [device: string, inode: string, born: string, changed: string | null];

/** The device number is the one recorded fact a restart can change (`matchesRecordedDevice`). */
function sameEntry(path: string, [device, ...recorded]: Identity, [now, ...current]: Identity): boolean {
  return JSON.stringify(recorded) === JSON.stringify(current) && matchesRecordedDevice(device, path, now);
}

/** Whether a registration recorded when a slot was leased still names the checkout at `path`. */
export function sameRegistration(path: string, recorded: string, current: string): boolean {
  if (recorded === current) return true;
  try {
    const [admin, before] = JSON.parse(recorded) as [string, Identity[]];
    const [adminNow, after] = JSON.parse(current) as [string, Identity[]];
    const entries = [path, join(path, ".git"), adminNow, join(adminNow, "gitdir")];
    return admin === adminNow && before.length === entries.length && after.length === entries.length &&
      entries.every((entry, index) => sameEntry(entry, before[index]!, after[index]!));
  } catch {
    return false;
  }
}

/** For a checkout Git can no longer name: whether the directory at `path` is still the one the
 * slot was leased with. */
export function sameCheckoutDirectory(path: string, recorded: string): boolean {
  try {
    const [, [directory]] = JSON.parse(recorded) as [string, Identity[]];
    const stat = lstatSync(path, { bigint: true });
    return sameEntry(path, directory!, [String(stat.dev), String(stat.ino), String(stat.birthtimeNs), null]);
  } catch {
    return false;
  }
}

/** A directory's durable identity. It leaves out the device number, which a restart can change.
 * The prefix separates it from records written with the older device-bound form. */
export function directoryId(stat: { ino: bigint; birthtimeNs: bigint }): string {
  return "v2:" + createHash("sha256").update(JSON.stringify([String(stat.ino), String(stat.birthtimeNs)])).digest("hex");
}

/** `directoryId` of what is at `path` now, or null when nothing there can be read. */
export function folderIdentity(path: string): string | null {
  try {
    return directoryId(lstatSync(path, { bigint: true }));
  } catch {
    return null;
  }
}

/** Whether a stored identity predates `directoryId`, so it cannot be compared with a current one. */
export const isLegacyDirectoryId = (id: string): boolean => !id.startsWith("v2:");
