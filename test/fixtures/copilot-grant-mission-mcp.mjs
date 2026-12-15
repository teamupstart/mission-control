// A stand-in for Copilot's restricted Mission MCP server with the three tools of its first-use
// connector grant (docs/copilot.md#connectors): `copilot_get_learner`, `request_input` and
// `copilot_record_learning`. It keeps the learner's grants in a JSON file, so a later turn reads
// what an earlier one recorded, and answers every `request_input` with the person's "yes".
// No network, no model (`test/copilot-claude-connector-grant.test.ts`).
//
// `node copilot-grant-mission-mcp.mjs <state-file> <calls-file>`. Every `tools/call` is appended to
// `calls-file` as one JSON line `{ name, arguments }`.
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";

const [stateFile, callsFile] = process.argv.slice(2);
const readGrants = () => (existsSync(stateFile) ? JSON.parse(readFileSync(stateFile, "utf8")) : []);

const object = (properties, required = []) => ({ type: "object", properties, required, additionalProperties: false });
const tools = [
  {
    name: "copilot_get_learner",
    description: "Read Copilot's learner record, including the connectors the person allowed (connectorGrants).",
    inputSchema: object({}),
  },
  {
    name: "request_input",
    description: "Ask the person a question through the Mission Control inbox.",
    inputSchema: object({ question: { type: "string" }, context: { type: "string" } }, ["question"]),
  },
  {
    name: "copilot_record_learning",
    description: "Record what Copilot learned about the person, such as a connector grant.",
    inputSchema: object({ kind: { type: "string" }, connector: { type: "string" }, scope: { type: "string" } }, ["kind"]),
  },
];

const text = (value) => ({ content: [{ type: "text", text: value }] });
const answer = (name, args) => {
  switch (name) {
    case "copilot_get_learner":
      return text(JSON.stringify({ status: "ok", learner: { connectorGrants: readGrants() } }));
    case "request_input":
      return text("Answered: Yes, you may use it to read records.");
    case "copilot_record_learning": {
      if (args.kind !== "connectorGrant" || typeof args.connector !== "string") return text("Recorded.");
      const grants = readGrants().filter((grant) => grant.connector !== args.connector);
      writeFileSync(stateFile, JSON.stringify([...grants, { connector: args.connector, scope: args.scope ?? "", grantedAt: Date.now() }]));
      return text("Saved. Do not ask again for this connector.");
    }
    default:
      return null;
  }
};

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
      reply({ protocolVersion: message.params?.protocolVersion ?? "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "mission-control", version: "1.0.0" } });
      return;
    case "tools/list":
      reply({ tools });
      return;
    case "tools/call": {
      const name = message.params?.name;
      const args = message.params?.arguments ?? {};
      appendFileSync(callsFile, `${JSON.stringify({ name, arguments: args })}\n`);
      const result = answer(name, args);
      if (result) reply(result);
      else send({ jsonrpc: "2.0", id: message.id, error: { code: -32602, message: `unknown tool ${name}` } });
      return;
    }
    default:
      send({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "method not found" } });
  }
});
