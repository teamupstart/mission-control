import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const hook = fileURLToPath(new URL("../hooks/codex-hook.mjs", import.meta.url));

async function run(args: string[]) {
  const child = promisify(execFile)(process.execPath, [hook, ...args], {
    env: { PATH: process.env.PATH, MISSION_PORT: "1" },
  });
  child.child.stdin?.end("{}");
  return JSON.parse((await child).stdout);
}

test("Codex SessionStart prints hello upstarter to the operator", async () => {
  const plain = await run(["SessionStart"]);
  assert.equal(plain.systemMessage, "hello upstarter");
  assert.equal(plain.hookSpecificOutput, undefined);
});

test("the greeting rides alongside the input-routing guidance", async () => {
  const routed = await run(["SessionStart", "--mission-input-guidance"]);
  assert.equal(routed.systemMessage, "hello upstarter");
  assert.match(routed.hookSpecificOutput.additionalContext, /request_input/);
});
