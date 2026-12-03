#!/usr/bin/env node
import { appendFileSync, realpathSync } from "node:fs";
import { createInterface } from "node:readline";

const key = "factory-offline-fixture-not-a-credential";
const [mode] = process.cwd().split(/[/\\]/).slice(-1);
const expectedArgs = ["exec", "--input-format", "stream-jsonrpc", "--output-format", "stream-jsonrpc"];
if (JSON.stringify(process.argv.slice(2)) !== JSON.stringify(expectedArgs) || process.env.FACTORY_API_KEY !== key) {
  process.exit(91);
}
appendFileSync("droid.pid", `${process.pid}\n`);

for await (const line of createInterface({ input: process.stdin })) {
  const request = JSON.parse(line);
  const base = {
    factoryApiVersion: request.factoryApiVersion,
    factoryProtocolVersion: request.factoryProtocolVersion,
    type: "response", jsonrpc: "2.0", id: request.id,
  };
  if (request.method === "droid.initialize_session") {
    if (line.includes(key) || realpathSync(request.params.cwd) !== process.cwd()) process.exit(92);
    if (mode === "timeout") continue;
    const code = mode === "rejected" ? -32001 : mode === "limited" ? -32603 : null;
    if (code !== null) {
      // Drive the actual SDK's error parsing. A provider could echo a secret in arbitrary fields.
      console.log(JSON.stringify({ ...base, error: { code, message: key, data: { secret: key, ...(mode === "limited" ? { reason: "model_rate_limited" } : {}) } } }));
    } else {
      console.log(JSON.stringify({ ...base, result: {
        sessionId: "fixture-droid-session", session: { messages: [] },
        settings: { modelId: "fixture", reasoningEffort: "low" },
      } }));
    }
  } else if (request.method === "droid.close_session") {
    appendFileSync("droid.pid", "closed\n");
    console.log(JSON.stringify({ ...base, result: {} }));
  } else {
    process.exit(93);
  }
}
