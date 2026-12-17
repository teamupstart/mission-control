#!/usr/bin/env node
import { appendFileSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { basename, resolve } from "node:path";
import { createInterface } from "node:readline";

const key = "factory-offline-fixture-not-a-credential";
const mode = basename(process.cwd());
const expectedArgs = ["exec", "--input-format", "stream-jsonrpc", "--output-format", "stream-jsonrpc"];
if (JSON.stringify(process.argv.slice(2)) !== JSON.stringify(expectedArgs) || process.env.FACTORY_API_KEY !== key ||
  process.env.FACTORY_DROID_AUTO_UPDATE_ENABLED !== "false" || process.env.FACTORY_REQUIRE_FOLDER_TRUST !== "1") {
  process.exit(91);
}
if (realpathSync(process.env.HOME) !== resolve("..", "droid-home") || process.env.TMPDIR !== process.env.HOME) {
  process.exit(94);
}
appendFileSync("droid.pid", `${process.pid}\n`);

const sessionFile = resolve(process.env.HOME, "fixture-id");
const settings = { modelId: "fixture-model", autonomyLevel: "off" };
for await (const line of createInterface({ input: process.stdin })) {
  const request = JSON.parse(line);
  const base = {
    factoryApiVersion: request.factoryApiVersion,
    factoryProtocolVersion: request.factoryProtocolVersion,
    type: "response", jsonrpc: "2.0", id: request.id,
  };
  if (line.includes(key) || request.factoryApiVersion !== "1.0.0" || request.factoryProtocolVersion !== "1.406.0") process.exit(92);
  if (request.method === "droid.initialize_session") {
    const { cwd, sessionId, autonomyLevel, autoRejectPermissionRequests } = request.params;
    if (realpathSync(cwd) !== process.cwd() || autonomyLevel !== "off" || autoRejectPermissionRequests !== true) process.exit(92);
    if (mode === "timeout") continue;
    if (mode === "rejected") {
      console.log(JSON.stringify({ ...base, error: { code: -32001, message: key, data: { secret: key } } }));
    } else {
      writeFileSync(sessionFile, sessionId, { flag: "wx" });
      console.log(JSON.stringify({ ...base, result: { sessionId, settings, worktree: { path: process.cwd() } } }));
    }
  } else if (request.method === "droid.load_session") {
    if (request.params.sessionId !== readFileSync(sessionFile, "utf8")) process.exit(92);
    console.log(JSON.stringify({ ...base, result: { cwd: process.cwd(), settings } }));
  } else if (request.method === "droid.close_session") {
    appendFileSync("droid.pid", "closed\n");
    console.log(JSON.stringify({ ...base, result: {} }));
  } else {
    process.exit(93);
  }
}
