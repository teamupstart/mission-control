import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { artifactsDir } from "../fixtures/artifacts.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { openShaperDetails } from "../fixtures/shaping-details.ts";
import { expect, test } from "../fixtures/test.ts";
import { connectionId } from "../../src/server/shaping/sign-in/connection.ts";
import { SIGN_IN_PAGE_FAILURES, SIGN_IN_PAGE_TEXT } from "../../src/server/shaping/sign-in/callback-page.ts";
import { startFakeOAuthServer, type FakeOAuthServer } from "../../test/fixtures/fake-oauth-server.mjs";

/**
 * The one sign-in cached guidance refuses: the integration is on for a signed-in selector, and an
 * earlier account's cache epoch can neither be replaced nor removed, so keeping the new sign-in
 * would let it reach the earlier account's cache after a restart. The daemon, its sign-in service,
 * the guidance cache on disk and the browser's callback page are real; the authorization server is
 * the suite's loopback fake. No token leaves this machine.
 */

const EVIDENCE = process.env.MC_E2E_EVIDENCE ? artifactsDir("guidance-sign-in-not-kept") : null;
const json = { "content-type": "application/json" };
const SCOPE = "mcp:context";

async function put(daemon: DaemonHandle, path: string, body: unknown): Promise<void> {
  const response = await fetch(`${daemon.baseURL}${path}`, { method: "PUT", headers: json, body: JSON.stringify(body) });
  expect(response.ok, await response.clone().text()).toBe(true);
}

let fake: FakeOAuthServer;
test.beforeEach(async () => { fake = await startFakeOAuthServer(); });
test.afterEach(async () => { await fake.close(); });

test("a sign-in whose earlier account's cache epoch can neither be replaced nor removed is not kept, and the page says why", async ({ dashboard: page, daemon }) => {
  // The refusal is made by file modes, which root ignores: there the daemon could replace the epoch.
  test.skip(process.getuid?.() === 0, "file modes do not bind root, so the cache folder cannot be made unwritable");
  test.setTimeout(120_000);
  await put(daemon, "/api/feature-flags", { kind: "flag", id: "task-shaping", enabled: true });
  await put(daemon, "/api/feature-flags", { kind: "flag", id: "shaper-sign-in", enabled: true });
  await put(daemon, "/api/feature-flags", { kind: "flag", id: "guidance-matching", enabled: true });
  await put(daemon, "/api/shaping", { kind: "upsert", shaper: {
    id: "signed-guidance", label: "Signed guidance", stage: "select",
    transport: { type: "mcp", tool: "get_guidance", server: { type: "http", url: fake.resourceUrl, headers: {}, auth: { type: "oauth", scope: SCOPE } } },
    guidanceMatching: { enabled: true, versionsTool: "list_versions", nodesTool: "list_guidance_nodes" },
  } });

  // An earlier account's epoch, in a cache folder the daemon can read but neither write to nor remove from.
  const cache = join(daemon.home, "cache", "guidance");
  mkdirSync(cache, { recursive: true, mode: 0o700 });
  const connection = connectionId({ url: fake.resourceUrl, scope: SCOPE, issuer: null });
  writeFileSync(join(cache, `sign-in-${connection}.json`), JSON.stringify({ store: 1, connection, epoch: "a".repeat(64), generation: null }), { mode: 0o600 });
  chmodSync(cache, 0o500);
  try {
    await page.goto(`${daemon.baseURL}/#/settings/task-shaping`);
    await openShaperDetails(page, "Signed guidance");
    const row = page.getByRole("region", { name: "Task shaping" }).getByRole("group", { name: "Signed guidance", exact: true });
    const signIn = row.getByRole("group", { name: "Sign-in for Signed guidance" });
    await expect(signIn).toContainText("Not signed in.");

    const opened = page.waitForEvent("popup");
    await page.getByRole("button", { name: "Sign in Signed guidance" }).click();
    const tab = await opened;
    await expect(tab.getByRole("heading", { name: SIGN_IN_PAGE_TEXT.notFinished })).toBeVisible({ timeout: 30_000 });
    await expect(tab.getByText(SIGN_IN_PAGE_FAILURES.not_kept.split(".")[0]!)).toBeVisible();
    expect(tab.url().startsWith(`${daemon.baseURL}/api/shaping/sign-in/callback?`)).toBe(true);
    if (EVIDENCE) {
      mkdirSync(EVIDENCE, { recursive: true });
      await tab.screenshot({ path: `${EVIDENCE}not-kept-page.png` });
      console.log("CAPTURED e2e/.artifacts/guidance-sign-in-not-kept/not-kept-page.png");
    }
    await tab.close();

    // Nothing was kept: the row is back to not signed in, and the tokens that arrived were revoked.
    await expect(signIn).toContainText("Not signed in.", { timeout: 30_000 });
    await expect(page.getByRole("button", { name: "Sign in Signed guidance" })).toBeVisible();
    expect(fake.requests.some((request) => request.path === "/revoke"), "the received tokens were revoked").toBe(true);
  } finally {
    chmodSync(cache, 0o700);
  }
});
