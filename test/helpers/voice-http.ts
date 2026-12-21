import assert from "node:assert/strict";
import { after, afterEach, before, beforeEach } from "node:test";
import { randomUUID } from "node:crypto";
import { rmSync } from "node:fs";
import { join } from "node:path";
import type { SdkSupervisor } from "../../src/server/sdk/supervisor.ts";
import type { HeardEntry, VoiceCard } from "../../src/shared/voice-routing.ts";
import type { SpokenName } from "../../src/shared/voice-names.ts";

import { ensureNativeStateLockAddon } from "./native-state-lock.ts";
import type { VoiceDecisionResult, VoiceQuestion } from "../../src/shared/voice-decide.ts";
import { tempDir } from "../temp-root.mjs";

before(() => ensureNativeStateLockAddon());

const home = tempDir("mission-voice-routing-");
process.env.MISSION_HOME = home;
const { buildApp } = await import("../../src/server/routes.ts");
const { Registry } = await import("../../src/server/registry.ts");
const { ReportManager } = await import("../../src/server/reports.ts");
const { ReviewManager } = await import("../../src/server/reviews.ts");
const { TaskManager } = await import("./task-manager-fixture.ts");
const { QueueManager } = await import("../../src/server/queue.ts");
const { PendingTurnManager } = await import("../../src/server/pending-turns.ts");
const { voiceStateStore, wireVoiceStateEvents } = await import("../../src/server/voice/state.ts");
const { VOICE_LISTENER_PROTOCOL_VERSION } = await import("../../src/shared/voice.ts");
const { applyFeatureFlagIntent } = await import("../../src/server/feature-flags/index.ts");
const { ensureToken } = await import("../../src/server/auth.ts");
const { closeDb } = await import("../../src/server/db.ts");
const token = ensureToken();
const registry = new Registry();
const interrupts: string[] = [];
const sdk = {
  interrupt: async (id: string) => { interrupts.push(id); return "idle"; },
  sendWhenIdle: async () => null,
} as unknown as SdkSupervisor;
const pending = new PendingTurnManager(registry, sdk, { idleSettleMs: 60_000, now: () => Date.now() });
/**
 * The announcer this harness's review and report owners were constructed with. It forwards to
 * whatever a test installs in `inboxAnnouncer.current` (none by default), so a spoken-replies
 * test can wire its own speech store without constructing a second set of owners.
 */
const inboxAnnouncer: { current: import("../../src/server/voice/inbox-port.ts").InboxAnnouncements | null } = { current: null };
const forwardingAnnouncer = {
  questionFiled: (...args: Parameters<import("../../src/server/voice/inbox-port.ts").InboxAnnouncements["questionFiled"]>) =>
    inboxAnnouncer.current?.questionFiled(...args),
  reportPosted: (...args: Parameters<import("../../src/server/voice/inbox-port.ts").InboxAnnouncements["reportPosted"]>) =>
    inboxAnnouncer.current?.reportPosted(...args),
};
const reviews = new ReviewManager(registry, { announcements: forwardingAnnouncer });
export const model = { decide: (questions: readonly VoiceQuestion[]): VoiceDecisionResult =>
  ({ rung: "none", answers: questions.map(() => ({ choice: null, confidence: 0 })), detail: "scripted" }) };
const { ReplyManager } = await import("../../src/server/voice-replies.ts");
/** The Replies owner (`voice-inbox-replies`), inert until a test turns that flag on. */
export const replies = new ReplyManager(registry, { speech: () => voiceStateStore.speech,
  speakerUnavailable: voiceId => voiceStateStore.speakerUnavailable(voiceId, undefined, true) });
export const reports = new ReportManager(registry, { announcements: forwardingAnnouncer, replies });
const app = buildApp({ registry, reports, replies, pendingTurns: pending, sdkSessions: sdk, reviews,
  tasks: new TaskManager(registry), queues: new QueueManager(registry), voiceDecider: { ask: async questions => model.decide(questions) } });
// Stand in for the live DOM response from browser streams used by the routing tests.
registry.subscribe(event => {
  if (event.type !== "voice_dictation_probe") return;
  const cards = registry.voiceRouter!.openCards;
  const report = cards.current;
  cards.acknowledgeDictation(event.windowId, event.sequence, report?.windowId === event.windowId ? report.dictationTarget : undefined);
});
const cards: VoiceCard[] = [];
registry.subscribe((event) => { if (event.type === "voice_card") cards.push(event.card); });
const stop = wireVoiceStateEvents((state) => registry.emitVoiceState(state));
export const listenerId = randomUUID();
// Without `auth` this is the dashboard's own fetch, which the browser marks same-origin.
const post = (path: string, body: unknown = {}, auth?: string) => app.request(path, { method: "POST",
  headers: { host: "localhost", "content-type": "application/json",
    ...(auth ? { "x-harness-token": auth, "x-voice-listener-id": listenerId } : { "sec-fetch-site": "same-origin" }) },
  body: JSON.stringify(body) });
const capture = (text: string, id = String(randomUUID())) => ({ id, text, backend: "fluidaudio", capturedAt: Date.now() });
export const utterancePath = (revision = voiceStateStore.directive().revision) => "/voice/utterances?revision=" + encodeURIComponent(revision);
const say = (text: string, id?: string) => post(utterancePath(), capture(text, id), token);
const readHeard = async () => (await (await app.request("/api/voice/heard", { headers: { host: "localhost" } })).json() as { entries: HeardEntry[] }).entries;
const act = (id: string, action: string, body?: unknown) => post(`/api/voice/cards/${id}/${action}`, body);
const name = (name: string): SpokenName => ({ key: "task:" + name, name, kind: "session", taskId: name,
  sessionId: "sdk:" + name, role: "", colorId: null, agent: "claude", state: "running" });
const roster = ["Steve", "Will", "Bill"].map(name);
for (const target of roster) registry.registerSdkSession({ id: target.sessionId!, agent: "claude", name: target.name, cwd: home, agentSessionId: target.key });
voiceStateStore.useRoster(() => roster);
pending.start();
const queued = (agent: string) => registry.getSession("sdk:" + agent)!.pendingTurns.map((row) => row.text);

beforeEach(async () => {
  voiceStateStore.reset();
  rmSync(join(home, "voice/capture-grants"), { recursive: true, force: true });
  applyFeatureFlagIntent({ kind: "flag", id: "voice", enabled: true });
  // These routing tests are written for the opening-name rule. Prefix recovery and card fill are
  // on by default, so the harness switches both off, as an operator can; a test that covers one
  // switches it on itself.
  applyFeatureFlagIntent({ kind: "flag", id: "voice-prefix-recovery", enabled: false });
  applyFeatureFlagIntent({ kind: "flag", id: "voice-card-fill", enabled: false });
  await app.request("/api/voice/config", { method: "PUT", headers: { host: "localhost", "content-type": "application/json" },
    body: JSON.stringify({ listeningMode: "always-on", muted: false, cancelWindow: { enabled: true, seconds: 1 } }) });
  const hello = await post("/voice/listener/hello", { backend: "fluidaudio", version: VOICE_LISTENER_PROTOCOL_VERSION,
    devices: [], microphone: "granted", modelLoaded: true }, token);
  assert.equal(hello.status, 200);
  cards.length = 0;
});
afterEach(() => {
  registry.voiceRouter!.reset();
  for (const session of registry.snapshot().sessions) {
    for (const turn of session.pendingTurns.toReversed()) pending.recall(session.id, turn.id, turn.revision);
  }
});
after(() => { stop(); pending.stop(); reports.stop(); replies.stop(); closeDb(); rmSync(home, { recursive: true, force: true }); });

export { inboxAnnouncer };
export { act, app, applyFeatureFlagIntent, capture, cards, home, interrupts, name, pending, post, queued, readHeard, registry, reviews, roster, say, sdk, token, voiceStateStore };
