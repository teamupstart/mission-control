import assert from "node:assert/strict";
import test from "node:test";
import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "./temp-root.mjs";
import { repositoryNodeRuntime, stderrErrorLine, type NodeProbe } from "../src/server/workflows/persona-workload/node-runtime.ts";
import { redactLaunchValues, repositoryWorkerFailure, repositoryWorkerReplyIssue } from "../src/server/workflows/persona-workload/local-ownership.ts";

/** Stands in for the bundled Electron helper: it runs as Node.js only with its run-as-Node variable. */
function electronHelper(dir: string) {
  const path = join(dir, "Mission Control Helper");
  writeFileSync(path, `#!/bin/sh
[ "$ELECTRON_RUN_AS_NODE" = "1" ] || { echo "[WARN] starting as an application" >&2; echo "FATAL ERROR Unable to find helper app" >&2; exit 1; }
exec "${process.execPath}" "$@"
`);
  chmodSync(path, 0o755);
  return path;
}

test("the daemon's own Node.js runtime is used as is, with no extra variables", async () => {
  assert.deepEqual(await repositoryNodeRuntime({ executable: process.execPath, kind: "node" }),
    { command: process.execPath, env: {} });
});

test("the application's Electron runtime runs as Node.js with only the confined PATH and its run-as-Node variable", async () => {
  const helper = electronHelper(tempDir("repository-node-runtime-"));
  assert.deepEqual(await repositoryNodeRuntime({ executable: helper, kind: "electron" }),
    { command: helper, env: { ELECTRON_RUN_AS_NODE: "1" } });
  const seen: NodeJS.ProcessEnv[] = [];
  await repositoryNodeRuntime({ executable: helper, kind: "electron" }, async (_runtime, _args, { env }) => {
    seen.push(env);
    return { stderr: "", code: 0 };
  });
  assert.deepEqual(seen, [{ PATH: "/usr/bin:/bin", ELECTRON_RUN_AS_NODE: "1" }]);
});

test("a runtime that cannot start confined is refused with its error line, not a preceding warning", async () => {
  const helper = electronHelper(tempDir("repository-node-runtime-"));
  // Started as plain Node.js, the helper is missing its variable, exactly as a launch that dropped it would be.
  await assert.rejects(repositoryNodeRuntime({ executable: helper, kind: "node" }),
    { message: `Repository reviewer could not start Mission Control's Node.js runtime ${helper} confined: it exited with code 1: FATAL ERROR Unable to find helper app` });
});

test("a probe that is killed names the signal instead of an exit code", async () => {
  const killed: NodeProbe = async () => ({ stderr: "", code: null, error: "killed by SIGTERM" });
  await assert.rejects(repositoryNodeRuntime({ executable: "/owned/node", kind: "node" }, killed),
    { message: "Repository reviewer could not start Mission Control's Node.js runtime /owned/node confined: killed by SIGTERM" });
  const silent: NodeProbe = async () => ({ stderr: "", code: null });
  await assert.rejects(repositoryNodeRuntime({ executable: "/owned/node", kind: "node" }, silent),
    { message: "Repository reviewer could not start Mission Control's Node.js runtime /owned/node confined: it did not exit" });
});

test("one stderr rule names the error line, else the first line, bounded", () => {
  assert.equal(stderrErrorLine("WARN slow start\nmise ERROR node is not a valid shim\nmore"), "mise ERROR node is not a valid shim");
  assert.equal(stderrErrorLine("\n  first line\nsecond\n"), "first line");
  assert.equal(stderrErrorLine(""), "");
  assert.equal(stderrErrorLine(`Error: ${"x".repeat(400)}`), `Error: ${"x".repeat(293)}…`);
});

test("worker failures name each cause separately", () => {
  const reply = (text: string, truncatedBytes = 0) => ({ text, truncatedBytes });
  const exited = (exitCode: number) => ({ kind: "exited", exitCode, output: "", truncatedBytes: 0 }) as const;
  assert.equal(repositoryWorkerFailure(exited(0), reply('{"status":"completed"}'), "", 10), null);
  assert.equal(repositoryWorkerFailure(exited(1), reply(""), "at x\nError: Cannot find module 'zod'\n", 10),
    "Repository provider worker exited with code 1 before returning a result: Error: Cannot find module 'zod'");
  assert.equal(repositoryWorkerFailure(exited(0), reply("{", 5), "", 10), "Repository provider worker reply exceeded the 10-byte limit");
  assert.equal(repositoryWorkerFailure(exited(0), reply(" "), "", 10), "Repository provider worker exited without returning a result");
  assert.equal(repositoryWorkerFailure({ kind: "infrastructure", reason: "the check command was killed by SIGKILL" }, reply(""), "", 10),
    "Repository provider worker did not finish (the worker was killed by SIGKILL)");
  assert.equal(repositoryWorkerFailure({ kind: "unavailable", note: "missing" }, reply(""), "", 10),
    "Repository provider worker could not start: its Node.js runtime was not found");
});

test("an unreadable reply names JSON failure or the contract's failing paths, never the values", () => {
  assert.equal(repositoryWorkerReplyIssue('{"status":"completed",'), "the reply is not JSON");
  assert.equal(repositoryWorkerReplyIssue('{"status":"finished","verdict":"secret model text"}'),
    "the reply does not match the worker result contract at status (invalid_union)");
  const issue = repositoryWorkerReplyIssue('{"status":"completed","result":{"verdict":"secret model text"},"usage":"secret"}') ?? "";
  assert.equal(issue, "the reply does not match the worker result contract at result.kind (invalid_union), usage (invalid_type)");
  assert.equal(issue.includes("secret"), false);
  assert.equal(repositoryWorkerReplyIssue('{"status":"failed","code":"provider_unavailable"}'), null);
});

test("diagnostic redaction removes every credential value of four or more characters and keeps public launch values", () => {
  const env = {
    PATH: "/fixture/bin:/usr/bin:/bin", HOME: "/fixture/home", CODEX_HOME: "/fixture/codex",
    CLAUDE_CONFIG_DIR: "/fixture/claude", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", ELECTRON_RUN_AS_NODE: "1",
    ANTHROPIC_API_KEY: "sk-long-secret", OPENAI_API_KEY: "abcd", SHORT: "xyz", EMPTY: "",
  };
  const text = "home=/fixture/home path=/fixture/bin:/usr/bin:/bin codex=/fixture/codex claude=/fixture/claude flag=1 "
    + "key=sk-long-secret again=sk-long-secret four=abcd three=xyz";
  assert.equal(redactLaunchValues(text, env),
    "home=/fixture/home path=/fixture/bin:/usr/bin:/bin codex=/fixture/codex claude=/fixture/claude flag=1 "
    + "key=[redacted] again=[redacted] four=[redacted] three=xyz");
});
