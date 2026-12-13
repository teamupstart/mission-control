import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { say, sayAccepted } from "../e2e/fixtures/voice.ts";
import { VOICE_FOCUS_UNCONFIRMED_HEADER } from "../src/shared/voice.ts";
import { tempDir } from "./temp-root.mjs";

interface ScriptedReply { status?: number; body: string; focusUnconfirmed?: boolean }

/**
 * A stand-in for the daemon's listener routes: hellos and directives always succeed, and each
 * `POST /voice/utterances` takes the next scripted reply (repeating the last one).
 */
async function scriptedDaemon(t: TestContext, replies: ScriptedReply[]) {
  const home = tempDir("e2e-voice-say-");
  writeFileSync(join(home, "token"), "fixture-token\n");
  const utterances: Array<{ id: string; text: string }> = [];
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const path = (request.url ?? "").split("?")[0];
      if (path === "/voice/listener/hello") return response.writeHead(200).end("{}");
      if (path === "/voice/listener/directive") {
        return response.writeHead(200, { "content-type": "application/json" })
          .end(JSON.stringify({ revision: "rev-" + utterances.length }));
      }
      if (path === "/voice/utterances") {
        utterances.push(JSON.parse(Buffer.concat(chunks).toString("utf8")) as { id: string; text: string });
        const reply = replies[Math.min(utterances.length, replies.length) - 1]!;
        const headers: Record<string, string> = { "content-type": "application/json" };
        if (reply.focusUnconfirmed) headers[VOICE_FOCUS_UNCONFIRMED_HEADER] = "1";
        return response.writeHead(reply.status ?? 200, headers).end(reply.body);
      }
      response.writeHead(404).end();
    });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  t.after(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }));
  return { daemon: { home, baseURL: `http://127.0.0.1:${(server.address() as AddressInfo).port}` }, utterances };
}

const accepted = JSON.stringify({ accepted: true });
const refused = JSON.stringify({ accepted: false });

test("say retries a focus-unconfirmed refusal with the same utterance until it is accepted", async t => {
  const { daemon, utterances } = await scriptedDaemon(t, [
    { body: refused, focusUnconfirmed: true },
    { body: accepted },
  ]);
  const response = await say(daemon, "Before the read failure");
  assert.deepEqual(await response.json(), { accepted: true });
  assert.equal(utterances.length, 2);
  assert.equal(utterances[1]!.id, utterances[0]!.id);
  assert.equal(utterances[1]!.text, "Before the read failure");
});

test("say returns the third focus-unconfirmed refusal instead of retrying forever", async t => {
  const { daemon, utterances } = await scriptedDaemon(t, [{ body: refused, focusUnconfirmed: true }]);
  const response = await say(daemon, "Never confirmed");
  assert.equal(response.headers.get(VOICE_FOCUS_UNCONFIRMED_HEADER), "1");
  assert.deepEqual(await response.json(), { accepted: false });
  assert.equal(utterances.length, 3);
});

test("say returns any other refusal at once, for specs that expect it", async t => {
  const { daemon, utterances } = await scriptedDaemon(t, [{ body: refused }]);
  assert.deepEqual(await (await say(daemon, "Over capacity")).json(), { accepted: false });
  assert.equal(utterances.length, 1);
});

test("sayAccepted resolves when the daemon accepts", async t => {
  const { daemon } = await scriptedDaemon(t, [{ body: accepted }]);
  await sayAccepted(daemon, "Taken");
});

test("sayAccepted names the phrase and the reply when the daemon refuses", async t => {
  const { daemon } = await scriptedDaemon(t, [{ body: refused }]);
  await assert.rejects(sayAccepted(daemon, "Before the read failure"),
    { message: 'The daemon did not accept the utterance "Before the read failure": HTTP 200 {"accepted":false}' });
});

test("sayAccepted reports a focus probe that never confirmed", async t => {
  const { daemon } = await scriptedDaemon(t, [{ body: refused, focusUnconfirmed: true }]);
  await assert.rejects(sayAccepted(daemon, "Unfocused"), {
    message: 'The daemon did not accept the utterance "Unfocused": HTTP 200 {"accepted":false} (dictation focus unconfirmed after 3 attempts)',
  });
});

test("sayAccepted fails on a non-2xx reply even when its body claims acceptance", async t => {
  const { daemon } = await scriptedDaemon(t, [{ status: 503, body: accepted }]);
  await assert.rejects(sayAccepted(daemon, "Daemon stopping"),
    { message: 'The daemon did not accept the utterance "Daemon stopping": HTTP 503 {"accepted":true}' });
});

test("sayAccepted fails on a reply that is not JSON", async t => {
  const { daemon } = await scriptedDaemon(t, [{ body: "<html>oops</html>" }]);
  await assert.rejects(sayAccepted(daemon, "Garbled"),
    { message: 'The daemon did not accept the utterance "Garbled": HTTP 200 <html>oops</html>' });
});
