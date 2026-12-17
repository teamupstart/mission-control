/**
 * Opt-in macOS integration probe. Requires npm run build and an isolated
 * loopback port. Run explicitly after building the daemon.
 * node --test --import ./test/setup-state.mjs --import tsx test/workflow-daemon-load.ts
 */
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdirSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { tempDir } from "./temp-root.mjs";

test("built daemon serves voice deadlines while workflow retention and audits run", { timeout: 240_000 }, async t => {
  const home = tempDir("workflow-daemon-load-");
  const probe = createServer();
  probe.listen(0, "127.0.0.1");
  await once(probe, "listening");
  const address = probe.address();
  assert.ok(address && typeof address === "object");
  probe.close();
  await once(probe, "close");
  process.env.MISSION_HOME = home;
  process.env.MISSION_PORT = String(address.port);
  const { openDb, closeDb } = await import("../src/server/db.ts");
  const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
  const { desktopVoiceConnection } = await import("../src/main/voice-connection.ts");
  const { fixtureSupervisorEnv, fixtureVoiceSupervisor } = await import("./helpers/voice-supervisor.ts");
  const { voiceHostTimeUs } = await import("../src/server/voice/host-clock.ts");
  const { VOICE_LISTENER_PROTOCOL_VERSION, VoiceListenerDirectiveSchema } = await import("../src/shared/voice.ts");
  const { VOICE_DASHBOARD_CONFIRM_MS } = await import("../src/shared/voice-answers.ts");
  const { VOICE_INSTANCE_HEADER, VOICE_SPEECH_START_LIMIT_MS, VOICE_SPEECH_SYSTEM_LIMIT_MS,
    VOICE_SPEECH_CONFIRM_LIMIT_MS } = await import("../src/shared/voice-speech.ts");
  const base = "http://127.0.0.1:" + address.port;
  const db = openDb();
  const file = db.location()!;
  for (const id of ["voice", "workflow-history-retention"]) applyFeatureFlagIntent({ kind: "flag", id, enabled: true });
  applyFeatureFlagIntent({ kind: "flag", id: "copilot", enabled: false });
  // Keep an audit window after the old run expires. Digest reuse packs
  // the 24,500 references into one real 100-file image cleanup batch.
  const retained = join(home, "workflow-evidence", "retained");
  mkdirSync(retained, { recursive: true });
  for (let i = 0; i < 100; i++) writeFileSync(join(retained, String(i)), "image");
  const audit = JSON.stringify({
    nodeId: "auditor", submissionKey: "opaque-submission-1", workflowId: "workflow-review", workflowVersion: 8,
    guidance: { personaId: "builtin:test-evidence-auditor", revision: 1, digest: "aaaaaaaaaaaa" },
    round: 1, segment: 0, firstSubmission: true, firstAuditorAttempt: true,
    readinessSnapshot: { policy: "criterion_mapped_v1", evaluatorVersion: "criterion-mapped-v1", status: "ready" },
    outcome: "pass", rejectionCategories: [], downstreamProofRequests: [], possibleDownstreamProofOverreach: false,
    evidenceReadiness: { imageCount: 0, textArtifactCount: 0, checkCount: 1, checkOmittedBytes: 0,
      transcriptMessageCount: 2, transcriptTruncated: false, transcriptOmittedHeadBytes: 0, transcriptMiddleOmitted: false },
  });
  db.exec(`BEGIN;
    INSERT INTO workflow_runs(id,binding_id,workflow_version_id,status,current_phase,max_repair_rounds,
      trigger_source,trigger_key,started_at,updated_at,completed_at)
    VALUES ('old','binding','version','completed','complete',3,'manual','old',1,1,1),
           ('recent','binding','version','completed','complete',3,'manual','recent',unixepoch()*1000,unixepoch()*1000,unixepoch()*1000);
    WITH RECURSIVE n(i) AS (VALUES(0) UNION ALL SELECT i+1 FROM n WHERE i<612)
    INSERT INTO workflow_submissions(id,run_id,round,mode,trigger_source,trigger_key,evidence_fingerprint,
      context_json,evidence_json,status,created_at,updated_at,completed_at)
    SELECT 's'||i,'old',i+1,'inspector_only','manual','k'||i,'fp','{}','{}','completed',1,1,1 FROM n;
    WITH RECURSIVE n(i) AS (VALUES(0) UNION ALL SELECT i+1 FROM n WHERE i<24499)
    INSERT INTO workflow_submission_images(id,submission_id,staging_id,ordinal,display_name,caption,repository_scope,
      mime_type,bytes,sha256,storage_relative_path,availability,created_at)
    SELECT 'img'||i,'s'||(i/40),'stage'||i,i%40,'file.png','proof','repo-01','image/png',5,
      printf('%064x',i%100),'retained/'||(i%100),'retained',1 FROM n;
    WITH RECURSIVE n(i) AS (VALUES(0) UNION ALL SELECT i+1 FROM n WHERE i<59999)
    INSERT INTO workflow_node_attempts(id,submission_id,node_id,attempt,state,input_fingerprint,created_at,updated_at)
    SELECT 'attempt'||i,'s'||(i/100),'persona',i%100+1,'completed','fp',1,1 FROM n;
    WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<125000)
    INSERT INTO workflow_events(run_id,ts,event_kind,payload_json)
    SELECT 'old',i,'operator_note',json_object('note',printf('%036000d',i)) FROM n;
    COMMIT;`);
  db.prepare(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<2001)
    INSERT INTO workflow_events(run_id,ts,event_kind,payload_json)
    SELECT 'recent',i,'test_evidence_audit',? FROM n`).run(audit);
  closeDb();
  t.diagnostic(`Fixture: ${statSync(file).size} bytes, 127001 events, 60000 attempts, 24500 image references, 100 shared files`);

  const child = fork("dist/server/index.mjs", [], {
    execArgv: ["--import", "./test/helpers/workflow-daemon-monitor.mjs"],
    env: { ...process.env, ...fixtureSupervisorEnv, MISSION_SCOUT_RECONCILE_MS: "0" }, silent: true,
  });
  const exit = once(child, "exit");
  let log = "";
  for (const stream of [child.stdout!, child.stderr!]) stream.on("data", chunk => { log = (log + chunk).slice(-5000); });
  const controller = new AbortController();
  let running = true;
  let connection: ReturnType<typeof desktopVoiceConnection>;
  t.after(async () => {
    if (running) t.diagnostic(log);
    running = false;
    controller.abort();
    connection?.close();
    if (child.exitCode === null) child.kill("SIGTERM");
    await exit;
  });
  await t.waitFor(async () => {
    assert.equal(child.exitCode, null);
    assert.ok((await fetch(base + "/api/health")).ok);
    connection = desktopVoiceConnection();
    assert.ok(connection);
  }, { timeout: 15000 });
  const desktop = connection!;
  const owner = fixtureVoiceSupervisor();
  const headers = { "x-voice-listener-id": randomUUID(), [VOICE_INSTANCE_HEADER]: owner.instance,
    "content-type": "application/json" };
  const jsonHeaders = { "content-type": "application/json", origin: base };
  const browser = async (path: string, data: object, method: "PUT" | "POST" = "PUT") => {
    const options = { method, headers: jsonHeaders, body: JSON.stringify(data) };
    const response = await fetch(base + path, options);
    const json = await response.json();
    assert.ok(response.ok, path + " " + JSON.stringify(json));
    return json;
  };
  const listener = async (path: string, body?: object, extra = {}) => {
    const response = await desktop.request("/voice/" + path, {
      ...(body ? { method: "POST", body: JSON.stringify(body) } : { method: "GET" }),
      headers: { ...headers, ...extra }, signal: AbortSignal.timeout(15000) });
    const json = await response.json();
    assert.ok(response.ok, path + " " + JSON.stringify(json));
    assert.ok(json && typeof json === "object");
    return { json: json as Record<string, unknown>, claimed: response.headers.get("x-voice-dictation") };
  };
  await browser("/api/voice/config", { listeningMode: "always-on", muted: false });
  await listener("listener/supervised", { instance: owner.instance, state: "started" }, owner.headers("started"));
  await listener("listener/hello", { version: VOICE_LISTENER_PROTOCOL_VERSION, backend: "fluidaudio", devices: [],
    modelLoaded: true, microphone: "granted", speech: { audio: true, systemVoices: [
      { id: "sample", name: "Sample", language: "en", quality: "default" },
    ] } });
  const stream = await fetch(base + "/events", { headers: { "sec-fetch-site": "same-origin" },
    signal: AbortSignal.any([controller.signal, AbortSignal.timeout(60000)]) });
  assert.equal(stream.status, 200);
  const lines = stream.body!.pipeThrough(new TextDecoderStream()).getReader();
  let buffer = "";
  async function event(type: string) {
    for (;;) {
      const split = buffer.indexOf("\n");
      if (split < 0) {
        const chunk = await lines.read();
        assert.ok(!chunk.done);
        buffer += chunk.value;
        continue;
      }
      const line = buffer.slice(0, split);
      buffer = buffer.slice(split + 1);
      if (!line.startsWith("data:") || !line.slice(5).trim()) continue;
      const frame = JSON.parse(line.slice(5));
      if (frame.type === type) return frame;
    }
  }
  const { windowId } = await event("snapshot");
  const target = randomUUID();
  await browser("/api/voice/open-cards", { windowId, focused: true, dictationTarget: target, cards: [] });
  let completed = 0;
  const audits = Promise.all(Array.from({ length: 3 }, async () => {
    while (running) {
      const response = await fetch(base + "/api/workflows/test-evidence-audit?limit=2000", { signal: controller.signal });
      assert.equal(response.status, 200);
      const result = await response.json();
      assert.equal(result.attempts, 2000);
      assert.equal(result.truncated, true);
      completed++;
    }
  }));
  audits.catch(() => {});
  await Promise.race([audits, t.waitFor(() => assert.ok(completed > 0), { timeout: 10000 })]);
  async function timed(label: string, limit: number, action: () => Promise<void>) {
    const start = performance.now();
    await action();
    const elapsed = performance.now() - start;
    t.diagnostic(`${label} accepted in ${elapsed.toFixed(1)} ms (limit ${limit} ms)`);
    assert.ok(elapsed < limit, label);
  }
  await timed("Electron shell report HTTP 200", 3000, async () => {
    const result = await desktop.postStatus("/voice/shell-report",
      { microphone: "granted", callActive: false, reportedAtHostUs: voiceHostTimeUs() }, AbortSignal.timeout(3000));
    assert.equal(result?.status, 200);
  });
  const directive = async (revision?: string) => {
    const path = "listener/directive" + (revision ? "?revision=" + encodeURIComponent(revision) : "");
    return VoiceListenerDirectiveSchema.parse((await listener(path)).json);
  };
  const ready = await directive();
  assert.equal(ready.capture, true);
  const speech = "listener/speech?revision=" + encodeURIComponent(ready.revision);
  const speechStartUs = voiceHostTimeUs();
  await timed("Dictation SSE probe, dashboard ack and listener claim", VOICE_DASHBOARD_CONFIRM_MS, async () => {
    const onset = listener(speech, { phase: "start", speechStartUs });
    const frame = await Promise.race([event("voice_dictation_probe"), onset.then(() => {
      throw new Error("Listener onset resolved before dashboard confirmation");
    })]);
    assert.equal(frame.windowId, windowId);
    const ack = await browser("/api/voice/open-cards?dictation=1", { windowId, sequence: frame.sequence, target });
    assert.ok(ack.ok);
    const response = await onset;
    assert.equal(response.claimed, "1");
    assert.ok(response.json.accepted);
  });
  await listener(speech, { phase: "finish", speechStartUs });
  for (const open of [1, 0]) await timed("Listener dictation open=" + open, 5000, async () => {
    assert.ok((await listener("listener/dictation", { open, seq: 2 - open })).json.accepted);
  });
  const audition = async () => {
    const { id } = await browser("/api/voice/speech/audition", {}, "POST");
    const first = await directive();
    const offered = first.speak ? first : await directive(first.revision);
    assert.equal(offered.speak?.id, id);
    return { id, events: "speech/jobs/" + id + "/events" };
  };
  let eventPath = "";
  await timed("Playback pickup and started", VOICE_SPEECH_START_LIMIT_MS, async () => {
    eventPath = (await audition()).events;
    assert.ok((await listener(eventPath, { type: "started" })).json.ok);
  });
  await timed("Playback finished", VOICE_SPEECH_SYSTEM_LIMIT_MS, async () => {
    assert.ok((await listener(eventPath, { type: "ended", outcome: "finished" })).json.ok);
  });
  // Deliberately withhold a second finish to observe the real playback
  // watchdog waking the listener's outstanding directive poll.
  const held = await audition();
  const start = performance.now();
  assert.ok((await listener(held.events, { type: "started" })).json.ok);
  const playing = await directive();
  const stop = await directive(playing.revision);
  const elapsed = performance.now() - start;
  assert.deepEqual(stop.speak, { id: held.id, stop: true });
  t.diagnostic(`Playback watchdog delivered stop at ${elapsed.toFixed(1)} ms (target ${VOICE_SPEECH_SYSTEM_LIMIT_MS} ms, tolerance 250 ms)`);
  assert.ok(elapsed >= VOICE_SPEECH_SYSTEM_LIMIT_MS - 5 && elapsed < VOICE_SPEECH_SYSTEM_LIMIT_MS + 250);
  await timed("Playback stop confirmation", VOICE_SPEECH_CONFIRM_LIMIT_MS, async () => {
    assert.ok((await listener(held.events, { type: "ended", outcome: "stopped" })).json.ok);
  });
  const observer = new DatabaseSync(file, { readOnly: true });
  t.after(() => observer.close());
  await t.waitFor(() => {
    assert.match(log, /retention_complete compacted=1 deleted=1 failed=0/);
    assert.equal(observer.prepare("SELECT 1 FROM workflow_runs WHERE id='old'").get(), undefined);
    assert.equal(observer.prepare("SELECT 1 FROM workflow_image_cleanup").get(), undefined);
    assert.deepEqual(readdirSync(retained), []);
  }, { timeout: 90000 });
  t.diagnostic("Retention removed the old run and all 100 shared files, leaving zero queued image cleanups");
  running = false;
  await audits;
  const measurement = once(child, "message", { signal: AbortSignal.timeout(5000) });
  child.send("measure");
  const [stats] = await measurement;
  t.diagnostic(`${completed} successful 2000-event audits, ${stats.ticks} daemon timer ticks, maximum gap ${stats.gap.toFixed(1)} ms`);
  assert.ok(stats.ticks > 1 && stats.gap < 1500);
  for (const path of ["shell-report", "listener/speech", "listener/dictation", eventPath, held.events]) {
    assert.ok(stats.overlap.includes("/voice/" + path), path + " did not overlap an audit");
  }
  assert.equal(stats.audits, completed);
  assert.ok(stats.longestDirectiveMs >= VOICE_SPEECH_SYSTEM_LIMIT_MS - 250, "watchdog must fire under audit load");
  t.diagnostic(`Playback stop poll lasted ${stats.longestDirectiveMs.toFixed(1)} ms with audits active at request and response`);
  t.diagnostic("Daemon observed shell report, speech onset, dictation and both playback jobs during in-flight audit requests");
});
