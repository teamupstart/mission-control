import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { closeSync, constants, fchmodSync, mkdirSync, openSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { nativePlanFiles } from "../src/server/plans/native.ts";
import { cleanupBinding } from "../src/server/workflows/repository-artifact/cleanup-native.ts";
import { tempDir } from "./temp-root.mjs";

const directory = constants.O_RDONLY | constants.O_DIRECTORY;
// Long enough that an unfixed lock attempt has already failed; far inside the one-second wait.
const HOLD_MS = 50;

/** Lock `guard`, then leave a spawned child as its only holder, as a just-spawned child briefly can. */
async function inheritedLock(guard: string) {
  const fd = openSync(guard, directory);
  try {
    // Lock before spawning, so a failed lock never leaves a child waiting on its stdin.
    closeSync(nativePlanFiles().openRemovalSlots(fd));
    fchmodSync(fd, 0o700);
    const child = spawn("cat", [], { stdio: ["pipe", "ignore", "ignore", fd] });
    await once(child, "spawn");
    const exited = once(child, "exit");
    return async () => { child.stdin!.end(); await exited; };
  } finally { closeSync(fd); }
}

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
  const release = await inheritedLock(gate);
  const access = outcome(cleanupBinding().checkCleanupAccess(pending));
  await new Promise(resolve => setTimeout(resolve, HOLD_MS));
  await release();
  assert.equal(await access, "acquired");
});

test("the repository cleanup gate still fails closed while another holder keeps it", async () => {
  const { gate, pending } = cleanupNamespace();
  await cleanupBinding().checkCleanupAccess(pending);
  const release = await inheritedLock(gate);
  try {
    assert.equal(await outcome(cleanupBinding().checkCleanupAccess(pending)), "EAGAIN");
  } finally { await release(); }
  assert.equal(await outcome(cleanupBinding().checkCleanupAccess(pending)), "acquired");
});

function removalGuard() {
  const guard = join(tempDir("removal-slots-"), "guard");
  mkdirSync(guard, { mode: 0o700 });
  return guard;
}

test("the asynchronous removal slot lock waits out a lock a spawned child inherited", async () => {
  const guard = removalGuard();
  const release = await inheritedLock(guard);
  const fd = openSync(guard, directory);
  try {
    const opened = outcome(nativePlanFiles().openRemovalSlotsAsync(fd).then(closeSync));
    await new Promise(resolve => setTimeout(resolve, HOLD_MS));
    await release();
    assert.equal(await opened, "acquired");
  } finally { closeSync(fd); await release(); }
});

test("the synchronous removal slot lock still fails at once instead of stalling the event loop", async () => {
  const guard = removalGuard();
  const release = await inheritedLock(guard);
  const fd = openSync(guard, directory);
  try {
    assert.throws(() => nativePlanFiles().openRemovalSlots(fd), { code: "EPLANIO" });
  } finally { closeSync(fd); await release(); }
});
