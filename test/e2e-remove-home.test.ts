import assert from "node:assert/strict";
import test from "node:test";
import { chmodSync, existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { removeDaemonHome } from "../e2e/fixtures/remove-home.ts";
import { tempDir } from "./temp-root.mjs";

// The e2e daemon fixture's teardown. A repository snapshot's removal-slot guard is 0600 while a
// slot is in transit, and a daemon stopped mid-capture leaves it so: a plain recursive delete
// fails on it (`EACCES` on Linux, `ENOTEMPTY` on macOS) after the test's assertions passed.

function homeWithTransitGuard(): { home: string; guard: string } {
  const home = tempDir("remove-home-");
  const guard = join(home, "workflow-repositories", "removals", "guard");
  mkdirSync(join(guard, "entries", "deeper"), { recursive: true });
  writeFileSync(join(guard, "entries", "ticket"), "in transit");
  chmodSync(join(guard, "entries", "deeper"), 0o600);
  chmodSync(guard, 0o600);
  return { home, guard };
}

test("a plain recursive delete cannot remove a home holding a guard without a search bit", t => {
  const { home, guard } = homeWithTransitGuard();
  t.after(() => removeDaemonHome(home));
  assert.throws(() => rmSync(home, { force: true, recursive: true, maxRetries: 1, retryDelay: 10 }),
    (error: NodeJS.ErrnoException) => ["EACCES", "ENOTEMPTY", "EPERM"].includes(error.code ?? ""));
  assert.ok(existsSync(guard));
});

test("removeDaemonHome removes it, nested guards included", () => {
  const { home } = homeWithTransitGuard();
  removeDaemonHome(home);
  assert.equal(existsSync(home), false);
});

test("removeDaemonHome does not follow a link out of the home", () => {
  const { home } = homeWithTransitGuard();
  const outside = tempDir("remove-home-outside-");
  writeFileSync(join(outside, "keep"), "outside the home");
  chmodSync(outside, 0o500);
  symlinkSync(outside, join(home, "link"));
  try {
    removeDaemonHome(home);
    assert.equal(existsSync(home), false);
    assert.ok(existsSync(join(outside, "keep")), "nothing outside the home is touched");
  } finally {
    chmodSync(outside, 0o700);
    rmSync(outside, { force: true, recursive: true });
  }
});

test("an ordinary home is removed on the first attempt, and a missing one is fine", () => {
  const home = tempDir("remove-home-plain-");
  writeFileSync(join(home, "harness.db"), "");
  removeDaemonHome(home);
  assert.equal(existsSync(home), false);
  removeDaemonHome(home);
});
