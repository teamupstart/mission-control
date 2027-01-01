import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Locator, Page } from "@playwright/test";
import { artifactsDir } from "../fixtures/artifacts.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { waitForDashboardReady } from "../fixtures/dashboard-ready.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";
import { openShaperDetails } from "../fixtures/shaping-details.ts";
import { expect, test } from "../fixtures/test.ts";
import type { GuidanceDeliveryRecord } from "../../src/shared/guidance-matching.ts";
import { startGuidanceHttp } from "../../test/fixtures/fake-guidance-mcp.mjs";
import { createFakeSelector } from "../../test/fixtures/fake-guidance-selector.mjs";

/**
 * Cached guidance dispatch, from the Dispatch button to the Task context card, with fakes: a
 * loopback MCP server answers `get_guidance` with coverage (the shared fake selector, which counts
 * every question), the agents are the suite's fakes, and the daemon, its cache on disk, the engine,
 * the record and the dashboard are real. No model tokens, no network beyond loopback.
 */

const EVIDENCE = artifactsDir("guidance-cached-dispatch");
const PROMPT_MARKER = "PROMPTMARKER7731";

async function shoot(page: Page, name: string, target?: Locator): Promise<void> {
  if (!process.env.MC_E2E_EVIDENCE) return;
  mkdirSync(EVIDENCE, { recursive: true });
  await page.mouse.move(0, 0);
  await (target ?? page).screenshot({ path: `${EVIDENCE}${name}.png`, animations: "disabled" });
  console.log(`CAPTURED e2e/.artifacts/guidance-cached-dispatch/${name}.png`);
}

async function api<T>(daemon: DaemonHandle, path: string, body?: unknown, method?: string): Promise<T> {
  const response = await fetch(`${daemon.baseURL}${path}`, {
    method: method ?? (body === undefined ? "GET" : "POST"),
    headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok) throw new Error(`${path} answered ${response.status}: ${await response.text()}`);
  return await response.json() as T;
}

/** Commit a saved choices file to the repository's default branch, where a worktree is cut from. */
function seedDecisions(repo: string, decisions: Record<string, boolean>): void {
  const git = (...args: string[]) => execFileSync("git", ["-C", repo, ...args], { stdio: "pipe" });
  mkdirSync(join(repo, ".agents"), { recursive: true });
  writeFileSync(join(repo, ".agents", "guidance-decisions.json"), `${JSON.stringify({ schema: 2, catalog: "fixture-catalog", reviewed_release: "v1.0.0", decisions }, null, 2)}\n`);
  git("add", "-A");
  git("-c", "user.name=e2e", "-c", "user.email=e2e@example.com", "commit", "-qm", "guidance decisions");
  git("push", "-q", "origin", "main");
}

async function registerSelector(daemon: DaemonHandle, url: string): Promise<void> {
  await api(daemon, "/api/feature-flags", { kind: "flag", id: "task-shaping", enabled: true }, "PUT");
  await api(daemon, "/api/feature-flags", { kind: "flag", id: "guidance-matching", enabled: true }, "PUT");
  await api(daemon, "/api/shaping", { kind: "settings", limits: { deadlineMs: 60_000 } }, "PUT");
  await api(daemon, "/api/shaping", {
    kind: "upsert",
    shaper: {
      id: "shared-context", label: "Shared context", stage: "select", timeoutMs: 30_000,
      transport: { type: "mcp", tool: "get_guidance", server: { type: "http", url, headers: {} } },
      guidanceMatching: { enabled: true, versionsTool: "list_versions", nodesTool: "list_guidance_nodes", catalog: "fixture-catalog" },
    },
  }, "PUT");
  await api(daemon, "/api/shaping", { kind: "enable", id: "shared-context", enabled: true }, "PUT");
}

async function dispatchBoth(page: Page, daemon: DaemonHandle, intent: string, title: string): Promise<void> {
  await waitForDashboardReady(page);
  await page.getByRole("button", { name: "Dispatch" }).click();
  const dialog = page.getByRole("dialog", { name: "Dispatch an agent" });
  await expect(dialog).toBeVisible();
  await dialog.getByPlaceholder("search repos or type a path…").fill(daemon.repo);
  await page.keyboard.press("Escape");
  await dialog.getByRole("button", { name: "Add another repo" }).click();
  await dialog.getByPlaceholder("repo to attach…").fill(daemon.secondRepo);
  await page.keyboard.press("Escape");
  await dialog.getByRole("button", { name: "Attach repo" }).click();
  await dialog.getByPlaceholder("What should this agent do?").fill(intent);
  await dialog.locator("select").filter({ hasText: "finish without a Workflow" }).selectOption("__none");
  await dialog.getByRole("button", { name: /^Backlog details/ }).click();
  await dialog.getByPlaceholder("summarized from the task if left blank").fill(title);
  const created = page.waitForResponse((response) => response.request().method() === "POST" && new URL(response.url()).pathname === "/api/tasks");
  await dialog.getByRole("button", { name: "Dispatch now" }).click();
  expect((await created).ok()).toBe(true);
  await expect(dialog).toBeHidden();
}

async function guidanceOf(daemon: DaemonHandle, title: string): Promise<GuidanceDeliveryRecord[] | undefined> {
  const tasks = await api<Array<{ title: string; shaping?: { guidance?: GuidanceDeliveryRecord[] } }>>(daemon, "/api/tasks");
  return tasks.find((task) => task.title === title)?.shaping?.guidance;
}

async function openCard(page: Page, title: string): Promise<Locator> {
  await page.locator("button.rail-row", { hasText: title }).click();
  const yours = page.locator(".console-detail").locator('.transcript-log article[aria-label="you"]');
  await expect(yours).toHaveCount(1, { timeout: 30_000 });
  const card = yours.getByRole("group", { name: "Task context" });
  await expect(card.locator("summary")).toContainText("Task context", { timeout: 30_000 });
  return card;
}

test("launches apply saved choices per repository, label shared rules, disclose partial coverage and reuse the cache", async ({ dashboard, daemon }) => {
  test.setTimeout(240_000);
  const selector = createFakeSelector({
    releases: { "v1.0.0": [
      { id: "global", kind: "global", body: "Shared global rules.\n" },
      { id: "business-domain/payments", body: "Payments rules.\n" },
      { id: "technology/frontend/java-applet", body: "Applet rules.\n" },
      { id: "technology/service/rest/go", body: "Go REST rules.\n" },
    ] },
    perCall: 1,
    judge: (node: { id: string }) => !node.id.includes("java"),
  });
  const server = await startGuidanceHttp({ mode: "selector", selector });
  try {
    // Differing saved choices, applied per repository: the primary says yes to the applet rules the
    // selector would infer no for, and saved a no for a folder this release no longer has; the
    // second says no to the payments rules the selector would infer yes for.
    seedDecisions(daemon.repo, { "technology/frontend/java-applet": true, "technology/service/legacy": false });
    seedDecisions(daemon.secondRepo, { "business-domain/payments": false });
    await registerSelector(daemon, server.url);
    await api(daemon, "/api/ui/config", { layout: "console" }, "PUT");
    await dashboard.reload();

    const title = "Add refund guidance";
    await dispatchBoth(dashboard, daemon, `${PROMPT_MARKER} add a refund endpoint in both repositories.`, title);
    await expect.poll(() => guidanceOf(daemon, title), { timeout: 90_000 }).toHaveLength(2);
    const [primary, second] = (await guidanceOf(daemon, title))!;
    expect(primary).toMatchObject({ repository: "demo-repo", source: "selector", calls: 1, coverage: "partial", release: "v1.0.0", unused: ["technology/service/legacy"] });
    expect(second).toMatchObject({ repository: "second-repo", source: "selector", coverage: "partial" });
    // One repository check each this call; a node with a saved choice is never asked about.
    expect(primary!.counts.outstanding).toBe(1);
    expect(second!.counts.outstanding).toBe(1);
    expect(selector.stats.repository).toBe(2);

    // Each repository's own saved choices went to the selector with the evidence; the flat facts never did.
    const first = selector.stats.requests.filter((request) => request.repo.name === "demo-repo")[0]!;
    expect(first.decisions).toEqual({ "technology/frontend/java-applet": true, "technology/service/legacy": false });
    expect(selector.stats.requests.filter((request) => request.repo.name === "second-repo")[0]!.decisions).toEqual({ "business-domain/payments": false });
    expect(first.evidence.schema).toBe(1);
    expect(first.repo.facts).toBeUndefined();

    const card = await openCard(dashboard, title);
    await card.locator("summary").focus();
    await dashboard.keyboard.press("Enter");
    const note = card.getByRole("region", { name: "Guidance matching" });
    await expect(note).toBeVisible();
    await expect(note.getByRole("note").first()).toContainText("demo-repo: one selector call, kept in the local cache, release v1.0.0; 1 node has no result yet.");
    await expect(card.getByRole("list", { name: "Guidance warnings for demo-repo" })).toContainText("technology/service/legacy");
    await expect(card.getByRole("list", { name: "Guidance warnings for demo-repo" })).toContainText("no result yet");
    const delivered = card.getByRole("region", { name: "Task context as delivered" });
    await expect(delivered).toContainText("### Shared context: global (demo-repo, second-repo)");
    // The saved yes delivers the applet rules to the primary only; the second's saved no keeps the
    // payments rules, which the primary's inferred yes delivers, out of the second repository.
    await expect(delivered).toContainText("### Shared context: technology/frontend/java-applet (demo-repo)");
    await expect(delivered).toContainText("### Shared context: business-domain/payments (demo-repo)");
    await expect(delivered).not.toContainText("business-domain/payments (demo-repo, second-repo)");
    await expect(delivered).not.toContainText("java-applet (demo-repo, second-repo)");
    expect((await delivered.innerText()).split("Shared global rules.").length - 1).toBe(1);
    await shoot(dashboard, "card-partial-two-repositories", dashboard.locator(".console-detail"));

    // The review one click away says the same.
    await dashboard.locator(".console-detail").getByRole("button", { name: "details", exact: true }).click();
    const viewer = dashboard.getByRole("dialog", { name: "Context this session received" });
    await expect(viewer.getByRole("region", { name: "Guidance matching" })).toContainText("second-repo: one selector call");
    await expectContentClearsBorder(viewer);
    await shoot(dashboard, "review-partial", viewer);
    await dashboard.keyboard.press("Escape");

    // Narrow: long folder paths wrap inside the card instead of widening the column.
    await dashboard.setViewportSize({ width: 420, height: 900 });
    const overflow = await note.evaluate((element) => element.scrollWidth - element.clientWidth);
    expect(overflow).toBeLessThanOrEqual(1);
    await shoot(dashboard, "card-narrow", card);
    await dashboard.setViewportSize({ width: 1280, height: 900 });

    // On disk: owner-only snapshots, with no task text, folded labels or task verdicts.
    const cache = join(daemon.home, "cache", "guidance");
    const files = readdirSync(cache);
    expect(files.filter((name) => name.endsWith(".retry.json"))).toHaveLength(2);
    for (const name of files) {
      const text = readFileSync(join(cache, name), "utf8");
      expect(text).not.toContain(PROMPT_MARKER);
      expect(text).not.toContain('"selected"');
      expect(text).not.toContain('"decisions"');
    }

    // The release is withdrawn: the pinned snapshots are discarded, nothing old is shown as current,
    // and the launch still goes ahead with a warning for each repository.
    selector.set({ served: ["v2.0.0"] });
    // A launch before the recorded retry time makes no call at all (backoff); wait it out so this
    // launch resumes the pinned release and learns that it is gone.
    const retryAt = Math.max(...(await guidanceOf(daemon, title))!.map((record) => record.retryAt ?? 0));
    expect(retryAt).toBeGreaterThan(0);
    await expect.poll(() => Date.now() > retryAt + 500, { timeout: 60_000, intervals: [1_000] }).toBe(true);
    const lostTitle = "Add refund guidance again";
    await dispatchBoth(dashboard, daemon, "Add a refund report in both repositories.", lostTitle);
    await expect.poll(() => guidanceOf(daemon, lostTitle), { timeout: 90_000 }).toHaveLength(2);
    const lost = (await guidanceOf(daemon, lostTitle))!;
    expect(lost.map((record) => record.warnings.map((warning) => warning.code))).toEqual([["release-lost"], ["release-lost"]]);
    const lostCard = await openCard(dashboard, lostTitle);
    await expect(lostCard.locator("summary")).toContainText("nothing was added to this turn");
    await lostCard.locator("summary").click();
    await expect(lostCard.getByRole("list", { name: "Guidance warnings for second-repo" })).toContainText("no longer serves release v1.0.0");
    await shoot(dashboard, "card-all-dropped", dashboard.locator(".console-detail"));
    expect(existsSync(cache) ? readdirSync(cache).filter((name) => name.endsWith(".json")) : []).toEqual([]);
  } finally {
    await server.close();
  }
});

test("the dry run of the opted-in selector says it is scoped per repository and shows what a launch would use", async ({ dashboard, daemon }) => {
  const selector = createFakeSelector({ releases: { "v1.0.0": [{ id: "global", kind: "global" }, { id: "technology/service/rest/go" }] } });
  const server = await startGuidanceHttp({ mode: "selector", selector });
  try {
    await registerSelector(daemon, server.url);
    await dashboard.goto(`${daemon.baseURL}/#/settings/task-shaping`);
    await openShaperDetails(dashboard, "Shared context");
    await dashboard.getByRole("button", { name: "Dry-run Shared context" }).click();
    const dryRun = dashboard.getByRole("dialog", { name: "Dry-run Shared context" });
    await expect(dryRun).toBeVisible();
    await expect(dryRun.getByLabel("Repository")).not.toHaveValue("");
    await dryRun.getByLabel("Repository").fill(daemon.repo);
    await dashboard.keyboard.press("Escape");
    await dryRun.getByRole("button", { name: "Add another repo" }).click();
    await dryRun.getByPlaceholder("repo to attach…").fill(daemon.secondRepo);
    await dashboard.keyboard.press("Escape");
    await dryRun.getByRole("button", { name: "Attach repo" }).click();
    await expect(dryRun).toContainText("each repository keeps the guidance chosen for it, labelled by repository");
    await dryRun.getByRole("button", { name: "Run", exact: true }).click();
    const result = dryRun.getByRole("region", { name: "Dry-run result" });
    await expect(result).toContainText("OK", { timeout: 45_000 });
    const note = result.getByRole("region", { name: "Guidance matching" });
    await expect(note).toContainText("demo-repo: one selector call, not cached, release v1.0.0; every node has a result or a saved choice.");
    await expect(note).toContainText("second-repo:");
    await expectContentClearsBorder(dryRun);
    await shoot(dashboard, "dry-run", dryRun);
    // A dry run never writes the cache.
    const cache = join(daemon.home, "cache", "guidance");
    expect(existsSync(cache) ? readdirSync(cache) : []).toEqual([]);
  } finally {
    await server.close();
  }
});

test("the dry run of a selector that is not opted in says entries are intersected, not kept per repository", async ({ dashboard, daemon }) => {
  await registerSelector(daemon, "http://127.0.0.1:9/mcp");
  // The same selector with guidance matching switched off, and a selector reached over plain HTTP.
  await api(daemon, "/api/shaping", {
    kind: "upsert",
    shaper: {
      id: "switched-off", label: "Switched off", stage: "select",
      transport: { type: "mcp", tool: "get_guidance", server: { type: "http", url: "http://127.0.0.1:9/mcp", headers: {} } },
      guidanceMatching: { enabled: false, versionsTool: "list_versions", nodesTool: "list_guidance_nodes", catalog: "fixture-catalog" },
    },
  }, "PUT");
  await api(daemon, "/api/shaping", {
    kind: "upsert",
    shaper: { id: "plain-http", label: "Plain HTTP", stage: "select", transport: { type: "http", url: "http://127.0.0.1:9/select" } },
  }, "PUT");
  await dashboard.goto(`${daemon.baseURL}/#/settings/task-shaping`);

  const noteFor = async (label: string, expected: string): Promise<void> => {
    await openShaperDetails(dashboard, label);
    await dashboard.getByRole("button", { name: `Dry-run ${label}` }).click();
    const dryRun = dashboard.getByRole("dialog", { name: `Dry-run ${label}` });
    await expect(dryRun).toBeVisible();
    await expect(dryRun.getByLabel("Repository")).not.toHaveValue("");
    await dryRun.getByLabel("Repository").fill(daemon.repo);
    await dashboard.keyboard.press("Escape");
    await dryRun.getByRole("button", { name: "Add another repo" }).click();
    await dryRun.getByPlaceholder("repo to attach…").fill(daemon.secondRepo);
    await dashboard.keyboard.press("Escape");
    await dryRun.getByRole("button", { name: "Attach repo" }).click();
    await expect(dryRun).toContainText(expected);
    await shoot(dashboard, `dry-run-note-${label.toLowerCase().replaceAll(" ", "-")}`, dryRun);
    await dryRun.getByRole("button", { name: "Close", exact: true }).click();
    await expect(dryRun).toBeHidden();
  };

  const intersected = "an entry is kept only when every repository chose it";
  await noteFor("Shared context", "each repository keeps the guidance chosen for it");
  await noteFor("Switched off", intersected);
  await noteFor("Plain HTTP", intersected);
});
