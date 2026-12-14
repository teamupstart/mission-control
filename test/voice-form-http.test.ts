import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { VOICE_FORM_ONSET_HEADER } from "../src/shared/voice.ts";
import { app, applyFeatureFlagIntent, listenerId, post, registry, say, token, voiceStateStore } from "./helpers/voice-http.ts";

test("POST /api/voice/forms refuses a foreign origin with 403, allows one trusted take, then returns 409 on replay", { timeout: 10_000 }, async t => {
  assert.ok(applyFeatureFlagIntent({ kind: "flag", id: "voice-form-fill", enabled: true }).ok);
  const windowId = randomUUID();
  const cards = registry.voiceRouter!.openCards;
  const report = { windowId, focused: true, cards: [], formTargets: ["dispatch"] };
  t.after(cards.connect(windowId, true));
  assert.ok(cards.report(report));
  const reference = new Promise<string>(resolve => {
    t.after(registry.subscribe(event => {
      if (event.type === "voice_confirm_focus" && event.windowId === windowId) {
        cards.report(report, { confirmed: event.sequence });
      }
      if (event.type === "voice_form_request" && event.windowId === windowId) resolve(event.reference);
    }));
  });

  assert.deepEqual(await (await say("Dispatch")).json(), { accepted: true });
  const take = { kind: "take", windowId, reference: await reference };
  // Keep the loopback Host and valid JSON so only the route's Origin check rejects this take.
  const forbidden = await app.request("/api/voice/forms", {
    method: "POST",
    headers: { host: "localhost", "content-type": "application/json", origin: "http://untrusted.example" },
    body: JSON.stringify(take),
  });
  assert.equal(forbidden.status, 403);
  assert.deepEqual(await forbidden.json(), { error: "forbidden" });

  const first = await post("/api/voice/forms", take);
  assert.equal(first.status, 200);
  assert.partialDeepStrictEqual(await first.json(), { kind: "open", formId: "dispatch" });

  const replay = await post("/api/voice/forms", take);
  assert.equal(replay.status, 409);
  assert.deepEqual(await replay.json(), { error: "Expired form request." });
});

test("a retired form claim blocks editor previews under either onset but leaves new speech alone", async t => {
  assert.ok(applyFeatureFlagIntent({ kind: "flag", id: "voice-form-fill", enabled: true }).ok);
  const router = registry.voiceRouter!;
  const owner = router.formOwner!;
  const windowId = randomUUID();
  t.after(router.openCards.connect(windowId, true));
  assert.ok(router.openCards.report({ windowId, focused: true, formTargets: ["dispatch"], cards: [] }));
  const revision = voiceStateStore.directive().revision;
  const onsetUs = voiceStateStore.hostNowUs() - 40_000;
  const id = voiceStateStore.formCaptureId(listenerId, revision, onsetUs);
  assert.ok(owner.receive({ id, onsetUs, atUs: onsetUs, sequence: 1, text: "Dispatch", phase: "words",
    capability: "activity", held: false, releaseVerified: false, speech: "speaking", replacement: false }));
  owner.dispose();
  assert.ok(owner.claimed(id));

  const frames: string[] = [];
  t.after(registry.subscribe(event => { if (event.type === "voice_dictation") frames.push(event.text); }));
  t.mock.method(router, "resolveDictation", async () => ({ windowId, target: randomUUID() }));
  const path = "/voice/listener/speech?revision=" + encodeURIComponent(revision);
  async function preview(speechStartUs: number, activityStartUs: number) {
    await post(path, { phase: "start", speechStartUs }, token);
    const response = await app.request(path, { method: "POST", headers: {
      host: "localhost", "content-type": "application/json", "x-harness-token": token,
      "x-voice-listener-id": listenerId, [VOICE_FORM_ONSET_HEADER]: String(activityStartUs),
    }, body: JSON.stringify({ phase: "preview", speechStartUs, text: "ordinary words" }) });
    return response.json();
  }
  assert.deepEqual(await preview(onsetUs + 32_000, onsetUs), { accepted: false });
  assert.deepEqual(await preview(onsetUs, onsetUs - 32_000), { accepted: false });
  assert.deepEqual(frames, []);
  assert.deepEqual(await preview(onsetUs + 38_000, onsetUs + 6_000), { accepted: true });
  assert.deepEqual(frames, ["ordinary words"]);
});
