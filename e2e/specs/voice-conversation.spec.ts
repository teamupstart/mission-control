import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { APIRequestContext, Page } from "@playwright/test";
import type { Session } from "../../src/shared/types.ts";
import type { VoiceState } from "../../src/shared/voice.ts";
import { matchHeardName } from "../../src/shared/voice-heard-words.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";
import { runningAgent } from "../fixtures/voice-cards.ts";
import { beSpeaker, beVoiceShortcut, enableVoice, voiceToken } from "../fixtures/voice.ts";
import { openVoiceTab } from "../fixtures/voice-settings.ts";
import { capture, heard, test } from "../fixtures/voice-replies.ts";
import { expect } from "../fixtures/test.ts";

async function setupListener(daemon: DaemonHandle, state: () => Promise<VoiceState>, options?: Parameters<typeof beSpeaker>[1]) {
  const speaker = await beSpeaker(daemon, options);
  try {
    const keys = await beVoiceShortcut(daemon, await state());
    return { speaker, keys };
  } catch (error) {
    await speaker.exit();
    throw error;
  }
}

async function enableConversation(daemon: DaemonHandle, request: APIRequestContext, activation: "individual" | "master" = "individual") {
  const api = (path: string) => daemon.baseURL + "/api/" + path;
  const put = async (path: string, data: unknown) => {
    const response = await request.put(api(path), { data });
    expect(response.ok(), await response.text()).toBe(true);
  };
  const flag = (id: string, enabled = true) => put("feature-flags", { kind: "flag", id, enabled });
  const state = async (): Promise<VoiceState> => (await (await request.get(api("voice/mute"))).json()).state;
  await enableVoice(daemon);
  await flag("voice-spoken-replies");
  if (activation === "master") await put("feature-flags", { kind: "master", enabled: true });
  else await flag("voice-conversation");
  await put("voice/config", { listeningMode: "push-to-talk", muted: false, cancelWindow: { enabled: true, seconds: 30 },
    spokenReplies: { directAnswers: false } });
  await put("ui/config", { layout: "console", conversationView: "chat" });
  return { api, put, flag, state };
}

function spokenTurnIds(daemon: DaemonHandle) {
  // The outbox keeps the ID even when the agent has already accepted the message.
  return withDaemonDb(daemon, db => db.prepare("SELECT turn_id FROM spoken_outbox_ids ORDER BY turn_id").all());
}

function expectNoSpokenTurns(daemon: DaemonHandle) {
  expect(spokenTurnIds(daemon)).toEqual([]);
}

test("Enable all without a conversation override starts Sidekick with both “talk to Sidekick” and “Sidekick, let’s talk”", async ({ dashboard: page, daemon, request }) => {
  test.setTimeout(90_000);
  const { api, state } = await enableConversation(daemon, request, "master");
  const { config } = await (await request.get(api("feature-flags"))).json();
  expect(config.enableAll).toBe(true);
  expect(config.overrides).not.toHaveProperty("voice-conversation");
  expect((await state()).conversation).toBeDefined();
  const sidekick = await runningAgent(page, daemon, "Sidekick");
  const speaker = await beSpeaker(daemon);
  const keys = await beVoiceShortcut(daemon, await state());
  try {
    expect((await request.post(api("voice/speech/model/download"))).ok()).toBe(true);
    await expect.poll(async () => (await state()).conversation?.unavailable, { timeout: 30_000 }).toBeNull();
    const status = page.locator(".vi-conversation");
    for (const phrase of ["talk to Sidekick", "Sidekick, let’s talk"]) {
      expect((await state()).conversation?.status).toBe("idle");
      await keys.set(true);
      await expect.poll(() => speaker.capturing).toBe(true);
      const hold = await speaker.beginHold();
      expect(await hold.finish(phrase, await keys.set(false))).toBe(true);
      await expect(status).toContainText("Conversation with Sidekick");
      expect((await state()).conversation?.target?.sessionId).toBe(sidekick.id);
      expectNoSpokenTurns(daemon);
      await status.getByRole("button", { name: "End conversation" }).click();
      await expect(status).toHaveCount(0);
    }
  } finally {
    keys.stop();
    await speaker.exit();
  }
});

for (const [callSign, address, separator, ...partials] of [
  ["Sidekick", "Um, hmm, Sidekick", ",", "U", "Um, h", "Um, hmm,", "Um, hmm, Side"],
  ["Sidekick", "Hmm, Sidekick", ",", "H", "Hm", "Hmm,", "Hmm, Side"],
  ["Sidekick", "Well, Sidekick", ",", "Wel", "Well,", "Well, Side"],
  ["Sidekick", "Hmm Sidekick", ",", "Hmm", "Hmm Side"],
  ["Finch", "Blue Jay", ","],
  ["Captain L", "Captain L", ",", "Captain"],
  ["Talk to Finch", "Talk to Finch", ",", "Talk to"],
  ["Sidekick", "Sidekick", ":", "Side"],
  ["Sidekick", "Sidekick", ";", "Side"],
] as const) {
  const punctuated = address + separator;
  const customWord = address === "Blue Jay" ? { word: callSign, heardAs: [address] } : undefined;
  const phrase = punctuated + " let’s talk";
  const title = customWord ? `${phrase} with custom word correction to ${callSign}` : phrase;
  test(`${title} connects on release without dictation or a spoken turn`, async ({ dashboard: page, daemon, request }) => {
    test.setTimeout(90_000);
    const { api, state, put } = await enableConversation(daemon, request);
    if (customWord) await put("voice/config", { customWords: [customWord] });
    const agent = await runningAgent(page, daemon, callSign);
    const competing = address === "Hmm Sidekick" ? await runningAgent(page, daemon, address) : null;
    await page.goto(daemon.baseURL + "/#/fleet");
    await page.locator("button.rail-row").filter({ hasText: (competing ? address : callSign) + " on builds" }).first().click();
    const draft = page.getByRole("textbox", { name: /^Reply to this session/ });
    const speaker = await beSpeaker(daemon);
    const keys = await beVoiceShortcut(daemon, await state());
    try {
      expect((await request.post(api("voice/speech/model/download"))).ok()).toBe(true);
      await expect.poll(async () => (await state()).conversation?.unavailable, { timeout: 30_000 }).toBeNull();
      if (competing) {
        expect((await state()).roster).toEqual(expect.arrayContaining([
          expect.objectContaining({ name: address, sessionId: competing.id }),
          expect.objectContaining({ name: callSign, sessionId: agent.id }),
        ]));
      }
      await draft.fill("Keep this draft");
      await keys.set(true);
      await expect.poll(() => speaker.capturing).toBe(true);
      const hold = await speaker.beginHold();
      for (const words of [...partials, address, punctuated, punctuated + " let’s ta", phrase]) {
        const preview = await hold.preview(words);
        expect(await preview.json()).toEqual({ accepted: true });
        expect(preview.headers.get("x-voice-dictation"), words).toBeNull();
        await expect(draft).toHaveValue("Keep this draft");
      }
      expect((await state()).conversation?.status).toBe("idle");
      expect(await hold.finish(phrase + ".", await keys.set(false))).toBe(true);
      await expect(page.locator(".vi-conversation")).toContainText("Conversation with " + callSign);
      expect((await state()).conversation?.target?.sessionId).toBe(agent.id);
      await expect.poll(() => heard(speaker.lastAudio)?.text).toBe(callSign + " here. Ready to listen.");
      await expect(draft).toHaveValue("Keep this draft");
      await expect(page.getByRole("button", { name: "Send now", exact: true })).toHaveCount(0);
      expectNoSpokenTurns(daemon);
      const variant = competing ? "-competing" : address === "Hmm, Sidekick" ? "-partial-filler"
        : address === "Well, Sidekick" ? "-partial-opener"
        : separator === ":" ? "-colon" : separator === ";" ? "-semicolon" : "";
      await capture("voice-conversation", page.locator("body"), callSign.toLowerCase().replaceAll(" ", "-") + variant + "-lets-talk");
    } finally {
      keys.stop();
      await speaker.exit();
    }
  });
}

test("Hmm Finch, let’s talk switches from an unnamed session without a Finch match or a spoken turn", async ({ dashboard: page, daemon, request }) => {
  test.setTimeout(90_000);
  const { api, put, state } = await enableConversation(daemon, request);
  const initial = await runningAgent(page, daemon, "");
  // The built-in Sidekick remains a match even when offline. Finch has no built-in owner.
  const target = await runningAgent(page, daemon, "Hmm Finch");
  const speaker = await beSpeaker(daemon);
  const keys = await beVoiceShortcut(daemon, await state());
  try {
    expect((await request.post(api("voice/speech/model/download"))).ok()).toBe(true);
    await expect.poll(async () => (await state()).conversation?.unavailable, { timeout: 30_000 }).toBeNull();
    await put("voice/conversation", { action: "start", sessionId: initial.id, generation: (await state()).conversation!.generation });
    await expect.poll(() => speaker.acceptedStarts).toBe(1);
    await expect.poll(async () => (await state()).speech.job).toBeNull();
    const before = await state();
    expect(before.conversation?.target?.sessionId).toBe(initial.id);
    expect(matchHeardName(["finch"], before.roster)).toBeNull();
    expect(before.roster.filter(entry => entry.state === "running")).toEqual([
      expect.objectContaining({ name: "Hmm Finch", sessionId: target.id }),
    ]);
    await keys.set(true);
    await expect.poll(() => speaker.capturing).toBe(true);
    const hold = await speaker.beginHold();
    await hold.preview("Hmm Finch, let’s ta");
    expect(await hold.finish("Hmm Finch, let’s talk.", await keys.set(false))).toBe(true);
    expectNoSpokenTurns(daemon);
    expect((await state()).conversation?.target?.sessionId).toBe(target.id);
    await expect(page.locator(".vi-conversation")).toContainText("Conversation with Hmm Finch");
    await capture("voice-conversation", page.locator("body"), "hmm-finch-switch");
  } finally {
    keys.stop();
    await speaker.exit();
  }
});

for (const scenario of ["start", "start after focus moves", "start after replacing selected text and moving focus", "switch"] as const) {
  const action = scenario === "switch" ? "switch" : "start";
  const replaceSelection = scenario === "start after replacing selected text and moving focus";
  const moveFocus = scenario === "start after focus moves" || replaceSelection;
  const screenshot = replaceSelection ? "moved-focus-selection" : "moved-focus";
  const title = action === "start"
    ? `releasing an ambiguous voice ${scenario} restores the draft, stays idle, plays one connection failure confirmation and queues no turn`
    : "an ambiguous switch sends nothing, then Talk to the team reaches the connected session once";
  test(title, async ({ dashboard: page, daemon, request }) => {
    test.setTimeout(90_000);
    const { api, put, state } = await enableConversation(daemon, request);
    const steve = await runningAgent(page, daemon, "Steve");
    const stevie = await runningAgent(page, daemon, "Stevie");
    const { speaker, keys } = await setupListener(daemon, state, { holdPlayback: true });
    try {
      expect((await request.post(api("voice/speech/model/download"))).ok()).toBe(true);
      await expect.poll(async () => (await state()).conversation?.unavailable, { timeout: 30_000 }).toBeNull();
      const ready = await state();
      expect(matchHeardName(["steven"], ready.roster)?.candidates.map(c => c.sessionId).sort()).toEqual([steve.id, stevie.id].sort());
      const draft = page.getByRole("textbox", { name: /^Reply to this session/ });
      const search = page.getByRole("searchbox", { name: "Find in conversation" });
      const selected = "until tomorrow";
      const original = replaceSelection ? `Keep this draft ${selected}, please.` : "Keep this draft";
      if (action === "switch") {
        await put("voice/conversation", { action: "start", sessionId: steve.id, generation: ready.conversation!.generation });
        await expect.poll(() => speaker.acceptedStarts, { timeout: 20_000 }).toBe(1);
        await speaker.end();
        await expect.poll(async () => (await state()).speech.job).toBeNull();
      } else {
        await page.goto(daemon.baseURL + "/#/fleet");
        await page.locator("button.rail-row").filter({ hasText: "Steve on builds" }).first().click();
        await draft.fill(original);
        await expect(draft).toBeFocused();
        if (replaceSelection) {
          await draft.evaluate((field: HTMLTextAreaElement, text) => {
            const start = field.value.indexOf(text);
            field.setSelectionRange(start, start + text.length);
          }, selected);
        }
      }
      const before = (await state()).conversation!;
      expect(before).toMatchObject(action === "start"
        ? { status: "idle", target: null }
        : { status: "connected", target: { sessionId: steve.id } });

      await keys.set(true);
      await expect.poll(() => speaker.capturing).toBe(true);
      const hold = await speaker.beginHold();
      if (action === "start") {
        const phrase = "while I check the build";
        const preview = replaceSelection ? original.replace(selected, phrase) : original + " " + phrase;
        await hold.preview(phrase);
        await expect(draft).toHaveValue(preview);
        if (moveFocus) {
          await page.locator(".detail-body").focus();
          await page.keyboard.press("Meta+f");
          await search.fill("build");
          await expect(search).toBeFocused();
          await expect(draft).toHaveValue(preview);
          await capture("voice-conversation", page.locator("body"), screenshot + "-preview");
        } else await capture("voice-conversation", draft, "ambiguous-start-preview");
      }
      expect(await hold.finish("Talk to Steven.", await keys.set(false))).toBe(false);
      if (action === "start") {
        await expect(draft).toHaveValue(original);
        if (moveFocus) {
          await expect(search).toBeFocused();
          await expect(search).toHaveValue("build");
          await capture("voice-conversation", page.locator("body"), screenshot + "-restored");
        } else await capture("voice-conversation", draft, "ambiguous-start-restored");
      }
      const expectedStarts = action === "start" ? 1 : 2;
      await expect.poll(() => speaker.acceptedStarts, { timeout: 20_000 }).toBe(expectedStarts);
      expect((await state()).speech.job?.purpose).toBe(action === "start" ? "confirmation" : "announcement");
      expect(heard(speaker.lastAudio)?.text).toBe(action === "start"
        ? "I couldn’t connect. Check the call sign and speaker."
        : "I couldn’t switch. Check the call sign and speaker.");
      await speaker.end();
      await expect.poll(async () => (await state()).speech.job).toBeNull();
      expect(speaker.acceptedStarts).toBe(expectedStarts);
      expect(speaker.audioCount).toBe(expectedStarts);
      expect((await state()).conversation).toEqual(before);
      expectNoSpokenTurns(daemon);
      if (action === "switch") {
        await openVoiceTab(page, "Recently heard", daemon.baseURL);
        const history = page.getByRole("region", { name: "Recently heard" });
        await expect(history).toContainText("1 recent · 1 in the heard log");
        await expect(history.getByRole("row").filter({ hasText: "Talk to Steven." })).toHaveCount(1);
        await capture("voice-conversation", history, "single-failed-hold");
        await page.goto(daemon.baseURL + "/#/fleet");
        await page.locator("button.rail-row").filter({ hasText: "Steve on builds" }).first().click();
        const words = "Talk to the team.";
        await keys.set(true);
        await expect.poll(() => speaker.capturing).toBe(true);
        const requestHold = await speaker.beginHold();
        expect(await requestHold.finish(words, await keys.set(false))).toBe(true);
        const turn = page.getByRole("article").filter({ has: page.getByText("Spoken", { exact: true }) });
        await expect(turn).toHaveCount(1);
        await expect(turn.getByText(words, { exact: true })).toBeVisible();
        expect(spokenTurnIds(daemon)).toHaveLength(1);
        expect((await state()).conversation).toEqual(before);
        await capture("voice-conversation", page.locator("body"), "ordinary-talk-to");
      }
    } finally {
      keys.stop();
      await speaker.exit();
    }
  });
}

for (const [type, original, preview, expected, scenario = "restore"] of [
  ["number", "1", "23", "123"],
  ["email", "demo@", "example.org", "demo@example.org"],
  ["email", "demo@", "example.org", "demo@example.org", "edited"],
  ["email", "demo@", "example.org", "demo@example.org", "different-target"],
  ["contenteditable", "Check deployment logs.", "build", "Check build logs."],
] as const) {
  const editor = type === "contenteditable" ? "plain contenteditable" : `native ${type} input`;
  const title = {
    restore: `a rejected voice start restores a blurred ${editor} without dictating into the composer`,
    edited: `a rejected voice start preserves an operator edit in a blurred ${editor} and leaves the composer focused`,
    "different-target": "a different target's empty final preserves the blurred email preview until the same hold's matching final retracts it",
  }[scenario];
  const suffix = scenario === "edited" ? ".uk" : "";
  const screenshot = scenario === "restore" ? type : scenario + "-blurred-email";
  test(title, async ({ dashboard: page, daemon, request }) => {
    test.setTimeout(90_000);
    const { api, state } = await enableConversation(daemon, request);
    await runningAgent(page, daemon, "Steve");
    await runningAgent(page, daemon, "Stevie");
    await page.goto(daemon.baseURL + "/#/fleet");
    await page.locator("button.rail-row").filter({ hasText: "Steve on builds" }).first().click();
    const draft = page.getByRole("textbox", { name: /^Reply to this session/ });
    await draft.fill("Keep this draft");
    // Exercise the same editing hosts as voice-dictation.spec.ts beside the real composer.
    await draft.evaluate((composer, type) => {
      const input = document.createElement(type === "contenteditable" ? "div" : "input");
      if (input instanceof HTMLInputElement) input.type = type;
      else {
        input.contentEditable = "true";
        input.setAttribute("role", "textbox");
      }
      input.setAttribute("aria-label", "Dictation control");
      composer.before(input);
    }, type);
    const field = page.getByLabel("Dictation control");
    const expectValue = (value: string) => type === "contenteditable"
      ? expect(field).toHaveJSProperty("textContent", value)
      : expect(field).toHaveValue(value);
    const { speaker, keys } = await setupListener(daemon, state);
    try {
      expect((await request.post(api("voice/speech/model/download"))).ok()).toBe(true);
      await expect.poll(async () => (await state()).conversation?.unavailable, { timeout: 30_000 }).toBeNull();
      const frames = await recordDictationFrames(page);
      if (type === "contenteditable") {
        await field.evaluate((input, original) => {
          const text = document.createTextNode(original);
          input.replaceChildren(text);
          input.focus();
          const start = original.indexOf("deployment");
          document.getSelection()!.setBaseAndExtent(text, start, text, start + "deployment".length);
        }, original);
      } else {
        await field.fill(original);
        await field.press("End");
        expect(await field.evaluate((input: HTMLInputElement) => input.selectionStart)).toBeNull();
      }
      await keys.set(true);
      await expect.poll(() => speaker.capturing).toBe(true);
      const hold = await speaker.beginHold();
      await hold.preview(preview);
      await expectValue(expected);
      await expect.poll(() => frames[0]).toMatchObject({ text: preview, interim: true });
      const frame = frames[0]!;
      if (suffix) {
        // Keep the preview span intact so only the whole-field value detects the edit after blur.
        await field.press("End");
        await page.keyboard.insertText(suffix);
        await expectValue(expected + suffix);
      }
      await draft.focus();
      await expect(draft).toBeFocused();
      await expectValue(expected + suffix);
      await capture("voice-conversation", draft.locator(".."), screenshot + "-preview");
      const expectFinal = async (target: string, value: string) => {
        await expect.poll(() => frames).toContainEqual(expect.objectContaining({
          capture: frame.capture, target, text: "", interim: false,
        }));
        await expectValue(value);
        await expect(draft).toBeFocused();
        await expect(draft).toHaveValue("Keep this draft");
        expect((await state()).conversation).toMatchObject({ status: "idle", target: null });
        expectNoSpokenTurns(daemon);
      };
      if (scenario === "different-target") {
        // Deliver the other target's final before the listener can send its own retraction.
        const detail = { ...frame, target: crypto.randomUUID(), text: "", interim: false };
        expect(detail.target).not.toBe(frame.target);
        await page.evaluate(detail => window.dispatchEvent(new CustomEvent("voice-dictation", { detail })), detail);
        await expectFinal(detail.target, expected);
        await capture("voice-conversation", draft.locator(".."), screenshot + "-after-final");
      }
      expect(await hold.finish("Talk to Steven.", await keys.set(false))).toBe(false);
      await expectFinal(frame.target, suffix ? expected + suffix : original);
      await capture("voice-conversation", draft.locator(".."), screenshot + (suffix ? "-after-release" : "-restored"));
    } finally {
      keys.stop();
      await speaker.exit();
    }
  });
}

test("pressing Enter again while toolbar Start is pending sends one PUT and leaves End enabled for Finch", async ({ dashboard: page, daemon, request }) => {
  test.setTimeout(90_000);
  const { api, state } = await enableConversation(daemon, request);
  const finch = await runningAgent(page, daemon, "Finch");
  await page.goto(daemon.baseURL + "/#/fleet");
  await page.locator("button.rail-row").filter({ hasText: "Finch" }).first().click();
  const toggle = page.locator("button.conversation-toggle");
  const { speaker, keys } = await setupListener(daemon, state);
  const resume = Promise.withResolvers<void>();
  try {
    expect((await request.post(api("voice/speech/model/download"))).ok()).toBe(true);
    await expect.poll(async () => (await state()).conversation?.unavailable, { timeout: 30_000 }).toBeNull();
    await expect(toggle).toHaveAccessibleName("Start conversation");
    await expect(toggle).toBeEnabled();
    const idle = (await state()).conversation!;
    const endpoint = api("voice/conversation");
    const mutations: unknown[] = [];
    await page.route(endpoint, async route => {
      if (route.request().method() === "PUT") {
        mutations.push(route.request().postDataJSON());
        await resume.promise;
      }
      await route.continue();
    });

    await toggle.press("Enter");
    await expect.poll(() => mutations.length).toBe(1);
    await expect(toggle).toBeDisabled();
    // aria-disabled keeps the button keyboard accessible while the first PUT is in flight.
    await toggle.press("Enter");
    await expect(toggle).toBeDisabled();
    expect((await state()).conversation).toEqual(idle);
    expect(mutations).toEqual([{ action: "start", sessionId: finch.id, generation: idle.generation }]);

    const response = page.waitForResponse(endpoint);
    resume.resolve();
    expect((await response).status()).toBe(200);
    await expect(toggle).toHaveAccessibleName("End conversation");
    await expect(toggle).toBeEnabled();
    await expect(page.locator(".vi-conversation")).toContainText("Conversation with Finch");
    expect((await state()).conversation).toMatchObject({ status: "connected", target: { sessionId: finch.id } });
    expect(mutations).toHaveLength(1);
    await capture("voice-conversation", page.locator("body"), "toolbar-start-resolved");

    // A stalled End cannot leave the control disabled indefinitely.
    await page.route(endpoint, () => {}, { times: 1 });
    await toggle.click();
    await expect(toggle).toBeDisabled();
    const timeout = page.getByRole("alert").filter({ hasText: "Conversation change timed out" });
    await expect(timeout).toBeVisible({ timeout: 10_000 });
    await expect(toggle).toBeEnabled();
    expect((await state()).conversation?.target?.sessionId).toBe(finch.id);
    await toggle.click();
    await expect(toggle).toHaveAccessibleName("Start conversation");
    await expect(timeout).toHaveCount(0);
  } finally {
    resume.resolve();
    keys.stop();
    await speaker.exit();
  }
});

for (const mutedOnLoad of [true, false]) {
  const title = mutedOnLoad
    ? "Luna's muted toolbar ignores Enter while Finch stays connected and enables Switch on remote unmute"
    : "a button switch to a muted speaker preserves Finch's verified reply on 409 and one retry connects Luna after unmute";
  test(title, async ({ dashboard: page, daemon, request }) => {
    test.setTimeout(90_000);
    const { api, put, state } = await enableConversation(daemon, request);
    const finch = await runningAgent(page, daemon, "Finch");
    const luna = await runningAgent(page, daemon, "Luna");
    const { speaker, keys } = await setupListener(daemon, state, { holdPlayback: true });
    try {
      expect((await request.post(api("voice/speech/model/download"))).ok()).toBe(true);
      await expect.poll(async () => (await state()).conversation?.unavailable, { timeout: 30_000 }).toBeNull();
      await put("voice/conversation", { action: "start", sessionId: finch.id, generation: (await state()).conversation!.generation });
      await expect.poll(() => speaker.acceptedStarts, { timeout: 20_000 }).toBe(1);
      expect(heard(speaker.lastAudio)?.text).toBe("Finch here. Ready to listen.");
      await speaker.end();
      await expect.poll(async () => (await state()).speech.job).toBeNull();
      const before = (await state()).conversation!;
      expect(before.target?.sessionId).toBe(finch.id);

      expect(before.unavailable).toBeNull();
      const { sourceKey } = await (await request.get(api("voice/speakers?session=" + encodeURIComponent(luna.id)))).json();
      const setLunaMuted = (muted: boolean) => put("voice/speakers/mute", { sourceKey, muted });
      if (mutedOnLoad) await setLunaMuted(true);

      await page.goto(daemon.baseURL + "/#/fleet");
      await page.locator("button.rail-row").filter({ hasText: "Luna" }).first().click();
      const toggle = page.getByRole("button", { name: "Switch conversation to this session" });
      const muteAlert = page.getByRole("alert").filter({ hasText: "Unmute this speaker first." });
      const switchToLuna = async () => {
        const response = page.waitForResponse(api("voice/conversation"));
        await toggle.click();
        return (await response).status();
      };
      const startLuna = { action: "start", sessionId: luna.id, generation: before.generation };
      const mutations: unknown[] = [];
      page.on("request", req => {
        if (req.url() === api("voice/conversation") && req.method() === "PUT") mutations.push(req.postDataJSON());
      });
      if (mutedOnLoad) {
        await expect(page.getByRole("button", { name: "Spoken announcements: Muted" })).toBeVisible();
        await expect(toggle).toBeDisabled();
        await expect(toggle).toHaveAccessibleDescription("Unmute this speaker first.");
        await toggle.focus();
        await expect(page.locator(".tooltip").filter({ hasText: "Unmute this speaker first." })).toBeVisible();
        await capture("voice-conversation", page.locator("body"), "muted-switch-disabled");
        // aria-disabled still permits keyboard activation, so exercise the click handler.
        await toggle.press("Enter");
        await expect(toggle).toBeFocused();
      } else {
        await expect(page.getByRole("button", { name: "Spoken announcements: On" })).toBeVisible();
        await expect(toggle).toBeEnabled();
        await keys.set(true);
        await expect.poll(() => speaker.capturing).toBe(true);
        const hold = await speaker.beginHold();
        expect(await hold.finish("Check the fixture build status", await keys.set(false))).toBe(true);
        await expect.poll(() => speaker.acceptedStarts, { timeout: 20_000 }).toBe(2);
        expect(heard(speaker.lastAudio)?.text).toBe("The build passed.");
        const reply = (await state()).speech.job!;
        expect(reply.state).toBe("speaking");
        expect(withDaemonDb(daemon, db => db.prepare(
          "SELECT session_id, final_record_id, final_evidence FROM operator_request_deliveries WHERE channel = 'voice'",
        ).all())).toEqual([{
          session_id: finch.id, final_record_id: expect.any(String), final_evidence: expect.stringMatching(/^(exact-prose|receipt)$/),
        }]);

        // Mute after the operator clicks, before the daemon receives the switch.
        await page.route(api("voice/conversation"), async route => {
          await setLunaMuted(true);
          await route.continue();
        }, { times: 1 });
        expect(await switchToLuna()).toBe(409);
        await expect(muteAlert).toBeVisible();
        await expect(toggle).toBeDisabled();
        const rejected = await state();
        expect(rejected.conversation).toEqual(before);
        expect(rejected.speech.job).toMatchObject({ id: reply.id, state: "speaking" });
        expect(await speaker.poll()).toMatchObject({ capture: false, speak: { id: reply.id, kind: "audio" } });
        expect(speaker.playing).toBe(true);
        await expect(page.locator(".vi-conversation")).toContainText("Conversation with Finch · Speaking");
        await capture("voice-conversation", page.locator("body"), "muted-switch");
        await speaker.end();
      }
      await expect(page.locator(".vi-conversation")).toContainText("Conversation with Finch");
      const after = await state();
      expect(mutations).toEqual(mutedOnLoad ? [] : [startLuna]);
      expect(after.conversation).toEqual(before);
      expect(after.speech.job).toBeNull();
      expect(speaker.acceptedStarts).toBe(mutedOnLoad ? 1 : 2);
      expect(speaker.audioCount).toBe(mutedOnLoad ? 1 : 2);
      await setLunaMuted(false);
      await expect(toggle).toBeEnabled();
      await expect(page.getByRole("button", { name: "Spoken announcements: On" })).toBeVisible();
      expect(await switchToLuna()).toBe(200);
      await expect(muteAlert).toBeHidden();
      await expect(page.locator(".vi-conversation")).toContainText("Conversation with Luna");
      expect((await state()).conversation).toMatchObject({ status: "connected", target: { sessionId: luna.id } });
      expect(mutations).toEqual(mutedOnLoad ? [startLuna] : [startLuna, startLuna]);
      await capture("voice-conversation", page.locator("body"), mutedOnLoad ? "remote-unmute" : "muted-switch-retry");
      await expect.poll(() => speaker.acceptedStarts, { timeout: 20_000 }).toBe(mutedOnLoad ? 2 : 3);
      expect(heard(speaker.lastAudio)?.text).toBe("Luna here. Ready to listen.");
      await speaker.end();
    } finally {
      keys.stop();
      await speaker.exit();
    }
  });
}

async function recordDictationFrames(page: Page) {
  const frames: { capture: string; target: string; text: string; interim: boolean }[] = [];
  await page.exposeFunction("recordDictationFrame", frame => frames.push(frame));
  await page.evaluate(() => window.addEventListener("voice-dictation", event => {
    (window as Window & { recordDictationFrame(frame: unknown): void }).recordDictationFrame((event as CustomEvent).detail);
  }));
  return frames;
}

for (const restoreBeforeRelease of [false, true]) {
  const title = restoreBeforeRelease
    ? "restoring the preview before key-up rejects the original Talk to Finch hold and lets a fresh one connect"
    : "disabling the preview while idle rejects a held Talk to Finch without dictation, greeting or send";
  test(title, async ({ dashboard: page, daemon, request }) => {
    test.setTimeout(90_000);
    const { api, flag, state } = await enableConversation(daemon, request);
    const finch = await runningAgent(page, daemon, "Finch");
    await page.goto(daemon.baseURL + "/#/fleet");
    await page.locator("button.rail-row").filter({ hasText: "Finch" }).first().click();
    const draft = page.getByRole("textbox", { name: /^Reply to this session/ });
    const start = page.getByRole("button", { name: "Start conversation", exact: true });
    const { speaker, keys } = await setupListener(daemon, state);
    try {
      expect((await request.post(api("voice/speech/model/download"))).ok()).toBe(true);
      await expect(start).toBeEnabled({ timeout: 30_000 });
      expect((await state()).conversation).toMatchObject({ status: "idle", target: null, unavailable: null });
      const original = "Keep this draft exactly as written.";
      await draft.fill(original);
      await expect(draft).toBeFocused();
      const beginStart = async () => {
        await keys.set(true);
        await expect.poll(() => speaker.capturing).toBe(true);
        const hold = await speaker.beginHold();
        const preview = await hold.preview("Talk to Finch");
        expect(await preview.json()).toEqual({ accepted: true });
        return hold;
      };
      const restore = async () => {
        await flag("voice-conversation");
        await expect(start).toBeEnabled();
      };
      const hold = await beginStart();
      await expect(draft).toHaveValue(original);

      await flag("voice-conversation", false);
      await expect(start).toHaveCount(0);
      expect((await state()).conversation).toBeUndefined();
      if (restoreBeforeRelease) await restore();
      await expect(draft).toBeFocused();
      expect(await hold.finish("Talk to Finch.", await keys.set(false))).toBe(false);
      await expect(draft).toHaveValue(original);
      await expect(page.getByRole("button", { name: "Send now", exact: true })).toHaveCount(0);
      expectNoSpokenTurns(daemon);
      expect((await state()).speech.job).toBeNull();
      await capture("voice-conversation", page.locator("body"),
        restoreBeforeRelease ? "idle-start-restored-before-release" : "idle-start-disabled-before-release");

      if (!restoreBeforeRelease) await restore();
      expect((await state()).conversation).toMatchObject({ status: "idle", target: null, unavailable: null });
      expect(speaker.audioCount).toBe(0);
      expect(speaker.acceptedStarts).toBe(0);

      if (restoreBeforeRelease) {
        const fresh = await beginStart();
        expect(await fresh.finish("Talk to Finch.", await keys.set(false))).toBe(true);
        await expect(page.locator(".vi-conversation")).toContainText("Conversation with Finch");
        expect((await state()).conversation).toMatchObject({ status: "connected", target: { sessionId: finch.id } });
        await expect.poll(() => speaker.acceptedStarts, { timeout: 20_000 }).toBe(1);
        expect(heard(speaker.lastAudio)?.text).toBe("Finch here. Ready to listen.");
        await expect(draft).toHaveValue(original);
        expectNoSpokenTurns(daemon);
        await capture("voice-conversation", page.locator("body"), "fresh-start-after-restore");
      }
    } finally {
      keys.stop();
      await speaker.exit();
    }
  });
}

test("a voice start retracts the dictation preview without losing an operator edit inside it", async ({ dashboard: page, daemon, request }) => {
  test.setTimeout(90_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  const { api, state } = await enableConversation(daemon, request);
  const finch = await runningAgent(page, daemon, "Finch");
  await page.goto(daemon.baseURL + "/#/fleet");
  await page.locator("button.rail-row").filter({ hasText: "Finch" }).first().click();
  const draft = page.getByRole("textbox", { name: /^Reply to this session/ });
  const { speaker, keys } = await setupListener(daemon, state);
  try {
    expect((await request.post(api("voice/speech/model/download"))).ok()).toBe(true);
    await expect.poll(async () => (await state()).conversation?.unavailable, { timeout: 30_000 }).toBeNull();
    // Wait for the empty final for this exact preview before checking the edited value.
    const frames = await recordDictationFrames(page);
    await draft.fill("Please");
    await keys.set(true);
    await expect.poll(() => speaker.capturing).toBe(true);
    const hold = await speaker.beginHold();
    await hold.preview("type a rough draft");
    await expect(draft).toHaveValue("Please type a rough draft");
    await expect.poll(() => frames[0]).toMatchObject({ text: "type a rough draft", interim: true });
    await draft.evaluate((field: HTMLTextAreaElement) => {
      const start = field.value.indexOf("rough");
      field.setSelectionRange(start, start + "rough".length);
    });
    await page.keyboard.insertText("final");
    const edited = "Please type a final draft";
    await expect(draft).toHaveValue(edited);
    expect(await hold.finish("Talk to Finch.", await keys.set(false))).toBe(true);
    const { capture: phrase, target } = frames[0]!;
    await expect.poll(() => frames).toContainEqual(expect.objectContaining({ capture: phrase, target, text: "", interim: false }));
    await expect(page.locator(".vi-conversation")).toContainText("Conversation with Finch");
    expect((await state()).conversation).toMatchObject({ status: "connected", target: { sessionId: finch.id } });
    await expect(draft).toHaveValue(edited);
    expectNoSpokenTurns(daemon);
    await capture("voice-conversation", page.locator("body"), "edited-preview");
  } finally {
    keys.stop();
    await speaker.exit();
  }
});

test("starting from the toolbar retracts a held preview before key-up and the old release neither edits the draft nor sends a turn", async ({ dashboard: page, daemon, request }) => {
  test.setTimeout(90_000);
  const { api, state } = await enableConversation(daemon, request);
  const finch = await runningAgent(page, daemon, "Finch");
  await page.goto(daemon.baseURL + "/#/fleet");
  await page.locator("button.rail-row").filter({ hasText: "Finch" }).first().click();
  const draft = page.getByRole("textbox", { name: /^Reply to this session/ });
  const { speaker, keys } = await setupListener(daemon, state);
  try {
    expect((await request.post(api("voice/speech/model/download"))).ok()).toBe(true);
    await expect.poll(async () => (await state()).conversation?.unavailable, { timeout: 30_000 }).toBeNull();
    const original = "Keep this draft";
    await draft.fill(original);
    await expect(draft).toBeFocused();
    await keys.set(true);
    await expect.poll(() => speaker.capturing).toBe(true);
    const hold = await speaker.beginHold();
    await hold.preview("while I check the build");
    await expect(draft).toHaveValue(original + " while I check the build");
    await capture("voice-conversation", draft, "toolbar-held-preview");

    await page.getByRole("button", { name: "Start conversation", exact: true }).click();
    await expect(page.locator(".vi-conversation")).toContainText("Conversation with Finch");
    const connected = (await state()).conversation;
    expect(connected).toMatchObject({ status: "connected", target: { sessionId: finch.id } });
    await expect(draft).toHaveValue(original);
    await capture("voice-conversation", page.locator("body"), "toolbar-restored-before-release");

    expect(await hold.finish("Check the build status", await keys.set(false))).toBe(false);
    expect((await state()).conversation).toEqual(connected);
    await expect(draft).toHaveValue(original);
    expectNoSpokenTurns(daemon);
  } finally {
    keys.stop();
    await speaker.exit();
  }
});

test("toolbar Start blocks an in-flight preview while the composer focus response is pending", async ({ dashboard: page, daemon, request }) => {
  test.setTimeout(90_000);
  const { api, state } = await enableConversation(daemon, request);
  const finch = await runningAgent(page, daemon, "Finch");
  await page.goto(daemon.baseURL + "/#/fleet");
  await page.locator("button.rail-row").filter({ hasText: "Finch" }).first().click();
  const draft = page.getByRole("textbox", { name: /^Reply to this session/ });
  const { speaker, keys } = await setupListener(daemon, state);
  const resume = Promise.withResolvers<void>();
  try {
    expect((await request.post(api("voice/speech/model/download"))).ok()).toBe(true);
    await expect.poll(async () => (await state()).conversation?.unavailable, { timeout: 30_000 }).toBeNull();
    const frames = await recordDictationFrames(page);
    const original = "Keep this draft";
    await draft.fill(original);
    await expect(draft).toBeFocused();
    await keys.set(true);
    await expect.poll(() => speaker.capturing).toBe(true);
    const hold = await speaker.beginHold();

    // Onset already bound the composer. Delay only the preview's focus reply.
    const probe = api("voice/open-cards?dictation=1");
    await page.route(probe, async route => {
      await resume.promise;
      await route.continue();
    }, { times: 1 });
    const pending = page.waitForRequest(probe);
    const focus = page.waitForResponse(probe);
    const preview = hold.preview("while I check the build");
    const { target } = (await pending).postDataJSON();
    expect(target).toBeTruthy();
    await page.getByRole("button", { name: "Start conversation", exact: true }).click();
    await expect(page.locator(".vi-conversation")).toContainText("Conversation with Finch");
    expect((await state()).conversation).toMatchObject({ status: "connected", target: { sessionId: finch.id } });
    resume.resolve();
    expect((await focus).status()).toBe(200);
    expect(await (await preview).json()).toEqual({ accepted: false });

    await expect.poll(() => frames).toContainEqual(expect.objectContaining({ target, text: "", interim: false }));
    expect(frames.filter(frame => frame.interim)).toEqual([]);
    await expect(draft).toHaveValue(original);
    await capture("voice-conversation", page.locator("body"), "toolbar-pending-preview");
    expect(await hold.finish("Check the build status", await keys.set(false))).toBe(false);
    expect(frames.filter(frame => frame.interim)).toEqual([]);
    await expect(draft).toHaveValue(original);
    expectNoSpokenTurns(daemon);
  } finally {
    resume.resolve();
    keys.stop();
    await speaker.exit();
  }
});

test("starting a conversation during the release focus check refuses stale dictation without editing the draft or arming a send", async ({ dashboard: page, daemon, request }) => {
  test.setTimeout(90_000);
  const { api, put, state } = await enableConversation(daemon, request);
  const finch = await runningAgent(page, daemon, "Finch");
  await page.goto(daemon.baseURL + "/#/fleet");
  await page.locator("button.rail-row").filter({ hasText: "Finch" }).first().click();
  const draft = page.getByRole("textbox", { name: /^Reply to this session/ });
  const { speaker, keys } = await setupListener(daemon, state);
  try {
    expect((await request.post(api("voice/speech/model/download"))).ok()).toBe(true);
    await expect.poll(async () => (await state()).conversation?.unavailable, { timeout: 30_000 }).toBeNull();
    await draft.fill("Keep this draft");
    await expect(draft).toBeFocused();
    await keys.set(true);
    await expect.poll(() => speaker.capturing).toBe(true);
    const hold = await speaker.beginHold();

    // The onset probe has finished. Hold the release probe's actual reply until the call starts.
    const generation = (await state()).conversation!.generation;
    const probe = api("voice/open-cards?dictation=1");
    await page.route(probe, async route => {
      expect(route.request().postDataJSON().target).toBeTruthy();
      await put("voice/conversation", { action: "start", sessionId: finch.id, generation });
      await route.continue();
    }, { times: 1 });
    const focus = page.waitForResponse(probe);
    expect(await hold.finish("Finch, check the build", await keys.set(false))).toBe(false);
    expect((await focus).status()).toBe(200);
    await expect(page.locator(".vi-conversation")).toContainText("Conversation with Finch");
    await expect(draft).toHaveValue("Keep this draft");
    await expect(page.getByRole("button", { name: "Send now", exact: true })).toHaveCount(0);
    expect((await (await request.get(api("voice/heard"))).json()).entries).toEqual([]);
    expectNoSpokenTurns(daemon);
  } finally {
    keys.stop();
    await speaker.exit();
  }
});

async function holdOrdinaryWork(request: APIRequestContext, api: (path: string) => string, sessionId: string) {
  const work = await request.post(api("sessions/" + sessionId + "/send"), {
    data: { text: "E2E_HOLD_TURN_UNTIL_RELEASED", submit: true, origin: "human" },
  });
  expect(work.ok(), await work.text()).toBe(true);
  const session = async () => {
    const sessions: Session[] = await (await request.get(api("sessions"))).json();
    return sessions.find(s => s.id === sessionId)!;
  };
  await expect.poll(async () => (await session()).state).toBe("working");
  return session;
}

test("joining Finch during ordinary work plays exactly one working greeting", async ({ dashboard: page, daemon, request }) => {
  test.setTimeout(90_000);
  const { api, state } = await enableConversation(daemon, request);
  const finch = await runningAgent(page, daemon, "Finch");
  await page.goto(daemon.baseURL + "/#/fleet");
  await page.locator("button.rail-row").filter({ hasText: "Finch" }).first().click();
  const { speaker, keys } = await setupListener(daemon, state);
  try {
    expect((await request.post(api("voice/speech/model/download"))).ok()).toBe(true);
    await expect.poll(async () => (await state()).conversation?.unavailable, { timeout: 30_000 }).toBeNull();
    const session = await holdOrdinaryWork(request, api, finch.id);
    expect((await state()).conversation?.status).toBe("idle");
    await page.getByRole("button", { name: "Start conversation", exact: true }).click();
    await expect(page.locator(".vi-conversation")).toContainText("Conversation with Finch");
    await expect.poll(() => speaker.acceptedStarts, { timeout: 25_000 }).toBe(1);
    await expect.poll(async () => (await state()).speech.job).toBeNull();
    expect((await state()).conversation).toMatchObject({ status: "connected", target: { sessionId: finch.id } });
    expect((await session()).state).toBe("working");
    expect(speaker.audioCount).toBe(1);
    expect(speaker.acceptedStarts).toBe(1);
    expect(heard(speaker.lastAudio)?.text).toBe("Finch here. I’m working.");
    console.log("Supervised fixture playback", speaker.acceptedStarts, heard(speaker.lastAudio)?.text);
    await capture("voice-conversation", page.locator("body"), "working-greeting");
  } finally {
    writeFileSync(join(daemon.recordDir, "e2e-release-held-turn"), "");
    keys.stop();
    await speaker.exit();
  }
});

test("a busy session drains one queued turn with guidance and speaks its verified reply in the same conversation", async ({ dashboard: page, daemon, request }) => {
  test.setTimeout(90_000);
  const { api, put, state } = await enableConversation(daemon, request);
  const finch = await runningAgent(page, daemon, "Finch");
  await page.goto(daemon.baseURL + "/#/fleet");
  await page.locator("button.rail-row").filter({ hasText: "Finch" }).first().click();
  const { speaker, keys } = await setupListener(daemon, state);
  try {
    expect((await request.post(api("voice/speech/model/download"))).ok()).toBe(true);
    await expect.poll(async () => (await state()).conversation?.unavailable, { timeout: 30_000 }).toBeNull();
    const hear = async (index: number, line: string) => {
      await expect.poll(() => speaker.acceptedStarts, { timeout: 25_000 }).toBe(index);
      expect(heard(speaker.lastAudio)?.text).toBe(line);
      await expect.poll(async () => (await state()).speech.job).toBeNull();
      console.log("Supervised fixture playback", index, line);
    };
    await put("voice/conversation", { action: "start", sessionId: finch.id, generation: (await state()).conversation!.generation });
    await hear(1, "Finch here. Ready to listen.");
    const active = (await state()).conversation!;
    expect(active).toMatchObject({ status: "connected", target: { sessionId: finch.id } });

    // Keep ordinary SDK work open until the listener has heard the queue acknowledgment.
    const session = await holdOrdinaryWork(request, api, finch.id);
    const words = "Check the fixture build status";
    await keys.set(true);
    await expect.poll(() => speaker.capturing).toBe(true);
    const hold = await speaker.beginHold();
    expect(await hold.finish(words, await keys.set(false))).toBe(true);
    await hear(2, "Your message is queued.");
    const queued = page.locator(".pending-turn").filter({ hasText: words });
    await expect(queued.getByRole("status")).toHaveText("queued");
    const busy = await session();
    expect(busy.state).toBe("working");
    expect(busy.pendingTurns).toEqual([expect.objectContaining({ spokenWords: words, state: "queued" })]);
    expect((await state()).conversation).toEqual(active);
    await capture("voice-conversation", page.locator("body"), "busy-queued");

    writeFileSync(join(daemon.recordDir, "e2e-release-held-turn"), "");
    await expect(queued).toHaveCount(0);
    await hear(3, "The build passed.");
    await expect.poll(async () => (await session()).state).toBe("idle");
    const spoken = page.getByRole("article").filter({ has: page.getByText("Spoken", { exact: true }), hasText: words });
    await expect(spoken).toHaveCount(1);
    await expect(spoken.getByText(words, { exact: true })).toBeVisible();
    await spoken.getByText("What the agent received", { exact: true }).click();
    const received = spoken.locator(".review-received-text");
    await expect(received).toContainText("Push-to-talk conversation.");
    expect((await received.innerText()).split("\n\n")[0]).toBe(words);
    await expect(page.getByText(/The fixture finished all four checks/).first()).toBeVisible();
    expect(withDaemonDb(daemon, db => db.prepare(`
      SELECT session_id, request_id, answer_policy, final_record_id, final_evidence
      FROM operator_request_deliveries WHERE channel = 'voice'
    `).all())).toEqual([{
      session_id: finch.id, request_id: busy.pendingTurns[0].id, answer_policy: "conversation",
      final_record_id: expect.any(String), final_evidence: expect.stringMatching(/^(exact-prose|receipt)$/),
    }]);
    expect((await state()).conversation).toEqual(active);
    expect(speaker.acceptedStarts).toBe(3);
    expect(speaker.audioCount).toBe(3);
    console.log("Finch received the queued words once with conversation guidance. The same request matched a native final without changing generation.");
  } finally {
    keys.stop();
    await speaker.exit();
  }
});

for (const detectedCall of [false, true]) {
  const title = detectedCall
    ? "a detected call stops Finch's exact verified reply without holding or replaying it after the call clears"
    : "with the ordinary status line disabled, Finch and End conversation stay visible until hangup stops the verified reply without replay";
  test(title, async ({ dashboard: page, daemon, request }) => {
    test.setTimeout(90_000);
    const { api, put, state } = await enableConversation(daemon, request);
    if (detectedCall) await put("voice/config", { spokenReplies: { holdDuringCalls: true } });
    const finch = await runningAgent(page, daemon, "Finch");
    await page.goto(daemon.baseURL + "/#/fleet");
    const status = page.locator(".vi-conversation");
    const statusLine = page.locator(".app > .vi-status-line");
    const end = status.getByRole("button", { name: "End conversation" });
    const { speaker, keys } = await setupListener(daemon, state, { holdPlayback: true, ignoreStop: true });
    try {
      expect((await request.post(api("voice/speech/model/download"))).ok()).toBe(true);
      await expect.poll(async () => (await state()).conversation?.unavailable, { timeout: 30_000 }).toBeNull();
      if (!detectedCall) {
        await expect(statusLine).toBeVisible();
        await put("voice/indicators", { id: "status-line", enabled: false });
        await expect(statusLine).toHaveCount(0);
      }
      await put("voice/conversation", { action: "start", sessionId: finch.id, generation: (await state()).conversation!.generation });
      if (!detectedCall) {
        await expect(statusLine.getByText("Finch", { exact: true })).toBeVisible();
        await expect(end).toBeVisible();
        await end.hover();
        await expect(page.locator(".tooltip").filter({ hasText: "End the conversation with Finch" })).toBeVisible();
      }
      await expect.poll(() => speaker.acceptedStarts, { timeout: 20_000 }).toBe(1);
      expect(heard(speaker.lastAudio)?.text).toBe("Finch here. Ready to listen.");
      await speaker.end();

      await keys.set(true);
      await expect.poll(() => speaker.capturing).toBe(true);
      const hold = await speaker.beginHold();
      expect(await hold.finish("Check the fixture build status", await keys.set(false))).toBe(true);
      await expect.poll(() => speaker.acceptedStarts, { timeout: 20_000 }).toBe(2);
      expect(heard(speaker.lastAudio)?.text).toBe("The build passed.");
      const playing = await state();
      const reply = playing.speech.job!;
      expect(playing.conversation).toMatchObject({ status: "connected", target: { sessionId: finch.id } });
      expect(reply.state).toBe("speaking");
      await expect(status).toContainText("Conversation with Finch · Speaking");
      await capture("voice-conversation", status, detectedCall ? "speaking-before-call" : "indicator-disabled-active");

      // Hold playback open until the listener sees the stop for this exact reply.
      if (detectedCall) await keys.call(true);
      else {
        await page.route(api("voice/conversation"), route => route.fulfill({
          status: 503, json: { error: "Could not end this conversation." },
        }), { times: 1 });
        await end.click();
        await expect(status.getByRole("alert")).toHaveText("Could not end this conversation.");
        await expect(end).toBeEnabled();
        expect((await state()).conversation).toEqual(playing.conversation);
        await end.click();
        await expect(statusLine).toHaveCount(0);
      }
      await expect(status).toHaveCount(0);
      const retired = await state();
      expect(retired.conversation).toMatchObject({ status: "idle", target: null });
      expect(retired.conversation!.generation).not.toBe(playing.conversation!.generation);
      if (detectedCall) expect(retired.callHold).toMatchObject({ active: true, total: 0 });
      expect(await speaker.poll()).toMatchObject({ capture: false, speak: { id: reply.id, stop: true } });
      expect(speaker.playing).toBe(true);
      await speaker.end("stopped");
      await expect.poll(async () => (await state()).speech.job).toBeNull();
      if (detectedCall) {
        const held = async () => (await request.get(api("voice/held"))).json();
        expect(await held()).toMatchObject({ summary: { active: true, total: 0 }, lines: [] });
        await keys.call(false);
        expect(await held()).toMatchObject({ summary: { active: false, total: 0, playing: null }, lines: [] });
        const cleared = await state();
        expect(cleared.conversation).toMatchObject({ status: "idle", target: null });
        expect(cleared.speech.job).toBeNull();
      }
      expect((await speaker.poll()).speak).toBeNull();
      expect(speaker.playing).toBe(false);
      expect(speaker.acceptedStarts).toBe(2);
      expect(speaker.audioCount).toBe(2);
      if (detectedCall) console.log("Detected call stopped Finch’s verified reply", reply.id,
        "with holding active. Held list empty during and after the call. Only the greeting and reply played.");
    } finally {
      keys.stop();
      await speaker.exit();
    }
  });
}

test("the talk key stops a verified reply for one follow-up and switching sessions stops that reply without replay", async ({ dashboard: page, daemon, request }) => {
  test.setTimeout(90_000);
  const { api, put, state } = await enableConversation(daemon, request);
  const finch = await runningAgent(page, daemon, "Finch");
  const luna = await runningAgent(page, daemon, "Luna");
  const { speaker, keys } = await setupListener(daemon, state, { holdPlayback: true, ignoreStop: true });
  try {
    expect((await request.post(api("voice/speech/model/download"))).ok()).toBe(true);
    await expect.poll(async () => (await state()).conversation?.unavailable, { timeout: 30_000 }).toBeNull();
    const audio: string[] = [];
    const playing = async (line: string) => {
      await expect.poll(() => speaker.acceptedStarts, { timeout: 20_000, intervals: [50, 100] }).toBe(audio.length + 1);
      expect(speaker.playing).toBe(true);
      expect(heard(speaker.lastAudio)?.text).toBe(line);
      audio.push(line);
    };
    const release = async (text: string) => {
      await expect.poll(() => speaker.capturing).toBe(true);
      const capture = await speaker.beginHold();
      expect(await capture.finish(text, await keys.set(false))).toBe(true);
    };
    await put("voice/conversation", { action: "start", sessionId: finch.id, generation: (await state()).conversation!.generation });
    await playing("Finch here. Ready to listen.");
    await speaker.end();
    await keys.set(true);
    await release("Check the fixture build status");
    await playing("The build passed.");
    const job = (await state()).speech.job!;
    expect(job.state).toBe("speaking");

    // Keep the physical key down across the daemon's stop request and the player's acknowledgment.
    await keys.set(true);
    expect(await speaker.poll()).toMatchObject({ capture: false, speak: { id: job.id, stop: true } });
    expect(speaker.playing).toBe(true);
    await speaker.end("stopped");
    expect(speaker.playing).toBe(false);
    await release("Check the second fixture build status");
    await playing("The second build passed.");
    const deliveries = withDaemonDb(daemon, db => db.prepare(
      "SELECT session_id, request_id, final_record_id FROM operator_request_deliveries WHERE channel = 'voice'",
    ).all());
    expect(deliveries).toHaveLength(2);
    for (const row of deliveries) expect(row).toMatchObject({ session_id: finch.id, final_record_id: expect.any(String) });
    expect(new Set(deliveries.map(row => row.request_id)).size).toBe(2);
    // Switch without another key press, while the listener is still playing Finch's reply.
    const before = await state();
    expect(before.conversation?.target?.sessionId).toBe(finch.id);
    const reply = before.speech.job!;
    expect(reply.state).toBe("speaking");
    expect(reply.id).not.toBe(job.id);
    await put("voice/conversation", { action: "start", sessionId: luna.id, generation: before.conversation!.generation });
    expect(await speaker.poll()).toMatchObject({ capture: false, speak: { id: reply.id, stop: true } });
    expect(speaker.playing).toBe(true);
    expect(speaker.acceptedStarts).toBe(3);
    expect(speaker.audioCount).toBe(3);
    await speaker.end("stopped");
    await playing("Luna here. Ready to listen.");
    expect((await state()).conversation?.target?.sessionId).toBe(luna.id);
    await speaker.end();
    await expect.poll(async () => (await state()).speech.job).toBeNull();
    expect(speaker.acceptedStarts).toBe(4);
    expect(speaker.audioCount).toBe(4);
    console.log("The talk key delivered one follow-up. Switching stopped Finch's exact reply job before Luna greeted the operator. Playback order", audio);
  } finally {
    keys.stop();
    await speaker.exit();
  }
});

test("two windows share one Push-to-talk conversation, a protected draft and one verified answer", async ({ dashboard: page, daemon, request }) => {
  test.setTimeout(150_000);
  await page.setViewportSize({ width: 1440, height: 900 });
  const { api, put, flag, state } = await enableConversation(daemon, request);
  const finch = await runningAgent(page, daemon, "Finch");
  const other = await runningAgent(page, daemon, "");
  await page.goto(daemon.baseURL + "/#/fleet");
  await page.locator("button.rail-row").filter({ hasText: "Finch" }).first().click();
  const toggle = page.locator("button.conversation-toggle");
  await expect(toggle).toHaveAccessibleName("Start conversation");
  await expect(toggle).toBeDisabled();
  const peer = await page.context().newPage();
  await peer.goto(daemon.baseURL + "/#/fleet");
  const { speaker, keys } = await setupListener(daemon, state);
  try {
    expect((await request.post(api("voice/speech/model/download"))).ok()).toBe(true);
    await expect.poll(async () => (await state()).conversation?.unavailable, { timeout: 30_000 }).toBeNull();
    const audio: string[] = [];
    const hear = async (line: string) => {
      await expect.poll(() => speaker.acceptedStarts, { timeout: 25_000 }).toBe(audio.length + 1);
      const tagged = heard(speaker.lastAudio)!;
      expect(tagged.text).toBe(line);
      audio.push(tagged.text);
      console.log("Supervised fixture playback", audio.length, tagged);
      await expect.poll(async () => (await state()).speech.job).toBeNull();
    };
    const hold = async () => {
      await keys.set(true);
      await expect.poll(() => speaker.capturing).toBe(true);
      return speaker.beginHold();
    };
    const say = async (text: string, preview: string) => {
      const capture = await hold();
      await capture.preview(preview);
      expect(await capture.finish(text, await keys.set(false))).toBe(true);
    };
    const screenshot = async (name: string) => {
      if (!process.env.MC_E2E_EVIDENCE) return;
      const dir = artifactsDir("voice-conversation");
      mkdirSync(dir, { recursive: true });
      await page.mouse.move(2, 2);
      await page.screenshot({ path: dir + name + ".png" });
    };
    const status = peer.locator(".vi-conversation");
    const draft = page.getByRole("textbox", { name: /^Reply to this session/ });
    await page.bringToFront();
    const frames = await recordDictationFrames(page);
    await draft.fill("Keep this draft");
    const start = await hold();
    const ordinary = "type a rough draft";
    const preview = "Keep this draft " + ordinary;
    await start.preview(ordinary);
    await expect(draft).toHaveValue(preview);
    const command = await start.preview("talk to");
    expect(await command.json()).toEqual({ accepted: true });
    expect(command.headers.get("x-voice-dictation")).toBeNull();
    await expect(draft).toBeFocused();
    expect(await draft.inputValue()).toBe(preview);
    await screenshot("held-command-preview");
    expect(await start.finish("Talk to Finch.", await keys.set(false))).toBe(true);
    await expect(draft).toHaveValue("Keep this draft");
    // Include any delayed preview frames that arrived before the retraction.
    await expect.poll(() => frames.at(-1)).toMatchObject({ text: "", interim: false });
    expect(frames.filter(frame => frame.interim).map(frame => frame.text)).toEqual([ordinary]);
    await hear("Finch here. Ready to listen.");
    await expect(status).toContainText("Conversation with Finch");
    await expect(toggle).toHaveAccessibleName("End conversation");
    await peer.reload();
    await expect(status).toContainText("Conversation with Finch");
    await page.bringToFront();
    await draft.focus();
    const words = "Steve, retry fixture build status please";
    const message = await hold();
    await expect(status).toContainText("Listening");
    await message.preview("Steve, retry");
    await expect(draft).toHaveValue("Keep this draft");
    expect(await message.finish(words, await keys.set(false))).toBe(true);
    await hear("The build passed.");
    await expect(page.getByText(words, { exact: true }).first()).toBeVisible();
    await expect(page.getByText(/The fixture finished all four checks/).first()).toBeVisible();
    await expect(draft).toHaveValue("Keep this draft");
    await expect(page.locator(".vi-conversation").getByRole("button", { name: "End conversation" })).toBeInViewport();
    await screenshot("console");
    const current = (await state()).conversation!;
    expect(current.target?.sessionId).toBe(finch.id);
    const wrongSession = await request.put(api("voice/conversation"), {
      data: { action: "end", sessionId: other.id, generation: current.generation },
    });
    expect(wrongSession.status()).toBe(409);
    expect(await wrongSession.json()).toEqual({ error: "That conversation has ended." });
    expect((await state()).conversation).toMatchObject({
      status: "connected", target: { sessionId: finch.id }, generation: current.generation,
    });
    console.log("Wrong-session hangup returned 409 with the current generation. Finch stayed connected with the same generation.");
    await toggle.click();
    await expect(status).toHaveCount(0);
    const stale = await request.put(api("voice/conversation"), { data: { action: "start", sessionId: other.id, generation: current.generation } });
    expect(stale.status()).toBe(409);
    await put("ui/config", { layout: "board" });
    await page.goto(daemon.baseURL + "/#/fleet");
    await page.reload();
    await page.locator("main.board .tile").filter({ has: page.locator(".tile-name", { hasText: /^Inspect the build$/ }) }).click({ timeout: 10_000 });
    await toggle.click();
    await expect(status).toContainText("Conversation with");
    await hear("I’m here.");
    expect((await state()).conversation?.target?.sessionId).toBe(other.id);
    await screenshot("board");
    await say("talk to Finch", "talk");
    await hear("Finch here. Ready to listen.");
    await expect(status).toContainText("Conversation with Finch");
    await expect(toggle).toHaveAccessibleName("Switch conversation to this session");
    await toggle.click();
    await hear("I’m here.");
    expect((await state()).conversation?.target?.sessionId).toBe(other.id);
    await say("end conversation", "end");
    await expect(status).toHaveCount(0);
    await toggle.click();
    await hear("I’m here.");
    const retiring = await hold();
    await status.getByRole("button", { name: "End conversation" }).click();
    await expect(status).toHaveCount(0);
    expect(await retiring.finish("Do not leak", await keys.set(false))).toBe(false);

    const beforeDictation = spokenTurnIds(daemon);
    await page.bringToFront();
    await draft.fill("Note for tomorrow: ");
    await expect(draft).toBeFocused();
    await say("Finch, check the build", "Finch, check");
    await expect(draft).toHaveValue("Note for tomorrow: Finch, check the build");
    expect((await state()).conversation).toMatchObject({ status: "idle", target: null });
    await expect(status).toHaveCount(0);
    await expect(page.getByRole("button", { name: "Send now", exact: true })).toHaveCount(0);
    expect(spokenTurnIds(daemon)).toEqual(beforeDictation);
    await screenshot("dictation-after-hangup");
    console.log("Fresh hold after hangup dictated into the focused draft. Conversation idle, no countdown or new spoken turn.");

    await toggle.click();
    await hear("I’m here.");
    await keys.call(true);
    await expect(status).toHaveCount(0);
    await keys.call(false);
    await toggle.click();
    await hear("I’m here.");
    expect((await request.post(api("voice/mute"), { data: { muted: true } })).ok()).toBe(true);
    await expect(status).toHaveCount(0);
    await toggle.click();
    await hear("I’m here.");
    await say("Talk to Finch.", "talk");
    await hear("Finch here. Ready to listen.");
    await expect(status).toContainText("Conversation with Finch");
    const beforeRollback = spokenTurnIds(daemon);
    const original = "Keep this draft exactly as written.";
    await draft.fill(original);
    await expect(draft).toBeFocused();
    const heldAtRollback = await hold();
    await expect(status).toContainText("Listening");
    await flag("voice-conversation", false);
    await expect(toggle).toHaveCount(0);
    await expect(status).toHaveCount(0);
    await expect(draft).toBeFocused();
    expect((await state()).conversation).toBeUndefined();
    expect(await heldAtRollback.finish("Finch, check the build", await keys.set(false))).toBe(false);
    await expect(draft).toHaveValue(original);
    await expect(page.getByRole("button", { name: "Send now", exact: true })).toHaveCount(0);
    expect(spokenTurnIds(daemon)).toEqual(beforeRollback);
    await screenshot("preview-disabled-during-hold");
    console.log("Preview disabled during Finch's hold. Upload rejected with draft unchanged, no countdown and no new spoken turn.");
    const delivered = withDaemonDb(daemon, db => db.prepare("SELECT session_id, final_record_id FROM operator_request_deliveries WHERE channel = 'voice'").all());
    expect(delivered).toEqual([{ session_id: finch.id, final_record_id: expect.any(String) }]);
    console.log("Exactly one verified voice delivery to Finch, intact transcript and draft. Playback jobs", audio.length);

    // A review keeps its own answer path. Hangup revokes guidance while the outbox survives.
    await flag("voice-conversation");
    await toggle.click();
    await hear("I’m here.");
    const headers = { "x-harness-token": voiceToken(daemon) };
    const ask = await request.post(daemon.baseURL + "/mcp/reviews", { headers, data: {
      env: {}, sessionId: other.id, kind: "input", title: "Which release?", body: "Which release?", snoozable: true, convertible: true,
    } });
    expect(ask.ok(), await ask.text()).toBe(true);
    const review = await ask.json();
    expect(review.wait).toBe("call");
    await say("verify the release", "verify");
    await hear("Message queued. Answer the question in your inbox.");
    const queued = page.locator(".pending-turn").filter({ hasText: "verify the release" });
    await expect(queued.getByRole("status")).toHaveText("queued");
    await toggle.click();
    await expect(status).toHaveCount(0);
    const wait = await request.get(daemon.baseURL + "/mcp/reviews/" + review.id + "/wait?convertible=1", { headers });
    expect((await wait.json()).converted.receipt).toContain(review.id);
    await expect(queued).toHaveCount(0);
    await expect(page.getByText(/Mock reply to: verify the release/).first()).toBeVisible({ timeout: 30_000 });
    const spoken = page.getByRole("article").filter({ has: page.getByText("Spoken", { exact: true }), hasText: "verify the release" });
    await spoken.getByText("What the agent received", { exact: true }).click();
    await expect(spoken.locator(".review-received-text")).toContainText(review.id);
    await expect(spoken.locator(".review-received-text")).not.toContainText("Push-to-talk conversation.");
    expect(speaker.acceptedStarts).toBe(audio.length);
    console.log("Queued message delivered after hangup, without conversation guidance or playback. The inbox question stayed open.");
  } finally {
    keys.stop();
    await speaker.exit();
    await peer.close();
  }
});
