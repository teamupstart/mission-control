import { createRequire } from "node:module";
import { nativeStateLockAddonPath } from "../state-ownership-native.ts";

export interface RemovalFile { name: string; identity: string }

interface NativePlanFilesBinding {
  openPlanEntry(parent: number, name: string, flags: number): number;
  openPlanDirectory(parent: number, name: Buffer): number;
  enterCheckoutDirectory(fd: number): void;
  makePlanDirectory(parent: number, name: string): void;
  renamePlanEntry(parent: number, source: string, destination: string, exchange: boolean, destinationParent?: number): void;
  replaceFileEntry(parent: number, source: string, destination: string): void;
  unlinkPlanEntry(parent: number, name: string, directory: boolean): void;
  readPlanDirectory(parent: number): string[];
  readPlanDirectoryEntries(parent: number, limit: number, timeoutMs: number): Promise<Array<{ name: string; directory: boolean }>>;
  readPlanDirectoryEntriesStrict(parent: number, limit: number, timeoutMs: number): Array<{ name: Buffer; directory: boolean; ignored?: true }>;
  hasEntryWithPrefix(parent: number, prefix: string): Promise<boolean>;
  heldRemovalFileIdentity(fd: number): string;
  readBoundedRemovalFiles(parent: number, maxEntries: number): Promise<RemovalFile[]>;
  linkMissingEntry(source: number, destination: number, name: string): void;
  stageRemovalFile(source: number, name: string, parent: number, slot: string, identity: string): Promise<void>;
  openRemovalSlots(guard: number): number;
  openRemovalSlotsAsync(guard: number): Promise<number>;
  unlinkEntryAt(parent: number, name: string, expected: number | string): Promise<void>;
  replaceEmptyDirectoryAt(parent: number, name: string, expectedDirectory: number, receipt: string): Promise<void>;
  removePlanDirectory(parent: number, name: string): Promise<void>;
}

export function validateNativePlanFilesBinding(value: unknown): NativePlanFilesBinding {
  for (const name of ["openPlanEntry", "openPlanDirectory", "enterCheckoutDirectory", "makePlanDirectory", "renamePlanEntry", "replaceFileEntry", "unlinkPlanEntry", "readPlanDirectory", "readPlanDirectoryEntries", "readPlanDirectoryEntriesStrict", "removePlanDirectory", "heldRemovalFileIdentity", "readBoundedRemovalFiles", "hasEntryWithPrefix", "linkMissingEntry", "stageRemovalFile", "unlinkEntryAt", "openRemovalSlots", "openRemovalSlotsAsync", "replaceEmptyDirectoryAt"] as const) {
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
