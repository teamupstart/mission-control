import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tempDir } from "./temp-root.mjs";
import { spawnAcpAgent } from "../src/server/harness/gemini/sdk-deps.ts";

// Closing an embedded Gemini CLI must stop everything it started. Measured on 0.72.1: the
// `gemini` entry point relaunches itself as a child process, and that child does not exit at end
// of input while MCP servers are connected, so killing the entry point alone orphaned the agent
// and its servers. This stand-in has the same shape: an entry point that relaunches, an agent
// that ignores end of input, and a server it started.

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test("close stops the relaunched agent and the servers it started, not just the entry point", { skip: process.platform === "win32" }, async () => {
  const dir = tempDir("gemini-acp-spawn-");
  const pids = join(dir, "pids.json");
  const inner = join(dir, "inner.mjs");
  writeFileSync(inner, `
import { spawn } from "node:child_process";
import { writeFileSync } from "node:fs";
const server = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
writeFileSync(process.env.PIDS, JSON.stringify({ inner: process.pid, server: server.pid }));
process.stdin.resume();
setInterval(() => {}, 1000);
`);
  const entry = join(dir, "gemini");
  writeFileSync(entry, `#!${process.execPath}
import { spawn } from "node:child_process";
const child = spawn(process.execPath, [${JSON.stringify(inner)}], { stdio: "inherit" });
child.on("exit", (code) => process.exit(code ?? 0));
`);
  chmodSync(entry, 0o755);
  const transport = spawnAcpAgent(entry, [], dir, { PATH: process.env.PATH, PIDS: pids });
  for (let i = 0; i < 100 && !existsSync(pids); i++) await new Promise((resolve) => setTimeout(resolve, 50));
  const started = JSON.parse(readFileSync(pids, "utf8")) as { inner: number; server: number };
  assert.ok(alive(started.inner) && alive(started.server));
  await transport.close();
  for (let i = 0; i < 60 && (alive(started.inner) || alive(started.server)); i++) await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(alive(started.inner), false, "the relaunched agent is stopped");
  assert.equal(alive(started.server), false, "and so is the server it started");
});
