import assert from "node:assert/strict";
import { closeSync, constants, mkdirSync, openSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { nativePlanFiles } from "../src/server/plans/native.ts";
import { cleanupBinding } from "../src/server/workflows/repository-artifact/cleanup-native.ts";
import { holdInheritedLock } from "./helpers/inherited-lock.ts";
import { tempDir } from "./temp-root.mjs";

const directory = constants.O_RDONLY | constants.O_DIRECTORY;
// Long enough that an unfixed lock attempt has already failed; far inside the one-second wait.
const HOLD_MS = 50;

function outcome(work: Promise<unknown>) {
  return work.then(() => "acquired", (error: NodeJS.ErrnoException) => error.code);
}

function cleanupNamespace() {
  const root = tempDir("cleanup-lock-");
  const pending = join(root, "pending");
  mkdirSync(pending, { mode: 0o700 });
  return { gate: join(root, ".repository-cleanup"), pending };
}

test("the repository cleanup gate waits out a lock a spawned child inherited", async () => {
  const { gate, pending } = cleanupNamespace();
  await cleanupBinding().checkCleanupAccess(pending);
  const release = await holdInheritedLock(gate);
  try {
    const access = outcome(cleanupBinding().checkCleanupAccess(pending));
    await new Promise(resolve => setTimeout(resolve, HOLD_MS));
    await release();
    assert.equal(await access, "acquired");
  } finally { await release(); }
});

test("the repository cleanup gate still fails closed while another holder keeps it", async () => {
  const { gate, pending } = cleanupNamespace();
  await cleanupBinding().checkCleanupAccess(pending);
  const release = await holdInheritedLock(gate);
  try {
    assert.equal(await outcome(cleanupBinding().checkCleanupAccess(pending)), "EAGAIN");
  } finally { await release(); }
  assert.equal(await outcome(cleanupBinding().checkCleanupAccess(pending)), "acquired");
});

function removalGuard(mode = 0o700) {
  const guard = join(tempDir("removal-slots-"), "guard");
  mkdirSync(guard, { mode });
  return guard;
}

/** Open removal slots asynchronously on `guard`, resolving to "acquired" or the error code. */
async function openSlotsAsync(guard: string, whileWaiting?: () => Promise<void>) {
  const fd = openSync(guard, directory);
  try {
    const opened = outcome(nativePlanFiles().openRemovalSlotsAsync(fd).then(closeSync));
    await whileWaiting?.();
    return await opened;
  } finally { closeSync(fd); }
}

test("the asynchronous removal slot lock waits out a lock a spawned child inherited", async () => {
  const guard = removalGuard();
  const release = await holdInheritedLock(guard);
  try {
    assert.equal(await openSlotsAsync(guard, async () => {
      await new Promise(resolve => setTimeout(resolve, HOLD_MS));
      await release();
    }), "acquired");
  } finally { await release(); }
});

test("the asynchronous removal slot lock still fails closed while another holder keeps it", async () => {
  const guard = removalGuard();
  const release = await holdInheritedLock(guard);
  try {
    assert.equal(await openSlotsAsync(guard), "EAGAIN");
  } finally { await release(); }
  assert.equal(await openSlotsAsync(guard), "acquired");
});

test("the asynchronous removal slot lock refuses a guard that is not private", async () => {
  assert.equal(await openSlotsAsync(removalGuard(0o755)), "EPERM");
});

test("the synchronous removal slot lock still fails at once instead of stalling the event loop", async () => {
  const guard = removalGuard();
  const release = await holdInheritedLock(guard);
  const fd = openSync(guard, directory);
  try {
    const start = performance.now();
    assert.throws(() => nativePlanFiles().openRemovalSlots(fd), { code: "EPLANIO" });
    // A waiting lock would hold the event loop for the full one-second bound before throwing.
    assert.ok(performance.now() - start < 500, "the synchronous lock waited for the holder");
  } finally { closeSync(fd); await release(); }
});
