import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test, expect } from "../fixtures/test.ts";

// Headless mode is the only flag for everything headless. The Workflows and Residents tabs and chat
// in the Claude Code pane ride on it: the residents, transcript and send routes and the
// `home-dispatch-pane-extras-v1` health capability appear and disappear with `headless-mode` alone,
// and Settings > Feature flags offers no second row. The pane's own drawing is covered by
// `headless-pane-surfaces.spec.ts` and `test/home-dispatch-mod-*.test.ts`.

test("headless mode alone opens the extras, and Settings offers no pane extras row", async ({ dashboard: page, context, daemon }) => {
  const token = readFileSync(join(daemon.home, "token"), "utf8").trim();
  const capabilities = async () => ((await (await fetch(`${daemon.baseURL}/api/health`)).json()) as { capabilities: string[] }).capabilities;
  const residents = () => fetch(`${daemon.baseURL}/dispatch/residents?repo=${encodeURIComponent(daemon.repo)}`, { headers: { "x-harness-token": token } });
  const disabled = { error: "This feature is disabled.", feature: "headless-mode" };

  await page.goto(`${daemon.baseURL}/#/settings/feature-flags`);
  const peer = await context.newPage();
  await peer.goto(page.url());
  const headless = (window: typeof page) => window.getByRole("button", { name: /^Headless mode:/ });

  // One row, off: no second headless row exists, and nothing under /dispatch answers.
  await expect(headless(page)).toHaveAttribute("aria-pressed", "false");
  await expect(page.getByRole("button", { name: /^Headless mode pane extras:/ })).toHaveCount(0);
  await expect(page.getByText("Adds the Workflows and Residents tabs")).toHaveCount(0);
  expect(await capabilities()).not.toContain("home-dispatch-v1");
  expect(await capabilities()).not.toContain("home-dispatch-pane-extras-v1");
  expect((await residents()).status).toBe(404);
  expect(await (await residents()).json()).toEqual(disabled);

  // The one switch opens the group and the extras together, in this window and in a second one.
  await headless(page).click();
  await expect(headless(peer)).toHaveAttribute("aria-pressed", "true");
  await expect.poll(capabilities).toContain("home-dispatch-pane-extras-v1");
  expect(await capabilities()).toContain("home-dispatch-v1");
  const open = await residents();
  // No home session is named, so the route answers for itself: 400 from its own handler, not the flag-off 404.
  expect(open.status).toBe(400);
  expect(await open.json()).toEqual({ error: "session is required" });

  // Switching it off closes everything again.
  await headless(peer).click();
  await expect(headless(page)).toHaveAttribute("aria-pressed", "false");
  await expect.poll(capabilities).not.toContain("home-dispatch-pane-extras-v1");
  expect(await (await residents()).json()).toEqual(disabled);
});
