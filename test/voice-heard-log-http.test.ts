import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import type { HeardEntry } from "../src/shared/voice-routing.ts";
import type { HeardLogPage, HeardLogStatus } from "../src/shared/voice-heard-log.ts";
import { act, app, applyFeatureFlagIntent, capture, listenerId, post, readHeard, registry, say, token, utterancePath, voiceStateStore }
  from "./helpers/voice-http.ts";
import { answers, put, question } from "./helpers/voice-question.ts";
import { voiceHostTimeUs } from "../src/server/voice/host-clock.ts";

const { openDb } = await import("../src/server/db.ts");

// The heard log through the voice routes: `GET /api/voice/heard` with and without a log query,
// its epoch, answers that settle without a card of their own, Clear log, Clear, the off switch,
// and the voice gate.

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
  const { epoch, ...rest } = status;
  assert.deepEqual(rest, { enabled: true, retentionDays: 7, maxEntries: 5000, stored: 0 });
  assert.equal(typeof epoch, "string");
  assert.equal("entries" in status, false);
  const started = Date.now();
  // Each capture heard 10 ms after the last, so the log's order is the order spoken.
  for (const [index, text] of ["Steve, check the build", "Yeah. Will, run the tests", "Okay."].entries()) {
    const response = await post(utterancePath(), { ...capture(text), capturedAt: started - 30 + index * 10 }, token);
    assert.deepEqual(await response.json(), { accepted: true });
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
  // Rows named by id, newest first, whatever lies between them.
  const named = await page(`?ids=${log.entries[2]!.id},${newest!.id},not-a-row`);
  assert.deepEqual(named.entries.map(row => row.id), [newest!.id, log.entries[2]!.id]);
  assert.equal(named.more, false);
  for (const bad of ["?limit=0", "?limit=501", "?since=yesterday", "?beforeId=x", "?ids=", "?ids=a,,b",
    "?ids=" + Array.from({ length: 101 }, (_, i) => "id" + i).join(",")]) {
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

test("the epoch changes on Clear and when a capture is saved below the newest row, and only then", async () => {
  const at = Date.now() - 1000;
  const sayAt = async (text: string, time: number) =>
    assert.deepEqual(await (await post(utterancePath(), { ...capture(text), capturedAt: time }, token)).json(), { accepted: true });
  const epoch = async () => (await heard()).log.epoch;
  const first = await epoch();
  await sayAt("Mm, first", at);
  await sayAt("Mm, second", at + 10);
  assert.equal(await epoch(), first);
  // Heard between the two, it lands among rows a reader may already hold.
  await sayAt("Mm, late", at + 5);
  const late = await epoch();
  assert.notEqual(late, first);
  await sayAt("Mm, third", at + 20);
  assert.equal(await epoch(), late);
  assert.equal((await request("/api/voice/heard/log", "DELETE")).status, 204);
  const logCleared = await epoch();
  assert.notEqual(logCleared, late);
  assert.equal((await request("/api/voice/heard", "DELETE")).status, 204);
  assert.notEqual(await epoch(), logCleared);
});

test("an answer's row settles with it when a correction took over its card and when the footer sent or cancelled it", async t => {
  const row = async (id: string) => (await page("?limit=50")).entries.find(entry => entry.id === id);
  // In-process requests resolve without the event loop turning, as it does between real ones, so
  // let each utterance's deferred update run before the next step.
  const spoken = async (text: string, id?: string) => {
    await say(text, id);
    await new Promise(resolve => setImmediate(resolve));
  };
  const settled = async (id: string, outcome: HeardEntry["outcome"]) => {
    await until(async () => (await row(id))?.outcome === outcome);
    assert.equal((await row(id))?.outcome, outcome, id);
  };
  // A correction rekeys the answer's card to its own id; the answer's row still settles.
  const corrected = question();
  await spoken("Steve, option B", "answer");
  await spoken("no, A", "correction");
  assert.equal(answers()[0]?.text, "SQLite");
  assert.equal((await act("correction", "send-now?source=card")).status, 200);
  assert.equal(registry.getReview(corrected.id)?.status, "answered");
  await settled("answer", "sent");
  assert.equal((await row("answer"))?.rule, "voice-answer");
  // A footer answer publishes no card at all.
  const footer = question("Which cache?");
  t.after(registry.voiceRouter!.openCards.connect("footer"));
  assert.equal((await put("/api/voice/open-cards", { windowId: "footer", focused: true,
    cards: [{ kind: "question", id: footer.id, focused: true }] })).status, 200);
  await spoken("Steve, option A", "footer-cancelled");
  await spoken("cancel");
  await settled("footer-cancelled", "cancelled");
  await spoken("Steve, option B", "footer-sent");
  assert.equal((await act("footer-sent", "send-now?windowId=footer")).status, 200);
  assert.equal(registry.getReview(footer.id)?.status, "answered");
  await settled("footer-sent", "sent");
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
