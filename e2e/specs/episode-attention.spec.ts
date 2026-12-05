import { test, expect } from "../fixtures/test.ts";
import { api } from "../fixtures/session-control.ts";
import type { ManagedEpisodeView, RecoveryCheckoutView } from "../../src/shared/types.ts";

const closed: ManagedEpisodeView = {
  id: "resident", name: "Sidekick", sessionId: "resident", taskId: null, state: "ended",
  disposition: "Ended without shipping", refusal: null, holdReason: null, receiptPending: false,
  deliveryOutcome: null, observedPrState: null, checkouts: [],
};

test("Board clears Session history after a read error when only closed Sidekick remains", async ({ dashboard: page, daemon }) => {
  await api(daemon, "/api/ui/config", { layout: "board" }, "PUT");
  let available = false;
  await page.route("**/api/managed-episodes", route => available
    ? route.fulfill({ json: [closed] })
    : route.fulfill({ status: 503 }));
  await page.goto(daemon.baseURL);
  const history = page.getByRole("region", { name: "Managed session history" });
  await expect(history.getByRole("alert")).toContainText("Could not load session history");
  available = true;
  await expect(history.getByRole("alert")).toHaveCount(0, { timeout: 15000 });
  await expect(history).toHaveCount(0);
});

test("Board history drops resolved episodes and disappears after the last checkout returns", async ({ dashboard: page, daemon }) => {
  const held: RecoveryCheckoutView = {
    path: "/held", repoRoot: "/repo", state: "no-changes", returnState: "held", reason: null,
    itemId: null, baseOid: null, expiresAt: null, expiresInMs: null, restores: [], returnReason: null,
  };
  const saved: RecoveryCheckoutView = { ...held, path: "/saved", state: "saved", returnState: "returned",
    itemId: "snapshot", expiresAt: Date.now() + 60000, expiresInMs: 60000 };
  let rows: ManagedEpisodeView[] = [closed,
    { ...closed, id: "resume", name: "Interrupted session", state: "recoverable" },
    { ...closed, id: "return", name: "Held checkout", checkouts: [held.path], recovery: [held] },
    { ...closed, id: "diff", name: "Saved changes", checkouts: [saved.path], recovery: [saved] },
  ];
  await api(daemon, "/api/ui/config", { layout: "board" }, "PUT");
  await page.route("**/api/managed-episodes", route => route.fulfill({ json: rows }));
  await page.goto(daemon.baseURL);
  const history = page.getByRole("region", { name: "Managed session history" });
  const cards = history.getByRole("article");
  await expect(cards).toHaveCount(3);
  for (const action of ["Resume", "Complete"]) {
    await expect(cards.filter({ hasText: "Interrupted session" }).getByRole("button", { name: action, exact: true })).toBeVisible();
  }
  await expect(cards.filter({ hasText: "Held checkout" }).getByRole("button", { name: "Retry return" })).toBeVisible();
  await expect(cards.filter({ hasText: "Saved changes" }).getByRole("button", { name: "Restore", exact: true })).toBeVisible();
  await expect(history.getByText("Sidekick")).toHaveCount(0);
  await history.screenshot({ path: test.info().outputPath("outstanding.png") });

  rows = [closed, { ...rows[2]!, recovery: [{ ...held, returnState: "returned" }] }];
  await expect(history).toHaveCount(0, { timeout: 15000 });
  await page.screenshot({ path: test.info().outputPath("resolved.png") });
});
