import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, expect } from "../fixtures/test.ts";
import { api, dispatch } from "../fixtures/session-control.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { setFeatureFlag } from "../fixtures/feature-flags-advanced.ts";
import { expectCheckoutStatus } from "../fixtures/session-history.ts";
import type { ManagedEpisodeView } from "../../src/shared/types.ts";

test.beforeEach(async ({ daemon }) => {
  await setFeatureFlag(daemon.baseURL, "worktrees-split-view", false);
});

// The mixed-episode bundle admits the primary checkout and installs the isolated test reader.
// The wall-clock preload lets a spec move the daemon to a recovery link's deadline.
test.use({ daemonEnv: { MC_E2E_TERMINAL_BOUNDARY: "1", MC_E2E_MIXED_EPISODE: "1", MISSION_RECOVERY_POLL_MS: "500",
  NODE_OPTIONS: "--import=" + new URL("../fixtures/recovery-wall-clock.mjs", import.meta.url).href } });

const DAY = 24 * 60 * 60 * 1000;

test("an ended session's recovery diff shows its exact expiry and restores to a separate checkout", async ({ dashboard: page, daemon }) => {
  test.setTimeout(120000);
  await api(daemon, "/api/feature-flags", { kind: "flag", id: "managed-session-completion", enabled: true }, "PUT");
  const evidence = process.env.MC_E2E_EVIDENCE ? artifactsDir("recovery-diffs") : null;
  if (evidence) mkdirSync(evidence, { recursive: true });
  // The browser's clock runs normally until the spec jumps it to the link's deadline below.
  await page.clock.install();

  // Settings > Worktrees: a changed retention applies to the next diff.
  await page.goto(`${daemon.baseURL}/#/settings/worktrees`);
  const section = page.getByRole("region", { name: "Recovery diffs" });
  const days = section.getByLabel("Recovery diff retention (days)");
  await expect(days).toHaveValue("14");
  await expect(section).toContainText("its checkout stays held until its unfinished local work can be read safely and saved as a recovery diff");
  await expect(section).toContainText("Changes apply to future diffs; existing recovery links keep their promised dates.");
  const save = section.getByRole("button", { name: "Save recovery retention" });
  await days.fill("0");
  await expect(save).toBeDisabled();
  await days.fill("3");
  const saved = page.waitForResponse(r => new URL(r.url()).pathname === "/api/worktrees/config" && r.request().method() === "PUT");
  await save.click();
  expect((await saved).request().postDataJSON()).toEqual({ recoveryDiffRetentionDays: 3 });
  await expect(save).toBeDisabled();
  if (evidence) await section.screenshot({ path: join(evidence, "settings.png") });

  const session = await dispatch(daemon, "Recovery diff source");
  const episodeId = session.managedEpisode!.id;
  const cwd = session.cwd!;
  const git = (...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
  writeFileSync(join(cwd, "local-commit.txt"), "committed locally\n");
  git("add", "local-commit.txt");
  git("-c", "user.name=e2e", "-c", "user.email=e2e@example.invalid", "commit", "-qm", "Local only");
  writeFileSync(join(cwd, "staged.txt"), "staged bytes\n");
  git("add", "staged.txt");
  writeFileSync(join(cwd, "staged.txt"), "working bytes\n");
  writeFileSync(join(cwd, "untracked.txt"), "new file\n");
  const before = { status: git("status", "--porcelain=v1", "--untracked-files=all"), head: git("rev-parse", "HEAD") };

  const ending = Date.now();
  await api(daemon, `/api/managed-episodes/${encodeURIComponent(episodeId)}/end`,
    { expectedSessionId: session.id, expectedTaskId: session.task!.id, expectedDisposition: "Ended without shipping" });
  const view = async () => (await api(daemon, "/api/managed-episodes") as ManagedEpisodeView[]).find(e => e.id === episodeId);
  await expect.poll(async () => (await view())?.recovery?.[0]?.state, { timeout: 60000 }).toBe("saved");
  const recovery = (await view())!.recovery![0]!;
  expect(recovery.expiresAt!).toBeGreaterThanOrEqual(ending + 3 * DAY);
  expect(recovery.expiresAt!).toBeLessThanOrEqual(Date.now() + 3 * DAY);

  await api(daemon, "/api/ui/config", { layout: "board" }, "PUT");
  await page.goto(daemon.baseURL);
  const entry = page.getByRole("region", { name: "Managed session history" }).getByRole("article").filter({ hasText: "Recovery diff source" });
  const checkout = entry.getByRole("group", { name: `Recovery for ${recovery.path}` });
  const exact = await page.evaluate(ms => new Date(ms).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "long" }), recovery.expiresAt!);
  await expectCheckoutStatus(checkout, { path: recovery.path, flag: "Held for guarded recovery", diff: `Recovery diff saved · Expires ${exact}` });
  await expect(checkout.locator(".mh-diff b")).toHaveText(`Expires ${exact}`);
  if (evidence) await entry.screenshot({ path: join(evidence, "history-saved.png") });

  // An occupied destination is refused and left byte-for-byte.
  const occupied = join(daemon.home, "occupied-restore");
  mkdirSync(occupied);
  writeFileSync(join(occupied, "sentinel"), "operator bytes");
  await checkout.getByRole("button", { name: "Restore" }).click();
  const destination = checkout.getByRole("textbox", { name: "Restore destination" });
  await expect(destination).toHaveValue(`${recovery.repoRoot}-recovery-${recovery.itemId!.slice(0, 8)}`);
  await destination.fill(occupied);
  await checkout.getByRole("button", { name: "Restore to separate checkout" }).click();
  await expect(checkout.getByRole("alert")).toHaveText("The destination is occupied.");
  expect(readFileSync(join(occupied, "sentinel"), "utf8")).toBe("operator bytes");

  const target = join(daemon.home, "restored-checkout");
  await destination.fill(target);
  const restored = page.waitForResponse(r => new URL(r.url()).pathname === `/api/recovery-items/${recovery.itemId}/restore`);
  await checkout.getByRole("button", { name: "Restore to separate checkout" }).click();
  expect((await restored).status()).toBe(200);
  await expect(checkout).toContainText(`Restored to ${join(realpathSync(daemon.home), "restored-checkout")}`);
  await expect(checkout.getByRole("alert")).toHaveCount(0);
  if (evidence) await entry.screenshot({ path: join(evidence, "history-restored.png") });

  const inTarget = (...args: string[]) => execFileSync("git", ["-C", target, ...args], { encoding: "utf8" }).trim();
  expect(inTarget("status", "--porcelain=v1", "--untracked-files=all")).toBe(before.status);
  expect(inTarget("show", ":staged.txt")).toBe("staged bytes");
  expect(readFileSync(join(target, "staged.txt"), "utf8")).toBe("working bytes\n");
  expect(readFileSync(join(target, "untracked.txt"), "utf8")).toBe("new file\n");
  expect(readFileSync(join(target, "local-commit.txt"), "utf8")).toBe("committed locally\n");
  expect(inTarget("rev-parse", "HEAD^")).toBe(recovery.baseOid);
  // The original checkout stays held and untouched.
  expect(existsSync(cwd)).toBe(true);
  expect(git("status", "--porcelain=v1", "--untracked-files=all")).toBe(before.status);
  expect(git("rev-parse", "HEAD")).toBe(before.head);

  // The deadline arrives on the daemon's clock only. The open page follows the daemon within its
  // one-minute saved-link bound, with no reload, while its own clock is still days short of the
  // deadline. History shows the link expired at its exact promised time and offers no Restore;
  // the completed restore is independent and stays listed.
  await expect(checkout.getByRole("button", { name: "Restore" })).toBeVisible();
  const ahead = recovery.expiresAt! - Date.now() + 1000;
  writeFileSync(join(daemon.home, "advance-recovery-clock"), String(ahead));
  await expect.poll(async () => (await view())?.recovery?.[0]?.state, { timeout: 30000 }).toBe("expired");
  await page.clock.fastForward(61_000);
  expect(await page.evaluate(() => Date.now())).toBeLessThan(recovery.expiresAt! - DAY);
  await expectCheckoutStatus(checkout, { flag: "Held for guarded recovery", diff: `Recovery diff expired ${exact}` });
  await expect(checkout).toContainText(`Restored to ${join(realpathSync(daemon.home), "restored-checkout")}`);
  await expect(checkout.getByRole("button", { name: "Restore" })).toHaveCount(0);
  await expect(checkout.getByRole("textbox", { name: "Restore destination" })).toHaveCount(0);
  await entry.screenshot({ path: test.info().outputPath("history-expired.png") });
});

test("open Session history moves an ended session's diff from pending to saved without a reload", async ({ dashboard: page, daemon }) => {
  test.setTimeout(120000);
  await api(daemon, "/api/feature-flags", { kind: "flag", id: "managed-session-completion", enabled: true }, "PUT");
  // Capture waits on the test reader until the spec releases it.
  const gate = join(daemon.home, "hold-recovery-read");
  writeFileSync(gate, "");
  const session = await dispatch(daemon, "Pending then saved");
  const episodeId = session.managedEpisode!.id;
  const cwd = session.cwd!;
  writeFileSync(join(cwd, "unfinished.txt"), "unfinished work\n");
  await api(daemon, `/api/managed-episodes/${encodeURIComponent(episodeId)}/end`,
    { expectedSessionId: session.id, expectedTaskId: session.task!.id, expectedDisposition: "Ended without shipping" });
  const view = async () => (await api(daemon, "/api/managed-episodes") as ManagedEpisodeView[]).find(e => e.id === episodeId);
  await expect.poll(async () => (await view())?.recovery?.[0]?.state, { timeout: 60000 }).toBe("pending");

  await api(daemon, "/api/ui/config", { layout: "board" }, "PUT");
  await page.goto(daemon.baseURL);
  const entry = page.getByRole("region", { name: "Managed session history" }).getByRole("article").filter({ hasText: "Pending then saved" });
  const checkout = entry.getByRole("group", { name: `Recovery for ${cwd}` });
  await expectCheckoutStatus(checkout, { flag: "Held for guarded recovery", diff: "Recovery diff pending" });
  await expect(checkout.getByRole("button", { name: "Restore" })).toHaveCount(0);
  // A marker on this document: a reload or navigation would drop it.
  await page.evaluate(() => { (window as unknown as { recoveryNoReload?: boolean }).recoveryNoReload = true; });
  let navigations = 0;
  page.on("framenavigated", frame => { if (frame === page.mainFrame()) navigations++; });

  rmSync(gate);
  await expectCheckoutStatus(checkout, { flag: "Held for guarded recovery", diff: "Recovery diff saved · Expires" }, { timeout: 60000 });
  await expect(checkout.getByRole("button", { name: "Restore" })).toBeVisible();
  expect(await page.evaluate(() => (window as unknown as { recoveryNoReload?: boolean }).recoveryNoReload)).toBe(true);
  expect(navigations).toBe(0);
  await entry.screenshot({ path: test.info().outputPath("history-pending-to-saved.png") });

  // An open restore whose expiry cleanup is waiting to retry shows the recorded reason beside it.
  // Reaching that state needs a restore paused across its deadline, so the history response
  // carries it here; the page renders exactly what the daemon reports.
  const reason = "Removal of the restored checkout did not finish and will be retried.";
  await page.route("**/api/managed-episodes", async route => {
    const response = await route.fetch();
    const episodes = await response.json() as ManagedEpisodeView[];
    const target = episodes.find(e => e.id === episodeId)?.recovery?.[0];
    if (target) target.restores = [{ id: "restore-open", destination: "/tmp/open-restore", state: "promoting", error: reason, completedAt: null }];
    await route.fulfill({ response, json: episodes });
  });
  await page.reload();
  await expect(checkout).toContainText(`Restoring to /tmp/open-restore… ${reason}`);
  // The open restore keeps the history polling every 5 s. Stop answering through the route
  // before teardown stops the daemon, or a poll caught in flight fails the test.
  await page.unrouteAll({ behavior: "ignoreErrors" });
});

test("a recoverable session keeps its held checkout visible before any end request", async ({ dashboard: page, daemon }) => {
  test.setTimeout(120000);
  await api(daemon, "/api/feature-flags", { kind: "flag", id: "managed-session-completion", enabled: true }, "PUT");
  const session = await dispatch(daemon, "Held before end");
  const episodeId = session.managedEpisode!.id;
  // The runtime exits unexpectedly: the episode is recoverable and nobody has asked to end it.
  await api(daemon, `/api/sessions/${encodeURIComponent(session.id)}/send`, { text: "E2E_EXIT_SDK_PROCESS", submit: true, origin: "human" });
  const view = async () => (await api(daemon, "/api/managed-episodes") as ManagedEpisodeView[]).find(e => e.id === episodeId);
  await expect.poll(async () => (await view())?.state, { timeout: 60000 }).toBe("recoverable");
  const episode = (await view())!;
  expect(episode.checkouts).toEqual([session.cwd]);
  expect(episode.recovery).toEqual([]);

  await api(daemon, "/api/ui/config", { layout: "board" }, "PUT");
  await page.goto(daemon.baseURL);
  const entry = page.getByRole("region", { name: "Managed session history" }).getByRole("article").filter({ hasText: "Held before end" });
  // Before an end request the checkout names when its recovery diff will start.
  await expectCheckoutStatus(entry, { path: session.cwd!, flag: "Held for guarded recovery", diff: "Recovery diff starts once the session is ended" });
  // No recovery state or Restore exists until an end request starts capture.
  await expect(entry.getByRole("group", { name: `Recovery for ${session.cwd}` })).toHaveCount(0);
  await expect(entry.getByRole("button", { name: "Restore" })).toHaveCount(0);
  if (process.env.MC_E2E_EVIDENCE) {
    const evidence = artifactsDir("recovery-diffs");
    mkdirSync(evidence, { recursive: true });
    await entry.screenshot({ path: join(evidence, "history-held-before-end.png") });
  }
});
