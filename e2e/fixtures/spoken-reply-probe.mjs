// Deterministic responders call the same stdio server or installed extension tool as the harness.
// A second connection retries the proposal before either connection writes a final.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import assert from "node:assert/strict";
import { parse } from "smol-toml";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

export function codexDescriptor() {
  const config = process.argv.filter(arg => arg.startsWith("mcp_servers.mission-control.")).join("\n");
  return parse(config).mcp_servers["mission-control"];
}

export function stdioBridge(descriptor, name = "spoken_reply") {
  return async () => {
    const client = new Client({ name: "fixture-responder", version: "1" });
    await client.connect(new StdioClientTransport({ ...descriptor, env: { ...process.env, ...descriptor.env }, stderr: "ignore" }));
    return {
      call: async args => {
        const result = await client.callTool({ name, arguments: args });
        const text = result.content[0]?.text;
        if (result.isError) throw new Error(text);
        return text;
      },
      close: () => client.close(),
    };
  };
}

export function piBridge(extension, context) {
  const handlers = new Map();
  const tools = new Map();
  extension({ on: (name, handler) => handlers.set(name, handler), registerTool: tool => tools.set(tool.name, tool) });
  const emit = (type, fields = {}) => handlers.get(type)?.({ type, ...fields }, { getContextUsage: () => null, ...context });
  return { emit, connect: async () => {
    await emit("session_start", { reason: "resume" });
    const spoken = tools.get("spoken_reply");
    assert.ok(spoken, "installed extension registered spoken_reply");
    return {
      call: async args => (await spoken.execute("fixture-call", args)).content[0].text,
      close: async () => {}, // session_start replaces the client behind the registered tool.
    };
  } };
}

/** The probe's spoken answers, one per long level: three sentences at Detailed, eight at Extended. */
export const DETAILED_PROBE_ANSWER = "The probe passed. Every check ran on the current build. Nothing is blocked.";
export const EXTENDED_PROBE_ANSWER = "The probe passed. Every check ran on the current build. The unit shard finished first. " +
  "The browser shard followed it. Lint found nothing to fix. The build was clean. The smoke checks passed too. Nothing is blocked.";

export async function probeFinal(prompt, connect, waitForInput) {
  const id = /\[mission-control:(?:spoken-reply request|request id)=([^\]]+)\]/u.exec(prompt)?.[1];
  assert.ok(id, "runtime received a marked operator prompt");
  const kind = prompt.includes("Did the probe pass?") ? "information" : "work";
  const takeaway = prompt.includes("Answer in Japanese.") ? "テストは成功しました"
    : prompt.includes("Use a standalone dash.") ? "Build passed - deploy next."
    : prompt.includes("Use the recorded command.") ? "Steve, check the build." : "The probe passed.";
  const multiSentenceWritten = prompt.includes("Include full verification notes.")
    ? "The probe passed. Every unit check finished cleanly. Staging smoke verification ran across all shards. However, nightly archival still needs manual review."
    : null;
  const writtenAnswer = multiSentenceWritten ?? (waitForInput ? "The probe passed on the current build." : takeaway);
  // While Replies are filed in the inbox the request line asks whether the takeaway carries the
  // whole reply. The single-sentence probe answer equals its takeaway; the multi-sentence variant
  // leaves extra details in the written text so covers is false.
  const covers = prompt.includes("Set covers to true only if your spoken version carries the whole reply.")
    ? !multiSentenceWritten
    : undefined;
  // While Spoken answer length asks for a Detailed or Extended answer, the probe writes one for listening.
  const spokenAnswer = !prompt.includes("Also give a spokenAnswer") ? undefined
    : prompt.includes("spokenAnswer of eight to ten sentences") ? EXTENDED_PROBE_ANSWER : DETAILED_PROBE_ANSWER;
  const args = { requestId: id, kind, final: true, writtenAnswer, takeaway, ...(covers !== undefined && { covers }), ...(spokenAnswer && { spokenAnswer }) };
  const receiptLine = result => result.match(/\[mission-control:final receipt=[0-9a-f-]+\]$/u)?.[0];
  const writtenFinal = marker => marker ? writtenAnswer + "\n\n" + marker : writtenAnswer;
  if (waitForInput) {
    const bridge = await connect();
    try {
      const instruction = await bridge.call(args);
      const sawInput = await waitForInput(instruction);
      // Act on the original response. A plain instruction with no conditional call
      // produces a plain final, even after the fixture receives a steer.
      const requestedCall = /If another input arrives .*?call spoken_reply .*? with (\{[^\n]+\}) and follow/u.exec(instruction);
      const finalInstruction = sawInput && requestedCall ? await bridge.call(JSON.parse(requestedCall[1])) : instruction;
      return writtenFinal(receiptLine(finalInstruction));
    } finally { await bridge.close(); }
  }
  if (prompt.startsWith("Fix CI for the spoken adapter probe") && prompt.includes("kind work and final false")) {
    const bridge = await connect();
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        assert.match(await bridge.call({ requestId: id, kind, final: false }), /^Continue the task/);
      }
    } finally { await bridge.close(); }
    const release = join(process.env.MC_E2E_RECORD_DIR, "release-work-final");
    const deadline = performance.now() + 30_000;
    while (!existsSync(release)) {
      if (performance.now() >= deadline) throw new Error("Timed out waiting for release-work-final");
      await delay(50);
    }
  }
  let marker;
  for (let connection = 0; connection < 2; connection++) {
    const bridge = await connect();
    try {
      await assert.rejects(() => bridge.call({ ...args, requestId: "missing-probe-request" }));
      const result = await bridge.call(args);
      const line = receiptLine(result);
      if (!line) assert.match(result, /^Write your full final answer as usual/);
      if (connection) assert.equal(line, marker, "reconnected proposal returned the original receipt");
      marker = line;
    } finally { await bridge.close(); }
  }
  return writtenFinal(marker);
}
