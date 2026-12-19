import { mkdirSync } from "node:fs";

import { artifactsDir } from "../fixtures/artifacts.ts";
import { expect, test } from "../fixtures/test.ts";

// The backlog autopilot ceiling used to stop at 20, and a refused entry snapped back with no
// word about why. This drives the real popover input: the top of the range saves, one past it
// is refused with a visible reason and the saved value stays put.
test("Max agents accepts the top of its range and explains a value past it", async ({
  dashboard,
  daemon,
}) => {
  const put = await fetch(`${daemon.baseURL}/api/foreman/config`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ enabled: true }),
  });
  expect(put.ok).toBe(true);
  const readMax = async (): Promise<number> => {
    const response = await fetch(`${daemon.baseURL}/api/foreman/config`);
    return ((await response.json()) as { maxSessions: number }).maxSessions;
  };

  await dashboard.getByRole("button", { name: /Foreman - the auto-responder/ }).click();
  const popover = dashboard.getByRole("dialog", { name: "Foreman settings", exact: true });
  const input = popover.getByRole("spinbutton", { name: "Max agents running at once" });
  await expect(input).toBeEnabled();

  // 64 is the new top, and 21 is a value the old cap refused.
  await input.fill("64");
  await expect.poll(readMax).toBe(64);
  await input.blur();
  await expect(input).toHaveValue("64");
  await expect(popover.getByRole("alert").filter({ hasText: "Enter a whole number" })).toHaveCount(0);

  await input.fill("65");
  const message = popover.getByRole("alert").filter({ hasText: "Enter a whole number from 1 through 64." });
  await expect(message).toBeVisible();
  await expect(input).toHaveAccessibleDescription("Enter a whole number from 1 through 64.");
  if (process.env.MC_E2E_EVIDENCE) {
    mkdirSync(artifactsDir("foreman-max-agents"), { recursive: true });
    await popover.screenshot({ path: `${artifactsDir("foreman-max-agents")}rejected-65.png` });
  }
  await input.blur();
  // The entry is put back, but the reason stays on screen and nothing was written.
  await expect(input).toHaveValue("64");
  await expect(message).toBeVisible();
  await expect(input).toHaveAccessibleDescription("Enter a whole number from 1 through 64.");
  expect(await readMax()).toBe(64);

  // Typing again clears the stale reason.
  await input.fill("21");
  await expect(message).toHaveCount(0);
  await expect.poll(readMax).toBe(21);
});
