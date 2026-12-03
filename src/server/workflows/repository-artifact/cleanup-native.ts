import { createRequire } from "node:module";
import { nativeStateLockAddonPath } from "../../state-ownership-native.ts";

type FinishCleanupReceipt = (parent: string, base: string, originalDev: bigint, originalIno: bigint,
  receiptDev: bigint, receiptIno: bigint, phase: "prepared" | "deleted" | "confirmed" | "retired") => Promise<void>;

export type AllocationIdentity = readonly [dev: bigint, ino: bigint, ownerDev: bigint, ownerIno: bigint];
export type PublicationMove = "displace" | "install" | "restore" | "rollback";
type DirectoryAndOwner = [directory: string, ...AllocationIdentity];
type CleanupBinding = {
  readPublicationIntent(...args: DirectoryAndOwner): Promise<string | undefined>;
  moveStagedPublicationAsync(digestPath: string, pending: string, pendingFd: number, operation: PublicationMove,
    ...identity: [...AllocationIdentity, sourceDev?: bigint, sourceIno?: bigint]): Promise<void>;
  checkCleanupAccess(namespace: string): Promise<void>;
  bindCleanupJournal(...args: [...DirectoryAndOwner, create: boolean]): Promise<string>;
  sealCleanupInventory(...args: [...DirectoryAndOwner, journal: string, create: boolean, allowPayload: boolean]): Promise<string>;
  removeCleanupPayload(...args: [...DirectoryAndOwner, name: Buffer, journal: string, inventory: string]): Promise<void>;
  prepareCleanupReceipt(...args: [...DirectoryAndOwner, journal: string, inventory: string]): Promise<string>;
  finalizeCleanupReceipt: FinishCleanupReceipt;
};
const require = createRequire(import.meta.url);
export function cleanupBinding(): CleanupBinding {
  return require(nativeStateLockAddonPath()) as CleanupBinding;
}
