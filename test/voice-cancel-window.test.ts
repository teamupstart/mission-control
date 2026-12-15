import assert from "node:assert/strict";
import { createElement } from "react";
import test from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { FEATURE_FLAGS_DEFAULTS } from "../src/shared/feature-flags.ts";
import type { ReviewItem } from "../src/shared/types.ts";
import { VOICE_CONFIG_DEFAULTS, type VoiceConfig } from "../src/shared/voice.ts";
import type { VoiceAnswer } from "../src/shared/voice-answers.ts";
import type { SpokenName } from "../src/shared/voice-names.ts";
import type { VoiceCard, VoiceUtterance } from "../src/shared/voice-routing.ts";
import type { VoiceQuestions } from "../src/server/voice/questions.ts";
import { VoiceRouter } from "../src/server/voice/router.ts";
import { VoiceSettingsPanel } from "../src/web/components/VoiceSettingsPanel.tsx";
import { FeatureFlagsContext } from "../src/web/useFeatureFlag.ts";
import type { VoiceConfigState } from "../src/web/useVoiceConfig.ts";

function renderVoicePanel(config: VoiceConfig | null): string {
  const state = {
    config,
    error: null,
    update: async () => true,
    confirmedDecisionProvider: undefined,
    pendingDecisionProvider: undefined,
    keyReportVersion: "",
    observeProvider: () => true,
    clock: { observe: () => {} },
  } as unknown as VoiceConfigState;
  return renderToStaticMarkup(
    createElement(
      FeatureFlagsContext.Provider,
      { value: FEATURE_FLAGS_DEFAULTS },
      createElement(VoiceSettingsPanel, { state, voice: null, onNavigate: () => {} }),
    ),
  );
}

function cancelWindowOptions(html: string): { value: string; label: string; selected: boolean }[] {
  const select = html.match(/<select[^>]*aria-label="Cancel window"[^>]*>([\s\S]*?)<\/select>/)?.[1];
  assert.ok(select, "Cancel window select should render");
  return Array.from(select.matchAll(/<option value="([^"]+)"([^>]*)>([^<]+)<\/option>/g), (m) => ({
    value: m[1]!,
    label: m[3]!,
    selected: m[2]!.includes("selected"),
  }));
}

test("VoiceSettingsPanel lists 0.5 s and 1 s with existing choices, default 4 s, Off, and custom stored values", () => {
  const defaults = cancelWindowOptions(renderVoicePanel(VOICE_CONFIG_DEFAULTS));
  assert.deepEqual(
    defaults.map((o) => [o.value, o.label]),
    [
      ["0.5", "0.5 s"],
      ["1", "1 s"],
      ["2", "2 s"],
      ["3", "3 s"],
      ["4", "4 s"],
      ["5", "5 s"],
      ["6", "6 s"],
      ["8", "8 s"],
      ["10", "10 s"],
      ["15", "15 s"],
      ["20", "20 s"],
      ["30", "30 s"],
      ["off", "Off"],
    ],
  );
  assert.deepEqual(defaults.filter((o) => o.selected).map((o) => o.value), ["4"]);

  const half = cancelWindowOptions(renderVoicePanel({ ...VOICE_CONFIG_DEFAULTS, cancelWindow: { enabled: true, seconds: 0.5 } }));
  assert.deepEqual(half.filter((o) => o.selected).map((o) => o.value), ["0.5"]);

  const one = cancelWindowOptions(renderVoicePanel({ ...VOICE_CONFIG_DEFAULTS, cancelWindow: { enabled: true, seconds: 1 } }));
  assert.deepEqual(one.filter((o) => o.selected).map((o) => o.value), ["1"]);

  const off = cancelWindowOptions(renderVoicePanel({ ...VOICE_CONFIG_DEFAULTS, cancelWindow: { enabled: false, seconds: 0.5 } }));
  assert.deepEqual(off.filter((o) => o.selected).map((o) => o.value), ["off"]);

  const custom = cancelWindowOptions(renderVoicePanel({ ...VOICE_CONFIG_DEFAULTS, cancelWindow: { enabled: true, seconds: 1.5 } }));
  assert.deepEqual(custom.filter((o) => o.selected).map((o) => o.value), ["1.5"]);
  assert.equal(custom.findIndex((o) => o.value === "1.5"), 2, "custom 1.5 s sorts between 1 s and 2 s");
});

const steve: SpokenName = {
  key: "task:steve",
  name: "Steve",
  kind: "session",
  sessionId: "steve",
  taskId: "steve",
  role: "",
  colorId: null,
  agent: "codex",
  state: "running",
};

function makeQuestion(id = "q-1"): ReviewItem {
  return {
    id,
    sessionId: steve.sessionId!,
    kind: "input",
    title: "Which database?",
    body: "",
    status: "pending",
    response: null,
    createdAt: 1,
    resolvedAt: null,
    decisions: [{
      id: "d-1",
      question: "Which database?",
      options: [
        { id: "sqlite", label: "SQLite", recommended: false },
        { id: "postgres", label: "Postgres", recommended: true },
      ],
      multiSelect: false,
      allowOther: true,
    }],
  };
}

function routerHarness(
  t: test.TestContext,
  initialWindow: VoiceConfig["cancelWindow"],
) {
  const startWall = 1_700_000_000_000;
  let elapsedMs = 0;
  t.mock.timers.enable({ apis: ["Date", "setTimeout"], now: startWall });
  t.mock.method(performance, "now", () => elapsedMs);
  const tick = async (ms: number) => {
    elapsedMs += ms;
    t.mock.timers.tick(ms);
    await Promise.resolve();
    await Promise.resolve();
  };
  let windowConfig = { ...initialWindow };
  const cards = new Map<string, VoiceCard>();
  const delivered: { name: string; text: string }[] = [];
  const pendingQuestions: ReviewItem[] = [];
  const publishedAnswers = new Map<string, VoiceAnswer | null>();
  const resolvedAnswers: VoiceAnswer[] = [];
  const questions: VoiceQuestions = {
    pending: () => pendingQuestions,
    forSession: (sessionId) => pendingQuestions.filter((q) => q.sessionId === sessionId),
    resolve: async (answer) => {
      resolvedAnswers.push(answer);
      const index = pendingQuestions.findIndex((q) => q.id === answer.reviewId);
      if (index >= 0) pendingQuestions.splice(index, 1);
      return true;
    },
    publish: (reviewId, answer) => { publishedAnswers.set(reviewId, answer); },
    removeCompanion: () => {},
    open: () => {},
    confirmFocus: () => {},
  };
  const hostNowUs = () => 10_000_000 + elapsedMs * 1000;
  const router = new VoiceRouter(
    () => ({ backend: "fluidaudio", mode: "listening", roster: [steve] }),
    () => windowConfig,
    {
      deliver: async (target, text) => {
        delivered.push({ name: target.name, text });
        return "sent";
      },
    },
    (card) => { cards.set(card.id, card); },
    undefined,
    hostNowUs,
    questions,
  );
  t.after(() => router.reset());
  let seq = 0;
  const say = (text: string, id = `u-${++seq}`, extra: Partial<VoiceUtterance> = {}) => {
    const atUs = hostNowUs();
    return router.accept(
      { id, text, capturedAt: Date.now(), backend: "fluidaudio", words: [], ...extra },
      { startHostUs: atUs, speechStartHostUs: atUs },
    );
  };
  const setWindow = (next: VoiceConfig["cancelWindow"]) => { windowConfig = { ...next }; };
  return { router, cards, delivered, pendingQuestions, publishedAnswers, resolvedAnswers, say, tick, setWindow, hostNowUs };
}

test("0.5-second cancel window holds voice messages for 500 ms and honors cancel before expiry", async (t) => {
  const { router, cards, delivered, say, tick } = routerHarness(t, { enabled: true, seconds: 0.5 });

  await say("Steve, check the build", "msg-deliver");
  const pending = cards.get("msg-deliver");
  assert.equal(pending?.state, "pending");
  assert.equal(pending?.windowMs, 500);

  await tick(499);
  assert.deepEqual(delivered, [], "must not deliver before 500 ms");
  assert.equal(cards.get("msg-deliver")?.state, "pending");

  await tick(1);
  assert.deepEqual(delivered, [{ name: "Steve", text: "check the build" }]);
  assert.equal(cards.get("msg-deliver")?.state, "sent");

  // Spoken cancel inside the 500 ms window stops delivery.
  await say("Steve, abort via speech", "msg-cancel-speech");
  await tick(400);
  await say("cancel", "cancel-speech");
  assert.equal(cards.get("msg-cancel-speech")?.state, "cancelled");
  await tick(200);
  assert.equal(delivered.length, 1);

  // Explicit button cancel inside 500 ms stops delivery.
  await say("Steve, abort via click", "msg-cancel-click");
  await tick(450);
  assert.equal(router.cancel("msg-cancel-click"), true);
  assert.equal(cards.get("msg-cancel-click")?.state, "cancelled");
  await tick(200);
  assert.equal(delivered.length, 1);

  // Spoken cancel at 500 ms is too late.
  await say("Steve, late cancel", "msg-late");
  await tick(500);
  assert.equal(delivered.length, 2);
  await say("cancel", "cancel-late");
  assert.equal(cards.get("msg-late")?.state, "sent");
});

test("1-second cancel window retains 1000 ms timing and cancels past 500 ms", async (t) => {
  const { cards, delivered, say, tick } = routerHarness(t, { enabled: true, seconds: 1 });

  await say("Steve, hold full second", "msg-1s-deliver");
  assert.equal(cards.get("msg-1s-deliver")?.windowMs, 1000);
  await tick(500);
  assert.deepEqual(delivered, [], "1 s window must stay pending at 500 ms");
  await tick(499);
  assert.deepEqual(delivered, [], "1 s window must stay pending at 999 ms");
  await tick(1);
  assert.deepEqual(delivered, [{ name: "Steve", text: "hold full second" }]);

  await say("Steve, cancel at 700 ms", "msg-1s-cancel");
  await tick(700);
  await say("cancel", "cancel-1s");
  assert.equal(cards.get("msg-1s-cancel")?.state, "cancelled");
  await tick(500);
  assert.equal(delivered.length, 1);
});

test("voice answers honor 0.5-second, 1-second and Off cancel windows", async (t) => {
  const { cards, pendingQuestions, publishedAnswers, resolvedAnswers, say, tick, setWindow } =
    routerHarness(t, { enabled: true, seconds: 0.5 });

  const q1 = makeQuestion("q-half");
  pendingQuestions.push(q1);
  await say("Steve, option B", "ans-half-cancel");
  assert.equal(publishedAnswers.get("q-half")?.windowMs, 500);
  assert.equal(cards.get("ans-half-cancel")?.windowMs, 500);
  await tick(400);
  assert.equal(resolvedAnswers.length, 0);
  await say("cancel", "ans-cancel");
  assert.equal(publishedAnswers.get("q-half"), null);
  await tick(200);
  assert.equal(resolvedAnswers.length, 0);

  await say("Steve, option B", "ans-half-submit");
  assert.equal(publishedAnswers.get("q-half")?.windowMs, 500);
  await tick(499);
  assert.equal(resolvedAnswers.length, 0);
  await tick(1);
  assert.equal(resolvedAnswers.length, 1);
  assert.equal(resolvedAnswers[0]?.reviewId, "q-half");

  setWindow({ enabled: true, seconds: 1 });
  const q2 = makeQuestion("q-one");
  pendingQuestions.push(q2);
  await say("Steve, option A", "ans-one-cancel");
  assert.equal(publishedAnswers.get("q-one")?.windowMs, 1000);
  await tick(700);
  assert.equal(resolvedAnswers.length, 1);
  await say("cancel", "ans-one-cancel-cmd");
  assert.equal(publishedAnswers.get("q-one"), null);
  await tick(500);
  assert.equal(resolvedAnswers.length, 1, "a 1 s answer cancelled at 700 ms must not submit");
  assert.equal(pendingQuestions.some((q) => q.id === "q-one"), true, "the cancelled question stays pending");

  await say("Steve, option A", "ans-one-submit");
  assert.equal(publishedAnswers.get("q-one")?.windowMs, 1000);
  await tick(999);
  assert.equal(resolvedAnswers.length, 1);
  await tick(1);
  assert.equal(resolvedAnswers.length, 2);
  assert.equal(resolvedAnswers[1]?.reviewId, "q-one");

  setWindow({ enabled: false, seconds: 0.5 });
  const q3 = makeQuestion("q-off");
  pendingQuestions.push(q3);
  await say("Steve, option A", "ans-off-submit");
  assert.equal(resolvedAnswers.length, 3);
  assert.equal(resolvedAnswers[2]?.reviewId, "q-off");
});

test("Off delivers ordinary messages immediately while resend keeps its 4 s fallback and uses 0.5 s when enabled", async (t) => {
  const { cards, delivered, say, tick, setWindow } = routerHarness(t, { enabled: false, seconds: 0.5 });

  await say("Steve, immediate message", "msg-off");
  assert.deepEqual(delivered, [{ name: "Steve", text: "immediate message" }]);
  assert.equal(cards.get("msg-off")?.state, "sent");

  // Create an unsent message so resend has a source.
  await say("Will, dropped words", "msg-missed");
  await say("send that to Steve", "resend-off");
  assert.equal(cards.get("resend-off")?.state, "pending");
  assert.equal(cards.get("resend-off")?.windowMs, 4000);
  await tick(3999);
  assert.equal(delivered.length, 1);
  await tick(1);
  assert.equal(delivered.length, 2);

  // With 0.5 s enabled, a resend uses the configured 500 ms window.
  setWindow({ enabled: true, seconds: 0.5 });
  await say("Will, more dropped words", "msg-missed-2");
  await say("send that to Steve", "resend-half");
  assert.equal(cards.get("resend-half")?.state, "pending");
  assert.equal(cards.get("resend-half")?.windowMs, 500);
  await tick(499);
  assert.equal(delivered.length, 2);
  await tick(1);
  assert.equal(delivered.length, 3);
});
