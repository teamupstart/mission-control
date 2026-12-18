import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "../fixtures/test.ts";
import { captureCard, runningAgent, setupCards } from "../fixtures/voice-cards.ts";
import { say, sayAccepted, voiceToken } from "../fixtures/voice.ts";

test.use({ daemonEnv: { NODE_OPTIONS: "--import=" + new URL("../fixtures/daemon-wall-clock-step.mjs", import.meta.url).href } });

test("a new card can still be cancelled after the daemon clock steps back on the same stream", async ({ dashboard: page, daemon }) => {
  await setupCards(page, daemon, 30);
  await runningAgent(page, daemon, "Steve");
  async function cancel(words: string, capturedAt: number) {
    expect(await (await say(daemon, "Steve, " + words, { capturedAt })).json()).toEqual({ accepted: true });
    const card = page.getByRole("status").filter({ hasText: words });
    const ack = page.waitForResponse(res => res.url().endsWith("/cancel") && res.request().method() === "POST");
    await card.getByRole("button", { name: "Cancel", exact: true }).click({ timeout: 10_000 });
    expect((await ack).ok()).toBe(true);
    await expect(card.getByRole("button", { name: "Cancel", exact: true })).toHaveCount(0);
    await expect(page.getByRole("status").filter({ hasText: "Cancelled" }).last()).toBeVisible();
  }
  await cancel("establish the original clock", Date.now());
  writeFileSync(join(daemon.home, "step-daemon-clock-back"), "");
  const response = await page.request.head(daemon.baseURL + "/api/voice/config");
  const shifted = Number(response.headers()["x-voice-server-time-ms"]);
  expect(Date.now() - shifted).toBeGreaterThanOrEqual(60_000);
  await cancel("verify clock recovery", shifted);
});

test("a named checkbox answer with an indeterminate capture time shows a clock notice", async ({ dashboard: page, daemon }) => {
  await setupCards(page, daemon);
  const steve = await runningAgent(page, daemon, "Steve");
  const title = "Which checks should run?";
  const filed = await page.request.post(daemon.baseURL + "/mcp/reviews", { headers: { "x-harness-token": voiceToken(daemon) },
    data: { kind: "input", env: {}, cwd: steve.cwd, title, body: title, decisions: [{ id: "checks", question: title,
      multiSelect: true, options: [{ id: "build", label: "Build" }, { id: "lint", label: "Lint" }] }] } });
  expect(filed.ok(), await filed.text()).toBe(true);
  const { id } = await filed.json();
  const capturedAt = Date.now();
  writeFileSync(join(daemon.home, "step-daemon-clock-back"), "500");
  await sayAccepted(daemon, "Steve, select A B", { capturedAt });

  await expect(page.getByText("The clock changed during capture. Say your answer again.", { exact: true })).toBeVisible();
  await expect(page.getByRole("button", { name: "Send now" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Submit now" })).toHaveCount(0);
  expect((await (await page.request.get(daemon.baseURL + "/api/reviews/" + id)).json()).status).toBe("pending");
  await captureCard(page, "checkbox-question-capture-clock-notice");
});
