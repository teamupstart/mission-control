import assert from "node:assert/strict";
import test from "node:test";
import { chmodSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "./temp-root.mjs";
import { repositoryNodeRuntime, type NodeProbe } from "../src/server/workflows/persona-workload/node-runtime.ts";
import { redactLaunchValues, repositoryWorkerFailure } from "../src/server/workflows/persona-workload/local-ownership.ts";
import type { ResolvedExecutable } from "../src/server/executables/locator.ts";

function located(path: string, env: NodeJS.ProcessEnv): ResolvedExecutable {
  return { id: "node", path, env, source: "path", sourceDetail: "fixture" } as unknown as ResolvedExecutable;
}

/** A version-manager shim: it only knows which Node to run when the operator's environment is present. */
function shim(dir: string) {
  const path = join(dir, "node");
  writeFileSync(path, `#!/bin/sh
[ -n "$FIXTURE_OPERATOR_CONFIG" ] || { echo "mise ERROR node is not a valid shim" >&2; exit 1; }
exec "${process.execPath}" "$@"
`);
  chmodSync(path, 0o755);
  return path;
}

test("a version-manager shim resolves to the real Node.js binary, which starts confined", async () => {
  const dir = tempDir("repository-node-runtime-");
  const path = shim(dir);
  const runtime = await repositoryNodeRuntime(located(path, { ...process.env, FIXTURE_OPERATOR_CONFIG: "1" }));
  assert.equal(runtime, realpathSync(process.execPath));
  assert.notEqual(runtime, path);
});

test("a shim that cannot answer in the operator's environment names itself and its error", async () => {
  const dir = tempDir("repository-node-runtime-");
  const path = shim(dir);
  const { FIXTURE_OPERATOR_CONFIG: _, ...env } = process.env;
  await assert.rejects(repositoryNodeRuntime(located(path, env)),
    { message: `Repository reviewer could not resolve the Node.js runtime behind ${path}: it exited with code 1: mise ERROR node is not a valid shim` });
});

test("a runtime that does not start with an empty environment is refused before any launch", async () => {
  const calls: { command: string; args: readonly string[]; env: NodeJS.ProcessEnv }[] = [];
  const probe: NodeProbe = async (command, args, { env }) => {
    calls.push({ command, args, env });
    return args[0] === "-p"
      ? { stdout: `${process.execPath}\n`, stderr: "", code: 0 }
      : { stdout: "", stderr: "dyld: Library not loaded: libnode.dylib\n", code: 134 };
  };
  await assert.rejects(repositoryNodeRuntime(located("/fixture/node", { PATH: "/operator/bin" }), probe),
    /requires a Node\.js runtime that starts without the operator's environment; .* did not start because it exited with code 134: dyld: Library not loaded/);
  assert.deepEqual(calls.map(c => [c.command, c.args, c.env]), [
    ["/fixture/node", ["-p", "process.execPath"], { PATH: "/operator/bin" }],
    [realpathSync(process.execPath), ["-e", ""], { PATH: "/usr/bin:/bin" }],
  ]);
});

test("a probe that reports no absolute path is refused", async () => {
  const probe: NodeProbe = async () => ({ stdout: "node\n", stderr: "", code: 0 });
  await assert.rejects(repositoryNodeRuntime(located("/fixture/node", {}), probe),
    /could not resolve the Node\.js runtime behind \/fixture\/node: it did not report an absolute executable path/);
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

test("a probe that is killed names the signal instead of an exit code", async () => {
  const probe: NodeProbe = async () => ({ stdout: "", stderr: "", code: null, error: "killed by SIGKILL" });
  await assert.rejects(repositoryNodeRuntime(located("/fixture/node", {}), probe),
    { message: "Repository reviewer could not resolve the Node.js runtime behind /fixture/node: killed by SIGKILL" });
  const silent: NodeProbe = async () => ({ stdout: "", stderr: "", code: null });
  await assert.rejects(repositoryNodeRuntime(located("/fixture/node", {}), silent),
    { message: "Repository reviewer could not resolve the Node.js runtime behind /fixture/node: it did not exit" });
});

test("diagnostic redaction removes every credential value of four or more characters and keeps public launch values", () => {
  const env = {
    PATH: "/fixture/bin:/usr/bin:/bin", HOME: "/fixture/home", CODEX_HOME: "/fixture/codex",
    CLAUDE_CONFIG_DIR: "/fixture/claude", CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
    ANTHROPIC_API_KEY: "sk-long-secret", OPENAI_API_KEY: "abcd", SHORT: "xyz", EMPTY: "",
  };
  const text = "home=/fixture/home path=/fixture/bin:/usr/bin:/bin codex=/fixture/codex claude=/fixture/claude flag=1 "
    + "key=sk-long-secret again=sk-long-secret four=abcd three=xyz";
  assert.equal(redactLaunchValues(text, env),
    "home=/fixture/home path=/fixture/bin:/usr/bin:/bin codex=/fixture/codex claude=/fixture/claude flag=1 "
    + "key=[redacted] again=[redacted] four=[redacted] three=xyz");
});
