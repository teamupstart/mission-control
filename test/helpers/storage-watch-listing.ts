import assert from "node:assert/strict";
import { accountRoot, type DiskUsageListing } from "../../src/server/storage-usage.ts";

// These synthetic listings assign every byte to a directory and have no root files.
export function storageWatchListing(listing: DiskUsageListing) {
  const accounted = accountRoot(listing, new Map());
  assert.equal(accounted.kind, "adoptable");
  return accounted;
}
