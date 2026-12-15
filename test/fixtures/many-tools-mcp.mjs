// A stdio MCP server with many tools, each with a realistic schema of roughly 900 tokens: the size
// of an operator's connector set (`test/copilot-claude-tool-search.test.ts`). No network, no model.
//
// `node many-tools-mcp.mjs <count> [calls-file]`. Tools are named `fixture_tool_0000` onwards.
// Every `tools/call` is appended to `calls-file` as one JSON line `{ name, arguments }`.
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";

const count = Number(process.argv[2] ?? 1500);
const callsFile = process.argv[3];

const filter = (index, key) => ({
  type: "string",
  description: `Filter ${key} for resource ${index}. Accepts a comma separated list of identifiers, a wildcard pattern such as "prod-*", or the literal "all". Values are matched case-insensitively against the canonical name, the display name and any alias recorded for the resource, so prefer the canonical name when it is known.`,
});

const tools = Array.from({ length: count }, (_, index) => ({
  name: `fixture_tool_${String(index).padStart(4, "0")}`,
  description: `Query fixture resource family ${index}. Returns a paginated list of matching records with their metadata, owners, tags, creation and modification timestamps, current health state and the links needed to open each record in its own console. Use the filters to narrow the result; omit them to list everything the caller can read. Results are sorted by last modification, newest first.`,
  inputSchema: {
    type: "object",
    properties: {
      ...Object.fromEntries(["service", "env", "team", "region", "owner", "status", "tag", "kind"].map((key) => [key, filter(index, key)])),
      from: { type: "string", format: "date-time", description: "Start of the time window, inclusive, as an ISO 8601 timestamp. Defaults to one hour before now." },
      to: { type: "string", format: "date-time", description: "End of the time window, exclusive, as an ISO 8601 timestamp. Defaults to now." },
      limit: { type: "integer", minimum: 1, maximum: 1000, description: "Most records to return in one page. Defaults to 50." },
      cursor: { type: "string", description: "Opaque cursor from a previous page's next_cursor, to fetch the following page." },
      sort: { type: "string", enum: ["modified_desc", "modified_asc", "name_asc", "name_desc"], description: "Order of the returned records." },
    },
    additionalProperties: false,
  },
}));

const send = (message) => process.stdout.write(`${JSON.stringify(message)}\n`);

createInterface({ input: process.stdin }).on("line", (line) => {
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  if (message.id === undefined) return;
  const reply = (result) => send({ jsonrpc: "2.0", id: message.id, result });
  switch (message.method) {
    case "initialize":
      reply({ protocolVersion: message.params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "many-tools", version: "1.0.0" } });
      return;
    case "tools/list":
      reply({ tools });
      return;
    case "tools/call":
      if (callsFile) appendFileSync(callsFile, `${JSON.stringify({ name: message.params?.name, arguments: message.params?.arguments ?? {} })}\n`);
      reply({ content: [{ type: "text", text: `records for ${message.params?.name}` }] });
      return;
    default:
      send({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "method not found" } });
  }
});
