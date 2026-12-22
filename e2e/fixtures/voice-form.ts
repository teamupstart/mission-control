import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, type Page } from "@playwright/test";
import { VOICE_HELLO_INTERVAL_MS, type VoiceFormCheck, type VoiceListenerDirective } from "../../src/shared/voice.ts";
import { voiceHostTimeUs } from "../../src/server/voice/host-clock.ts";
import { LISTENER_HELLO, type VoiceDaemon, voiceToken } from "./voice.ts";

export function formTurns(daemon: VoiceDaemon) {
  const path = join(daemon.home, "form-turns.jsonl");
  return existsSync(path) ? readFileSync(path, "utf8").trim().split("\n").map(line => JSON.parse(line)) : [];
}

export function releaseTurn(daemon: VoiceDaemon) {
  writeFileSync(join(daemon.home, "form-release"), "");
}

export function offered(page: Page) {
  return page.waitForResponse(response => response.url().endsWith("/api/voice/open-cards") &&
    response.ok() && response.request().postDataJSON().formTargets?.includes("dispatch"));
}

export async function activityListener(
  daemon: VoiceDaemon,
  keepAliveFor?: { once(event: "close", listener: () => void): void },
) {
  const headers = { "content-type": "application/json", "x-harness-token": voiceToken(daemon),
    "x-voice-listener-id": crypto.randomUUID(), "x-voice-form-capture": "1" };
  const post = async (route: string, body: unknown, extra = {}) => {
    const result = await fetch(daemon.baseURL + "/voice/" + route, {
      method: "POST", headers: { ...headers, ...extra }, body: JSON.stringify(body),
    });
    expect(result.ok, route).toBe(true);
    return result;
  };
  const hello = async () => {
    const result = await post("listener/hello", LISTENER_HELLO);
    await result.body?.cancel();
  };
  await hello();
  const response = await fetch(daemon.baseURL + "/voice/listener/directive", { headers });
  const { revision, formCapture } = await response.json();
  const query = "?revision=" + encodeURIComponent(revision);
  let onsetUs = voiceHostTimeUs();
  let capturedAt = Date.now();
  let sequence = 0;
  const activity = async (phase: "start" | "pause" | "words", text?: string) => {
    const result = await post("listener/form-activity" + query, {
      stream: formCapture.stream, sequence: ++sequence, onsetUs, atUs: sequence === 1 ? onsetUs : voiceHostTimeUs(), phase, text,
    });
    expect((await result.json()).accepted, phase).toBe(true);
  };
  await activity("start");
  // Form activity does not renew the lease. Keep the same owner and capability
  // across reloads, with at most one hello outstanding. Observe failures now
  // and keep the rejected promise so disposal fails the test that owns it.
  let inFlight: Promise<void> | undefined;
  const timer = keepAliveFor && setInterval(() => {
    if (inFlight) return;
    inFlight = hello().then(() => { inFlight = undefined; });
    void inFlight.catch(() => clearInterval(timer));
  }, VOICE_HELLO_INTERVAL_MS);
  keepAliveFor?.once("close", () => clearInterval(timer));
  return {
    async [Symbol.asyncDispose]() {
      clearInterval(timer);
      await inFlight;
    },
    activity,
    async check() {
      const response = await fetch(daemon.baseURL + "/voice/listener/directive", { headers });
      const directive: VoiceListenerDirective = await response.json();
      return directive.formCapture?.check;
    },
    async acknowledge(check: VoiceFormCheck) {
      await expect.poll(() => voiceHostTimeUs()).toBeGreaterThanOrEqual(check.deadlineUs);
      const response = await post("listener/form-coverage", { stream: formCapture.stream, ...check,
        coverage: { fromUs: check.openedUs, throughUs: voiceHostTimeUs() } });
      return (await response.json()).accepted;
    },
    async nextCapture(startedAtUs = voiceHostTimeUs()) {
      onsetUs = startedAtUs;
      capturedAt = Date.now();
      sequence = 0;
      await activity("start");
    },
    // Follow a roster revision or opt-out without replacing the authenticated listener.
    async phrase(text: string) {
      const directive = await fetch(daemon.baseURL + "/voice/listener/directive", { headers });
      const { revision } = await directive.json();
      const result = await post("utterances?revision=" + encodeURIComponent(revision), {
        id: crypto.randomUUID(), capturedAt: Date.now(), text, backend: LISTENER_HELLO.backend,
      });
      expect((await result.json()).accepted, text).toBe(true);
    },
    async final(text: string) {
      const result = await post("utterances" + query, { id: crypto.randomUUID(), capturedAt, text, backend: LISTENER_HELLO.backend },
        { "x-voice-capture-start-host-us": String(onsetUs), "x-voice-capture-end-host-ms": String(Math.ceil(voiceHostTimeUs() / 1000)),
          "x-voice-speech-start-host-us": String(onsetUs), "x-voice-form-onset-us": String(onsetUs) });
      expect((await result.json()).accepted).toBe(true);
    },
  };
}
