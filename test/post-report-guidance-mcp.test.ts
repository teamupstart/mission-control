import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { REPORT_GUIDANCE, REPORT_GUIDANCE_RULES, effectiveReportStyle } from "../src/shared/reports.ts";
import { tempDir } from "./temp-root.mjs";

// The MCP child reads the operator's report guidance once, as it starts, and puts it in
// `post_report`'s description. The fixed half (progress goes to report_status, decisions are
// questions) always follows it. When the daemon does not answer, the child still starts, with
// the default guidance.
//
// Drives the real MCP server over stdio against stub daemons.

const home = tempDir("post-report-guidance-mcp-");
after(() => rmSync(home, { recursive: true, force: true }));

type Handler = (req: IncomingMessage, res: ServerResponse) => void;

/** A stub daemon and a connected MCP child that started against it. */
async function childAgainst(handler: Handler): Promise<{ description: string; seen: { path: string; token: string | undefined }[] }> {
  const seen: { path: string; token: string | undefined }[] = [];
  const daemon = createServer((req, res) => {
    const token = req.headers["x-harness-token"];
    seen.push({ path: req.url ?? "", token: typeof token === "string" ? token : undefined });
    handler(req, res);
  });
  await new Promise<void>((resolve) => daemon.listen(0, "127.0.0.1", resolve));
  const address = daemon.address();
  assert.ok(address && typeof address !== "string");
  const client = new Client({ name: "post-report-guidance-mcp", version: "1" });
  try {
    await client.connect(new StdioClientTransport({
      command: process.execPath,
      args: ["--import", "tsx", fileURLToPath(new URL("../src/mcp/server.ts", import.meta.url))],
      env: {
        ...process.env,
        MISSION_HOME: home,
        HARNESS_HOME: home,
        MISSION_API_TOKEN: "stub-token",
        MISSION_PORT: String(address.port),
        MISSION_SESSION_ID: "sdk:post-report-guidance-mcp",
      } as Record<string, string>,
      stderr: "inherit",
    }));
    const { tools } = await client.listTools();
    return { description: tools.find((tool) => tool.name === "post_report")?.description ?? "", seen };
  } finally {
    await client.close();
    daemon.closeAllConnections();
    await new Promise<void>((resolve) => daemon.close(() => resolve()));
  }
}

test("the tool's description carries the operator's guidance, then the fixed rules", async () => {
  const custom = "Only post a report when a pull request is ready for review.";
  const { description, seen } = await childAgainst((req, res) => {
    if (req.method === "GET" && req.url === "/mcp/reports/guidance") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ guidance: custom }));
      return;
    }
    res.writeHead(404).end("unexpected");
  });
  assert.ok(description.includes(`${custom} ${REPORT_GUIDANCE_RULES}`), description);
  assert.ok(!description.includes(REPORT_GUIDANCE), "the default is not also there");
  const read = seen.filter((request) => request.path === "/mcp/reports/guidance");
  assert.equal(read.length, 1, "read once, as the child starts");
  assert.equal(read[0]!.token, "stub-token", "with the machine token");
});

test("a daemon that never answers leaves the default guidance, and the child still starts", async () => {
  const started = Date.now();
  // Accepts the request and never responds: the child's own short timeout ends the wait.
  const { description, seen } = await childAgainst(() => undefined);
  assert.ok(description.includes(REPORT_GUIDANCE), description);
  assert.ok(seen.some((request) => request.path === "/mcp/reports/guidance"));
  assert.ok(Date.now() - started < 15_000, "the read is bounded");
});

test("a daemon that refuses the read leaves the default guidance", async () => {
  const { description } = await childAgainst((_req, res) => {
    res.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ error: "not found" }));
  });
  assert.ok(description.includes(REPORT_GUIDANCE), description);
});

test("when the daemon supplies a separate style field, the child appends it after custom guidance and fixed rules", async () => {
  const custom = "Only post a report when a migration finishes.";
  const style = effectiveReportStyle("concise");
  const { description } = await childAgainst((req, res) => {
    if (req.method === "GET" && req.url === "/mcp/reports/guidance") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ guidance: custom, style }));
      return;
    }
    res.writeHead(404).end("unexpected");
  });
  assert.ok(description.includes(`${custom} ${REPORT_GUIDANCE_RULES} ${style}`), description);
});

test("post_report exposes optional requestId in its MCP schema and forwards it to /mcp/reports", async () => {
  let postedBody: Record<string, unknown> | null = null;
  const daemon = createServer((req, res) => {
    if (req.method === "GET" && req.url === "/mcp/reports/guidance") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ guidance: REPORT_GUIDANCE }));
      return;
    }
    if (req.method === "POST" && req.url === "/mcp/reports") {
      let raw = "";
      req.setEncoding("utf8");
      req.on("data", (chunk) => { raw += chunk; });
      req.on("end", () => {
        postedBody = JSON.parse(raw) as Record<string, unknown>;
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({
          receipt: "Report r-1 posted to your operator's inbox.",
        }));
      });
      return;
    }
    res.writeHead(404).end("unexpected");
  });
  await new Promise<void>((resolve) => daemon.listen(0, "127.0.0.1", resolve));
  const address = daemon.address();
  assert.ok(address && typeof address !== "string");
  const client = new Client({ name: "post-report-request-id-mcp", version: "1" });
  try {
    await client.connect(new StdioClientTransport({
      command: process.execPath,
      args: ["--import", "tsx", fileURLToPath(new URL("../src/mcp/server.ts", import.meta.url))],
      env: {
        ...process.env,
        MISSION_HOME: home,
        HARNESS_HOME: home,
        MISSION_API_TOKEN: "stub-token",
        MISSION_PORT: String(address.port),
        MISSION_SESSION_ID: "sdk:post-report-guidance-mcp",
      } as Record<string, string>,
      stderr: "inherit",
    }));
    const { tools } = await client.listTools();
    const postReportTool = tools.find((tool) => tool.name === "post_report");
    assert.ok(postReportTool);
    const props = (postReportTool.inputSchema as { properties?: Record<string, unknown>; required?: string[] }).properties ?? {};
    const required = (postReportTool.inputSchema as { required?: string[] }).required ?? [];
    assert.ok("requestId" in props, "post_report schema declares optional requestId");
    assert.ok(!required.includes("requestId"), "requestId stays optional for standalone reports");

    await client.callTool({
      name: "post_report",
      arguments: { title: "Correlated report", body: "Summary.", requestId: "req-42" },
    });
    assert.equal(postedBody?.["requestId"], "req-42");
  } finally {
    await client.close();
    daemon.closeAllConnections();
    await new Promise<void>((resolve) => daemon.close(() => resolve()));
  }
});
