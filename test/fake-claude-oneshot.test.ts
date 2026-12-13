import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { tempDir } from "./temp-root.mjs";

const args = [fileURLToPath(new URL("../e2e/fixtures/fake-claude.mjs", import.meta.url)), "-p", "--output-format", "json"];

test("the one-shot Claude CLI fixture answers ordinary prompts and exits", () => {
  const result = spawnSync(process.execPath, args, {
    input: "Give this session a title", encoding: "utf8", timeout: 5000,
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { result: "E2E Mock Session" });
});

test("the one-shot Claude CLI fixture emits a held intent summary only after release", async (t) => {
  const dir = tempDir("held-claude-summary-");
  const child = spawn(process.execPath, args, {
    env: { ...process.env, MISSION_HOME: dir, MC_E2E_RECORD_DIR: dir }, timeout: 10000,
  });
  t.after(() => { if (child.exitCode === null) child.kill(); });
  const closed = once(child, "close");
  let output = "";
  child.stdout.setEncoding("utf8").on("data", chunk => { output += chunk; });
  child.stdin.end([
    "```intent-change-untrusted",
    JSON.stringify({ current: "Send every Friday", proposed: "E2E_HOLD_INTENT_SUMMARY Send every weekday" }),
    "```",
  ].join("\n"));
  while (!existsSync(join(dir, "intent-summary-started"))) {
    assert.equal(child.exitCode, null);
    assert.equal(child.signalCode, null);
    await delay(10);
  }
  assert.equal(output, "");
  writeFileSync(join(dir, "intent-summary-release"), "release");
  const [code] = await closed;
  assert.equal(code, 0);
  assert.match(JSON.parse(JSON.parse(output).result).summary, /every weekday/);
});
