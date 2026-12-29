import { expect, test } from "../fixtures/test.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { api } from "../fixtures/round-limited-run.ts";

test.use({ legacyInbox: false });

test("Workflow desktop alerts appear with the preview and persist across reloads", async ({ dashboard: page, daemon }) => {
  await page.goto(daemon.baseURL + "/#/settings/inbox");
  const sections = page.getByRole("region", { name: "Inbox sections" });
  const workflowCard = sections.getByRole("button", { name: "Workflow runs", exact: true });
  const alerts = page.getByRole("combobox", { name: "Workflow desktop alerts" });
  await expect(sections.getByRole("button", { name: "Rows to answer", exact: true })).toBeVisible();
  await expect(workflowCard).toHaveCount(0);
  await expect(alerts).toHaveCount(0);
  await api(daemon, "/api/feature-flags", { kind: "flag", id: "workflow-inbox-cards", enabled: true }, "PUT");
  await expect(workflowCard).toBeVisible();
  await workflowCard.click();
  await expect(alerts).toBeVisible();
  await expect(alerts).toHaveAccessibleDescription("Choose which workflow runs can send a desktop alert");
  await expect(alerts).toHaveValue("off");
  for (const [value, label] of [["hard", "Hard blocks"], ["all", "Hard blocks and stalls"]] as const) {
    const saved = page.waitForResponse(response => response.url().endsWith("/api/ui/config")
      && response.request().postData()?.includes('"alerts"') === true);
    await alerts.selectOption({ label });
    expect((await saved).ok()).toBe(true);
    await page.reload();
    await workflowCard.click();
    await expect(alerts).toHaveValue(value);
    await expect(page.getByRole("spinbutton", { name: "Workflow stall threshold in minutes" })).toHaveValue("15");
  }
  if (process.env.MC_E2E_EVIDENCE) {
    await alerts.scrollIntoViewIfNeeded();
    await page.screenshot({ path: artifactsDir("workflow-inbox") + "alerts.png" });
  }

  await api(daemon, "/api/feature-flags", { kind: "flag", id: "inbox-title-bar", enabled: false }, "PUT");
  for (const enabled of [true, false]) {
    await api(daemon, "/api/feature-flags", { kind: "flag", id: "focused-inbox", enabled }, "PUT");
    await page.reload();
    if (enabled) await workflowCard.click();
    await expect(alerts).toBeVisible();
    await expect(alerts).toHaveValue("all");
    await expect(page.getByRole("checkbox", { name: "Workflow runs", exact: true })).toHaveCount(0);
    await expect(page.getByRole("spinbutton", { name: "Workflow stall threshold in minutes" })).toHaveCount(0);
  }
});
