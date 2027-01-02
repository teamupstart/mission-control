import { accessSync, constants, realpathSync, statSync } from "node:fs";
import { matchesRecordedDevice } from "../util/recorded-device.ts";

export interface DirectoryGrant { path: string; identity: string | null }

export function directoryIdentity(path: string): string | null {
  try {
    const stat = statSync(path, { bigint: true });
    accessSync(path, constants.R_OK | constants.X_OK);
    return stat.isDirectory() ? JSON.stringify([realpathSync(path), String(stat.dev), String(stat.ino)]) : null;
  } catch { return null; }
}

/** Whether a granted path is still the directory recorded for it. A restart can change the
 * device number alone (`matchesRecordedDevice`). */
export function directoryStillGranted({ path, identity }: DirectoryGrant): boolean {
  const current = identity && directoryIdentity(path);
  if (!current) return false;
  if (current === identity) return true;
  try {
    const [was, device, inode] = JSON.parse(identity) as string[];
    const [now, deviceNow, inodeNow] = JSON.parse(current) as string[];
    return was === now && inode === inodeNow && matchesRecordedDevice(device!, now!, deviceNow!);
  } catch {
    return false;
  }
}
