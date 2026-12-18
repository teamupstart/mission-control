import { fork, type ChildProcess } from "node:child_process";
import { once, EventEmitter } from "node:events";
import { spokenWords } from "@shared/voice-announcements.ts";
import {
  VOICE_SPEECH_PREPARE_LIMIT_MS, synthesisTimeoutMs, type VoiceSpeechVoice,
} from "@shared/voice-speech.ts";
import { resolveOwnedRuntime } from "../../shared/owned-runtime.mjs";
import { currentOwnedRuntime } from "../owned-runtime.ts";
import { speechHelperPath } from "../config.ts";
import type { SpeechRequest, SpeechReply } from "../../voice-speaker/protocol.ts";
import type { VoiceSynthesizer } from "./speech.ts";

export { synthesisTimeoutMs };

type Audio = Awaited<ReturnType<VoiceSynthesizer["synthesize"]>>;
type SynthesisPart = { index: number; count: number };
type SynthesisFailureReason = "timeout" | "helper-exit" | "error" | "invalid-response";

function startHelper(directory: string) {
  const runtime = resolveOwnedRuntime(currentOwnedRuntime());
  return fork(speechHelperPath(), [directory], {
    execPath: runtime.command, env: runtime.env, execArgv: [], serialization: "advanced",
    stdio: ["ignore", "ignore", "ignore", "ipc"],
  });
}

export class NeuralSynthesizer implements VoiceSynthesizer {
  private helper?: ReturnType<NeuralSynthesizer["launch"]>;
  private idle?: NodeJS.Timeout;
  private lifetime = new AbortController();
  private serial = 0;
  private readonly cache = new Map<string, Audio>();

  constructor(
    private readonly directory: () => string | null,
    private readonly start: (directory: string) => ChildProcess = startHelper,
    private readonly now: () => number = () => performance.now(),
  ) {}

  private logFailure(info: {
    voice: string;
    part?: SynthesisPart;
    attempt: number;
    reason: SynthesisFailureReason;
    willRetry: boolean;
    elapsedMs: number;
    timeoutMs: number;
    text: string;
    speed: number;
  }) {
    const partIndex = info.part?.index ?? 1;
    const partCount = info.part?.count ?? 1;
    // Only counts, timings and identifiers: never log the spoken words or raw error prose.
    console.warn(
      `[voice] speech-synthesizer failed voice=${info.voice} part=${partIndex}/${partCount} ` +
      `attempt=${info.attempt} reason=${info.reason} retrying=${info.willRetry ? "yes" : "no"} ` +
      `elapsedMs=${Math.max(0, Math.round(info.elapsedMs))} timeoutMs=${info.timeoutMs} ` +
      `textChars=${info.text.length} words=${spokenWords(info.text)} speed=${info.speed}`,
    );
  }

  private launch(directory: string) {
    const child = this.start(directory);
    const closed = new AbortController();
    const replies = new EventEmitter();
    const close = () => {
      if (this.helper?.child === child) this.helper = undefined;
      closed.abort(new Error("Speech helper exited"));
    };
    child.once("exit", close);
    child.once("error", close);
    child.on("message", (msg: { id: number }) => replies.emit(String(msg.id), msg));
    return { child, closed, replies, usedForSynthesis: false };
  }

  private keepAlive() {
    clearTimeout(this.idle);
    this.idle = setTimeout(() => {
      this.helper?.child.kill("SIGKILL");
      this.helper = undefined;
    }, 10 * 60_000);
    this.idle.unref();
  }

  private async request(message: SpeechRequest, caller?: AbortSignal, part?: SynthesisPart): Promise<SpeechReply> {
    const directory = this.directory();
    if (!directory) throw new Error("No verified speech model");
    const timeoutMs = message.type === "synthesize" ? synthesisTimeoutMs(message.text) : VOICE_SPEECH_PREPARE_LIMIT_MS;
    const deadline = AbortSignal.timeout(timeoutMs);
    const lifetime = this.lifetime.signal;
    const signal = AbortSignal.any(caller ? [deadline, lifetime, caller] : [deadline, lifetime]);
    for (let attempt = 0; ; attempt++) {
      signal.throwIfAborted();
      this.keepAlive();
      const attemptStartedAt = this.now();
      const helper = this.helper ??= this.launch(directory);
      if (message.type === "synthesize") helper.usedForSynthesis = true;
      const id = ++this.serial;
      const stop = AbortSignal.any([signal, helper.closed.signal]);
      const response = once(helper.replies, String(id), { signal: stop });
      // Native synthesis is synchronous in the child. Retire it during abort dispatch,
      // before a replacement audition can send work to the same blocked process.
      const retire = () => {
        if (this.helper !== helper) return;
        // Once a question joins, its deadline owns the remaining model load.
        if (message.type === "warm" && helper.usedForSynthesis) return;
        this.helper = undefined;
        helper.child.kill("SIGKILL");
      };
      signal.addEventListener("abort", retire, { once: true });
      try {
        helper.child.send({ ...message, id }, error => { if (error) helper.child.kill("SIGKILL"); });
        const [reply] = await response as [SpeechReply];
        signal.throwIfAborted();
        if ("failed" in reply) throw new Error("Speech synthesis failed");
        this.keepAlive();
        return reply;
      } catch (error) {
        const elapsedMs = this.now() - attemptStartedAt;
        if (deadline.aborted && !lifetime.aborted && !caller?.aborted) {
          if (message.type === "synthesize") {
            this.logFailure({
              voice: message.voice, part, attempt: attempt + 1, reason: "timeout",
              willRetry: false, elapsedMs, timeoutMs, text: message.text, speed: message.speed,
            });
          }
          signal.throwIfAborted();
        }
        signal.throwIfAborted();
        const helperExited = helper.closed.signal.aborted;
        const willRetry = !attempt && helperExited;
        if (message.type === "synthesize") {
          this.logFailure({
            voice: message.voice, part, attempt: attempt + 1,
            reason: helperExited ? "helper-exit" : "error",
            willRetry, elapsedMs, timeoutMs, text: message.text, speed: message.speed,
          });
        }
        if (!willRetry) throw error;
      } finally {
        signal.removeEventListener("abort", retire);
      }
    }
  }

  warm(): void {
    if (this.helper) this.keepAlive();
    else void this.request({ type: "warm" }).catch(() => { /* An actual request can start a fresh helper. */ });
  }

  async synthesize(
    text: string,
    voice: VoiceSpeechVoice,
    { signal, speed = 1, part }: { signal?: AbortSignal; speed?: number; part?: SynthesisPart } = {},
  ): Promise<Audio> {
    signal?.throwIfAborted();
    if (voice.engine !== "neural" || !this.directory()) throw new Error("No verified neural voice");
    const key = JSON.stringify([text, voice.id, speed]);
    let audio = this.cache.get(key);
    if (audio) {
      this.cache.delete(key);
      if (this.helper) this.keepAlive();
    } else {
      const startedAt = this.now();
      const reply = await this.request({ type: "synthesize", text, voice: voice.id, speed }, signal, part);
      if (!("wav" in reply) || !(reply.wav instanceof Uint8Array) || !Number.isFinite(reply.durationMs) || reply.durationMs <= 0) {
        this.logFailure({
          voice: voice.id, part, attempt: 1, reason: "invalid-response", willRetry: false,
          elapsedMs: this.now() - startedAt, timeoutMs: synthesisTimeoutMs(text), text, speed,
        });
        throw new Error("Invalid synthesis response");
      }
      audio = { wav: new Uint8Array(reply.wav), durationMs: reply.durationMs };
    }
    this.cache.set(key, audio);
    if (this.cache.size > 32) this.cache.delete(this.cache.keys().next().value!);
    return audio;
  }

  stop(): void {
    clearTimeout(this.idle);
    this.lifetime.abort();
    this.lifetime = new AbortController();
    this.helper?.child.kill("SIGKILL");
    this.helper = undefined;
    this.cache.clear();
  }
}
