import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { withDaemonDb } from "../fixtures/daemon-db.ts";
import { runningAgent } from "../fixtures/voice-cards.ts";
import { voiceToken } from "../fixtures/voice.ts";
import { setupListener, enableConversation, holdOrdinaryWork } from "../fixtures/voice-conversation.ts";
import { capture, heard, test } from "../fixtures/voice-replies.ts";
import { expect } from "../fixtures/test.ts";

for (const transition of ["directly", "on consecutive hooks", "after idle", "with a blocker"] as const) {
  test(`the listener hears the previous outcome when work restarts ${transition} without a verified final`, async ({ dashboard: page, daemon, request }) => {
    const { api, state } = await enableConversation(daemon, request);
    const finch = await runningAgent(page, daemon, "Finch");
    await page.goto(daemon.baseURL + "/#/fleet");
    await page.locator("button.rail-row").filter({ hasText: "Finch" }).first().click();
    const { speaker, keys } = await setupListener(daemon, state, { holdPlayback: true });
    const hook = async (event: "Stop" | "UserPromptSubmit") => {
      const result = await request.post(daemon.baseURL + "/hooks/" + event, {
        headers: { "x-harness-token": voiceToken(daemon) },
        data: { agent: finch.agent, sessionId: finch.agentSessionId, cwd: finch.cwd, env: {} },
      });
      expect(result.status(), await result.text()).toBe(204);
    };
    const playback: string[] = [];
    const listen = async (expected?: string) => {
      await expect.poll(() => speaker.acceptedStarts, {
        message: `Waiting for ${expected ?? "the previous outcome"}. Heard ${playback.join(" ")}`,
      }).toBe(playback.length + 1);
      const line = heard(speaker.lastAudio)!.text;
      playback.push(line);
      console.log(transition, "listener heard", playback.length, line);
      await speaker.end();
      return line;
    };
    const steer = async (order: "First" | "Second") => {
      await keys.set(true);
      await expect.poll(() => speaker.capturing).toBe(true);
      const hold = await speaker.beginHold();
      expect(await hold.finish(order + " live fixture build status milestone only", await keys.set(false))).toBe(true);
      const verdict = join(daemon.recordDir, "milestone-" + order);
      await expect.poll(() => existsSync(verdict), { timeout: 25_000 }).toBe(true);
      expect(readFileSync(verdict, "utf8")).toBe("duplicate refused");
    };
    try {
      expect((await request.post(api("voice/speech/model/download"))).ok()).toBe(true);
      await expect.poll(async () => (await state()).conversation?.unavailable, { timeout: 30_000 }).toBeNull();
      const session = await holdOrdinaryWork(request, api, finch.id);
      await page.getByRole("button", { name: "Start conversation", exact: true }).click();
      await expect(page.locator(".vi-conversation")).toContainText("Conversation with Finch");
      expect(await listen()).toBe("Finch here. I’m working.");
      await steer("First");
      expect(await listen()).toBe("The compiler checks passed.");
      const first = (await session()).workCycle!;
      expect(first.active).toBe(true);
      const headers = { "x-harness-token": voiceToken(daemon) };
      const caller = { env: {}, sessionId: finch.id };
      // Establish the need before Stop so HTTP latency cannot race the grace timer.
      if (transition === "with a blocker") {
        const report = await request.post(daemon.baseURL + "/mcp/blocker", { headers,
          data: { ...caller, kind: "dependency", reason: "Waiting for a build", waitingOn: "CI", resumeWhen: "The build finishes" } });
        expect(report.status(), await report.text()).toBe(200);
        expect(await listen("the new blocker")).toBe("I’m blocked by a dependency. Check the session for details.");
      }
      if (transition === "directly") {
        // Model a missed inactive projection. Only the durable completion is seeded.
        // The next native hook publishes the new active generation to the observer.
        const now = Date.now();
        expect(withDaemonDb(daemon, db => db.prepare(`
          UPDATE session_work_cycles SET active = 0, generation = generation + 1, completed_at = ?, updated_at = ?
          WHERE logical_key = ? AND active = 1 AND generation = ?
        `).run(now, now, first.logicalKey, first.generation).changes)).toBe(1);
      } else {
        await hook("Stop");
        expect((await session()).workCycle).toMatchObject({ active: false, generation: first.generation + 1 });
        if (transition === "after idle") expect(await listen("the idle outcome")).toBe("My turn has ended.");
      }
      await hook("UserPromptSubmit");
      const next = (await session()).workCycle!;
      expect(next).toMatchObject({ logicalKey: first.logicalKey, active: true, generation: first.generation + 1 });
      console.log("Work restarted", transition, first.generation, "to", next.generation, "after", next.updatedAt - next.completedAt!, "ms");
      if (transition === "with a blocker") {
        // Keep the need open through both the previous outcome and the new start deadline.
        await expect.poll(() => Date.now() - next.updatedAt).toBeGreaterThan(1300);
        expect((await session()).blocker?.kind).toBe("dependency");
        expect(speaker.acceptedStarts).toBe(3);
        const clear = await request.post(daemon.baseURL + "/mcp/blocker/clear", { headers, data: caller });
        expect(await clear.json()).toMatchObject({ cleared: true });
        console.log("Cleared the blocker after the previous turn's grace expired");
        expect(await listen("the deferred previous outcome")).toBe("My previous turn has ended.");
        await expect.poll(async () => (await state()).speech.job).toBeNull();
        expect(speaker.audioCount).toBe(4);
        return;
      }
      // The fake-clock tests own the exact grace boundary. A slow Stop can
      // legitimately produce the idle wording before the next hook arrives.
      const outcome = transition === "after idle" ? "My turn has ended." : transition === "directly" ?
        "My previous turn has ended." : expect.stringMatching(/^My (previous )?turn has ended\.$/u);
      const firstLine = await listen();
      if (firstLine !== "I’m on it.") expect(await listen("the next start")).toBe("I’m on it.");
      await steer("Second");
      expect(await listen("the same milestone in the next cycle")).toBe("The compiler checks passed.");
      expect(playback.slice(2)).toEqual([outcome, "I’m on it.", "The compiler checks passed."]);
      expect(speaker.audioCount).toBe(5);
    } finally {
      writeFileSync(join(daemon.recordDir, "e2e-release-held-turn"), "");
      keys.stop();
      await speaker.exit();
    }
  });
}

test("a busy SDK reads one steer, speaks one milestone and one verified result across both layouts", async ({ dashboard: page, daemon, request }) => {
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

    // The fixture holds the same turn open through the live milestone.
    const session = await holdOrdinaryWork(request, api, finch.id);
    await hear(2, "I’m on it.");
    const words = "Check the live fixture build status";
    await keys.set(true);
    await expect.poll(() => speaker.capturing).toBe(true);
    const hold = await speaker.beginHold();
    expect(await hold.finish(words, await keys.set(false))).toBe(true);
    const verdict = join(daemon.recordDir, "milestone-held");
    await expect.poll(() => existsSync(verdict), { timeout: 25_000 }).toBe(true);
    expect(readFileSync(verdict, "utf8")).toBe("duplicate refused");
    await hear(3, "The compiler checks passed.");
    const busy = await session();
    expect(busy.state).toBe("working");
    expect(busy.pendingTurns).toEqual([]);
    await expect.poll(async () => (await session()).steerReceipts?.length).toBe(1);
    const requestId = (await session()).steerReceipts![0].steerId;
    expect((await state()).conversation).toEqual(active);
    await expect(page.locator(".vi-conversation")).toContainText("Conversation with Finch");
    await capture("voice-conversation-work", page.locator("body"), "console");
    await put("ui/config", { layout: "board" });
    await page.reload();
    await page.locator("main.board .tile").filter({ hasText: "Finch on builds" }).first().click();
    await expect(page.locator(".vi-conversation")).toContainText("Conversation with Finch");
    writeFileSync(join(daemon.recordDir, "e2e-release-held-turn"), "");
    await hear(4, "The build passed.");
    await expect.poll(async () => (await session()).state).toBe("idle");
    const spoken = page.getByRole("article").filter({ has: page.getByText("Spoken", { exact: true }), hasText: words });
    await expect(spoken).toHaveCount(1);
    await expect(spoken.getByText(words, { exact: true })).toBeVisible();
    await spoken.getByText("What the agent received", { exact: true }).click();
    const received = spoken.locator(".review-received-text");
    await expect(received).toContainText("Push-to-talk conversation.");
    expect((await received.innerText()).split("\n\n")[0]).toBe(words);
    await spoken.getByText("What the agent received", { exact: true }).click();
    const written = page.getByText(/The fixture finished all four checks/).first();
    await written.scrollIntoViewIfNeeded();
    await expect(written).toBeInViewport();
    expect(withDaemonDb(daemon, db => db.prepare(`
      SELECT session_id, request_id, answer_policy, final_record_id, final_evidence
      FROM operator_request_deliveries WHERE channel = 'voice'
    `).all())).toEqual([{
      session_id: finch.id, request_id: requestId, answer_policy: "conversation",
      final_record_id: expect.any(String), final_evidence: expect.stringMatching(/^(exact-prose|receipt)$/),
    }]);
    expect((await state()).conversation).toEqual(active);
    await capture("voice-conversation-work", page.locator("body"), "board");
    expect(speaker.acceptedStarts).toBe(4);
    expect(speaker.audioCount).toBe(4);
    console.log("Finch received the steered words once with conversation guidance. The same request matched a native final without changing generation.");
  } finally {
    writeFileSync(join(daemon.recordDir, "e2e-release-held-turn"), "");
    keys.stop();
    await speaker.exit();
  }
});
