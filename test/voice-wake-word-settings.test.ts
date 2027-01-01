import assert from "node:assert/strict";
import { afterEach, beforeEach, test } from "node:test";
import { APP_CONFIG_ENTRIES } from "../src/shared/app-config-entries.ts";
import { VOICE_WAKE_WORD_FLAG } from "../src/shared/voice-wake-word.ts";
import { VoiceConfigSchema } from "../src/shared/voice.ts";
import { app, applyFeatureFlagIntent, voiceStateStore } from "./helpers/voice-http.ts";
import { put } from "./helpers/voice-question.ts";

// Both ways to save the wake word settings: the dashboard's config route and `mission_settings`.
const { getVoiceConfig, setVoiceConfig } = await import("../src/server/voice/config.ts");
const { specializedSettings } = await import("../src/server/session-settings-specialized.ts");
const { dispatchSetting } = await import("../src/server/settings-dispatcher.ts");
const { mergeSettingPayload, captureSettingsConfig } = await import("../src/server/settings-backups/config-registry.ts");

const flag = (enabled: boolean) => assert.ok(applyFeatureFlagIntent({ kind: "flag", id: VOICE_WAKE_WORD_FLAG, enabled }).ok);
const descriptors = specializedSettings({ away: () => assert.fail("not an away setting") });
const ask = (request: Parameters<typeof dispatchSetting>[0]) => dispatchSetting(request, descriptors, () => null);
const set = (key: string, value: string | boolean) => ask({ operation: "set", key, value });

beforeEach(() => {
  flag(true);
  setVoiceConfig({ wakeWord: "Houston", wakeWordRequired: false, separatorWord: "bagel" });
});
afterEach(() => {
  setVoiceConfig({ wakeWord: "Houston", wakeWordRequired: false, separatorWord: "bagel" });
  flag(false);
});

test("the word and its switch start at Houston and off, and save through both paths", async () => {
  const defaults = VoiceConfigSchema.parse({});
  assert.deepEqual([defaults.wakeWord, defaults.wakeWordRequired], ["Houston", false]);
  const saved = await put("/api/voice/config", { wakeWord: " Jupiter ", wakeWordRequired: true });
  assert.equal(saved.status, 200);
  assert.deepEqual([getVoiceConfig().wakeWord, getVoiceConfig().wakeWordRequired], ["Jupiter", true]);
  assert.equal(voiceStateStore.wakeWordGate("finished"), "Jupiter");
  assert.deepEqual(set("voice.wakeWord", "Saturn").ok, true);
  assert.deepEqual(set("voice.wakeWordRequired", false).ok, true);
  assert.deepEqual([getVoiceConfig().wakeWord, getVoiceConfig().wakeWordRequired], ["Saturn", false]);
  const read = ask({ operation: "get", key: "voice.wakeWord" });
  assert.ok(read.ok && read.operation === "get" && read.value === "Saturn");
});

const REFUSED = [
  ["the separator word", { wakeWord: "Baygel" }, /same as the separator word “bagel”/u],
  ["an agent's name", { wakeWord: "Steeve" }, /same as the agent name “Steve”/u],
  ["a name kept for practice", { wakeWord: "Nova" }, /same as the agent name “Nova”/u],
] as const;
for (const [what, patch, sentence] of REFUSED) {
  test(`a wake word that sounds like ${what} is refused with one sentence on both paths`, async () => {
    const response = await put("/api/voice/config", patch);
    assert.equal(response.status, 409);
    const { error } = await response.json() as { error: string };
    assert.match(error, sentence);
    const result = set("voice.wakeWord", patch.wakeWord);
    assert.ok(!result.ok && result.error === "invalid_value");
    assert.equal(result.hint, error);
    assert.equal(getVoiceConfig().wakeWord, "Houston");
  });
}

test("a word that could never work is an invalid value on both paths", async () => {
  for (const wakeWord of ["cancel", "Dispatch", "two words", "", "um", "Houston's"]) {
    assert.equal((await put("/api/voice/config", { wakeWord })).status, 400, wakeWord);
    assert.equal(set("voice.wakeWord", wakeWord).ok, false, wakeWord);
  }
  assert.equal(getVoiceConfig().wakeWord, "Houston");
});

test("with a clash already stored, only turning the switch on is refused, and unrelated saves work", async () => {
  // As a restored backup or an agent named later would leave it.
  setVoiceConfig({ wakeWord: "Steve" });
  assert.equal((await put("/api/voice/config", { wakeWordRequired: true })).status, 409);
  assert.equal(set("voice.wakeWordRequired", true).ok, false);
  assert.equal(getVoiceConfig().wakeWordRequired, false);

  setVoiceConfig({ wakeWordRequired: true });
  assert.equal(voiceStateStore.wakeWordGate("finished"), "Steve", "the gate still works");
  assert.equal((await put("/api/voice/config", { endOfSpeechMs: 1500 })).status, 200);
  assert.equal((await put("/api/voice/config", { separatorWord: "pineapple" })).status, 200);
  assert.equal(set("voice.endOfSpeechMs", 2000 as never).ok, true);
  assert.equal((await put("/api/voice/config", { wakeWordRequired: false })).status, 200);
});

test("the separator word may not sound like the wake word while it is required", async () => {
  assert.equal((await put("/api/voice/config", { separatorWord: "Hewston" })).status, 200);
  setVoiceConfig({ separatorWord: "bagel", wakeWordRequired: true });
  const response = await put("/api/voice/config", { separatorWord: "Hewston" });
  assert.equal(response.status, 409);
  assert.match((await response.json() as { error: string }).error, /same as the wake word “Houston”/u);
  assert.equal(set("voice.separatorWord", "Hewston").ok, false);
  assert.equal(getVoiceConfig().separatorWord, "bagel");
});

test("with the flag off neither setting can be saved, the stored word is kept and nothing needs it", async () => {
  setVoiceConfig({ wakeWord: "Jupiter", wakeWordRequired: true });
  flag(false);
  assert.equal(voiceStateStore.wakeWordGate("finished"), undefined);
  assert.equal((await put("/api/voice/config", { wakeWord: "Saturn" })).status, 404);
  assert.equal((await put("/api/voice/config", { wakeWordRequired: false })).status, 404);
  const hidden = set("voice.wakeWord", "Saturn");
  assert.ok(!hidden.ok && hidden.error === "unknown_key");
  // The separator word goes back to today's rules.
  assert.equal((await put("/api/voice/config", { separatorWord: "Jupiter" })).status, 200);
  flag(true);
  assert.deepEqual([getVoiceConfig().wakeWord, getVoiceConfig().wakeWordRequired], ["Jupiter", true]);
});

test("a stored config from an older build, or with a word this build cannot read, falls back to Houston", () => {
  const { wakeWord: _word, wakeWordRequired: _required, ...older } = getVoiceConfig();
  const upgraded = VoiceConfigSchema.parse(older);
  assert.deepEqual([upgraded.wakeWord, upgraded.wakeWordRequired], ["Houston", false]);
  for (const wakeWord of ["cancel", 7, null, "two words"]) {
    const read = VoiceConfigSchema.parse({ ...older, separatorWord: "pineapple", wakeWord, wakeWordRequired: true });
    assert.deepEqual([read.wakeWord, read.wakeWordRequired, read.separatorWord], ["Houston", true, "pineapple"], String(wakeWord));
  }
});

test("a settings backup carries both settings", () => {
  setVoiceConfig({ wakeWord: "Jupiter", wakeWordRequired: true });
  const entry = APP_CONFIG_ENTRIES.voice;
  const { payload } = captureSettingsConfig().find(({ domain }) => domain === entry.backupDomain)!;
  assert.partialDeepStrictEqual(payload, { wakeWord: "Jupiter", wakeWordRequired: true });
  const current = { ...getVoiceConfig(), wakeWord: "Saturn", wakeWordRequired: false };
  assert.partialDeepStrictEqual(mergeSettingPayload(entry, current, payload), { wakeWord: "Jupiter", wakeWordRequired: true });
});

test("the config response is what the dashboard and another reader both see", async () => {
  await put("/api/voice/config", { wakeWord: "Jupiter" });
  const read = await (await app.request("/api/voice/config", { headers: { host: "localhost" } })).json() as { config: { wakeWord: string } };
  assert.equal(read.config.wakeWord, "Jupiter");
});
