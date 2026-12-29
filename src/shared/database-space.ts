/** What a person is told when a database backup does not fit. Browser-safe and free of paths. */
export interface DatabaseSpaceShortage {
  neededBytes: number;
  availableBytes: number;
}

const GIB = 1024 ** 3;
const MIB = 1024 ** 2;

/**
 * One decimal always, unlike `formatBytes`: at 10 GiB and above that one drops the decimal, and
 * a shortage of a few hundred MiB would read as "need 12 GiB, 12 GiB available". The need rounds
 * up and the rest rounds down, so following the figures is always enough.
 */
function size(bytes: number, round: (value: number) => number): string {
  const [unit, name] = bytes >= GIB ? [GIB, "GiB"] : [MIB, "MiB"];
  return `${(round((Math.max(0, bytes) / unit) * 10) / 10).toFixed(1)} ${name}`;
}

/** Needed, available, and how much to free. The one wording for every surface. */
export function databaseSpaceSentence({ neededBytes, availableBytes }: DatabaseSpaceShortage): string {
  const needed = size(neededBytes, Math.ceil);
  const available = size(availableBytes, Math.floor);
  const purpose = "to back up its database before upgrading";
  // The volume can fill while the copy is written and be free again once the copy is removed.
  if (availableBytes >= neededBytes) {
    return `The disk filled up while Mission Control was backing up its database before upgrading. It needs ${needed} of free disk space; ${available} is available now.`;
  }
  return `There is not enough free disk space. Mission Control needs ${needed} ${purpose}, but only ${available} is available. Free up at least ${size(neededBytes - availableBytes, Math.ceil)}.`;
}
