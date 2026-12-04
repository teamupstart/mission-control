#!/usr/bin/env node
import { appendFileSync, realpathSync } from "node:fs";
import { basename, resolve } from "node:path";
import { createInterface } from "node:readline";

const key = "factory-offline-fixture-not-a-credential";
const mode = basename(process.cwd());
const expectedArgs = ["exec", "--input-format", "stream-jsonrpc", "--output-format", "stream-jsonrpc"];
if (JSON.stringify(process.argv.slice(2)) !== JSON.stringify(expectedArgs) || process.env.FACTORY_API_KEY !== key) {
  process.exit(91);
}
if (realpathSync(process.env.HOME) !== resolve("..", "droid-home") || process.env.TMPDIR !== process.env.HOME) {
  process.exit(94);
}
appendFileSync("droid.pid", `${process.pid}\n`);

const sessionId = "fixture-droid-session";
for await (const line of createInterface({ input: process.stdin })) {
  const request = JSON.parse(line);
  const base = {
    factoryApiVersion: request.factoryApiVersion,
    factoryProtocolVersion: request.factoryProtocolVersion,
    type: "response", jsonrpc: "2.0", id: request.id,
  };
  if (line.includes(key)) process.exit(92);
  if (request.method === "droid.initialize_session") {
    if (realpathSync(request.params.cwd) !== process.cwd()) process.exit(92);
    if (mode === "timeout") continue;
    if (mode === "rejected") {
      console.log(JSON.stringify({ ...base, error: { code: -32001, message: key, data: { secret: key } } }));
    } else {
      console.log(JSON.stringify({ ...base, result: { sessionId, worktree: { path: process.cwd() } } }));
    }
  } else if (request.method === "droid.load_session") {
    if (request.params.sessionId !== sessionId) process.exit(92);
    console.log(JSON.stringify({ ...base, result: { cwd: process.cwd() } }));
  } else if (request.method === "droid.close_session") {
    appendFileSync("droid.pid", "closed\n");
    console.log(JSON.stringify({ ...base, result: {} }));
  } else {
    process.exit(93);
  }
}
