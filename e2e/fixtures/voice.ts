import { voiceHostTimeUs } from "../../src/server/voice/host-clock.ts";
import { fixtureVoiceSupervisor } from "../../test/helpers/voice-supervisor.ts";
import type { VoiceUtterance } from "../../src/shared/voice-routing.ts";
import { createHash, randomBytes } from "node:crypto";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer as createTlsServer } from "node:https";
import { setTimeout as delay } from "node:timers/promises";
import { captionWordOffsets, VOICE_INSTANCE_HEADER } from "../../src/shared/voice-speech.ts";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { fixtureSplitAnswer } from "./voice-split-answer.ts";

import {
  VOICE_CUT_OFF_HEADER,
  VOICE_DICTATION_OPEN_HEADER,
  VOICE_DICTATION_SEQ_HEADER,
  VOICE_FLAG,
  VOICE_FOCUS_UNCONFIRMED_HEADER,
  VOICE_LISTENER_PROTOCOL_VERSION,
  VOICE_LISTENER_ID_HEADER,
  VOICE_SPEECH_OPEN_HEADER,
  type VoiceListenerDirective,
  type VoiceListenerHello,
  type VoiceState,
} from "../../src/shared/voice.ts";
import type { VoiceModelManifest } from "../../src/shared/voice-models.ts";
import { tempDir } from "../../test/temp-root.mjs";

export interface VoiceDaemon {
  home: string;
  baseURL: string;
}

/**
 * Voice fixtures (contract B of the voice plan): a stand-in listener, so a spec reaches the mode
 * `listening` on any platform with no microphone, model or macOS.
 *
 * Specs speak to the daemon as a listener would, under the daemon's own token, and never start
 * a recognizer.
 */

/** How often the stand-in sends a hello: well inside the daemon's 30 second lapse. */
const HELLO_EVERY_MS = 3000;
const listenerId = crypto.randomUUID();

/** The hello the stand-in sends: a loaded model and a granted microphone. */
export const LISTENER_HELLO: VoiceListenerHello = {
  backend: "sherpa-onnx",
  version: VOICE_LISTENER_PROTOCOL_VERSION,
  devices: [{ id: "built-in", name: "Built-in microphone", builtIn: true }],
  modelLoaded: true,
  microphone: "granted",
};

export function voiceToken(daemon: VoiceDaemon): string {
  return readFileSync(join(daemon.home, "token"), "utf8").trim();
}

/**
 * Report the desktop shortcut's current state to the daemon without a native keyboard. `keyAt`
 * dates the key event; a repeat that keeps it is the same hold or release, not a new one.
 * `callActive` is the desktop's reading that another app is using the microphone. `undelivered`
 * says the desktop could not hand the held press to the listener's private hold pipe.
 */
export async function reportVoiceHold(
  daemon: VoiceDaemon, state: VoiceState, held: boolean, keyAt = voiceHostTimeUs(), callActive = false, undelivered = false,
): Promise<void> {
  const response = await fetch(daemon.baseURL + "/voice/shell-report", {
    method: "POST", headers: { "content-type": "application/json", "x-harness-token": voiceToken(daemon) },
    body: JSON.stringify({
      registeredHotkey: state.configuredHotkey, pushToTalkSession: state.pushToTalkSession,
      capabilities: { hotkey: { available: true } }, reportedAtHostUs: Math.max(keyAt, voiceHostTimeUs()), pushToTalk: held, callActive,
      ...(held ? { pushToTalkPressedAtHostUs: keyAt } : { pushToTalkReleasedAtHostUs: keyAt }),
      ...(held && undelivered && { pushToTalkUndelivered: true }),
    }),
  });
  if (!response.ok) throw new VoiceShortcutReportError(response.status, await response.text());
  await response.body?.cancel();
}

class VoiceShortcutReportError extends Error {
  constructor(readonly status: number, readonly reply: string) {
    super(`Voice shortcut report failed: ${status} ${reply}`);
  }
}

/** The `voice` flag's refusal (`requireFeature`): the daemon takes no report until it is back on. */
function refusedWhileVoiceOff(error: unknown): boolean {
  if (!(error instanceof VoiceShortcutReportError) || error.status !== 404) return false;
  try {
    return (JSON.parse(error.reply) as { feature?: unknown }).feature === VOICE_FLAG;
  } catch {
    return false;
  }
}

export interface VoiceShortcut {
  /**
   * Press (`true`) or release the shortcut, optionally under a newer Push-to-talk session.
   * Resolves to the key event's host time, which dates a direct hold's press or release.
   * `undelivered` reports a press the desktop could not hand to the listener, as the shell does.
   */
  set(held: boolean, state?: VoiceState, undelivered?: boolean): Promise<number>;
  /** Report another app starting or stopping microphone input, keeping the key state. */
  call(active: boolean): Promise<void>;
  /** Stop reporting. The daemon reads the shortcut as unconfirmed once the last report lapses. */
  stop(): void;
}

/**
 * Be the desktop shortcut: report it released now, then repeat the latest key state inside the
 * shell report's lapse until stopped, as the desktop does, so a spec can hold a mode for longer
 * than `VOICE_SHELL_REPORT_LAPSE_MS`. Stop it in the test's teardown.
 */
export async function beVoiceShortcut(daemon: VoiceDaemon, state: VoiceState): Promise<VoiceShortcut> {
  let current = { state, held: false, keyAt: voiceHostTimeUs(), undelivered: false };
  let callActive = false;
  let stopped = false;
  const timer = setInterval(() => {
    if (stopped) return;
    const { state, held, keyAt, undelivered } = current;
    void reportVoiceHold(daemon, state, held, keyAt, callActive, undelivered).catch((error: unknown) => {
      // Two refusals are expected: a spec may switch the `voice` flag off while the shortcut
      // stands, and a report still in flight at `stop()` can meet the daemon's teardown.
      if (stopped || refusedWhileVoiceOff(error)) return;
      stopped = true;
      clearInterval(timer);
      // Left unhandled: Playwright fails the running test with it, so the cause is reported
      // rather than the mode lapse the daemon reads once the last report expires.
      throw new Error("A repeated Voice shortcut report failed", { cause: error });
    });
  }, 5000);
  const shortcut: VoiceShortcut = {
    async set(held, next = current.state, undelivered = false) {
      current = { state: next, held, keyAt: voiceHostTimeUs(), undelivered: held && undelivered };
      await reportVoiceHold(daemon, next, held, current.keyAt, callActive, current.undelivered);
      return current.keyAt;
    },
    async call(active) {
      callActive = active;
      await reportVoiceHold(daemon, current.state, current.held, current.keyAt, callActive, current.undelivered);
    },
    stop() {
      stopped = true;
      clearInterval(timer);
    },
  };
  try {
    await shortcut.set(false);
  } catch (error) {
    shortcut.stop();
    throw error;
  }
  return shortcut;
}

/** Send one hello. Resolves to the daemon's HTTP status. */
export async function sendHello(daemon: VoiceDaemon, hello: Partial<VoiceListenerHello> = {}): Promise<number> {
  const response = await fetch(`${daemon.baseURL}/voice/listener/hello`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-harness-token": voiceToken(daemon), [VOICE_LISTENER_ID_HEADER]: listenerId },
    body: JSON.stringify({ ...LISTENER_HELLO, ...hello }),
  });
  await response.body?.cancel();
  return response.status;
}

export interface Listener {
  /** Stop sending hellos. The daemon reads `unavailable` once the last one lapses. */
  stop(): void;
}

/**
 * Be a listener: send a hello now and every few seconds until stopped. A hello refused while
 * the `voice` flag is off (404) is not an error, so a spec may start this before it turns voice
 * on. Stop it in the test's teardown.
 */
export async function beListener(daemon: VoiceDaemon, hello: Partial<VoiceListenerHello> = {}): Promise<Listener> {
  let stopped = false;
  const tick = async (): Promise<void> => {
    if (stopped) return;
    try { await sendHello(daemon, hello); }
    catch { /* the daemon is stopping; the next tick, if any, tries again */ }
  };
  await tick();
  const timer = setInterval(() => void tick(), HELLO_EVERY_MS);
  return {
    stop(): void {
      stopped = true;
      clearInterval(timer);
    },
  };
}

async function postUtterance(daemon: VoiceDaemon, utterance: VoiceUtterance): Promise<Response> {
  const listener = await beListener(daemon, { backend: utterance.backend });
  try {
    const headers = { "content-type": "application/json", "x-harness-token": voiceToken(daemon), [VOICE_LISTENER_ID_HEADER]: listenerId };
    const directive = await fetch(`${daemon.baseURL}/voice/listener/directive`, { headers });
    if (!directive.ok) return directive;
    const { revision } = await directive.json() as VoiceListenerDirective;
    return await fetch(`${daemon.baseURL}/voice/utterances?revision=${encodeURIComponent(revision)}`, {
      method: "POST",
      headers,
      body: JSON.stringify(utterance),
    });
  } finally {
    listener.stop();
  }
}

/** POST as the fixture listener, such as a report of a hold it discarded. */
export function postAsListener(daemon: VoiceDaemon, path: string, body: unknown): Promise<Response> {
  return fetch(daemon.baseURL + path, { method: "POST", body: JSON.stringify(body),
    headers: { "content-type": "application/json", "x-harness-token": voiceToken(daemon), [VOICE_LISTENER_ID_HEADER]: listenerId } });
}

/**
 * Submit a short, released local hold under the grant already served to the fixture listener.
 * `keys` dates it by a press and release the shortcut reported; without it the hold is its own.
 */
export async function submitDirectHold(daemon: VoiceDaemon, grant: string, text: string, keys?: { press: number; release: number }) {
  if (!(await postDirectHold(daemon, grant, text, keys)).accepted) throw new Error("Direct hold refused");
}

/** `submitDirectHold` that resolves to the daemon's reply, for a hold a spec expects it to refuse. */
export async function postDirectHold(daemon: VoiceDaemon, grant: string, text: string,
  keys?: { press: number; release: number }): Promise<{ accepted: boolean }> {
  const capturedAt = Date.now();
  const press = keys?.press ?? voiceHostTimeUs();
  if (!keys) await delay(100);
  const release = keys?.release ?? voiceHostTimeUs();
  const response = await fetch(daemon.baseURL + "/voice/utterances?revision=" + grant + ":" + press, {
    method: "POST",
    headers: { "content-type": "application/json", "x-harness-token": voiceToken(daemon), [VOICE_LISTENER_ID_HEADER]: listenerId,
      "x-voice-capture-start-host-us": String(press), "x-voice-speech-start-host-us": String(press),
      "x-voice-local-release-us": String(release), "x-voice-capture-end-host-ms": String(Math.floor(release / 1000)) },
    body: JSON.stringify({ id: crypto.randomUUID(), text, capturedAt, backend: "fluidaudio", words: [] }),
  });
  return await response.json() as { accepted: boolean };
}

/** End detection and transcription may finish after the countdown on any card surface. */
export async function startSpeech(daemon: VoiceDaemon, backend = LISTENER_HELLO.backend) {
  const headers = { "content-type": "application/json", "x-harness-token": voiceToken(daemon), [VOICE_LISTENER_ID_HEADER]: listenerId };
  const directive = await fetch(daemon.baseURL + "/voice/listener/directive", { headers });
  const { revision } = await directive.json() as VoiceListenerDirective;
  const speechStartUs = voiceHostTimeUs();
  const capturedAt = Date.now();
  const query = "?revision=" + encodeURIComponent(revision);
  const start = await fetch(daemon.baseURL + "/voice/listener/speech" + query, {
    method: "POST", headers, body: JSON.stringify({ speechStartUs, phase: "start" }),
  });
  if (!(await start.json()).accepted) throw new Error("Listener speech onset refused");
  return {
    /** Names this phrase in a live transcript report. */
    onset: speechStartUs,
    limit: () => fetch(daemon.baseURL + "/voice/listener/speech" + query, {
      method: "POST", headers, body: JSON.stringify({ speechStartUs, phase: "capture-limit" }),
    }),
    preview: (text: string) => fetch(daemon.baseURL + "/voice/listener/speech" + query, {
      method: "POST", headers, body: JSON.stringify({ speechStartUs, phase: "preview", text }),
    }),
    finish: (text: string, id = crypto.randomUUID(), endHostMs = Math.ceil(voiceHostTimeUs() / 1000)) => fetch(daemon.baseURL + "/voice/utterances" + query, { method: "POST",
      headers: { ...headers, "x-voice-capture-start-host-us": String(speechStartUs),
        "x-voice-speech-start-host-us": String(speechStartUs), "x-voice-capture-end-host-ms": String(endHostMs) },
      body: JSON.stringify({ id, text, capturedAt, backend }) }),
  };
}

export async function startSpokenCancel(daemon: VoiceDaemon) {
  const speech = await startSpeech(daemon);
  return () => speech.finish("Cancel.");
}

const lastCapturePost = new Map<string, Promise<Response>>();

/**
 * How many times `say` posts one utterance while the daemon answers that it could not confirm
 * dictation focus. That refusal comes from the dashboards' focus probe missing its confirmation
 * window on a slow runner, not from anything a spec asked for, so it is retried.
 */
const FOCUS_UNCONFIRMED_ATTEMPTS = 3;

/** Post once, posting again while the daemon refuses only because dictation focus was unconfirmed. */
async function postUntilFocusConfirmed(daemon: VoiceDaemon, utterance: VoiceUtterance): Promise<Response> {
  for (let attempt = 1; ; attempt++) {
    const response = await postUtterance(daemon, utterance);
    if (attempt >= FOCUS_UNCONFIRMED_ATTEMPTS || response.headers.get(VOICE_FOCUS_UNCONFIRMED_HEADER) !== "1") return response;
    await response.body?.cancel();
  }
}

/**
 * Post in capture order so a cancel or pick cannot overtake the utterance it acts on. Resolves to
 * the daemon's reply, which may still refuse the utterance (`{ accepted: false }`): use
 * `sayAccepted` when the spec needs the daemon to take it.
 */
export async function say(daemon: VoiceDaemon, text: string, options: Partial<Omit<VoiceUtterance, "text">> = {}): Promise<Response> {
  const utterance = {
    id: crypto.randomUUID(), text, capturedAt: Date.now(), backend: LISTENER_HELLO.backend,
    words: text.trim().split(/\s+/).map((word, i) => ({ text: word, startMs: 100 * i, endMs: 100 * (i + 1) })),
    ...options,
  };
  const post = () => postUntilFocusConfirmed(daemon, utterance);
  const previous = lastCapturePost.get(daemon.baseURL);
  const current = previous ? previous.then(post, post) : post();
  lastCapturePost.set(daemon.baseURL, current);
  try {
    return await current;
  } finally {
    if (lastCapturePost.get(daemon.baseURL) === current) lastCapturePost.delete(daemon.baseURL);
  }
}

/**
 * `say`, then fail right here unless the daemon accepted the utterance. A refused utterance is
 * never recorded, so without this a spec fails later on a locator timeout that names no cause.
 */
export async function sayAccepted(daemon: VoiceDaemon, text: string, options: Partial<Omit<VoiceUtterance, "text">> = {}): Promise<void> {
  const response = await say(daemon, text, options);
  const reply = await response.text();
  let accepted: unknown;
  try {
    accepted = (JSON.parse(reply) as { accepted?: unknown }).accepted;
  } catch {
    accepted = undefined;
  }
  if (response.ok && accepted === true) return;
  const focus = response.headers.get(VOICE_FOCUS_UNCONFIRMED_HEADER) === "1"
    ? ` (dictation focus unconfirmed after ${FOCUS_UNCONFIRMED_ATTEMPTS} attempts)` : "";
  throw new Error(`The daemon did not accept the utterance ${JSON.stringify(text)}: HTTP ${response.status} ${reply}${focus}`);
}

// ---- a speech model a spec can download ----

const MODEL_REPOSITORY = "fixture/parakeet-e2e";
const MODEL_COMMIT = "e2e0".padEnd(40, "0");

/** How a fixture file is served: whole, with its last byte flipped, or held half-way. */
export type ModelFileBehavior = "ok" | "corrupt" | "hold";

export interface ModelServer {
  /** `MISSION_VOICE_MODEL_BASE_URL` and `MISSION_VOICE_MODEL_MANIFEST` for the daemon. */
  env: Record<string, string>;
  manifest: VoiceModelManifest;
  /** The large file, which carries the visible progress. */
  largeFile: string;
  /** A small file, the one a spec corrupts. */
  smallFile: string;
  /** Serve `file` (a manifest `path`) this way from now on. */
  serve(file: string, behavior: ModelFileBehavior): void;
  release(): void;
  /** Every file requested, as manifest paths, in order. */
  requests: string[];
  close(): Promise<void>;
}

/**
 * A stand-in for Hugging Face: three small model files, a manifest pinning them the way the real
 * one pins Parakeet, and a server the daemon is pointed at. No spec downloads the real model.
 *
 * The daemon reads both variables at launch, so start this before the daemon (as a fixture the
 * `daemonEnv` option depends on) and keep it for the test's life.
 */
export async function startModelServer(options: { tls?: { key: string; cert: string } } = {}): Promise<ModelServer> {
  const files = [
    { file: "Encoder.mlmodelc/weights/weight.bin", body: randomBytes(4 * 1024 * 1024) },
    { file: "Encoder.mlmodelc/coremldata.bin", body: randomBytes(600) },
    { file: "parakeet_vocab.json", body: randomBytes(18 * 1024) },
  ];
  const pathOf = (file: string) => `parakeet-e2e/${file}`;
  const behavior = new Map<string, ModelFileBehavior>();
  const held: Array<() => void> = [];
  const requests: string[] = [];
  const open = new Set<ServerResponse>();
  const prefix = `/${MODEL_REPOSITORY}/resolve/${MODEL_COMMIT}/`;
  const handle = (request: IncomingMessage, response: ServerResponse): void => {
    const file = (request.url ?? "").startsWith(prefix) ? request.url!.slice(prefix.length) : "";
    const entry = files.find((candidate) => candidate.file === file);
    if (!entry) {
      response.writeHead(404).end();
      return;
    }
    requests.push(pathOf(file));
    open.add(response);
    response.on("close", () => open.delete(response));
    const how = behavior.get(pathOf(file)) ?? "ok";
    if (how === "corrupt") {
      const bad = Buffer.from(entry.body);
      bad[bad.length - 1] = bad[bad.length - 1]! ^ 0xff;
      response.writeHead(200, { "content-length": bad.length }).end(bad);
      return;
    }
    response.writeHead(200, { "content-length": entry.body.length });
    if (how === "hold") {
      const half = Math.floor(entry.body.length / 2);
      response.write(entry.body.subarray(0, half));
      held.push(() => { if (!response.destroyed) response.end(entry.body.subarray(half)); });
      return;
    }
    response.end(entry.body);
  };
  // With `tls`, the stand-in is served over HTTPS with the given chain, so a spec can decide which
  // roots the daemon has to trust to reach it.
  const server = options.tls ? createTlsServer(options.tls, handle) : createServer(handle);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `${options.tls ? "https" : "http"}://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const manifest: VoiceModelManifest = {
    revision: "parakeet-e2e-fixture",
    label: "Parakeet fixture",
    sources: [{ repository: MODEL_REPOSITORY, commit: MODEL_COMMIT, license: "CC-BY-4.0", basedOn: "fixture/parakeet" }],
    files: files.map((entry) => ({
      path: pathOf(entry.file),
      url: `https://huggingface.co/${MODEL_REPOSITORY}/resolve/${MODEL_COMMIT}/${entry.file}`,
      bytes: entry.body.length,
      sha256: createHash("sha256").update(entry.body).digest("hex"),
    })),
  };
  const dir = tempDir("mission-e2e-voice-model-");
  const manifestPath = join(dir, "manifest.json");
  writeFileSync(manifestPath, JSON.stringify({ fluidaudio: manifest, "sherpa-onnx": manifest }));
  return {
    env: { MISSION_VOICE_MODEL_BASE_URL: origin, MISSION_VOICE_MODEL_MANIFEST: manifestPath },
    manifest,
    largeFile: pathOf(files[0]!.file),
    smallFile: pathOf(files[2]!.file),
    serve: (file, how) => { behavior.set(file, how); },
    release: () => { for (const finish of held.splice(0)) finish(); },
    requests,
    close: async () => {
      for (const finish of held.splice(0)) finish();
      for (const response of open) response.destroy();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

// ---- a stand-in for the two decision-model providers (Phase 4) ----

/** One request a decision provider received. */
export interface DecisionRequest {
  path: string;
  /** The bearer key it carried. A spec asserts which key reached which provider. */
  key: string | null;
  model: unknown;
}

export interface DecisionServer {
  /** `MISSION_VOICE_OPENAI_DECISIONS_URL` and `MISSION_VOICE_JEV_URL` for the daemon. */
  env: Record<string, string>;
  requests: DecisionRequest[];
  close(): Promise<void>;
}

/**
 * Answer as OpenAI Decisions (`POST /v1/decisions`) and Jev (`POST /v1/systemone`) do, in their
 * documented reply shapes, so a spec drives the decision-model rung with no real provider. A
 * split question is classified at its requested occurrence. Other questions get "not sure".
 */
export async function startDecisionServer(): Promise<DecisionServer> {
  const requests: DecisionRequest[] = [];
  const verdict = (name: string | undefined, instructions: string, input: string | undefined): { choice: string; confidence: number } => {
    const speech = input?.split("\n")
      .map(line => /^Speech for (q\d+(?:, q\d+)*): ("[\s\S]*")$/u.exec(line))
      .find(match => name && match?.[1]?.split(", ").includes(name))?.[2];
    const choice = speech && name && input ? fixtureSplitAnswer(instructions, JSON.parse(speech) as string, input, name) : "not sure";
    return { choice, confidence: choice === "not sure" ? 0.4 : 0.99 };
  };
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}") as {
        model?: unknown;
        input?: string;
        state?: string;
        questions?: { name?: string; instructions: string }[] | Record<string, { instructions: string }>;
      };
      const auth = request.headers.authorization ?? null;
      requests.push({ path: request.url ?? "", key: auth?.replace(/^Bearer /, "") ?? null, model: body.model });
      response.setHeader("content-type", "application/json");
      if (request.url === "/v1/decisions" && Array.isArray(body.questions)) {
        response.end(JSON.stringify({
          answers: body.questions.map((question) => ({ type: "choice", name: question.name ?? null, ...verdict(question.name, question.instructions, body.input), probabilities: [] })),
          model: body.model,
          usage: { input_tokens: 1, input_tokens_details: { cache_write_tokens: 0, cached_tokens: 0 }, output_tokens: 0, output_tokens_details: { reasoning_tokens: 0 }, total_tokens: 1 },
        }));
        return;
      }
      if (request.url === "/v1/systemone" && body.questions && !Array.isArray(body.questions)) {
        response.end(JSON.stringify({
          model: body.model,
          answers: Object.fromEntries(Object.entries(body.questions).map(([name, question]) =>
            [name, { type: "choice", ...verdict(name, question.instructions, body.state), probabilities: {} }])),
          usage: { input_tokens: 1, output_tokens: 1 },
        }));
        return;
      }
      response.statusCode = 404;
      response.end(JSON.stringify({ detail: "not found" }));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    env: { MISSION_VOICE_OPENAI_DECISIONS_URL: origin, MISSION_VOICE_JEV_URL: origin },
    requests,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/**
 * Voice addressing on, with routing by the opening name: the voice specs are written for that rule.
 * Prefix recovery and card fill are on by default, so this switches both off, as an operator can;
 * a spec that covers one switches it on after this (`holdToTalk`, `voice-card-fill.spec.ts`,
 * `voice-prefix-recovery.spec.ts`). `voice-default-on.spec.ts` covers the untouched defaults.
 */
export async function enableVoice(daemon: VoiceDaemon): Promise<void> {
  for (const [id, enabled] of [["voice", true], ["voice-prefix-recovery", false], ["voice-card-fill", false]] as const) {
    const response = await fetch(daemon.baseURL + "/api/feature-flags", {
      method: "PUT", headers: { "content-type": "application/json" },
      body: JSON.stringify({ kind: "flag", id, enabled }),
    });
    if (!response.ok) throw new Error(`Could not set ${id}: ${response.status}`);
  }
}

/** A supervised player that follows the same long poll as a real listener. */
export async function beSpeaker(daemon: VoiceDaemon, options: { backend?: VoiceListenerHello["backend"]; delayStart?: boolean; holdPlayback?: boolean; ignoreStop?: boolean; audio?: boolean;
  holdRecordingTimings?: boolean; noRecognizer?: boolean;
  systemVoices?: NonNullable<VoiceListenerHello["speech"]>["systemVoices"];
  /** Observe each accepted automatic start with that directive's audio, even if it is stopped before the next test poll. */
  onPlaybackStart?: (start: { id: string; audio: Uint8Array | null }) => void;
  /** Advertise `audioParts` and play multi-part jobs as the macOS listener does: in order, one held job, `part-ended` between parts. */
  audioParts?: boolean } = {}) {
  const backend = options.backend ?? LISTENER_HELLO.backend;
  const supervisor = fixtureVoiceSupervisor("dev");
  const { instance } = supervisor;
  const headers = { "content-type": "application/json", "x-harness-token": voiceToken(daemon),
    [VOICE_LISTENER_ID_HEADER]: crypto.randomUUID(), [VOICE_INSTANCE_HEADER]: instance };
  const controller = new AbortController();
  const post = (path: string, body: unknown, signal = controller.signal) => fetch(daemon.baseURL + path, { method: "POST", headers, body: JSON.stringify(body), signal });
  const accepted = async (request: Promise<Response>) => {
    const response = await request;
    await response.body?.cancel();
    return response.ok;
  };
  const supervise = (state: "started" | "exited") => accepted(fetch(daemon.baseURL + "/voice/listener/supervised", {
    method: "POST", headers: { "content-type": "application/json", "x-harness-token": voiceToken(daemon), ...supervisor.headers(state) },
    body: JSON.stringify({ instance, state }), signal: AbortSignal.timeout(5000),
  }));
  let interruption: VoiceListenerHello["interruption"];
  let activePermit: { generation: string; grant: string; part: number; startedUs: number } | undefined;
  const hello = () => accepted(post("/voice/listener/hello", { ...LISTENER_HELLO, backend: interruption ? "fluidaudio" : backend,
    ...(interruption && { configurableCapture: true, reportsSpeechOnset: true, interruption }), speech: { audio: options.audio ?? true,
    systemVoices: options.systemVoices ?? [{ id: "fixture", name: "Fixture", language: "en-US", quality: "enhanced" }],
    ...(options.audioParts && { audioParts: true }) } }, AbortSignal.any([controller.signal, AbortSignal.timeout(5000)])));
  try {
    if (!await supervise("started")) throw new Error("Fixture supervisor could not announce the listener.");
    if (!await hello()) throw new Error("Fixture listener hello was refused.");
  } catch (error) {
    controller.abort();
    await supervise("exited").catch(() => {});
    throw error;
  }
  const heartbeat = setInterval(() => void hello().catch(() => {}), HELLO_EVERY_MS);
  let openHolds = 0;
  let openSpeech = 0;
  let dictationSeq = 0;
  const read = (revision?: string) => fetch(daemon.baseURL + "/voice/listener/directive" +
    (revision ? "?revision=" + encodeURIComponent(revision) : ""), {
    headers: {
      ...headers,
      [VOICE_DICTATION_OPEN_HEADER]: String(openHolds),
      [VOICE_SPEECH_OPEN_HEADER]: String(openSpeech),
      [VOICE_DICTATION_SEQ_HEADER]: String(dictationSeq),
    },
    signal: controller.signal,
  });
  const poll = async () => {
    const response = await read();
    if (!response.ok) throw new Error("Directive status " + response.status);
    return await response.json() as VoiceListenerDirective;
  };
  let current: string | null = null;
  const endedJobs = new Set<string>();
  let playing = false;
  let capturing = false;
  /** The last WAV this player fetched for an audio directive. */
  let lastAudio: Uint8Array | null = null;
  let audioCount = 0;
  let acceptedStarts = 0;
  let recordingTimings: ((limit?: number) => Promise<void>) | undefined;
  let deferredTimings: { id: string; part: number; report: () => Promise<void> } | undefined;
  /** Every part of a multi-part job this player fetched, in order: the job, its part and its WAV. */
  const parts: Array<{ id: string; part: number; audio: Uint8Array }> = [];
  /** The multi-part job playing now, and the last of its parts that ended: a repeated directive never replays it. */
  let partOf: { id: string; part: number; last: boolean } | null = null;
  const event = async (type: "started" | "ended", outcome?: "finished" | "stopped" | "failed") => {
    if (!current) throw new Error("Fixture has no speech job.");
    const id = current;
    const response = await post("/voice/speech/jobs/" + id + "/events", {
      type, outcome, ...(type === "started" && activePermit && { playback: activePermit }),
    });
    if (response.ok) return true;
    if (type === "started" && response.status === 409) {
      const { speak } = await response.json();
      if (speak?.stop === true && speak.id === id) return false;
    }
    throw new Error("Speech report refused.");
  };
  const start = async () => {
    if (capturing) throw new Error("Playback offered before capture paused.");
    const accepted = await event("started");
    if (accepted) { playing = true; acceptedStarts++; }
    return accepted;
  };
  const end = async (outcome: "finished" | "stopped" | "failed" = "finished") => {
    playing = false;
    // A multi-part job ends with its last part; any earlier part that finished hands over to the next.
    if (outcome === "finished" && partOf && !partOf.last) {
      const response = await post("/voice/speech/jobs/" + partOf.id + "/events", { type: "part-ended", part: partOf.part });
      await response.body?.cancel();
      return;
    }
    // Record the terminal end before posting so a stale "speaking" directive arriving in `follow()`
    // while `event("ended")` is in flight cannot re-send `started` for the already-ending job.
    if (current) endedJobs.add(current);
    await event("ended", outcome);
    current = null;
    partOf = null;
  };
  async function follow() {
    let revision: string | undefined;
    while (!controller.signal.aborted) {
      const response = await read(revision);
      if (response.status === 404 || response.status === 409) {
        // With voice off or another process holding the capture lease there is no long poll.
        await response.body?.cancel();
        revision = undefined;
        await delay(100, undefined, { signal: controller.signal });
        continue;
      }
      if (!response.ok) throw new Error("Directive status " + response.status);
      const directive = await response.json() as VoiceListenerDirective;
      const wasCapturing = capturing;
      capturing = directive.capture;
      if (wasCapturing && !capturing && openHolds === 0) dictationSeq++;
      if (capturing && playing) throw new Error("Capture resumed during playback.");
      revision = directive.revision;
      const speak = directive.speak;
      if (!speak || endedJobs.has(speak.id)) continue;
      current = speak.id;
      if ("stop" in speak) {
        if (!options.ignoreStop) await end("stopped");
      } else if (playing && speak.kind === "audio" && response.headers.get("X-Mission-Caption-Timing") === "1" &&
          deferredTimings?.id === speak.id && deferredTimings.part === (speak.part ?? 1)) {
        const { report } = deferredTimings;
        deferredTimings = undefined;
        await report();
      } else if (!playing && !options.delayStart) {
        const part = speak.kind === "audio" ? speak.part : undefined;
        let reportRecording: typeof recordingTimings;
        // The directive for a part that already ended is repeated until the next part is ready.
        if (part !== undefined && partOf?.id === speak.id && part <= partOf.part) continue;
        if (speak.kind === "audio") {
          const url = new URL("/voice/speech/jobs/" + speak.id + "/audio", daemon.baseURL);
          if (!options.noRecognizer) url.searchParams.set("timings", "1");
          if (part !== undefined) url.searchParams.set("part", String(part));
          const audio = await fetch(url, { headers, signal: controller.signal });
          if (!audio.ok) continue; // Stop may have raced the audio fetch.
          lastAudio = new Uint8Array(await audio.arrayBuffer());
          const requested = audio.headers.get("X-Mission-Caption-Timing") === "1";
          deferredTimings = undefined;
          if (!options.noRecognizer && (requested || options.holdPlayback)) {
            const tag = "\nMC-SYNTH:";
            const bytes = Buffer.from(lastAudio);
            const at = bytes.lastIndexOf(tag);
            const text: string = at < 0 ? "" : JSON.parse(bytes.subarray(at + tag.length).toString()).text;
            // The recorded probe uses the native playbackWords test's measured
            // onsets. Other synthetic lines model a uniformly paced speaker.
            const report = async (words: { text: string; startMs: number }[]) => {
              if (!await accepted(post("/voice/speech/jobs/" + speak.id + "/events", { type: "timings", part: part ?? 1, words }))) {
                throw new Error("Fixture word timings refused");
              }
            };
            if (text === "Steve, check the build.") {
              reportRecording = limit => report([
                { text: "Steve.", startMs: 200 }, { text: "Check", startMs: 1043.5625 },
                { text: "the", startMs: 1330.4375 }, { text: "build", startMs: 1565.25 },
              ].slice(0, limit));
            } else if (text === "テストは成功しました") {
              // Replay both native uploads. On hosts without the models use
              // the measured reports from testPlaybackWordsUnspacedRecording.
              const path = process.env.MC_E2E_JAPANESE_WAV;
              const { initial, recovered } = path ? JSON.parse(readFileSync(path + ".json", "utf8")) : {
                initial: [{ text: "Testova,", startMs: 86.3125 }],
                recovered: [{ text: "テスト", startMs: 86.3125 }, { text: "は", startMs: 480 },
                  { text: "成功", startMs: 765.25 }, { text: "しま", startMs: 1280 }, { text: "した", startMs: 1600 }],
              };
              const first = await post("/voice/speech/jobs/" + speak.id + "/events",
                { type: "timings", part: part ?? 1, includeReference: true, words: initial });
              const ack = await first.json();
              if (!first.ok || ack.matchedWords !== 0 || ack.reference?.join("") !== text) {
                throw new Error("Expected the synthesis reference after the first Japanese decode");
              }
              if (process.env.MC_E2E_EVIDENCE) console.log("Japanese timing recovery", { native: !!path, initial, ack, recovered });
              await report(recovered);
            } else if (text === "Build passed - deploy next.") {
              // The recognizer supplies only spoken words, without a slot for punctuation.
              await report(["Build", "passed", "deploy", "next"].map((text, i) => ({ text, startMs: i * 600 })));
            } else {
              const offsets = captionWordOffsets(text);
              const send = () => report(offsets.map((offset, i) => ({ text: text.slice(offset, offsets[i + 1]).trim(),
                startMs: i * speak.durationMs / offsets.length })));
              if (requested) await send();
              else deferredTimings = { id: speak.id, part: part ?? 1, report: send };
            }
            if (!requested && reportRecording) {
              deferredTimings = { id: speak.id, part: part ?? 1, report: reportRecording };
              reportRecording = undefined;
            }
          }
          audioCount++;
          if (part !== undefined) {
            parts.push({ id: speak.id, part, audio: lastAudio });
            partOf = { id: speak.id, part, last: speak.last === true };
          }
        }
        const call = directive.conversation;
        activePermit = call?.overlap && { generation: call.generation, grant: call.overlap.grant,
          part: call.overlap.part, startedUs: voiceHostTimeUs() };
        if (await start()) {
          options.onPlaybackStart?.({ id: speak.id, audio: speak.kind === "audio" ? lastAudio : null });
          if (options.holdRecordingTimings) recordingTimings = reportRecording;
          else await reportRecording?.();
          if (!options.holdPlayback) await end();
        }
      }
    }
  }
  /** Finish a turn. `cutOff` marks it as the phrase the listener ended because a reply took the speaker. */
  const pendingTurn = (grant: string, startUs: number, onsetUs: number, capturedAt: number) => {
    const id = crypto.randomUUID();
    return async (text: string, { endUs = voiceHostTimeUs(), cutOff = false } = {}) => {
      const response = await fetch(daemon.baseURL + "/voice/utterances?revision=" + grant, { method: "POST",
        headers: { ...headers, "x-voice-capture-start-host-us": String(startUs),
          "x-voice-speech-start-host-us": String(onsetUs), "x-voice-capture-end-host-ms": String(Math.floor(endUs / 1000)),
          ...(cutOff && { [VOICE_CUT_OFF_HEADER]: "1" }) },
        body: JSON.stringify({ id, text, capturedAt, backend: interruption ? "fluidaudio" : backend }) });
      return (await response.json()).accepted;
    };
  };
  let failure: unknown;
  const following = follow().catch(error => { if (!controller.signal.aborted) failure = error; });
  return {
    poll, start, end, get playing() { return playing; }, get capturing() { return capturing; },
    async qualify(inputDevice = "built-in", method = "near-end-v1") {
      interruption = { method, inputDevice, route: crypto.randomUUID() };
      if (!await hello()) throw new Error("Qualification hello refused");
    },
    async interrupt() {
      if (!playing || !current || !activePermit) throw new Error("No playing permit");
      const permit = activePermit;
      const onsetUs = voiceHostTimeUs();
      const capturedAt = Date.now();
      await delay(125);
      const stoppedUs = voiceHostTimeUs();
      playing = false;
      const result = await post("/voice/speech/jobs/" + current + "/events",
        { type: "ended", outcome: "stopped", interruption: { ...permit, onsetUs, stoppedUs } });
      if (!result.ok) throw new Error("Terminal refused");
      current = null;
      return pendingTurn(permit.grant, Math.max(permit.startedUs, onsetUs - 160_000), onsetUs, capturedAt);
    },
    async beginAutomatic() {
      const { captureRevision } = await poll();
      if (!captureRevision) throw new Error("No automatic grant");
      const onset = voiceHostTimeUs();
      const response = await post("/voice/listener/speech?revision=" + captureRevision, { phase: "start", speechStartUs: onset });
      if (!(await response.json()).accepted) throw new Error("Automatic onset refused");
      return pendingTurn(captureRevision, onset, onset, Date.now());
    },
    /** Report how many Always-on phrases have begun and not been posted, as the native listener does. */
    async reportSpeech(open: number) {
      openSpeech = open;
      const response = await fetch(daemon.baseURL + "/voice/listener/dictation", { method: "POST",
        headers: { ...headers, [VOICE_SPEECH_OPEN_HEADER]: String(openSpeech) }, body: JSON.stringify({ open: openHolds, seq: ++dictationSeq }) });
      if (!(await response.json()).accepted) throw new Error("Speech report refused");
    },
    async sendRecordingTimings(limit?: number) {
      if (!recordingTimings) throw new Error("No held recording timings");
      await recordingTimings(limit);
    },
    get lastAudio() { return lastAudio; }, get audioCount() { return audioCount; }, get acceptedStarts() { return acceptedStarts; },
    get parts() { return parts; },
    async beginHold() {
      const { revision, capture } = await poll();
      if (!capture) throw new Error("Listener was not granted capture");
      openHolds++;
      dictationSeq++;
      const query = "?revision=" + encodeURIComponent(revision);
      const speechStartUs = voiceHostTimeUs();
      const capturedAt = Date.now();
      const speech = (phase: string, text?: string) => post("/voice/listener/speech" + query, { phase, speechStartUs, text });
      if (!(await (await speech("start")).json()).accepted) {
        openHolds = Math.max(0, openHolds - 1);
        dictationSeq++;
        throw new Error("Listener onset refused");
      }
      let finished = false;
      return {
        preview: (text: string) => speech("preview", text),
        finish: async (text: string, release: number) => {
          try {
            const response = await fetch(daemon.baseURL + "/voice/utterances" + query, { method: "POST",
              headers: { ...headers, "x-voice-capture-start-host-us": String(speechStartUs),
                "x-voice-speech-start-host-us": String(speechStartUs), "x-voice-capture-end-host-ms": String(Math.floor(release / 1000)) },
              body: JSON.stringify({ id: crypto.randomUUID(), text, capturedAt, backend }) });
            return (await response.json()).accepted;
          } finally {
            if (!finished) {
              finished = true;
              openHolds = Math.max(0, openHolds - 1);
              const seq = ++dictationSeq;
              const response = await fetch(daemon.baseURL + "/voice/listener/dictation", { method: "POST",
                headers: { ...headers, [VOICE_SPEECH_OPEN_HEADER]: String(openSpeech) },
                body: JSON.stringify({ open: openHolds, seq }), signal: controller.signal }).catch(() => null);
              await response?.body?.cancel();
            }
          }
        },
      };
    },
    async say(text: string) {
      const { revision } = await poll();
      return post("/voice/utterances?revision=" + encodeURIComponent(revision), {
        id: crypto.randomUUID(), text, backend, capturedAt: Date.now(),
      });
    },
    async exit() {
      clearInterval(heartbeat);
      controller.abort();
      await following;
      playing = false;
      if (!await supervise("exited")) throw new Error("Fixture supervisor could not confirm exit.");
      if (failure) throw failure;
    },
  };
}

/** Post a capture observation under the fixture listener's current grant. */
export async function transcriptSample(daemon: VoiceDaemon, sample: import("../../src/shared/voice.ts").TranscriptSample | { phase: "closed" }, revision?: string) {
  const headers = { "content-type": "application/json", "x-harness-token": voiceToken(daemon), [VOICE_LISTENER_ID_HEADER]: listenerId };
  revision ??= (await listenerDirective(daemon)).revision;
  const response = await fetch(daemon.baseURL + "/voice/listener/transcript?revision=" + encodeURIComponent(revision), {
    method: "POST", headers, body: JSON.stringify(sample),
  });
  return (await response.json()).accepted;
}

/** Read the directive the fixture listener is served now, as a listener's poll without a revision does. */
export async function listenerDirective(daemon: VoiceDaemon): Promise<VoiceListenerDirective> {
  const headers = { "x-harness-token": voiceToken(daemon), [VOICE_LISTENER_ID_HEADER]: listenerId };
  const response = await fetch(daemon.baseURL + "/voice/listener/directive", { headers });
  if (!response.ok) throw new Error(`The listener directive answered ${response.status}`);
  return await response.json() as VoiceListenerDirective;
}
