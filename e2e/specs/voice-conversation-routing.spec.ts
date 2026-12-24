import { requestInputReview, type RequestInputAsk } from "../../src/shared/request-input.ts";
import { openVoiceTab } from "../fixtures/voice-settings.ts";
import { expect } from "../fixtures/test.ts";
import { beSpeaker, startDecisionServer, type DecisionServer, voiceToken } from "../fixtures/voice.ts";
import { runningAgent } from "../fixtures/voice-cards.ts";
import { enableConversation, setupListener } from "../fixtures/voice-conversation.ts";
import { capture, heard, test as base } from "../fixtures/voice-replies.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";

const test = base.extend<{ decisions: DecisionServer }>({
  // eslint-disable-next-line no-empty-pattern -- Playwright requires a destructured fixture argument.
  decisions: async ({}, provide) => {
    const server = await startDecisionServer();
    try { await provide(server); } finally { await server.close(); }
  },
  daemonEnv: async ({ daemonEnv, decisions }, provide) => {
    await provide({ ...daemonEnv, ...decisions.env, OPENAI_API_KEY: "fake-routing-key" });
  },
});

for (const [mode, layout] of [["push-to-talk", "console"], ["always-on", "board"]] as const) {
  test(mode + " keeps calls private until opt-in and hands off one announced question", async ({
    dashboard: page, daemon, request, decisions,
  }) => {
    test.setTimeout(180_000);
    const { api, put, flag, state } = await enableConversation(daemon, request);
    await flag("voice-speaker-overlay");
    await put("voice/config", { listeningMode: mode, inputDevice: "built-in", cancelWindow: { enabled: false, seconds: 1 },
      spokenReplies: { inboxQuestions: true, speakerOverlay: true, liveCaptions: true } });
    await put("ui/config", { layout });
    const finch = await runningAgent(page, daemon, "Finch");
    const steve = await runningAgent(page, daemon, "Steve");
    const peer = await page.context().newPage();
    const file = async (question: string, options?: RequestInputAsk["options"]) => {
      const ask = requestInputReview({ question, options });
      const response = await request.post(daemon.baseURL + "/mcp/reviews", { headers: { "x-harness-token": voiceToken(daemon) },
        data: { ...ask, sessionId: steve.id, env: {}, snoozable: true } });
      expect(response.ok(), await response.text()).toBe(true);
      return (await response.json()).id;
    };
    const read = async (id: string) => (await request.get(api("reviews/" + id))).json();
    const ptt = mode === "push-to-talk" ? await setupListener(daemon, state, { holdPlayback: true }) : undefined;
    const speaker = ptt?.speaker ?? await beSpeaker(daemon, { holdPlayback: true });
    let starts = 0;
    async function hear(pattern: string | RegExp, interrupt = false) {
      await expect.poll(() => speaker.acceptedStarts, { timeout: 15_000 }).toBe(++starts);
      const text = heard(speaker.lastAudio)!.text;
      console.log(mode, starts, text);
      expect(text).toMatch(pattern);
      if (starts > 2) {
        const current = await state();
        // Public return status can be captioned. The question and answer never can.
        const caption = current.speech.overlay?.current?.caption;
        if (text === "Answer sent. Back to Finch.") expect(caption?.text ?? text).toBe(text);
        else expect(caption).toBeUndefined();
        expect(JSON.stringify(current.conversation)).not.toContain(text);
      }
      if (!interrupt) await speaker.end();
    }
    async function say(text: string) {
      if (ptt) {
        await ptt.keys.set(true);
        await expect.poll(() => speaker.capturing).toBe(true);
        const hold = await speaker.beginHold();
        expect(await hold.finish(text, await ptt.keys.set(false))).toBe(true);
      } else {
        if (!speaker.playing) await expect.poll(() => speaker.capturing).toBe(true);
        const send = speaker.playing ? await speaker.interrupt() : await speaker.beginAutomatic();
        expect(await send(text)).toBe(true);
      }
    }
    try {
      if (!ptt) await speaker.qualify();
      expect((await request.post(api("voice/speech/model/download"))).ok()).toBe(true);
      await expect.poll(async () => (await state()).conversation?.unavailable, { timeout: 30_000 }).toBeNull();
      await openVoiceTab(page, "Listening", daemon.baseURL);
      const toggle = page.getByRole("checkbox", { name: "Conversation routing" });
      await expect(toggle).toBeEnabled();
      await expect(toggle).not.toBeChecked();
      await expect(toggle).toHaveAccessibleDescription(
        /Automatic starts with the first available key \(OpenAI Decisions\).*If that API fails.*same words to the other configured API.*OpenAI Decisions and Jev can both charge.*Codex.*API charges or subscription usage/,
      );
      await capture("voice-routing", page.locator('[data-anchor="voice/conversation-routing"]'), layout + "-cost");
      await toggle.hover();
      await expect(page.locator(".tooltip").filter({ hasText: "Take one announced question at a time" })).toBeVisible();
      await peer.goto(daemon.baseURL + "/#/fleet");
      const status = peer.locator(".vi-conversation");
      await put("voice/conversation", { generation: (await state()).conversation!.generation, action: "start", sessionId: finch.id });
      await hear(/Finch here/);
      const silent = await file("Which color?");
      await expect(status).toContainText("Conversation with Finch");
      await say("end conversation");
      await expect(status).toHaveCount(0);
      expect(speaker.acceptedStarts).toBe(1);
      expect(decisions.requests).toHaveLength(0);
      expect((await read(silent)).status).toBe("pending");

      await toggle.check();
      await expect.poll(async () => (await (await request.get(api("voice/config"))).json()).config.conversationRouting).toBe(true);
      await page.goto(daemon.baseURL + "/#/fleet");
      await put("voice/conversation", { generation: (await state()).conversation!.generation, action: "start", sessionId: finch.id });
      await hear(/Finch here/);
      const database = () => file("Which database should I use?", [{ label: "Postgres" }, { label: "SQLite" }]);
      const id = await database();
      await hear("Steve has a question.");
      await say("Use Postgres");
      await hear("Finch or Steve?");
      expect(decisions.requests).toHaveLength(1);
      await say("Steve");
      await hear("Steve asks, Which database should I use?");
      await hear(/Postgres.*SQLite/);
      for (const window of [page, peer]) await expect(window.locator(".vi-conversation")).toContainText("Conversation with Steve");
      await capture("voice-routing", status, layout + "-guest");
      expect((await state()).conversation?.question).toMatchObject({ phase: "listening", reviewId: id });
      expect((await read(id)).status).toBe("pending");
      await say("Use SQLite");
      await hear("Your answer is SQLite. Say yes to send.", true);
      expect((await read(id)).status).toBe("pending");
      await say("Yes");
      await hear("Answer sent. Back to Finch.");
      await expect(status).toContainText("Conversation with Finch");
      await capture("voice-routing", status, layout + "-return");
      expect(await read(id)).toMatchObject({ status: "answered", selections: [{ selected: ["o1"] }] });
      const turns = () => withDaemonDb(daemon, db => db.prepare("SELECT turn_id FROM spoken_outbox_ids").all());
      expect(turns()).toHaveLength(0);
      expect(decisions.requests).toHaveLength(1);
      const second = await database();
      await hear("Steve has a question.");
      await say("Use Postgres");
      await hear("Finch or Steve?");
      await say("Finch");
      await expect.poll(turns).toHaveLength(1);
      expect((await read(second)).status).toBe("pending");
      expect((await state()).conversation?.target?.sessionId).toBe(finch.id);
      expect(decisions.requests).toHaveLength(2);
      await status.getByRole("button", { name: "End conversation" }).click();
      await expect(status).toHaveCount(0);
    } finally {
      ptt?.keys.stop();
      await speaker.exit();
      await peer.close();
    }
  });
}
