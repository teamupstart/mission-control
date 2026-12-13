import assert from "node:assert/strict";
import { test } from "node:test";
import {
  AGY_MINIMUM_VERSION,
  AgyVersionError,
  agyVersionAtLeast,
  requireAgyVersion,
  resetAgyVersionGate,
} from "../src/server/agy/version.ts";
import type { RunResult } from "../src/server/util/exec.ts";

// The one minimum-version gate every `agy` spawn goes through (D16): the offline runner now, the
// session driver once it moves to agy. The value is the version the Phase 2 probe recorded.

function printed(stdout: string, code = 0): RunResult {
  return { stdout, stderr: "", code, childPid: 1, outcomeUnknown: false, overflowed: false };
}

test("the minimum is the version the spike recorded", () => {
  assert.equal(AGY_MINIMUM_VERSION, "1.5.28");
});

test("versions compare numerically by major, minor and patch", () => {
  assert.equal(agyVersionAtLeast("1.5.28"), true);
  assert.equal(agyVersionAtLeast("1.5.29"), true);
  assert.equal(agyVersionAtLeast("1.10.0"), true, "10 is newer than 5, not older");
  assert.equal(agyVersionAtLeast("2.0.0"), true);
  assert.equal(agyVersionAtLeast("v1.5.28"), true);
  assert.equal(agyVersionAtLeast("1.5.28-rc1"), true, "a suffix does not move the release below itself");
  assert.equal(agyVersionAtLeast("1.5.27"), false);
  assert.equal(agyVersionAtLeast("1.4.99"), false);
  assert.equal(agyVersionAtLeast("0.9.0"), false);
  assert.equal(agyVersionAtLeast("unknown"), false, "no number is never new enough");
});

test("an old agy is refused with agy update, and an unreadable one fails closed", async () => {
  resetAgyVersionGate();
  const old = await requireAgyVersion("/bin/agy", undefined, { readVersion: async () => printed("1.5.25\n"), identity: () => "a" })
    .then(() => assert.fail("an old agy passed"), (e: unknown) => e);
  assert.ok(old instanceof AgyVersionError);
  assert.equal(old.kind, "too-old");
  assert.equal(old.version, "1.5.25");
  assert.match(old.message, /1\.5\.25 is older than 1\.5\.28.*`agy update`/);

  for (const result of [printed("Antigravity\n"), printed("", 1)]) {
    const unreadable = await requireAgyVersion("/bin/agy", undefined, { readVersion: async () => result, identity: () => "a" })
      .then(() => assert.fail("an unreadable agy passed"), (e: unknown) => e);
    assert.ok(unreadable instanceof AgyVersionError);
    assert.equal(unreadable.kind, "unreadable");
  }
});

test("a passing verdict is remembered for the same file and read again after it changes", async () => {
  resetAgyVersionGate();
  let reads = 0;
  let identity = "inode-1";
  let version = "1.5.28";
  const deps = {
    readVersion: async () => {
      reads++;
      return printed(`${version}\n`);
    },
    identity: () => identity,
  };
  assert.equal(await requireAgyVersion("/bin/agy", undefined, deps), "1.5.28");
  assert.equal(await requireAgyVersion("/bin/agy", undefined, deps), "1.5.28");
  assert.equal(reads, 1, "one --version per install, not one per job");

  // `agy update` replaced the binary: the new file is read, whatever it says.
  identity = "inode-2";
  version = "1.5.20";
  await assert.rejects(requireAgyVersion("/bin/agy", undefined, deps), AgyVersionError);
  await assert.rejects(requireAgyVersion("/bin/agy", undefined, deps), AgyVersionError);
  assert.equal(reads, 3, "a refusal is never cached, so a fix is seen on the next call");
});
