import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { setImmediate } from "node:timers/promises";
import test from "node:test";
import { VOICE_HELLO_INTERVAL_MS, VOICE_HELLO_LAPSE_MS } from "../src/shared/voice.ts";
import { app, applyFeatureFlagIntent, home, voiceStateStore } from "./helpers/voice-http.ts";
import { activityListener } from "../e2e/fixtures/voice-form.ts";

test("the form listener keeps its capture across multiple leases and stops renewing on page close", async t => {
  voiceStateStore.reset();
  applyFeatureFlagIntent({ kind: "flag", id: "voice-form-fill", enabled: true });
  let elapsed = 0;
  t.mock.method(performance, "now", () => elapsed);
  t.mock.timers.enable({ apis: ["setInterval"] });
  t.mock.method(globalThis, "fetch", (url: string, init: RequestInit) => app.request(url, init));
  const page = new EventEmitter();
  const listener = await activityListener({ home, baseURL: "http://localhost" }, page);
  const owner = voiceStateStore.formCaptureOwner();
  assert.ok(owner);
  const advanceLease = async () => {
    for (let i = 0; i < VOICE_HELLO_LAPSE_MS; i += VOICE_HELLO_INTERVAL_MS) {
      elapsed += VOICE_HELLO_INTERVAL_MS;
      t.mock.timers.tick(VOICE_HELLO_INTERVAL_MS);
      await setImmediate();
    }
  };
  await advanceLease();
  await advanceLease();
  await listener.nextCapture();
  assert.equal(voiceStateStore.formCaptureOwner(), owner);
  page.emit("close");
  await advanceLease();
  assert.equal(voiceStateStore.formCaptureOwner(), undefined);
});
