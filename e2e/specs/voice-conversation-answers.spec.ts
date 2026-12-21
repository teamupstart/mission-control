import { requestInputReview, type RequestInputAsk } from "../../src/shared/request-input.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";
import { expect } from "../fixtures/test.ts";
import { beSpeaker, voiceToken } from "../fixtures/voice.ts";
import { runningAgent } from "../fixtures/voice-cards.ts";
import { enableConversation, setupListener } from "../fixtures/voice-conversation.ts";
import { capture, heard, test } from "../fixtures/voice-replies.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";

for (const [mode, layout] of [["push-to-talk", "console"], ["always-on", "board"]] as const) {
  test(mode + " confirms without desktop verification and retries failed edits while queued and after activation", async ({
    dashboard: page, daemon, request,
  }) => {
    test.setTimeout(180_000);
    const { api, put, flag, state } = await enableConversation(daemon, request);
    await flag("voice-speaker-overlay");
    await put("voice/config", { listeningMode: mode, inputDevice: "built-in", cancelWindow: { enabled: false, seconds: 1 },
      spokenReplies: { inboxQuestions: true, speakerOverlay: true, liveCaptions: true } });
    await put("ui/config", { layout });
    const finch = await runningAgent(page, daemon, "Finch");
    const file = async (question: string, options?: RequestInputAsk["options"]) => {
      const ask = requestInputReview({ question, options });
      const response = await request.post(daemon.baseURL + "/mcp/reviews", { headers: { "x-harness-token": voiceToken(daemon) },
        data: { ...ask, sessionId: finch.id, env: {}, snoozable: true } });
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
      if (starts > 1) {
        const current = await state();
        expect(current.speech.overlay?.current?.caption).toBeUndefined();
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
      await page.goto("about:blank");
      await put("voice/conversation", { generation: (await state()).conversation!.generation, action: "start", sessionId: finch.id });
      await hear(/Finch here/);
      const id = await file("Which color should I use?", [{ label: "Blue" }, { label: "Green" }]);
      await hear(/Finch asks, Which color/);
      await hear(/Blue.*Green/);
      await say("Let's go with Blue.");
      await hear(/Your answer is Blue/, true);
      await say("No, use Green.");
      await hear(/Your answer is Green/, true);
      expect((await read(id)).status).toBe("pending");
      await say("Yes.");
      await hear(/Answer sent/);
      expect(await read(id)).toMatchObject({ status: "answered", resolvedBy: "human", selections: [{ selected: ["o1"] }] });
      expect(withDaemonDb(daemon, db => db.prepare(
        "SELECT workflow_decision_verified FROM reviews WHERE id = ?").get(id))).toMatchObject({ workflow_decision_verified: 0 });
      expect((await state()).conversation?.question).toBeUndefined();

      for (const [question, options, spoken] of [
        ["Which city?", [{ label: "Boston" }, { label: "Seattle" }], "Seattle"],
        ["Which framework should I use?", [{ label: "React" }, { label: "Vue" }], "Vue"],
        ["Which web framework should I use?", [
          { label: "Vue", detail: "Progressive framework." },
          { label: "Next.js", detail: "React framework with server-side rendering." },
        ], "Next dot J S"],
      ] as const) {
        const choice = await file(question, options);
        await hear("Finch asks, " + question);
        await hear("Options, A, " + options[0].label + ". B, " + spoken + ".");
        await say(spoken);
        await hear("Your answer is " + spoken + ". Say yes to send.");
        const before = await read(choice);
        expect(before.status).toBe("pending");
        await say("Yes.");
        await hear(/Answer sent/);
        const resolved = await read(choice);
        expect(resolved).toMatchObject({
          status: "answered", resolvedBy: "human", selections: [{ decisionId: "q", selected: ["o1"] }],
        });
        expect(resolved.response).toContain("→ " + options[1].label);
        console.log(mode, options[1].label, before.status, "before yes, then", resolved.status, resolved.resolvedBy, resolved.selections);
        expect((await state()).conversation?.question).toBeUndefined();
      }

      await page.goto(daemon.baseURL + "/#/fleet");
      const next = await file("What should I call the build?");
      await hear(/Finch asks, What/);
      await say("Summer release");
      await hear(/Summer release/);
      await page.locator("button.pulse-seg", { hasText: "to answer" }).click();
      const inbox = page.getByRole("dialog", { name: "Attention inbox" });
      await expectContentClearsBorder(inbox);
      const card = inbox.locator(".review").filter({ hasText: "What should I call the build?" });
      await expect(card.getByText(/Say yes to send/)).toBeVisible();
      await expect(card.getByRole("button", { name: "Cancel voice answer" })).toBeEnabled();
      await capture("voice-conversation-answers", card, layout);
      const draft = card.getByPlaceholder("Your answer…");
      const cancelUrl = api("voice/conversation/question/cancel");
      const active = (await state()).conversation!.question!;
      const edited = page.waitForResponse(cancelUrl);
      await draft.fill("Autumn release");
      const editResponse = await edited;
      expect(editResponse.ok()).toBe(true);
      expect(editResponse.request().postDataJSON()).toEqual({ scope: "exchange", exchangeId: active.id, reviewId: next });
      await expect(card.getByText(/Say yes to send/)).toHaveCount(0);
      await expect(draft).toHaveValue("Autumn release");
      expect((await read(next)).status).toBe("pending");
      await card.getByRole("button", { name: "Send answer" }).click();
      await expect(card).toHaveCount(0);
      expect((await read(next)).response).toBe("Autumn release");
      expect(withDaemonDb(daemon, db => db.prepare("SELECT turn_id FROM spoken_outbox_ids").all())).toHaveLength(0);

      if (await inbox.isVisible()) await page.keyboard.press("Escape");
      await expect(inbox).toHaveCount(0);
      const title = "Which city should I use?";
      const pending = await file(title);
      await hear(/Finch asks, Which city/);
      await say("Boston");
      await hear(/Your answer is Boston/);
      const queuedTitle = "Which region should I use?";
      const queuedId = await file(queuedTitle);
      const countryTitle = "Which country should I use?";
      const countryId = await file(countryTitle);
      await page.locator("button.pulse-seg", { hasText: "to answer" }).click();
      await expectContentClearsBorder(inbox);
      const city = inbox.locator(".review").filter({ hasText: title });
      const cancel = city.getByRole("button", { name: "Cancel voice answer" });
      const confirmation = city.getByText(/Say yes to send/);
      const error = city.getByRole("alert").filter({ hasText: "Could not cancel" });
      const { generation, question: exchange } = (await state()).conversation!;
      expect(exchange).toMatchObject({ reviewId: pending, phase: "confirming" });
      await inbox.getByRole("option", { name: /Which region should I use/ }).click();
      const region = inbox.locator(".review").filter({ hasText: queuedTitle });
      const queuedDraft = region.getByPlaceholder("Your answer…");
      const retry = region.getByRole("button", { name: "Retry cancellation" });
      const queuedError = region.getByRole("alert").filter({ hasText: "Could not cancel" });
      await page.route(cancelUrl, route => route.fulfill({ status: 503, json: { ok: false } }), { times: 1 });
      await queuedDraft.fill("New England");
      await expect(queuedError).toContainText("Try again or end the conversation.");
      await expect(retry).toBeEnabled();
      await expect(retry).toHaveAccessibleDescription("Stop Voice from answering this question and keep your draft in the inbox");
      await expect(queuedDraft).toHaveValue("New England");
      await capture("voice-conversation-answers", region, layout + "-queued-retry");
      const withdrawn = page.waitForResponse(cancelUrl);
      await retry.click();
      const queuedResponse = await withdrawn;
      expect(queuedResponse.ok()).toBe(true);
      expect(queuedResponse.request().postDataJSON()).toEqual({ scope: "review", generation, reviewId: queuedId });
      await expect(queuedError).toHaveCount(0);
      await expect(retry).toHaveCount(0);
      await expect(queuedDraft).toHaveValue("New England");
      const inactive = await request.post(cancelUrl, { data: { scope: "review", generation, reviewId: queuedId } });
      expect(inactive.status()).toBe(409);
      expect(await inactive.json()).toEqual({ ok: false, inactive: true });

      // The second failed withdrawal must survive card unmount and activation.
      const selectCountry = inbox.getByRole("option", { name: /Which country should I use/ });
      await selectCountry.click();
      const country = inbox.locator(".review").filter({ hasText: countryTitle });
      const countryDraft = country.getByPlaceholder("Your answer…");
      const countryError = country.getByRole("alert").filter({ hasText: "Could not cancel" });
      await page.route(cancelUrl, route => route.fulfill({ status: 409, json: { ok: false } }), { times: 1 });
      await countryDraft.fill("United States");
      await expect(countryError).toBeVisible();
      await expect(country.getByRole("button", { name: "Retry cancellation" })).toBeEnabled();
      await inbox.getByRole("option", { name: /Which city should I use/ }).click();
      await expect(confirmation).toBeVisible();
      expect((await state()).conversation?.question).toEqual(exchange);
      const exact = { scope: "exchange", reviewId: pending, exchangeId: exchange!.id };
      expect((await request.post(cancelUrl, { data: { ...exact, generation } })).status()).toBe(400);
      expect((await request.post(cancelUrl, { data: { ...exact, exchangeId: generation } })).status()).toBe(409);
      expect((await request.post(api("voice/cards/" + exchange!.id + "/cancel"),
        { headers: { "x-voice-edit-review": pending } })).status()).toBe(409);
      expect((await state()).conversation?.question).toEqual(exchange);
      await page.route(cancelUrl, route => route.fulfill({ status: 503, json: { ok: false } }), { times: 1 });
      await cancel.click();
      await expect(error).toContainText("Try again or end the conversation.");
      await expect(confirmation).toBeVisible();
      expect((await state()).conversation?.question).toEqual(exchange);
      expect((await read(pending)).status).toBe("pending");
      await capture("voice-conversation-answers", city, layout + "-cancel-retry");

      const retried = page.waitForResponse(cancelUrl);
      await cancel.click();
      const retryResponse = await retried;
      expect(retryResponse.ok()).toBe(true);
      expect(retryResponse.request().postDataJSON()).toEqual(exact);
      await expect(cancel).toHaveCount(0);
      await expect(error).toHaveCount(0);
      await expect(confirmation).toHaveCount(0);
      expect((await read(queuedId)).status).toBe("pending");
      expect((await read(pending)).status).toBe("pending");
      await expect(city.getByPlaceholder("Your answer…")).toBeEditable();

      await hear(/Finch asks, Which country/);
      const promoted = (await state()).conversation!.question!;
      expect(promoted.reviewId).toBe(countryId);
      await selectCountry.click();
      await expect(countryDraft).toHaveValue("United States");
      await expect(countryError).toBeVisible();
      const cancelPromoted = country.getByRole("button", { name: "Cancel voice answer" });
      await expect(cancelPromoted).toBeEnabled();
      await capture("voice-conversation-answers", country, layout + "-active-retry");
      const cancelled = page.waitForResponse(cancelUrl);
      await cancelPromoted.click();
      const response = await cancelled;
      expect(response.ok()).toBe(true);
      expect(response.request().postDataJSON()).toEqual({ scope: "exchange", reviewId: countryId, exchangeId: promoted.id });
      await expect(countryError).toHaveCount(0);
      await expect(cancelPromoted).toHaveCount(0);
      expect((await state()).conversation?.question).toBeUndefined();
      await say("Yes.");
      expect(await read(pending)).toMatchObject({ status: "pending", response: null });
      expect(await read(countryId)).toMatchObject({ status: "pending", response: null });
      await expect(countryDraft).toHaveValue("United States");
    } finally {
      ptt?.keys.stop();
      await speaker.exit();
    }
  });
}
