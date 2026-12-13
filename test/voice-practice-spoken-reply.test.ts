import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdirSync, realpathSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage } from "node:http";
import { join } from "node:path";
import { createInterface } from "node:readline";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  anchorOperatorRequest, claimNextPendingTurn, createPendingTurn, openDb, retireDeliveredPendingTurnKey,
} from "../src/server/db.ts";
import { sessionMessages } from "../src/server/harness/index.ts";
import { claudeProjectDir } from "../src/server/harness/claude/project-dir.ts";
import { injectionFingerprint } from "../src/server/injections.ts";
import {
  scanWrittenReplies, stageWrittenReply, type WrittenFinal, type WrittenFinalEvidence,
} from "../src/server/voice/direct-answer-records.ts";
import { finalReceiptLine, SpokenReplyInputSchema, withRequestLine } from "../src/shared/voice-direct-answers.ts";
import { voicePracticeIntent } from "../src/shared/voice-practice.ts";
import { mkSession } from "./helpers/session-fixture.ts";
import { tempDir } from "./temp-root.mjs";

// The voice practice agent's "Hear the answer" step (docs/voice.md, "The practice agents"). The
// agent files its takeaway through `spoken_reply` and writes its reply as told; the daemon speaks
// the takeaway only once its periodic reader (`scanWrittenReplies`) settles that written final
// from the native transcript. Echo's reply was written without the `end_turn` stop reason every
// Claude final carries, so it was never settled and never spoken, while residents' replies were.

const AGENT = fileURLToPath(new URL("../src/server/voice-practice/agent.ts", import.meta.url));
const TSCONFIG = fileURLToPath(new URL("../tsconfig.json", import.meta.url));
// Resolved here: the agent runs in its own working directory, outside this checkout.
const TSX = import.meta.resolve("tsx");

/**
 * A stand-in for Mission Control's MCP server. `spoken_reply` is forwarded to this test, which
 * stages it as the daemon's `/mcp/spoken-reply` route does and answers with the tool's words.
 */
const STUB_MCP = `
import { createInterface } from "node:readline";
createInterface({ input: process.stdin }).on("line", async line => {
  const message = JSON.parse(line);
  if (message.id === undefined) return;
  let result = { protocolVersion: "2025-06-18", capabilities: {}, serverInfo: { name: "stub", version: "1" } };
  if (message.method === "tools/call") {
    const res = await fetch(process.env.STUB_URL, { method: "POST", body: JSON.stringify(message.params) });
    result = { content: [{ type: "text", text: await res.text() }] };
  }
  process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }) + "\\n");
});
`;

async function body(req: IncomingMessage): Promise<string> {
  let text = "";
  for await (const chunk of req) text += String(chunk);
  return text;
}

test("the practice agent's answer settles as a written final, so its spoken takeaway can play", async () => {
  const root = tempDir("voice-practice-spoken-reply-");
  const home = join(root, "home");
  const cwd = join(root, "work");
  mkdirSync(home);
  mkdirSync(cwd);
  const stub = join(root, "stub-mcp.mjs");
  writeFileSync(stub, STUB_MCP);

  // Claude names its project directory from the resolved working directory.
  const physical = realpathSync(cwd);
  const session = mkSession({ id: "sdk:voice-practice-echo", agent: "claude", cwd: physical, agentSessionId: null });
  const identity = "episode-echo";
  const registry = {
    sessionIds: () => [session.id].values(),
    getSession: (id: string) => id === session.id ? session : undefined,
    operatorReplyIdentity: () => identity,
  };
  const transcript = () => sessionMessages(session)!;

  const calls: unknown[] = [];
  const daemon = createServer((req, res) => {
    void body(req).then(text => {
      const { arguments: input } = JSON.parse(text) as { arguments: unknown };
      calls.push(input);
      const outcome = stageWrittenReply(session.id, identity, SpokenReplyInputSchema.parse(input), transcript(), session.agentSessionId);
      res.end(outcome && "instruction" in outcome && outcome.receipt
        ? `After the complete written answer, add a blank line and this final line: ${finalReceiptLine(outcome.receipt)}`
        : `Write your full final answer as usual. (${JSON.stringify(outcome)})`);
    });
  });
  await new Promise<void>(resolve => daemon.listen(0, "127.0.0.1", resolve));
  const address = daemon.address();
  assert.ok(address && typeof address === "object");

  const mcpConfig = JSON.stringify({ mcpServers: { "mission-control": { command: process.execPath, args: [stub],
    env: { STUB_URL: `http://127.0.0.1:${address.port}/` } } } });
  const child = spawn(process.execPath, ["--import", TSX, AGENT, "--output-format", "stream-json", "--mcp-config", mcpConfig], {
    cwd, env: { ...process.env, HOME: home, TSX_TSCONFIG_PATH: TSCONFIG }, stdio: ["pipe", "pipe", "inherit"],
  });
  const exited = new Promise(resolve => child.once("exit", resolve));
  const results: ((frame: { session_id: string }) => void)[] = [];
  createInterface({ input: child.stdout }).on("line", line => {
    const frame = JSON.parse(line) as { type?: string; session_id: string };
    if (frame.type === "result") results.shift()?.(frame);
  });
  const turn = (text: string) => new Promise<{ session_id: string }>(resolve => {
    results.push(resolve);
    child.stdin.write(`${JSON.stringify({ type: "user", message: { role: "user", content: text } })}\n`);
  });

  try {
    // Turn one: the greeting, after which the session's transcript exists.
    session.agentSessionId = (await turn(voicePracticeIntent("agent", "Echo"))).session_id;
    session.transcriptPath = join(claudeProjectDir(physical, join(home, ".claude", "projects")), `${session.agentSessionId}.jsonl`);

    // Turn two: the step's words as delivered (routing takes the address, "Echo,", off).
    const requestId = "practice-hear-the-answer";
    const words = "What time is it on the moon? Answer aloud.";
    const prompt = withRequestLine(words, requestId, { explicit: true });
    createPendingTurn({ noteKey: session.id, id: requestId, text: words, now: 1, operatorTarget: { sessionId: session.id, answerPolicy: "explicit" } });
    const claimed = claimNextPendingTurn(session.id, 2)!;
    const snapshot = transcript().read.snapshot!(session.transcriptPath)!;
    anchorOperatorRequest(requestId, claimed.revision, snapshot.fileId!, snapshot.size, injectionFingerprint(prompt));
    assert.equal(retireDeliveredPendingTurnKey(requestId, claimed.revision, 3, null, session.id, identity), session.id);
    openDb().prepare("UPDATE operator_request_deliveries SET delivered_at = ? WHERE request_id = ?").run(Date.now(), requestId);
    await turn(prompt);

    assert.equal(calls.length, 1, "the agent called spoken_reply once");
    assert.match((calls[0] as { takeaway: string }).takeaway, /forty-two/u);

    const finals: { requestId: string; evidence: WrittenFinalEvidence; final: WrittenFinal }[] = [];
    scanWrittenReplies(registry, (_sessionId, settled, evidence, final) => finals.push({ requestId: settled, evidence, final }));
    assert.equal(finals.length, 1, "the daemon's reader settles the agent's written final");
    assert.equal(finals[0]!.requestId, requestId);
    assert.match(finals[0]!.final.text, /forty-two/u);
  } finally {
    child.stdin.end();
    await exited;
    daemon.close();
  }
});
