import assert from "node:assert/strict";
import test from "node:test";
import { chmodSync, existsSync, readFileSync, rmSync, writeFileSync, mkdirSync, symlinkSync } from "node:fs";
import { fork, execFileSync } from "node:child_process";
import { join, resolve } from "node:path";
import { createServer, type ServerResponse } from "node:http";
import { once } from "node:events";
import { Hono } from "hono";
import { desktopVoiceEndpointPath } from "../src/shared/harness-runtime.mjs";
import { EVENT_STREAM_HEARTBEAT_MS, REPORT_COUNTS_EVENT } from "../src/shared/daemon-protocol.ts";
import { ensureToken } from "../src/server/auth.ts";
import { applyFeatureFlagIntent } from "../src/server/feature-flags/index.ts";
import { reloadVoiceConfig, setVoiceConfig } from "../src/server/voice/config.ts";
import { serveDesktopVoice } from "../src/server/voice/desktop-endpoint.ts";
import { registerVoiceRoutes } from "../src/server/voice/routes.ts";
import { voiceStateStore, wireVoiceStateEvents } from "../src/server/voice/state.ts";
import { buildSync } from "esbuild";
import type { ElectronApplication } from "playwright";
import {
  canonicalVoiceState, VOICE_LISTENER_PROTOCOL_VERSION, VOICE_SPEECH_STOP_UNCONFIRMED, voiceStateOff,
  type VoiceMode, type VoiceShellReport,
} from "../src/shared/voice.ts";
import { VOICE_LISTENER_UNCONFIRMED_GRACE_MS } from "../src/main/voice-listener.ts";
import { createRequire } from "node:module";
import { assertElectronGuiLaunchAllowed, electronGuiCommand } from "./helpers/electron-gui.ts";
import { launchTestElectron } from "./helpers/electron-playwright.ts";
import { ensureNativeStateLockAddon } from "./helpers/native-state-lock.ts";
import { voiceHostTimeUs } from "../src/server/voice/host-clock.ts";
import { supervisorIssuer, VOICE_SUPERVISOR_PROOF_HEADER } from "../src/server/voice/supervisor-auth.ts";
import { formatChord } from "../src/shared/keyboard-chords.ts";
import type { ShellVoiceState } from "../src/main/voice-state-schema.ts";
import { tempDir } from "./temp-root.mjs";
import { withElectronStartupSlot } from "./helpers/electron-startup-slot.mjs";

function buildVoiceShellFixture(root: string, contents: string) {
  const native = join(root, "dist", "native");
  mkdirSync(native, { recursive: true });
  symlinkSync(ensureNativeStateLockAddon(), join(native, "state-lock.node"));
  const entry = join(root, "dist", "main", "fixture.cjs");
  buildSync({ stdin: { resolveDir: resolve("."), contents }, bundle: true, platform: "node",
    format: "cjs", external: ["electron"], outfile: entry, logLevel: "error" });
  return entry;
}

function buildShortcutFixture(root: string) {
  execFileSync(process.execPath, ["scripts/build-voice-hardware.mjs"], { stdio: "pipe" });
  for (const name of ["voice-hotkey", "mic-activity"]) {
    symlinkSync(resolve("dist/native", name + ".node"), join(root, name + ".node"));
  }
  const eventFixture = join(root, "queue.node");
  execFileSync("xcrun", ["clang++", "-bundle", "-undefined", "dynamic_lookup", "-framework", "Carbon",
    "-I", resolve(process.execPath, "../../include/node"), "-framework", "AppKit", "test/fixtures/voice-hotkey-event.mm", "-o", eventFixture]);
  return eventFixture;
}

/** Stop the fixture's voice service from the event loop, for the reason launchTestElectron's close() gives. */
function stopShellVoice(shell: ElectronApplication) {
  return shell.evaluate(() => new Promise<void>((resolve, reject) => {
    const fixture = globalThis as unknown as { stopVoice?(): Promise<void>; voice?: { stop(): Promise<void> } };
    setImmediate(() => {
      Promise.resolve(fixture.stopVoice ? fixture.stopVoice() : fixture.voice?.stop()).then(() => resolve(), reject);
    });
  }));
}

function launchVoiceShellFixture(root: string, entry: string, overrides: NodeJS.ProcessEnv = {}) {
  const env = { ...process.env, ...overrides };
  delete env.MISSION_VOICE_SHELL_CREDENTIAL_FD;
  delete env.MISSION_VOICE_SHELL_PUBLIC_KEY;
  return withElectronStartupSlot(() => launchTestElectron({ args: [entry, "--user-data-dir=" + join(root, "profile")],
    env: { ...env, MISSION_HOME: root, MISSION_VOICE_LISTENER_INSTANCE: "inherited-fixture-instance" } }));
}

test("desktop fixtures quit and stop voice from the event loop, never inside an inspector command", {
  skip: process.platform !== "darwin", timeout: 60_000,
}, async t => {
  assertElectronGuiLaunchAllowed();
  const root = tempDir("voice-quit-turn-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const record = join(root, "teardown.json");
  const entry = buildVoiceShellFixture(root, `
    import { app } from "electron";
    import { writeFileSync } from "node:fs";
    Error.stackTraceLimit = 50;
    let stopped;
    globalThis.voice = { stop: async () => { stopped = new Error("stop").stack; } };
    app.once("before-quit", () => writeFileSync(${JSON.stringify(record)},
      JSON.stringify({ stopped, quit: new Error("quit").stack })));
  `);
  const shell = await launchVoiceShellFixture(root, entry);
  try { await stopShellVoice(shell); }
  finally { await shell.close(); }
  // An event-loop turn starts at Node's own dispatcher. An inspector command has no such frame,
  // because V8 runs it on top of whatever JavaScript it interrupted.
  const { stopped, quit } = JSON.parse(readFileSync(record, "utf8")) as Record<"stopped" | "quit", string>;
  assert.match(stopped, /at process\.processImmediate \(node:internal\/timers/);
  assert.match(quit, /at process\.processImmediate \(node:internal\/timers/);
});

test("packaged shell reloads the same encrypted supervisor key on restart and supplies no verifier without protected storage", {
  skip: process.platform !== "darwin", timeout: 60_000,
}, async t => {
  assertElectronGuiLaunchAllowed();
  const root = tempDir("voice-signing-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const credential = join(root, "voice", "shell-credential.json");
  const entry = buildVoiceShellFixture(root, `
      import { safeStorage } from "electron";
      import { createPrivateKey, createPublicKey } from "node:crypto";
      import { readFileSync, writeFileSync } from "node:fs";
      import { shellVoiceSigner } from "./src/main/voice-signing.ts";
      globalThis.readShellCredential = async (legacy) => {
        const signer = await shellVoiceSigner();
        if (!signer) return null;
        const sealed = Buffer.from(JSON.parse(readFileSync(${JSON.stringify(credential)}, "utf8")), "base64");
        const key = Buffer.from((await safeStorage.decryptStringAsync(sealed)).result, "base64");
        try {
          if (legacy) {
            const previousFormat = safeStorage.encryptString(key.toString("base64"));
            writeFileSync(${JSON.stringify(credential)}, JSON.stringify(previousFormat.toString("base64")));
          }
          const stored = createPrivateKey({ key, format: "der", type: "pkcs8" });
          const verifier = createPublicKey(stored).export({ format: "der", type: "spki" }).toString("base64");
          return { verifier, daemonEnv: signer.daemonEnv };
        } finally { key.fill(0); }
      };
  `);
  const launch = async (locked: boolean, legacy = false) => {
    const shell = await launchVoiceShellFixture(root, entry);
    try {
      return await shell.evaluate(async ({ app, safeStorage }, { locked, legacy }) => {
        await app.whenReady();
        if (locked) safeStorage.isAsyncEncryptionAvailable = async () => false;
        type Credential = { verifier: string; daemonEnv: Record<string, string> };
        return (globalThis as unknown as {readShellCredential(legacy: boolean): Promise<Credential | null>}).readShellCredential(legacy);
      }, { locked, legacy });
    } finally { await shell.close(); }
  };
  assert.equal(await launch(true), null);
  assert.equal(existsSync(credential), false);
  const first = await launch(false);
  assert.ok(first?.verifier);
  assert.deepEqual(first.daemonEnv, { MISSION_VOICE_SHELL_PUBLIC_KEY: first.verifier });
  assert.deepEqual(await launch(false, true), first);
  const sealed = readFileSync(credential);
  assert.deepEqual(await launch(false), first, "previously sealed key retains its identity");
  assert.equal(await launch(true), null);
  assert.deepEqual(readFileSync(credential), sealed);
});

test("an owned daemon reads the deferred verifier over its private Electron port and pins it for later reports", {
  skip: process.platform !== "darwin", timeout: 30_000,
}, async t => {
  assertElectronGuiLaunchAllowed();
  const root = tempDir("voice-verifier-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const childEntry = join(root, "daemon.cjs");
  buildSync({ stdin: { resolveDir: resolve("."), contents: `
    import { desktopVoiceVerifier } from "./src/server/voice/desktop-verifier.ts";
    const load = desktopVoiceVerifier();
    process.parentPort.on("message", async ({ data }) => {
      if (data !== "probe") return;
      if (await load()) process.parentPort.postMessage({ verifier: process.env.MISSION_VOICE_SHELL_PUBLIC_KEY ?? null });
    });
  ` }, bundle: true, platform: "node", format: "cjs", outfile: childEntry });
  const entry = buildVoiceShellFixture(root, `
    import { app, utilityProcess } from "electron";
    import { serveDesktopVoiceVerifier } from "./src/server/voice/desktop-verifier.ts";
    app.whenReady().then(() => {
      const child = utilityProcess.fork(${JSON.stringify(childEntry)}, [], { env: { ...process.env, MISSION_VOICE_DESKTOP_VERIFIER: "1" } });
      let publicKey;
      let reads = 0;
      serveDesktopVoiceVerifier(child, () => { reads++; return publicKey; });
      globalThis.probe = key => new Promise(resolve => {
        publicKey = key;
        const receive = message => {
          if (!("verifier" in message)) return;
          child.off("message", receive);
          resolve({ key: message.verifier, reads });
        };
        child.on("message", receive);
        child.postMessage("probe");
      });
      app.on("before-quit", () => child.kill());
    });
  `);
  const shell = await launchVoiceShellFixture(root, entry);
  try {
    const probe = (key: string | null) => shell.evaluate(async ({ app }, key) => {
      await app.whenReady();
      return (globalThis as unknown as { probe(key: string | null): Promise<{ key: string | null; reads: number }> }).probe(key);
    }, key);
    assert.deepEqual(await probe(null), { key: null, reads: 1 });
    assert.deepEqual(await probe("first verifier"), { key: "first verifier", reads: 2 });
    assert.deepEqual(await probe("different verifier"), { key: "first verifier", reads: 2 });
  } finally { await shell.close(); }
});

for (const { title, startStatus, pendingRecovery } of [
  { title: "a supervised helper takes over the live capture lease after deferred Keychain access", startStatus: 200 },
  { title: "an adopted daemon returning 403 keeps capture available across deferred Keychain access", startStatus: 403 },
  { title: "an adopted daemon returning 404 waits for earlier recovery before starting capture with deferred Keychain access",
    startStatus: 404, pendingRecovery: true },
]) test(title, {
  skip: process.platform !== "darwin", timeout: 60_000,
}, async t => {
  assertElectronGuiLaunchAllowed();
  const root = tempDir("voice-shell-refusal-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, "token"), ensureToken());
  const binary = join(root, "dist", "native", "voice-listener");
  const entry = buildVoiceShellFixture(root, `
    import { app, BrowserWindow, safeStorage, systemPreferences } from "electron";
    import { startShellVoice } from "./src/main/voice-state.ts";
    import { shellVoiceSigner } from "./src/main/voice-signing.ts";
    app.whenReady().then(() => {
      systemPreferences.getMediaAccessStatus = () => "granted";
      const available = safeStorage.isAsyncEncryptionAvailable.bind(safeStorage);
      const access = Promise.withResolvers();
      globalThis.allowAccess = access.resolve;
      globalThis.keyRequests = 0;
      safeStorage.isAsyncEncryptionAvailable = async () => {
        globalThis.keyRequests++;
        await access.promise;
        return available();
      };
      const service = startShellVoice(${JSON.stringify(binary)}, state => { globalThis.voiceMode = state.mode; }, undefined, shellVoiceSigner);
      const window = new BrowserWindow({ show: false });
      void window.loadURL("about:blank");
      globalThis.stopVoice = () => service.stop();
    });
  `);
  execFileSync("swiftc", ["-parse-as-library", "-module-cache-path", join(root, "modules"),
    "native/voice-listener/Sources/VoiceListener/Listener.swift", "native/voice-listener/Sources/VoiceListener/Playback.swift",
    "native/voice-listener/Tests/Fixtures/LifecycleDevices.swift", "-o", binary]);

  const voice = voiceStateOff();
  voice.mode = "listening";
  voice.model = { ...voice.model, backend: "fluidaudio", directory: root, status: "ready" };
  const reports: string[] = [];
  const owners = new Set<string | undefined>();
  const capturePids = new Set<number>();
  const capturing = new Set<string | number>();
  const readySpeech = new Map<string | number, boolean>();
  const exits: string[] = [];
  let announcedInstance: string | undefined;
  let signedStart = false;
  let announcement: ServerResponse | undefined;
  let events: ServerResponse | undefined;
  const lifetime = new AbortController();
  t.after(() => lifetime.abort());
  await serveDesktopVoice(async (req, res) => {
    const url = new URL(req.url!, "https://localhost");
    if (url.pathname === "/events") {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      events = res;
      res.write('data: {"type":"snapshot"}\n\n');
      return;
    }
    let body = "";
    for await (const chunk of req) body += chunk;
    if (url.pathname === "/voice/listener/supervised") {
      const { instance, state } = JSON.parse(body);
      reports.push(state);
      const proof = req.headers[VOICE_SUPERVISOR_PROOF_HEADER];
      if (state === "started") {
        signedStart = typeof proof === "string" && supervisorIssuer(instance, state, proof)?.name === "shell";
        announcedInstance = instance;
        announcement = res;
      } else {
        exits.push(instance);
        res.end("{}");
      }
      return;
    }
    if (url.pathname === "/voice/listener/hello" || url.pathname === "/voice/listener/directive") {
      owners.add(req.headers["x-voice-listener-id"] as string | undefined);
      const instance = req.headers["x-mission-voice-instance"];
      const helper = typeof instance === "string" ? instance : Number(req.headers["x-voice-capture-pid"]);
      if (typeof helper === "number") capturePids.add(helper);
      if (url.pathname === "/voice/listener/hello") {
        const hello = JSON.parse(body);
        if (hello.modelLoaded) readySpeech.set(helper, "speech" in hello);
      } else {
        if (url.searchParams.get("revision") === "capture") capturing.add(helper);
        else res.end(JSON.stringify({ revision: "capture", capture: true, roster: [], inputDevice: "built-in" }));
        return;
      }
    }
    res.end("{}");
  }, desktopVoiceEndpointPath(root), lifetime.signal);
  const shell = await launchVoiceShellFixture(root, entry);
  const slot = join(root, "voice", "supervised", "shell.json");
  let finalPid = 0;
  try {
    const page = await shell.firstWindow();
    type Desktop = { keyRequests: number; allowAccess(): void; voiceMode?: string };
    const desktop = () => shell.evaluate(() => {
      const { keyRequests, voiceMode } = globalThis as unknown as Desktop;
      return { keyRequests, voiceMode };
    });
    await t.waitFor(async () => assert.deepEqual(await desktop(), { keyRequests: 0, voiceMode: "off" }));
    assert.ok(events);
    if (pendingRecovery) {
      mkdirSync(join(root, "voice", "supervised"), { recursive: true, mode: 0o700 });
      writeFileSync(slot, "{}", { mode: 0o600 });
    }
    const enable = () => events!.write("data: " + JSON.stringify({ type: "voice_state", state: voice }) + "\n\n");
    enable();
    await t.waitFor(async () => assert.deepEqual(await desktop(), { keyRequests: 1, voiceMode: "listening" }));
    assert.equal(await page.evaluate(() => document.readyState), "complete");
    if (pendingRecovery) {
      // sync() has returned to Electron after the ready state. A launch would already be logged.
      const log = join(root, "daemon.log");
      assert.doesNotMatch(existsSync(log) ? readFileSync(log, "utf8") : "", /Voice listener launch/);
      rmSync(slot); // Earlier recovery has completed while Keychain is still pending.
      enable();
    }
    await t.waitFor(() => assert.equal(capturing.size, 1), { timeout: 10_000 });
    const [initialPid] = capturePids;
    assert.ok(initialPid && Number.isSafeInteger(initialPid) && initialPid > 1);
    assert.equal(readySpeech.get(initialPid), false);
    assert.ok(capturing.has(initialPid));
    process.kill(initialPid, 0);
    assert.deepEqual(reports, []);
    await shell.evaluate(() => (globalThis as unknown as Desktop).allowAccess());
    const start = await t.waitFor(() => { assert.ok(announcement); return announcement; }, { timeout: 10_000 });
    assert.ok(signedStart);
    assert.throws(() => process.kill(initialPid, 0), { code: "ESRCH" });
    start.writeHead(startStatus).end();
    await t.waitFor(() => assert.equal(capturing.size, 2), { timeout: 10_000 });
    assert.ok(!owners.has(undefined) && owners.size === 1, "the daemon capture lease survives the handoff");
    if (startStatus === 200) {
      assert.ok(announcedInstance && capturing.has(announcedInstance));
      assert.equal(readySpeech.get(announcedInstance), true);
      assert.equal(capturePids.size, 1);
      const record = JSON.parse(readFileSync(slot, "utf8"));
      assert.equal(record.instance, announcedInstance);
      finalPid = record.pid;
    } else {
      assert.equal(capturePids.size, 2);
      const fallback = [...capturePids].find(pid => pid !== initialPid);
      assert.ok(fallback && capturing.has(fallback));
      assert.equal(readySpeech.get(fallback), false);
      assert.equal(existsSync(slot), false);
      finalPid = fallback;
    }
    assert.ok(Number.isSafeInteger(finalPid) && finalPid > 1);
    process.kill(finalPid, 0);
  } finally {
    if (announcement && !announcement.writableEnded) announcement.writeHead(startStatus).end();
    try { await stopShellVoice(shell); }
    finally { await shell.close(); }
  }
  assert.throws(() => process.kill(finalPid, 0), { code: "ESRCH" });
  assert.deepEqual(reports.filter(state => state === "started"), ["started"]);
  assert.deepEqual(new Set(exits), new Set(startStatus === 200 ? [announcedInstance] : []));
});

test("Electron keeps one template tray in sync while minimized, handles both clicks and restores the off menu", {
  skip: process.platform !== "darwin", timeout: 75_000,
}, async t => {
  assertElectronGuiLaunchAllowed();
  const root = tempDir("voice-shell-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, "token"), ensureToken());
  const binary = join(root, "voice-listener");
  symlinkSync(ensureNativeStateLockAddon(), join(root, "state-lock.node"));
  writeFileSync(binary, `#!/usr/bin/env node
    const fs = require("node:fs");
    const {MISSION_VOICE_MODEL_DIR, MISSION_VOICE_TOKEN_FILE, MISSION_VOICE_DAEMON_URL, MISSION_VOICE_DAEMON_CERT} = process.env;
    fs.appendFileSync(${JSON.stringify(join(root, "pids"))}, process.pid + "\\n");
    fs.writeFileSync(${JSON.stringify(join(root, "started"))}, JSON.stringify([MISSION_VOICE_MODEL_DIR, MISSION_VOICE_TOKEN_FILE, MISSION_VOICE_DAEMON_URL, MISSION_VOICE_DAEMON_CERT]));
    process.on("SIGTERM", () => { fs.writeFileSync(${JSON.stringify(join(root, "stopped"))}, "stopped"); process.exit(0); });
    setInterval(() => {}, 1000);
  `, {mode: 0o755});
  const eventFixture = buildShortcutFixture(root);
  const layoutAddon = join(root, "layout-hotkey.node");
  execFileSync("xcrun", ["clang++", "-std=c++17", "-bundle", "-undefined", "dynamic_lookup", "-framework", "Carbon",
    "-framework", "CoreFoundation", "-I", resolve(process.execPath, "../../include/node"),
    "-framework", "AppKit", "-DMCVoiceOverObserver=MCLayoutTestVoiceOverObserver", "native/voice-hotkey/hotkey.mm", "test/fixtures/voice-hotkey-layout.cc", "-o", layoutAddon]);
  let events: ServerResponse | undefined;
  let connects = 0;
  let unavailableHandshakes = 1;
  let refusals = 0;
  let reconnectSnapshot: string | undefined;
  const heartbeatMs = 750;
  let keepalive: "ping" | "registry" | "silent" = "ping";
  let toggles = 0;
  const speechStops: string[] = [];
  let refusedSpeechJob: string | undefined;
  let deferSpeechStop = false;
  let heldSpeechStop: ServerResponse | undefined;
  let muteReadbacks = 0;
  let readbackMuted = false;
  const requests: boolean[] = [];
  let muteResponse: "ok" | "refused" | "timeout" = "ok";
  const reports: VoiceShellReport[] = [];
  let holdReport = false;
  let refuseReport = false;
  let heldReport: ServerResponse | undefined;
  let interceptRelease: ((report: VoiceShellReport, res: ServerResponse) => boolean) | undefined;
  const publicRequests: { path?: string; credential: boolean }[] = [];
  const trayStream = `/events?${REPORT_COUNTS_EVENT}=1`;
  const server = createServer((req, res) => {
    publicRequests.push({ path: req.url, credential: !!req.headers["x-harness-token"] });
    if (req.url !== trayStream) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { "Content-Type": "text/event-stream" });
    res.write(`event: ${REPORT_COUNTS_EVENT}\ndata: {"needsYou":2,"working":0,"idle":0,"backlog":0}\n\n`);
    const ping = setInterval(() => res.write("event: ping\ndata: \n\n"), EVENT_STREAM_HEARTBEAT_MS);
    res.once("close", () => clearInterval(ping));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  t.after(() => { server.closeAllConnections(); server.close(); });
  const endpointFile = desktopVoiceEndpointPath(root, address.port);
  const controller = new AbortController();
  t.after(() => controller.abort());
  const secureServer = await serveDesktopVoice(async (req, res) => {
    if (req.url === "/events") {
      if (unavailableHandshakes > 0) {
        unavailableHandshakes--;
        refusals++;
        res.writeHead(503).end();
        return;
      }
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      events = res;
      connects++;
      res.flushHeaders();
      const ping = setInterval(() => {
        if (keepalive === "ping") res.write("event: ping\ndata: \n\n");
        if (keepalive === "registry") res.write('data: {"type":"session_remove","id":"fixture"}\n\n');
      }, heartbeatMs);
      res.once("close", () => clearInterval(ping));
      if (connects === 1) res.write('data: {"type":"snapshot"}\n\n');
      else if (reconnectSnapshot) res.write("data: " + reconnectSnapshot + "\n\n");
      return;
    }
    let body = "";
    for await (const chunk of req) body += chunk;
    if (req.url === "/api/voice/speech/stop") {
      const { id } = JSON.parse(body);
      speechStops.push(id);
      if (deferSpeechStop) { heldSpeechStop = res; return; }
      if (id === refusedSpeechJob) { res.writeHead(503).end(); return; }
    }
    if (req.url === "/api/voice/mute") {
      if (req.method === "GET") {
        muteReadbacks++;
        res.end(JSON.stringify({ state: { ...voiceStateOff(), muted: readbackMuted,
          mode: readbackMuted ? "muted" : "listening", configuredHotkey: "cmd+ctrl+shift+F10" } }));
        return;
      }
      const command = JSON.parse(body);
      if (command.toggle) toggles++;
      else requests.push(command.muted);
      if (muteResponse === "timeout") {
        if (command.toggle) readbackMuted = !readbackMuted;
        return;
      }
      if (muteResponse === "refused") res.statusCode = 503;
    }
    if (req.url === "/voice/shell-report" && req.headers["x-harness-token"] === ensureToken()) {
      if (refuseReport) { res.writeHead(503).end(); return; }
      const report: VoiceShellReport = JSON.parse(body);
      if (!report.pushToTalk && report.pushToTalkReleasedAtHostUs !== undefined && interceptRelease?.(report, res)) return;
      reports.push(report);
      if (holdReport) {
        holdReport = false;
        heldReport = res;
        return;
      }
    }
    res.end(JSON.stringify({ counts: { needsYou: 2 } }));
  }, endpointFile, controller.signal);
  assert.ok(secureServer);
  const rejectedHandshake = once(secureServer, "tlsClientError");
  const endpoint = JSON.parse(readFileSync(endpointFile, "utf8"));
  const otherFile = join(root, "other-identity.json");
  const other = new AbortController();
  await serveDesktopVoice(() => assert.fail("unexpected application request"), otherFile, other.signal);
  const otherCertificate = JSON.parse(readFileSync(otherFile, "utf8")).certificate;
  other.abort();
  writeFileSync(endpointFile, JSON.stringify({ ...endpoint, certificate: otherCertificate }));
  const entry = join(root, "fixture.cjs");
  buildSync({
    stdin: { resolveDir: resolve("."), loader: "ts", contents: `
      import { app, BrowserWindow, shell, systemPreferences } from "electron";
      import { createTray, setTrayVoice, destroyTray } from "./src/main/tray.ts";
      import { startShellVoice } from "./src/main/voice-state.ts";
      app.whenReady().then(() => {
        let permission = "not-determined";
        systemPreferences.getMediaAccessStatus = () => permission;
        let answer = "granted";
        const calls = [];
        systemPreferences.askForMediaAccess = async media => {
          calls.push(media);
          if (answer === "reject") throw Error("fixture permission error");
          permission = answer;
          return permission === "granted";
        };
        shell.openExternal = async url => { calls.push(url); };
        const configurePermission = (status, next) => { permission = status; answer = next; };
        const win = new BrowserWindow({ width: 800, height: 300 });
        win.loadURL("about:blank");
        win.minimize();
        let opens = 0;
        const tray = createTray(${JSON.stringify(resolve("build/trayTemplate.png"))}, ${JSON.stringify(resolve("build"))}, {
          onOpen: () => opens++, setMuted: value => voice.mute(value)
        });
        const captures = [];
        const setImage = tray.setImage.bind(tray);
        tray.setImage = image => {
          if (image.isEmpty() || !image.isTemplateImage()) throw Error("invalid template");
          captures.push(image.toDataURL());
          setImage(image);
        };
        let labels = [];
        let lastMenu;
        tray.popUpContextMenu = menu => { lastMenu = menu; labels = menu.items.map(item => item.label); };
        // Exercise distributed notification delivery without announcing a layout change to other apps.
        const layoutEvent = "com.missioncontrol.test.input-source." + process.pid;
        const subscribe = systemPreferences.subscribeNotification.bind(systemPreferences);
        systemPreferences.subscribeNotification = (name, cb) => subscribe(
          name === "com.apple.Carbon.TISNotifySelectedKeyboardInputSourceChanged" ? layoutEvent : name, cb);
        // Count actual input queries, including polls whose result produces no shell report.
        const nativeRequire = require("node:module").createRequire(__filename);
        const activityPath = nativeRequire.resolve("./mic-activity.node");
        const activity = nativeRequire(activityPath);
        let polls = 0;
        let testCall = false;
        nativeRequire.cache[activityPath].exports = {
          running(pid) { polls++; return testCall || activity.running(pid); }
        };
        const stopResponses = [];
        nativeRequire("node:diagnostics_channel").channel("undici:request:headers").subscribe(({request, response}) => {
          if (request.path === "/api/voice/speech/stop") stopResponses.push(response.statusCode);
        });
        const voice = startShellVoice(${JSON.stringify(binary)}, setTrayVoice, ${heartbeatMs});
        const { post, releaseReservation } = nativeRequire(${JSON.stringify(eventFixture)});
        const freeKeyAndNotify = () => { releaseReservation(); systemPreferences.postNotification(layoutEvent, {}, true); };
        global.fixture = { post, freeKeyAndNotify, tray, voice, stopResponses, captures, calls, configurePermission, setTestCall: value => { testCall = value; }, clickMenu: label => lastMenu.items.find(item => item.label === label).click(), get labels() { return labels; }, get opens() { return opens; }, get polls() { return polls; } };
        app.on("before-quit", () => { voice.stop(); destroyTray(); });
      });
    ` }, bundle: true, platform: "node", format: "cjs", external: ["electron"], outfile: entry,
  });
  const app = await withElectronStartupSlot(() => launchTestElectron({ args: [entry, "--user-data-dir=" + root], env: {
    ...process.env, MISSION_HOME: root, MISSION_PORT: String(address.port),
  } }));
  t.after(() => app.close());
  const page = await app.firstWindow();
  type Fixture = { post(down: boolean): void; freeKeyAndNotify(): void; setTestCall(value: boolean): void; tray: Electron.Tray; voice: {state: ShellVoiceState; fixMicrophone(): Promise<string>; checkMicrophone(): Promise<string>}; stopResponses: number[]; calls: string[]; configurePermission(status: string, answer: string): void; clickMenu(label: string): void; labels: string[]; captures: string[]; opens: number; polls: number };
  // evaluate executes in the fixture main process.
  const read = () => app.evaluate(() => {
    const f = (globalThis as unknown as {fixture: Fixture}).fixture;
    return {mode: f.voice.state.mode, title: f.tray.getTitle(), labels: f.labels, captures: f.captures, opens: f.opens};
  });
  const click = (event: string) => app.evaluate((_, name) => {
    (globalThis as unknown as {fixture: Fixture}).fixture.tray.emit(name);
  }, event);
  async function until(predicate: () => boolean | Promise<boolean>, timeout = 10_000) {
    const deadline = Date.now() + timeout;
    while (!(await predicate())) {
      assert.ok(Date.now() < deadline, "timed out waiting for shell state");
      await new Promise(resolve => setTimeout(resolve, 40));
    }
  }
  await t.test("a different daemon certificate keeps voice off and sends no HTTP request", async () => {
    await until(async () => (await read()).title === " 2");
    await rejectedHandshake;
    assert.equal((await read()).mode, "off");
    assert.equal(refusals, 0);
    assert.equal(connects, 0);
    assert.equal(reports.length, 0);
    assert.equal(existsSync(join(root, "started")), false);
    assert.deepEqual(publicRequests, [{ path: trayStream, credential: false }]);
  });
  writeFileSync(endpointFile, JSON.stringify(endpoint));
  await until(async () => !!events && (await read()).title === " 2");
  assert.equal(refusals, 1, "the shell recovered from a 503 on its first handshake");
  assert.equal(reports.length, 0);
  await click("click");
  assert.equal((await read()).opens, 1);
  await t.test("Electron dispatches Carbon down and up from its application queue and reports replacement failures", async t => {
    const publish = (configuredHotkey: string | null, mode: VoiceMode = "listening", pendingHotkey?: string, pendingHotkeyId?: string) => events!.write("data: " + JSON.stringify({
      type: "voice_state", state: { ...voiceStateOff(), mode, configuredHotkey, pendingHotkey, pendingHotkeyId },
    }) + "\n\n");
    const chord = "cmd+ctrl+shift+F9";
    const startUs = voiceHostTimeUs();
    publish(chord);
    await until(() => reports.at(-1)?.registeredHotkey === chord);
    for (const key of ["v", "7", "+", "Space", "Enter", "shift+v"]) {
      publish(key);
      await until(() => reports.at(-1)?.hotkeyError?.reason ===
        `macOS refused ${formatChord(key)}: Use Command, Control, or Option with a typing key.`);
      assert.equal(reports.at(-1)?.hotkeyError?.chordInForce, chord);
    }
    for (const key of ["ArrowLeft", "shift+ArrowRight", "Home", "End", "PageUp", "PageDown"]) {
      publish(key);
      await until(() => reports.at(-1)?.hotkeyError?.reason ===
        `macOS refused ${formatChord(key)}: Use Command, Control, or Option with a navigation key.`);
      assert.equal(reports.at(-1)?.registeredHotkey, chord);
    }
    const reserved = "cmd+ctrl+shift+F10";
    const firstTrial = crypto.randomUUID();
    publish(chord, "listening", reserved, firstTrial);
    await until(() => reports.at(-1)?.hotkeyError?.reason.includes("another app already owns it.") === true);
    assert.equal(reports.at(-1)?.registeredHotkey, chord);
    assert.equal(reports.at(-1)?.hotkeyError?.trialId, firstTrial);
    const nextTrial = crypto.randomUUID();
    publish(chord, "listening", reserved, nextTrial);
    await until(() => reports.at(-1)?.hotkeyError?.trialId === nextTrial);
    const beforeRestore = reports.length;
    publish(chord);
    await until(() => reports.length > beforeRestore);
    assert.equal(reports.at(-1)?.hotkeyError?.chordInForce, chord);
    for (const down of [true, false]) {
      await app.evaluate((_, pressed) => (globalThis as unknown as { fixture: Fixture }).fixture.post(pressed), down);
    }
    await until(() => toggles === 1 && !!reports.at(-1)?.pushToTalkReleasedAtHostUs);
    const released = reports.at(-1)!;
    assert.ok(startUs <= released.pushToTalkReleasedAtHostUs!);
    assert.ok(released.pushToTalkReleasedAtHostUs! <= released.reportedAtHostUs!);
    assert.ok(released.reportedAtHostUs! <= voiceHostTimeUs());

    const call = (value: boolean) => app.evaluate((_, value) =>
      (globalThis as unknown as {fixture: Fixture}).fixture.setTestCall(value), value);
    const post = (down: boolean) => app.evaluate((_, down) =>
      (globalThis as unknown as {fixture: Fixture}).fixture.post(down), down);
    const publishSpeaking = (id: string) => events!.write("data: " + JSON.stringify({ type: "voice_state", state: {
      ...voiceStateOff(), configuredHotkey: chord, mode: "listening", muted: false, speech: {job: {id, state: "speaking"}},
    } }) + "\n\n");
    const activeJob = () => app.evaluate(() => (globalThis as unknown as { fixture: Fixture }).fixture.voice.state.speech?.job?.id);
    await t.test("a tap during playback stops the streamed job without toggling mute", async () => {
      const id = crypto.randomUUID();
      publishSpeaking(id);
      await until(async () => await activeJob() === id);
      const beforeTap = toggles;
      await post(true);
      await post(false);
      await until(() => speechStops.includes(id));
      assert.equal(toggles, beforeTap);
      publish(chord);
    });
    const stopWarning = "Speech stop not confirmed. Try the shortcut again.";
    await t.test("a rejected hotkey speech stop opens tray feedback and leaves the streamed job speaking and manual mute off", async () => {
      const job = { id: crypto.randomUUID(), state: "speaking" };
      const tapState = () => app.evaluate(() => {
        const { voice, stopResponses } = (globalThis as unknown as { fixture: Fixture }).fixture;
        return { job: voice.state.speech?.job, muted: voice.state.muted, status: stopResponses.at(-1) };
      });
      const before = { stops: speechStops.length, toggles, sets: requests.length };
      refusedSpeechJob = job.id;
      try {
        publishSpeaking(job.id);
        await until(async () => (await tapState()).job?.id === job.id);
        await post(true);
        await post(false);
        await until(async () => (await tapState()).status === 503);
        await until(async () => (await read()).labels.includes(stopWarning));
        // Complete a subsequent shell/daemon round trip before checking for a stray mute write.
        await app.evaluate(() => (globalThis as unknown as { fixture: Fixture }).fixture.voice.checkMicrophone());
        assert.deepEqual(await tapState(), { job, muted: false, status: 503 });
        assert.deepEqual(speechStops.slice(before.stops), [job.id]);
        assert.equal(toggles, before.toggles);
        assert.equal(requests.length, before.sets);
      } finally {
        refusedSpeechJob = undefined;
        publish(chord);
      }
    });
    await t.test("a late stop refusal for the preceding job leaves the tray and manual mute alone", async () => {
      const oldJob = crypto.randomUUID();
      const newJob = crypto.randomUUID();
      const before = toggles;
      publishSpeaking(oldJob);
      await until(async () => await activeJob() === oldJob);
      await click("right-click");
      assert.ok(!(await read()).labels.includes(stopWarning), "previous job's warning was cleared");
      deferSpeechStop = true;
      try {
        await post(true);
        await post(false);
        await until(() => !!heldSpeechStop);
        publishSpeaking(newJob);
        await until(async () => await activeJob() === newJob);
        const received = await app.evaluate(() => (globalThis as unknown as { fixture: Fixture }).fixture.stopResponses.length);
        heldSpeechStop!.writeHead(503).end();
        await until(async () => await app.evaluate(() => (globalThis as unknown as { fixture: Fixture }).fixture.stopResponses.length) > received);
        await app.evaluate(() => (globalThis as unknown as { fixture: Fixture }).fixture.voice.checkMicrophone());
        await click("right-click");
        assert.ok(!(await read()).labels.includes(stopWarning));
        assert.equal(toggles, before);
      } finally {
        deferSpeechStop = false;
        if (heldSpeechStop && !heldSpeechStop.writableEnded) heldSpeechStop.end();
        publish(chord);
      }
    });
    await t.test("dedicated push-to-talk opens the app from the tray without a mute action and reports Carbon edges", async () => {
      const pushToTalkSession = crypto.randomUUID();
      events!.write("data: " + JSON.stringify({ type: "voice_state",
        state: { ...voiceStateOff(), mode: "waiting-for-key", configuredHotkey: chord, pushToTalkSession },
      }) + "\n\n");
      await until(() => reports.at(-1)?.pushToTalkSession === pushToTalkSession);
      assert.equal(reports.at(-1)?.pushToTalk, false);
      const before = toggles;
      const muteRequests = requests.length;
      await click("right-click");
      const { labels, opens } = await read();
      assert.ok(labels.includes("Voice: waiting for hotkey"));
      assert.ok(!labels.includes("Mute Voice") && !labels.includes("Unmute Voice"));
      await click("click");
      assert.equal((await read()).opens, opens + 1);
      await post(true);
      await until(() => reports.at(-1)?.pushToTalk === true);
      const press = reports.at(-1)!.pushToTalkPressedAtHostUs!;
      await post(false);
      await until(() => !reports.at(-1)?.pushToTalk && !!reports.at(-1)?.pushToTalkReleasedAtHostUs);
      assert.ok(reports.at(-1)!.pushToTalkReleasedAtHostUs! >= press);
      assert.equal(toggles, before);
      assert.equal(requests.length, muteRequests);
      publish(chord);
      await until(() => reports.at(-1)?.pushToTalkSession === undefined);
    });

    await t.test("key-up reaches the daemon while both the press and routine report responses are stalled", async t => {
      if (released.capabilities["call-detection"]?.reason?.includes("requires macOS")) return t.skip("No call detection");
      await call(true);
      publish(reserved, "auto-muted");
      await until(async () => !!reports.at(-1)?.callActive && (await read()).mode === "auto-muted");
      holdReport = true;
      const check = app.evaluate(() => (globalThis as unknown as {fixture: Fixture}).fixture.voice.checkMicrophone());
      await until(() => !!heldReport);
      const routine = heldReport!;
      heldReport = undefined;
      try {
        const start = reports.length;
        holdReport = true;
        await post(true);
        await until(() => !!heldReport && reports.slice(start).some(r => r.pushToTalk));
        const press = reports.at(-1)!;
        const pressResponse = heldReport!;
        await post(false);
        const isRelease = (r: VoiceShellReport) => !r.pushToTalk && !!r.pushToTalkReleasedAtHostUs;
        await until(() => reports.slice(start + 1).some(isRelease), 1500);
        const release = reports.slice(start + 1).find(isRelease)!;
        assert.ok(press.reportedAtHostUs! < release.reportedAtHostUs!);
        assert.ok(press.pushToTalkPressedAtHostUs! < release.pushToTalkReleasedAtHostUs!);
        for (const response of [routine, pressResponse]) {
          assert.equal(response.writableEnded, false);
          assert.equal(response.destroyed, false, "release arrived before either request timed out");
        }
      } finally {
        holdReport = false;
        const pending = heldReport as ServerResponse | undefined;
        if (pending && !pending.writableEnded) pending.end();
        heldReport = undefined;
        routine.end();
        await check;
        await call(false);
      }
    });

    await t.test("a lost key-up retries the same snapshot promptly, with a bound and supersession by a new hold", async t => {
      if (released.capabilities["call-detection"]?.reason?.includes("requires macOS")) return t.skip("No call detection");
      await call(true);
      publish(reserved, "auto-muted");
      await until(async () => !!reports.at(-1)?.callActive && (await read()).mode === "auto-muted");
      async function press() {
        const start = reports.length;
        await post(true);
        await until(() => reports.slice(start).some(r => r.pushToTalk));
      }
      async function loseRelease(drop: (attempt: number, res: ServerResponse) => boolean) {
        await press();
        const attempts: VoiceShellReport[] = [];
        interceptRelease = (report, res) => {
          // Count retries of this observation only. A fresh heartbeat has its own timestamp.
          if (attempts.length && report.reportedAtHostUs !== attempts[0]!.reportedAtHostUs) return false;
          attempts.push(report);
          return drop(attempts.length, res);
        };
        await post(false);
        await until(() => attempts.length > 0);
        return attempts;
      }
      try {
        // Lose the original request before applying it and leave its connection unanswered.
        const recovered = await loseRelease(attempt => attempt === 1);
        await until(() => reports.some(r => r.reportedAtHostUs === recovered[0]!.reportedAtHostUs), 1500);
        assert.deepEqual(recovered, [recovered[0], recovered[0]]);

        const exhausted = await loseRelease((_, res) => { res.destroy(); return true; });
        await until(() => exhausted.length === 3, 1500);
        await new Promise(resolve => setTimeout(resolve, 700));
        assert.deepEqual(exhausted, [exhausted[0], exhausted[0], exhausted[0]]);

        let unanswered: ServerResponse | undefined;
        const superseded = await loseRelease((_, res) => { unanswered = res; return true; });
        await press();
        // Let the failed response reach the shell only after it has reported the new hold.
        unanswered!.destroy();
        await new Promise(resolve => setTimeout(resolve, 700));
        assert.equal(superseded.length, 1);
        await post(false);
      } finally {
        interceptRelease = undefined;
        await call(false);
      }
    });

    await t.test("a refused hotkey opens tray feedback; a lost reply reconciles the applied mute without toggling twice", async () => {
      const before = toggles;
      try {
        for (const outcome of ["refused", "timeout"] as const) {
          muteResponse = outcome;
          for (const down of [true, false]) {
            await app.evaluate((_, down) => (globalThis as unknown as {fixture: Fixture}).fixture.post(down), down);
          }
          const message = outcome === "refused" ? "Manual mute is off." : "Voice is muted.";
          await until(async () => (await read()).labels.includes("Mute shortcut not confirmed. " + message));
          assert.equal((await read()).mode, outcome === "refused" ? "listening" : "muted");
        }
        assert.equal(toggles, before + 2, "exactly one toggle per tap, even when its response times out");
        assert.equal(muteReadbacks, 2);
      } finally {
        muteResponse = "ok";
        publish(reserved);
      }
    });
    await t.test("fresh desktop hardware reserves the durable shortcut before trying a refused replacement", async () => {
      publish(chord, "off");
      await until(async () => (await read()).mode === "off");
      const start = reports.length;
      publish(chord, "listening", reserved);
      await until(() => reports.slice(start).some(r => r.hotkeyError?.chordInForce === chord));
      assert.equal(reports.at(-1)?.registeredHotkey, chord);
      assert.equal(await app.evaluate(({ globalShortcut }) => {
        const key = "Command+Control+Shift+F9";
        if (!globalShortcut.register(key, () => {})) return false;
        globalShortcut.unregister(key);
        return true;
      }), false, "Carbon still reserves the saved binding for Voice after restarting");
    });
    await app.evaluate(() => (globalThis as unknown as { fixture: Fixture }).fixture.freeKeyAndNotify());
    await until(() => reports.at(-1)?.registeredHotkey === reserved && reports.at(-1)?.hotkeyError === null);

    publish(null);
    await until(() => reports.at(-1)?.registeredHotkey === null && reports.at(-1)?.hotkeyError === null);
    publish("UnknownKey");
    await until(() => !!reports.at(-1)?.hotkeyError);
    assert.equal(reports.at(-1)?.hotkeyError?.chordInForce, null);
  });
  await t.test("disabling Voice releases its active system-wide shortcut and stops microphone queries", async () => {
    const chord = "cmd+ctrl+shift+F9";
    const polls = () => app.evaluate(() => (globalThis as unknown as {fixture: Fixture}).fixture.polls);
    const canAcquireShortcut = () => app.evaluate(({ globalShortcut }) => {
      const accelerator = "Command+Control+Shift+F9";
      if (!globalShortcut.register(accelerator, () => {})) return false;
      globalShortcut.unregister(accelerator);
      return true;
    });
    events!.write("data: " + JSON.stringify({
      type: "voice_state", state: { ...voiceStateOff(), mode: "listening", configuredHotkey: chord },
    }) + "\n\n");
    await until(() => reports.at(-1)?.registeredHotkey === chord);
    assert.equal(await canAcquireShortcut(), false, "Voice owns the shortcut while listening");
    const record = (recordingHotkeyId?: string) => events!.write("data: " + JSON.stringify({
      type: "voice_state", state: { ...voiceStateOff(), mode: "listening", configuredHotkey: chord, recordingHotkey: recordingHotkeyId ? true : undefined, recordingHotkeyId },
    }) + "\n\n");
    const recordingId = crypto.randomUUID();
    record(recordingId);
    await until(() => reports.at(-1)?.capabilities.hotkey?.recordingId === recordingId);
    assert.equal(reports.at(-1)?.registeredHotkey, null);
    assert.equal(await canAcquireShortcut(), true, "the focused recorder can receive the active chord");
    record();
    await until(() => reports.at(-1)?.registeredHotkey === chord);
    assert.equal(await canAcquireShortcut(), false, "finishing capture restores the reservation");
    const [major, minor] = (await app.evaluate(() => process.getSystemVersion())).split(".").map(Number);
    const listeningPolls = await polls();
    if (major! > 14 || (major === 14 && minor! >= 2)) {
      await until(async () => (await polls()) > listeningPolls);
    }

    events!.write("data: " + JSON.stringify({ type: "voice_state", state: voiceStateOff() }) + "\n\n");
    await until(async () => (await read()).mode === "off");
    const stoppedPolls = await polls();
    assert.equal(await canAcquireShortcut(), true, "a second owner can acquire the shortcut once Voice is off");
    await new Promise(resolve => setTimeout(resolve, 1100));
    assert.equal(await polls(), stoppedPolls, "no native input query across two polling intervals while off");
  });
  await t.test("Voice yields its default to VoiceOver at startup and on live changes, and accepts a different shortcut", async () => {
    const chord = "cmd+ctrl+alt+v";
    const publish = (configuredHotkey: string) => events!.write("data: " + JSON.stringify({
      type: "voice_state", state: { ...voiceStateOff(), mode: "listening", configuredHotkey },
    }) + "\n\n");
    const voiceOver = (enabled?: boolean) => app.evaluate((_, { path, enabled }) => {
      const fixture = process.getBuiltinModule("node:module").createRequire(path)(path);
      if (enabled === undefined) fixture.setVoiceOver();
      else fixture.setVoiceOver(enabled);
    }, { path: eventFixture, enabled });
    const defaultIsFree = () => app.evaluate(({ globalShortcut }) => {
      const accelerator = "Command+Control+Alt+V";
      if (!globalShortcut.register(accelerator, () => {})) return false;
      globalShortcut.unregister(accelerator);
      return true;
    });
    const yielded = () => reports.at(-1)?.registeredHotkey === null &&
      !!reports.at(-1)?.hotkeyError?.reason.includes("VoiceOver uses this shortcut");
    try {
      await voiceOver(true);
      publish(chord);
      await until(yielded);
      assert.equal(await defaultIsFree(), true);
      await voiceOver(false);
      await until(() => reports.at(-1)?.registeredHotkey === chord);
      assert.equal(await defaultIsFree(), false);
      await voiceOver(true);
      await until(yielded);
      assert.equal(await defaultIsFree(), true);
      publish("cmd+ctrl+shift+F9");
      await until(() => reports.at(-1)?.registeredHotkey === "cmd+ctrl+shift+F9");
      assert.equal(reports.at(-1)?.hotkeyError, null);
    } finally {
      events!.write("data: " + JSON.stringify({ type: "voice_state", state: voiceStateOff() }) + "\n\n");
      await until(async () => (await read()).mode === "off");
      await voiceOver();
    }
  });
  await t.test("Carbon moves the same V shortcut from US to Dvorak and reuses an unchanged physical binding", async () => {
    const changes = await app.evaluate((_, paths) => {
      const require = process.getBuiltinModule("node:module").createRequire(paths.layout);
      const registrar = require(paths.layout);
      const { layoutKeysAvailable } = require(paths.events);
      const chord = "cmd+ctrl+alt+shift+v";
      try {
        delete process.env.MC_TEST_VOICE_DVORAK;
        const us = registrar.register(chord, () => {});
        const usKeys = layoutKeysAvailable();
        process.env.MC_TEST_VOICE_DVORAK = "1";
        const moved = registrar.register(chord, () => {});
        const repeated = registrar.register(chord, () => {});
        const dvorakKeys = layoutKeysAvailable();
        delete process.env.MC_TEST_VOICE_DVORAK;
        // Dvorak V is on the main US period key. Probe its physical Carbon code
        // directly: Shift+Option+period need not produce the period character.
        return [us, usKeys, moved, repeated, dvorakKeys, registrar.register(chord, () => {})];
      } finally {
        delete process.env.MC_TEST_VOICE_DVORAK;
        registrar.unregister();
      }
    }, { layout: layoutAddon, events: eventFixture });
    assert.deepEqual(changes, [true, [false, true], true, false, [true, false], true]);
  });
  await t.test("Control+Shift+Plus reserves the main US Equals key and leaves keypad Plus free", async () => {
    const keys = await app.evaluate((_, paths) => {
      const require = process.getBuiltinModule("node:module").createRequire(paths.layout);
      const registrar = require(paths.layout);
      const { plusKeysAvailable } = require(paths.events);
      try {
        registrar.register("ctrl+shift++", () => {});
        return plusKeysAvailable();
      } finally { registrar.unregister(); }
    }, { layout: layoutAddon, events: eventFixture });
    assert.deepEqual(keys, [false, true]);
  });
  await t.test("Control+Shift+7 reserves the main US number row and leaves keypad 7 free", async () => {
    const keys = await app.evaluate((_, paths) => {
      const require = process.getBuiltinModule("node:module").createRequire(paths.layout);
      const registrar = require(paths.layout);
      const { sevenKeysAvailable } = require(paths.events);
      try {
        registrar.register("ctrl+shift+7", () => {});
        return sevenKeysAvailable();
      } finally { registrar.unregister(); }
    }, { layout: layoutAddon, events: eventFixture });
    assert.deepEqual(keys, [false, true]);
  });
  const images: string[] = [];
  for (const mode of ["listening", "muted", "auto-muted", "push-to-talk", "unavailable", "off"] satisfies VoiceMode[]) {
    events!.write("data: " + JSON.stringify({ type: "voice_state", state: { ...voiceStateOff(), mode } }) + "\n\n");
    await until(async () => (await read()).mode === mode);
    if (mode === "off") break;
    await click("right-click");
    const {labels, title, captures} = await read();
    assert.equal(title, " 2");
    assert.ok(labels.includes("Recently Heard"));
    assert.match(labels[3]!, /^Voice: /);
    assert.equal(labels[4], mode === "muted" ? "Unmute Voice" : "Mute Voice");
    images.push(captures.at(-1)!);
    if (mode === "listening" || mode === "muted") await click("click");
  }
  await until(() => requests.length === 2);
  assert.deepEqual(requests, [true, false]);
  assert.ok(reports.length);
  assert.ok(reports.every(report => report.capabilities["floating-windows"]?.available && !report.capabilities["speech-output"]));
  const stamps = reports.map(report => report.reportedAtHostUs);
  assert.ok(stamps.every(us => us !== undefined && us <= voiceHostTimeUs()));
  assert.equal(new Set(stamps).size, reports.length);
  assert.equal(new Set(images).size, 4);
  const opensBeforeOffClick = (await read()).opens;
  await click("click");
  assert.equal((await read()).opens, opensBeforeOffClick + 1);
  assert.equal(await app.evaluate(() => (globalThis as unknown as {fixture: Fixture}).fixture.voice.fixMicrophone()), "unavailable");
  await t.test("rapid tray clicks send one request until the published mute state changes", async () => {
    const publish = (mode: VoiceMode) => events!.write("data: " + JSON.stringify({type: "voice_state", state: {...voiceStateOff(), mode}}) + "\n\n");
    publish("listening");
    await until(async () => (await read()).mode === "listening");
    const since = requests.length;
    await click("click");
    await click("click");
    await until(() => requests.length > since);
    // The fixture has accepted the POST and deliberately withholds its state event.
    await click("click");
    await click("right-click");
    await app.evaluate(() => (globalThis as unknown as {fixture: Fixture}).fixture.clickMenu("Mute Voice"));
    publish("muted");
    await until(async () => (await read()).mode === "muted");
    await click("click");
    await until(() => requests.at(-1) === false);
    assert.deepEqual(requests.slice(since), [true, false]);
    publish("off");
    await until(async () => (await read()).mode === "off");
  });
  await t.test("the tray opens with feedback on a refused mute or timeout and supports a menu retry", async () => {
    for (const response of ["refused", "timeout"] as const) {
      muteResponse = response;
      const mode = response === "refused" ? "listening" : "muted";
      events!.write("data: " + JSON.stringify({type: "voice_state", state: {...voiceStateOff(), mode}}) + "\n\n");
      await until(async () => (await read()).mode === mode);
      await click("click");
      const action = mode === "listening" ? "Mute" : "Unmute";
      const error = action + " not confirmed. Try again.";
      await until(async () => (await read()).labels.includes(error));
      assert.equal((await read()).mode, mode);
      muteResponse = "ok";
      const since = requests.length;
      await app.evaluate((_, label) => (globalThis as unknown as {fixture: Fixture}).fixture.clickMenu(label), action + " Voice");
      await until(() => requests.length > since);
      assert.equal(requests.at(-1), mode === "listening");
      await until(async () => { await click("right-click"); return !(await read()).labels.includes(error); });
      if (mode === "listening") {
        // A successful POST without its confirmation event eventually offers retry, too.
        await until(async () => (await read()).labels.includes(error));
      }
    }
  });
  events!.write("data: " + JSON.stringify({ type: "voice_state", state: { ...voiceStateOff(), mode: "unavailable" } }) + "\n\n");
  await until(async () => (await read()).mode === "unavailable");
  await t.test("a shell report outage logs its HTTP status once until delivery recovers", async () => {
    const check = () => app.evaluate(() => (globalThis as unknown as {fixture: Fixture}).fixture.voice.checkMicrophone());
    const failures = () => readFileSync(join(root, "daemon.log"), "utf8").match(/Voice shell report failed status=503/g)?.length ?? 0;
    try {
      refuseReport = true;
      await assert.rejects(check(), /report was not accepted/);
      await assert.rejects(check(), /report was not accepted/);
      assert.equal(failures(), 1);
      refuseReport = false;
      assert.equal(await check(), "checked");
      refuseReport = true;
      await assert.rejects(check(), /report was not accepted/);
      assert.equal(failures(), 2);
    } finally { refuseReport = false; }
  });
  await t.test("microphone repair retries a rejected prompt, reports denial, opens Privacy settings and reports a grant", async () => {
    const fix = () => app.evaluate(() => (globalThis as unknown as {fixture: Fixture}).fixture.voice.fixMicrophone());
    const configure = (status: string, answer: string) => app.evaluate((_, args) => {
      (globalThis as unknown as {fixture: Fixture}).fixture.configurePermission(args.status, args.answer);
    }, {status, answer});
    const expectReport = async (since: number, status: string) => {
      await until(() => reports.slice(since).some(r => r.microphone === status &&
        r.capabilities.microphone?.available === (status === "granted") &&
        r.capabilities.microphone.reason === (status === "granted" ? null : status)));
    };
    await configure("not-determined", "reject");
    await assert.rejects(fix(), /fixture permission error/);
    // A failed OS request leaves the permission undetermined on the next heartbeat.
    await expectReport(reports.length, "not-determined");
    await configure("not-determined", "denied");
    let since = reports.length;
    await fix();
    await expectReport(since, "denied");
    since = reports.length;
    await fix();
    await expectReport(since, "denied");
    // Check again reports the OS change immediately and never opens Settings or asks for access.
    await configure("granted", "reject");
    since = reports.length;
    assert.equal(await app.evaluate(() => (globalThis as unknown as {fixture: Fixture}).fixture.voice.checkMicrophone()), "checked");
    assert.equal(reports.slice(since).at(-1)?.microphone, "granted");
    await configure("not-determined", "granted");
    since = reports.length;
    await fix();
    await expectReport(since, "granted");
    assert.deepEqual(await app.evaluate(() => (globalThis as unknown as {fixture: Fixture}).fixture.calls), [
      "microphone", "microphone", "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone", "microphone",
    ]);
    holdReport = true;
    const repairing = fix();
    await until(() => !!heldReport);
    events!.write("data: " + JSON.stringify({ type: "voice_state", state: voiceStateOff() }) + "\n\n");
    await until(async () => (await read()).mode === "off");
    heldReport!.writeHead(503).end();
    assert.equal(await repairing, "unavailable", "turning Voice off supersedes the pending microphone check");
    heldReport = undefined;
    await configure("not-determined", "reject");
  });
  events!.write("data: " + JSON.stringify({ type: "voice_state", state: voiceStateOff() }) + "\n\n");
  await until(async () => (await read()).mode === "off");
  await t.test("a delayed shell report coalesces queued updates and samples current permission before the next POST", async t => {
    const event = (mode: VoiceMode) => "data: " + JSON.stringify({type: "voice_state", state: {...voiceStateOff(), mode}}) + "\n\n";
    t.after(async () => {
      holdReport = false;
      if (heldReport && !heldReport.writableEnded) heldReport.end();
      events!.write(event("off"));
      await until(async () => (await read()).mode === "off");
      await app.evaluate(() => (globalThis as unknown as {fixture: Fixture}).fixture.configurePermission("not-determined", "reject"));
    });
    const since = reports.length;
    holdReport = true;
    events!.write(event("unavailable"));
    await until(() => !!heldReport);
    events!.write(event("listening") + event("muted"));
    await until(async () => (await read()).mode === "muted");
    // Permission changes after the queued state events and before the first POST completes.
    await app.evaluate(() => (globalThis as unknown as {fixture: Fixture}).fixture.configurePermission("granted", "granted"));
    assert.equal(reports.length, since + 1, "queued reports wait for the outstanding POST");
    heldReport!.end();
    await until(() => reports.length >= since + 2);
    assert.deepEqual(reports.slice(since, since + 2).map(report => report.microphone), ["not-determined", "granted"]);
  });
  const ready = { ...voiceStateOff(), mode: "unavailable", model: {
    ...voiceStateOff().model, status: "ready", backend: "fluidaudio", directory: "/verified-model",
  } };
  assert.equal(existsSync(join(root, "started")), false);
  await t.test("an automatic prompt rejection backs off and retries on a heartbeat while permission remains undetermined", async () => {
    const calls = () => app.evaluate(() => (globalThis as unknown as {fixture: Fixture}).fixture.calls.length);
    const before = await calls();
    const update = "data: " + JSON.stringify({type: "voice_state", state: ready}) + "\n\n";
    events!.write(update);
    await until(async () => (await calls()) === before + 1);
    await app.evaluate(() => (globalThis as unknown as {fixture: Fixture}).fixture.configurePermission("not-determined", "granted"));
    const reportCount = reports.length;
    events!.write(update);
    await until(() => reports.length > reportCount);
    assert.equal(await calls(), before + 1);
    assert.equal(existsSync(join(root, "started")), false);
    await until(() => existsSync(join(root, "started")), 15_000);
    assert.equal(await calls(), before + 2);
  });
  assert.deepEqual(JSON.parse(readFileSync(join(root, "started"), "utf8")),
    ["/verified-model", join(root, "token"), `https://127.0.0.1:${endpoint.port}`, endpoint.certificate]);
  const pids = () => readFileSync(join(root, "pids"), "utf8").trim().split("\n").map(Number);
  const exited = (pid: number) => {
    try { process.kill(pid, 0); return false; }
    catch (error) { if ((error as NodeJS.ErrnoException).code === "ESRCH") return true; throw error; }
  };
  await t.test("capture stops on stream loss, ignores an early incremental update and resumes from a fresh snapshot after two HTTP 503s", async () => {
    const [first] = pids();
    assert.equal(exited(first!), false);
    unavailableHandshakes = 2;
    events!.destroy();
    await until(() => exited(first!));
    await until(() => connects === 2);
    assert.equal(refusals, 3);
    assert.equal((await read()).mode, "off");
    await click("right-click");
    assert.equal((await read()).labels[3], "Voice: reconnecting");
    assert.equal((await read()).captures.at(-1), images[1], "reconnect uses the approved struck microphone");
    const opens = (await read()).opens;
    await click("click");
    await until(async () => (await read()).labels.includes("Mute not confirmed. Try again."));
    assert.equal((await read()).opens, opens, "a voice click during reconnect does not open the dashboard");
    const duringReconnect = await app.evaluate(async () => {
      const f = (globalThis as unknown as {fixture: Fixture}).fixture;
      const before = f.calls.length;
      f.configurePermission("not-determined", "granted");
      const ask = await f.voice.fixMicrophone();
      f.configurePermission("denied", "denied");
      const settings = await f.voice.fixMicrophone();
      f.configurePermission("granted", "granted");
      return { ask, settings, osCalls: f.calls.length - before };
    });
    assert.deepEqual(duringReconnect, { ask: "unavailable", settings: "unavailable", osCalls: 0 });
    assert.deepEqual(pids(), [first]);
    const imagesBeforeSnapshot = (await read()).captures.length;
    const early = { ...ready, mode: "listening", model: { ...ready.model, directory: "/pre-snapshot-model" } };
    events!.write("data: " + JSON.stringify({ type: "voice_state", state: early }) + "\n\n");
    events!.write("data: " + JSON.stringify({ type: "snapshot", voice: ready }) + "\n\n");
    await until(() => pids().length === 2);
    assert.equal((await read()).captures.length, imagesBeforeSnapshot, "the early update never showed a listening glyph");
    assert.doesNotMatch(readFileSync(join(root, "daemon.log"), "utf8"), /modelRevision="pre-snapshot-model"/);
    const second = pids()[1]!;
    assert.notEqual(second, first);
    assert.equal(exited(second), false);
    events!.write("data: " + JSON.stringify({type: "voice_state", state: voiceStateOff()}) + "\n\n");
    await until(() => exited(second));
  });
  await t.test("switching a ready desktop to sherpa stops FluidAudio capture", async () => {
    const before = pids().length;
    events!.write("data: " + JSON.stringify({ type: "voice_state", state: ready }) + "\n\n");
    await until(() => pids().length === before + 1);
    const pid = pids().at(-1)!;
    events!.write("data: " + JSON.stringify({ type: "voice_state", state: {
      ...ready, model: { ...ready.model, backend: "sherpa-onnx", directory: "/verified-sherpa" },
    } }) + "\n\n");
    await until(() => exited(pid));
    assert.equal(pids().length, before + 1);
  });
  await t.test("stalled streams stop capture and reconnect, even when pings arrive before the first snapshot", async () => {
    const snapshot = JSON.stringify({type: "snapshot", voice: ready});
    const before = pids().length;
    const firstStream = connects;
    events!.write("data: " + snapshot + "\n\n");
    await until(() => pids().length === before + 1);
    const active = pids().at(-1)!;
    try {
      keepalive = "registry";
      await new Promise(resolve => setTimeout(resolve, 4 * heartbeatMs));
      assert.equal(connects, firstStream, "ordinary registry messages keep a quiet voice stream alive");
      keepalive = "silent";
      await until(() => exited(active));
      assert.equal((await read()).mode, "off");
      keepalive = "ping";
      await until(() => connects === firstStream + 1);
      // This stream returns headers and pings, but withholds its snapshot. Only its successor gets one.
      events!.write("data: " + JSON.stringify({type: "voice_state", state: ready}) + "\n\n");
      reconnectSnapshot = snapshot;
      await until(() => connects === firstStream + 2 && pids().length === before + 2);
      assert.equal((await read()).mode, ready.mode);
      const recovered = pids().at(-1)!;
      events!.write("data: " + JSON.stringify({type: "voice_state", state: voiceStateOff()}) + "\n\n");
      await until(() => exited(recovered));
    } finally {
      reconnectSnapshot = undefined;
      keepalive = "ping";
    }
  });
  await t.test("malformed events stop the active child and reconnect for a fresh snapshot without another state change", async () => {
    const snapshot = JSON.stringify({type: "snapshot", voice: ready});
    const send = (data: string) => events!.write("data: " + data + "\n\n");
    const initialChildren = pids().length;
    reconnectSnapshot = snapshot;
    send(snapshot);
    await until(() => pids().length === initialChildren + 1);
    for (const invalid of [
      "{", "null", JSON.stringify({type: "voice_state"}),
      JSON.stringify({type: "voice_state", state: {...ready, mode: "unexpected"}}),
      JSON.stringify({type: "snapshot", voice: {...ready, model: null}}),
      JSON.stringify({type: "snapshot", voice: {...ready, model: {...ready.model, directory: "/bad\0path"}}}),
    ]) {
      const count = pids().length;
      const streamCount = connects;
      const pid = pids().at(-1)!;
      send(invalid);
      await until(async () => (await read()).mode === "off");
      await until(() => exited(pid));
      await until(() => pids().length === count + 1);
      assert.equal(connects, streamCount + 1);
    }
    // A snapshot without voice is valid. It should stay off on the same connection.
    const streamCount = connects;
    send(JSON.stringify({type: "snapshot"}));
    await until(async () => (await read()).mode === "off");
    await new Promise(resolve => setTimeout(resolve, 700));
    assert.equal(connects, streamCount);
  });
  if (process.env.MC_EVIDENCE_DIR) {
    mkdirSync(process.env.MC_EVIDENCE_DIR, {recursive: true});
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0]!.restore());
    // Contact sheet of the actual template pixels passed to Electron, on both appearances.
    await page.setContent(`<style>*{box-sizing:border-box}body{margin:0;font:14px system-ui}
      main{display:flex;justify-content:space-around;padding:15px;background:#e9e9ee}
      main.dark{color:white;background:#35363b}.dark img{filter:invert(1)}section{text-align:center}
      span{display:flex;align-items:center;justify-content:center;gap:4px}img{width:16px;height:16px}</style><article>` +
      ["dark","light"].map(theme => '<main class="'+theme+'">' + images.slice(0,4).map((src,i) =>
        '<section><span><img src="'+src+'">2</span>'+["Listening","Muted","On a call","Push-to-talk"][i]+'</section>').join("")+'</main>').join("") + "</article>");
    await page.locator("article").screenshot({path: join(process.env.MC_EVIDENCE_DIR, "tray-templates.png")});
  }
});

test("the desktop shell expires a held hotkey at the daemon's 330-second watchdog without recording a release", {
  skip: process.platform !== "darwin", timeout: 30_000,
}, async t => {
  assertElectronGuiLaunchAllowed();
  const root = tempDir("voice-shell-watchdog-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, "token"), ensureToken());
  // Supply timestamped key edges and a matching clock at the native addon boundary.
  writeFileSync(join(root, "input.cjs"), `
    exports.hostTimeUs = () => Date.now() * 1000;
    exports.register = (_, send) => { globalThis.keyEdge = down => send(down, exports.hostTimeUs()); return true; };
    exports.unregister = () => {};
  `);
  for (const addon of ["voice-hotkey.node", "state-lock.node"]) symlinkSync("input.cjs", join(root, addon));
  const entry = buildVoiceShellFixture(root, `
    import { app, systemPreferences } from "electron";
    import { mock } from "node:test";
    import { startShellVoice } from "./src/main/voice-state.ts";
    app.whenReady().then(() => {
      systemPreferences.getMediaAccessStatus = () => "granted";
      const voice = startShellVoice(${JSON.stringify(join(root, "voice-listener"))}, () => {});
      globalThis.press = () => {
        mock.timers.enable({ apis: ["setTimeout", "Date"], now: Date.now() });
        globalThis.keyEdge(true);
      };
      globalThis.advance = async ms => { mock.timers.tick(ms); await voice.checkMicrophone(); };
      app.on("before-quit", () => { mock.timers.reset(); void voice.stop(); });
    });
  `);
  const state = { ...voiceStateOff(), mode: "waiting-for-key", configuredHotkey: "ctrl+k",
    pushToTalkSession: crypto.randomUUID(), holdLimitMs: 330_000 };
  const reports: VoiceShellReport[] = [];
  const lifetime = new AbortController();
  t.after(() => lifetime.abort());
  await serveDesktopVoice(async (req, res) => {
    if (req.url === "/events") {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write('data: {"type":"snapshot"}\n\n');
      res.write("data: " + JSON.stringify({ type: "voice_state", state }) + "\n\n");
      return;
    }
    if (req.url === "/voice/shell-report") {
      let body = "";
      for await (const chunk of req) body += chunk;
      reports.push(JSON.parse(body));
    }
    res.end("{}");
  }, desktopVoiceEndpointPath(root), lifetime.signal);
  const shell = await launchVoiceShellFixture(root, entry);
  try {
    type Fixture = { press(): void; advance(ms: number): Promise<void> };
    await t.waitFor(() => assert.equal(reports.at(-1)?.pushToTalkSession, state.pushToTalkSession));
    await shell.evaluate(() => (globalThis as unknown as Fixture).press());
    await t.waitFor(() => assert.equal(reports.at(-1)?.pushToTalk, true));
    const press = reports.at(-1)!.pushToTalkPressedAtHostUs;
    assert.ok(press);
    for (const [ms, held] of [[120_000, true], [209_999, true], [1, false]] as const) {
      const count = reports.length;
      await shell.evaluate((_, ms) => (globalThis as unknown as Fixture).advance(ms), ms);
      assert.ok(reports.length > count, "the daemon received a fresh shell report");
      const report = reports.at(-1)!;
      assert.equal(report.pushToTalkSession, state.pushToTalkSession);
      assert.equal(report.pushToTalk, held);
      assert.equal(report.pushToTalkPressedAtHostUs, held ? press : undefined);
    }
    assert.ok(reports.every(report => report.pushToTalkReleasedAtHostUs === undefined));
  } finally { await shell.close(); }
});

// The listener opens a direct hold only on the desktop's pipe edge. When the desktop cannot write
// that edge, the daemon must be told, or it authorizes a hold that nothing is capturing.
test("a dedicated press the desktop cannot hand to the listener is reported undelivered and logged", {
  skip: process.platform !== "darwin", timeout: 30_000,
}, async t => {
  assertElectronGuiLaunchAllowed();
  const root = tempDir("voice-shell-undelivered-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, "token"), ensureToken());
  writeFileSync(join(root, "input.cjs"), `
    exports.hostTimeUs = () => Date.now() * 1000;
    exports.register = (_, send) => { globalThis.keyEdge = down => send(down, exports.hostTimeUs()); return true; };
    exports.unregister = () => {};
  `);
  for (const addon of ["voice-hotkey.node", "state-lock.node"]) symlinkSync("input.cjs", join(root, addon));
  // No listener binary and no ready model: the shell has no running listener to write the edge to.
  const entry = buildVoiceShellFixture(root, `
    import { app, systemPreferences } from "electron";
    import { startShellVoice } from "./src/main/voice-state.ts";
    app.whenReady().then(() => {
      systemPreferences.getMediaAccessStatus = () => "granted";
      const voice = startShellVoice(${JSON.stringify(join(root, "voice-listener"))}, () => {});
      app.on("before-quit", () => { void voice.stop(); });
    });
  `);
  const state = { ...voiceStateOff(), mode: "waiting-for-key", configuredHotkey: "ctrl+k",
    pushToTalkSession: crypto.randomUUID(), holdLimitMs: 330_000, localHoldPolicy: { autoMuteDuringCalls: true } };
  const reports: VoiceShellReport[] = [];
  const lifetime = new AbortController();
  t.after(() => lifetime.abort());
  await serveDesktopVoice(async (req, res) => {
    if (req.url === "/events") {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write('data: {"type":"snapshot"}\n\n');
      res.write("data: " + JSON.stringify({ type: "voice_state", state }) + "\n\n");
      return;
    }
    if (req.url === "/voice/shell-report") {
      let body = "";
      for await (const chunk of req) body += chunk;
      reports.push(JSON.parse(body));
    }
    res.end("{}");
  }, desktopVoiceEndpointPath(root), lifetime.signal);
  const shell = await launchVoiceShellFixture(root, entry);
  try {
    const edge = (down: boolean) => shell.evaluate((_, down) => (globalThis as unknown as { keyEdge(down: boolean): void }).keyEdge(down), down);
    await t.waitFor(() => assert.equal(reports.at(-1)?.pushToTalkSession, state.pushToTalkSession));
    assert.ok(reports.every(report => report.pushToTalkUndelivered === undefined), "an idle report carries no flag");
    await edge(true);
    await t.waitFor(() => assert.equal(reports.at(-1)?.pushToTalk, true));
    const press = reports.at(-1)!.pushToTalkPressedAtHostUs;
    assert.ok(press);
    assert.equal(reports.at(-1)!.pushToTalkUndelivered, true);
    const log = readFileSync(join(root, "daemon.log"), "utf8");
    assert.match(log, new RegExp(`Voice push-to-talk press not delivered to the listener pressUs=${press} listener=not-running`, "u"));
    await edge(false);
    await t.waitFor(() => assert.ok(reports.at(-1)?.pushToTalkReleasedAtHostUs));
    assert.equal(reports.at(-1)!.pushToTalkUndelivered, undefined, "the key-up carries no flag");
  } finally { await shell.close(); }
});

test("Carbon shortcut opens and closes Swift capture across a stalled daemon only with direct holds enabled", {
  skip: process.platform !== "darwin" || process.arch !== "arm64", timeout: 60_000,
}, async t => {
  assertElectronGuiLaunchAllowed();
  const root = tempDir("voice-shortcut-stall-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, "token"), ensureToken());
  const native = join(root, "dist", "native");
  const binary = join(native, "voice-listener");
  const entry = buildVoiceShellFixture(root, `
    import { app, BrowserWindow, systemPreferences } from "electron";
    import { startShellVoice } from "./src/main/voice-state.ts";
    app.whenReady().then(() => {
      systemPreferences.getMediaAccessStatus = () => "granted";
      const nativeRequire = require("node:module").createRequire(__filename);
      globalThis.postShortcut = nativeRequire("../native/queue.node").post;
      const activity = nativeRequire.resolve("../native/mic-activity.node");
      nativeRequire(activity);
      let callActive = false;
      let sampled;
      globalThis.setCall = active => new Promise(resolve => { callActive = active; sampled = resolve; });
      nativeRequire.cache[activity].exports = { running() {
        sampled?.();
        sampled = undefined;
        return callActive;
      } };
      const voice = startShellVoice(${JSON.stringify(binary)}, () => {}, 500);
      globalThis.voice = voice;
      const window = new BrowserWindow({ show: false });
      void window.loadURL("about:blank");
    });
  `);
  buildShortcutFixture(native);
  execFileSync("swiftc", ["-parse-as-library", "-module-cache-path", join(root, "modules"),
    "native/voice-listener/Sources/VoiceListener/Listener.swift", "native/voice-listener/Sources/VoiceListener/Playback.swift",
    "native/voice-listener/Tests/Fixtures/LifecycleDevices.swift", "-o", join(native, "fixture-listener")]);
  writeFileSync(binary, '#!/bin/sh\nexec "${0%/*}/fixture-listener" > "${0%/*}/mic.log"\n', { mode: 0o755 });
  const lifecycle = () => readFileSync(join(native, "mic.log"), "utf8").split("\n").filter(line => /^(opened|stopped) /.test(line));
  const voice: ShellVoiceState = { mode: "waiting-for-key", configuredHotkey: "cmd+ctrl+shift+F9",
    pushToTalkSession: crypto.randomUUID(), model: { status: "ready", backend: "fluidaudio", directory: root } };
  let stream: ServerResponse | undefined;
  let withholdSnapshot = false;
  let poll: ServerResponse | undefined;
  const reports: VoiceShellReport[] = [];
  const replies = new Map<VoiceShellReport, ServerResponse>();
  const observedReleases: string[] = [];
  let utterances = 0;
  let utterancePid: string | undefined;
  let stallHello = false;
  type PendingHello = { response: ServerResponse; pid: string };
  let receiveHeartbeat!: (hello: PendingHello) => void;
  const heartbeat = new Promise<PendingHello>(resolve => { receiveHeartbeat = resolve; });
  const lifetime = new AbortController();
  t.after(() => lifetime.abort());
  await serveDesktopVoice(async (req, res) => {
    const url = new URL(req.url!, "https://localhost");
    if (url.pathname === "/events") {
      stream = res;
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.flushHeaders();
      const ping = setInterval(() => {
        if (!withholdSnapshot) res.write("event: ping\ndata: {}\n\n");
      }, 200);
      res.once("close", () => clearInterval(ping));
      if (!withholdSnapshot) res.write("data: " + JSON.stringify({ type: "snapshot", voice }) + "\n\n");
      return;
    }
    if (url.pathname === "/voice/listener/directive") { poll = res; return; }
    let body = "";
    for await (const chunk of req) body += chunk;
    if (url.pathname === "/voice/listener/hello" && stallHello) {
      stallHello = false;
      const pid = req.headers["x-voice-capture-pid"];
      assert.equal(typeof pid, "string");
      receiveHeartbeat({ response: res, pid: String(pid) });
      return;
    }
    if (url.pathname === "/voice/shell-report") {
      const report: VoiceShellReport = JSON.parse(body);
      reports.push(report);
      if (report.pushToTalk || report.pushToTalkReleasedAtHostUs !== undefined) {
        replies.set(report, res);
        return; // Neither edge receives a daemon acknowledgement.
      }
    }
    if (url.pathname === "/voice/utterances") utterances++;
    if (url.pathname === "/voice/utterances" && typeof req.headers["x-voice-local-release-us"] === "string") {
      utterancePid = String(req.headers["x-voice-capture-pid"]);
      observedReleases.push(req.headers["x-voice-local-release-us"]);
    }
    res.end(JSON.stringify({ accepted: true, protocol: "4.2" }));
  }, desktopVoiceEndpointPath(root), lifetime.signal);
  const shell = await launchVoiceShellFixture(root, entry);
  try {
    await shell.firstWindow();
    const post = (down: boolean) => shell.evaluate((_, down) =>
      (globalThis as unknown as { postShortcut(down: boolean): void }).postShortcut(down), down);
    const directive = async (revision: string, capture: boolean, headers = {}, local = false) => {
      await t.waitFor(() => assert.ok(poll));
      const response = poll!;
      poll = undefined;
      response.writeHead(200, headers).end(JSON.stringify({ revision, capture, roster: [], inputDevice: "built-in",
        ...(local && { localHold: { session: voice.pushToTalkSession, grant: crypto.randomUUID() } }) }));
      await t.waitFor(() => assert.ok(poll));
    };
    await directive("idle", false);
    await t.waitFor(() => assert.equal(reports.at(-1)?.registeredHotkey, voice.configuredHotkey));
    await post(true);
    await t.waitFor(() => assert.ok(reports.at(-1)?.pushToTalk));
    await new Promise(resolve => setTimeout(resolve, 1000));
    assert.deepEqual(lifecycle(), []);
    t.diagnostic("Explicit fallback: microphone stayed closed for the 1 s directive stall after key-down.");
    await directive("legacy-hold", true, { "x-voice-held-revision": "legacy-hold" });
    assert.deepEqual(lifecycle(), ["opened 1"]);
    await post(false);
    await t.waitFor(() => assert.ok(reports.at(-1)?.pushToTalkReleasedAtHostUs));
    await new Promise(resolve => setTimeout(resolve, 1000));
    assert.deepEqual(lifecycle(), ["opened 1"]);
    t.diagnostic("Explicit fallback: microphone stayed open for the 1 s directive stall after key-up.");
    await directive("released", false, { "x-voice-release-revision": "legacy-hold",
      "x-voice-release-host-ms": String(Math.floor(reports.at(-1)!.pushToTalkReleasedAtHostUs! / 1000)) });
    assert.deepEqual(lifecycle(), ["opened 1", "stopped 1"]);

    voice.muted = true; // Saved Always-on preference.
    voice.localHoldPolicy = { autoMuteDuringCalls: false };
    stream!.write("data: " + JSON.stringify({ type: "voice_state", state: voice }) + "\n\n");
    await directive("armed", false, {}, true);
    await t.waitFor(async () => assert.ok(await shell.evaluate(() =>
      (globalThis as unknown as { voice: { state: ShellVoiceState } }).voice.state.localHoldPolicy)));
    stallHello = true;
    const { response: heldHello, pid: heartbeatPid } = await heartbeat;
    // Cross the old five-second request deadline before either physical edge.
    await new Promise(resolve => setTimeout(resolve, 6000));
    assert.equal(heldHello.destroyed, false, "armed heartbeat still connected after six seconds");
    const pending = poll!;
    const start = reports.length;
    await post(true);
    await t.waitFor(() => assert.deepEqual(lifecycle(), ["opened 1", "stopped 1", "opened 2"]));
    await post(false);
    await t.waitFor(() => assert.deepEqual(lifecycle(), ["opened 1", "stopped 1", "opened 2", "stopped 2"]));
    await t.waitFor(() => assert.equal(observedReleases.length, 1));
    assert.equal(utterancePid, heartbeatPid, "the listener with the outstanding hello delivered this hold");
    assert.equal(heldHello.writableEnded, false);
    assert.equal(heldHello.destroyed, false);
    heldHello.end(JSON.stringify({ accepted: true, protocol: "4.2" }));
    t.diagnostic("The same Swift listener opened and closed capture with its hello unanswered for over six seconds.");
    await t.waitFor(() => {
      const down = reports.slice(start).find(r => r.pushToTalk);
      const up = reports.slice(start).find(r => String(r.pushToTalkReleasedAtHostUs) === observedReleases[0]);
      assert.ok(down && up && up.pushToTalkReleasedAtHostUs! > down.pushToTalkPressedAtHostUs!);
      for (const reply of [pending, replies.get(down), replies.get(up)]) {
        assert.ok(reply && !reply.destroyed && !reply.writableEnded);
      }
    });
    assert.equal(poll, pending);
    assert.equal(pending.writableEnded, false);
    t.diagnostic("Default direct path: microphone opened and closed before either shell acknowledgement or the pending directive reply.");

    await t.test("a missed event-stream heartbeat preserves both shortcut edges before the replacement snapshot", async () => {
      const before = lifecycle();
      const count = utterances;
      const first = stream;
      await post(true);
      await t.waitFor(() => assert.equal(lifecycle().at(-1), "opened 3"));
      withholdSnapshot = true;
      await t.waitFor(() => assert.ok(stream !== first), { timeout: 5000 });
      assert.deepEqual(lifecycle(), [...before, "opened 3"]);
      await post(false);
      await t.waitFor(() => assert.equal(utterances, count + 1));
      await post(true);
      await t.waitFor(() => assert.equal(lifecycle().at(-1), "opened 4"));
      await post(false);
      await t.waitFor(() => assert.equal(utterances, count + 2));
      assert.deepEqual(lifecycle(), [...before, "opened 3", "stopped 3", "opened 4", "stopped 4"]);
      assert.equal(poll, pending);
      withholdSnapshot = false;
      stream!.write("data: " + JSON.stringify({ type: "snapshot", voice }) + "\n\n");
    });

    const setCall = (active: boolean) => shell.evaluate((_, value) =>
      (globalThis as unknown as { setCall(value: boolean): Promise<void> }).setCall(value), active);
    const setAutoMuteDuringCalls = async (autoMuteDuringCalls: boolean) => {
      voice.muted = false;
      voice.localHoldPolicy = { autoMuteDuringCalls };
      stream!.write("data: " + JSON.stringify({ type: "voice_state", state: voice }) + "\n\n");
      await t.waitFor(async () => assert.equal(await shell.evaluate(() =>
        (globalThis as unknown as { voice: { state: ShellVoiceState } }).voice.state.localHoldPolicy?.autoMuteDuringCalls),
      autoMuteDuringCalls));
    };
    // Call auto-mute is an Always-on preference. A dedicated push-to-talk hold is a deliberate act and
    // captures during a call whatever that saved preference says: the indicator already says
    // "Listening while held", so withholding the hold would leave it claiming to listen.
    await t.test("an already-active call never keeps a dedicated hold from capturing, with auto-mute saved on",
      { skip: !reports.at(-1)?.capabilities["call-detection"]?.available }, async () => {
        await setAutoMuteDuringCalls(true);
        await setCall(true);
        const before = lifecycle();
        const beforeUtterances = utterances;
        const beforePress = reports.length;
        const opening = before.filter(line => line.startsWith("opened")).length + 1;
        await post(true);
        await t.waitFor(() => assert.ok(reports.slice(beforePress).some(r => r.callActive && r.pushToTalk)));
        await t.waitFor(() => assert.deepEqual(lifecycle(), [...before, "opened " + opening]));
        await post(false);
        await t.waitFor(() => assert.equal(utterances, beforeUtterances + 1));
        assert.deepEqual(lifecycle(), [...before, "opened " + opening, "stopped " + opening]);
        await setCall(false);
        assert.equal(poll, pending);
        assert.equal(pending.writableEnded, false);
      });
    for (const autoMuteDuringCalls of [true, false]) {
      await t.test(`call activity during direct capture keeps the hold with auto-mute ${autoMuteDuringCalls ? "on" : "off"}`,
        { skip: !reports.at(-1)?.capabilities["call-detection"]?.available }, async () => {
          await setAutoMuteDuringCalls(autoMuteDuringCalls);
          const opening = lifecycle().filter(line => line.startsWith("opened")).length + 1;
          const before = utterances;
          await post(true);
          await t.waitFor(() => assert.equal(lifecycle().at(-1), "opened " + opening));
          await setCall(true);
          assert.equal(lifecycle().at(-1), "opened " + opening);
          await post(false);
          await t.waitFor(() => assert.equal(lifecycle().at(-1), "stopped " + opening));
          await t.waitFor(() => assert.equal(utterances, before + 1));
          await setCall(false);
          assert.equal(utterances, before + 1);
          assert.equal(poll, pending);
          assert.equal(pending.writableEnded, false);
        });
    }

    const beforeCancel = utterances;
    const opening = lifecycle().filter(line => line.startsWith("opened")).length + 1;
    await post(true);
    await t.waitFor(() => assert.equal(lifecycle().at(-1), "opened " + opening));
    delete voice.localHoldPolicy;
    stream!.write("data: " + JSON.stringify({ type: "voice_state", state: voice }) + "\n\n");
    await t.waitFor(() => assert.equal(lifecycle().at(-1), "stopped " + opening));
    await post(false);
    assert.equal(utterances, beforeCancel, "revocation discarded the active hold");
    assert.equal(pending.writableEnded, false);

    await t.test("a changed desktop endpoint revokes the held microphone on stream timeout", async () => {
      await setAutoMuteDuringCalls(false);
      await post(true);
      await t.waitFor(() => assert.equal(lifecycle().at(-1), "opened " + (opening + 1)));
      const file = desktopVoiceEndpointPath(root);
      const endpoint = JSON.parse(readFileSync(file, "utf8"));
      writeFileSync(file, JSON.stringify({ ...endpoint, port: endpoint.port === 65535 ? 65534 : endpoint.port + 1 }));
      withholdSnapshot = true;
      await t.waitFor(async () => assert.equal(await shell.evaluate(() =>
        (globalThis as unknown as { voice: { state: ShellVoiceState } }).voice.state.mode), "off"), { timeout: 5000 });
      await t.waitFor(() => assert.ok(pending.destroyed));
      await post(false);
      assert.equal(utterances, beforeCancel);
    });
  } finally {
    await stopShellVoice(shell);
    await shell.close();
  }
});

test("production shell-report caller survives a transient daemon stall preserving capabilities and avoiding listener replacement", {
  skip: process.platform !== "darwin", timeout: 45_000,
}, async t => {
  assertElectronGuiLaunchAllowed();
  const root = tempDir("voice-shell-stall-continuity-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const token = ensureToken();
  writeFileSync(join(root, "token"), token);
  const modelDir = join(root, "model");
  mkdirSync(modelDir, { recursive: true });
  writeFileSync(join(root, "input.cjs"), `
    exports.register = () => true;
    exports.unregister = () => {};
  `);
  symlinkSync("input.cjs", join(root, "voice-hotkey.node"));
  symlinkSync(ensureNativeStateLockAddon(), join(root, "state-lock.node"));

  // Real executable listener child launched by production VoiceListener inside startShellVoice.
  const pidsLog = join(root, "listener-pids.log");
  const signalsLog = join(root, "listener-signals.log");
  const listenerBin = join(root, "voice-listener");
  writeFileSync(listenerBin, `#!/bin/sh
echo "$$" >> ${JSON.stringify(pidsLog)}
trap 'echo "SIGTERM:$$" >> ${JSON.stringify(signalsLog)}; exit 0' TERM
while IFS= read -r _; do :; done
`);
  chmodSync(listenerBin, 0o755);

  // Real daemon Hono app + voiceStateStore handling /voice/shell-report and /voice/listener/hello.
  applyFeatureFlagIntent({ kind: "flag", id: "voice", enabled: true });
  voiceStateStore.reset();
  setVoiceConfig({ listeningMode: "push-to-talk", hotkey: "ctrl+k", backend: "fluidaudio", muted: false });
  const app = new Hono();
  registerVoiceRoutes(app);
  const listenerId = crypto.randomUUID();
  const sayHello = async () => app.request("/voice/listener/hello", {
    method: "POST",
    headers: {
      host: "127.0.0.1:7317",
      "content-type": "application/json",
      "x-harness-token": token,
      "x-voice-listener-id": listenerId,
    },
    body: JSON.stringify({
      backend: "fluidaudio",
      version: VOICE_LISTENER_PROTOCOL_VERSION,
      devices: [],
      modelLoaded: true,
      microphone: "granted",
    }),
  });
  assert.equal((await sayHello()).status, 200);
  // The daemon forgets a listener 30 s after its last hello. Renew it as the real one does, so a
  // slow build or a long wait to start Electron cannot end push-to-talk.
  const helloHeartbeat = setInterval(() => void sayHello(), 10_000);
  t.after(() => clearInterval(helloHeartbeat));

  let stream: ServerResponse | undefined;
  const projectState = (override?: Partial<ShellVoiceState>): ShellVoiceState => {
    const snap = voiceStateStore.state();
    return {
      ...snap,
      model: { ...snap.model, status: "ready", backend: "fluidaudio", directory: modelDir },
      ...override,
    };
  };
  // Drop a frame that restates the last one, as `Registry.emitVoiceState` does. Each frame makes the
  // shell report and each report recomputes the state, so without this the two never stop.
  let lastVoice: string | undefined;
  const stopVoiceEvents = wireVoiceStateEvents(state => {
    const key = canonicalVoiceState(state);
    if (key === lastVoice) return;
    lastVoice = key;
    if (stream && !stream.writableEnded) {
      stream.write("data: " + JSON.stringify({ type: "voice_state", state: projectState() }) + "\n\n");
    }
  });
  t.after(() => {
    stopVoiceEvents();
    voiceStateStore.reset();
    reloadVoiceConfig();
  });

  const entry = buildVoiceShellFixture(root, `
    import { app, systemPreferences } from "electron";
    import { startShellVoice } from "./src/main/voice-state.ts";
    app.whenReady().then(() => {
      systemPreferences.getMediaAccessStatus = () => "granted";
      const voice = startShellVoice(${JSON.stringify(listenerBin)}, () => {});
      globalThis.voice = voice;
      app.on("before-quit", () => { void voice.stop(); });
    });
  `);

  const reports: { status: number; hostUs: number | undefined }[] = [];
  let failNextReport = false;
  let failedReportHostUs: number | undefined;
  const lifetime = new AbortController();
  t.after(() => lifetime.abort());
  await serveDesktopVoice(async (req, res) => {
    if (req.url === "/events") {
      stream = res;
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write('data: {"type":"snapshot"}\n\n');
      res.write("data: " + JSON.stringify({ type: "voice_state", state: projectState() }) + "\n\n");
      return;
    }
    if (req.url === "/voice/shell-report") {
      let body = "";
      for await (const chunk of req) body += chunk;
      const parsed = JSON.parse(body) as VoiceShellReport;
      if (failNextReport) {
        failNextReport = false;
        failedReportHostUs = parsed.reportedAtHostUs;
        reports.push({ status: 503, hostUs: parsed.reportedAtHostUs });
        await new Promise(resolve => setTimeout(resolve, 2_500));
        res.writeHead(503, { "content-type": "application/json" }).end(JSON.stringify({ error: "transient_stall" }));
        return;
      }
      const response = await app.request("/voice/shell-report", {
        method: "POST",
        headers: {
          host: "127.0.0.1:7317",
          "content-type": "application/json",
          "x-harness-token": String(req.headers["x-harness-token"] ?? ""),
        },
        body,
      });
      reports.push({ status: response.status, hostUs: parsed.reportedAtHostUs });
      res.writeHead(response.status, { "content-type": "application/json" }).end(await response.text());
      return;
    }
    res.writeHead(404).end();
  }, desktopVoiceEndpointPath(root), lifetime.signal);

  const shell = await launchVoiceShellFixture(root, entry);
  try {
    // Wait for initial shell report acceptance on the real daemon and initial listener launch.
    await t.waitFor(() => {
      const snap = voiceStateStore.state();
      assert.equal(snap.mode, "waiting-for-key", JSON.stringify({ mode: snap.mode, caps: snap.capabilities, reports }));
      assert.equal(snap.capabilities.hotkey?.available, true);
      assert.equal(snap.capabilities.microphone?.available, true);
      assert.equal(snap.capabilities["floating-windows"]?.available, true);
      assert.equal(snap.capabilities.tray?.available, true);
      assert.ok(existsSync(pidsLog));
    });
    const initialPids = readFileSync(pidsLog, "utf8").trim().split("\n").filter(Boolean);
    assert.equal(initialPids.length, 1, "production VoiceListener must launch exactly one child");
    const initialSession = voiceStateStore.state().pushToTalkSession;
    assert.ok(initialSession);

    // Inject a 2.5 s delayed HTTP 503 transient failure on the next production /voice/shell-report
    // AND a transient speech_stop_unconfirmed state that clears within the 2 s grace window.
    const beforeCount = reports.length;
    failNextReport = true;
    const checkPromise = shell.evaluate(() =>
      (globalThis as unknown as { voice: { checkMicrophone(): Promise<string> } }).voice.checkMicrophone());

    const healthy = projectState();
    stream!.write("data: " + JSON.stringify({
      type: "voice_state",
      state: {
        ...healthy,
        capabilities: {
          ...healthy.capabilities,
          listener: { available: false, code: VOICE_SPEECH_STOP_UNCONFIRMED, reason: "transient stall" },
        },
      },
    }) + "\n\n");
    await new Promise(resolve => setTimeout(resolve, 500));
    stream!.write("data: " + JSON.stringify({ type: "voice_state", state: projectState() }) + "\n\n");

    const checkResult = await checkPromise;
    assert.equal(checkResult, "checked", "production startShellVoice must recover from the transient 503 stall");

    const stallReports = reports.slice(beforeCount);
    assert.ok(stallReports.length >= 2, `expected transient 503 followed by accepted retry, got ${JSON.stringify(stallReports)}`);
    assert.equal(stallReports[0]!.status, 503);
    assert.equal(stallReports[1]!.status, 200);
    assert.ok(stallReports.slice(1).every(entry => entry.status === 200),
      `all subsequent shell reports after recovery must succeed: ${JSON.stringify(stallReports)}`);
    assert.ok(failedReportHostUs !== undefined && stallReports[1]!.hostUs !== undefined &&
      stallReports[1]!.hostUs - failedReportHostUs >= 2_500_000,
      "retry must carry a fresh timestamp after the 2.5 s delayed 503 stall");

    // Wait past VOICE_LISTENER_UNCONFIRMED_GRACE_MS to verify recovery prevented listener termination.
    await new Promise(resolve => setTimeout(resolve, VOICE_LISTENER_UNCONFIRMED_GRACE_MS + 300));

    const after = voiceStateStore.state();
    assert.equal(after.mode, "waiting-for-key", "push-to-talk mode must stay healthy across the delayed report retry");
    assert.equal(after.pushToTalkSession, initialSession, "push-to-talk session must not flap on transient report failure");
    assert.equal(after.capabilities.hotkey?.available, true);
    assert.equal(after.capabilities.microphone?.available, true);
    assert.equal(after.capabilities["floating-windows"]?.available, true);
    assert.equal(after.capabilities.tray?.available, true);

    const finalPids = readFileSync(pidsLog, "utf8").trim().split("\n").filter(Boolean);
    assert.deepEqual(finalPids, initialPids, "listener must not be replaced when unconfirmed state clears within grace");
    assert.equal(existsSync(signalsLog), false, "healthy listener must receive no SIGTERM during transient recovery");
    const log = existsSync(join(root, "daemon.log")) ? readFileSync(join(root, "daemon.log"), "utf8") : "";
    assert.equal(log.includes("Voice shell report failed"), false, "recovered shell report must not log a terminal failure");
  } finally {
    await stopShellVoice(shell);
    await shell.close();
  }
});

test("a service authenticates two fresh Electron desktops, refuses Node and key rotation, then supports push-to-talk and playback", {
  skip: process.platform !== "darwin", timeout: 90_000,
}, async t => {
  assertElectronGuiLaunchAllowed();
  const { checkVoiceHandoff } = await import("./helpers/voice-handoff.ts");
  const root = tempDir("voice-service-peer-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const entry = buildVoiceShellFixture(root, `
    import { createPrivateKey, generateKeyPairSync } from "node:crypto";
    import { existsSync, readFileSync, writeFileSync } from "node:fs";
    import { serveServiceVerifier } from "./src/server/voice/service-verifier.ts";
    import { sendServiceVerifier } from "./src/main/voice-connection.ts";
    import { newFixtureSupervisor } from "./test/helpers/voice-supervisor.ts";
    async function run() {
      if (process.argv[2] === "service") {
        const service = await serveServiceVerifier();
        process.send(service.path);
        process.on("message", () => process.send(process.env.MISSION_VOICE_SHELL_PUBLIC_KEY));
        process.once("disconnect", () => service.close());
        return;
      }
      if (process.argv[2] === "other") {
        process.send(await sendServiceVerifier(process.env.TEST_SOCKET, newFixtureSupervisor("shell").daemonEnv.MISSION_VOICE_SHELL_PUBLIC_KEY));
        return;
      }
      const { app } = require("electron");
      await app.whenReady();
      // Disposable credential in place of Keychain. Each desktop must reopen the same key.
      const file = process.env.MISSION_HOME + "/fixture-key";
      if (!existsSync(file)) writeFileSync(file, generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
      const signer = newFixtureSupervisor("shell", createPrivateKey(readFileSync(file)));
      const send = issuer => sendServiceVerifier(process.env.TEST_SOCKET, issuer.daemonEnv.MISSION_VOICE_SHELL_PUBLIC_KEY);
      const instance = signer.newInstance();
      writeFileSync(file + ".result", JSON.stringify({ pid: process.pid, accepted: await send(signer),
        rotated: await send(newFixtureSupervisor("shell")), instance, proof: signer.proof(instance, "started") }));
      app.exit(0);
    }
    run().catch(err => { console.error(err); process.exit(1); });
  `);
  const electron = createRequire(import.meta.url)("electron") as string;
  const env = { ...process.env, MISSION_HOME: root };
  for (const name of ["MISSION_VOICE_SHELL_PUBLIC_KEY", "MISSION_VOICE_SHELL_CREDENTIAL_FD", "NODE_OPTIONS", "ELECTRON_RUN_AS_NODE"]) Reflect.deleteProperty(env, name);
  const service = fork(entry, ["service"], { execPath: electron, execArgv: [],
    env: { ...env, ELECTRON_RUN_AS_NODE: "1", MISSION_APP_EXECUTABLE: electron } });
  t.after(() => { if (service.connected) service.disconnect(); });
  const [path] = await once(service, "message");
  const other = fork(entry, ["other"], { execPath: electron, execArgv: [],
    env: { ...env, TEST_SOCKET: path, ELECTRON_RUN_AS_NODE: "1", MISSION_APP_EXECUTABLE: electron } });
  t.after(() => { if (other.connected) other.disconnect(); });
  assert.equal((await once(other, "message"))[0], false);
  const startDesktop = () => {
    execFileSync(...electronGuiCommand(electron, [entry, "--user-data-dir=" + join(root, "profile")]),
      { env: { ...env, TEST_SOCKET: path }, timeout: 35_000 });
    const result = JSON.parse(readFileSync(join(root, "fixture-key.result"), "utf8"));
    assert.equal(result.accepted, true);
    assert.equal(result.rotated, false);
    return result;
  };
  const first = startDesktop();
  const second = startDesktop();
  assert.notEqual(first.pid, second.pid);
  assert.notEqual(first.instance, second.instance);
  // Bridge the authenticated service process's pinned verifier to the in-process HTTP fixture.
  const pinned = once(service, "message");
  service.send("read");
  const original = process.env;
  process.env = { ...original, MISSION_VOICE_SHELL_PUBLIC_KEY: (await pinned)[0] };
  t.after(() => { voiceStateStore.reset(); process.env = original; });
  applyFeatureFlagIntent({ kind: "flag", id: "voice", enabled: true });
  voiceStateStore.reset();
  setVoiceConfig({ listeningMode: "push-to-talk", hotkey: "ctrl+k", backend: "fluidaudio", muted: false });
  const server = new Hono();
  registerVoiceRoutes(server);
  await checkVoiceHandoff(server, ensureToken(), crypto.randomUUID(), second.instance, second.proof);
});

for (const missing of [false, true]) test("desktop startup removes retained jobs with Headless off and reconnects a PID-less voice exit " +
  (missing ? "without the daemon plist" : "with both plists"), {
  skip: process.platform !== "darwin", timeout: 105_000,
}, async t => {
  assertElectronGuiLaunchAllowed();
  const { MacListenerSupervisor } = await import("../src/server/voice/macos-supervisor.ts");
  const { createVoiceSupervisor } = await import("../src/server/voice/supervisor-auth.ts");
  const { retirementDirectory } = await import("../src/server/voice/recovery-files.ts");
  const { generateKeyPairSync } = await import("node:crypto");
  const { readdirSync } = await import("node:fs");
  const { installService, launchd, plistPathFor, DAEMON_LABEL, FOREMAN_LABEL } = await import("../scripts/launchd-service.mjs");
  const root = tempDir("voice-startup-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, "token"), ensureToken());
  const key = generateKeyPairSync("ed25519").privateKey;
  writeFileSync(join(root, "fixture-key"), key.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
  const helper = join(root, "dist/native/probe-" + crypto.randomUUID());
  const supervisor = new MacListenerSupervisor(root, "shell", createVoiceSupervisor("shell", key), helper,
    async () => { throw new Error("lost start response"); });
  try { await assert.rejects(supervisor.start({}), /lost start response/); }
  finally { await supervisor.close(); }
  const slot = join(root, "voice/supervised/shell.json");
  const pending = retirementDirectory(root);
  const [file] = readdirSync(pending);
  const exit = JSON.parse(readFileSync(join(pending, file!), "utf8"));
  assert.equal(JSON.parse(readFileSync(slot, "utf8")).pid, undefined);
  writeFileSync(join(root, "previous-instance"), exit.instance);

  const lifetime = new AbortController();
  let denied = 0;
  const old = createServer((req, res) => {
    if (req.url === "/stop") {
      res.end();
      old.close();
      old.closeAllConnections();
      lifetime.abort();
    } else if (req.url === "/api/feature-flags") {
      res.end(JSON.stringify({ config: { enableAll: false, overrides: { "headless-mode": false } } }));
    } else res.end(JSON.stringify({ service: "mission-control", pid: process.pid }));
  });
  old.listen(0, "127.0.0.1");
  await once(old, "listening");
  t.after(() => { lifetime.abort(); old.close(); });
  const addr = old.address();
  assert.ok(addr && typeof addr === "object");
  const baseUrl = "http://127.0.0.1:" + addr.port;
  const voice = voiceStateOff();
  voice.mode = "unavailable";
  voice.model = { ...voice.model, backend: "fluidaudio", directory: root, status: "ready" };
  await serveDesktopVoice(async (req, res) => {
    if (req.url === "/events") {
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      res.write("data: " + JSON.stringify({ type: "snapshot", voice }) + "\n\n");
      return;
    }
    if (req.url === "/voice/listener/supervised") {
      let body = "";
      for await (const chunk of req) body += chunk;
      assert.deepEqual(JSON.parse(body), { instance: exit.instance, state: "exited" });
      assert.equal(req.headers[VOICE_SUPERVISOR_PROOF_HEADER], exit.proof);
      denied++;
      res.writeHead(403);
    }
    res.end("{}");
  }, desktopVoiceEndpointPath(root, addr.port), lifetime.signal);
  const ld = launchd({ run: async ([verb]) => ({ code: verb === "print" ? 113 : 0, stdout: "", stderr: "" }) });
  assert.ok((await installService({ home: root, ld, appRoot: root, executable: process.execPath, stateDir: root, env: { MISSION_PORT: String(addr.port) } })).ok);
  const entry = buildVoiceShellFixture(root, `
    import { app, systemPreferences } from "electron";
    import { createPrivateKey } from "node:crypto";
    import { readFileSync } from "node:fs";
    import { startShellVoice } from "./src/main/voice-state.ts";
    import { createVoiceSupervisor } from "./src/server/voice/supervisor-auth.ts";
    import { startDesktopBackground } from "./src/main/desktop-background.ts";
    import { ownElectronBackgroundStart } from "./src/main/daemon-policy.ts";
    import { daemonCompatibility, startDaemon } from "./src/main/daemon.ts";
    import { startForeman } from "./src/main/foreman.ts";
    import { launchd, DAEMON_LABEL, FOREMAN_LABEL } from "./scripts/launchd-service.mjs";
    import { logMain } from "./src/main/main-log.ts";
    import { holdQuitUntilDrained } from "./src/main/quit-drain.ts";
    const root = process.env.MISSION_HOME;
    const baseUrl = ${JSON.stringify(baseUrl)};
    process.on("uncaughtException", error => { logMain("fixture error " + error.stack); app.exit(1); });
    const loaded = new Set([DAEMON_LABEL, FOREMAN_LABEL]);
    const ld = launchd({ run: async ([verb, target]) => {
      const label = target.split("/").pop();
      logMain("fixture " + verb + " " + label);
      if (verb === "bootout") {
        if (label === DAEMON_LABEL) await fetch(baseUrl + "/stop");
        loaded.delete(label);
      } else if (verb !== "print") throw Error("unexpected activation " + verb);
      return { code: loaded.has(label) ? 0 : 113, stdout: "pid = 4242\\nMISSION_BACKGROUND_SERVICE => 1\\nMISSION_HOME => " + root + "\\nMISSION_PORT => " + process.env.MISSION_PORT, stderr: "" };
    } });
    app.whenReady().then(() => {
      systemPreferences.getMediaAccessStatus = () => "granted";
      const signer = createVoiceSupervisor("shell", createPrivateKey(readFileSync(root + "/fixture-key")));
      const voice = startShellVoice(${JSON.stringify(helper)}, state => globalThis.mode = state.mode, undefined, async () => signer);
      let owner, stop;
      const logPath = root + "/daemon.log";
      globalThis.start = () => {
        if (baseUrl !== "http://127.0.0.1:" + process.env.MISSION_PORT) throw Error("wrong endpoint");
        stop = startDesktopBackground({
          service: { home: root, appPath: root, env: process.env, ld }, baseUrl, compatibility: daemonCompatibility,
          choose: async () => "wait", quitting: () => false, log: logMain,
          publish: next => owner = next,
          own: fresh => {
            if (loaded.size || !fresh) throw Error("premature app ownership");
            logMain("fixture app ownership");
            return ownElectronBackgroundStart(undefined,
            () => startDaemon({ serverEntry: root + "/dist/server/probe.mjs", webDir: root, logPath,
              requireFresh: fresh, voiceVerifier: () => signer.daemonEnv.MISSION_VOICE_SHELL_PUBLIC_KEY }),
            async () => startForeman({ workerEntry: root + "/worker.cjs", cwd: root, logPath })); },
        });
      };
      holdQuitUntilDrained(app, {
        beforeQuit: () => stop?.(), owned: () => true,
        drain: async () => {
          await voice.stop();
          await owner?.stop();
          logMain("fixture shutdown complete");
        },
      });
    });
  `);
  buildHandoffDevices(root, helper);
  const shell = await launchVoiceShellFixture(root, entry, { MISSION_PORT: String(addr.port) });
  const log = () => readFileSync(join(root, "daemon.log"), "utf8");
  try {
    await t.waitFor(() => assert.match(log(), /retry pid=none .*delayMs=5000/), { timeout: 40_000 });
    assert.ok(denied > 1, "refusals: " + denied);
    assert.deepEqual(readdirSync(pending), [file]);
    for (const label of [FOREMAN_LABEL, DAEMON_LABEL]) assert.ok(existsSync(plistPathFor(root, label)));
    if (missing) rmSync(plistPathFor(root, DAEMON_LABEL));
    console.log("Daemon plist missing:", missing, "Headless off with both jobs retained. HTTP 403 on the pending exit", denied, "times.", log().match(/Voice listener retry pid=none .*delayMs=5000/)![0]);
    await shell.evaluate(() => (globalThis as unknown as { start(): void }).start());
    await t.waitFor(() => assert.equal(old.listening, false));
    await t.waitFor(() => assert.match(log(), /app daemon is healthy and Foreman started/), { timeout: 24_000 });
    assert.ok(existsSync(join(root, "foreman.pid")));
    for (const label of [FOREMAN_LABEL, DAEMON_LABEL]) assert.ok(!existsSync(plistPathFor(root, label)));
    const checks = log().split("fixture bootout " + DAEMON_LABEL).at(-1)!.split("fixture app ownership")[0]!;
    for (const label of [FOREMAN_LABEL, DAEMON_LABEL]) assert.ok(checks.includes("fixture print " + label));
    assert.doesNotMatch(log(), /fixture (bootstrap|kill|kickstart)/);
    await t.waitFor(async () => assert.equal(await shell.evaluate(() => (globalThis as unknown as { mode: string }).mode), "waiting-for-key"), { timeout: 18_000 });
    const health = await (await fetch(baseUrl + "/api/health")).json();
    assert.equal(health.pinned, true);
    assert.equal(health.exitVerified, true);
    assert.notEqual(health.pid, process.pid);
    assert.equal(health.mode, "waiting-for-key");
    const pid = JSON.parse(readFileSync(slot, "utf8")).pid;
    assert.ok(pid > 0);
    await new Promise(resolve => setTimeout(resolve, 1000));
    assert.equal(JSON.parse(readFileSync(slot, "utf8")).pid, pid);
    process.kill(pid, 0);
    assert.ok(!readdirSync(pending).includes(file!));
    console.log("Both jobs removed. App owns daemon and Foreman. Private verifier pinned, same exit verified and cleared, listener alive, waiting-for-key.");
  } catch (error) {
    if (existsSync(join(root, "daemon.log"))) console.error(log().slice(-2000));
    console.error(await fetch(baseUrl + "/api/health").then(r => r.text()).catch(() => "offline"));
    throw error;
  } finally {
    await shell.close();
  }
  assert.match(log(), /fixture shutdown complete/);
  assert.doesNotMatch(log(), /fixture error/);
});

function buildHandoffDevices(root: string, helper: string) {
  writeFileSync(join(root, "worker.cjs"), 'require("node:fs").writeFileSync("foreman.pid", String(process.pid)); process.parentPort.on("message", () => process.exit(0));');
  writeFileSync(join(root, "dist/native/input.cjs"), `
    const { hostTimeUs } = require("./state-lock.node");
    exports.register = (_, send) => { globalThis.keyEdge = down => send(down, hostTimeUs()); return true; };
    exports.unregister = () => {};
  `);
  symlinkSync("input.cjs", join(root, "dist/native/voice-hotkey.node"));
  symlinkSync(resolve("node_modules"), join(root, "node_modules"));
  buildSync({ entryPoints: ["test/fixtures/voice-takeover-daemon.ts"], platform: "node", bundle: true, packages: "external",
    format: "esm", outfile: join(root, "dist/server/probe.mjs"), logLevel: "error" });
  symlinkSync(resolve("src/server/wal-checkpoint-worker.mjs"), join(root, "dist/server/wal-checkpoint-worker.mjs"));
  execFileSync("swiftc", ["-parse-as-library", "-D", "FIXTURE_SPEECH_OUTPUT", "-module-cache-path", join(root, "modules"),
    "native/voice-listener/Sources/VoiceListener/Listener.swift", "native/voice-listener/Sources/VoiceListener/Playback.swift",
    "native/voice-listener/Tests/Fixtures/LifecycleDevices.swift", "-o", helper]);
}

test("open desktop installs twice with consent and verifies push-to-talk and playback across restart and both removals", {
  skip: process.platform !== "darwin", timeout: 200_000,
}, async t => {
  assertElectronGuiLaunchAllowed();
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const { generateKeyPairSync } = await import("node:crypto");
  const root = tempDir("voice-install-");
  t.after(() => rmSync(root, { recursive: true, force: true }));
  writeFileSync(join(root, "token"), ensureToken());
  // Disposable credential in place of Keychain, reopened by each desktop.
  writeFileSync(join(root, "fixture-key"), generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }), { mode: 0o600 });
  const reservation = createServer();
  reservation.listen(0, "127.0.0.1");
  await once(reservation, "listening");
  const address = reservation.address();
  assert.ok(address && typeof address === "object");
  await new Promise<void>(resolve => reservation.close(() => resolve()));
  const helper = join(root, "dist/native/probe-" + crypto.randomUUID());
  const entry = buildVoiceShellFixture(root, `
    import { app, systemPreferences } from "electron";
    import assert from "node:assert/strict";
    import { existsSync, readFileSync, writeFileSync } from "node:fs";
    import { createPrivateKey } from "node:crypto";
    import { setTimeout as delay } from "node:timers/promises";
    import { startShellVoice } from "./src/main/voice-state.ts";
    import { createVoiceSupervisor } from "./src/server/voice/supervisor-auth.ts";
    import { startDesktopBackground } from "./src/main/desktop-background.ts";
    import { ownElectronBackgroundStart } from "./src/main/daemon-policy.ts";
    import { daemonCompatibility, startDaemon } from "./src/main/daemon.ts";
    import { startForeman } from "./src/main/foreman.ts";
    import { launchd, DAEMON_LABEL, FOREMAN_LABEL, plistPathFor } from "./scripts/launchd-service.mjs";
    const root = process.env.MISSION_HOME;
    const baseUrl = "http://127.0.0.1:" + process.env.MISSION_PORT;
    const serverEntry = root + "/dist/server/probe.mjs";
    const logPath = root + "/daemon.log";
    const token = readFileSync(root + "/token", "utf8").trim();
    const signer = createVoiceSupervisor("shell", createPrivateKey(readFileSync(root + "/fixture-key")));
    let owner, mode, attached = false, quitting = false;
    const ld = launchd({ run: async ([verb, target]) => {
      assert.equal(verb, "print");
      const label = target.split("/").pop();
      return { code: existsSync(root + "/loaded-" + label) ? 0 : 113, stdout: "", stderr: "" };
    } });
    const post = async (path, data) => {
      const response = await fetch(baseUrl + path, { method: "POST", body: JSON.stringify(data),
        headers: { "x-harness-token": token, "content-type": "application/json" } });
      const body = await response.json();
      assert.equal(response.status, 200, JSON.stringify(body));
      return body;
    };
    const until = async (label, check) => {
      let state;
      for (let i = 0; i < 180; i++) {
        state = await fetch(baseUrl + "/api/health").then(r => r.json()).catch(() => null);
        if (state && check(state)) return state;
        await delay(100);
      }
      throw Error(label + " shell=" + mode + " attached=" + attached + " daemon=" + JSON.stringify(state));
    };
    const jobs = loaded => {
      for (const label of [DAEMON_LABEL, FOREMAN_LABEL]) {
        assert.equal(existsSync(root + "/loaded-" + label), loaded);
        assert.equal(existsSync(plistPathFor(root, label)), loaded);
      }
    };
    const exercise = async (stage, pid, serviceOwned) => {
      const ready = await until("waiting for key", s => s.pid === pid && s.pinned && s.serviceOwned === serviceOwned &&
        s.headless === serviceOwned && attached === serviceOwned &&
        s.mode === "waiting-for-key" && mode === "waiting-for-key");
      jobs(serviceOwned);
      globalThis.keyEdge(true);
      await until("key down", s => s.pid === ready.pid && s.mode === "push-to-talk");
      globalThis.keyEdge(false);
      await until("key up", s => s.pid === ready.pid && s.mode === "waiting-for-key");
      const { id } = await post("/api/voice/speech/audition", {});
      await until("playback", s => s.pid === ready.pid && s.playback.includes(id + ":started") &&
        s.playback.includes(id + ":finished") && s.mode === "waiting-for-key");
      console.log(stage, "desktop", process.pid, serviceOwned ? "service" : "app", ready.pid,
        "verified key down, release and supervised playback", id);
      return ready.pid;
    };
    app.whenReady().then(async () => {
      systemPreferences.getMediaAccessStatus = () => "granted";
      const voice = startShellVoice(${JSON.stringify(helper)}, state => mode = state.mode, undefined, async () => signer);
      const stop = startDesktopBackground({
        service: { home: root, appPath: root, env: process.env, ld }, baseUrl, compatibility: daemonCompatibility,
        choose: async () => "wait", quitting: () => quitting, log: console.log,
        publish: next => { owner = next; next.ready.then(stack => attached = !!stack?.daemon.adopted); },
        own: fresh => {
          const stack = ownElectronBackgroundStart(undefined,
            () => startDaemon({ serverEntry, webDir: root, logPath, requireFresh: fresh,
              app: { executable: process.execPath, appRoot: root },
              voiceVerifier: () => signer.daemonEnv.MISSION_VOICE_SHELL_PUBLIC_KEY }),
            async () => startForeman({ workerEntry: root + "/worker.cjs", cwd: root, logPath }));
          return { ready: stack.ready, stop: async () => {
            await stack.stop();
            // Fake launchd can start its daemon only after the app releases the port.
            if (quitting) return;
            jobs(true);
            writeFileSync(root + "/start-service", "", { flag: "wx" });
          } };
        },
      });
      const install = async (cycle, previous) => {
        assert.ok((await post("/fixture/headless/on", {})).ok);
        jobs(false);
        assert.ok((await post("/api/service/install", { consent: true })).ok);
        const next = await until("service attachment", s => attached && s.serviceOwned && s.pid !== previous);
        return exercise("install-" + cycle, next.pid, true);
      };
      const remove = async (cycle, previous) => {
        assert.ok((await post("/fixture/headless/off", {})).ok);
        const next = await until("app takeover", s => !attached && !s.serviceOwned && s.pid !== previous);
        return exercise("disable-" + cycle, next.pid, false);
      };
      try {
        const retained = Number(process.env.TEST_RETAINED_PID);
        if (!retained) {
          const first = await until("initial app", s => !s.serviceOwned);
          await exercise("initial", first.pid, false);
          await install(1, first.pid);
        } else {
          await exercise("desktop-restart", retained, true);
          const appPid = await remove(1, retained);
          const second = await install(2, appPid);
          assert.notEqual(second, retained);
          await remove(2, second);
        }
      } finally {
        quitting = true;
        stop();
        await voice.stop();
        await owner.stop();
      }
    }).then(() => app.exit(0), error => { console.error(error); app.exit(1); });
  `);
  buildHandoffDevices(root, helper);
  const electron = createRequire(import.meta.url)("electron") as string;
  const env = { ...process.env, MISSION_HOME: root, MISSION_PORT: String(address.port), TEST_VOICE_INSTALL: "1", VOICE_FIXTURE_PLAYBACK_MS: "450" };
  for (const name of ["MISSION_VOICE_SHELL_PUBLIC_KEY", "MISSION_VOICE_SHELL_CREDENTIAL_FD", "NODE_OPTIONS", "ELECTRON_RUN_AS_NODE", "MISSION_BACKGROUND_SERVICE"]) Reflect.deleteProperty(env, name);
  // Fake launchd belongs to the test worker, so the service genuinely survives
  // Electron quitting. Only the app stack's completed drain signals a start.
  const services: ReturnType<typeof fork>[] = [];
  const request = join(root, "start-service");
  const launch = setInterval(() => {
    if (!existsSync(request)) return;
    rmSync(request);
    services.push(fork(join(root, "dist/server/probe.mjs"), [], {
      execPath: electron, execArgv: [], env: { ...env, ELECTRON_RUN_AS_NODE: "1",
        MISSION_BACKGROUND_SERVICE: "1", MISSION_APP_ROOT: root, MISSION_APP_EXECUTABLE: electron },
    }));
  }, 50);
  const desktop = async (retained = 0) => {
    const { stdout } = await promisify(execFile)(...electronGuiCommand(electron, [entry, "--user-data-dir=" + join(root, "profile")]),
      { env: { ...env, TEST_RETAINED_PID: String(retained) }, timeout: 85_000, encoding: "utf8" });
    console.log(stdout);
    assert.equal(stdout.match(/verified key down, release and supervised playback/g)?.length, retained ? 4 : 2);
    const pid = stdout.match(/desktop (\d+) (?:app|service) /)?.[1];
    assert.ok(pid);
    return pid;
  };
  try {
    console.log("Isolated macOS Electron, simulated launchd, key edges, microphone and speech output");
    const first = await desktop();
    assert.equal(services.length, 1);
    const retained = services[0]!;
    assert.ok(retained.pid && retained.connected);
    const health = await (await fetch("http://127.0.0.1:" + address.port + "/api/health")).json();
    assert.equal(health.pid, retained.pid);
    assert.ok(health.serviceOwned && health.pinned);
    console.log("First desktop exited, service still answering with pinned verifier", retained.pid);
    const second = await desktop(retained.pid);
    assert.notEqual(second, first);
    assert.equal(services.length, 2);
    await t.waitFor(() => assert.ok(services.every(child => child.exitCode === 0)));
  } catch (error) {
    if (existsSync(join(root, "daemon.log"))) console.error(readFileSync(join(root, "daemon.log"), "utf8").slice(-2000));
    throw error;
  } finally {
    clearInterval(launch);
    for (const child of services) if (child.connected) child.disconnect();
  }
});
