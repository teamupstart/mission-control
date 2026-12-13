import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { readPatchPrefix } from "../src/server/git/patch-prefix.ts";
import { tempDir } from "./temp-root.mjs";

test("patch reader drains 256 MiB with less than 128 MiB of additional peak resident memory", async (t) => {
  const root = tempDir("mission-patch-memory-");
  const producer = join(root, "git");
  const marker = "start of patch\n";
  writeFileSync(producer, `#!/bin/sh
printf 'start of patch\\n'
exec dd if=/dev/zero bs=65536 count=4096
`, { mode: 0o755 });
  const previous = process.env.MISSION_GIT_BIN;
  process.env.MISSION_GIT_BIN = producer;
  t.after(() => {
    if (previous === undefined) delete process.env.MISSION_GIT_BIN;
    else process.env.MISSION_GIT_BIN = previous;
  });

  // This file runs in its own test worker. The kernel's RSS high-water mark includes
  // Buffer backing stores and captures peaks even if memory is released before Git exits.
  const baseline = process.memoryUsage.rss();
  let drained = 0;
  const result = await readPatchPrefix(root, ["HEAD"], 1_200_000, chunk => { drained += chunk.length; });
  const peakGrowth = process.resourceUsage().maxRSS * 1024 - baseline;

  assert.equal(result.code, 0);
  assert.equal(drained, 256 * 1024 * 1024 + Buffer.byteLength(marker));
  assert.equal(result.truncated, true);
  const expected = Buffer.alloc(1_200_000);
  expected.write(marker);
  assert.deepEqual(result.prefix, expected);
  assert.ok(peakGrowth < 128 * 1024 * 1024, `peak RSS grew by ${peakGrowth} bytes`);
  t.diagnostic(`Drained ${drained} bytes, retained ${result.prefix.length}, peak RSS growth ${peakGrowth} bytes.`);
});
