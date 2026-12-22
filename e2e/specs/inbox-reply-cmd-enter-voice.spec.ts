import { expect } from "../fixtures/test.ts";
import { beSpeaker } from "../fixtures/voice.ts";
import { api, enable, fileCuedTypedRequests, openInbox, prepare, repliesGroup, replyState, send, test } from "../fixtures/voice-replies.ts";

/**
 * What is at stake: with a real voice listener behind the Inbox, Cmd+Enter (Meta+Enter) and
 * Ctrl+Enter press Mark read on a Reply whatever it is doing: with Play focused and never pressed,
 * while its audio is playing (Stop focused, the listener holding the playback open), and after Play
 * was stopped, and the exact next Reply opens each time. Play itself is never bound: starting audio
 * is click-only.
 *
 * Real daemon, routes and SSE, the built dashboard, the fake Claude agent's spoken adapter probe and
 * the supervised fixture listener (`voice-replies.ts`). No model is called.
 */

test("Meta+Enter and Ctrl+Enter mark a Reply read with Play focused, while it is playing, and after Play was stopped, and open the exact next Reply each time", async ({ dashboard: page, daemon }) => {
  test.setTimeout(240_000);
  await enable(daemon);
  await fileCuedTypedRequests(daemon);
  // The listener holds each playback open until it is stopped, so "while it plays" is a state the
  // spec sits in, not a race against a short clip.
  const speaker = await beSpeaker(daemon, { holdPlayback: true });
  try {
    const { session } = await prepare(page, daemon);
    const ids: string[] = [];
    for (const text of ["Fix CI for the spoken adapter probe.", "Fix CI for the spoken adapter probe, again.", "Fix CI for the spoken adapter probe, once more."]) {
      const id = await send(daemon, session, text);
      await expect.poll(() => replyState(daemon, id), { timeout: 30_000 }).toBe("filed");
      ids.push(id);
    }
    const inbox = await openInbox(page);
    const list = repliesGroup(inbox);
    await expect(list.getByRole("option")).toHaveCount(3);
    const pane = inbox.getByRole("region", { name: "Selected item" });
    const card = (id: string) => inbox.locator(`article[data-voice-id="${id}"]`);
    const play = (id: string) => card(id).getByRole("button", { name: "Play this reply" });
    const stop = (id: string) => card(id).getByRole("button", { name: "Stop playing this reply" });
    const [first, second, third] = ids as [string, string, string];
    // A Reply marked read leaves the inbox and the to read figure, and its agent's answer stays in the
    // conversation: the transcript keeps every answer, and the conversation view still shows it.
    const answers = async () => ((await api<{ messages?: { role: string; text: string }[] }>(daemon,
      "/api/sessions/" + encodeURIComponent(session.id) + "/transcript")).messages ?? [])
      .filter((message) => message.role === "assistant" && message.text.includes("The probe passed")).length;
    const toReadFigure = page.locator("button.pulse-seg", { hasText: "to read" }).locator(".pulse-n");
    await expect(toReadFigure).toHaveText("3");
    const answersBefore = await answers();
    expect(answersBefore).toBeGreaterThanOrEqual(3);

    // 1. The inbox opens on the oldest Reply. With Play focused and never pressed, Meta+Enter marks
    //    it read and the very next Reply opens, selected, with no manual reselection.
    await expect(card(first)).toBeVisible();
    await expect(play(first)).toBeEnabled();
    await expect(play(first)).not.toHaveAttribute("data-dialog-default", "true");
    await play(first).focus();
    await expect(play(first)).toBeFocused();
    await page.keyboard.press("Meta+Enter");
    await expect.poll(() => replyState(daemon, first)).toBe("handled");
    await expect(toReadFigure).toHaveText("2");
    expect(await answers(), "the marked Reply's answer is still in its conversation").toBe(answersBefore);
    await expect(card(second)).toBeVisible();
    await expect(list.getByRole("option", { selected: true })).toHaveCount(1);
    expect(replyState(daemon, second)).toBe("filed");

    // 2. While the second Reply is playing: Stop is showing at the keypress, and Ctrl+Enter marks it
    //    read (playing never did) and the third opens.
    const played = speaker.audioCount;
    await play(second).click();
    await expect.poll(() => speaker.audioCount, { timeout: 30_000 }).toBe(played + 1);
    await expect(stop(second)).toBeVisible();
    expect(replyState(daemon, second)).toBe("filed");
    await stop(second).focus();
    await expect(stop(second)).toBeFocused();
    await page.keyboard.press("Control+Enter");
    await expect.poll(() => replyState(daemon, second)).toBe("handled");
    await expect(card(third)).toBeVisible();
    expect(replyState(daemon, third)).toBe("filed");

    // 3. The third: Play pressed, then stopped, then Meta+Enter from the pane marks it read, and as
    //    the last entry the inbox closes.
    await expect(play(third)).toBeEnabled({ timeout: 30_000 });
    await play(third).click();
    await expect(stop(third)).toBeVisible({ timeout: 30_000 });
    await stop(third).click();
    await expect(play(third)).toBeVisible({ timeout: 30_000 });
    expect(replyState(daemon, third)).toBe("filed");
    await pane.focus();
    await page.keyboard.press("Meta+Enter");
    await expect.poll(() => replyState(daemon, third)).toBe("handled");
    await expect(inbox).toBeHidden();
    // Nothing is left to read, and the three answers are still in the agent's conversation.
    await expect(page.locator("button.pulse-seg", { hasText: "to read" })).toHaveCount(0);
    expect(await answers()).toBe(answersBefore);
    await page.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row").first().click();
    await expect(page.locator(".console-detail").getByText("The probe passed.").first()).toBeVisible({ timeout: 30_000 });
  } finally { await speaker.exit(); }
});
