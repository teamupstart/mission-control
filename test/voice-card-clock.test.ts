import assert from "node:assert/strict";
import test from "node:test";
import type { VoiceCard } from "../src/shared/voice-routing.ts";
import { probeVoiceCardClock, receiveVoiceCard, refineVoiceCardClock, VOICE_CARD_CLOCK_TIGHT_MS, VoiceCardClock, voiceCountdownSeconds } from "../src/web/lib/voice-card-clock.ts";

test("a reconnect and a clock refinement share the first receipt's cap for the same window", () => {
  const card: VoiceCard = { id: "one", state: "pending", deadline: 24_000, windowMs: 4000,
    parts: [], candidates: [], openQuestions: 0, reason: "exact" };
  const first = receiveVoiceCard(card, { receivedAt: 1000, offset: -16_000, uncertain: true });
  assert.equal(first.localDeadline, 5000);
  const reconnect = receiveVoiceCard(card, { receivedAt: 2800, offset: -17_000, uncertain: true }, first);
  assert.equal(reconnect.localDeadline, 5000);
  const refined = receiveVoiceCard(reconnect, { receivedAt: 3500, offset: -19_500, uncertain: false }, reconnect);
  assert.equal(refined.localDeadline, 4500);
  const later = receiveVoiceCard({ ...card, deadline: 30_000 }, { receivedAt: 8000, offset: -15_000, uncertain: true }, first);
  assert.equal(later.localDeadline, 12_000);
});

test("a stream spanning a backward daemon clock step moves its bounds while a new connection keeps the clock", () => {
  const clock = new VoiceCardClock();
  const initial = clock.observeStream(1000, 1005, 100_000, 100_002);
  const afterStep = clock.observeStream(1000, 3005, 40_000, 42_002);
  assert.equal(afterStep.offset, initial.offset + 60_000);
  const reconnect = clock.observeStream(6000, 6005, 45_000, 45_002);
  assert.equal(reconnect.offset, afterStep.offset);
});

test("a probe across a backward step of the page clock is dropped instead of replacing a calibrated offset", async t => {
  // A replaced or reset monotonic clock (Playwright installing its fake clock under a probe in
  // flight) can read lower at the response than at the request.
  let now = 2500;
  t.mock.method(performance, "now", () => now);
  const signal = new AbortController().signal;
  assert.equal(await probeVoiceCardClock(async () => { now = 40; return 10_510; }, signal), null);
  // Kept, that sample would read as a clock step and move the offset 2.5 s early, so a speaker
  // fade deadline would land in the past.
  const clock = new VoiceCardClock();
  const calibrated = clock.observe(2400, 2500, 10_400, 10_400).offset;
  assert.ok(clock.observe(2500, 40, 10_510, 10_510).offset < calibrated - 2000);
  now = 3000;
  assert.deepEqual(await probeVoiceCardClock(async () => { now = 3004; return 11_002; }, signal),
    { sent: 3000, received: 3004, stamp: 11_002 });
});

// The daemon's monotonic clock reads 8000 ms ahead of this page's in every sample below.
const fastSample = (at: number) => ({ sent: at, received: at + 2, stamp: at + 1 + 8000 });

test("a delayed snapshot's offset is refined before translating late caption progress", async () => {
  const clock = new VoiceCardClock();
  const initial = clock.observe(1000, 1700, 9000, 9000);
  assert.equal(initial.uncertain, true);
  const offsets: number[] = [];
  await refineVoiceCardClock(clock, async () => fastSample(1800), estimate => offsets.push(estimate.offset),
    new AbortController().signal, [0, 100]);
  // Sampled at local time 2400, received at 3100. The conservative bound
  // includes the fast probe's return trip and a millisecond of rounding.
  assert.deepEqual(offsets.map(offset => 10_400 + offset), [2402]);
});

test("a slow first clock sample is narrowed so a later focus observation is tight", async () => {
  const clock = new VoiceCardClock();
  // Taken in the dashboard's startup burst: the request waited 86 ms to reach the daemon.
  assert.equal(clock.observe(1000, 1088, 9086, 9086).uncertain, false);
  assert.deepEqual(clock.serverTimeAt(2000), { earliest: 9997, latest: 10_087 });
  let samples = 0;
  let sampled = 0;
  await refineVoiceCardClock(clock, async () => fastSample(1500 + 10 * samples++), () => sampled++, new AbortController().signal, [0, 0, 0]);
  assert.equal(samples, 1);
  assert.equal(sampled, 1);
  assert.ok(clock.width <= VOICE_CARD_CLOCK_TIGHT_MS);
  assert.deepEqual(clock.serverTimeAt(2000), { earliest: 9998, latest: 10_002 });
});

test("clock refinement retries failed and slow samples within its budget and stops on abort", async () => {
  const clock = new VoiceCardClock();
  clock.observe(1000, 1088, 9086, 9086);
  const replies = [null, { sent: 1200, received: 1260, stamp: 9230 }, null];
  let calls = 0;
  await refineVoiceCardClock(clock, async () => replies[calls++] ?? null, () => {}, new AbortController().signal, [0, 0, 0]);
  assert.equal(calls, 3);
  assert.ok(clock.width > VOICE_CARD_CLOCK_TIGHT_MS);
  const stop = new AbortController();
  calls = 0;
  await refineVoiceCardClock(clock, async () => {
    calls++;
    stop.abort();
    return fastSample(1400);
  }, () => assert.fail("an aborted refinement must not re-report"), stop.signal, [0, 0, 0]);
  assert.equal(calls, 1);
  const already = new VoiceCardClock();
  already.observe(1000, 1002, 9001, 9001);
  await refineVoiceCardClock(already, async () => assert.fail("a tight clock is not sampled again"), () => {}, new AbortController().signal);
});

test("clock refinement stops at the tight width and samples just above it", async () => {
  // A round trip of `rtt` gives a width of rtt + 2: each bound rounds by one millisecond.
  for (const [rtt, expected] of [[8, 0], [9, 1]] as const) {
    const clock = new VoiceCardClock();
    clock.observe(1000, 1000 + rtt, 9004, 9004);
    assert.equal(clock.width, rtt + 2);
    let samples = 0;
    await refineVoiceCardClock(clock, async () => (samples++, fastSample(1500)), () => {}, new AbortController().signal, [0, 0]);
    assert.equal(samples, expected, "width " + (rtt + 2));
    assert.ok(clock.width <= VOICE_CARD_CLOCK_TIGHT_MS);
  }
});

test("an abort during a refinement pause ends it without another sample or report", async () => {
  const clock = new VoiceCardClock();
  clock.observe(1000, 1088, 9086, 9086);
  const stop = new AbortController();
  let samples = 0;
  let reports = 0;
  // A slow sample keeps the clock wide, so refinement pauses a full minute before its next one.
  const refining = refineVoiceCardClock(clock, async () => (samples++, { sent: 1200, received: 1260, stamp: 9230 }), () => {
    reports++;
    setTimeout(() => stop.abort(), 5);
  }, stop.signal, [0, 60_000, 0]);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const ended = await Promise.race([refining.then(() => true),
    new Promise<false>(resolve => { timer = setTimeout(resolve, 2000, false); })]);
  clearTimeout(timer);
  assert.equal(ended, true, "the pause outlived its abort");
  assert.equal(samples, 1);
  assert.equal(reports, 1);
});

test("voiceCountdownSeconds caps fractional windows at their length while retaining whole-second behavior", () => {
  assert.equal(voiceCountdownSeconds(500, 500), 0.5);
  assert.equal(voiceCountdownSeconds(250, 500), 0.5);
  assert.equal(voiceCountdownSeconds(1, 500), 0.5);
  assert.equal(voiceCountdownSeconds(900, 500), 0.5);
  assert.equal(voiceCountdownSeconds(0, 500), 0);
  assert.equal(voiceCountdownSeconds(-50, 500), 0);

  assert.equal(voiceCountdownSeconds(1000, 1000), 1);
  assert.equal(voiceCountdownSeconds(500, 1000), 1);
  assert.equal(voiceCountdownSeconds(1, 1000), 1);
  assert.equal(voiceCountdownSeconds(0, 1000), 0);

  assert.equal(voiceCountdownSeconds(1500, 1500), 1.5);
  assert.equal(voiceCountdownSeconds(1001, 1500), 1.5);
  assert.equal(voiceCountdownSeconds(1000, 1500), 1);
  assert.equal(voiceCountdownSeconds(500, 1500), 1);
  assert.equal(voiceCountdownSeconds(0, 1500), 0);

  assert.equal(voiceCountdownSeconds(4500, 4000), 4);
  assert.equal(voiceCountdownSeconds(3001, 4000), 4);
  assert.equal(voiceCountdownSeconds(3000, 4000), 3);
  assert.equal(voiceCountdownSeconds(500, 4000), 1);
  assert.equal(voiceCountdownSeconds(0, 4000), 0);

  assert.equal(voiceCountdownSeconds(500), 1);
  assert.equal(voiceCountdownSeconds(1500), 2);
  assert.equal(voiceCountdownSeconds(0), 0);
});

test("receiveVoiceCard caps a half-second cancel window at 500 ms from first receipt", () => {
  const card: VoiceCard = { id: "half", state: "pending", deadline: 20_500, windowMs: 500,
    parts: [], candidates: [], openQuestions: 0, reason: "exact" };
  const first = receiveVoiceCard(card, { receivedAt: 1000, offset: -19_000, uncertain: true });
  assert.equal(first.localDeadline, 1500);
  const refined = receiveVoiceCard(first, { receivedAt: 1100, offset: -19_150, uncertain: false }, first);
  assert.equal(refined.localDeadline, 1350);
});
