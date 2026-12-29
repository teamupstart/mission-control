export type DirectoryStat = { dev: bigint; ino: bigint };
export type PersistedIdentity = { device: string | null | undefined; inode: string | null | undefined };

/**
 * Compare a live directory stat against a persisted device/inode pair.
 * Requires the live directory to stay on its parent's volume (`stat.dev === parentDev`)
 * and match the persistent inode. When `deviceChanged` is true (e.g. macOS APFS
 * reboot reassigning `st_dev`), callers must verify cryptographic or ownership
 * provenance before rebinding the persisted device.
 */
export function sameVolumeInode(
  stat: DirectoryStat,
  parentDev: bigint,
  recorded: PersistedIdentity,
): { matched: boolean; deviceChanged: boolean } {
  if (stat.dev !== parentDev || recorded.inode == null || String(stat.ino) !== recorded.inode) {
    return { matched: false, deviceChanged: false };
  }
  return { matched: true, deviceChanged: recorded.device !== String(stat.dev) };
}

export function formatDirectoryIdentity(stat: DirectoryStat): string {
  return `${stat.dev}:${stat.ino}`;
}

export function formatGuardKey(parts: readonly DirectoryStat[]): string {
  return parts.map(formatDirectoryIdentity).join("/");
}

function parseDeviceInodePair(value: string, separator: ":" | "."): { device: string; inode: string } | null {
  const sep = value.indexOf(separator);
  if (sep <= 0 || sep === value.length - 1 || value.indexOf(separator, sep + 1) !== -1) return null;
  const device = value.slice(0, sep);
  const inode = value.slice(sep + 1);
  if (!/^\d+$/.test(device) || !/^\d+$/.test(inode)) return null;
  return { device, inode };
}

export function parseGuardParts(guardKey: string): Array<{ device: string; inode: string }> | null {
  const rawParts = guardKey.split("/");
  if (!rawParts.length) return null;
  const parts: Array<{ device: string; inode: string }> = [];
  for (const part of rawParts) {
    const parsed = parseDeviceInodePair(part, ":");
    if (!parsed) return null;
    parts.push(parsed);
  }
  return parts;
}

export function parseRollbackSource(linkTarget: string): { digest: string; device: string; inode: string } | null {
  const slash = linkTarget.indexOf("/");
  if (slash <= 0 || linkTarget.indexOf("/", slash + 1) !== -1) return null;
  const parsed = parseDeviceInodePair(linkTarget.slice(slash + 1), ".");
  if (!parsed) return null;
  return { digest: linkTarget.slice(0, slash), ...parsed };
}

export function guardInodes(guardKey: string): string[] | null {
  const parts = parseGuardParts(guardKey);
  return parts ? parts.map(part => part.inode) : null;
}

/**
 * Match a persisted `transit_guard` key (`<dev>:<ino>[/<dev>:<ino>...]`) against
 * live descriptors on one volume. Across a reboot, every live descriptor must
 * share one live volume, every persisted component must share one pre-reboot
 * device, and every inode must match in order.
 */
export function matchGuardKey(
  recorded: string | null,
  liveParts: readonly DirectoryStat[],
): { matched: boolean; deviceChanged: boolean } {
  if (!recorded || !liveParts.length) return { matched: false, deviceChanged: false };
  const parts = parseGuardParts(recorded);
  if (!parts || parts.length !== liveParts.length) return { matched: false, deviceChanged: false };
  const liveDev = liveParts[0]!.dev;
  const recordedDev = parts[0]!.device;
  for (let i = 0; i < liveParts.length; i++) {
    if (liveParts[i]!.dev !== liveDev) return { matched: false, deviceChanged: false };
    if (parts[i]!.inode !== String(liveParts[i]!.ino)) return { matched: false, deviceChanged: false };
    if (parts[i]!.device !== recordedDev) return { matched: false, deviceChanged: false };
  }
  return { matched: true, deviceChanged: recordedDev !== String(liveDev) };
}

export function fileIdentityDevice(fileIdentity: string): string | null {
  const sep = fileIdentity.indexOf(":");
  if (sep <= 0) return null;
  const device = fileIdentity.slice(0, sep);
  return /^\d+$/.test(device) ? device : null;
}

export function stripDeviceFromFileIdentity(fileIdentity: string): string {
  const sep = fileIdentity.indexOf(":");
  return sep > 0 ? fileIdentity.slice(sep + 1) : fileIdentity;
}
