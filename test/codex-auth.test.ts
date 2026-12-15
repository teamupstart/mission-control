// Codex's pre-launch sign-in check: `codex login status` read as signed out only when it says so.
import assert from "node:assert/strict";
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { tempDir } from "./temp-root.mjs";

const { codexLoginStatusSignedOut, readCodexAuthProblem } = await import("../src/server/harness/codex/auth.ts");
const { codexSdkSpec } = await import("../src/server/harness/codex/sdk.ts");

/** A stand-in `codex` that prints `output` on `stream` and exits with `code`. */
function fakeCodex(output: string, stream: "stdout" | "stderr", code: number): string {
  const path = join(tempDir("codex-auth-"), "codex");
  writeFileSync(path, `#!/bin/sh\nprintf '%s\\n' ${JSON.stringify(output)} >&${stream === "stdout" ? 1 : 2}\nexit ${code}\n`);
  chmodSync(path, 0o755);
  return path;
}

test("only an explicit Not logged in line reads as signed out", () => {
  assert.equal(codexLoginStatusSignedOut("Not logged in"), true);
  assert.equal(codexLoginStatusSignedOut("warning: something\n  not logged in  \n"), true);
  assert.equal(codexLoginStatusSignedOut("Logged in using ChatGPT"), false);
  assert.equal(codexLoginStatusSignedOut("Logged in using an API key - sk-***"), false);
  assert.equal(codexLoginStatusSignedOut(""), false);
  assert.equal(codexLoginStatusSignedOut("You are not logged in yet, but continue"), false, "a mention is not the answer");
});

test("a signed-out Codex is a problem; signed in, a failure or an unfamiliar reply is not", async () => {
  const env = { PATH: process.env.PATH };
  assert.match(await readCodexAuthProblem(fakeCodex("Not logged in", "stderr", 1), env) ?? "", /^Codex is not signed in/);
  assert.match(await readCodexAuthProblem(fakeCodex("Not logged in", "stdout", 1), env) ?? "", /Run `codex login`/);
  assert.equal(await readCodexAuthProblem(fakeCodex("Logged in using ChatGPT", "stderr", 0), env), null);
  assert.equal(await readCodexAuthProblem(fakeCodex("error: unexpected argument", "stderr", 2), env), null, "cannot tell is never signed out");
  assert.equal(await readCodexAuthProblem(join(tempDir("codex-auth-missing-"), "codex"), env), null, "a missing binary blocks nothing");
});

test("Codex's SDK spec reports its account problem, and never throws", async () => {
  const connect = async () => { throw new Error("not used"); };
  assert.equal(await codexSdkSpec({ connect, authProblem: async () => "Codex is not signed in" }).accountProblem!(), "Codex is not signed in");
  assert.equal(await codexSdkSpec({ connect, authProblem: async () => null }).accountProblem!(), null);
  assert.equal(await codexSdkSpec({ connect, authProblem: async () => { throw new Error("boom"); } }).accountProblem!(), null);
  assert.equal(await codexSdkSpec({ connect }).accountProblem!(), null, "no check configured");
});
