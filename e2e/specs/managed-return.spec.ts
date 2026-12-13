import { execFileSync } from "node:child_process";
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, writeFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import { test, expect } from "../fixtures/test.ts";
import { api, dispatch } from "../fixtures/session-control.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";
import { expectCheckoutStatus } from "../fixtures/session-history.ts";
import type { ManagedEpisodeView } from "../../src/shared/types.ts";

// The mixed-episode bundle admits the primary checkout and installs the isolated test reader, so
// the episode is enrolled and its recovery diff is saved. Return then runs against the real
// production provider adapter, which cannot fence writers on this ordinary filesystem.
test.use({ daemonEnv: { MC_E2E_TERMINAL_BOUNDARY: "1", MC_E2E_MIXED_EPISODE: "1", MISSION_RECOVERY_POLL_MS: "500" } });

const ORDINARY_HOLD = "This checkout is on an ordinary shared filesystem, which cannot block writes through files that are already open.";
// The hold separates the saved snapshot from what the checkout holds now, and asks for later
// writes to be stopped and kept before the operator removes the checkout.
const SAVED_SNAPSHOT = "Its recovery diff is a snapshot from when the session ended; anything written since then exists only in this checkout.";
const PRESERVE_LATER = "Stop anything still writing to it, then inspect the checkout and keep any later changes before you remove it yourself.";
const SAVED_NEXT_STEPS = `${SAVED_SNAPSHOT} ${PRESERVE_LATER} Restore the snapshot if you need that earlier state.`;
const CLEAN_NEXT_STEPS = `It had no unsaved work when the session ended, so there is no recovery diff; anything written since then exists only in this checkout. ${PRESERVE_LATER}`;

test("an ended session's checkout stays visibly held on ordinary storage, and Retry return keeps every byte", async ({ dashboard: page, daemon }) => {
  test.setTimeout(120000);
  await api(daemon, "/api/feature-flags", { kind: "flag", id: "managed-session-completion", enabled: true }, "PUT");
  const evidence = process.env.MC_E2E_EVIDENCE ? artifactsDir("managed-return") : null;
  if (evidence) mkdirSync(evidence, { recursive: true });

  const session = await dispatch(daemon, "Guarded return hold");
  const episodeId = session.managedEpisode!.id;
  const cwd = session.cwd!;
  const git = (...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
  writeFileSync(join(cwd, "unfinished.txt"), "unfinished work\n");
  // Left open, as an editor or guest might hold it, across the end request and the return.
  const handle = openSync(join(cwd, "unfinished.txt"), "r+");

  await api(daemon, `/api/managed-episodes/${encodeURIComponent(episodeId)}/end`,
    { expectedSessionId: session.id, expectedTaskId: session.task!.id, expectedDisposition: "Ended without shipping" });
  const view = async () => (await api(daemon, "/api/managed-episodes") as ManagedEpisodeView[]).find(e => e.id === episodeId);
  await expect.poll(async () => {
    const recovery = (await view())?.recovery?.[0];
    return [recovery?.state, recovery?.returnState];
  }, { timeout: 60000 }).toEqual(["saved", "held"]);
  expect((await view())!.recovery![0]!.returnReason).toContain(ORDINARY_HOLD);

  // A write through the already open handle after the hold lands in the kept checkout.
  writeSync(handle, "late bytes from an open handle\n", 0);
  closeSync(handle);
  const before = { status: git("status", "--porcelain=v1", "--untracked-files=all"), head: git("rev-parse", "HEAD") };

  await api(daemon, "/api/ui/config", { layout: "board" }, "PUT");
  await page.goto(daemon.baseURL);
  const entry = page.getByRole("region", { name: "Managed session history" }).getByRole("article").filter({ hasText: "Guarded return hold" });
  const checkout = entry.getByRole("group", { name: `Recovery for ${cwd}` });
  await expectCheckoutStatus(checkout, { path: cwd, flag: "Held for guarded recovery", diff: "Recovery diff saved · Expires" });
  await expect(checkout).toContainText(`Return held: ${ORDINARY_HOLD}`);
  // Next steps the operator can take: this checkout has a saved diff and a Restore control.
  await expect(checkout).toContainText(SAVED_NEXT_STEPS);
  await expect(checkout).not.toContainText("moving the pool");
  // The late write above is not in the saved diff: the hold must not tell the operator that
  // restoring the snapshot and deleting the checkout is safe, only to keep later changes first.
  expect(readFileSync(join(cwd, "unfinished.txt"), "utf8")).toContain("late bytes from an open handle");
  await expect(checkout).toContainText("anything written since then exists only in this checkout");
  await expect(checkout).toContainText("keep any later changes before you remove it yourself");
  await expect(checkout).not.toContainText("Restore the work from its recovery diff, then remove the checkout");
  await expect(checkout.getByRole("button", { name: "Restore" })).toBeVisible();
  if (evidence) await entry.screenshot({ path: join(evidence, "return-held-v4.png") });

  // Clear the stored hold behind the daemon's back. The periodic pass backs off for minutes after
  // a hold, so only a Retry that reaches the provider again can bring the hold back; a route that
  // echoed the stored view would answer "pending" with no reason. The page's history reads wait
  // until the Retry response arrives: a poll answered in between would see "pending" and take the
  // Retry return button away before the click lands.
  let releaseHistory!: () => void;
  const historyHeld = new Promise<void>(resolve => { releaseHistory = resolve; });
  const historyRead = (url: URL) => url.pathname === "/api/managed-episodes";
  await page.route(historyRead, async route => { await historyHeld; await route.continue(); });
  withDaemonDb(daemon, db => db.prepare("UPDATE managed_episode_checkouts SET return_hold=NULL WHERE episode_id=?").run(episodeId));
  expect((await view())!.recovery![0]).toMatchObject({ returnState: "pending", returnReason: null });

  const retried = page.waitForResponse(r => new URL(r.url()).pathname === `/api/managed-episodes/${episodeId}/return`);
  await checkout.getByRole("button", { name: "Retry return" }).click();
  const response = await retried;
  releaseHistory();
  // The Retry's own refresh can be held here; wait for that handler to continue it. A plain unroute
  // hands the held read on first, and the handler's continue then throws "already handled".
  await page.unrouteAll({ behavior: "wait" });
  expect(response.status()).toBe(200);
  const body = await response.json() as { ok: boolean; recovery: ManagedEpisodeView["recovery"] };
  expect(body.ok).toBe(true);
  expect(body.recovery![0]).toMatchObject({ returnState: "held" });
  expect(body.recovery![0]!.returnReason).toContain(ORDINARY_HOLD);
  expect((await view())!.recovery![0]!.returnReason).toContain(ORDINARY_HOLD);
  await expect(checkout).toContainText(`Return held: ${ORDINARY_HOLD}`);
  await expect(checkout.getByRole("button", { name: "Retry return" })).toBeEnabled();
  await expect(checkout).not.toContainText("Returned");
  await expect(entry.getByRole("alert")).toHaveCount(0);

  // Nothing was reset or removed: the checkout, its files and its Git state are exactly as left.
  expect(existsSync(cwd)).toBe(true);
  expect(readFileSync(join(cwd, "unfinished.txt"), "utf8")).toBe("late bytes from an open handle\n");
  expect(git("status", "--porcelain=v1", "--untracked-files=all")).toBe(before.status);
  expect(git("rev-parse", "HEAD")).toBe(before.head);
  await page.mouse.move(0, 0);
  await expect(page.getByRole("tooltip")).toHaveCount(0);
  await entry.screenshot({ path: test.info().outputPath("return-held-after-retry.png") });
  if (evidence) await entry.screenshot({ path: join(evidence, "return-held-after-retry-v4.png") });
});

test("a returned checkout shows Returned at its original path, offers no Retry return, and keeps Restore while its diff is valid", async ({ dashboard: page, daemon }) => {
  test.setTimeout(120000);
  await api(daemon, "/api/feature-flags", { kind: "flag", id: "managed-session-completion", enabled: true }, "PUT");
  const evidence = process.env.MC_E2E_EVIDENCE ? artifactsDir("managed-return") : null;
  if (evidence) mkdirSync(evidence, { recursive: true });

  const session = await dispatch(daemon, "Guarded return settled");
  const episodeId = session.managedEpisode!.id;
  const cwd = session.cwd!;
  writeFileSync(join(cwd, "unfinished.txt"), "unfinished work\n");
  await api(daemon, `/api/managed-episodes/${encodeURIComponent(episodeId)}/end`,
    { expectedSessionId: session.id, expectedTaskId: session.task!.id, expectedDisposition: "Ended without shipping" });
  const view = async () => (await api(daemon, "/api/managed-episodes") as ManagedEpisodeView[]).find(e => e.id === episodeId);
  await expect.poll(async () => (await view())?.recovery?.[0]?.state, { timeout: 60000 }).toBe("saved");

  // No deployed provider can settle a return (admission is closed), so this is a returned fixture:
  // the exact row change the coordinator's settlement commits, which tombstones `path` and keeps
  // the original spelling in `released_path`.
  withDaemonDb(daemon, db => db.prepare(`UPDATE managed_episode_checkouts SET return_state='returned', returned_at=?, return_hold=NULL,
    released_path=path, path='returned:' || episode_id || ':' || repo_root WHERE episode_id=?`).run(Date.now(), episodeId));
  expect((await view())!.recovery![0]).toMatchObject({ path: cwd, returnState: "returned", returnReason: null, state: "saved" });

  await api(daemon, "/api/ui/config", { layout: "board" }, "PUT");
  await page.goto(daemon.baseURL);
  const entry = page.getByRole("region", { name: "Managed session history" }).getByRole("article").filter({ hasText: "Guarded return settled" });
  const checkout = entry.getByRole("group", { name: `Recovery for ${cwd}` });
  await expectCheckoutStatus(checkout, { path: cwd, flag: "Returned", diff: "Recovery diff saved · Expires" });
  await expect(checkout).not.toContainText("Held for guarded recovery");
  await expect(checkout).not.toContainText("Return held");
  await expect(checkout.getByRole("button", { name: "Retry return" })).toHaveCount(0);
  await expect(checkout.getByRole("button", { name: "Restore" })).toBeVisible();
  await checkout.getByRole("button", { name: "Restore" }).click();
  await expect(checkout.getByRole("button", { name: "Restore to separate checkout" })).toBeEnabled();
  await checkout.getByRole("button", { name: "Cancel" }).click();
  await page.mouse.move(0, 0);
  await expect(page.getByRole("tooltip")).toHaveCount(0);
  if (evidence) await entry.screenshot({ path: join(evidence, "returned-v4.png") });

  await checkout.getByRole("button", { name: "Restore", exact: true }).click();
  await checkout.getByRole("textbox", { name: "Restore destination" }).fill(join(daemon.home, "restored-work"));
  await checkout.getByRole("button", { name: "Restore to separate checkout" }).click();
  await expect(page.getByRole("region", { name: "Managed session history" })).toHaveCount(0);
  expect((await view())?.recovery?.[0]?.restores).toContainEqual(expect.objectContaining({ state: "completed" }));
});

test("a failed Retry return request shows its error, keeps the checkout held, and lets Retry return run again", async ({ dashboard: page, daemon }) => {
  test.setTimeout(120000);
  await api(daemon, "/api/feature-flags", { kind: "flag", id: "managed-session-completion", enabled: true }, "PUT");
  const evidence = process.env.MC_E2E_EVIDENCE ? artifactsDir("managed-return") : null;
  if (evidence) mkdirSync(evidence, { recursive: true });

  const session = await dispatch(daemon, "Guarded return retry failure");
  const episodeId = session.managedEpisode!.id;
  const cwd = session.cwd!;
  writeFileSync(join(cwd, "unfinished.txt"), "unfinished work\n");
  await api(daemon, `/api/managed-episodes/${encodeURIComponent(episodeId)}/end`,
    { expectedSessionId: session.id, expectedTaskId: session.task!.id, expectedDisposition: "Ended without shipping" });
  const view = async () => (await api(daemon, "/api/managed-episodes") as ManagedEpisodeView[]).find(e => e.id === episodeId);
  await expect.poll(async () => {
    const recovery = (await view())?.recovery?.[0];
    return [recovery?.state, recovery?.returnState];
  }, { timeout: 60000 }).toEqual(["saved", "held"]);

  await api(daemon, "/api/ui/config", { layout: "board" }, "PUT");
  await page.goto(daemon.baseURL);
  const entry = page.getByRole("region", { name: "Managed session history" }).getByRole("article").filter({ hasText: "Guarded return retry failure" });
  const checkout = entry.getByRole("group", { name: `Recovery for ${cwd}` });
  const retry = checkout.getByRole("button", { name: "Retry return" });
  await expect(checkout).toContainText(`Return held: ${ORDINARY_HOLD}`);
  await expect(retry).toBeEnabled();

  // The daemon refuses the request. It is held at the network boundary until the button shows the
  // request in flight, then answered with an error.
  const returnPath = `/api/managed-episodes/${episodeId}/return`;
  let release!: () => void;
  const answered = new Promise<void>(resolve => { release = resolve; });
  let intercepted = 0;
  await page.route(url => url.pathname === returnPath, async route => {
    intercepted += 1;
    await answered;
    await route.fulfill({ status: 503, contentType: "application/json", body: JSON.stringify({ ok: false, error: "The daemon could not run the return guards right now." }) });
  });
  await retry.click();
  await expect(checkout.getByRole("button", { name: "Retrying…" })).toBeDisabled();
  release();
  await expect(checkout.getByRole("alert")).toHaveText("The daemon could not run the return guards right now.");
  await expect(retry).toBeEnabled();
  await expect(checkout).toContainText("Held for guarded recovery");
  await expect(checkout).toContainText(`Return held: ${ORDINARY_HOLD}`);
  await expect(checkout).not.toContainText("Returned");
  expect((await view())!.recovery![0]).toMatchObject({ returnState: "held", path: cwd });
  expect(intercepted).toBe(1);

  // A request that never reaches the daemon shows the browser's failure and recovers the same way.
  await page.unroute(url => url.pathname === returnPath);
  await page.route(url => url.pathname === returnPath, route => route.abort("connectionrefused"));
  await retry.click();
  await expect(checkout.getByRole("alert")).not.toHaveText("The daemon could not run the return guards right now.");
  await expect(checkout.getByRole("alert")).not.toBeEmpty();
  await expect(retry).toBeEnabled();
  await expect(checkout).toContainText(`Return held: ${ORDINARY_HOLD}`);
  await page.mouse.move(0, 0);
  await expect(page.getByRole("tooltip")).toHaveCount(0);
  if (evidence) await entry.screenshot({ path: join(evidence, "return-retry-failed-v2.png") });

  // With the network restored, Retry return reaches the daemon again: the error clears and the
  // ordinary-storage hold is renewed.
  await page.unrouteAll();
  const retried = page.waitForResponse(r => new URL(r.url()).pathname === returnPath);
  await retry.click();
  expect((await retried).status()).toBe(200);
  await expect(checkout.getByRole("alert")).toHaveCount(0);
  await expect(retry).toBeEnabled();
  await expect(checkout).toContainText(`Return held: ${ORDINARY_HOLD}`);
});

test("open Session history refreshes on its own while only the checkout return is pending, and shows Returned without a click or reload", async ({ dashboard: page, daemon }) => {
  test.setTimeout(120000);
  await api(daemon, "/api/feature-flags", { kind: "flag", id: "managed-session-completion", enabled: true }, "PUT");
  const evidence = process.env.MC_E2E_EVIDENCE ? artifactsDir("managed-return") : null;
  if (evidence) mkdirSync(evidence, { recursive: true });

  const session = await dispatch(daemon, "Guarded return pending refresh");
  const episodeId = session.managedEpisode!.id;
  const cwd = session.cwd!;
  writeFileSync(join(cwd, "unfinished.txt"), "unfinished work\n");
  await api(daemon, `/api/managed-episodes/${encodeURIComponent(episodeId)}/end`,
    { expectedSessionId: session.id, expectedTaskId: session.task!.id, expectedDisposition: "Ended without shipping" });
  const view = async () => (await api(daemon, "/api/managed-episodes") as ManagedEpisodeView[]).find(e => e.id === episodeId);
  await expect.poll(async () => {
    const recovery = (await view())?.recovery?.[0];
    return [recovery?.state, recovery?.returnState];
  }, { timeout: 60000 }).toEqual(["saved", "held"]);
  // Recovery has finished; only the return is pending. The coordinator backs off for minutes after
  // its hold, so nothing but this spec changes the row while the page is open.
  withDaemonDb(daemon, db => db.prepare("UPDATE managed_episode_checkouts SET return_hold=NULL WHERE episode_id=?").run(episodeId));
  const pending = await view();
  expect(pending!.state).toBe("ended");
  expect(pending!.recovery![0]).toMatchObject({ state: "saved", returnState: "pending", returnReason: null });

  await api(daemon, "/api/ui/config", { layout: "board" }, "PUT");
  await page.goto(daemon.baseURL);
  const entry = page.getByRole("region", { name: "Managed session history" }).getByRole("article").filter({ hasText: "Guarded return pending refresh" });
  const checkout = entry.getByRole("group", { name: `Recovery for ${cwd}` });
  await expectCheckoutStatus(checkout, { path: cwd, flag: "Held for guarded recovery", diff: "Recovery diff saved · Expires" });
  await expect(checkout).not.toContainText("Return held");
  await expect(checkout.getByRole("button", { name: "Retry return" })).toHaveCount(0);

  // From here on: no navigation, no reload, no click.
  let navigations = 0;
  page.on("framenavigated", frame => { if (frame === page.mainFrame()) navigations += 1; });
  const historyReads: number[] = [];
  page.on("request", request => { if (new URL(request.url()).pathname === "/api/managed-episodes") historyReads.push(Date.now()); });

  // The return settles behind the open page: the exact row change the coordinator's settlement commits.
  withDaemonDb(daemon, db => db.prepare(`UPDATE managed_episode_checkouts SET return_state='returned', returned_at=?, return_hold=NULL,
    released_path=path, path='returned:' || episode_id || ':' || repo_root WHERE episode_id=?`).run(Date.now(), episodeId));
  await expectCheckoutStatus(checkout, { path: cwd, flag: "Returned", diff: "Recovery diff saved · Expires" }, { timeout: 15000 });
  await expect(checkout).not.toContainText("Held for guarded recovery");
  await expect(checkout.getByRole("button", { name: "Restore" })).toBeVisible();
  expect(navigations, "the page was not reloaded or navigated").toBe(0);
  expect(historyReads.length, "the open history read the episodes again on its own").toBeGreaterThan(0);
  await page.mouse.move(0, 0);
  await expect(page.getByRole("tooltip")).toHaveCount(0);
  if (evidence) await entry.screenshot({ path: join(evidence, "return-pending-refreshed-v2.png") });
});

test("open Session history keeps refreshing a held return, and shows Returned when a scheduled retry settles it", async ({ dashboard: page, daemon }) => {
  test.setTimeout(120000);
  await api(daemon, "/api/feature-flags", { kind: "flag", id: "managed-session-completion", enabled: true }, "PUT");
  const evidence = process.env.MC_E2E_EVIDENCE ? artifactsDir("managed-return") : null;
  if (evidence) mkdirSync(evidence, { recursive: true });

  const session = await dispatch(daemon, "Guarded return held refresh");
  const episodeId = session.managedEpisode!.id;
  const cwd = session.cwd!;
  writeFileSync(join(cwd, "unfinished.txt"), "unfinished work\n");
  await api(daemon, `/api/managed-episodes/${encodeURIComponent(episodeId)}/end`,
    { expectedSessionId: session.id, expectedTaskId: session.task!.id, expectedDisposition: "Ended without shipping" });
  const view = async () => (await api(daemon, "/api/managed-episodes") as ManagedEpisodeView[]).find(e => e.id === episodeId);
  await expect.poll(async () => {
    const recovery = (await view())?.recovery?.[0];
    return [recovery?.state, recovery?.returnState];
  }, { timeout: 60000 }).toEqual(["saved", "held"]);
  const held = await view();
  expect(held!.state).toBe("ended");

  await api(daemon, "/api/ui/config", { layout: "board" }, "PUT");
  await page.goto(daemon.baseURL);
  const entry = page.getByRole("region", { name: "Managed session history" }).getByRole("article").filter({ hasText: "Guarded return held refresh" });
  const checkout = entry.getByRole("group", { name: `Recovery for ${cwd}` });
  await expect(checkout).toContainText(`Return held: ${ORDINARY_HOLD}`);
  await expect(checkout.getByRole("button", { name: "Retry return" })).toBeVisible();

  // From here on: no navigation, no reload, no click.
  let navigations = 0;
  page.on("framenavigated", frame => { if (frame === page.mainFrame()) navigations += 1; });

  // A scheduled retry settles the held return behind the open page: the exact row change the
  // coordinator's settlement commits.
  withDaemonDb(daemon, db => db.prepare(`UPDATE managed_episode_checkouts SET return_state='returned', returned_at=?, return_hold=NULL,
    released_path=path, path='returned:' || episode_id || ':' || repo_root WHERE episode_id=?`).run(Date.now(), episodeId));
  await expectCheckoutStatus(checkout, { path: cwd, flag: "Returned", diff: "Recovery diff saved · Expires" }, { timeout: 15000 });
  await expect(checkout).not.toContainText("Return held");
  await expect(checkout.getByRole("button", { name: "Retry return" })).toHaveCount(0);
  expect(navigations, "the page was not reloaded or navigated").toBe(0);
  await page.mouse.move(0, 0);
  await expect(page.getByRole("tooltip")).toHaveCount(0);
  if (evidence) await entry.screenshot({ path: join(evidence, "return-held-refreshed-v1.png") });
});

test("a held checkout with no unsaved work offers next steps without a recovery diff or Restore", async ({ dashboard: page, daemon }) => {
  test.setTimeout(120000);
  await api(daemon, "/api/feature-flags", { kind: "flag", id: "managed-session-completion", enabled: true }, "PUT");
  const evidence = process.env.MC_E2E_EVIDENCE ? artifactsDir("managed-return") : null;
  if (evidence) mkdirSync(evidence, { recursive: true });

  const session = await dispatch(daemon, "Guarded return clean hold");
  const episodeId = session.managedEpisode!.id;
  const cwd = session.cwd!;
  // Nothing is written: the session ends with no unsaved work, so capture records a clean proof.
  await api(daemon, `/api/managed-episodes/${encodeURIComponent(episodeId)}/end`,
    { expectedSessionId: session.id, expectedTaskId: session.task!.id, expectedDisposition: "Ended without shipping" });
  const view = async () => (await api(daemon, "/api/managed-episodes") as ManagedEpisodeView[]).find(e => e.id === episodeId);
  await expect.poll(async () => {
    const recovery = (await view())?.recovery?.[0];
    return [recovery?.state, recovery?.returnState];
  }, { timeout: 60000 }).toEqual(["no-changes", "held"]);

  await api(daemon, "/api/ui/config", { layout: "board" }, "PUT");
  await page.goto(daemon.baseURL);
  const entry = page.getByRole("region", { name: "Managed session history" }).getByRole("article").filter({ hasText: "Guarded return clean hold" });
  const checkout = entry.getByRole("group", { name: `Recovery for ${cwd}` });
  await expect(checkout).toContainText(`Return held: ${ORDINARY_HOLD}`);
  await expect(checkout).toContainText(CLEAN_NEXT_STEPS);
  await expect(checkout).not.toContainText(SAVED_NEXT_STEPS);
  await expect(checkout).not.toContainText("moving the pool");
  await expect(checkout.getByRole("button", { name: "Restore" })).toHaveCount(0);
  await expect(checkout.getByRole("button", { name: "Retry return" })).toBeEnabled();
  expect(existsSync(cwd)).toBe(true);
  await page.mouse.move(0, 0);
  await expect(page.getByRole("tooltip")).toHaveCount(0);
  if (evidence) await entry.screenshot({ path: join(evidence, "return-held-clean-v1.png") });
});
