import { accessSync, constants, realpathSync, statSync } from "node:fs";

export interface DirectoryGrant { path: string; identity: string | null }

export function directoryIdentity(path: string): string | null {
  try {
    const stat = statSync(path, { bigint: true });
    accessSync(path, constants.R_OK | constants.X_OK);
    return stat.isDirectory() ? JSON.stringify([realpathSync(path), String(stat.dev), String(stat.ino)]) : null;
  } catch { return null; }
}
