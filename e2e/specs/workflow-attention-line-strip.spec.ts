import { expect, test } from "../fixtures/test.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { api, seedRoundLimitedRun } from "../fixtures/round-limited-run.ts";

test("Review distinguishes a live block from a lost session and restores legacy counts live", async ({ dashboard: page, daemon }) => {
  test.setTimeout(180_000);
  const preview = (enabled: boolean) => api(daemon, "/api/feature-flags",
    { kind: "flag", id: "workflow-inbox-cards", enabled }, "PUT");
  const line = page.getByRole("navigation", { name: "The Line" });
  const review = line.getByRole("button", { name: /^Review,/ });
  const capture = async (name: string) => {
    if (!process.env.MC_E2E_EVIDENCE) return;
    await page.mouse.move(0, 0);
    await line.screenshot({ path: `${artifactsDir("workflow-attention")}${name}.png` });
  };
  const configure = (actor?: string) => page.request.put(daemon.baseURL + "/api/ui/config", {
    headers: actor ? { "x-mission-operation-actor": actor } : {},
    data: { inbox: { workflowRuns: { stallMinutes: 20 } } },
  });
  await preview(false);
  expect((await configure()).status()).toBe(404);
  await preview(true);
  expect((await configure("agent")).status()).toBe(403);
  expect((await configure()).ok()).toBe(true);
  const { runId, sessionId } = await seedRoundLimitedRun(page, daemon);
  const detail = async () => (await api<{ summary: { attention?: { need: string } | null } }>(
    daemon, `/api/workflow-runs/${runId}`)).summary;
  await expect(review).toHaveAttribute("aria-label", /1 needs you/);
  const live = await detail();
  expect(live.attention?.need).toBe("hard");
  const { items } = await api<{ items: Array<{ id: string; attention?: unknown }> }>(daemon, "/api/workflow-runs");
  expect(items.find(run => run.id === runId)?.attention).toEqual(live.attention);
  await capture("live");
  await review.click();
  const drawer = page.getByRole("region", { name: "Review drawer" });
  await expect(drawer).toContainText("1 needs you");
  await expect(drawer.locator(".line-run-row.is-waiting")).toHaveCount(1);
  await review.click();

  await preview(false);
  await expect(review).toHaveAttribute("aria-label", /1 stalled/);
  expect(await detail()).not.toHaveProperty("attention");
  await preview(true);
  await expect(review).toHaveAttribute("aria-label", /1 needs you/);

  await api(daemon, `/api/sessions/${sessionId}/kill`, {});
  await expect(review).toHaveAttribute("aria-label", /1 stalled/, { timeout: 60_000 });
  expect((await detail()).attention).toBeNull();
  await capture("ended");
});
