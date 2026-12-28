import assert from "node:assert/strict";
import type { Hono } from "hono";
import { VOICE_LISTENER_PROTOCOL_VERSION } from "../../src/shared/voice.ts";
import { VOICE_INSTANCE_HEADER } from "../../src/shared/voice-speech.ts";
import { VOICE_SUPERVISOR_PROOF_HEADER } from "../../src/server/voice/supervisor-auth.ts";
import { voiceStateStore as store } from "../../src/server/voice/state.ts";

/** A simulated audio helper uses the fresh desktop's signed launch. Exercise real route gates. */
export async function checkVoiceHandoff(server: Hono, token: string, listener: string, instance: string, proof: string) {
  const request = (path: string, body?: unknown) => server.request(path, {
    method: body === undefined ? "GET" : "POST",
    headers: { host: "localhost", "content-type": "application/json", "x-harness-token": token,
      "x-voice-listener-id": listener, [VOICE_INSTANCE_HEADER]: instance,
      ...(path === "/voice/listener/supervised" && { [VOICE_SUPERVISOR_PROOF_HEADER]: proof }) },
    body: JSON.stringify(body),
  });
  assert.equal((await request("/voice/listener/supervised", { instance, state: "started" })).status, 200);
  assert.equal((await request("/voice/listener/hello", { version: VOICE_LISTENER_PROTOCOL_VERSION, backend: "fluidaudio",
    devices: [], modelLoaded: true, microphone: "granted", speech: { audio: true, systemVoices: [
      { id: "sample", name: "Sample", language: "en", quality: "default" },
    ] } })).status, 200);
  const { configuredHotkey, pushToTalkSession } = store.state();
  const key = async (pressed: boolean, initial = false) => {
    const at = store.hostNowUs();
    assert.equal((await request("/voice/shell-report", { registeredHotkey: configuredHotkey, pushToTalkSession,
      capabilities: { hotkey: { available: true } }, pushToTalk: pressed, reportedAtHostUs: at,
      ...(!initial && (pressed ? { pushToTalkPressedAtHostUs: at } : { pushToTalkReleasedAtHostUs: at })),
    })).status, 200);
  };
  const poll = async () => (await request("/voice/listener/directive")).json();
  await key(false, true);
  assert.equal(store.state().mode, "waiting-for-key");
  assert.equal((await poll()).capture, false);
  await key(true);
  assert.equal((await poll()).capture, true);
  await key(false);
  assert.equal(store.state().mode, "waiting-for-key");
  assert.equal((await poll()).capture, false);
  // The simulated listener captured silence. Settle this release before requesting speech.
  assert.equal((await request("/voice/listener/dictation", { open: 0, seq: 1 })).status, 200);
  assert.equal(store.pendingReleaseOpen(), false);
  const audition = await request("/api/voice/speech/audition", {});
  assert.equal(audition.status, 200, await audition.clone().text());
  const { id } = await audition.json();
  const directive = await poll();
  const next = directive.speak ? directive : await (await request("/voice/listener/directive?revision=" + directive.revision)).json();
  assert.equal(next.speak?.id, id);
  const events = "/voice/speech/jobs/" + id + "/events";
  assert.equal((await request(events, { type: "started" })).status, 200);
  assert.equal((await poll()).capture, false);
  assert.equal((await request(events, { type: "ended", outcome: "finished" })).status, 200);
  assert.equal(store.state().mode, "waiting-for-key");
}
