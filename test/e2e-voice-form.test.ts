import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { setImmediate } from "node:timers/promises";
import test, { type TestContext } from "node:test";
import { VOICE_HELLO_INTERVAL_MS, VOICE_HELLO_LAPSE_MS } from "../src/shared/voice.ts";
import { app, applyFeatureFlagIntent, home, voiceStateStore } from "./helpers/voice-http.ts";
import { activityListener } from "../e2e/fixtures/voice-form.ts";
import { deferred } from "./helpers/deferred.ts";

const daemon = { home, baseURL: "http://localhost" };

test("the form listener keeps its capture across multiple leases and stops renewing on page close", async t => {
  voiceStateStore.reset();
  applyFeatureFlagIntent({ kind: "flag", id: "voice-form-fill", enabled: true });
  t.mock.timers.enable({ apis: ["setInterval"] });
  t.mock.method(globalThis, "fetch", (url: string, init: RequestInit) => app.request(url, init));
  let elapsed = 0;
  t.mock.method(performance, "now", () => elapsed);
  const page = new EventEmitter();
  await using listener = await activityListener(daemon, page);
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

async function scriptedRenewal(t: TestContext, renew: () => Promise<void>) {
  t.mock.timers.enable({ apis: ["setInterval"] });
  let hellos = 0;
  t.mock.method(globalThis, "fetch", async (url: string) => {
    if (url.endsWith("/listener/hello") && ++hellos > 1) await renew();
    if (url.endsWith("/listener/directive")) return Response.json({ revision: "rev", formCapture: { stream: "stream" } });
    return Response.json({ accepted: true });
  });
  const listener = await activityListener(daemon, new EventEmitter());
  return { listener, hellos: () => hellos };
}

test("a failed renewal stops the heartbeat and fails the owning test at disposal", async t => {
  const { listener, hellos } = await scriptedRenewal(t, async () => { throw new Error("renewal refused"); });
  t.mock.timers.tick(VOICE_HELLO_INTERVAL_MS);
  await setImmediate();
  t.mock.timers.tick(VOICE_HELLO_INTERVAL_MS);
  assert.equal(hellos(), 2);
  await assert.rejects(listener[Symbol.asyncDispose](), /renewal refused/);
});

test("renewals never overlap and disposal drains a pending hello", async t => {
  const pending = deferred();
  const { listener, hellos } = await scriptedRenewal(t, () => pending.promise);
  t.mock.timers.tick(2 * VOICE_HELLO_INTERVAL_MS);
  assert.equal(hellos(), 2);
  let disposed = false;
  const done = listener[Symbol.asyncDispose]().then(() => { disposed = true; });
  await setImmediate();
  assert.equal(disposed, false);
  pending.resolve();
  await done;
  t.mock.timers.tick(VOICE_HELLO_INTERVAL_MS);
  assert.equal(hellos(), 2);
});
