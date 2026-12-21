import { expect, test } from "../fixtures/test.ts";
import { api, seedRoundLimitedRun } from "../fixtures/round-limited-run.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";

test("one Runs grant names the operator and Runs page on the timeline", async ({ dashboard: page, daemon }) => {
  test.setTimeout(180_000);
  await api(daemon, "/api/feature-flags", { kind: "flag", id: "workflow-inbox-cards", enabled: true }, "PUT");
  const { runId } = await seedRoundLimitedRun(page, daemon);
  await page.goto(`${daemon.baseURL}/#/runs/${runId}`);
  await page.locator("header.wf-run-head").getByRole("button", { name: /Grant \d+ more rounds/ }).click();
  await page.getByRole("dialog").getByRole("button", { name: "Grant the rounds" }).click();
  const line = page.locator(".wf-run-timeline li").filter({ hasText: "Grant rounds" });
  await expect(line).toHaveCount(1);
  await expect(line).toContainText("operator via Runs page");
  await line.scrollIntoViewIfNeeded();
  if (process.env.MC_E2E_EVIDENCE) {
    await page.mouse.move(0, 0);
    await line.locator("..").screenshot({ path: artifactsDir("workflow-attention") + "grant.png" });
  }
});
