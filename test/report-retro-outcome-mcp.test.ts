import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { tempDir } from "./temp-root.mjs";

// The MCP child's half of `report_retro_outcome`: what it sends, and how it turns each daemon
// answer into a tool result. The tool and the retro skill's step are not gated, while the route is
// behind the `outcome-ledger` preview, so the preview being off must read as a quiet, non-error
// result and not as a failure the agent would relay. Drives the real MCP server over stdio against
// a stub daemon.

const home = tempDir("report-retro-outcome-mcp-");
let answer: { status: number; body: unknown } = { status: 200, body: {} };
const seen: Array<Record<string, unknown>> = [];
const daemon = createServer((req: IncomingMessage, res) => {
  let raw = "";
  req.on("data", (chunk: Buffer) => (raw += chunk.toString("utf8")));
  req.on("end", () => {
    if (req.method === "POST" && req.url === "/mcp/retros/outcome") {
      seen.push(raw ? JSON.parse(raw) : {});
      return res.writeHead(answer.status, { "content-type": "application/json" }).end(JSON.stringify(answer.body));
    }
    res.writeHead(404).end("unexpected");
  });
});
const client = new Client({ name: "report-retro-outcome-mcp", version: "1" });

before(async () => {
  await new Promise<void>((resolve) => daemon.listen(0, "127.0.0.1", resolve));
  const address = daemon.address();
  assert.ok(address && typeof address !== "string");
  await client.connect(new StdioClientTransport({
    command: process.execPath,
    args: ["--import", "tsx", fileURLToPath(new URL("../src/mcp/server.ts", import.meta.url))],
    env: {
      ...process.env,
      MISSION_HOME: home,
      HARNESS_HOME: home,
      MISSION_API_TOKEN: "stub-token",
      MISSION_PORT: String(address.port),
      MISSION_SESSION_ID: "sdk:report-retro-outcome-mcp",
    } as Record<string, string>,
    stderr: "inherit",
  }));
});
after(async () => {
  await client.close();
  await new Promise<void>((resolve) => daemon.close(() => resolve()));
  rmSync(home, { recursive: true, force: true });
});

async function report(args: Record<string, unknown>, daemonAnswer: typeof answer) {
  answer = daemonAnswer;
  const result = await client.callTool({ name: "report_retro_outcome", arguments: args });
  const text = (result.content as { type: string; text: string }[]).map((item) => item.text).join("\n");
  return { isError: Boolean(result.isError), text };
}

test("it sends the session evidence and only the claims given, never a task id", async () => {
  seen.length = 0;
  await report({ result: "committed", reviewId: "rv-1", commits: ["abcdef1"] }, { status: 200, body: { ok: true, outcomeId: "o-1", lessons: 1 } });
  await report({ result: "nothing-to-propose" }, { status: 200, body: { ok: true, outcomeId: "o-2", lessons: 0 } });
  const [committed, nothing] = seen;
  assert.equal(committed!.result, "committed");
  assert.equal(committed!.reviewId, "rv-1");
  assert.deepEqual(committed!.commits, ["abcdef1"]);
  assert.equal(committed!.sessionId, "sdk:report-retro-outcome-mcp");
  assert.equal(typeof committed!.cwd, "string");
  assert.equal("taskId" in committed!, false);
  assert.deepEqual(Object.keys(nothing!).sort(), ["cwd", "env", "result", "sessionId"]);
});

test("with the outcome-ledger preview off, the result is quiet and not an error", async () => {
  const off = await report(
    { result: "none-approved", reviewId: "rv-1" },
    { status: 404, body: { error: "This feature is disabled.", feature: "outcome-ledger" } },
  );
  assert.equal(off.isError, false);
  assert.match(off.text, /outcome ledger is off/);
  assert.match(off.text, /do not mention it/);
  assert.doesNotMatch(off.text, /did not record|404|disabled/);
});

test("another feature's 404, or a 404 for no session, is still an error", async () => {
  for (const body of [{ error: "no matching active session" }, { error: "This feature is disabled.", feature: "voice" }]) {
    const res = await report({ result: "nothing-to-propose" }, { status: 404, body });
    assert.equal(res.isError, true, JSON.stringify(body));
    assert.match(res.text, /did not record this retro outcome \(404\)/);
  }
});

test("a refusal is an error naming the reason and saying the commit is unaffected", async () => {
  const refused = await report(
    { result: "committed", reviewId: "rv-1", commits: ["abcdef1"] },
    { status: 409, body: { error: "review rv-1 was not answered by a human" } },
  );
  assert.equal(refused.isError, true);
  assert.match(refused.text, /\(409\).*not answered by a human/);
  assert.match(refused.text, /does not affect the commit or pull request/);
});

test("recorded, waiting and replayed reports each say what happened", async () => {
  assert.equal((await report({ result: "committed", reviewId: "rv", commits: ["abcdef1"] }, { status: 200, body: { ok: true, outcomeId: "o", lessons: 2 } })).text,
    "Mission Control recorded this retro outcome with 2 lessons.");
  assert.equal((await report({ result: "committed", reviewId: "rv", commits: ["abcdef1"] }, { status: 200, body: { ok: true, outcomeId: null, lessons: 1 } })).text,
    "Mission Control recorded this retro outcome with 1 lesson; it settles the task's ledger row when the task completes.");
  assert.equal((await report({ result: "dismissed", reviewId: "rv" }, { status: 200, body: { ok: true, replayed: true, outcomeId: "o", lessons: 0 } })).text,
    "Mission Control had already recorded this retro outcome.");
});
