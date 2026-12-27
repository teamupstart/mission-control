import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { describe, it, before, after, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { getRequestListener } from "@hono/node-server";
import { Hono } from "hono";

import { voiceHostTimeUs } from "../src/server/voice/host-clock.ts";
import { ensureNativeStateLockAddon } from "./helpers/native-state-lock.ts";
import { newFixtureSupervisor } from "./helpers/voice-supervisor.ts";
import { nativeVoiceListener } from "../src/main/voice-listener.ts";
import { ensureToken } from "../src/server/auth.ts";
import { applyFeatureFlagIntent } from "../src/server/feature-flags/index.ts";
import { setVoiceConfig } from "../src/server/voice/config.ts";
import { serveDesktopVoice } from "../src/server/voice/desktop-endpoint.ts";
import { registerVoiceRoutes } from "../src/server/voice/routes.ts";
import { VoiceSpeechManager } from "../src/server/voice/speech.ts";
import { VOICE_LISTENER_PROTOCOL_VERSION, voiceStateOff } from "../src/shared/voice.ts";
import { VOICE_SPEECH_DEFAULT_NEURAL } from "../src/shared/voice-speech.ts";
import { tempDir } from "./temp-root.mjs";

// Swift uses its minor version to distinguish a listener without the desktop hold pipe.
const SWIFT_PROTOCOL_WITHOUT_HOLD_PIPE = "4.2";

async function until(condition: () => boolean, description: string, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (!condition()) {
    assert.ok(Date.now() < deadline, "timed out waiting for " + description);
    await delay(10);
  }
}

describe("voice listener subprocess protocol and Swift microphone lifecycle", { skip: process.platform !== "darwin" || process.arch !== "arm64" }, () => {
  let dir: string;
  before(() => {
    dir = tempDir("listener-lifecycle-");
    writeFileSync(join(dir, "token"), "fixture");
    execFileSync("swiftc", ["-parse-as-library", "-D", "FIXTURE_SPEECH_OUTPUT", "-module-cache-path", join(dir, "modules"),
      "native/voice-listener/Sources/VoiceListener/Listener.swift", "native/voice-listener/Sources/VoiceListener/Playback.swift",
      "native/voice-listener/Tests/Fixtures/LifecycleDevices.swift", "-o", join(dir, "listener")]);
  });
  after(() => rmSync(dir, { recursive: true, force: true }));

  async function launch(t: TestContext, { alignment = "", localPipe = false, permissionFile = "", fixedHostUs = undefined as number | undefined, sherpa = false, initialCapture = true, roster = [] as string[], inputDevice = "built-in", firstPostStatus = 200, firstPostAccepted = true, firstPostCutoff = 0, firstPostHeld = false, repeatedHeld = false, holdEndReports = false, holdAudioFetch = false, speechInstance = "", slowLoad = false, held = false, microphone = "granted", daemonProtocol = VOICE_LISTENER_PROTOCOL_VERSION } = {}) {
    const events: string[] = [];
    const diagnostics: string[] = [];
    const hellos: { modelLoaded: boolean; version: string; microphone: string }[] = [];
    let onHeldHello: ((response: ServerResponse) => void) | undefined;
    function holdNextHello() {
      return new Promise<ServerResponse>(resolve => { onHeldHello = resolve; });
    }
    const speechEvents: { path: string; type: string; outcome?: string; words?: { text: string; startMs: number }[] }[] = [];
    const transcripts: { phase: string; revision: string | null }[] = [];
    const audioRequests: string[] = [];
    const timingReports: ServerResponse[] = [];
    let serveTimedAudio = false;
    let timingAtFetch = true;
    const endReports: ServerResponse[] = [];
    const instanceIds = new Set<string | undefined>();
    const modelDir = slowLoad ? join(dir, "slow-load") : dir;
    if (slowLoad) mkdirSync(modelDir);
    const posted: { text: string; revision: string | null }[] = [];
    const localReleases: string[] = [];
    const captureBounds: { start: unknown; onset: unknown; end: unknown }[] = [];
    const uploads: string[] = [];
    let stallUpload = false;
    let stalledFormReport = false;
    let stallFormReport = false;
    let acknowledgeStart!: () => void;
    let stallStart = false;
    const onsetChecks: { id: string; reported: boolean }[] = [];
    const drops: { reason: string; released: boolean; holdMs: number; phrases: number; revision: string | null }[] = [];
    const dictationReports: number[] = [];
    const pollDictation: (string | undefined)[] = [];
    const pollSpeech: (string | undefined)[] = [];
    const openSpeechReports: { speech: string | undefined; seq: number }[] = [];
    const cutOff: string[] = [];
    const startAck = new Promise<void>(resolve => { acknowledgeStart = resolve; });
    t.after(acknowledgeStart);
    const heldAttempts: number[] = [];
    const speechReports: { phase: string; speechStartUs: number; revision: string | null }[] = [];
    const polls: { revision: string | null; response: ServerResponse }[] = [];
    const server = createServer(async (req, res) => {
      const url = new URL(req.url!, "http://localhost");
      if (speechInstance) {
        assert.ok(req.headers["x-mission-voice-instance"] === speechInstance);
        assert.ok(!req.url!.includes(speechInstance));
        assert.equal(req.headers["x-harness-token"], "fixture");
      }
      if (url.pathname.endsWith("/audio")) {
        audioRequests.push(url.pathname);
        if (serveTimedAudio) {
          const skip = alignment === "cpu-only" || url.searchParams.has("part") || (dictationReports.at(-1) ?? 0) > 0;
          assert.equal(url.searchParams.get("timings"), skip ? null : "1");
          if (timingAtFetch) res.setHeader("X-Mission-Caption-Timing", "1");
          res.end(readFileSync("test/fixtures/voice/steve-check-the-build.wav"));
          return;
        }
        if (!holdAudioFetch) res.writeHead(404).end();
        return;
      }
      instanceIds.add(req.headers["x-voice-listener-id"] as string | undefined);
      if (url.pathname === "/voice/listener/directive") {
        polls.push({ revision: url.searchParams.get("revision"), response: res });
        pollDictation.push(req.headers["x-voice-dictation-open"] as string | undefined);
        pollSpeech.push(req.headers["x-voice-speech-open"] as string | undefined);
        return;
      }
      let body = "";
      try {
        for await (const chunk of req) body += chunk;
      } catch (error) {
        // Revoking capture or stopping the helper can cancel an in-flight preview POST.
        if (req.readableAborted) return;
        throw error;
      }
      if (url.pathname === "/voice/listener/transcript") {
        transcripts.push({ phase: JSON.parse(body).phase, revision: url.searchParams.get("revision") });
        res.end(JSON.stringify({ accepted: true }));
        return;
      }
      if (url.pathname === "/voice/listener/form-activity") {
        if (stallFormReport) {
          stallFormReport = false;
          stalledFormReport = true;
          return;
        }
        res.end(JSON.stringify({ accepted: true }));
        return;
      }
      if (url.pathname.endsWith("/events")) {
        const event = JSON.parse(body);
        speechEvents.push({path: url.pathname, ...event});
        if (event.type === "timings") {
          timingReports.push(res);
          return;
        }
        if (holdEndReports && event.type === "ended") {
          endReports.push(res);
          return;
        }
      }
      if (url.pathname === "/voice/listener/hello") {
        const hello = JSON.parse(body);
        if (slowLoad && hellos.length === 1 && !hello.modelLoaded) {
          writeFileSync(join(modelDir, "ready"), "");
          await until(() => events.includes("model loaded"), "model to finish during heartbeat");
          await delay(200);
        }
        hellos.push({ modelLoaded: hello.modelLoaded, version: hello.version, microphone: hello.microphone });
        if (onHeldHello) {
          onHeldHello(res);
          onHeldHello = undefined;
          return;
        }
        res.end(JSON.stringify({ accepted: true, protocol: daemonProtocol }));
        return;
      }
      if (req.method === "POST" && url.pathname === "/voice/listener/onset-check") onsetChecks.push(JSON.parse(body));
      if (req.method === "POST" && url.pathname === "/voice/listener/dropped") {
        drops.push({ ...JSON.parse(body), revision: url.searchParams.get("revision") });
        res.end(JSON.stringify({ accepted: true }));
        return;
      }
      if (req.method === "POST" && url.pathname === "/voice/listener/dictation") {
        const { open, seq, ...rest } = JSON.parse(body);
        // The daemon's schema is strict, so an added field would lose the whole report on an older one.
        assert.deepEqual(rest, {});
        dictationReports.push(open);
        openSpeechReports.push({ speech: req.headers["x-voice-speech-open"] as string | undefined, seq });
        res.end(JSON.stringify({ accepted: true }));
        return;
      }
      if (req.method === "POST" && url.pathname === "/voice/listener/speech") {
        const report = JSON.parse(body);
        speechReports.push({ ...report, revision: url.searchParams.get("revision") });
        if (report.phase === "start" && (stallStart || ["dropped-segment", "capture-limit", "unfinished-segment"].includes(inputDevice) ||
            (inputDevice === "stalled-onset" && report.speechStartUs === 625))) await startAck;
        res.end(JSON.stringify({ accepted: true }));
        return;
      }
      if (req.method === "POST" && url.pathname === "/voice/utterances") {
        uploads.push(body);
        if (stallUpload) {
          stallUpload = false;
          return;
        }
        if (repeatedHeld && JSON.parse(body).text === "first") {
          heldAttempts.push(performance.now());
          if (heldAttempts.length <= 8) res.setHeader("x-voice-held-revision", "first");
        }
        if (posted.length === 0 && firstPostHeld) res.setHeader("x-voice-held-revision", "first");
        if (posted.length === 0 && firstPostCutoff) {
          res.setHeader("x-voice-release-revision", "first");
          res.setHeader("x-voice-release-host-ms", String(firstPostCutoff));
        }
        if (posted.length === 0) res.statusCode = firstPostStatus;
        const accepted = (posted.length > 0 || firstPostAccepted) &&
          !res.hasHeader("x-voice-held-revision") && !res.hasHeader("x-voice-release-revision");
        posted.push({ text: JSON.parse(body).text, revision: url.searchParams.get("revision") });
        if (req.headers["x-voice-cut-off"] === "1") cutOff.push(JSON.parse(body).text);
        const localRelease = req.headers["x-voice-local-release-us"];
        if (typeof localRelease === "string") localReleases.push(localRelease);
        captureBounds.push({ start: req.headers["x-voice-capture-start-host-us"], onset: req.headers["x-voice-speech-start-host-us"], end: req.headers["x-voice-capture-end-host-ms"] });
        res.end(JSON.stringify({ accepted }));
        return;
      }
      res.end("{}");
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const executable = sherpa ? process.execPath : join(dir, "listener");
    const args = sherpa ? ["--import", "tsx", "test/helpers/sherpa-protocol-fixture.ts"] : [];
    const child = spawn(executable, args, { env: {
      ...process.env, VOICE_FIXTURE_ALIGNMENT: alignment, ...(localPipe && { MISSION_VOICE_HOLD_PIPE: "1" }), ...(speechInstance ? { MISSION_VOICE_LISTENER_INSTANCE: speechInstance } : {}), VOICE_FIXTURE_PERMISSION: microphone, MISSION_VOICE_DAEMON_URL: "http://127.0.0.1:" + address.port,
      ...(permissionFile && { VOICE_FIXTURE_PERMISSION_FILE: permissionFile }),
      ...(fixedHostUs !== undefined && { VOICE_FIXTURE_HOST_US: String(fixedHostUs) }),
      MISSION_VOICE_TOKEN_FILE: join(dir, "token"), MISSION_VOICE_MODEL_DIR: modelDir,
    } });
    const lines = createInterface({ input: child.stdout });
    lines.on("line", (line) => events.push(line));
    createInterface({ input: child.stderr }).on("line", (line) => diagnostics.push(line));
    const closed = once(child, "close");
    t.after(async () => {
      child.kill();
      await closed;
      lines.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      // Previews, conversation endpointing and final phrases all reach the fixture recognizer.
      assert.deepEqual(events.filter(line => line.startsWith("decode-priority ") && !line.startsWith("decode-priority 33 ")), [],
        "every recognizer call decodes at user-interactive priority");
    });

    async function nextPoll(revision: string | null) {
      await until(() => polls.length > 0, "directive poll after " + revision, slowLoad ? 20000 : 5000);
      const poll = polls.shift()!;
      assert.equal(poll.revision, revision);
      return poll.response;
    }
    function apply(response: ServerResponse, revision: string, capture: boolean, names: string[] = roster) {
      response.end(JSON.stringify({ revision, capture, inputDevice, roster: names }));
    }
    const initial = await nextPoll(null);
    if (held) initial.setHeader("x-voice-held-revision", "first");
    apply(initial, "first", initialCapture);
    return { events, diagnostics, posted, localReleases, captureBounds, child, closed, nextPoll, apply, hellos, instanceIds,
      timingReports, enableTimingReports: (atFetch = true) => { serveTimedAudio = true; timingAtFetch = atFetch; },
      uploads, stallNextUpload: () => { stallUpload = true; },
      stallNextFormReport: () => { stallFormReport = true; }, formReportStalled: () => stalledFormReport,
      onsetChecks, drops, dictationReports, pollDictation, pollSpeech, openSpeechReports, cutOff, stallNextStart: () => { stallStart = true; }, heldAttempts, audioRequests, speechEvents, endReports, speechReports, transcripts, acknowledgeStart, holdNextHello };
  }

  it("only the granted session opens and releases on the private pipe while the daemon directive is stalled", async t => {
    ensureNativeStateLockAddon();
    const now = 240_000_000;
    const { events, child, nextPoll, posted, localReleases } = await launch(t, { localPipe: true, initialCapture: false, fixedHostUs: now });
    const session = crypto.randomUUID();
    const grant = crypto.randomUUID();
    (await nextPoll("first")).end(JSON.stringify({ revision: "armed", capture: false, inputDevice: "built-in",
      roster: [], localHold: { session, grant } }));
    await nextPoll("armed"); // Leave the response pending through both physical edges.
    const press = now - 1_000_000;
    const release = now - 1_000;
    const send = (action: string, key: number, release?: number, owner: string = session) =>
      child.stdin.write(JSON.stringify({ action, session: owner, press: key, release }) + "\n");
    const foreign = crypto.randomUUID();
    send("start", press - 1, undefined, foreign);
    await delay(100);
    const lifecycle = () => events.filter(line => /^(opened|stopped) /.test(line));
    assert.deepEqual(lifecycle(), []);
    send("start", press);
    await until(() => events.includes("holding audio"), "pipe key-down to open held capture");
    send("start", press);
    send("release", press - 1, release);
    send("release", press, release, foreign);
    await delay(100);
    assert.deepEqual(lifecycle(), ["opened 1"]);
    assert.equal(posted.length, 0);
    send("release", press, release);
    await until(() => events.includes("stopped 1"), "pipe key-up to stop capture");
    await until(() => posted.length === 1, "released audio to reach the daemon");
    assert.equal(posted[0]!.revision, `${grant}:${press}`);
    assert.deepEqual(localReleases, [String(release)]);
    assert.deepEqual(lifecycle(), ["opened 1", "stopped 1"]);

    await t.test("rejects starts one microsecond before and exactly at the accepted release and accepts the next microsecond", async () => {
      const afterRelease = events.length;
      const fresh = release + 1;
      send("start", release - 1);
      send("start", release);
      send("start", fresh);
      await until(() => events.includes("opened 2"), "first eligible press after release to open capture");
      // Each clock read marks a start on the microphone's queue.
      assert.deepEqual(events.slice(afterRelease).filter(e => /^(read start clock|opened |stopped )/.test(e)),
        ["read start clock", "read start clock", "read start clock", "opened 2"]);
      send("release", fresh, now);
      await until(() => posted.length >= 2 && events.includes("stopped 2"), "fresh hold to close and post");
      assert.deepEqual(lifecycle(), ["opened 1", "stopped 1", "opened 2", "stopped 2"]);
      assert.deepEqual(posted.map(p => p.revision), [`${grant}:${press}`, `${grant}:${fresh}`]);
      assert.deepEqual(localReleases, [String(release), String(now)]);
    });
  });

  async function armedPipe(t: TestContext, inputDevice = "built-in", { captureSeconds, holdLimitMs, formStream, ...options }: { captureSeconds?: 300; holdLimitMs?: number; formStream?: string; fixedHostUs?: number; permissionFile?: string; speechInstance?: string; firstPostStatus?: number } = {}) {
    ensureNativeStateLockAddon();
    const peer = await launch(t, { localPipe: true, initialCapture: false, inputDevice, ...options });
    const session = crypto.randomUUID();
    const grant = crypto.randomUUID();
    (await peer.nextPoll("first")).end(JSON.stringify({ revision: "armed", capture: false,
      roster: [], inputDevice, captureSeconds, localHold: { session, grant, holdLimitMs },
      ...(formStream && { formCapture: { stream: formStream } }) }));
    const armedPoll = await peer.nextPoll("armed");
    function start(press = voiceHostTimeUs()) {
      peer.child.stdin.write(JSON.stringify({ session, action: "start", press }) + "\n");
      return press;
    }
    const release = (press: number, releaseUs = voiceHostTimeUs()) => peer.child.stdin.write(JSON.stringify({
      session, action: "release", press, release: releaseUs,
    }) + "\n");
    return { ...peer, start, release, grant, armedPoll, session };
  }

  it("reconciles a stalled direct onset while key-up still closes the input and preview", async t => {
    const peer = await armedPipe(t, "partial-hold");
    peer.stallNextStart();
    const press = peer.start();
    const revision = peer.grant + ":" + press;
    await until(() => peer.speechReports.some(report => report.phase === "start"), "dated onset POST");
    const id = crypto.randomUUID();
    peer.armedPoll.setHeader("x-voice-onset-check", id);
    peer.armedPoll.setHeader("x-voice-onset-deadline-us", String(voiceHostTimeUs()));
    peer.armedPoll.end(JSON.stringify({ revision: "armed", capture: false, roster: [], inputDevice: "partial-hold",
      localHold: { session: peer.session, grant: peer.grant } }));
    await peer.nextPoll("armed");
    peer.release(press);
    await until(() => peer.events.includes("stopped 1") && peer.transcripts.some(s => s.phase === "closed" && s.revision === revision), "local close");
    await delay(1250);
    assert.deepEqual(peer.onsetChecks, []);
    assert.equal(peer.posted.length, 0);
    peer.acknowledgeStart();
    await until(() => peer.onsetChecks.length === 1 && peer.posted.length === 1, "onset reconciliation and released hold");
    assert.deepEqual(peer.onsetChecks, [{ id, reported: true }]);
    assert.equal(peer.posted.at(0)?.revision, revision);
  });

  it("clips a buffered phrase at physical key-up before the first direct-hold POST while the directive is pending", async t => {
    const peer = await armedPipe(t, "key-up-cutoff", { fixedHostUs: 100 });
    const press = peer.start(100);
    await until(() => peer.events.includes("holding audio"), "the microphone to buffer the phrase");
    // The fixture words end at 900, 1000 and 1001 ms. Rounding up would include "tail".
    const releaseUs = 1_000_999;
    peer.release(press, releaseUs);
    await until(() => peer.posted.length > 0, "the listener's first utterance POST");
    assert.equal(peer.armedPoll.writableEnded, false);
    assert.deepEqual(peer.localReleases, [String(releaseUs)]);
    assert.equal(peer.captureBounds[0]!.end, String(Math.floor(releaseUs / 1000)));
    assert.deepEqual(peer.posted, [{ revision: `${peer.grant}:${press}`, text: "keep this" }]);
    assert.deepEqual(peer.events.filter(line => line.startsWith("decode ")), ["decode keep this"]);
  });

  for (const seconds of [120, 180, 330]) it(`native start rejects presses at or beyond ${seconds} seconds old and opens for the last eligible microsecond`, async t => {
    const now = 660_000_000;
    const peer = await armedPipe(t, "built-in", { fixedHostUs: now, ...(seconds !== 120 && { captureSeconds: 300, holdLimitMs: seconds * 1000 }) });
    const cutoff = now - seconds * 1_000_000;
    peer.start(cutoff - 1);
    peer.start(cutoff);
    peer.start(cutoff + 1);
    await until(() => peer.events.includes("released microphone 1"), "last eligible press to open and expire");
    // The clock read marks each start on the same queue as the microphone events.
    assert.deepEqual(peer.events.filter(e => /^(read start clock|opened |stopped )/.test(e)),
      ["read start clock", "read start clock", "read start clock", "opened 1", "stopped 1"]);
    assert.equal(peer.posted.length, 0);
  });

  it("native start keeps the microphone closed for a zero watchdog and accepts a fresh press on a valid replacement grant", async t => {
    const peer = await armedPipe(t, "built-in", { captureSeconds: 300, holdLimitMs: 0 });
    const press = peer.start();
    await delay(100);
    peer.release(press);
    const lifecycle = () => peer.events.filter(e => /^(opened|stopped) /.test(e));
    assert.deepEqual(lifecycle(), []);
    assert.equal(peer.posted.length, 0);

    const grant = crypto.randomUUID();
    peer.armedPoll.end(JSON.stringify({ revision: "replacement", capture: false, roster: [], inputDevice: "built-in",
      captureSeconds: 300, localHold: { session: peer.session, grant, holdLimitMs: 180_000 } }));
    await peer.nextPoll("replacement");
    const fresh = peer.start();
    await until(() => peer.events.includes("holding audio"), "fresh press on the replacement grant to buffer speech");
    peer.release(fresh);
    await until(() => peer.posted.length > 0, "released speech to post");
    assert.deepEqual(lifecycle(), ["opened 1", "stopped 1"]);
    assert.deepEqual(peer.posted.map(p => p.revision), [`${grant}:${fresh}`]);
  });

  it("native start rejects a press one microsecond in the future and opens at the current host timestamp", async t => {
    const now = 240_000_000;
    const peer = await armedPipe(t, "built-in", { fixedHostUs: now });
    peer.start(now + 1);
    peer.start(now);
    await until(() => peer.events.includes("holding audio"), "current press to open capture");
    assert.deepEqual(peer.events.filter(e => /^(read start clock|opened |stopped )/.test(e)),
      ["read start clock", "read start clock", "opened 1"]);
    peer.release(now, now + 1);
    await until(() => peer.posted.length > 0, "current press to complete");
    assert.deepEqual(peer.posted.map(p => p.revision), [`${peer.grant}:${now}`]);
  });

  it("an armed listener finishes a hold and captures a fresh hold across heartbeat and directive timeouts", { timeout: 50000 }, async t => {
    const peer = await armedPipe(t);
    const hello = await peer.holdNextHello();
    const retryHello = peer.holdNextHello();
    const first = peer.start();
    await until(() => peer.events.includes("holding audio"), "held audio during the pending heartbeat");
    await until(() => hello.destroyed, "unanswered 15-second heartbeat to time out", 20000);
    assert.equal(hello.writableEnded, false);
    const lifecycle = () => peer.events.filter(e => /^(opened|stopped) /.test(e));
    assert.deepEqual(lifecycle(), ["opened 1"]);
    peer.release(first);
    await until(() => peer.events.includes("stopped 1") && peer.posted.length === 1, "key-up after heartbeat timeout");

    // Withhold the replies again to exercise the same grant during a continuing stall.
    const nextHello = await retryHello;
    const nextDirective = await peer.nextPoll("armed");
    const fresh = peer.start();
    await until(() => peer.events.includes("opened 2"), "fresh key-down while both retries are pending");
    peer.release(fresh);
    await until(() => peer.events.includes("stopped 2") && peer.posted.length === 2, "fresh key-up to close and submit");
    assert.deepEqual(lifecycle(), ["opened 1", "stopped 1", "opened 2", "stopped 2"]);
    assert.deepEqual(peer.posted.map(p => p.revision), [`${peer.grant}:${first}`, `${peer.grant}:${fresh}`]);
    for (const response of [nextHello, nextDirective]) {
      assert.equal(response.writableEnded, false);
      assert.equal(response.destroyed, false);
    }
  });

  for (const timestamp of ["missing", "equal", "earlier"] as const) {
    it(`discards an invalid matching release (timestamp: ${timestamp}) and completes the next hold`, async t => {
      const peer = await armedPipe(t);
      const press = peer.start();
      await until(() => peer.events.includes("holding audio"), "audio buffered for the invalid release");
      const release = { missing: undefined, equal: press, earlier: press - 1 }[timestamp];
      peer.child.stdin.write(JSON.stringify({ session: peer.session, action: "release", press, release }) + "\n");
      await until(() => peer.events.includes("released microphone 1"), "invalid release to close the microphone");
      assert.equal(peer.posted.length, 0);

      const fresh = peer.start();
      await until(() => peer.events.includes("opened 2"), "next hold to open the microphone");
      peer.release(fresh);
      await until(() => peer.posted.length > 0, "valid release to submit its utterance");
      peer.child.stdin.end();
      assert.deepEqual(await peer.closed, [0, null]);
      assert.deepEqual(peer.events.filter(e => /^(opened|stopped) /.test(e)), ["opened 1", "stopped 1", "opened 2", "stopped 2"]);
      assert.deepEqual(peer.posted.map(p => p.revision), [`${peer.grant}:${fresh}`]);
    });
  }

  for (const limitUs of [120_000_000, 180_000_000, 330_000_000]) for (const durationUs of [limitUs - 1, limitUs, limitUs + 1]) {
    const accepted = durationUs < limitUs;
    it(`native release-duration cutoff ${accepted ? "posts" : "discards"} a ${durationUs} us hold`, async t => {
      const peer = await armedPipe(t, "built-in", { ...(limitUs !== 120_000_000 && { captureSeconds: 300, holdLimitMs: limitUs / 1000 }) });
      const press = peer.start();
      await until(() => peer.events.includes("holding audio"), "buffered speech before release");
      // Advance only the timestamp on the release edge. The physical hold timer still has its full budget.
      const release = press + durationUs;
      peer.release(press, release);
      await until(() => peer.events.includes("released microphone 1"), "release edge to close capture");
      assert.ok(voiceHostTimeUs() - press < limitUs, "capture must close before the missing-key-up deadline");
      await until(() => peer.events.includes("released phrase 4"), "buffered speech to drain or be discarded");
      if (accepted) await until(() => peer.posted.length > 0, "below-limit utterance to post");
      peer.child.stdin.end();
      assert.deepEqual(await peer.closed, [0, null]);
      assert.deepEqual(peer.posted.map(p => p.revision), accepted ? [`${peer.grant}:${press}`] : []);
      assert.deepEqual(peer.localReleases, accepted ? [String(release)] : []);
      assert.equal(peer.events.includes("decode phrase 1"), accepted);
    });
  }

  it("rejects a direct press after microphone permission is revoked and captures on the same grant after restoration", async t => {
    const permissionFile = join(dir, "microphone-permission");
    writeFileSync(permissionFile, "granted");
    const peer = await armedPipe(t, "built-in", { permissionFile });
    assert.equal(peer.hellos.at(-1)?.microphone, "granted");

    writeFileSync(permissionFile, "denied");
    const denied = peer.start();
    await until(() => peer.events.includes("read permission denied") || peer.events.includes("opened 1"), "listener to handle the denied press");
    assert.ok(peer.events.includes("read permission denied"));
    peer.release(denied);
    assert.ok(!peer.events.includes("opened 1"));
    assert.equal(peer.posted.length, 0);
    // The ignored press is reported to Recently heard and logged, without words.
    await until(() => peer.drops.some(drop => drop.reason === "microphone-permission"), "microphone-permission report");
    assert.deepEqual(peer.drops.map(({ reason, released, phrases }) => ({ reason, released, phrases })),
      [{ reason: "microphone-permission", released: false, phrases: 0 }]);
    await until(() => peer.diagnostics.some(line => line.startsWith("Voice listener dictation event=press-ignored reason=microphone-permission ")), "permission line");

    writeFileSync(permissionFile, "granted");
    const fresh = peer.start();
    await until(() => peer.events.includes("holding audio"), "fresh press to open capture");
    peer.release(fresh);
    await until(() => peer.posted.length > 0, "restored hold to post");
    assert.equal(peer.armedPoll.writableEnded, false);
    peer.child.stdin.end();
    assert.deepEqual(await peer.closed, [0, null]);
    assert.deepEqual(peer.events.filter(e => /^(opened|stopped) /.test(e)), ["opened 1", "stopped 1"]);
    assert.deepEqual(peer.posted.map(p => p.revision), [`${peer.grant}:${fresh}`]);
  });

  it("recovers on the same grant after a direct microphone-open failure", async t => {
    const peer = await armedPipe(t, "fail-first-open");
    const failed = peer.start();
    await until(() => peer.events.includes("input open failed"), "first input-open attempt to fail");
    await until(() => peer.diagnostics.includes("Voice listener could not open the selected push-to-talk input."), "input-open diagnostic");
    peer.release(failed);
    assert.equal(peer.child.exitCode, null);
    const fresh = peer.start();
    await until(() => peer.events.includes("holding audio"), "same listener to buffer the second hold");
    assert.equal(peer.posted.length, 0);
    peer.release(fresh);
    await until(() => peer.posted.length > 0, "recovered hold to post");
    peer.child.stdin.end();
    assert.deepEqual(await peer.closed, [0, null]);
    assert.deepEqual(peer.events.filter(e => /^(opened|stopped) /.test(e)), ["opened 2", "stopped 2"]);
    assert.deepEqual(peer.posted.map(p => p.revision), [`${peer.grant}:${fresh}`]);
  });

  it("starts a still-held pipe press when its matching grant arrives", async t => {
    ensureNativeStateLockAddon();
    const permissionFile = join(dir, "arming-permission");
    writeFileSync(permissionFile, "granted");
    const peer = await launch(t, { localPipe: true, initialCapture: false, permissionFile });
    const poll = await peer.nextPoll("first");
    const session = crypto.randomUUID();
    const grant = crypto.randomUUID();
    const press = voiceHostTimeUs();
    const before = peer.events.length;
    peer.child.stdin.write(JSON.stringify({ action: "start", session, press }) + "\n");
    await until(() => peer.events.slice(before).includes("read permission granted"), "listener to observe the press before its grant");
    assert.ok(!peer.events.includes("opened 1"));
    poll.end(JSON.stringify({ revision: "armed", localHold: { session, grant }, capture: false, roster: [], inputDevice: "built-in" }));
    await peer.nextPoll("armed");
    await until(() => peer.events.includes("holding audio"), "grant to open the held microphone");
    const release = voiceHostTimeUs();
    peer.child.stdin.write(JSON.stringify({ action: "release", session, press, release }) + "\n");
    await until(() => peer.posted.length === 1, "early press to finish");
    assert.equal(peer.posted[0]?.revision, `${grant}:${press}`);
    assert.deepEqual(peer.localReleases, [String(release)]);
  });

  it("retries the identical direct utterance after an unanswered upload times out", async t => {
    const peer = await armedPipe(t);
    peer.stallNextUpload();
    const press = peer.start();
    await until(() => peer.events.includes("holding audio"), "held microphone to buffer speech");
    const release = voiceHostTimeUs();
    peer.release(press, release);
    await until(() => peer.uploads.length === 1, "first upload to stall");
    await until(() => peer.posted.length === 1, "retry after the 30-second upload timeout", 45_000);
    assert.deepEqual(peer.uploads, [peer.uploads[0], peer.uploads[0]]);
    assert.equal(peer.posted[0]?.revision, `${peer.grant}:${press}`);
    assert.deepEqual(peer.localReleases, [String(release)]);
  });

  it("finishes daemon-directed speech when key-up serves the first direct grant", async t => {
    const peer = await launch(t, { localPipe: true, held: true });
    const poll = await peer.nextPoll("first");
    await until(() => peer.events.includes("holding audio"), "unarmed listener to record the held directive");
    poll.setHeader("x-voice-release-revision", "first");
    poll.setHeader("x-voice-release-host-ms", "1000");
    poll.end(JSON.stringify({ revision: "armed", capture: false, inputDevice: "built-in", roster: [],
      localHold: { session: crypto.randomUUID(), grant: crypto.randomUUID() } }));
    await peer.nextPoll("armed");
    await until(() => peer.posted.length === 1, "fallback hold to post after arming");
    assert.equal(peer.posted[0]?.revision, "first");
    assert.deepEqual(peer.localReleases, []);
  });

  it("spoken playback cancels direct capture, suppresses presses while playing and allows one fresh hold after rearming", async t => {
    const peer = await armedPipe(t, "built-in", { speechInstance: crypto.randomUUID() });
    const press = peer.start();
    await until(() => peer.events.includes("holding audio"), "direct hold to buffer speech");

    const id = crypto.randomUUID();
    const path = `/voice/speech/jobs/${id}/events`;
    const microphoneEvents = () => peer.events.filter(line => /^(opened|stopped) /.test(line));
    // Keep the same grant so withdrawal alone cannot account for closing the mic.
    const directive = { localHold: { session: peer.session, grant: peer.grant }, capture: false, inputDevice: "built-in", roster: [] };
    peer.armedPoll.end(JSON.stringify({ ...directive, revision: "speaking",
      speak: { id, kind: "system", voiceId: "fixture", text: "Build finished." } }));
    const speaking = await peer.nextPoll("speaking");
    await until(() => peer.speechEvents.some(event => event.type === "started") &&
      peer.events.includes("released microphone 1") && peer.events.includes("released phrase 4"),
    "playback to start and discard the microphone and buffered speech before key-up");

    peer.release(press);
    const duringPlayback = peer.start();
    await delay(100);
    peer.release(duringPlayback);
    assert.deepEqual(peer.speechEvents, [{ path, type: "started" }]);
    assert.deepEqual(microphoneEvents(), ["opened 1", "stopped 1"]);
    assert.deepEqual(peer.posted, []);

    speaking.end(JSON.stringify({ ...directive, revision: "stopping", speak: { id, stop: true } }));
    await until(() => peer.speechEvents.some(event => event.type === "ended"), "playback to acknowledge stop");
    assert.deepEqual(peer.speechEvents.at(-1), { path, type: "ended", outcome: "stopped" });
    assert.deepEqual(peer.posted, []);

    (await peer.nextPoll("stopping")).end(JSON.stringify({ ...directive, revision: "rearmed" }));
    const pending = await peer.nextPoll("rearmed");
    assert.deepEqual(microphoneEvents(), ["opened 1", "stopped 1"]);
    const fresh = peer.start();
    await until(() => peer.events.includes("opened 2"), "post-playback press to open the microphone");
    assert.deepEqual(microphoneEvents(), ["opened 1", "stopped 1", "opened 2"]);
    peer.release(fresh);
    await until(() => peer.events.includes("stopped 2") && peer.posted.length > 0, "post-playback release to close and submit");
    assert.deepEqual(microphoneEvents(), ["opened 1", "stopped 1", "opened 2", "stopped 2"]);
    assert.deepEqual(peer.posted, [{ revision: `${peer.grant}:${fresh}`, text: "phrase 1 phrase 2 phrase 3 phrase 4 final phrase" }]);
    assert.equal(pending.writableEnded, false);
  });

  // A released direct hold normally posts through any directive change, so its words reach Recently
  // heard. A mute (or Voice off) is the operator asking to stop listening: the daemon says so, and the
  // hold still decoding is discarded rather than posted.
  it("a released direct hold still decoding is discarded, not posted, when the daemon says stop listening", async t => {
    const peer = await armedPipe(t, "blocked-decoder");
    const press = peer.start();
    await until(() => peer.events.includes("holding audio"), "hold to buffer speech");
    peer.release(press);
    await until(() => peer.events.includes("decode queued hold"), "released hold to enter the blocked decoder");
    peer.armedPoll.setHeader("x-voice-stop-listening", "1");
    peer.armedPoll.end(JSON.stringify({ revision: "muted", capture: false, inputDevice: "blocked-decoder", roster: [] }));
    await peer.nextPoll("muted");
    await until(() => peer.diagnostics.some(line => line.includes("event=decode-cancelled")), "the released hold to be discarded");
    writeFileSync(join(dir, "decode-" + peer.child.pid), "");
    await delay(500);
    assert.deepEqual(peer.posted, [], "nothing posts after the operator stopped listening");
    assert.ok(!peer.diagnostics.join("\n").includes("queued hold"), "no transcript text in the log");
  });

  it("a spoken reply handed over while a released hold decodes still posts the hold", async t => {
    const peer = await armedPipe(t, "blocked-decoder", { speechInstance: crypto.randomUUID() });
    const press = peer.start();
    await until(() => peer.events.includes("holding audio"), "hold to buffer speech");
    // The daemon is told as soon as the hold's microphone opens, before key-up.
    await until(() => peer.dictationReports.length === 1, "open dictation report at the press");
    assert.deepEqual(peer.dictationReports, [1]);
    peer.release(press);
    await until(() => peer.events.includes("decode queued hold"), "released hold to enter the blocked decoder");
    assert.deepEqual(peer.dictationReports, [1], "handing the hold to draining never reports zero in between");

    const id = crypto.randomUUID();
    peer.armedPoll.end(JSON.stringify({ revision: "speaking", capture: false, inputDevice: "blocked-decoder", roster: [],
      speak: { id, kind: "system", voiceId: "fixture", text: "Build finished." } }));
    await peer.nextPoll("speaking");
    await until(() => peer.speechEvents.some(event => event.type === "started"), "reply to start");
    writeFileSync(join(dir, "decode-" + peer.child.pid), "");
    await until(() => peer.posted.length === 1, "the released hold to post despite the reply");
    assert.deepEqual(peer.posted.map(p => p.revision), [`${peer.grant}:${press}`]);
    await until(() => peer.dictationReports.at(-1) === 0, "settled dictation report");
    assert.deepEqual(peer.dictationReports, [1, 0], "open once at the press, settled once after the post");
    assert.deepEqual(peer.drops, []);
    assert.ok(!peer.diagnostics.some(line => line.includes("decode-cancelled")));
  });

  // A reply handed over while a hold is open (the daemon's dictation wait expired, or an older daemon)
  // must take the speaker, so the microphone closes. The words already said are posted, not discarded.
  it("a hold still open when a spoken reply arrives ends there and posts the words it heard", async t => {
    const peer = await armedPipe(t, "partial-hold", { speechInstance: crypto.randomUUID() });
    const press = peer.start();
    await until(() => peer.events.includes("holding audio"), "hold to hear speech");
    peer.armedPoll.end(JSON.stringify({ revision: "speaking", capture: false, inputDevice: "partial-hold", roster: [],
      speak: { id: crypto.randomUUID(), kind: "system", voiceId: "fixture", text: "Build finished." } }));
    await peer.nextPoll("speaking");
    await until(() => peer.posted.length === 1, "the hold's words to post");
    assert.deepEqual(peer.posted, [{ revision: `${peer.grant}:${press}`, text: "completed hold final phrase" }]);
    assert.deepEqual(peer.drops, [], "nothing is reported discarded");
    await until(() => peer.diagnostics.some(entry => entry.includes("event=hold-ended")), "hold-ended line");
    const line = peer.diagnostics.find(entry => entry.includes("event=hold-ended"));
    assert.match(line ?? "", new RegExp(`^Voice listener dictation event=hold-ended reason=speech-to-play revision=${peer.grant}:${press} holdMs=\\d+ phrases=\\d+ released=false$`, "u"));
    assert.ok(!peer.diagnostics.some(entry => entry.includes("event=hold-cancelled")));
    assert.ok(!peer.diagnostics.join("\n").includes("completed hold"), "no transcript text in the log");
  });

  it("an open direct hold is discarded, not ended and posted, when the daemon says stop listening", async t => {
    const peer = await armedPipe(t, "partial-hold");
    const press = peer.start();
    await until(() => peer.events.includes("holding audio"), "hold to hear speech");
    // Muted or Voice off: the grant goes away and the daemon says to stop listening.
    peer.armedPoll.setHeader("x-voice-stop-listening", "1");
    peer.armedPoll.end(JSON.stringify({ revision: "muted", capture: false, inputDevice: "partial-hold", roster: [] }));
    await peer.nextPoll("muted");
    await until(() => peer.diagnostics.some(line => line.includes("event=hold-cancelled reason=directive-change")), "the open hold to be discarded");
    peer.release(press);
    await delay(300);
    assert.deepEqual(peer.posted, [], "its words are not posted");
    assert.ok(!peer.diagnostics.some(line => line.includes("event=hold-ended")), "the hold was not ended and kept");
    assert.ok(peer.diagnostics.some(line => line.includes(`event=hold-cancelled reason=directive-change revision=${peer.grant}:${press}`)));
  });

  it("a press while a reply plays waits for the reply to stop, then records the hold under that press", async t => {
    const peer = await armedPipe(t, "built-in", { speechInstance: crypto.randomUUID() });
    const id = crypto.randomUUID();
    peer.armedPoll.end(JSON.stringify({ revision: "speaking", capture: false, inputDevice: "built-in", roster: [],
      speak: { id, kind: "system", voiceId: "fixture", text: "Build finished." } }));
    const speaking = await peer.nextPoll("speaking");
    await until(() => peer.speechEvents.some(event => event.type === "started"), "reply to start");
    const press = peer.start();
    await until(() => peer.diagnostics.some(line => line.includes("event=press-deferred reason=playback-busy")), "deferred press");
    assert.ok(!peer.events.includes("opened 1"));

    // The daemon stops the reply for the press, then arms a grant that serves it.
    speaking.end(JSON.stringify({ revision: "stopping", capture: false, inputDevice: "built-in", roster: [], speak: { id, stop: true } }));
    await until(() => peer.speechEvents.some(event => event.type === "ended"), "reply to stop");
    const grant = crypto.randomUUID();
    (await peer.nextPoll("stopping")).end(JSON.stringify({ revision: "rearmed", capture: false, inputDevice: "built-in", roster: [],
      localHold: { session: peer.session, grant } }));
    await until(() => peer.events.includes("opened 1"), "the deferred press to open the microphone");
    peer.release(press);
    await until(() => peer.posted.length === 1, "the hold to post");
    assert.deepEqual(peer.posted.map(p => p.revision), [`${grant}:${press}`]);
    assert.deepEqual(peer.drops, []);
  });

  it("a quiet Always-on microphone is never reported as open dictation or speech, so replies are not held back", async t => {
    const { events, nextPoll, apply, dictationReports, pollDictation, pollSpeech } = await launch(t);
    await until(() => events.includes("opened 1"), "Always-on microphone to open");
    apply(await nextPoll("first"), "second", true);
    await nextPoll("second");
    assert.ok(pollDictation.length >= 2);
    assert.deepEqual([...new Set(pollDictation)], ["0"], "every poll reports no open dictation");
    assert.deepEqual([...new Set(pollSpeech)], ["0"], "and no open speech");
    assert.deepEqual(dictationReports, [], "no dictation change is reported");
  });

  it("Always-on speech is reported at its onset and until its words are posted, apart from held dictation", async t => {
    const peer = await launch(t, { inputDevice: "hands-free-dictation" });
    await until(() => peer.openSpeechReports.length === 1, "speech to be reported at its onset");
    assert.deepEqual(peer.openSpeechReports, [{ speech: "1", seq: 1 }]);
    assert.deepEqual(peer.dictationReports, [0], "it is never counted as a held message");
    assert.equal(peer.posted.length, 0, "before the phrase has ended");
    peer.stallNextUpload();
    peer.child.kill("SIGUSR1");
    await until(() => peer.uploads.length === 1, "the phrase to reach its upload");
    // An unanswered upload is speech the daemon may not have. Any poll repeats the count.
    peer.apply(await peer.nextPoll("first"), "second", true);
    await peer.nextPoll("second");
    assert.equal(peer.pollSpeech.at(-1), "1");
    assert.equal(peer.pollDictation.at(-1), "0");
  });

  for (const path of ["the directive that ends capture", "a playback command"] as const) {
    it(`a reply that takes the speaker through ${path} keeps finished phrases and marks the one it cut off`, async t => {
      const peer = await launch(t, { inputDevice: "voiced-phrases", speechInstance: crypto.randomUUID() });
      await until(() => peer.events.includes("decode in-flight") && peer.openSpeechReports.length > 0, "the first phrase to decode");
      const poll = await peer.nextPoll("first");
      poll.setHeader("x-voice-draining-revisions", "first");
      poll.end(JSON.stringify({ revision: "speaking", capture: false, inputDevice: "voiced-phrases", roster: [],
        ...(path === "a playback command" && { speak: { id: crypto.randomUUID(), stop: true } }) }));
      await until(() => peer.posted.length === 3, "all three phrases to post");
      assert.ok(peer.events.includes("stopped 1"));
      assert.ok(!peer.events.includes("opened 2"), "nothing was heard after the microphone closed");
      assert.deepEqual(peer.posted, ["in-flight", "buffered", "half a sentence"].map(text => ({ text, revision: "first" })));
      assert.deepEqual(peer.cutOff, ["half a sentence"]);
      assert.deepEqual(peer.drops, []);
      assert.ok(peer.diagnostics.some(line => /event=speech-ended reason=\S+ revision=first/u.test(line)), peer.diagnostics.join("\n"));
      await until(() => peer.openSpeechReports.at(-1)?.speech === "0", "speech to settle");
      assert.deepEqual(peer.openSpeechReports, [{ speech: peer.openSpeechReports[0]!.speech, seq: 1 }, { speech: "0", seq: 2 }],
        "the handoff itself never reads as speech settling");
    });
  }

  it("an Always-on capture the daemon no longer lists is discarded with its finished phrases, and so is one it stops listing", async t => {
    for (const listedFirst of [false, true]) {
      const peer = await launch(t, { inputDevice: "voiced-phrases" });
      await until(() => peer.events.includes("decode in-flight"), "the first phrase to decode");
      peer.stallNextUpload();
      const poll = await peer.nextPoll("first");
      if (listedFirst) poll.setHeader("x-voice-draining-revisions", "first");
      peer.apply(poll, "second", false);
      if (listedFirst) await until(() => peer.uploads.length === 1, "the first phrase to reach its upload");
      const muted = await peer.nextPoll("second");
      muted.setHeader("x-voice-stop-listening", "1");
      peer.apply(muted, "muted", false);
      await peer.nextPoll("muted");
      await until(() => peer.openSpeechReports.at(-1)?.speech === "0", "its speech to stop counting");
      await delay(200);
      assert.deepEqual(peer.posted, []);
    }
  });

  it("a press older than the hold limit is ignored with a hold-limit notice, and a repeated press only in the log", async t => {
    const peer = await armedPipe(t, "partial-hold", { holdLimitMs: 1000 });
    const old = peer.start(voiceHostTimeUs() - 2_000_000);
    await until(() => peer.drops.length === 1, "over-limit press report");
    assert.deepEqual({ ...peer.drops[0], holdMs: 0 }, { reason: "hold-limit", released: false, holdMs: 0, phrases: 0, revision: `${peer.grant}:${old}` });
    await until(() => peer.diagnostics.some(line => line.startsWith("Voice listener dictation event=press-ignored reason=hold-limit ")), "hold-limit line");
    assert.ok(!peer.events.includes("opened 1"));

    const press = peer.start();
    await until(() => peer.events.includes("holding audio"), "fresh hold");
    peer.release(press);
    await until(() => peer.posted.length === 1, "fresh hold to post");
    // The desktop repeating an edge the listener already handled is no lost message: log only.
    peer.start(press);
    await until(() => peer.diagnostics.some(line => line.startsWith("Voice listener dictation event=press-ignored reason=stale-press ")), "stale press line");
    await delay(100);
    assert.equal(peer.drops.length, 1, "no notice for a stale press");
  });

  it("posts a mixed hold once and logs only metadata for the failed phrase", async t => {
    const peer = await armedPipe(t, "mixed-hold");
    const press = peer.start();
    await until(() => peer.events.includes("holding audio"), "hold to buffer speech");
    peer.release(press);
    await until(() => peer.dictationReports.at(-1) === 0 && peer.posted.length === 1, "recovered hold to settle");
    // Stderr reaches the harness through its own readline callback, separate from the HTTP and stdout paths.
    await until(() => peer.diagnostics.some(line => line.includes("reason=decode-failed")), "phrase-failed diagnostic");
    assert.deepEqual(peer.posted, [{ text: "first phrase final phrase", revision: `${peer.grant}:${press}` }]);
    assert.deepEqual(peer.drops, []);
    assert.deepEqual(peer.dictationReports, [1, 0]);
    const failures = peer.diagnostics.filter(line => line.includes("reason=decode-failed"));
    assert.equal(failures.length, 1);
    assert.match(failures[0]!, /event=phrase-failed .* phraseIndex=2 phrases=3 audioMs=100 errorDomain=NSCocoaErrorDomain errorCode=4864 errorType=(?:NSError|CocoaError)$/u);
    assert.doesNotMatch(peer.diagnostics.join("\n"), /first phrase|undecodable|final phrase/u);
  });

  it("decodes a held capture at user-interactive priority and logs each decode time without words", async t => {
    const peer = await armedPipe(t, "mixed-hold");
    const press = peer.start();
    await until(() => peer.events.includes("holding audio"), "hold to buffer speech");
    peer.release(press);
    await until(() => peer.posted.length === 1, "recovered hold to post");
    await until(() => peer.diagnostics.filter(line => line.includes("event=phrase-decoded")).length === 2, "phrase-decoded diagnostics");
    // Without the raise a held capture's tasks decode at userInitiated (25). Recognition runs at 33,
    // user-interactive, further above the utility priority of a session's builds and tests.
    // stdout events arrive on their own pipe, apart from the POST and the stderr diagnostics.
    await until(() => peer.events.filter(line => line.startsWith("decode-priority ")).length >= 3, "each phrase of the hold to reach the recognizer");
    const priorities = peer.events.filter(line => line.startsWith("decode-priority "));
    assert.deepEqual([...new Set(priorities.map(line => line.split(" ")[1]))], ["33"]);
    const decoded = peer.diagnostics.filter(line => line.includes("event=phrase-decoded"));
    const revision = `${peer.grant}:${press}`;
    assert.match(decoded[0]!, new RegExp(`^Voice listener dictation event=phrase-decoded reason=decoded revision=${revision} phraseIndex=1 phrases=3 priority=33 audioMs=\\d+ decodeMs=\\d+$`, "u"));
    assert.match(decoded[1]!, new RegExp(`^Voice listener dictation event=phrase-decoded reason=decoded revision=${revision} phraseIndex=3 phrases=3 priority=33 audioMs=\\d+ decodeMs=\\d+$`, "u"));
    assert.doesNotMatch(peer.diagnostics.join("\n"), /first phrase|undecodable|final phrase/u);
  });

  for (const [inputDevice, reason, firstPostStatus] of [
    ["undecodable-hold", "decode-failed", 200], ["built-in", "post-failed", 503], ["silent-hold", "no-words", 200],
  ] as const) {
    it(`a released hold that ends in ${reason} is reported as not sent and logged without words`, async t => {
      const peer = await armedPipe(t, inputDevice, { firstPostStatus });
      const press = peer.start();
      await until(() => peer.events.includes("holding audio"), "hold to buffer speech");
      peer.release(press);
      await until(() => peer.drops.length === 1, reason + " report");
      assert.deepEqual({ ...peer.drops[0], holdMs: 0 }, { reason, released: true, holdMs: 0,
        phrases: peer.drops[0]!.phrases, revision: `${peer.grant}:${press}` });
      assert.ok(peer.drops[0]!.phrases > 0, "the hold's phrases are counted");
      const event = reason === "no-words" ? "decoded-empty" : "segment-dropped";
      await until(() => peer.diagnostics.some(entry => entry.includes(`event=${event} reason=${reason} `)), reason + " line");
      const line = peer.diagnostics.find(entry => entry.includes(`event=${event} reason=${reason} `));
      assert.match(line ?? "", new RegExp(`^Voice listener dictation event=${event} reason=${reason} revision=${peer.grant}:${press} holdMs=\\d+ phrases=\\d+ released=true$`, "u"));
      for (const words of ["phrase 1", "final phrase", "undecodable", "silent"]) {
        assert.ok(!peer.diagnostics.join("\n").includes(words), "no transcript text in the log");
      }
      if (reason === "post-failed") assert.equal(peer.posted.length, 1, "the hold was posted once and refused");
      else assert.deepEqual(peer.posted, []);
    });
  }

  it("a released hold that heard no speech is reported as not sent, and a tap is only logged", async t => {
    const peer = await armedPipe(t, "no-speech-hold");
    const press = peer.start();
    const revision = `${peer.grant}:${press}`;
    await until(() => peer.events.includes("holding audio"), "hold to open the microphone");
    await until(() => peer.diagnostics.includes(`Voice listener dictation event=opened reason=direct revision=${revision}`), "opened line");
    await delay(600);
    peer.release(press);
    await until(() => peer.drops.length === 1, "no-speech report");
    assert.deepEqual({ ...peer.drops[0], holdMs: 0 }, { reason: "no-speech", released: true, holdMs: 0, phrases: 0, revision });
    assert.ok(peer.drops[0]!.holdMs >= 600, "the hold's length is reported");
    // The report and the log line travel separately: wait for the line, as the tests above do.
    await until(() => peer.diagnostics.some(line => line.includes("event=no-speech")), "no-speech line");
    assert.match(peer.diagnostics.find(line => line.includes("event=no-speech")) ?? "",
      new RegExp(`^Voice listener dictation event=no-speech reason=no-speech revision=${revision} holdMs=\\d+ phrases=0 released=true$`, "u"));
    assert.deepEqual(peer.posted, []);

    // A brief tap is no message: the log line is enough.
    const tap = peer.start();
    await until(() => peer.events.includes("opened 2"), "tap to open the microphone");
    peer.release(tap, tap + 1_000);
    await until(() => peer.diagnostics.filter(line => line.includes("event=no-speech")).length === 2, "tap line");
    await delay(100);
    assert.equal(peer.drops.length, 1, "no notice for a tap");
  });

  for (const waitingOnForm of [false, true]) {
    it(waitingOnForm ? "evicting a hold during form drain reports queue-full before any upload"
      : "evicting a hold whose upload is in flight says delivery is unconfirmed, not that it was not sent", async t => {
      const peer = await armedPipe(t, waitingOnForm ? "form-drain-hold" : "partial-hold",
        waitingOnForm ? { formStream: crypto.randomUUID() } : {});
      if (waitingOnForm) peer.stallNextFormReport();
      else peer.stallNextUpload();
      const first = peer.start();
      await until(() => peer.events.includes("holding audio"), "first hold");
      if (waitingOnForm) await until(peer.formReportStalled, "the private onset report is in flight");
      peer.release(first);
      if (waitingOnForm) await until(() => peer.events.includes("decode final phrase"), "first hold decodes before the drain");
      else await until(() => peer.uploads.length === 1, "first upload in flight");
      // Eight more releases queue behind it; the ninth hold in draining evicts the oldest.
      for (let index = 0; index < 8; index++) {
        const press = peer.start();
        await until(() => peer.events.filter(e => e === "holding audio").length === index + 2, "hold " + (index + 2));
        peer.release(press);
      }
      await until(() => peer.drops.length === 1, "eviction report");
      assert.equal(peer.drops[0]!.reason, waitingOnForm ? "queue-full" : "post-failed");
      assert.equal(peer.drops[0]!.revision, `${peer.grant}:${first}`);
    });
  }

  it("a hold still held at its limit is cut by the deadline and reported as not sent", async t => {
    const peer = await armedPipe(t, "partial-hold", { holdLimitMs: 400 });
    const press = peer.start();
    await until(() => peer.events.includes("holding audio"), "hold to hear speech");
    // The key stays down: the deadline task, not a release, ends the hold.
    await until(() => peer.drops.length === 1, "deadline hold report", 3000);
    assert.deepEqual({ ...peer.drops[0], holdMs: 0 }, { reason: "hold-limit", released: false, holdMs: 0, phrases: 0, revision: `${peer.grant}:${press}` });
    assert.ok(peer.drops[0]!.holdMs >= 400, "reported at or after the limit");
    await until(() => peer.events.includes("stopped 1"), "deadline to close the microphone");
    await until(() => peer.diagnostics.some(line => /event=hold-cancelled reason=hold-limit .* released=false$/u.test(line)), "deadline line");
    peer.release(press);
    await delay(100);
    assert.deepEqual(peer.posted, [], "a key-up after the deadline sends nothing");
  });

  it("a hold released just under its limit still posts and reports nothing", async t => {
    const peer = await armedPipe(t, "partial-hold", { holdLimitMs: 1000 });
    const press = peer.start();
    await until(() => peer.events.includes("holding audio"), "hold to hear speech");
    peer.release(press, press + 999_000);
    await until(() => peer.posted.length === 1, "under-limit hold to post");
    assert.deepEqual(peer.posted.map(p => p.revision), [`${peer.grant}:${press}`]);
    assert.deepEqual(peer.drops, []);
  });

  it("a hold released past its limit is reported as not sent instead of vanishing", async t => {
    const peer = await armedPipe(t, "partial-hold", { holdLimitMs: 1000 });
    const press = peer.start();
    await until(() => peer.events.includes("holding audio"), "hold to hear speech");
    peer.release(press, press + 1_000_000);
    await until(() => peer.drops.length === 1, "over-limit hold report");
    assert.equal(peer.drops[0]!.reason, "hold-limit");
    assert.equal(peer.drops[0]!.released, true);
    assert.deepEqual(peer.posted, []);
    await until(() => peer.diagnostics.some(line => /event=hold-cancelled reason=hold-limit .* released=true$/u.test(line)), "over-limit line");
  });

  it("withdrawing the native grant closes active capture before key-up and discards the delayed release", async t => {
    const peer = await armedPipe(t);
    const press = peer.start();
    await until(() => peer.events.includes("holding audio"), "direct hold to buffer speech");
    peer.apply(peer.armedPoll, "withdrawn", false);
    await peer.nextPoll("withdrawn");
    await until(() => peer.events.includes("released microphone 1") && peer.events.includes("released phrase 4"),
      "withdrawal to release the microphone and buffered speech before key-up");

    peer.release(press);
    // A fresh press on the same pipe must also stay disarmed while this poll is pending.
    const stalePress = peer.start();
    peer.release(stalePress);
    await delay(100);
    assert.equal(peer.child.exitCode, null);
    peer.child.stdin.end();
    assert.deepEqual(await peer.closed, [0, null]);
    assert.deepEqual(peer.events.filter(e => /^(opened|stopped) /.test(e)), ["opened 1", "stopped 1"]);
    assert.deepEqual(peer.posted, []);
  });

  it("withdrawing the native grant during decoding still posts the released hold under its own revision, then the fresh hold", async t => {
    const peer = await armedPipe(t, "blocked-decoder");
    const first = peer.start();
    await until(() => peer.events.includes("holding audio"), "first hold to buffer speech");
    peer.release(first);
    await until(() => peer.events.includes("decode queued hold"), "released hold to enter the blocked decoder");
    assert.ok(peer.events.includes("stopped 1"));

    peer.apply(peer.armedPoll, "withdrawn", false);
    const withdrawnPoll = await peer.nextPoll("withdrawn");
    assert.ok(!peer.events.includes("released queued hold"));
    writeFileSync(join(dir, "decode-" + peer.child.pid), "");
    await until(() => peer.events.includes("released queued hold"), "withdrawn decode to finish and release its segment");
    // Its audio was captured before the withdrawal: the daemon decides, and shows a refusal with its words.
    await until(() => peer.posted.length === 1, "released hold to reach the utterance endpoint");
    assert.deepEqual(peer.posted.map(p => p.revision), [`${peer.grant}:${first}`]);

    const grant = crypto.randomUUID();
    withdrawnPoll.end(JSON.stringify({ revision: "rearmed", capture: false, inputDevice: "built-in", roster: [],
      localHold: { session: peer.session, grant } }));
    await peer.nextPoll("rearmed");
    const fresh = peer.start();
    await until(() => peer.events.includes("opened 2"), "fresh hold to open the microphone");
    peer.release(fresh);
    await until(() => peer.posted.length === 2, "fresh hold to reach the utterance endpoint");
    peer.child.stdin.end();
    assert.deepEqual(await peer.closed, [0, null]);
    assert.deepEqual(peer.posted.map(p => p.revision), [`${peer.grant}:${first}`, `${grant}:${fresh}`]);
  });

  it("replacing the native grant cancels active capture and discards its delayed release", async t => {
    const peer = await armedPipe(t);
    const old = peer.start();
    await until(() => peer.events.includes("opened 1"), "original input to open");
    const grant = crypto.randomUUID();
    peer.armedPoll.end(JSON.stringify({ revision: "replacement", capture: false, roster: [], inputDevice: "built-in",
      localHold: { session: peer.session, grant } }));
    await peer.nextPoll("replacement");
    assert.ok(peer.events.includes("stopped 1"));
    const fresh = peer.start();
    await until(() => peer.events.includes("opened 2"), "replacement input to open");
    peer.release(old);
    peer.release(fresh);
    await until(() => peer.posted.length > 0, "replacement utterance");
    peer.child.stdin.end();
    await peer.closed;
    assert.deepEqual(peer.posted.map(p => p.revision), [`${grant}:${fresh}`]);
  });

  for (const count of [8, 9]) {
    it(`the native backlog retains the last eight of ${count} released holds while decoding is blocked`, async t => {
      const peer = await armedPipe(t, "blocked-decoder");
      const revisions: string[] = [];
      for (let opening = 1; opening <= count; opening++) {
        const press = peer.start();
        await until(() => peer.events.includes("opened " + opening), "input to open");
        peer.release(press);
        await until(() => peer.events.includes("stopped " + opening), "hold to join backlog");
        revisions.push(`${peer.grant}:${press}`);
      }
      assert.equal(peer.posted.length, 0);
      writeFileSync(join(dir, "decode-" + peer.child.pid), "");
      await until(() => peer.posted.length >= 8, "backlog to drain");
      assert.deepEqual(peer.posted.map(p => p.revision), revisions.slice(-8));
    });
  }

  it("exits without submitting an active direct hold when the supervisor pipe closes", async t => {
    const peer = await armedPipe(t);
    peer.start();
    await until(() => peer.events.includes("holding audio"), "active capture");
    peer.child.stdin.end();
    assert.deepEqual(await peer.closed, [0, null]);
    assert.deepEqual(peer.posted, []);
  });

  it("a fresh direct press after a missed key-up discards the active hold and submits only the fresh hold", async t => {
    const peer = await armedPipe(t, "exclusive");
    const lifecycle = () => peer.events.filter(e => /^(opened|stopped) /.test(e));
    peer.start();
    await until(() => peer.events.includes("holding audio"), "first hold to buffer speech");
    assert.deepEqual(lifecycle(), ["opened 1"]);

    const fresh = peer.start();
    await until(() => peer.events.includes("opened 2") && peer.events.includes("released first hold"),
      "newer press to replace the microphone and discard the first hold's speech");
    assert.deepEqual(lifecycle(), ["opened 1", "stopped 1", "opened 2"]);
    assert.deepEqual(peer.posted, []);

    peer.release(fresh);
    await until(() => peer.events.includes("stopped 2") && peer.posted.length > 0, "fresh release to stop and submit");
    assert.deepEqual(lifecycle(), ["opened 1", "stopped 1", "opened 2", "stopped 2"]);
    assert.ok(!peer.events.includes("decode first hold"));
    assert.deepEqual(peer.posted, [{ revision: `${peer.grant}:${fresh}`, text: "phrase 1 phrase 2 phrase 3 phrase 4 final phrase" }]);
    assert.equal(peer.armedPoll.writableEnded, false);
  });

  it("a rapid second hold opens and closes while the first input awaits its final callback and decoding", async t => {
    const peer = await armedPipe(t, "direct-exclusive");
    const first = peer.start();
    await until(() => peer.events.includes("holding audio"), "first hold to buffer speech");
    peer.release(first);
    await until(() => peer.events.includes("waiting for final input"), "first input to await its final callback");

    const second = peer.start();
    await until(() => peer.events.includes("opened 2"), "second press to open without the final callback");
    peer.release(second);
    await until(() => peer.events.includes("stopped 2") && peer.events.includes("decode queued hold"),
      "second key-up to close while first decode is blocked");
    assert.deepEqual(peer.events.filter(e => /^(opened|stopped) /.test(e)), ["opened 1", "stopped 1", "opened 2", "stopped 2"]);
    assert.ok(!peer.events.includes("overlapping microphones"));
    assert.deepEqual(peer.posted, []);
    writeFileSync(join(dir, "decode-" + peer.child.pid), "");
    await until(() => peer.posted.length >= 2, "both held messages to drain in order");
    assert.deepEqual(peer.posted, [
      { revision: `${peer.grant}:${first}`, text: "queued hold" },
      { revision: `${peer.grant}:${second}`, text: "phrase 1 phrase 2 phrase 3 phrase 4 final phrase" },
    ]);
    assert.equal(peer.armedPoll.writableEnded, false);
  });

  for (const seconds of [120, 180, 330]) it(`native watchdog discards a hold at the ${seconds}-second deadline without key-up`, async t => {
    const peer = await armedPipe(t, "built-in", { ...(seconds !== 120 && { captureSeconds: 300, holdLimitMs: seconds * 1000 }) });
    // Backdate the physical press. The listener runs the final second on its own asynchronous timer.
    const deadlineUs = voiceHostTimeUs() + 1_000_000;
    peer.start(deadlineUs - seconds * 1_000_000);
    await until(() => peer.events.includes("holding audio"), "native microphone to buffer speech");
    await until(() => peer.events.includes("released microphone 1"), "watchdog to discard the buffered hold");
    // Use timestamps from the device, so waiting for stdout cannot hide an early stop.
    const interval = peer.events.find(event => event.startsWith("microphone interval us "));
    assert.ok(interval);
    const [, , , opened, stopped] = interval.split(" ");
    const stopDelayUs = Number(stopped) - deadlineUs;
    assert.ok(Number(opened) < deadlineUs && stopDelayUs >= 0, `${interval} must span the last eligible microsecond before ${deadlineUs}`);
    assert.ok(stopDelayUs < 1_000_000, "watchdog must close promptly after the deadline");
    peer.child.stdin.end();
    assert.deepEqual(await peer.closed, [0, null]);
    assert.deepEqual(peer.posted, []);
    assert.deepEqual(peer.localReleases, []);
    t.diagnostic(`Native microphone stopped ${stopDelayUs} µs after the ${seconds}-second deadline with zero utterance posts.`);
  });

  it("the supervised Swift peer authenticates its polls, fetch and reports and acknowledges an unseen stop", async t => {
    const {nextPoll, speechEvents, events, audioRequests, posted, transcripts, apply} = await launch(t, {speechInstance: crypto.randomUUID()});
    await until(() => transcripts.some(t => t.phase === "ready" && t.revision === "first"), "initial microphone readiness");
    const directive = (response: ServerResponse, revision: string, speak: unknown) =>
      response.end(JSON.stringify({revision, capture: true, roster: [], inputDevice: "built-in", speak}));
    const missing = crypto.randomUUID();
    directive(await nextPoll("first"), "unseen-stop", { id: missing, stop: true });
    const stopped = await nextPoll("unseen-stop");
    assert.deepEqual(speechEvents, [{path: "/voice/speech/jobs/" + missing + "/events", type: "ended", outcome: "stopped"}]);
    assert.ok(events.includes("stopped 1"));
    const id = crypto.randomUUID();
    directive(stopped, "new-audio", { id, kind: "audio", durationMs: 500 });
    await until(() => speechEvents.length === 2, "failed audio fetch to be reported");
    assert.deepEqual(audioRequests, ["/voice/speech/jobs/" + id + "/audio"]);
    assert.deepEqual(speechEvents[1], {path: "/voice/speech/jobs/" + id + "/events", type: "ended", outcome: "failed"});
    assert.equal(events.filter(e => e.startsWith("opened ")).length, 1);
    // Completion invalidates the pending long poll. Only a fresh capture directive opens the mic.
    await nextPoll("new-audio");
    apply(await nextPoll(null), "resumed", true);
    await nextPoll("resumed");
    await until(() => posted.length > 0, "the fresh capture segment to arrive");
    assert.deepEqual(posted, [{ text: "fresh", revision: "resumed" }]);
    await until(() => transcripts.some(t => t.phase === "ready" && t.revision === "resumed"), "resumed microphone readiness");
    assert.ok(transcripts.every(t => t.revision === "first" || t.revision === "resumed"));
    assert.equal(events.filter(e => e.startsWith("opened ")).length, 2);
  });

  it("retries a failed stop confirmation before opening a fresh microphone segment", async t => {
    const { nextPoll, apply, events, speechEvents, endReports } = await launch(t, {
      speechInstance: crypto.randomUUID(), holdEndReports: true,
    });
    const id = crypto.randomUUID();
    (await nextPoll("first")).end(JSON.stringify({
      revision: "stop", capture: true, roster: [], inputDevice: "built-in", speak: { id, stop: true },
    }));
    await until(() => endReports.length === 1, "first end report");
    endReports[0]!.writeHead(503).end();
    await until(() => endReports.length === 2, "retried end report");
    const confirmation = {path: "/voice/speech/jobs/" + id + "/events", type: "ended", outcome: "stopped"};
    assert.deepEqual(speechEvents, [confirmation, confirmation]);
    assert.ok(events.includes("stopped 1"));
    assert.deepEqual(events.filter(line => line.startsWith("opened ")), ["opened 1"]);
    endReports[1]!.end("{}");
    apply(await nextPoll("stop"), "fresh-capture", true);
    await nextPoll("fresh-capture");
    assert.deepEqual(events.filter(line => line.startsWith("opened ")), ["opened 1", "opened 2"]);
  });

  for (const alignment of ["cpu-only", "lookahead"]) it(`skips ${alignment} alignment at fetch and on a later directive without blocking playback`, async t => {
    const peer = await launch(t, { speechInstance: crypto.randomUUID(), alignment });
    peer.enableTimingReports();
    const id = crypto.randomUUID();
    const speak = { id, kind: "audio", durationMs: 5000, ...(alignment === "lookahead" && { part: 1, last: false }) };
    const directive = { capture: false, roster: [], inputDevice: "built-in" };
    (await peer.nextPoll("first")).end(JSON.stringify({ ...directive, revision: "playing", speak }));
    await until(() => peer.speechEvents.some(event => event.type === "started"), "player to start");
    const poll = await peer.nextPoll("playing");
    poll.setHeader("X-Mission-Caption-Timing", "1");
    poll.end(JSON.stringify({ ...directive, revision: "again", speak }));
    (await peer.nextPoll("again")).end(JSON.stringify({ ...directive, revision: "stop", speak: { id, stop: true } }));
    await until(() => peer.speechEvents.some(event => event.type === "ended"), "stop acknowledgement");
    assert.equal(peer.audioRequests.length, 1);
    assert.deepEqual(peer.speechEvents.map(event => event.type), ["started", "ended"]);
    assert.deepEqual(peer.events.filter(event => event.startsWith("alignment ")), []);
  });

  it("skips alignment for unnumbered audio while a released hold drains and posts it after playback", async t => {
    const inputDevice = "blocked-decoder";
    const peer = await armedPipe(t, inputDevice, { speechInstance: crypto.randomUUID() });
    peer.enableTimingReports();
    const press = peer.start();
    await until(() => peer.events.includes("holding audio") && peer.dictationReports.at(-1) === 1, "open dictation");
    peer.release(press);
    await until(() => peer.events.includes("decode queued hold"), "released hold in the blocked decoder");
    assert.ok(peer.events.includes("stopped 1"));

    const id = crypto.randomUUID();
    const directive = { capture: false, roster: [], inputDevice };
    peer.armedPoll.end(JSON.stringify({ ...directive, revision: "playing", speak: { id, kind: "audio", durationMs: 5000 } }));
    await until(() => peer.speechEvents.some(event => event.type === "started"), "playback during decode");
    (await peer.nextPoll("playing")).end(JSON.stringify({ ...directive, revision: "stop", speak: { id, stop: true } }));
    await until(() => peer.speechEvents.some(event => event.type === "ended"), "stop during decode");
    assert.deepEqual(peer.speechEvents.map(event => event.type), ["started", "ended"]);
    assert.equal(peer.audioRequests.length, 1);
    assert.equal(peer.posted.length, 0);
    assert.deepEqual(peer.dictationReports, [1]);
    writeFileSync(join(dir, "decode-" + peer.child.pid), "");
    await until(() => peer.posted.length === 1 && peer.dictationReports.at(-1) === 0, "released hold to post");
    assert.equal(peer.posted[0]!.revision, `${peer.grant}:${press}`);
    assert.match(peer.posted[0]!.text, /^queued hold\b/);
    assert.deepEqual(peer.events.filter(event => event.startsWith("alignment ")), []);
    assert.deepEqual(peer.drops, []);
  });

  it("skips alignment recovery when capture opens during the first pass", async t => {
    const inputDevice = "capture-during-alignment";
    const peer = await launch(t, { speechInstance: crypto.randomUUID(), alignment: "busy", initialCapture: false, inputDevice });
    peer.enableTimingReports();
    const speak = { id: crypto.randomUUID(), kind: "audio", durationMs: 5000 };
    (await peer.nextPoll("first")).end(JSON.stringify({ revision: "playing", capture: false, roster: [], inputDevice, speak }));
    const first = "alignment first " + readFileSync("test/fixtures/voice/steve-check-the-build.wav").length;
    await until(() => peer.events.includes(first) && peer.speechEvents.some(event => event.type === "started"), "first pass in flight");

    // The player must report the stop and reopen capture before the fixture releases inference.
    peer.apply(await peer.nextPoll("playing"), "recaptured", true);
    await until(() => peer.events.includes("empty alignment returned") && peer.posted.length === 1, "fresh capture to post");
    assert.ok(peer.events.indexOf(first) < peer.events.indexOf("opened 1"));
    assert.ok(peer.events.indexOf("opened 1") < peer.events.indexOf("empty alignment returned"));
    assert.deepEqual(peer.events.filter(event => event.startsWith("alignment ")), [first]);
    assert.deepEqual(peer.speechEvents.map(event => event.type), ["started", "ended"]);
    assert.equal(peer.speechEvents[1]!.outcome, "stopped");
    assert.deepEqual(peer.posted, [{ text: "fresh", revision: "recaptured" }]);
  });

  for (const alignment of ["partial", "empty", "error"]) it(`recovers a native ${alignment} alignment once on the playing WAV`, async t => {
    const peer = await launch(t, { speechInstance: crypto.randomUUID(), alignment });
    peer.enableTimingReports();
    const speak = { id: crypto.randomUUID(), kind: "audio", durationMs: 5000 };
    const directive = { capture: true, roster: [], inputDevice: "built-in", speak };
    (await peer.nextPoll("first")).end(JSON.stringify({ ...directive, revision: "playing" }));
    const reports = () => peer.speechEvents.filter(event => event.type === "timings");
    const partial = alignment === "partial";
    if (partial) {
      await until(() => peer.timingReports.length === 1, "initial word");
      assert.deepEqual(reports()[0]!.words, [{ text: "Steve.", startMs: 200 }]);
      peer.timingReports[0]!.end(JSON.stringify({ ok: true, matchedWords: 1, complete: false }));
    }
    await until(() => peer.timingReports.length === (partial ? 2 : 1), "recovered word timings");
    assert.deepEqual(reports().at(-1)!.words, [
      partial ? { text: "Steve.", startMs: 200 } : { text: "Steve", startMs: 220 }, { text: "check", startMs: 1050 },
    ]);
    peer.timingReports.at(-1)!.end(JSON.stringify({ ok: true, matchedWords: 2, complete: false }));
    const poll = await peer.nextPoll("playing");
    poll.setHeader("X-Mission-Caption-Timing", "1");
    poll.end(JSON.stringify({ ...directive, revision: "again" }));
    await peer.nextPoll("again");
    const bytes = readFileSync("test/fixtures/voice/steve-check-the-build.wav").length;
    assert.deepEqual(peer.events.filter(event => event.startsWith("alignment ")), [`alignment first ${bytes}`, `alignment recovery ${bytes}`]);
    assert.equal(peer.audioRequests.length, 1);
    assert.equal(peer.speechEvents.filter(event => event.type === "started").length, 1);
  });

  it("recovers the native timing prefix after losing the first acknowledgement", async t => {
    const peer = await launch(t, { speechInstance: crypto.randomUUID(), alignment: "lost" });
    peer.enableTimingReports();
    const speak = { id: crypto.randomUUID(), kind: "audio", durationMs: 5000 };
    (await peer.nextPoll("first")).end(JSON.stringify({ capture: false, roster: [], inputDevice: "", revision: "playing", speak }));
    const reports = () => peer.speechEvents.filter(event => event.type === "timings");
    await until(() => peer.timingReports.length === 1, "first timing upload");
    const original = reports()[0]!;
    assert.deepEqual(original.words, [{ text: "Steve.", startMs: 200 }]);
    assert.equal("includeReference" in original && original.includeReference, true);
    peer.timingReports[0]!.destroy();
    await until(() => peer.timingReports.length === 2, "resend after the connection closed");
    assert.deepEqual(reports()[1], original);
    peer.timingReports[1]!.end(JSON.stringify({ ok: true, matchedWords: 1, complete: false, reference: ["steve", "check"] }));
    await until(() => peer.timingReports.length === 3, "fresh decode with the returned reference");
    assert.deepEqual(reports()[2]!.words, [{ text: "Steve.", startMs: 200 }, { text: "check", startMs: 1050 }]);
    peer.timingReports[2]!.end(JSON.stringify({ ok: true, matchedWords: 2, complete: true }));
    assert.equal(peer.audioRequests.length, 1);
    assert.equal(peer.speechEvents.filter(event => event.type === "started").length, 1);
  });

  it("aligns the playing WAV on mid-part opt-in without fetching or playing it again", async t => {
    const peer = await launch(t, { speechInstance: crypto.randomUUID() });
    peer.enableTimingReports(false);
    const speak = { id: crypto.randomUUID(), kind: "audio", durationMs: 5000 };
    const directive = { capture: true, roster: [], inputDevice: "built-in", speak };
    (await peer.nextPoll("first")).end(JSON.stringify({ ...directive, revision: "playing" }));
    await until(() => peer.speechEvents.some(event => event.type === "started"), "playing without captions");
    assert.equal(peer.timingReports.length, 0);
    const poll = await peer.nextPoll("playing");
    poll.setHeader("X-Mission-Caption-Timing", "1");
    poll.end(JSON.stringify({ ...directive, revision: "playing:timings" }));
    await until(() => peer.timingReports.length === 1, "alignment of the current part");
    peer.timingReports[0]!.end("{}");
    assert.equal(peer.audioRequests.length, 1);
    assert.equal(peer.speechEvents.filter(event => event.type === "started").length, 1);
  });

  for (const interrupted of [false, true]) it(`retries a failed timing POST ${interrupted ? "after interruption" : "during playback"}`, async t => {
    const peer = await launch(t, { speechInstance: crypto.randomUUID() });
    peer.enableTimingReports();
    const id = crypto.randomUUID();
    const directive = { capture: true, roster: [], inputDevice: "built-in" };
    (await peer.nextPoll("first")).end(JSON.stringify({
      ...directive, revision: "playing", speak: { id, kind: "audio", durationMs: 5000 },
    }));
    const reported = (type: string) => peer.speechEvents.some(event => event.type === type);
    await until(() => reported("started") && peer.timingReports.length === 1, "playing with timing POST in flight");
    if (interrupted) {
      (await peer.nextPoll("playing")).end(JSON.stringify({ ...directive, revision: "stop", speak: { id, stop: true } }));
      await until(() => reported("ended"), "stop reported without waiting for alignment");
    }
    peer.timingReports[0]!.writeHead(503).end();
    await until(() => peer.timingReports.length === 2, "one retry of the failed timing report");
    peer.timingReports[1]!.end("{}");
    const timings = peer.speechEvents.filter(event => event.type === "timings");
    assert.deepEqual(timings[1], timings[0]);
    assert.equal(reported("ended"), interrupted);
  });

  it("confirms a held job's stop after repeated report failures before resuming capture", async t => {
    const { nextPoll, apply, audioRequests, speechEvents, endReports, events } = await launch(t, {
      speechInstance: crypto.randomUUID(), holdAudioFetch: true, holdEndReports: true,
    });
    const id = crypto.randomUUID();
    const directive = { capture: true, roster: [], inputDevice: "built-in" };
    (await nextPoll("first")).end(JSON.stringify({
      ...directive, revision: "fetching", speak: { id, kind: "audio", durationMs: 500 },
    }));
    await until(() => audioRequests.length === 1, "held job to request its audio");
    (await nextPoll("fetching")).end(JSON.stringify({
      ...directive, revision: "stop", speak: { id, stop: true },
    }));

    for (const [attempt, status] of [503, 500].entries()) {
      await until(() => endReports.length === attempt + 1, "stop report during outage");
      endReports[attempt]!.writeHead(status).end();
    }
    await until(() => endReports.length === 3, "third stop report after two failures");
    const confirmation = { path: "/voice/speech/jobs/" + id + "/events", type: "ended", outcome: "stopped" };
    assert.deepEqual(speechEvents, [confirmation, confirmation, confirmation]);
    const microphoneEvents = () => events.filter(line => /^(opened|stopped) /.test(line));
    assert.deepEqual(microphoneEvents(), ["opened 1", "stopped 1"]);

    endReports[2]!.end("{}");
    const fresh = await nextPoll("stop");
    assert.deepEqual(microphoneEvents(), ["opened 1", "stopped 1"]);
    apply(fresh, "fresh-capture", true);
    await nextPoll("fresh-capture");
    await until(() => events.includes("opened 2"), "fresh microphone segment");
    assert.deepEqual(microphoneEvents(), ["opened 1", "stopped 1", "opened 2"]);
  });

  it("exits with an error and keeps capture closed when the daemon rejects the end report with HTTP 401", async t => {
    const { nextPoll, apply, audioRequests, endReports, speechEvents, events, diagnostics, child, closed } = await launch(t, {
      speechInstance: crypto.randomUUID(), holdAudioFetch: true, holdEndReports: true,
    });
    const id = crypto.randomUUID();
    (await nextPoll("first")).end(JSON.stringify({
      revision: "fetching", capture: false, roster: [], inputDevice: "built-in", speak: { id, kind: "audio", durationMs: 500 },
    }));
    await until(() => audioRequests.length === 1, "held job to request audio");
    // This grant withdraws the held job. Opening a fresh segment requires an accepted end report.
    apply(await nextPoll("fetching"), "fresh-capture", true);
    await until(() => endReports.length === 1, "stop confirmation for the withdrawn job");
    endReports[0]!.writeHead(401).end();
    await until(() => child.exitCode !== null || child.signalCode !== null, "helper to exit on the nonretryable rejection");
    assert.deepEqual(await closed, [1, null]);
    assert.deepEqual(diagnostics, ["Voice listener stopped. Check the daemon, local models and selected input."]);
    assert.deepEqual(speechEvents, [{ path: "/voice/speech/jobs/" + id + "/events", type: "ended", outcome: "stopped" }]);
    assert.deepEqual(events.filter(line => /^(opened|stopped|released microphone) /.test(line)), [
      "opened 1", "stopped 1", "released microphone 1",
    ]);
  });

  for (const inputDevice of ["dropped-segment", "capture-limit", "unfinished-segment"]) {
    it(inputDevice + " waits for start acknowledgment before releasing its original onset", async t => {
      const { speechReports, posted, nextPoll, apply, acknowledgeStart, events } = await launch(t, { inputDevice });
      const start = { phase: "start", speechStartUs: 123_456, revision: "first" };
      await until(() => speechReports.some(report => report.phase === "start"), "speech onset POST");
      if (inputDevice === "unfinished-segment") {
        apply(await nextPoll("first"), "muted", false);
        await until(() => events.includes("stopped 1"), "mute to stop the partial phrase");
      }
      await delay(150);
      assert.deepEqual(speechReports, [start]);
      acknowledgeStart();
      await until(() => speechReports.length === 2, "finish for the original onset");
      assert.deepEqual(speechReports, [start, { ...start, phase: inputDevice === "capture-limit" ? "capture-limit" : "finish" }]);
      assert.deepEqual(posted, []);
    });
  }

  it("uses the 30-second microphone guard and ordinary finish with a 4.1 daemon", async t => {
    const { events, speechReports, posted, acknowledgeStart } = await launch(t, { inputDevice: "capture-limit", daemonProtocol: "4.1" });
    const start = { phase: "start", speechStartUs: 123_456, revision: "first" };
    await until(() => speechReports.length === 1, "legacy capture onset");
    assert.ok(events.includes("capture limit 30 s"));
    acknowledgeStart();
    await until(() => speechReports.length === 2, "legacy overflow settlement");
    assert.deepEqual(speechReports, [start, { ...start, phase: "finish" }]);
    assert.deepEqual(posted, []);
  });

  it("a stalled onset acknowledgment lets the decoded cancel and queued utterance post in spoken order", async t => {
    const inputDevice = "stalled-onset";
    const { speechReports, posted, captureBounds, events, nextPoll } = await launch(t, { inputDevice, initialCapture: false });
    const capture = { capture: true, captureRevision: "same-capture", inputDevice, roster: [] };
    (await nextPoll("first")).end(JSON.stringify({ ...capture, revision: "before-countdown", endOfSpeechMs: 5000 }));
    await until(() => speechReports.some(report => report.speechStartUs === 625) && events.includes("decode Cancel."), "recorded onset and decoded cancel");
    assert.equal(posted.length, 0);
    (await nextPoll("before-countdown")).end(JSON.stringify({ ...capture, revision: "countdown", endOfSpeechMs: 500 }));
    // The fixture withholds the first acknowledgment until teardown.
    await until(() => posted.length === 2, "both transcripts despite the stalled acknowledgment", 3000);
    assert.deepEqual(posted.map(post => post.text), ["Cancel.", "next"]);
    assert.deepEqual(speechReports.map(report => report.revision), ["same-capture", "same-capture"]);
    assert.deepEqual(posted.map(post => post.revision), ["same-capture", "same-capture"]);
    assert.deepEqual(captureBounds.map(bound => bound.onset), ["625", "1625"]);
  });

  // A daemon-directed hold that heard speech is ended and posted when its revision changes, so its words
  // survive an input change. A mute is different: the daemon says stop listening, and the open hold is
  // discarded rather than moved into decoding.
  it("an open daemon-directed hold is discarded, not ended and posted, when the daemon says stop listening", async t => {
    const { speechReports, posted, nextPoll, diagnostics } = await launch(t, { held: true, inputDevice: "partial-hold" });
    await until(() => speechReports.length === 2, "the hold to hear speech");
    const muted = await nextPoll("first");
    muted.setHeader("x-voice-stop-listening", "1");
    muted.end(JSON.stringify({ revision: "muted", capture: false, inputDevice: "partial-hold", roster: [] }));
    await nextPoll("muted");
    await until(() => diagnostics.some(line => line.includes("event=hold-cancelled reason=directive-change")), "the open hold to be discarded");
    await delay(300);
    assert.deepEqual(posted, [], "nothing posts after the operator stopped listening");
    assert.ok(!diagnostics.some(line => line.includes("event=hold-ended")), "the hold was not moved into decoding");
  });

  it("a daemon-directed hold a directive change reopens posts what it heard before and after, each under its own revision", async t => {
    const { events, nextPoll, posted, drops, diagnostics } = await launch(t, { held: true, inputDevice: "reopened-hold" });
    await until(() => events.filter(event => event === "holding audio").length === 1, "the first part of the hold");
    const change = await nextPoll("first");
    change.setHeader("x-voice-held-revision", "reopened");
    change.end(JSON.stringify({ revision: "reopened", capture: true, inputDevice: "reopened-hold", roster: [] }));
    await until(() => events.filter(event => event === "holding audio").length === 2, "the microphone to reopen under the new revision");
    const keyUp = await nextPoll("reopened");
    keyUp.setHeader("x-voice-release-revision", "reopened");
    keyUp.setHeader("x-voice-release-host-ms", "1000");
    keyUp.end(JSON.stringify({ revision: "released", capture: false, inputDevice: "reopened-hold", roster: [] }));
    await until(() => posted.some(post => post.revision === "reopened") && posted.some(post => post.revision === "first"),
      "both parts of the hold to post");
    const texts = (revision: string) => posted.filter(post => post.revision === revision).map(post => post.text);
    assert.equal(texts("first").length, 1, "the first part posts once, under the replaced revision");
    assert.match(texts("first")[0]!, /^first part\b/u);
    assert.equal(texts("reopened").length, 1, "the rest posts once at key-up, under the new revision");
    assert.match(texts("reopened")[0]!, /^rest of the hold\b/u);
    assert.ok(!texts("reopened")[0]!.includes("first part"), "the reopened microphone posts only its own speech");
    assert.deepEqual(drops, []);
    // Stderr is collected separately from the posts: wait for the line rather than assume it is in.
    await until(() => diagnostics.some(line => line.includes("event=hold-ended reason=directive-change revision=first")), "hold-ended line");
  });

  // A daemon-directed revision an input change replaced while held, whose key-up reaches the listener
  // with that poll: the capture ends at key-up and decodes. The daemon keeps listing it on the next poll
  // (since this fix), so it survives that poll and posts its words once. A daemon that did not list it,
  // as before, made the listener discard it there.
  for (const listed of [true, false]) {
    it(listed ? "a replaced held revision still decoding survives the next poll that lists it and posts once"
      : "a replaced held revision still decoding is discarded by a next poll that does not list it", async t => {
      const { events, nextPoll, posted, drops, diagnostics, child } = await launch(t, { held: true, inputDevice: "blocked-decoder" });
      await until(() => events.includes("holding audio"), "the hold to buffer speech");
      const keyUp = await nextPoll("first");
      keyUp.setHeader("x-voice-release-revision", "first");
      keyUp.setHeader("x-voice-release-host-ms", "1000");
      keyUp.end(JSON.stringify({ revision: "replaced", capture: false, inputDevice: "blocked-decoder", roster: [] }));
      await until(() => events.includes("decode queued hold"), "the hold to enter the blocked decoder");
      const followUp = await nextPoll("replaced");
      if (listed) followUp.setHeader("x-voice-draining-revisions", "first");
      followUp.end(JSON.stringify({ revision: "next", capture: false, inputDevice: "blocked-decoder", roster: [] }));
      await nextPoll("next");
      if (listed) {
        assert.deepEqual(drops, [], "it survives the poll while decoding");
        writeFileSync(join(dir, "decode-" + child.pid), "");
        await until(() => posted.length === 1, "its words to post");
        await delay(300);
        assert.deepEqual(posted, [{ text: "queued hold final phrase", revision: "first" }], "once, under its own revision");
      } else {
        await until(() => diagnostics.some(line => line.includes("event=decode-cancelled")), "the capture to be discarded");
        writeFileSync(join(dir, "decode-" + child.pid), "");
        await delay(300);
        assert.deepEqual(posted, [], "its words never post");
      }
    });
  }

  for (const ending of ["directive changes end", "key-up releases"]) {
    it(`daemon-directed holds that ${ending} share the eight-capture drain cap`, async t => {
      const { events, nextPoll, drops, uploads, stallNextUpload } = await launch(t, { held: true, inputDevice: "partial-hold" });
      stallNextUpload();
      // Each poll ends the open hold, by a directive change or by its key-up, and opens the next hold,
      // whose microphone hears speech again.
      let revision = "first";
      const released: string[] = [];
      for (let index = 1; index <= 9; index++) {
        await until(() => events.filter(event => event === "holding audio").length === index, "hold " + index);
        const poll = await nextPoll(revision);
        if (ending === "key-up releases") {
          // As the daemon does, keep listing every earlier release it may still deliver.
          if (released.length) poll.setHeader("x-voice-draining-revisions", released.join(","));
          poll.setHeader("x-voice-release-revision", revision);
          poll.setHeader("x-voice-release-host-ms", "1000");
          released.push(revision);
        }
        revision = "next-" + index;
        poll.setHeader("x-voice-held-revision", revision);
        poll.end(JSON.stringify({ revision, capture: true, inputDevice: "partial-hold", roster: [] }));
        if (index === 1) await until(() => uploads.length === 1, "the first hold's upload to be in flight");
      }
      // The ninth ended hold evicts the first, whose upload may already have arrived.
      await until(() => drops.length === 1, "eviction report");
      assert.equal(drops[0]!.reason, "post-failed");
      assert.equal(drops[0]!.revision, "first");
    });
  }

  it("key-up releases only the abandoned onset while the completed hold drains as one message", async t => {
    const { speechReports, posted, nextPoll, apply } = await launch(t, { held: true, inputDevice: "partial-hold" });
    await until(() => speechReports.length === 2, "both onset reports");
    const off = await nextPoll("first");
    off.setHeader("x-voice-release-revision", "first");
    off.setHeader("x-voice-release-host-ms", "1000");
    apply(off, "released", false);
    await until(() => speechReports.length >= 3 && posted.length === 1, "partial release and the completed transcript");
    assert.deepEqual(speechReports.filter(r => r.phase === "finish"), [{ phase: "finish", speechStartUs: 626, revision: "first" }]);
    assert.deepEqual(posted.map(p => p.text), ["completed hold final phrase"]);
  });

  it("a held phrase past the capture limit reports the limit once for the hold and delivers nothing on release", async t => {
    const { events, speechReports, posted, nextPoll, apply } = await launch(t, { held: true, inputDevice: "held-capture-limit" });
    const start = { phase: "start", speechStartUs: 625, revision: "first" };
    await until(() => speechReports.length === 2, "the hold's onset and its capture-limit report");
    assert.deepEqual(speechReports, [start, { ...start, phase: "capture-limit" }]);
    const release = await nextPoll("first");
    release.setHeader("x-voice-release-revision", "first");
    release.setHeader("x-voice-release-host-ms", "1000");
    apply(release, "off", false);
    await nextPoll("off");
    await until(() => events.includes("stopped 1"), "release to close the hold");
    await delay(150);
    // Neither the first phrase nor any later one is decoded or posted, and the onset is not settled twice.
    assert.deepEqual(posted, []);
    assert.ok(!events.some(e => e.startsWith("decode ")));
    assert.deepEqual(speechReports, [start, { ...start, phase: "capture-limit" }]);
  });

  for (const backend of ["fluidaudio", "sherpa-onnx"]) {
    it(backend + " retries the identical pause acknowledgement after transient 503s", async t => {
      const { nextPoll, apply, instanceIds } = await launch(t, { sherpa: backend === "sherpa-onnx", initialCapture: false });
      for (let attempt = 0; attempt < 2; attempt++) {
        const ack = await nextPoll("first");
        ack.writeHead(503).end();
      }
      apply(await nextPoll("first"), "recovered", false);
      await nextPoll("recovered");
      assert.equal(instanceIds.size, 1);
    });

    it(backend + " waits through mute, primes the resumed roster and posts under the new capture revision", async t => {
      const sherpa = backend === "sherpa-onnx";
      const { nextPoll, apply, events, posted, hellos, instanceIds } = await launch(t, {
        sherpa, initialCapture: false, inputDevice: "two-utterances",
      });
      const muted = await nextPoll("first");
      assert.deepEqual(posted, []);
      apply(muted, "resumed", true, ["Steve"]);
      await until(() => posted.length > 0, "fixture transcription to reach the daemon");
      assert.ok(events.includes('prime ["Steve"]'));
      assert.deepEqual(posted[0], { text: "first", revision: "resumed" });
      assert.equal(hellos.find(hello => hello.modelLoaded)?.version,
        sherpa ? VOICE_LISTENER_PROTOCOL_VERSION : SWIFT_PROTOCOL_WITHOUT_HOLD_PIPE);
      assert.equal(instanceIds.size, 1);
      assert.ok([...instanceIds][0]);
    });
  }

  it("applies revised end-of-speech timing to the running Swift microphone listener", async t => {
    const captureRevision = "automatic-capture";
    const { events, posted, nextPoll } = await launch(t, { initialCapture: false });
    let revision = "active";
    (await nextPoll("first")).end(JSON.stringify({ revision, captureRevision, capture: true, inputDevice: "built-in", roster: [] }));
    await until(() => events.includes("decode in-flight"), "decode to start before the edit");
    for (const endOfSpeechMs of [500, 5000]) {
      const poll = await nextPoll(revision);
      revision = String(endOfSpeechMs);
      poll.end(JSON.stringify({ revision, captureRevision, capture: true, inputDevice: "built-in", roster: [], endOfSpeechMs }));
    }
    const replacement = await nextPoll(revision);
    await until(() => events.includes("silence interval 5000 ms") && posted.length === 2, "final setting and buffered speech");
    assert.deepEqual(events.filter(e => /^(opened|stopped) /.test(e)), ["opened 1"]);
    assert.deepEqual(posted, [{ text: "in-flight", revision: captureRevision }, { text: "buffered", revision: captureRevision }]);
    assert.deepEqual(events.filter(e => e.startsWith("silence interval")), [
      "silence interval 2000 ms", "silence interval 500 ms", "silence interval 5000 ms",
    ]);
    replacement.end(JSON.stringify({ revision: "resumed", captureRevision: "new-capture", capture: true, inputDevice: "built-in", roster: [] }));
    await until(() => events.includes("opened 2"), "new capture authorization to open a fresh microphone");
    assert.deepEqual(events.filter(e => /^(opened|stopped) /.test(e)), ["opened 1", "stopped 1", "opened 2"]);
  });

  it("restarts an open Swift microphone with the new limit when a duration edit replaces its capture grant", async t => {
    const { events, posted, nextPoll } = await launch(t, { initialCapture: false });
    const capture = { capture: true, inputDevice: "built-in", roster: [] };
    (await nextPoll("first")).end(JSON.stringify({ ...capture, revision: "original:0", captureRevision: "original", captureSeconds: 300 }));
    await until(() => events.includes("decode in-flight"), "speech from the five-minute microphone to enter decoding");
    (await nextPoll("original:0")).end(JSON.stringify({ ...capture, revision: "replacement:0", captureRevision: "replacement", captureSeconds: 120 }));
    await until(() => events.includes("opened 2") && posted.some(p => p.revision === "replacement"), "replacement microphone to capture and post");
    assert.deepEqual(events.filter(e => /^(capture limit|opened|stopped) /.test(e)), [
      "capture limit 300 s", "opened 1", "stopped 1", "capture limit 120 s", "opened 2",
    ]);
    assert.deepEqual(posted, [{ text: "fresh", revision: "replacement" }]);
  });

  it("rejects an invalid end-of-speech duration before opening the microphone", async t => {
    const { events, diagnostics, nextPoll, child, closed } = await launch(t, { initialCapture: false });
    const poll = await nextPoll("first");
    poll.end(JSON.stringify({ revision: "invalid", capture: true, inputDevice: "built-in", roster: [], endOfSpeechMs: 0 }));
    await until(() => child.exitCode !== null, "invalid capture directive to stop the listener");
    assert.deepEqual(await closed, [1, null]);
    assert.ok(diagnostics.includes("Voice listener stopped. Check the daemon, local models and selected input."));
    assert.deepEqual(events.filter(e => e.startsWith("opened ") || e.startsWith("silence interval ")), []);
  });

  it("the managed Swift listener authenticates its daemon before delivering its first hello", async t => {
    const endpointFile = join(dir, "desktop.json");
    const tokenFile = join(dir, "desktop-token");
    writeFileSync(tokenFile, ensureToken());
    const previous = new AbortController();
    await serveDesktopVoice(() => assert.fail("unused endpoint"), endpointFile, previous.signal);
    const staleCertificate = JSON.parse(readFileSync(endpointFile, "utf8")).certificate;
    previous.abort();

    const received: string[] = [];
    const current = new AbortController();
    t.after(() => current.abort());
    await serveDesktopVoice((req, res) => {
      received.push(req.url!);
      res.end("{}");
    }, endpointFile, current.signal);
    const endpoint = JSON.parse(readFileSync(endpointFile, "utf8"));
    const run = async (certificate: string) => {
      // A denial lets the real helper send its hello and exit without touching audio hardware.
      const child = spawn(join(dir, "listener"), [], { env: {
        ...process.env, VOICE_FIXTURE_PERMISSION: "denied", MISSION_VOICE_MODEL_DIR: dir,
        MISSION_VOICE_TOKEN_FILE: tokenFile, MISSION_VOICE_DAEMON_CERT: certificate,
        MISSION_VOICE_DAEMON_URL: "https://127.0.0.1:" + endpoint.port,
      } });
      await once(child, "close");
    };
    await run(staleCertificate);
    assert.deepEqual(received, []);
    await run(endpoint.certificate);
    assert.deepEqual(received, ["/voice/listener/hello"]);
  });

  it("a reconnecting desktop supervisor reclaims its live lease only for its own replacement helper", async t => {
    ensureToken();
    applyFeatureFlagIntent({ kind: "flag", id: "voice", enabled: true });
    setVoiceConfig({ backend: "fluidaudio", muted: false });
    const app = new Hono();
    const starts: { id: string | undefined; status: number }[] = [];
    let captures = 0;
    app.use("/voice/listener/hello", async (c, next) => {
      const { modelLoaded } = await c.req.raw.clone().json();
      await next();
      if (!modelLoaded) starts.push({ id: c.req.header("x-voice-listener-id"), status: c.res.status });
    });
    app.use("/voice/listener/directive", async (c, next) => {
      await next();
      if (!c.req.query("revision") && (await c.res.clone().json()).capture) captures++;
    });
    registerVoiceRoutes(app);
    const endpointFile = join(dir, "reconnect.json");
    const lifetime = new AbortController();
    await serveDesktopVoice(getRequestListener(app.fetch), endpointFile, lifetime.signal);
    const { port, certificate } = JSON.parse(readFileSync(endpointFile, "utf8"));
    const endpoint = () => ({ origin: "https://127.0.0.1:" + port, certificate });
    const desktop = nativeVoiceListener(join(dir, "listener"), endpoint);
    const other = nativeVoiceListener(join(dir, "listener"), endpoint);
    t.after(async () => { await Promise.all([desktop.stop(), other.stop()]); lifetime.abort(); });
    const off = voiceStateOff();
    const ready = { ...off, mode: "listening", model: { ...off.model, status: "ready", backend: "fluidaudio", directory: dir } } as const;
    desktop.update(ready, true);
    await until(() => captures === 1, "first Swift helper to acquire capture");
    other.update(ready, true);
    await until(() => starts.length >= 2, "competing helper's hello");
    await other.stop();
    assert.equal(starts[1]!.status, 409);
    assert.notEqual(starts[1]!.id, starts[0]!.id);
    desktop.update(off, false); // The shell stops its child on event stream loss.
    desktop.update(ready, true); // A fresh snapshot from the same daemon restores it.
    await until(() => starts.length >= 3, "replacement helper's hello");
    assert.deepEqual(starts[2], starts[0]);
    assert.equal(starts[2]!.status, 200);
    await until(() => captures === 2, "replacement to acquire capture before lease expiry");
  });

  it("explains the authorized-terminal prerequisite on first launch and keeps unapproved capture closed", async t => {
    const { nextPoll, hellos, events, diagnostics, posted, child, closed } = await launch(t, { microphone: "not-determined" });
    await nextPoll("first"); // The helper has now applied a directive requesting capture.
    child.kill();
    await closed;
    assert.equal(hellos[0]?.modelLoaded, false);
    assert.equal(hellos.at(-1)?.modelLoaded, true);
    assert.ok(hellos.every(hello => hello.microphone === "not-determined"));
    assert.deepEqual(events.filter(event => event.startsWith("opened ")), []);
    assert.deepEqual(posted, []);
    assert.equal(diagnostics.filter(line => line.includes("terminal app that already has microphone access")).length, 1);
  });

  it("finishes the outstanding loading heartbeat before publishing listener readiness", async (t) => {
    const { hellos } = await launch(t, { slowLoad: true });
    await until(() => hellos.length >= 3, "ready hello and delayed heartbeat");
    assert.deepEqual(hellos.map(h => h.modelLoaded), [false, false, true]);
    for (const hello of hellos) assert.equal(hello.version, SWIFT_PROTOCOL_WITHOUT_HOLD_PIPE);
  });

  it("a stopped engine refreshes the directive and reopens the same selection with fresh audio", async (t) => {
    const { child, nextPoll, apply, events, posted } = await launch(t, { inputDevice: "reconfigured" });
    await nextPoll("first");
    await until(() => events.includes("decode in-flight"), "old segment in progress");
    child.kill("SIGUSR1");
    const refresh = await nextPoll(null);
    await until(() => events.includes("stopped 1"), "stopped input to close");
    apply(refresh, "first", true);
    await until(() => events.includes("released fresh"), "fresh segment delivery");
    assert.deepEqual(posted, [{ text: "fresh", revision: "first" }]);
  });

  it("a stopped engine exits if the selected UID is unavailable on reopen", async (t) => {
    const { child, nextPoll, apply, closed, events, diagnostics } = await launch(t, { inputDevice: "unplugged" });
    await nextPoll("first");
    child.kill("SIGUSR1");
    apply(await nextPoll(null), "first", true);
    assert.deepEqual(await closed, [1, null]);
    assert.match(diagnostics.join("\n"), /selected microphone input is unavailable/);
    assert.ok(events.includes("stopped 1"));
  });

  it("capture on/off/on closes the first input and posts only fresh speech when the old decoder completes", async (t) => {
    const { events, posted, nextPoll, apply } = await launch(t);
    await until(() => events.includes("decode in-flight"), "first microphone decoding");
    apply(await nextPoll("first"), "muted", false);
    const muted = await nextPoll("muted");
    assert.deepEqual(events.filter(e => e.startsWith("opened ")), ["opened 1"]);
    await until(() => events.includes("released microphone 1"), "microphone release while muted");
    assert.ok(events.includes("stopped 1"));
    apply(muted, "resumed", true);
    await nextPoll("resumed");
    await until(() => events.includes("released in-flight") && events.includes("released buffered") &&
      events.includes("released fresh"), "old and new segments to finish processing");
    assert.deepEqual(events.filter(e => e.startsWith("opened ")), ["opened 1", "opened 2"]);
    assert.deepEqual(events.filter(e => e.startsWith("decode ")), ["decode in-flight", "decode fresh"]);
    assert.deepEqual(posted, [{ text: "fresh", revision: "resumed" }]);
  });

  it("key release closes the microphone and drains the in-flight, queued and final speech on the held revision", async (t) => {
    const { events, posted, nextPoll, apply } = await launch(t);
    await until(() => events.includes("decode in-flight"), "recognition in progress");
    const off = await nextPoll("first");
    off.setHeader("x-voice-release-revision", "first");
    off.setHeader("x-voice-release-host-ms", "2500");
    apply(off, "released", false);
    await nextPoll("released");
    await until(() => posted.length === 3, "all held speech to drain after closing");
    assert.ok(events.includes("stopped 1"));
    assert.ok(events.indexOf("stopped 1") < events.indexOf("decode final phrase"));
    assert.deepEqual(events.filter(e => e.startsWith("opened ")), ["opened 1"]);
    assert.deepEqual(posted, ["in-flight", "buffered", "final phrase"].map(text => ({ text, revision: "first" })));
  });

  it("primes the recognizer with the replacement roster while capture stays enabled", async (t) => {
    const first = ["Steve", "Atlas"];
    const replacement = ["Atlas", "Luna"];
    const { events, nextPoll, apply } = await launch(t, { roster: first });
    const primings = () => events.filter(e => e.startsWith("prime ")).map(e => JSON.parse(e.slice(6)));
    await until(() => primings().length === 1, "initial recognizer priming");
    apply(await nextPoll("first"), "roster-change", true, replacement);
    await until(() => primings().length >= 2, "updated recognizer priming");
    assert.deepEqual(primings(), [first, replacement]);
  });

  it("opens the Swift microphone only between dedicated key-down and key-up directives", async t => {
    const { events, posted, nextPoll, apply } = await launch(t, { initialCapture: false });
    const lifecycle = () => events.filter(e => /^(opened|stopped) /.test(e));
    let idle = await nextPoll("first");
    assert.deepEqual(lifecycle(), []);
    for (const n of [1, 2]) {
      const held = "held-" + n;
      idle.setHeader("x-voice-held-revision", held);
      apply(idle, held, true);
      const release = await nextPoll(held);
      assert.equal(lifecycle().at(-1), "opened " + n);
      assert.equal(posted.some(p => p.revision === held), false);
      release.setHeader("x-voice-release-revision", held);
      release.setHeader("x-voice-release-host-ms", "1000");
      apply(release, "idle-" + n, false);
      idle = await nextPoll("idle-" + n);
      await until(() => posted.some(p => p.revision === held), "held audio delivered on release");
      assert.equal(lifecycle().at(-1), "stopped " + n);
    }
    assert.deepEqual(lifecycle(), ["opened 1", "stopped 1", "opened 2", "stopped 2"]);
  });

  it("delivers every phrase of a hold in order as one message only after confirmed release", async t => {
    const { events, posted, captureBounds, nextPoll, apply } = await launch(t, { held: true });
    await until(() => events.includes("holding audio"), "held microphone");
    const release = await nextPoll("first");
    assert.deepEqual(posted, []);
    release.setHeader("x-voice-release-revision", "first");
    release.setHeader("x-voice-release-host-ms", "1000");
    apply(release, "off", false);
    await until(() => posted.length === 1, "the hold's one message");
    // Each phrase decodes on its own; a pause inside the hold never splits the message it joins.
    assert.deepEqual(events.filter(e => e.startsWith("decode ")),
      ["phrase 1", "phrase 2", "phrase 3", "phrase 4", "final phrase"].map(label => "decode " + label));
    assert.deepEqual(posted, [{ text: "phrase 1 phrase 2 phrase 3 phrase 4 final phrase", revision: "first" }]);
    assert.deepEqual(captureBounds, [{ start: "125", onset: "625", end: "1" }]);
    assert.ok(events.indexOf("stopped 1") < events.indexOf("decode phrase 1"));
  });

  it("closes a held microphone and discards all speech on a Unix-only release", async t => {
    const { events, posted, nextPoll, apply } = await launch(t, { held: true });
    await until(() => events.includes("holding audio"), "held microphone");
    const release = await nextPoll("first");
    release.setHeader("x-voice-release-revision", "first");
    release.setHeader("x-voice-release-at", String(Date.now()));
    apply(release, "off", false);
    await nextPoll("off");
    await until(() => events.includes("released microphone 1"), "discarded hold to close");
    assert.deepEqual(posted, []);
    assert.ok(!events.some(e => e.startsWith("decode ")));
  });

  it("records a second hold while the first is decoding and drains both in spoken order", async t => {
    const { events, posted, nextPoll, apply } = await launch(t, { held: true, inputDevice: "rapid-press" });
    function keyUp(res: ServerResponse, from: string, to: string) {
      res.setHeader("x-voice-release-revision", from);
      res.setHeader("x-voice-release-host-ms", "1000");
      res.setHeader("x-voice-draining-revisions", from === "first" ? "first" : "first,second");
      apply(res, to, false);
    }
    keyUp(await nextPoll("first"), "first", "off");
    await until(() => events.includes("decode first hold"), "first hold decoding before next press");
    const second = await nextPoll("off");
    second.setHeader("x-voice-held-revision", "second");
    second.setHeader("x-voice-draining-revisions", "first");
    apply(second, "second", true);
    await until(() => posted.length === 1, "previous hold to finish while recording the next");
    assert.deepEqual(posted.map(p => [p.revision, p.text]), [["first", "first hold final phrase"]]);
    keyUp(await nextPoll("second"), "second", "off-again");
    await until(() => posted.length === 2, "second hold to drain");
    // Each hold is its own message.
    assert.deepEqual(posted.slice(1).map(p => [p.revision, p.text]), [["second", "phrase 1 phrase 2 phrase 3 phrase 4 final phrase"]]);
  });

  it("rechecks a combined release and press before opening a second exclusive microphone", async t => {
    const { events, nextPoll, apply, posted, child } = await launch(t, { held: true, inputDevice: "exclusive" });
    const press = await nextPoll("first");
    press.setHeader("x-voice-release-revision", "first");
    press.setHeader("x-voice-release-host-ms", "1000");
    press.setHeader("x-voice-held-revision", "second");
    press.setHeader("x-voice-draining-revisions", "first");
    apply(press, "second", true);
    await nextPoll("second");
    child.kill("SIGUSR2"); // Deliver the old input's final tap while the poll is pending.
    const refresh = await nextPoll(null);
    assert.ok(events.includes("stopped 1"));
    assert.ok(!events.includes("opened 2"));
    refresh.setHeader("x-voice-held-revision", "second");
    refresh.setHeader("x-voice-draining-revisions", "first");
    apply(refresh, "second", true);
    await until(() => posted.length === 1, "first hold to finish during the second capture");
    assert.ok(events.indexOf("opened 2") > events.indexOf("stopped 1"));
    assert.deepEqual(posted.map(p => p.text), ["first hold final phrase"]);
    assert.ok(!events.includes("overlapping microphones"));
  });

  it("mute can cancel a closing tap before a pending second press opens its microphone", async t => {
    const { events, nextPoll, apply, posted } = await launch(t, { held: true, inputDevice: "exclusive" });
    const press = await nextPoll("first");
    press.setHeader("x-voice-release-revision", "first");
    press.setHeader("x-voice-release-host-ms", "1000");
    press.setHeader("x-voice-held-revision", "second");
    press.setHeader("x-voice-draining-revisions", "first");
    apply(press, "second", true);
    apply(await nextPoll("second"), "muted", false);
    await nextPoll("muted");
    await until(() => events.includes("released microphone 1"), "revoked tap to close");
    assert.ok(!events.includes("opened 2"));
    assert.deepEqual(posted, []);
  });

  it("re-decodes a segment straddling key-up when the directive arrives during recognition", async (t) => {
    const { events, posted, nextPoll, apply } = await launch(t);
    await until(() => events.includes("decode in-flight"), "recognition before release");
    const off = await nextPoll("first");
    off.setHeader("x-voice-release-revision", "first");
    off.setHeader("x-voice-release-at", String(Date.now() + 60_000));
    off.setHeader("x-voice-release-host-ms", "1000");
    apply(off, "released", false);
    await until(() => posted.length === 3, "clipped in-flight result, queue and tail");
    assert.ok(events.includes("decode in-flight-clipped"));
    assert.deepEqual(posted.map(p => p.text), ["in-flight-clipped", "buffered", "final phrase"]);
  });

  it("re-decodes the clipped prefix if the POST reaches the daemon before the key-up directive arrives", async (t) => {
    const { events, posted } = await launch(t, { inputDevice: "two-utterances", firstPostCutoff: 1000 });
    await until(() => posted.length === 3, "server refusal followed by clipped result and next segment");
    assert.ok(events.includes("decode first-clipped"));
    assert.deepEqual(posted.map(p => p.text), ["first", "first-clipped", "second"]);
  });

  it("spaces and bounds repeated held responses so later speech can be delivered", async t => {
    const { posted, heldAttempts, events } = await launch(t, { inputDevice: "two-utterances", repeatedHeld: true });
    await until(() => posted.some(p => p.text === "second"), "next segment after repeated held responses");
    assert.ok(heldAttempts.length > 1 && heldAttempts.length <= 3);
    for (let i = 1; i < heldAttempts.length; i++) assert.ok(heldAttempts[i]! - heldAttempts[i - 1]! >= 200);
    assert.deepEqual(events.filter(e => e.startsWith("decode ")), ["decode first", "decode second"]);
  });

  it("retries a held POST before later speech without decoding it a second time", async (t) => {
    const { posted, events } = await launch(t, { inputDevice: "two-utterances", firstPostHeld: true });
    await until(() => posted.length === 3, "retry and subsequent delivery");
    assert.deepEqual(posted.map(p => p.text), ["first", "first", "second"]);
    assert.deepEqual(events.filter(e => e.startsWith("decode ")), ["decode first", "decode second"]);
  });

  it("delivers the next segment on the same active microphone after a transcription failure", async (t) => {
    const { events, posted, child, instanceIds } = await launch(t, { inputDevice: "two-segments" });
    await until(() => events.includes("released next"), "second segment to finish");
    assert.deepEqual(events.filter(e => e.startsWith("decode ")), ["decode undecodable", "decode next"]);
    assert.deepEqual(posted, [{ text: "next", revision: "first" }]);
    assert.equal(instanceIds.size, 1, "hello, polling and delivery must identify the same listener process");
    assert.match([...instanceIds][0] ?? "", /^[0-9a-f-]{36}$/i);
    assert.deepEqual(events.filter(e => /^(opened|stopped|released microphone) /.test(e)), ["opened 1"]);
    assert.equal(child.exitCode, null);
  });

  it("reports a terminal utterance rejection without its text and continues capturing", async t => {
    const { events, diagnostics, posted } = await launch(t, { inputDevice: "two-utterances", firstPostAccepted: false });
    await until(() => events.includes("released second"), "second utterance to finish");
    assert.deepEqual(posted.map(p => p.text), ["first", "second"]);
    // One structured line per post, with its answer and never the words.
    // Each successful decode also logs its timing; this test covers what the posts report.
    assert.deepEqual(diagnostics.filter(line => !line.includes("event=phrase-decoded")).map(line => line.replace(/ holdMs=\d+/u, "")), [
      "Voice listener dictation event=posted reason=declined revision=first phrases=1 released=false",
      "Voice listener dictation event=posted reason=accepted revision=first phrases=1 released=false",
    ]);
  });

  it("posts the next utterance on the same active microphone after the daemon rejects the first POST", async (t) => {
    const { events, posted, child } = await launch(t, { inputDevice: "two-utterances", firstPostStatus: 503 });
    await until(() => events.includes("released second"), "listener to finish the second delivery");
    assert.deepEqual(posted, [{ text: "first", revision: "first" }, { text: "second", revision: "first" }]);
    assert.deepEqual(events.filter(e => /^(opened|stopped|released microphone) /.test(e)), ["opened 1"]);
    assert.equal(child.exitCode, null);
  });

  it("a failed directive poll stops and releases an active microphone and the process exits with failure", { timeout: 10000 }, async (t) => {
    const { events, posted, child, closed, nextPoll } = await launch(t);
    await until(() => events.includes("decode in-flight"), "first microphone decoding");
    const response = await nextPoll("first");
    response.writeHead(503).end();
    await until(() => child.exitCode !== null || child.signalCode !== null, "listener exit after poll failure");
    assert.deepEqual(await closed, [1, null]);
    assert.deepEqual(events.filter(e => e.endsWith(" 1")), ["opened 1", "stopped 1", "released microphone 1"]);
    assert.deepEqual(posted, []);
  });

  it("an unarmed native listener completes an active spoken reply across a 3.5-second daemon stall without restarting", { timeout: 45_000 }, async t => {
    ensureNativeStateLockAddon();
    const speechHome = tempDir("listener-stall-speech-");
    t.after(() => rmSync(speechHome, { recursive: true, force: true }));
    const supervisor = newFixtureSupervisor("shell");
    const previousShellKey = process.env.MISSION_VOICE_SHELL_PUBLIC_KEY;
    Object.assign(process.env, supervisor.daemonEnv);
    t.after(() => {
      if (previousShellKey === undefined) delete process.env.MISSION_VOICE_SHELL_PUBLIC_KEY;
      else process.env.MISSION_VOICE_SHELL_PUBLIC_KEY = previousShellKey;
    });

    const instance = supervisor.newInstance();
    let lastDirectiveKey = "";
    const pendingPolls: ServerResponse[] = [];
    const currentDirective = () => {
      const speak = speech.speak(instance);
      const key = speech.directiveKey || "idle";
      return {
        key,
        body: JSON.stringify({ revision: key, capture: false, inputDevice: "built-in", roster: [], ...(speak && { speak }) }),
      };
    };
    const flushPolls = () => {
      const { key, body } = currentDirective();
      if (key === lastDirectiveKey) return;
      lastDirectiveKey = key;
      while (pendingPolls.length > 0) {
        const res = pendingPolls.shift()!;
        if (!res.writableEnded && !res.destroyed) res.end(body);
      }
    };
    const speech = new VoiceSpeechManager({
      directory: join(speechHome, "voice"),
      now: () => performance.now(),
      changed: flushPolls,
      target: () => ({ instance, voice: { engine: "neural", id: VOICE_SPEECH_DEFAULT_NEURAL } }),
      synthesizer: {
        warm() {},
        stop() {},
        synthesize: async () => ({ wav: new Uint8Array([1, 2, 3, 4]), durationMs: 11_000 }),
      },
    });
    t.after(() => speech.dispose());
    assert.equal(speech.supervised(instance, "started", supervisor.proof(instance, "started")), "accepted");

    const listenerIds = new Set<string>();
    const diagnostics: string[] = [];
    let helloCount = 0;
    let stalledHello = false;
    let recoveredHelloAfterStall = false;
    let startedAt = 0;
    let endedAttempts = 0;
    let completionResult: string | undefined;
    let stallUntil = 0;

    const server = createServer(async (req, res) => {
      const url = new URL(req.url!, "http://localhost");
      assert.equal(req.headers["x-harness-token"], "fixture");
      assert.equal(req.headers["x-mission-voice-instance"], instance);
      const listenerId = req.headers["x-voice-listener-id"];
      if (typeof listenerId === "string") listenerIds.add(listenerId);

      if (url.pathname === "/voice/listener/directive") {
        const { key, body } = currentDirective();
        const rev = url.searchParams.get("revision");
        if (rev === null || rev !== key) {
          lastDirectiveKey = key;
          res.end(body);
        } else {
          pendingPolls.push(res);
        }
        return;
      }

      if (url.pathname.endsWith("/audio")) {
        const id = url.pathname.split("/")[4]!;
        const wav = speech.audio(id, instance);
        if (!wav) { res.writeHead(404).end(); return; }
        res.writeHead(200, { "content-type": "audio/wav" }).end(Buffer.from(wav));
        return;
      }

      let body = "";
      for await (const chunk of req) body += chunk;

      if (url.pathname === "/voice/listener/hello") {
        helloCount++;
        // The first periodic 10 s heartbeat arrives while unarmed playback is actively running.
        // Stall it for 3.5 s and fail transiently with 503 so the listener must retry without exiting.
        if (startedAt > 0 && !stalledHello) {
          stalledHello = true;
          stallUntil = Date.now() + 3_500;
          await delay(3_500);
          res.writeHead(503).end();
          return;
        }
        if (stalledHello) recoveredHelloAfterStall = true;
        res.end(JSON.stringify({ accepted: true, protocol: VOICE_LISTENER_PROTOCOL_VERSION }));
        return;
      }

      if (url.pathname.endsWith("/events")) {
        const id = url.pathname.split("/")[4]!;
        const event = JSON.parse(body) as { type: "started" | "ended" | "part-ended"; outcome?: "finished" | "stopped" | "failed" };
        if (event.type === "started") {
          startedAt = Date.now();
          assert.equal(speech.event(id, instance, "started"), "accepted");
          res.end(JSON.stringify({ ok: true }));
          return;
        }
        if (event.type === "ended") {
          endedAttempts++;
          // First completion attempt arrives during the active 3.5 s daemon stall; delay until
          // the stall clears and return 503 so Playback.confirmEnd retries cleanly.
          if (endedAttempts === 1) {
            const waitMs = Math.max(2_000, stallUntil - Date.now());
            await delay(waitMs);
            res.writeHead(503).end();
            return;
          }
          completionResult = speech.event(id, instance, "ended", event.outcome ?? "finished");
          res.end(JSON.stringify({ ok: completionResult === "accepted" }));
          return;
        }
      }
      res.end("{}");
    });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const address = server.address();
    assert.ok(address && typeof address === "object");

    // Spawn the real compiled unarmed Swift listener (no MISSION_VOICE_HOLD_PIPE).
    const child = spawn(join(dir, "listener"), [], {
      env: {
        ...process.env,
        MISSION_VOICE_DAEMON_URL: "http://127.0.0.1:" + address.port,
        MISSION_VOICE_LISTENER_INSTANCE: instance,
        MISSION_VOICE_TOKEN_FILE: join(dir, "token"),
        MISSION_VOICE_MODEL_DIR: dir,
        VOICE_FIXTURE_PERMISSION: "granted",
        VOICE_FIXTURE_PLAYBACK_MS: "11500",
      },
    });
    const initialPid = child.pid;
    assert.ok(initialPid && initialPid > 0, "native listener must have a valid OS pid");
    createInterface({ input: child.stderr }).on("line", line => diagnostics.push(line));
    const closed = once(child, "close");
    t.after(async () => {
      child.kill();
      await closed;
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    });

    await until(() => helloCount >= 2 && pendingPolls.length >= 1, "unarmed native listener startup and directive poll", 10_000);
    const job = speech.open("audition", "Build finished cleanly.", null)!;
    assert.ok(job);
    await until(() => job.state === "speaking", "unarmed native listener to start active spoken playback", 10_000);
    await until(() => stalledHello, "periodic heartbeat to arrive during active unarmed playback", 15_000);
    await until(() => job.state === "finished" && recoveredHelloAfterStall,
      "unarmed listener to complete active reply and recover heartbeat across the 3.5 s daemon stall", 15_000);

    assert.equal(child.pid, initialPid, "listener must retain its exact OS process identity");
    assert.equal(child.exitCode, null, "listener must stay alive without exiting during daemon stall");
    assert.equal(child.signalCode, null);
    assert.equal(listenerIds.size, 1, "all hellos, polls, and playback events must come from the same listener instance");
    assert.ok(endedAttempts >= 2, `completion report should retry across the stall, got ${endedAttempts} attempt(s)`);
    assert.equal(completionResult, "accepted", "daemon VoiceSpeechManager must accept the completion report");
    assert.equal(job.state, "finished");
    assert.equal(speech.listenerFailure, null, "no speech_stop_unconfirmed may be raised");
    assert.equal(diagnostics.filter(line => line.includes("Microphone access denied")).length, 0);
  });
});
