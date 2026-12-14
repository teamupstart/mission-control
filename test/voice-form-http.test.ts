import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { app, applyFeatureFlagIntent, post, registry, say } from "./helpers/voice-http.ts";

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
