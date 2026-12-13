import { test } from "node:test";
import assert from "node:assert/strict";
import {
  geminiResidentAcpServers,
  geminiUnsupportedRemoteServers,
} from "../src/server/harness/gemini/resident-mcp.ts";
import type { ResidentMcpEntry } from "../src/server/harness/types.ts";

// A Gemini Resident's pinned set as `session/new` `mcpServers`. Isolation from the operator's own
// agy servers is the private `--gemini-dir` (`gemini-acp-launch.test.ts`), not a name allowlist.

const ENTRIES: ResidentMcpEntry[] = [
  { name: "plain", options: {}, shape: "stdio", command: "node", args: ["a.mjs"], env: { A: "1" } },
  { name: "launched", options: {}, shape: "launcher", command: "node", args: ["l.mjs", "--credential", "/c"], env: {} },
  { name: "remote", options: {}, shape: "http", transport: "http", url: "https://x.example/mcp", headers: { H: "v" } },
];

test("pinned entries render as ACP servers: stdio for local and launcher entries, the configured transport for remote ones", () => {
  assert.deepEqual(geminiResidentAcpServers(ENTRIES), [
    { name: "plain", command: "node", args: ["a.mjs"], env: [{ name: "A", value: "1" }] },
    { name: "launched", command: "node", args: ["l.mjs", "--credential", "/c"], env: [] },
    { type: "http", name: "remote", url: "https://x.example/mcp", headers: [{ name: "H", value: "v" }] },
  ]);
  assert.deepEqual(geminiUnsupportedRemoteServers(ENTRIES, { http: true, sse: false }), []);
  assert.deepEqual(geminiUnsupportedRemoteServers(ENTRIES, { sse: true }), ["remote"]);
  assert.deepEqual(geminiUnsupportedRemoteServers(ENTRIES, undefined), ["remote"]);
});
