import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import type { HeardEntry } from "../src/shared/voice-routing.ts";
import type { HeardLogPage, HeardLogStatus } from "../src/shared/voice-heard-log.ts";
import { app, applyFeatureFlagIntent, capture, listenerId, post, readHeard, say, token, utterancePath, voiceStateStore } from "./helpers/voice-http.ts";
import { voiceHostTimeUs } from "../src/server/voice/host-clock.ts";

const { openDb } = await import("../src/server/db.ts");

// The heard log through the voice routes: `GET /api/voice/heard` with and without a log query,
// Clear log, Clear, the off switch, and the voice gate.

const request = (path: string, method = "GET", body?: unknown) => app.request(path, {
  method, headers: { host: "localhost", ...(body === undefined ? {} : { "content-type": "application/json" }) },
  ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
const heard = async (query = "") => (await (await request("/api/voice/heard" + query)).json()) as
  { entries: HeardEntry[]; log: HeardLogStatus | HeardLogPage };
const page = async (query: string) => (await heard(query)).log as HeardLogPage;
const until = async (check: () => Promise<boolean>) => {
  for (let i = 0; i < 250 && !await check(); i++) await new Promise(resolve => setTimeout(resolve, 20));
};

beforeEach(() => openDb().exec("DELETE FROM voice_heard_log"));
afterEach(async () => { await request("/api/voice/config", "PUT", { heardLog: true }); });

test("every heard utterance is logged with its mode and nearest name, and the log pages by since, before and limit", async () => {
  const status = (await heard()).log;
  assert.deepEqual(status, { enabled: true, retentionDays: 7, maxEntries: 5000, stored: 0 });
  assert.equal("entries" in status, false);
  const started = Date.now();
  for (const text of ["Steve, check the build", "Yeah. Will, run the tests", "Okay."]) {
    assert.deepEqual(await (await say(text)).json(), { accepted: true });
  }
  // The row follows the card past its cancel window to the outcome the outbox reports.
  await until(async () => (await page("?limit=10")).entries.some(row => row.outcome === "queued"));
  const log = await page("?limit=10");
  // The log is paged alone: all three are still in memory too, and the page holds them all.
  assert.equal(log.stored, 3);
  assert.equal(log.more, false);
  assert.deepEqual(log.entries.map(row => [row.text, row.mode, row.outcome, row.rule, row.closest]), [
    ["Okay.", "always-on", "ignored", "no-name", null],
    ["Yeah. Will, run the tests", "always-on", "ignored", "no-name", { name: "Will", position: 2, match: "exact" }],
    ["Steve, check the build", "always-on", "queued", "exact", { name: "Steve", position: 1, match: "exact" }],
  ]);
  const [newest, middle] = log.entries;
  const older = await page(`?limit=1&before=${newest!.time}&beforeId=${encodeURIComponent(newest!.id)}`);
  assert.deepEqual(older.entries.map(row => row.id), [middle!.id]);
  assert.equal(older.more, true);
  assert.equal((await page(`?since=${Date.now() + 60_000}`)).entries.length, 0);
  assert.equal((await page(`?since=${started - 60_000}&limit=2`)).entries.length, 2);
  for (const bad of ["?limit=0", "?limit=501", "?since=yesterday", "?beforeId=x"]) {
    assert.equal((await request("/api/voice/heard" + bad)).status, 400, bad);
  }
});

test("a capture made by holding the Push-to-talk key is logged as push-to-talk, and so is a capture-limit during the hold", async t => {
  assert.equal((await request("/api/voice/config", "PUT", { listeningMode: "push-to-talk" })).status, 200);
  t.after(async () => { await request("/api/voice/config", "PUT", { listeningMode: "always-on" }); });
  const headers = { "x-harness-token": token, "x-voice-listener-id": listenerId };
  const poll = () => app.request("/voice/listener/directive", { headers });
  const { pushToTalkSession, configuredHotkey } = voiceStateStore.state();
  const report = (down: boolean, at: number) => post("/voice/shell-report", {
    pushToTalkSession, registeredHotkey: configuredHotkey, capabilities: { hotkey: { available: true } },
    reportedAtHostUs: at, pushToTalk: down,
    ...(down ? { pushToTalkPressedAtHostUs: at } : { pushToTalkReleasedAtHostUs: at }),
  }, token);
  await report(true, voiceHostTimeUs());
  const revision = (await poll()).headers.get("x-voice-held-revision");
  assert.ok(revision);
  assert.equal(voiceStateStore.state().mode, "push-to-talk");
  // A capture overflows while the key is held. The router records it without a mode of its own,
  // so the log takes the mode from the voice state, as the routes map it.
  const overflow = await post("/voice/listener/speech?revision=" + encodeURIComponent(revision),
    { phase: "capture-limit", speechStartUs: voiceHostTimeUs() }, token);
  assert.deepEqual(await overflow.json(), { accepted: true });
  const start = voiceHostTimeUs();
  await new Promise(resolve => setTimeout(resolve, 5));
  const up = voiceHostTimeUs();
  await report(false, up);
  assert.equal(voiceStateStore.state().mode, "waiting-for-key");
  const utterance = await app.request(utterancePath(revision), { method: "POST", headers: {
    ...headers, host: "localhost", "content-type": "application/json",
    "x-voice-capture-start-host-us": String(start), "x-voice-capture-end-host-ms": String(Math.floor(up / 1000)),
  }, body: JSON.stringify(capture("Steve, held to talk", "held-capture")) });
  assert.deepEqual(await utterance.json(), { accepted: true });
  const rows = (await page("?limit=10")).entries;
  assert.deepEqual(rows.map(row => [row.id === "held-capture" ? row.text : row.rule, row.mode]), [
    ["Steve, held to talk", "push-to-talk"],
    ["capture-limit", "push-to-talk"],
  ]);
});

test("a page cursor splits captures heard in the same millisecond without skipping or repeating one", async () => {
  const at = Date.now() - 1000;
  for (const id of ["tie-a", "tie-b", "tie-c"]) {
    const response = await post(utterancePath(), { ...capture("Same moment " + id, id), capturedAt: at }, token);
    assert.deepEqual(await response.json(), { accepted: true });
  }
  const first = await page(`?since=${at}&limit=2`);
  assert.deepEqual(first.entries.map(row => row.id), ["tie-c", "tie-b"]);
  assert.equal(first.more, true);
  const rest = await page(`?since=${at}&limit=2&before=${at}&beforeId=tie-b`);
  assert.deepEqual(rest.entries.map(row => row.id), ["tie-a"]);
  assert.equal(rest.more, false);
});

test("Clear log deletes the stored log only, and Clear deletes both", async () => {
  await say("Steve, check the build");
  await say("Mm. Will.");
  assert.equal((await page("?limit=5")).stored, 2);
  assert.equal((await request("/api/voice/heard/log", "DELETE")).status, 204);
  assert.equal((await page("?limit=5")).entries.length, 0);
  assert.equal((await readHeard()).length, 2);
  await say("Yeah. Bill, check the logs");
  assert.equal((await page("?limit=5")).stored, 1);
  assert.equal((await request("/api/voice/heard", "DELETE")).status, 204);
  assert.equal((await readHeard()).length, 0);
  assert.equal((await heard()).log.stored, 0);
});

test("with the heard log off new speech stays in memory only, and stored entries are still readable", async () => {
  await say("Before the switch");
  assert.equal((await request("/api/voice/config", "PUT", { heardLog: false })).status, 200);
  const config = await (await request("/api/voice/config")).json() as { config: { heardLog: boolean } };
  assert.equal(config.config.heardLog, false);
  await say("After the switch");
  assert.deepEqual((await readHeard()).map(entry => entry.text).slice(0, 2), ["After the switch", "Before the switch"]);
  const log = await page("?limit=5");
  assert.equal(log.enabled, false);
  assert.deepEqual(log.entries.map(row => row.text), ["Before the switch"]);
});

test("the heard log routes are behind the voice preview", async () => {
  applyFeatureFlagIntent({ kind: "flag", id: "voice", enabled: false });
  try {
    for (const [path, method] of [["/api/voice/heard?limit=5", "GET"], ["/api/voice/heard/log", "DELETE"]] as const) {
      assert.equal((await request(path, method)).status, 404, `${method} ${path}`);
    }
  } finally {
    applyFeatureFlagIntent({ kind: "flag", id: "voice", enabled: true });
  }
});
