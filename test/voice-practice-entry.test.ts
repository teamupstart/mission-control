import assert from "node:assert/strict";
import test from "node:test";
import { voiceStateOff, type VoiceState } from "../src/shared/voice.ts";
import { practiceRequirement } from "../src/web/lib/voice-practice-entry.ts";

const ready: VoiceState = {
  ...voiceStateOff(), mode: "listening", listenerMicrophone: "granted",
  model: { ...voiceStateOff().model, backend: "fluidaudio", revision: "installed", status: "ready" },
};
const waiting: VoiceState = { ...ready, listenerMicrophone: undefined, mode: "unavailable", reasons: ["listener"] };

test("practice waits for a flag snapshot and a real model reading before diagnosing setup", () => {
  for (const requirement of [
    practiceRequirement(null, ready),
    practiceRequirement(true, null),
    practiceRequirement(true, voiceStateOff()),
    practiceRequirement(true, { ...waiting, model: voiceStateOff().model }),
  ]) {
    assert.equal(requirement?.title, "Checking Voice");
    assert.match(requirement.detail, /Waiting for .*speech model and listener status/);
  }
  for (const state of [ready, null]) {
    const disabled = practiceRequirement(false, state);
    assert.equal(disabled?.title, "Voice addressing is off");
    assert.match(disabled.detail, /Settings > Setup > Voice to turn on Voice addressing/);
  }
});

test("practice distinguishes a missing, failed or unsupported speech model from work in progress", () => {
  const model = (patch: Partial<VoiceState["model"]>) => practiceRequirement(true, {
    ...waiting, model: { ...ready.model, ...patch },
  });
  assert.match(model({ status: "missing" })!.title, /Download/);
  assert.match(model({ status: "missing", revision: null })!.title, /No speech model/);
  assert.match(model({ status: "failed", error: "Checksum mismatch." })!.detail, /Checksum mismatch.*Retry/);
  for (const [status, title] of [
    ["downloading", "Downloading the speech model"],
    ["verifying", "Verifying the speech model"],
  ] as const) {
    const progress = model({ status });
    assert.equal(progress?.title, title);
    assert.match(progress.detail, /follow progress in Voice setup.*updates automatically/);
  }
  assert.match(model({ backend: "sherpa-onnx" })!.detail, /recordings only.*Apple silicon/);
  const loading = practiceRequirement(true, { ...waiting, reasons: ["model"] });
  assert.equal(loading?.title, "Waiting for the listener to load the speech model");
  assert.match(loading.detail, /verified.*restart the desktop app/);
});

test("a granted capture listener takes precedence over an unavailable shell capability when the daemon is listening", () => {
  for (const reason of ["denied", "unknown", null]) {
    const capabilities = { microphone: { available: false, reason } };
    assert.equal(practiceRequirement(true, { ...ready, capabilities }), null);
    const fallback = practiceRequirement(true, { ...waiting, capabilities });
    assert.equal(fallback?.title, reason === "denied" ? "Microphone access is denied" : "Checking microphone access");
  }
  assert.equal(practiceRequirement(true, { ...ready, mode: "unavailable", reasons: ["microphone"] })?.title, "Microphone access is blocked");
});

test("a live desktop microphone denial explains System Settings alongside any listener prerequisite", () => {
  const blocked: VoiceState = {
    ...waiting, reasons: ["microphone"], capabilities: { microphone: { available: false, reason: "denied" } },
  };
  for (const listenerMicrophone of ["granted", "not-determined", "restricted", "denied", "unknown"] as const) {
    const requirement = practiceRequirement(true, { ...blocked, listenerMicrophone });
    assert.equal(requirement?.title, "Microphone access is denied");
    assert.match(requirement.detail, /desktop app.*System Settings.*Microphone/);
    if (listenerMicrophone === "restricted") assert.match(requirement.detail, /administrator/);
    if (listenerMicrophone === "not-determined") assert.match(requirement.detail, /Ask macOS/);
    if (listenerMicrophone === "granted") assert.doesNotMatch(requirement.detail, /Ask macOS|administrator/);
  }
});

test("a daemon microphone block keeps practice gated and uses the reported permission for recovery", () => {
  const blocked: VoiceState = { ...waiting, reasons: ["microphone"] };
  for (const [permission, title, action] of [
    ["not-determined", "Allow microphone access", /Ask macOS/],
    ["restricted", "Microphone access is restricted", /administrator/],
    ["denied", "Microphone access is denied", /System Settings/],
  ] as const) {
    for (const state of [
      { ...blocked, listenerMicrophone: permission },
      { ...blocked, capabilities: { microphone: { available: false, reason: permission } } },
    ]) {
      const requirement = practiceRequirement(true, state);
      assert.equal(requirement?.title, title);
      assert.match(requirement.detail, action);
    }
  }
  const unspecified = practiceRequirement(true, { ...blocked, reasons: ["listener", "microphone"] });
  assert.equal(unspecified?.title, "Microphone access is blocked");
  assert.match(unspecified.detail, /Check again/);
});

test("practice explains listener, permission and shortcut failures and keeps microphone uncertainty distinct", () => {
  const listener = practiceRequirement(true, waiting);
  assert.equal(listener?.title, "Waiting for the voice listener");
  assert.ok(!listener.showListeningModeCheck);
  assert.match(listener.detail, /Open the Mission Control desktop app.*browser alone/);
  assert.match(practiceRequirement(true, { ...waiting, capabilities: {
    listener: { available: false, reason: "Incompatible listener." },
  } })!.detail, /Incompatible listener/);
  assert.match(practiceRequirement(true, { ...ready, listenerMicrophone: "not-determined" })!.detail, /Ask macOS/);
  assert.match(practiceRequirement(true, { ...waiting, capabilities: {
    microphone: { available: false, reason: "restricted" },
  } })!.detail, /policy/);
  const unknown = practiceRequirement(true, { ...ready, listenerMicrophone: "unknown" });
  assert.equal(unknown?.title, "Checking microphone access");
  assert.match(unknown.detail, /Check again under Microphone access in Voice setup/);
  const shortcut = practiceRequirement(true, { ...waiting, reasons: ["shortcut"] });
  assert.equal(shortcut?.title, "Push-to-talk needs a shortcut");
  assert.equal(shortcut.showListeningModeCheck, true);
  assert.match(shortcut.detail, /confirm your Push-to-talk hotkey or switch to Always-on/);
});

test("muting, a call, waiting for a key and missing optional speech output do not block a configured tour", () => {
  for (const mode of ["listening", "muted", "auto-muted", "waiting-for-key", "push-to-talk"] as const) {
    assert.equal(practiceRequirement(true, { ...ready, mode }), null);
  }
});
