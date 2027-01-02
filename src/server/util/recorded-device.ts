import { statSync } from "node:fs";
import { dirname } from "node:path";

/**
 * macOS can give a volume another device number at a restart while every inode on it stays.
 * A record of a file or directory therefore matches a different current number, but only for an
 * entry on the same volume as the directory holding it: a disk mounted at the path is still
 * another checkout. Callers compare the inode, and any other identity they recorded, first.
 */
export function matchesRecordedDevice(recorded: string, path: string, current: string): boolean {
  if (recorded === current) return true;
  try {
    return String(statSync(dirname(path), { bigint: true }).dev) === current;
  } catch {
    return false;
  }
}
