#!/usr/bin/env node
// Stand in for the executable across the version probe, Codex MCP list and both SDK streams.
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";

// Codex passes --cd instead of spawning in the requested working directory.
process.chdir(import.meta.dirname);
const fixture = JSON.parse(readFileSync("capabilities.json", "utf8"));
const record = (step) => appendFileSync("launches.log", step + "\n");
const args = process.argv.slice(2);
if (args[0] === "--version") {
  record("version");
  console.log(fixture.version);
} else if (args.slice(0, 3).join(" ") === "mcp list --json") {
  record("mcp list");
  if (fixture.holdInventory) await delay(30_000); // Outlast the probe timeout unless aborted.
  if (fixture.inventoryError) {
    console.error(fixture.inventoryError);
    process.exit(1);
  }
  console.log(JSON.stringify(fixture.servers));
} else if (args[0] === "exec") {
  record("session");
  const schema = args.indexOf("--output-schema");
  if (schema >= 0) writeFileSync("outbound-schema.json", readFileSync(args[schema + 1]));
  console.log(JSON.stringify({
    type: "item.completed", item: { type: "agent_message", text: JSON.stringify(fixture.reply) },
  }));
  console.log(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 1, output_tokens: 1 } }));
} else {
  record("session");
  writeFileSync("session-argv.json", JSON.stringify(args));
  for await (const line of createInterface({ input: process.stdin })) {
    const frame = JSON.parse(line);
    if (frame.type === "control_request") {
      if (frame.request.subtype === "initialize" && frame.request.jsonSchema)
        writeFileSync("outbound-schema.json", JSON.stringify(frame.request.jsonSchema));
      console.log(JSON.stringify({
        type: "control_response",
        response: { subtype: "success", request_id: frame.request_id, response: {} },
      }));
    } else if (frame.type === "user") {
      record("init");
      console.log(JSON.stringify({
        type: "system", subtype: "init", tools: fixture.tools,
        mcp_servers: [{ name: "repository", status: "connected" }],
      }));
      // A provider offering a verdict cannot rescue a mismatched inventory.
      console.log(JSON.stringify({
        type: "result", subtype: "success", is_error: false,
        // A returned reply can lack its structured verdict altogether.
        ...(fixture.omitStructuredOutput ? {} : { structured_output: fixture.reply ?? { result: { kind: "persona_verdict", verdict: fixture.verdict } } }),
        usage: { input_tokens: 1, output_tokens: 1 }, total_cost_usd: 0,
      }));
      break;
    }
  }
}
