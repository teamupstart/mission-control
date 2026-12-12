import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { publish } from "../scripts/probe-antigravity.ts";
import { tempDir } from "./temp-root.mjs";

// The probe publishes a recording that later phases build against: a collision or a failed
// write must never replace or truncate a recording that is already there.

test("publish writes a new recording and leaves no temporary file", () => {
  const dir = tempDir("probe-publish-new-");
  const target = join(dir, "nested", "probe-9.9.9.jsonl");
  publish(target, "one\n", false);
  assert.equal(readFileSync(target, "utf8"), "one\n");
  assert.deepEqual(readdirSync(join(dir, "nested")), ["probe-9.9.9.jsonl"]);
});

test("without overwrite, publish refuses an existing recording and keeps it", () => {
  const dir = tempDir("probe-publish-collide-");
  const target = join(dir, "probe-9.9.9.jsonl");
  writeFileSync(target, "kept\n");
  assert.throws(() => publish(target, "new\n", false), { code: "EEXIST" });
  assert.equal(readFileSync(target, "utf8"), "kept\n");
  assert.deepEqual(readdirSync(dir), ["probe-9.9.9.jsonl"]);
});

test("with overwrite, publish replaces the recording whole", () => {
  const dir = tempDir("probe-publish-overwrite-");
  const target = join(dir, "probe-9.9.9.jsonl");
  writeFileSync(target, "old\n");
  publish(target, "new\n", true);
  assert.equal(readFileSync(target, "utf8"), "new\n");
  assert.deepEqual(readdirSync(dir), ["probe-9.9.9.jsonl"]);
});

test("a write that fails before publication leaves the existing recording untouched", () => {
  const dir = tempDir("probe-publish-failed-");
  const target = join(dir, "probe-9.9.9.jsonl");
  writeFileSync(target, "kept\n");
  // The temporary file's name is taken, so the exclusive create fails before anything is
  // published, and the file this call did not create is left alone.
  const taken = `${target}.${process.pid}.tmp`;
  writeFileSync(taken, "someone else's\n");
  assert.throws(() => publish(target, "new\n", true), { code: "EEXIST" });
  assert.equal(readFileSync(target, "utf8"), "kept\n");
  assert.equal(readFileSync(taken, "utf8"), "someone else's\n");
  // A target whose directory is a file cannot be written at all.
  const blocked = join(target, "probe.jsonl");
  assert.throws(() => publish(blocked, "new\n", true));
  assert.equal(existsSync(blocked), false);
  assert.equal(readFileSync(target, "utf8"), "kept\n");
});
