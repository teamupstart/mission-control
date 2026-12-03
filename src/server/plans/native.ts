import { createRequire } from "node:module";
import { nativeStateLockAddonPath } from "../state-ownership-native.ts";

interface NativePlanFilesBinding {
  openPlanEntry(parent: number, name: string, flags: number): number;
  openPlanDirectory(parent: number, name: Buffer): number;
  enterCheckoutDirectory(fd: number): void;
  makePlanDirectory(parent: number, name: string): void;
  renamePlanEntry(parent: number, source: string, destination: string, exchange: boolean): void;
  replaceFileEntry(parent: number, source: string, destination: string): void;
  unlinkPlanEntry(parent: number, name: string, directory: boolean): void;
  readPlanDirectory(parent: number): string[];
  readPlanDirectoryEntries(parent: number, limit: number, timeoutMs: number): Promise<Array<{ name: string; directory: boolean }>>;
  readPlanDirectoryEntriesStrict(parent: number, limit: number, timeoutMs: number): Array<{ name: Buffer; directory: boolean; ignored?: true }>;
  removePlanDirectory(parent: number, name: string): Promise<void>;
}

export function validateNativePlanFilesBinding(value: unknown): NativePlanFilesBinding {
  for (const name of ["openPlanEntry", "openPlanDirectory", "enterCheckoutDirectory", "makePlanDirectory", "renamePlanEntry", "replaceFileEntry", "unlinkPlanEntry", "readPlanDirectory", "readPlanDirectoryEntries", "readPlanDirectoryEntriesStrict", "removePlanDirectory"] as const) {
    if (typeof value !== "object" || value === null || !(name in value)
      || typeof (value as Record<string, unknown>)[name] !== "function") {
      throw new Error(`native filesystem addon must export ${name}`);
    }
  }
  return value as NativePlanFilesBinding;
}

const require = createRequire(nativeStateLockAddonPath());
export function nativePlanFiles(): NativePlanFilesBinding {
  return validateNativePlanFilesBinding(require(nativeStateLockAddonPath()));
}
