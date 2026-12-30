import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import type { Locator, Page, Response } from "@playwright/test";

import { artifactsDir } from "../fixtures/artifacts.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";
import { openShaperDetails } from "../fixtures/shaping-details.ts";
import { waitForDashboardReady } from "../fixtures/dashboard-ready.ts";
import { expect, test } from "../fixtures/test.ts";

/**
 * Task shaping for a task with more than one repository, from the Dispatch button to the card.
 *
 * Only this layer connects the pieces for this bug: the dispatch dialog attaches a second
 * repository, the daemon provisions both worktrees, the real `repository-files` gatherer reads
 * each repository's own facts and AGENTS.md, a real `command` selector answers from those
 * facts, and the worker's first prompt and the Task context card say what was kept.
 *
 * No model tokens: the agents are the suite's fakes, and the selector is
 * `e2e/fixtures/fake-shaper.mjs`.
 */

const SHAPER = fileURLToPath(new URL("../fixtures/fake-shaper.mjs", import.meta.url));
const EVIDENCE = artifactsDir("task-shaping-multi-repo");

async function shoot(page: Page, name: string, target?: Locator): Promise<void> {
  if (!process.env.MC_E2E_EVIDENCE) return;
  mkdirSync(EVIDENCE, { recursive: true });
  await page.mouse.move(0, 0);
  await (target ?? page).screenshot({ path: `${EVIDENCE}${name}.png`, animations: "disabled" });
  console.log(`CAPTURED e2e/.artifacts/task-shaping-multi-repo/${name}.png`);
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

/** Commit `.agents/repo-facts.json` and `AGENTS.md` to the repository's default branch, where a worktree is cut from. */
function seedFacts(repo: string, language: string, summary: string): void {
  const git = (...args: string[]): void => {
    execFileSync("git", ["-C", repo, ...args], {
      stdio: "pipe",
      env: { ...process.env, GIT_AUTHOR_NAME: "e2e", GIT_AUTHOR_EMAIL: "e2e@example.com", GIT_COMMITTER_NAME: "e2e", GIT_COMMITTER_EMAIL: "e2e@example.com" },
    });
  };
  mkdirSync(join(repo, ".agents"), { recursive: true });
  writeFileSync(join(repo, ".agents", "repo-facts.json"), `${JSON.stringify({ language })}\n`);
  writeFileSync(join(repo, "AGENTS.md"), `# ${summary}\n`);
  git("add", "-A");
  git("-c", "user.name=e2e", "-c", "user.email=e2e@example.com", "commit", "-qm", "facts");
  git("push", "-q", "origin", "main");
}

/** The flag on, the built-in gatherer reading each repository's own files, and a selector that answers from the facts. */
async function registerShapers(daemon: DaemonHandle, log: string): Promise<void> {
  await api(daemon, "/api/feature-flags", { kind: "flag", id: "task-shaping", enabled: true }, "PUT");
  await api(daemon, "/api/shaping", { kind: "settings", limits: { deadlineMs: 60_000 } }, "PUT");
  await api(daemon, "/api/shaping", {
    kind: "upsert",
    shaper: {
      id: "repo-files", label: "Repository files", stage: "gather",
      transport: { type: "builtin", builtin: "repository-files", options: { include: [{ path: "AGENTS.md" }], summary: "AGENTS.md", facts: ".agents/repo-facts.json" } },
    },
  }, "PUT");
  await api(daemon, "/api/shaping", {
    kind: "upsert",
    shaper: {
      id: "acme-guidance", label: "Acme guidance", stage: "select", timeoutMs: 30_000,
      transport: { type: "command", command: process.execPath, args: [SHAPER, "facts", "--log", log] },
    },
  }, "PUT");
  await api(daemon, "/api/shaping", { kind: "enable", id: "repo-files", enabled: true }, "PUT");
  await api(daemon, "/api/shaping", { kind: "enable", id: "acme-guidance", enabled: true }, "PUT");
}

/** Dispatch one task over both fixture repositories from the modal, as an operator does. */
async function dispatchBoth(page: Page, daemon: DaemonHandle, intent: string, title: string): Promise<{ id: string }> {
  await waitForDashboardReady(page);
  await page.getByRole("button", { name: "Dispatch" }).click();
  const dialog = page.getByRole("dialog", { name: "Dispatch an agent" });
  await expect(dialog).toBeVisible();
  // The `Escape` after each repo field is load-bearing: `RepoCombobox` portals its listbox over
  // the fields below it, so the next `fill` would land on a covered control.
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
  const created = page.waitForResponse((response) =>
    response.request().method() === "POST" && new URL(response.url()).pathname === "/api/tasks");
  await dialog.getByRole("button", { name: "Dispatch now" }).click();
  const response = await created;
  expect(response.ok(), `dispatching answered ${response.status()}`).toBe(true);
  await expect(dialog).toBeHidden();
  return await response.json() as { id: string };
}

/** Every user turn the fake Claude recorded under this daemon's home. */
function recordedUserTurns(daemon: DaemonHandle): string[] {
  const root = join(daemon.home, ".claude", "projects");
  if (!existsSync(root)) return [];
  const turns: string[] = [];
  for (const project of readdirSync(root)) {
    for (const file of readdirSync(join(root, project)).filter((name) => name.endsWith(".jsonl"))) {
      for (const line of readFileSync(join(root, project, file), "utf8").split("\n")) {
        if (!line.trim()) continue;
        try {
          const record = JSON.parse(line) as { type?: string; message?: { content?: unknown } };
          if (record.type !== "user") continue;
          const content = record.message?.content;
          turns.push(typeof content === "string" ? content : JSON.stringify(content));
        } catch {
          // A line still being written; the next poll reads it whole.
        }
      }
    }
  }
  return turns;
}

interface SelectCall { stage: string; repo: string; target: string; facts: { language?: string } | null; summary: string | null; repositories: string[] }

function selectCalls(log: string): SelectCall[] {
  if (!existsSync(log)) return [];
  // The calls of one stage run in parallel, so the log's order is not the repositories' order.
  return readFileSync(log, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line) as SelectCall)
    .sort((a, b) => a.target.localeCompare(b.target));
}

test("a task over two repositories asks each selector with that repository's own facts, and delivers only what both select", async ({ dashboard, daemon }) => {
  const log = join(mkdtempSync(join(daemon.home, "calls-")), "select.jsonl");
  seedFacts(daemon.repo, "go", "demo-repo: a Go service. Build with go build and test with go test.");
  seedFacts(daemon.secondRepo, "python", "second-repo: a Python worker. Install with uv sync and test with pytest.");
  await registerShapers(daemon, log);
  await api(daemon, "/api/ui/config", { layout: "console" }, "PUT");
  await dashboard.reload();
  await expect(dashboard.getByRole("button", { name: "Dispatch" })).toBeVisible();
  const title = "Rename the shared field";
  const intent = "Rename the shared field in both repositories.";
  await dispatchBoth(dashboard, daemon, intent, title);

  const turnOne = () => recordedUserTurns(daemon).find((turn) => turn.includes(intent)) ?? "";
  await expect.poll(turnOne, { timeout: 60_000 }).toContain("## Task context");
  const section = turnOne().slice(turnOne().indexOf("## Task context"));
  console.log(`SELECT REQUESTS\n${selectCalls(log).map((call) => JSON.stringify(call)).join("\n")}`);
  console.log(`SECTION DELIVERED TO TURN ONE\n${section}`);

  await dashboard.locator("button.rail-row", { hasText: title }).click();
  const detail = dashboard.locator(".console-detail");
  const yours = detail.locator('.transcript-log article[aria-label="you"]');
  await expect(yours).toHaveCount(1, { timeout: 30_000 });
  const card = yours.getByRole("group", { name: "Task context" });
  await expect(card.locator("summary")).toContainText("Task context · ", { timeout: 30_000 });
  await card.locator("summary").click();
  await shoot(dashboard, "task-context-card-two-repositories", detail);
  console.log(`CARD LINE\n${await card.locator("summary").innerText()}`);

  // The engine asks about each repository on its own: no request carries a mixture of the two.
  const select = selectCalls(log).filter((call) => call.stage === "select");
  expect(select.map((call) => [call.repo, call.target, call.facts?.language])).toEqual([
    ["demo-repo", "repo-01", "go"],
    ["second-repo", "repo-02", "python"],
  ]);
  expect(select.every((call) => call.repositories.join() === "repo-01:demo-repo,repo-02:second-repo")).toBe(true);


  // Only the guidance both repositories selected reaches the worker, once; each repository's own
  // files stay, labelled by repository, and what was left out is named.
  expect(section).toContain("### Repository files: AGENTS.md (demo-repo)");
  expect(section).toContain("### Repository files: AGENTS.md (second-repo)");
  expect(section).toContain("### Acme guidance: CI policy (demo-repo, second-repo)");
  expect(section).not.toContain("Go style");
  expect(section).not.toContain("Python style");
  expect(section.match(/CI policy/g)).toHaveLength(1);
  await expect(card.locator("summary")).toHaveText(/^Task context · .* added 3 entries · /);
  await expect(card.getByRole("note").filter({ hasText: "Kept 1 entry" })).toHaveText("Kept 1 entry that matches both repositories, left out 2.");
  await expect(card.getByRole("list", { name: "Left out because not every repository chose it" }).getByRole("listitem"))
    .toHaveText(["Go style (only demo-repo)", "Python style (only second-repo)"]);
  await expect(card.getByRole("region", { name: "Task context as delivered" })).toContainText("### Acme guidance: CI policy (demo-repo, second-repo)");

  // The viewer one click away says the same, beside each shaper's outcome.
  await yours.getByRole("button", { name: "details", exact: true }).click();
  const viewer = dashboard.getByRole("dialog", { name: "Context this session received" });
  await expect(viewer.getByRole("note").filter({ hasText: "Kept 1 entry" })).toHaveText("Kept 1 entry that matches both repositories, left out 2.");
  await expect(viewer.getByRole("list", { name: "Left out because not every repository chose it" }).getByRole("listitem"))
    .toHaveText(["Go style (only demo-repo)", "Python style (only second-repo)"]);
  await viewer.getByRole("tab", { name: "Shapers" }).click();
  await expect(viewer.getByRole("listitem", { name: "Acme guidance: Answered" })).toBeVisible();
  await expectContentClearsBorder(viewer);
  await shoot(dashboard, "context-viewer-two-repositories", viewer);

  // The task read carries the same record.
  const read = (await api<Array<{ title: string; shaping?: { state: string; overlap?: { kept: number; leftOut: number; repositories: string[] } } }>>(daemon, "/api/tasks"))
    .find((entry) => entry.title === title);
  expect(read?.shaping).toMatchObject({ state: "ok", overlap: { kept: 1, leftOut: 2, repositories: ["demo-repo", "second-repo"] } });
});

test("a task whose repositories share no guidance still shows the comparison on its card, though nothing was delivered", async ({ dashboard, daemon }) => {
  await api(daemon, "/api/feature-flags", { kind: "flag", id: "task-shaping", enabled: true }, "PUT");
  await api(daemon, "/api/shaping", { kind: "settings", limits: { deadlineMs: 60_000 } }, "PUT");
  await api(daemon, "/api/shaping", {
    kind: "upsert",
    shaper: {
      id: "acme-guidance", label: "Acme guidance", stage: "select", timeoutMs: 30_000,
      transport: { type: "command", command: process.execPath, args: [SHAPER, "disjoint"] },
    },
  }, "PUT");
  await api(daemon, "/api/shaping", { kind: "enable", id: "acme-guidance", enabled: true }, "PUT");
  await api(daemon, "/api/ui/config", { layout: "console" }, "PUT");
  await dashboard.reload();
  await expect(dashboard.getByRole("button", { name: "Dispatch" })).toBeVisible();
  const title = "Rename the unshared field";
  const intent = "Rename the unshared field in both repositories.";
  await dispatchBoth(dashboard, daemon, intent, title);

  // The worker is given no Task context section: every entry was left out.
  const turnOne = () => recordedUserTurns(daemon).find((turn) => turn.includes(intent)) ?? "";
  await expect.poll(turnOne, { timeout: 60_000 }).toContain(intent);
  expect(turnOne()).not.toContain("## Task context");

  await dashboard.locator("button.rail-row", { hasText: title }).click();
  const detail = dashboard.locator(".console-detail");
  const yours = detail.locator('.transcript-log article[aria-label="you"]');
  await expect(yours).toHaveCount(1, { timeout: 30_000 });
  // The card is still there, with the comparison in view and no text to open.
  const card = yours.getByRole("group", { name: "Task context" });
  await expect(card.locator("summary")).toContainText("nothing was added to this turn", { timeout: 30_000 });
  // The conversation opens scrolled to the agent's reply, so bring the card into the capture.
  await card.scrollIntoViewIfNeeded();
  await shoot(dashboard, "task-context-card-nothing-shared", detail);
  await expect(card.getByRole("note").filter({ hasText: "Kept 0 entries" })).toHaveText("Kept 0 entries that match both repositories, left out 2.");
  await expect(card.getByRole("list", { name: "Left out because not every repository chose it" }).getByRole("listitem"))
    .toHaveText(["Notes on demo-repo (only demo-repo)", "Notes on second-repo (only second-repo)"]);
  await expect(card.getByRole("region", { name: "Task context as delivered" })).toHaveCount(0);
  await expect(yours.locator(".turn-text")).toHaveText(intent);
  // The viewer, one click away, says the same.
  await yours.getByRole("button", { name: "details", exact: true }).click();
  const viewer = dashboard.getByRole("dialog", { name: "Context this session received" });
  await expect(viewer.getByRole("note").filter({ hasText: "Kept 0 entries" })).toHaveText("Kept 0 entries that match both repositories, left out 2.");
  await expect(viewer.getByText("No context was added to turn one.")).toBeVisible();
});

test("a task whose selectors chose nothing leaves nothing out, so its launch draws no Task context card", async ({ dashboard, daemon }) => {
  await api(daemon, "/api/feature-flags", { kind: "flag", id: "task-shaping", enabled: true }, "PUT");
  await api(daemon, "/api/shaping", { kind: "settings", limits: { deadlineMs: 60_000 } }, "PUT");
  await api(daemon, "/api/shaping", {
    kind: "upsert",
    shaper: {
      id: "acme-guidance", label: "Acme guidance", stage: "select", timeoutMs: 30_000,
      transport: { type: "command", command: process.execPath, args: [SHAPER, "silent"] },
    },
  }, "PUT");
  await api(daemon, "/api/shaping", { kind: "enable", id: "acme-guidance", enabled: true }, "PUT");
  await api(daemon, "/api/ui/config", { layout: "console" }, "PUT");
  await dashboard.reload();
  await expect(dashboard.getByRole("button", { name: "Dispatch" })).toBeVisible();
  const title = "Rename the quiet field";
  const intent = "Rename the quiet field in both repositories.";
  // Every successful delivered-context read, from before the dispatch: the Task context card's hook is the
  // only reader that runs when a task opens (the viewer reads only once opened), and it draws nothing while
  // its read is pending, so an absent card means something only after one has finished.
  const reads: Response[] = [];
  dashboard.on("response", (response) => {
    if (response.ok() && /\/api\/tasks\/[^/]+\/shaping$/.test(new URL(response.url()).pathname)) reads.push(response);
  });
  await dispatchBoth(dashboard, daemon, intent, title);

  // The comparison ran and found nothing to keep and nothing to leave out.
  const comparison = async () => (await api<Array<{ title: string; shaping?: { overlap?: { kept: number; leftOut: number } } }>>(daemon, "/api/tasks"))
    .find((entry) => entry.title === title)?.shaping?.overlap;
  await expect.poll(comparison, { timeout: 60_000 }).toMatchObject({ kept: 0, leftOut: 0 });

  await dashboard.locator("button.rail-row", { hasText: title }).click();
  const yours = dashboard.locator(".console-detail").locator('.transcript-log article[aria-label="you"]');
  await expect(yours).toHaveCount(1, { timeout: 30_000 });
  await expect(yours.locator(".turn-text")).toHaveText(intent);
  // With the read finished and React given a frame to commit it, there is still no card, as for any launch that adds nothing.
  await expect.poll(() => reads.length, { timeout: 30_000 }).toBeGreaterThan(0);
  await reads[0]!.finished();
  await dashboard.evaluate(() => new Promise<void>((done) => requestAnimationFrame(() => requestAnimationFrame(() => done()))));
  await expect(yours.getByRole("group", { name: "Task context" })).toHaveCount(0);
  await expect(yours.getByRole("button", { name: "details", exact: true })).toHaveCount(0);
});

test("the dry run in Settings runs a shaper over several repositories and says what a task would keep", async ({ dashboard, daemon }) => {
  await api(daemon, "/api/feature-flags", { kind: "flag", id: "task-shaping", enabled: true }, "PUT");
  await api(daemon, "/api/shaping", {
    kind: "upsert",
    shaper: {
      id: "acme-guidance", label: "Acme guidance", stage: "select", timeoutMs: 30_000,
      transport: { type: "command", command: process.execPath, args: [SHAPER, "by-repo"] },
    },
  }, "PUT");
  await dashboard.goto(`${daemon.baseURL}/#/settings/task-shaping`);
  await openShaperDetails(dashboard, "Acme guidance");
  await dashboard.getByRole("button", { name: "Dry-run Acme guidance" }).click();
  const dryRun = dashboard.getByRole("dialog", { name: "Dry-run Acme guidance" });
  await expect(dryRun).toBeVisible();
  // The dialog offers the first known repository once the list arrives; wait for it, so typing a
  // path never races that default into the same field.
  await expect(dryRun.getByLabel("Repository")).not.toHaveValue("");
  await dryRun.getByLabel("Repository").fill(daemon.repo);
  await dashboard.keyboard.press("Escape");
  await dryRun.getByRole("button", { name: "Add another repo" }).click();
  await dryRun.getByPlaceholder("repo to attach…").fill(daemon.secondRepo);
  await dashboard.keyboard.press("Escape");
  await dryRun.getByRole("button", { name: "Attach repo" }).click();
  await expect(dryRun).toContainText("With more than one repository, an entry is kept only when every repository chose it.");
  await dryRun.getByRole("button", { name: "Run", exact: true }).click();
  const result = dryRun.getByRole("region", { name: "Dry-run result" });
  await expect(result).toContainText("OK", { timeout: 45_000 });
  await shoot(dashboard, "dry-run-two-repositories", dryRun);
  await expect(result.getByRole("note").filter({ hasText: "Kept 1 entry" })).toHaveText("Kept 1 entry that matches both repositories, left out 2.");
  await expect(result.getByRole("list", { name: "Left out because not every repository chose it" }).getByRole("listitem"))
    .toHaveText(["Notes on demo-repo (only demo-repo)", "Notes on second-repo (only second-repo)"]);
  await expect(result).toContainText("1 entry would be added");
  await expect(result.getByRole("article", { name: "CI policy" })).toContainText("for demo-repo, second-repo");
  await expectContentClearsBorder(dryRun);
});

test("the Settings dry run keeps the exact path of a checkout whose name ends in a space, as the primary", async ({ dashboard, daemon }) => {
  // Two sibling checkouts that differ only by a trailing space. Trimmed, the primary would read as the other one, and
  // the pair would be refused as one checkout counted twice.
  const parent = mkdtempSync(join(daemon.home, "spaced-"));
  const plain = join(parent, "repo");
  const spaced = join(parent, "repo ");
  for (const path of [plain, spaced]) {
    mkdirSync(path, { recursive: true });
    execFileSync("git", ["init", "-q", path], { stdio: "pipe" });
  }
  await api(daemon, "/api/feature-flags", { kind: "flag", id: "task-shaping", enabled: true }, "PUT");
  await api(daemon, "/api/shaping", {
    kind: "upsert",
    shaper: {
      id: "acme-guidance", label: "Acme guidance", stage: "select", timeoutMs: 30_000,
      transport: { type: "command", command: process.execPath, args: [SHAPER, "by-repo"] },
    },
  }, "PUT");
  await dashboard.goto(`${daemon.baseURL}/#/settings/task-shaping`);
  await openShaperDetails(dashboard, "Acme guidance");
  await dashboard.getByRole("button", { name: "Dry-run Acme guidance" }).click();
  const dryRun = dashboard.getByRole("dialog", { name: "Dry-run Acme guidance" });
  await expect(dryRun).toBeVisible();
  await expect(dryRun.getByLabel("Repository")).not.toHaveValue("");
  const lede = dryRun.getByText("Runs this one shaper now");
  await dryRun.getByLabel("Repository").fill(spaced);
  await lede.click();
  await dryRun.getByRole("button", { name: "Add another repo" }).click();
  await dryRun.getByPlaceholder("repo to attach…").fill(plain);
  await lede.click();
  await dryRun.getByRole("button", { name: "Attach repo" }).click();
  await dryRun.getByRole("button", { name: "Run", exact: true }).click();
  const result = dryRun.getByRole("region", { name: "Dry-run result" });
  await expect(result).toContainText("OK", { timeout: 45_000 });
  await expect(dryRun.getByRole("alert")).toHaveCount(0);
  await shoot(dashboard, "dry-run-whitespace-primary", dryRun);
  // Both checkouts ran: the name shown for each is `repo` (the resolver drops the space from a display name), so
  // the stub answers alike for them and everything is shared, and the entries say which slots they are for.
  await expect(result.getByRole("note").filter({ hasText: "Kept 2 entries" })).toHaveText("Kept 2 entries that match both repositories, left out 0.");
  await expect(result).toContainText("for repo (repo-01), repo (repo-02)");
});

test("a gatherer dry run over two checkouts says its entries are each repository's own, and keeps the one that has it", async ({ dashboard, daemon }) => {
  // Only the primary checkout has an AGENTS.md. A gatherer's entries are not compared, so it is kept.
  writeFileSync(join(daemon.repo, "AGENTS.md"), "# demo-repo\nBuild with go build.\n");
  await api(daemon, "/api/feature-flags", { kind: "flag", id: "task-shaping", enabled: true }, "PUT");
  await api(daemon, "/api/shaping", {
    kind: "upsert",
    shaper: {
      id: "repo-files", label: "Repository files", stage: "gather",
      transport: { type: "builtin", builtin: "repository-files", options: { include: [{ path: "AGENTS.md" }] } },
    },
  }, "PUT");
  await dashboard.goto(`${daemon.baseURL}/#/settings/task-shaping`);
  await openShaperDetails(dashboard, "Repository files");
  await dashboard.getByRole("button", { name: "Dry-run Repository files" }).click();
  const dryRun = dashboard.getByRole("dialog", { name: "Dry-run Repository files" });
  await expect(dryRun).toBeVisible();
  await expect(dryRun.getByLabel("Repository")).not.toHaveValue("");
  await dryRun.getByLabel("Repository").fill(daemon.repo);
  await dashboard.keyboard.press("Escape");
  await dryRun.getByRole("button", { name: "Add another repo" }).click();
  await dryRun.getByPlaceholder("repo to attach…").fill(daemon.secondRepo);
  await dashboard.keyboard.press("Escape");
  await dryRun.getByRole("button", { name: "Attach repo" }).click();
  // The note names the rule this stage follows, not the selectors' intersection.
  await expect(dryRun).toContainText("A gatherer's entries are each repository's own text, so every one is kept, labelled by repository.");
  await expect(dryRun).not.toContainText("only when every repository chose it");
  await dryRun.getByRole("button", { name: "Run", exact: true }).click();
  const result = dryRun.getByRole("region", { name: "Dry-run result" });
  await expect(result).toContainText("OK", { timeout: 45_000 });
  await expect(result).toContainText("1 entry would be added");
  await expect(result.getByRole("article", { name: "AGENTS.md" })).toContainText("for demo-repo");
  await shoot(dashboard, "dry-run-gatherer-two-repositories", dryRun);
});
