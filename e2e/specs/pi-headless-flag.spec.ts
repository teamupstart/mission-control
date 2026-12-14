import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test, expect } from "../fixtures/test.ts";

// Pi headless mode's preview flag: its Settings row appears with its description, and switching it
// opens and closes Pi registrations at the daemon live, while a Claude Code registration is
// unaffected. The Pi surfaces themselves are terminal UI, covered by `test/pi-headless-*.test.ts`.

test("pi headless mode: its Settings row gates a Pi session's registration live", async ({ dashboard: page, daemon }) => {
  const token = readFileSync(join(daemon.home, "token"), "utf8").trim();
  const register = (harness: "pi" | "claude", sessionId: string) => fetch(`${daemon.baseURL}/dispatch/sessions`, {
    method: "POST",
    headers: { "x-harness-token": token, "content-type": "application/json" },
    body: JSON.stringify({
      sessionId, harness, cwd: daemon.repo, clientVersion: "0.0.0", source: "resume", entrypoint: "cli",
      interactive: true, beforeFirstPrompt: false, launcherDisabled: false, launcherMenu: true,
    }),
  });

  await page.goto(`${daemon.baseURL}/#/settings/feature-flags`);
  const headless = page.getByRole("button", { name: /^Headless mode:/ });
  const pi = page.getByRole("button", { name: /^Pi headless mode:/ });
  await expect(pi).toHaveAttribute("aria-pressed", "false");
  await expect(page.getByText("Shows the Mission Control banner, task launcher and inbox in Pi sessions you start yourself", { exact: false })).toBeVisible();

  // Headless mode on, Pi's flag still off: the Pi registration is the flag-off answer, Claude's is not.
  if ((await headless.getAttribute("aria-pressed")) !== "true") await headless.click();
  await expect(headless).toHaveAttribute("aria-pressed", "true");
  await expect.poll(async () => (await register("pi", "pi-e2e-1")).status).toBe(404);
  expect(await (await register("pi", "pi-e2e-1")).json()).toEqual({ error: "This feature is disabled.", feature: "pi-headless" });
  expect((await register("claude", "claude-e2e-1")).status).toBe(200);

  // On: the Pi session registers, with no restart.
  await pi.click();
  await expect(pi).toHaveAttribute("aria-pressed", "true");
  await expect.poll(async () => (await register("pi", "pi-e2e-2")).status).toBe(200);

  // Off again: refused again.
  await pi.click();
  await expect(pi).toHaveAttribute("aria-pressed", "false");
  await expect.poll(async () => (await register("pi", "pi-e2e-3")).status).toBe(404);
});
