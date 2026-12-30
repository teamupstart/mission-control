import { mkdirSync, writeFileSync } from "node:fs";
import { expect, test } from "../fixtures/test.ts";
import { taskSourcesRevision } from "../fixtures/task-sources.ts";
import { routeSwitchable, type SwitchableRoute } from "../fixtures/switchable-route.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import type { Locator, Page } from "@playwright/test";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import type { Task } from "../../src/shared/types.ts";
import type { SourceSyncResolutionTarget, SourceSyncReview } from "../../src/shared/task-source-sync.ts";
import type { TaskSourcesView } from "../../src/shared/task-source.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";
import { GITHUB_KIND_MAPPING_EDITOR_FLAG_ID, TASK_SOURCE_SYNC_REVIEW_FLAG_ID } from "../../src/shared/feature-flag-registry.ts";

const original = { number: 17, title: "Imported issue", body: "Original remote description",
  url: "https://github.com/acme/demo/issues/17", labels: [{name:"triage"}], discoverable: true };
function upstream(daemon: DaemonHandle, patch: Partial<typeof original> = {}) {
  writeFileSync(daemon.ghIssuesPath, JSON.stringify([{...original,...patch}]));
}
async function sweep(page: Page) {
  const response = page.waitForResponse(r => r.url().endsWith("/s/sweep") && r.request().method()==="POST");
  await page.getByRole("button",{name:"Sweep now",exact:true}).click();
  expect((await response).ok()).toBe(true);
  return (await response).json();
}
async function tasks(page: Page, daemon: DaemonHandle): Promise<Task[]> {
  return (await page.request.get(`${daemon.baseURL}/api/tasks`)).json();
}
async function setSyncReview(page: Page, daemon: DaemonHandle, enabled: boolean) {
  const response = await page.request.put(`${daemon.baseURL}/api/feature-flags`, {
    data: { kind: "flag", id: TASK_SOURCE_SYNC_REVIEW_FLAG_ID, enabled },
  });
  expect(response.ok()).toBe(true);
}
async function configure(
  page: Page,
  daemon: DaemonHandle,
  options: { maxPerSweep?: number; keepUpdated?: boolean; otherSource?: boolean; syncReview?: boolean } = {},
) {
  upstream(daemon);
  const { otherSource, syncReview, ...syncOptions } = options;
  if (syncReview !== undefined) await setSyncReview(page, daemon, syncReview);
  const source = {
    id:"s",kind:"github-issues",label:"Sync test issues",repoRoot:daemon.repo,enabled:false,config:{repo:"acme/demo"},...syncOptions,
  };
  const sources = [source];
  if (otherSource) sources.push({ ...source, id: "other", label: "Other issues", config: { repo: "acme/other" } });
  const res = await page.request.put(`${daemon.baseURL}/api/task-sources/config`,{data:{revision: await taskSourcesRevision(page, daemon), sources}});
  expect(res.ok()).toBe(true);
  await page.goto(`${daemon.baseURL}/#/settings/task-sources`);
  await expect(page.getByRole("checkbox",{name:"Keep imported backlog tasks updated"})).toBeChecked({ checked: options.keepUpdated ?? false });
}
async function enable(page: Page, daemon: DaemonHandle) {
  // A previous uncheck may still be saving. A GET can briefly see the earlier true value
  // before that off write lands, so wait for the PUT caused by this check before reading.
  const saved = page.waitForResponse((response) => {
    if (!response.url().endsWith("/api/task-sources/config")
      || response.request().method() !== "PUT") return false;
    try {
      return JSON.parse(response.request().postData() ?? "{}").sources?.[0]?.keepUpdated === true;
    } catch { return false; }
  });
  await page.getByRole("checkbox",{name:"Keep imported backlog tasks updated"}).check();
  expect((await saved).ok()).toBe(true);
  await expect.poll(async()=> (await (await page.request.get(`${daemon.baseURL}/api/task-sources/config`)).json()).sources[0].keepUpdated).toBe(true);
}

test("imported update setting matches the backlog autopilot typography and card", async ({ page, daemon }) => {
  await configure(page, daemon);
  const updates = page.getByRole("checkbox", { name: "Keep imported backlog tasks updated", exact: true });
  const autopilot = page.getByRole("checkbox", { name: "Allow backlog autopilot to schedule swept tasks" });
  const updateCard = page.locator("label").filter({ has: updates });
  const autopilotCard = page.locator("label").filter({ has: autopilot });
  const style = (locator: Locator, properties: string[]) => locator.evaluate((node, keys) => {
    const computed = getComputedStyle(node);
    return Object.fromEntries(keys.map((key) => [key, computed.getPropertyValue(key)]));
  }, properties);
  const textProperties = ["font-family", "font-size", "font-weight", "line-height", "color"];
  expect(await style(page.getByText("Keep imported backlog tasks updated", { exact: true }), textProperties))
    .toEqual(await style(page.getByText("Allow backlog autopilot", { exact: true }), textProperties));
  const description = updateCard.getByText(/On each sweep, refresh imported details/);
  await expect(description).toBeVisible();
  expect(await style(description, textProperties))
    .toEqual(await style(autopilotCard.getByText(/On, Foreman may schedule tasks/), textProperties));
  const cardProperties = ["padding", "border-width", "border-style", "border-color", "border-radius", "background-color", "gap", "align-items"];
  for (const checked of [false, true]) {
    await updates.setChecked(checked);
    await autopilot.setChecked(checked);
    await page.mouse.move(0, 0);
    await expect(async () => {
      expect(await style(updateCard, cardProperties)).toEqual(await style(autopilotCard, cardProperties));
    }).toPass();
  }
  if (process.env.MC_E2E_EVIDENCE) {
    const dir = artifactsDir("task-source-sync"); mkdirSync(dir, { recursive: true });
    await updates.scrollIntoViewIfNeeded();
    await page.screenshot({ path: `${dir}matching-settings-cards.png` });
  }
});

test("source updates preserve task identity, arrive over SSE, and resolve local conflicts",async({page,context,daemon})=>{
  await configure(page,daemon,{syncReview:false});
  const updates = page.getByRole("checkbox", { name: "Keep imported backlog tasks updated" });
  const updateDescription = "Refresh imported details on each sweep while tasks have not started";
  await expect(updates).toHaveAccessibleDescription(updateDescription);
  await updates.hover();
  await expect(page.locator(".tooltip")).toHaveText(updateDescription);
  await page.mouse.move(0, 0);
  await sweep(page);
  const [task] = await tasks(page,daemon); expect(task).toBeTruthy();
  await page.request.put(`${daemon.baseURL}/api/ui/config`,{data:{layout:"board"}});
  const board = await context.newPage(); await board.goto(`${daemon.baseURL}/#/fleet`);
  const title = board.locator("section.board-backlog .bl-title");
  await expect(title).toHaveText("Imported issue");
  upstream(daemon,{title:"Updated remote issue",body:"Updated remote description"});
  await sweep(page); await expect(title).toHaveText("Imported issue");
  await enable(page,daemon);
  await page.reload(); await expect(page.getByRole("checkbox",{name:"Keep imported backlog tasks updated"})).toBeChecked();
  expect((await sweep(page)).sync.updated).toBe(1);
  await expect(title).toHaveText("Updated remote issue");
  expect((await tasks(page,daemon)).map(t=>t.id)).toEqual([task!.id]);

  expect((await page.request.post(`${daemon.baseURL}/api/tasks/${task!.id}/update`,{data:{intent:"Operator's local notes"}})).ok()).toBe(true);
  upstream(daemon,{title:"A new remote brief",body:"A conflicting description",discoverable:false});
  expect((await sweep(page)).sync.conflicted).toBe(1);
  const review = page.getByRole("article",{name:"Source update for acme/demo#17"});
  await expect(review.getByText("Operator's local notes",{exact:true})).toBeVisible();
  await expect(review.getByText(/A conflicting description/)).toBeVisible();
  for (const [name, description] of [
    ["Use source", "Apply the source values shown here and accept this source revision"],
    ["Keep local", "Keep local values and accept this source revision"],
  ] as const) {
    const action = review.getByRole("button", { name, exact: true });
    await expect(action).toHaveAccessibleDescription(description);
    await action.hover();
    await expect(page.locator(".tooltip")).toHaveText(description);
  }
  if(process.env.MC_E2E_EVIDENCE) {
    const dir=artifactsDir("task-source-sync"); mkdirSync(dir,{recursive:true});
    await page.screenshot({path:`${dir}conflict-review-tooltip.png`});
    await review.scrollIntoViewIfNeeded(); await page.mouse.move(0,0);
    await page.screenshot({path:`${dir}conflict-review.png`});
  }
  await review.getByRole("button",{name:"Keep local",exact:true}).click();
  await expect(review).toHaveCount(0);
  expect((await tasks(page,daemon))[0]!.intent).toBe("Operator's local notes");
  expect((await sweep(page)).sync.unchanged).toBe(1);
  upstream(daemon,{title:"Final source title",body:"Another remote update",discoverable:false});
  await sweep(page);
  await review.getByRole("button",{name:"Use source",exact:true}).click();
  await expect(review).toHaveCount(0); await expect(title).toHaveText("Final source title");
  expect((await tasks(page,daemon))[0]!.intent).toContain("Another remote update");

  expect((await page.request.delete(`${daemon.baseURL}/api/tasks/${task!.id}`)).ok()).toBe(true);
  upstream(daemon); await sweep(page);
  await expect(title).toHaveCount(0); expect(await tasks(page,daemon)).toHaveLength(0);
  await board.close();
});

test("scheduled refresh resumes after daemon restart without losing its baseline",async({page,daemon})=>{
  await configure(page,daemon); await sweep(page); await enable(page,daemon);
  const [before]=await tasks(page,daemon);
  upstream(daemon,{title:"Updated after restart",body:"A later revision",discoverable:false});
  const cfg=await (await page.request.get(`${daemon.baseURL}/api/task-sources/config`)).json();
  expect((await page.request.put(`${daemon.baseURL}/api/task-sources/config`, {
    data: { revision: cfg.revision, sources: cfg.sources.map((source: Record<string, unknown>) => ({ ...source, enabled: true })) },
  })).ok()).toBe(true);
  await daemon.crash(); await daemon.restart();
  await expect.poll(async()=> (await tasks(page,daemon))[0]?.title).toBe("Updated after restart");
  expect((await tasks(page,daemon))[0]!.id).toBe(before!.id);
});

test("older imports need adoption and missing source items leave a visible error", async ({ page, daemon }) => {
  await configure(page, daemon, { syncReview: false });
  await sweep(page);
  const [task] = await tasks(page, daemon);
  // Simulate an import made before content baselines existed.
  withDaemonDb(daemon, (db) => db.prepare("DELETE FROM task_source_sync WHERE task_id = ?").run(task!.id));
  await enable(page, daemon);
  await page.reload();
  await expect(page.getByText(/1 older item needs a sweep before adoption review/)).toBeVisible();
  upstream(daemon, { title: "Changed before adoption" });
  await sweep(page);
  const review = page.getByRole("article", { name: "Source update for acme/demo#17" });
  await expect(review.getByText("Review this older task before enabling updates for it.")).toBeVisible();
  expect((await tasks(page, daemon))[0]!.title).toBe("Imported issue");
  await page.getByRole("checkbox", { name: "Keep imported backlog tasks updated" }).uncheck();
  await expect(review.getByRole("button", { name: "Use source", exact: true })).toBeDisabled();
  await enable(page, daemon);
  await review.getByRole("button", { name: "Use source", exact: true }).click();
  await expect(review).toHaveCount(0);
  expect((await tasks(page, daemon))[0]!.title).toBe("Changed before adoption");
  writeFileSync(daemon.ghIssuesPath, "[]");
  expect((await sweep(page)).sync.skipped).toBe(1);
  await expect(review.locator(".settings-error")).toBeVisible();
  expect((await tasks(page, daemon))[0]!.title).toBe("Changed before adoption");
});

test("Jira link failures render per task instead of poisoning the batch", async ({ page, daemon }) => {
  await setSyncReview(page, daemon, false);
  const source = { id: "s", kind: "jira", repoRoot: daemon.repo, enabled: false, keepUpdated: true,
    config: { site: "acme.atlassian.net", jql: "project = MC" } };
  expect((await page.request.put(`${daemon.baseURL}/api/task-sources/config`, { data: { revision: await taskSourcesRevision(page, daemon), sources: [source] } })).ok()).toBe(true);
  for (const [key, url] of [
    ["MC-1", "https://another.atlassian.net/browse/MC-1"],
    ["MC-2", null],
    ["MC-3", "https://acme.atlassian.net/browse/MC-3"],
  ] as const) {
    const created = await page.request.post(`${daemon.baseURL}/api/tasks`, {
      data: { repoRoot: daemon.repo, title: `Imported ${key}`, intent: "Keep these notes", backlog: true, enabled: false },
    });
    expect(created.ok()).toBe(true);
    const task = await created.json();
    // Model old imported links, then let restart load them into the real registry.
    withDaemonDb(daemon, (db) => db.prepare("UPDATE tasks SET source_id = ?, external_id = ?, source_url = ? WHERE id = ?")
      .run("s", key, url, task.id));
  }
  await daemon.crash(); await daemon.restart();
  await page.goto(`${daemon.baseURL}/#/settings/task-sources`);
  expect((await sweep(page)).sync.skipped).toBe(3);
  const foreign = page.getByRole("article", { name: "Source update for MC-1", exact: true });
  await expect(foreign.locator(".settings-error")).toHaveText("The linked item belongs to another Jira site.");
  await expect(page.getByRole("article", { name: "Source update for MC-2", exact: true }).locator(".settings-error"))
    .toHaveText("The linked Jira item has a missing or invalid URL.");
  await expect(page.getByRole("article", { name: "Source update for MC-3", exact: true }).locator(".settings-error"))
    .toContainText("The linked item was not returned");
  expect((await tasks(page, daemon)).every((task) => task.intent === "Keep these notes")).toBe(true);
  if (process.env.MC_E2E_EVIDENCE) {
    const dir = artifactsDir("task-source-sync"); mkdirSync(dir, { recursive: true });
    await foreign.scrollIntoViewIfNeeded();
    await page.screenshot({ path: `${dir}jira-link-errors.png` });
  }
});

test.describe("scheduled review visibility", () => {
  test.use({ daemonEnv: { MISSION_TASK_SOURCE_TICK_MS: "5000" } });
  test("an open settings page receives conflict-only and error-only sweeps without reload or manual sweep", async ({ page, daemon }) => {
    await configure(page, daemon, { syncReview: false }); await sweep(page); await enable(page, daemon);
    const [task] = await tasks(page, daemon);
    expect((await page.request.post(`${daemon.baseURL}/api/tasks/${task!.id}/update`, {
      data: { intent: "Local notes before scheduled refresh" },
    })).ok()).toBe(true);
    upstream(daemon, { title: "Scheduled remote title", body: "Scheduled remote notes", discoverable: false });
    const schedule = async (enabled: boolean) => {
      const cfg = await (await page.request.get(`${daemon.baseURL}/api/task-sources/config`)).json();
      expect((await page.request.put(`${daemon.baseURL}/api/task-sources/config`, {
        data: { revision: cfg.revision, sources: cfg.sources.map((source: Record<string, unknown>) => ({ ...source, enabled })) },
      })).ok()).toBe(true);
    };
    // The setup's manual sweep is still recent. Pause an enabled schedule to clear its
    // due state, then let the real background tick do the next refresh.
    await schedule(true); await schedule(false); await schedule(true);
    const review = page.getByRole("article", { name: "Source update for acme/demo#17" });
    await expect(review.getByText("Scheduled remote notes", { exact: false })).toBeVisible({ timeout: 15_000 });
    await expect(review.getByText("Local notes before scheduled refresh", { exact: true })).toBeVisible();
    expect((await tasks(page, daemon))[0]!.title).toBe("Imported issue");
    if (process.env.MC_E2E_EVIDENCE) {
      const dir = artifactsDir("task-source-sync"); mkdirSync(dir, { recursive: true });
      await review.scrollIntoViewIfNeeded();
      await page.screenshot({ path: `${dir}scheduled-conflict.png` });
    }
    writeFileSync(daemon.ghIssuesPath, "[]");
    // Reset the schedule's due state through the API, leaving the open page untouched.
    await schedule(false); await schedule(true);
    await expect(review.locator(".settings-error")).toContainText("The linked GitHub issue could not be read", { timeout: 15_000 });
    expect((await tasks(page, daemon))[0]!.title).toBe("Imported issue");
  });
});

test("an upstream blocking-link change that overlaps a local dependency edit is reviewed as a dependencies conflict", async ({ page, daemon }) => {
  const blocker = (number: number) => ({ number, state: "OPEN", title: `Blocker ${number}`,
    url: `https://github.com/acme/infra/issues/${number}` });
  const withBlockers = (...numbers: number[]) => {
    writeFileSync(daemon.ghIssuesPath, JSON.stringify([
      { ...original, state: "OPEN", stateReason: "",
        blockedBy: { nodes: numbers.map(blocker), totalCount: numbers.length } },
      // Outside the sweep's filter: only readable through `gh issue view`.
      ...[98, 99].map((n) => ({ ...blocker(n), body: "", labels: [], stateReason: "", discoverable: false })),
    ]));
  };
  await configure(page, daemon, { syncReview: false });
  withBlockers(99);
  await sweep(page);
  const [task] = await tasks(page, daemon);
  expect(task!.dependencies).toMatchObject([{ type: "source", externalId: "acme/infra#99" }]);
  await enable(page, daemon);

  // The operator drops the blocker locally while upstream swaps it for another one.
  expect((await page.request.post(`${daemon.baseURL}/api/tasks/${task!.id}/update`, { data: { dependencies: [] } })).ok()).toBe(true);
  withBlockers(98);
  expect((await sweep(page)).sync.conflicted).toBe(1);
  expect((await tasks(page, daemon))[0]!.dependencies).toEqual([]);

  const review = page.getByRole("article", { name: "Source update for acme/demo#17" });
  await expect(review.getByText("Local edits overlap with source changes.")).toBeVisible();
  await expect(review.getByText("Blocked by: none", { exact: true })).toBeVisible();
  await expect(review.getByText("Blocked by: acme/infra#98", { exact: true })).toBeVisible();
  await expect(review.getByRole("button", { name: "Use source", exact: true })).toBeEnabled();
  await expect(review.getByRole("button", { name: "Keep local", exact: true })).toBeEnabled();
  if (process.env.MC_E2E_EVIDENCE) {
    const dir = artifactsDir("task-source-sync"); mkdirSync(dir, { recursive: true });
    await review.scrollIntoViewIfNeeded(); await page.mouse.move(0, 0);
    await page.screenshot({ path: `${dir}dependencies-conflict.png` });
  }
  await review.getByRole("button", { name: "Use source", exact: true }).click();
  await expect(review).toHaveCount(0);
  const [resolved] = await tasks(page, daemon);
  expect(resolved!.dependencies).toMatchObject([{ type: "source", externalId: "acme/infra#98" }]);
  expect(resolved!.dependencies).toHaveLength(1);
  expect((await sweep(page)).sync.unchanged).toBe(1);
});

test("GitHub label rules apply without Copy labels and show kind conflicts", async ({ page, daemon }) => {
  await configure(page, daemon, { syncReview: false });
  const advanced = page.getByText("Advanced", { exact: true });
  const mapping = page.getByRole("checkbox", { name: "Map GitHub labels to task kinds" });
  await expect(advanced).toBeVisible();
  expect((await page.request.put(`${daemon.baseURL}/api/feature-flags`, {
    data: { kind: "flag", id: GITHUB_KIND_MAPPING_EDITOR_FLAG_ID, enabled: false },
  })).ok()).toBe(true);
  await expect(advanced).toHaveCount(0);
  await expect(mapping).toHaveCount(0);
  expect((await page.request.put(`${daemon.baseURL}/api/feature-flags`, {
    data: { kind: "flag", id: GITHUB_KIND_MAPPING_EDITOR_FLAG_ID, enabled: true },
  })).ok()).toBe(true);
  await advanced.click();
  await expect(mapping).toBeChecked();
  await expect(page.getByRole("combobox", { name: "Task kind for bug", exact: true })).toHaveValue("bugfix");
  const copyLabels = page.getByRole("checkbox", { name: /Copy the issue/ });
  const copySaved = page.waitForResponse(r => r.url().endsWith("/api/task-sources/config") && r.request().method() === "PUT");
  await copyLabels.uncheck();
  expect((await copySaved).ok()).toBe(true);
  await enable(page, daemon);
  upstream(daemon, { labels: [{ name: "feature" }, { name: "BUG" }] });
  await sweep(page);
  const [imported] = await tasks(page, daemon);
  expect(imported).toMatchObject({ kind: "bugfix", labels: [] });

  const feature = page.getByRole("combobox", { name: "Task kind for feature", exact: true });
  const edited = page.waitForResponse(r => r.url().endsWith("/api/task-sources/config") && r.request().method() === "PUT");
  await feature.selectOption("plan");
  expect((await edited).ok()).toBe(true);
  await page.reload();
  await advanced.click();
  await expect(feature).toHaveValue("plan");
  const evidence = process.env.MC_E2E_EVIDENCE ? artifactsDir("task-source-kind-mapping-shared-validation") : null;
  const editor = page.locator("details").filter({ has: mapping });
  if (evidence) {
    mkdirSync(evidence, { recursive: true });
    await editor.screenshot({ path: `${evidence}advanced-mapping.png` });
  }

  expect((await page.request.post(`${daemon.baseURL}/api/tasks/${imported!.id}/update`, { data: { kind: "document" } })).ok()).toBe(true);
  upstream(daemon, { labels: [{ name: "feature" }], discoverable: false });
  expect((await sweep(page)).sync.conflicted).toBe(1);
  const review = page.getByRole("article", { name: "Source update for acme/demo#17" });
  await expect(review.getByText("Kind: document", { exact: true })).toBeVisible();
  await expect(review.getByText("Kind: plan", { exact: true })).toBeVisible();
  if (evidence) {
    await review.screenshot({ path: `${evidence}kind-conflict.png` });
  }
  await review.getByRole("button", { name: "Use source", exact: true }).click();
  await expect(review).toHaveCount(0);
  expect(await tasks(page, daemon)).toMatchObject([{ id: imported!.id, kind: "plan", labels: [] }]);

  async function saveRuleChange(action: () => Promise<void>) {
    const response = page.waitForResponse(r => r.url().endsWith("/api/task-sources/config") && r.request().method() === "PUT");
    await action();
    expect((await response).ok()).toBe(true);
  }
  const documentation = page.getByRole("textbox", { name: "GitHub label documentation", exact: true });
  await saveRuleChange(async () => {
    await documentation.fill(" docs-only ");
    await documentation.press("Enter");
  });
  await page.reload();
  await advanced.click();
  const renamed = page.getByRole("textbox", { name: "GitHub label docs-only", exact: true });
  await expect(renamed).toHaveValue("docs-only");
  await expect(documentation).toHaveCount(0);
  await expect(page.getByRole("combobox", { name: "Task kind for docs-only", exact: true })).toHaveValue("document");

  for (const [value, message] of [
    ["  ", "Enter a GitHub label name."],
    ["bUg", "This label already has a rule."],
  ] as const) {
    await renamed.fill(value);
    await renamed.press("Enter");
    await expect(editor.getByRole("alert")).toHaveText(message);
    await expect(renamed).toHaveValue("docs-only");
  }
  if (evidence) {
    await page.mouse.move(0, 0);
    await editor.screenshot({ path: `${evidence}advanced-label-validation.png` });
  }
  await page.reload();
  await advanced.click();
  const ruleGroup = page.getByRole("group", { name: "Ordered label rules" });
  await expect(ruleGroup.getByRole("textbox")).toHaveCount(4);
  await expect(page.getByRole("textbox", { name: "GitHub label bug", exact: true })).toHaveValue("bug");
  await expect(renamed).toHaveValue("docs-only");
  await expect(ruleGroup.getByRole("button", { name: "Move bug up", exact: true })).toBeDisabled();
  await expect(ruleGroup.getByRole("button", { name: "Move docs-only down", exact: true })).toBeDisabled();

  await page.getByRole("button", { name: "+ Add rule", exact: true }).click();
  await page.getByRole("textbox", { name: "New GitHub label" }).fill("Type: Bug");
  await saveRuleChange(() => page.getByRole("button", { name: "Add rule", exact: true }).click());
  await saveRuleChange(() => page.getByRole("button", { name: "Move Type: Bug up", exact: true }).click());
  const ruleKinds = ruleGroup.getByRole("combobox");
  await expect(ruleKinds.nth(3)).toHaveAccessibleName("Task kind for Type: Bug");
  const moveDown = ruleGroup.getByRole("button", { name: "Move Type: Bug down", exact: true });
  await saveRuleChange(() => moveDown.click());
  await expect(ruleKinds.nth(4)).toHaveAccessibleName("Task kind for Type: Bug");
  await expect(moveDown).toBeDisabled();
  await saveRuleChange(() => page.getByRole("button", { name: "Remove Type: Bug rule" }).click());
  await expect(ruleKinds).toHaveCount(4);
  await saveRuleChange(() => ruleGroup.getByRole("button", { name: "Move feature up", exact: true }).click());
  await expect(ruleKinds.first()).toHaveAccessibleName("Task kind for feature");
  await saveRuleChange(() => page.getByRole("button", { name: "Reset to defaults" }).click());
  await page.reload();
  await advanced.click();
  await expect(ruleKinds).toHaveCount(4);
  const starterRules = [
    ["bug", "bugfix"],
    ["feature", "ship"],
    ["enhancement", "ship"],
    ["documentation", "document"],
  ] as const;
  for (const [index, [label, kind]] of starterRules.entries()) {
    const field = ruleGroup.getByRole("textbox").nth(index);
    await expect(field).toHaveValue(label);
    await expect(ruleKinds.nth(index)).toHaveAccessibleName(`Task kind for ${label}`);
    await expect(ruleKinds.nth(index)).toHaveValue(kind);
  }
  await expect(renamed).toHaveCount(0);
  await expect(ruleGroup.getByRole("button", { name: "Move bug up", exact: true })).toBeDisabled();
  await expect(ruleGroup.getByRole("button", { name: "Move documentation down", exact: true })).toBeDisabled();
  if (evidence) {
    await page.mouse.move(0, 0);
    await editor.screenshot({ path: `${evidence}starter-rules-restored.png` });
  }

  await saveRuleChange(() => mapping.uncheck());
  await expect(feature).toBeDisabled();
  await expect(page.getByText("Label mapping off", { exact: true })).toBeVisible();
  expect((await sweep(page)).sync.unchanged).toBe(1);
  expect(await tasks(page, daemon)).toMatchObject([{ id: imported!.id, kind: "plan" }]);
});

const batchPath = "**/api/task-sources/s/sync/resolve";

async function enableSyncReview(page: Page, daemon: DaemonHandle) {
  await setSyncReview(page, daemon, true);
}

test("the Sync review tab resolves a selection and reports a stale review before keeping the rest", async ({ page, daemon }) => {
  await page.setViewportSize({ width: 1440, height: 920 });
  await configure(page, daemon, { maxPerSweep: 50 });
  const issues = Array.from({ length: 39 }, (_, index) => {
    const number = 17 + index;
    return { ...original, number, title: `Imported issue ${number}`, url: `https://github.com/acme/demo/issues/${number}` };
  });
  const writeIssues = (data: typeof issues) => writeFileSync(daemon.ghIssuesPath, JSON.stringify(data));
  writeIssues(issues);
  await sweep(page);
  await enable(page, daemon);
  const imported = await tasks(page, daemon);
  expect(imported).toHaveLength(39);
  const taskFor = (number: number) => imported.find(task => task.source?.externalId === `acme/demo#${number}`)!;
  const editIntent = async (number: number, intent: string) => {
    expect((await page.request.post(`${daemon.baseURL}/api/tasks/${taskFor(number).id}/update`, { data: { intent } })).ok()).toBe(true);
  };
  for (const issue of issues.slice(0, 13)) await editIntent(issue.number, `Local notes for ${issue.number}`);
  writeIssues(issues.filter(issue => issue.number !== 29).map(issue => issue.number < 29
    ? { ...issue, title: `Source revision for ${issue.number}`, body: `Source notes for ${issue.number}` }
    : issue));
  // The daemon checks up to 25 linked items per sweep, independently of the import cap.
  await sweep(page);
  await sweep(page);

  const reviewTab = page.getByRole("tab", { name: /^Sync review/ });
  await expect(reviewTab).toBeVisible();
  await setSyncReview(page, daemon, false);
  await expect(reviewTab).toHaveCount(0);
  expect((await page.request.post(`${daemon.baseURL}/api/task-sources/s/sync/resolve`, {
    data: { choice: "local", reviews: [{ taskId: taskFor(17).id, version: "preview-off" }] },
  })).status()).toBe(404);
  await enableSyncReview(page, daemon);

  const configuration = page.getByRole("tab", { name: "Configuration", exact: true });
  await expect(configuration).toHaveAttribute("aria-selected", "true");
  await expect(page.getByRole("article", { name: /^Source update for/ })).toHaveCount(0);
  await configuration.focus();
  await configuration.press("ArrowRight");
  await expect(reviewTab).toBeFocused();
  await expect(reviewTab).toHaveAccessibleName("Sync review 13");
  await expect(reviewTab).toHaveAccessibleDescription("Review updates for linked backlog items");

  const panel = page.getByRole("tabpanel", { name: /^Sync review/ });
  const selectAll = panel.getByRole("checkbox", { name: "Select all", exact: true });
  const select = (number: number) => panel.getByRole("checkbox", { name: `Select Imported issue ${number}`, exact: true });
  const review = (number: number) => panel.getByRole("article", { name: `Source update for acme/demo#${number}`, exact: true });
  const useSource = panel.getByRole("button", { name: "Use source", exact: true });
  const keepLocal = panel.getByRole("button", { name: "Keep local", exact: true });

  await expect(panel.getByText(/39 linked backlog items/)).toBeVisible();
  const queue = panel.getByRole("region", { name: "Pending sync reviews" });
  expect(await queue.evaluate((element) => element.scrollHeight > element.clientHeight)).toBe(true);
  await expect(page.getByRole("checkbox", { name: "Keep imported backlog tasks updated" })).toBeHidden();
  await expect(useSource).toBeDisabled();
  await expect(select(29)).toBeDisabled();
  await expect(review(29).getByText(/Refresh error/)).toBeVisible();
  await review(17).locator("summary").getByText("Imported issue 17", { exact: true }).click();
  await expect(review(17).getByText("Local notes for 17", { exact: true })).toBeVisible();
  await expect(review(17).getByText(/Source notes for 17/)).toBeVisible();
  await select(17).check();
  await select(18).check();
  await expect(selectAll).toBeChecked({ indeterminate: true });
  await expect(panel.getByText(/2 of 12 selected/)).toBeVisible();
  const useSourceTip = "Apply the source values to the selected backlog items";
  await expect(useSource).toHaveAccessibleDescription(useSourceTip);
  await useSource.hover();
  await expect(page.locator(".tooltip").filter({ hasText: useSourceTip })).toBeVisible();

  const evidence = process.env.MC_E2E_EVIDENCE ? artifactsDir("task-source-sync") : null;
  if (evidence) {
    mkdirSync(evidence, { recursive: true });
    await page.mouse.move(0, 0);
    await page.screenshot({ path: `${evidence}sync-review-tab.png` });
  }

  const release = Promise.withResolvers<void>();
  await page.route(batchPath, async route => {
    await release.promise;
    await editIntent(18, "Newer local edit for 18");
    await route.continue();
  }, { times: 1 });
  try {
    await useSource.click();
    await expect(panel.getByRole("status")).toHaveText("Resolving reviews… 0 of 2 processed.");
    await expect(keepLocal).toBeDisabled();
  } finally {
    release.resolve();
  }
  await expect(panel.getByRole("status")).toHaveText("Resolved 1 of 2 selected reviews.");
  await expect(panel.getByRole("alert")).toContainText("acme/demo#18");
  await expect(panel.getByRole("alert")).toContainText("This review changed.");
  await expect(review(17)).toHaveCount(0);
  await expect(select(18)).not.toBeChecked();
  if (evidence) await page.screenshot({ path: `${evidence}sync-review-partial-result.png` });

  await selectAll.check();
  await expect(select(18)).toBeChecked();
  await expect(select(19)).toBeChecked();
  await expect(select(28)).toBeChecked();
  await expect(select(29)).not.toBeChecked();
  await keepLocal.click();
  await expect(panel.getByRole("status")).toHaveText("Resolved 11 of 11 selected reviews.");
  await expect(panel.getByRole("article")).toHaveCount(1);
  await expect(review(29)).toBeVisible();
  await expect(selectAll).toBeDisabled();
  await expect(useSource).toBeDisabled();
  await expect(keepLocal).toBeDisabled();
  const byId = new Map((await tasks(page, daemon)).map(task => [task.id, task]));
  expect(byId.get(taskFor(17).id)?.intent).toContain("Source notes for 17");
  expect(byId.get(taskFor(18).id)?.intent).toBe("Newer local edit for 18");
  for (const { number } of issues.slice(2, 13)) expect(byId.get(taskFor(number).id)?.intent).toBe(`Local notes for ${number}`);
  await configuration.click();
  await expect(page.getByRole("checkbox", { name: "Keep imported backlog tasks updated" })).toBeChecked();
  await expect(page.getByRole("article", { name: /^Source update for/ })).toHaveCount(0);
});

type BatchRequest = { choice: "source" | "local"; reviews: SourceSyncResolutionTarget[] };

function pendingReviews(count: number): SourceSyncReview[] {
  return Array.from({ length: count }, (_, index) => {
    const number = index + 1;
    const title = `Imported task ${number}`;
    const local = { title, intent: "Local edits", priority: null, labels: [] };
    return {
      taskId: `task-${number}`, sourceId: "s", externalId: `acme/demo#${number}`, title,
      local, remote: { ...local, intent: "Updated source text" }, conflicts: ["brief"],
      adoption: false, checkedAt: null, error: null, version: `review-version-${number}`,
    };
  });
}

const scriptedSyncTest = test.extend<{ syncConfigRoute: SwitchableRoute }>({
  syncConfigRoute: async ({ page, daemon }, provide) => {
    const configRoute = await routeSwitchable(page, `${daemon.baseURL}/api/task-sources/config`);
    try {
      await provide(configRoute);
    } finally {
      // The page can still poll while the daemon stops. Pass new reads through and
      // drain any in-flight rewrites before the daemon dependency tears down.
      await configRoute.use(null);
    }
  },
});

async function openScriptedSyncQueue(
  { page, daemon, syncConfigRoute }: { page: Page; daemon: DaemonHandle; syncConfigRoute: SwitchableRoute },
  queue: { reviews: SourceSyncReview[]; beforeRead?: () => Promise<void> },
  otherSource = false,
) {
  // Script only review state at the HTTP boundary. The built dashboard still owns
  // selection, chunking and refresh. The real resolver is exercised by the 39-item case.
  await syncConfigRoute.use(async route => {
    if (route.request().method() !== "GET") return route.continue();
    const response = await route.fetch();
    const view: TaskSourcesView = await response.json();
    await queue.beforeRead?.();
    await route.fulfill({ response, json: { ...view, sync: queue.reviews } });
  });
  await enableSyncReview(page, daemon);
  await configure(page, daemon, { keepUpdated: true, otherSource });
  await page.getByRole("tab", { name: /^Sync review/ }).press("Enter");
  const panel = page.getByRole("tabpanel", { name: /^Sync review/ });
  return {
    panel,
    selectAll: panel.getByRole("checkbox", { name: "Select all", exact: true }),
    useSource: panel.getByRole("button", { name: "Use source", exact: true }),
    keepLocal: panel.getByRole("button", { name: "Keep local", exact: true }),
  };
}

scriptedSyncTest("Sync review keeps its in-flight guard and partial result across source switches", async ({ page, daemon, syncConfigRoute }) => {
  const initial = pendingReviews(2);
  const accepted = initial[0]!;
  const stale = initial[1]!;
  const queue = { reviews: initial };
  const { panel, selectAll, useSource, keepLocal } = await openScriptedSyncQueue({ page, daemon, syncConfigRoute }, queue, true);
  const directory = page.getByRole("list", { name: "Configured task sources" });
  const originalSource = directory.getByRole("button", { name: /^Sync test issues / });
  const otherSource = directory.getByRole("button", { name: /^Other issues / });
  const reviewTab = page.getByRole("tab", { name: /^Sync review/ });
  const status = panel.getByRole("status");
  const release = Promise.withResolvers<void>();
  const requests: BatchRequest[] = [];
  await page.route(batchPath, async route => {
    requests.push(route.request().postDataJSON());
    await release.promise;
    queue.reviews = [stale];
    await route.fulfill({ json: { results: [
      { taskId: accepted.taskId, error: null },
      { taskId: stale.taskId, error: "This review changed." },
    ] } });
  });

  try {
    await selectAll.check();
    await useSource.click();
    await expect.poll(() => requests.length).toBe(1);
    await expect(status).toHaveText("Resolving reviews… 0 of 2 processed.");
    await otherSource.click();
    await reviewTab.click();
    await expect(panel.getByText("No sync reviews waiting.")).toBeVisible();
    await expect(status).toBeEmpty();
    await originalSource.click();
    await reviewTab.click();
    await expect(status).toHaveText("Resolving reviews… 0 of 2 processed.");
    await expect(selectAll).toBeDisabled();
    await expect(panel.getByRole("checkbox", { name: "Select Imported task 2", exact: true })).toBeDisabled();
    await expect(useSource).toBeDisabled();
    await expect(keepLocal).toBeDisabled();
  } finally {
    release.resolve();
  }

  const failure = panel.getByRole("alert");
  await expect(status).toHaveText("Resolved 1 of 2 selected reviews.");
  await expect(failure).toContainText("acme/demo#2 · This review changed.");
  await otherSource.click();
  await originalSource.click();
  await reviewTab.click();
  await expect(status).toHaveText("Resolved 1 of 2 selected reviews.");
  await expect(failure).toContainText("acme/demo#2 · This review changed.");
  const remaining = panel.getByRole("checkbox", { name: "Select Imported task 2", exact: true });
  await expect(remaining).toBeEnabled();
  await expect(remaining).not.toBeChecked();
  await expect(useSource).toBeDisabled();
  await expect(keepLocal).toBeDisabled();
  expect(requests).toEqual([{
    choice: "source",
    reviews: initial.map(({ taskId, version }) => ({ taskId, version })),
  }]);
});

scriptedSyncTest("Sync review splits 101 versioned targets into two requests and shows an empty queue", async ({ page, daemon, syncConfigRoute }) => {
  const initial = pendingReviews(101);
  const queue = { reviews: initial };
  const { panel, selectAll, useSource, keepLocal } = await openScriptedSyncQueue({ page, daemon, syncConfigRoute }, queue);
  const first = panel.getByRole("checkbox", { name: "Select Imported task 1", exact: true });
  await first.check();
  await expect(useSource).toBeEnabled();
  await expect(keepLocal).toBeEnabled();

  // A newer version arrives through the ordinary config poll before submission.
  const latest = [{ ...initial[0]!, version: "new-version" }, ...initial.slice(1)];
  queue.reviews = latest;
  await expect(first).not.toBeChecked();
  await expect(useSource).toBeDisabled();
  await expect(keepLocal).toBeDisabled();

  const requests: BatchRequest[] = [];
  await page.route(batchPath, async route => {
    const batch: BatchRequest = route.request().postDataJSON();
    requests.push(batch);
    const accepted = new Set(batch.reviews.map(({ taskId }) => taskId));
    queue.reviews = queue.reviews.filter(({ taskId }) => !accepted.has(taskId));
    await route.fulfill({ json: { results: batch.reviews.map(({ taskId }) => ({ taskId, error: null })) } });
  });
  await selectAll.check();
  await expect(panel.getByText("101 of 101 selected", { exact: true })).toBeVisible();
  await first.uncheck();
  await expect(panel.getByText("100 of 101 selected", { exact: true })).toBeVisible();
  await expect(selectAll).toBeChecked({ indeterminate: true });
  await selectAll.check();
  await selectAll.uncheck();
  await expect(panel.getByText("0 of 101 selected", { exact: true })).toBeVisible();
  await expect(first).not.toBeChecked();
  await expect(useSource).toBeDisabled();
  await expect(keepLocal).toBeDisabled();
  await selectAll.check();
  await useSource.click();
  await expect(panel.getByRole("status")).toHaveText("Resolved 101 of 101 selected reviews.");
  const targets = latest.map(({ taskId, version }) => ({ taskId, version }));
  expect(requests).toEqual([
    { choice: "source", reviews: targets.slice(0, 100) },
    { choice: "source", reviews: targets.slice(100) },
  ]);
  await expect(panel.getByText("No sync reviews waiting.", { exact: true })).toBeVisible();
  await expect(selectAll).toHaveCount(0);
  await expect(useSource).toHaveCount(0);
  await expect(keepLocal).toHaveCount(0);
});

test("Sync review keeps pending reviews visible but disables resolution when imported updates are off", async ({ page, daemon }) => {
  await configure(page, daemon, { keepUpdated: true });
  await sweep(page);
  const [task] = await tasks(page, daemon);
  expect(task).toBeTruthy();
  const edited = await page.request.post(`${daemon.baseURL}/api/tasks/${task!.id}/update`, {
    data: { intent: "Local notes" },
  });
  expect(edited.ok()).toBe(true);
  upstream(daemon, { title: "Proposed issue title", body: "Updated source description" });
  expect((await sweep(page)).sync.conflicted).toBe(1);
  await enableSyncReview(page, daemon);

  const reviewTab = page.getByRole("tab", { name: "Sync review 1", exact: true });
  const configuration = page.getByRole("tab", { name: "Configuration", exact: true });
  const panel = page.getByRole("tabpanel", { name: /^Sync review/ });
  const review = panel.getByRole("article", { name: "Source update for acme/demo#17", exact: true });
  const select = review.getByRole("checkbox", { name: "Select Imported issue", exact: true });
  const useSource = panel.getByRole("button", { name: "Use source", exact: true });
  const keepLocal = panel.getByRole("button", { name: "Keep local", exact: true });
  await reviewTab.click();
  await select.check();
  await expect(useSource).toBeEnabled();
  await expect(keepLocal).toBeEnabled();

  await configuration.click();
  const saved = page.waitForResponse(response =>
    response.url().endsWith("/api/task-sources/config") && response.request().method() === "PUT",
  );
  const updates = page.getByRole("checkbox", { name: "Keep imported backlog tasks updated", exact: true });
  await updates.uncheck();
  expect((await saved).ok()).toBe(true);
  await reviewTab.click();

  await expect(review).toBeVisible();
  await review.locator("summary").getByText("Imported issue", { exact: true }).click();
  await expect(review.getByText("Proposed issue title", { exact: true })).toBeVisible();
  await expect(select).toBeDisabled();
  await expect(select).not.toBeChecked();
  await expect(panel.getByRole("checkbox", { name: "Select all", exact: true })).toBeDisabled();
  await expect(useSource).toBeDisabled();
  await expect(keepLocal).toBeDisabled();
  await expect(panel.getByText("Turn on Keep imported backlog tasks updated in Configuration to resolve reviews.", {
    exact: true,
  })).toBeVisible();

  await configuration.click();
  await enable(page, daemon);
  await reviewTab.click();
  await expect(select).toBeEnabled();
  await expect(select).not.toBeChecked();
  await expect(panel.getByText("0 of 1 selected", { exact: true })).toBeVisible();
  await expect(useSource).toBeDisabled();
  await expect(keepLocal).toBeDisabled();
});

scriptedSyncTest("Sync review waits for an applied queue refresh after a batch deadline during a settings save", async ({ page, daemon, syncConfigRoute }) => {
  const time = new Date("2026-01-01T12:00:00Z");
  await page.clock.install({ time });
  await page.clock.pauseAt(new Date(time.getTime() + 1_000));
  await page.addInitScript(() => {
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    AbortSignal.timeout = (ms) => {
      if (ms !== 60_000) return timeout(ms);
      const deadline = new AbortController();
      window.addEventListener("fixture:sync-batch-deadline", () => {
        deadline.abort(new DOMException("The sync request timed out.", "TimeoutError"));
      }, { once: true });
      return AbortSignal.any([timeout(ms), deadline.signal]);
    };
  });
  const initial = pendingReviews(2);
  const queue = { reviews: initial };
  const { panel, selectAll, useSource, keepLocal } = await openScriptedSyncQueue({ page, daemon, syncConfigRoute }, queue);
  const saveStarted = Promise.withResolvers<void>();
  const finishSave = Promise.withResolvers<void>();
  await page.route("**/api/task-sources/config", async route => {
    if (route.request().method() !== "PUT") return route.fallback();
    saveStarted.resolve();
    await finishSave.promise;
    await route.continue();
  });
  const batchStarted = Promise.withResolvers<void>();
  const finishBatch = Promise.withResolvers<void>();
  await page.route(batchPath, async route => {
    // The daemon applied the first review before its reply stalled.
    queue.reviews = initial.slice(1);
    batchStarted.resolve();
    await finishBatch.promise;
    await route.abort().catch(() => {});
  }, { times: 1 });

  const status = panel.getByRole("status");
  const first = panel.getByRole("checkbox", { name: "Select Imported task 1", exact: true });
  try {
    await page.getByRole("tab", { name: "Configuration", exact: true }).click();
    await page.getByRole("checkbox", { name: "Allow backlog autopilot to schedule swept tasks" }).check();
    await saveStarted.promise;
    await page.getByRole("tab", { name: /^Sync review/ }).click();
    await first.check();
    await keepLocal.click();
    await batchStarted.promise;
    await page.evaluate(() => window.dispatchEvent(new Event("fixture:sync-batch-deadline")));

    await expect(status).toHaveText("Resolved 0 of 1 selected review. Waiting for the review queue to refresh.");
    await expect(panel.getByRole("alert")).toContainText("Check the current queue before retrying. The sync request timed out.");
    await expect(first).toBeVisible();
    await expect(first).toBeDisabled();
    await expect(selectAll).toBeDisabled();
    await expect(useSource).toBeDisabled();
    await expect(keepLocal).toBeDisabled();
  } finally {
    finishBatch.resolve();
    finishSave.resolve();
  }

  await expect(status).toHaveText("Resolved 0 of 1 selected review.");
  await expect(first).toHaveCount(0);
  await expect(selectAll).toBeEnabled();
  const remaining = panel.getByRole("checkbox", { name: "Select Imported task 2", exact: true });
  await remaining.check();
  await expect(useSource).toBeEnabled();
  await expect(keepLocal).toBeEnabled();
});

scriptedSyncTest("Sync review applies a slow post-batch read without a poll superseding it", async ({ page, daemon, syncConfigRoute }) => {
  const time = new Date("2026-01-01T12:00:00Z");
  await page.clock.install({ time });
  await page.clock.pauseAt(new Date(time.getTime() + 1_000));
  const initial = pendingReviews(2);
  const queue = { reviews: initial };
  const { panel, selectAll, useSource } = await openScriptedSyncQueue({ page, daemon, syncConfigRoute }, queue);
  const releaseFirstRead = Promise.withResolvers<void>();
  const releaseLaterReads = Promise.withResolvers<void>();
  let reads = 0;
  await page.route("**/api/task-sources/config", async route => {
    if (route.request().method() !== "GET") return route.fallback();
    reads++;
    await (reads === 1 ? releaseFirstRead.promise : releaseLaterReads.promise);
    await route.fallback();
  });
  await page.route(batchPath, async route => {
    const batch: BatchRequest = route.request().postDataJSON();
    queue.reviews = initial.slice(1);
    await route.fulfill({ json: { results: batch.reviews.map(({ taskId }) => ({ taskId, error: null })) } });
  });

  const first = panel.getByRole("checkbox", { name: "Select Imported task 1", exact: true });
  const remaining = panel.getByRole("checkbox", { name: "Select Imported task 2", exact: true });
  try {
    await first.check();
    await useSource.click();
    await expect.poll(() => reads).toBe(1);
    // Cross two polling ticks while the read after the batch is still pending.
    await page.clock.runFor(8_000);
    await expect(selectAll).toBeDisabled();
    releaseFirstRead.resolve();

    await expect(panel.getByRole("status")).toHaveText("Resolved 1 of 1 selected review.");
    await expect(first).toHaveCount(0);
    await expect(remaining).toBeEnabled();
    expect(reads).toBe(1);
  } finally {
    releaseFirstRead.resolve();
    releaseLaterReads.resolve();
  }
});

scriptedSyncTest("Sync review refreshes after an unconfirmed batch and withholds remaining requests", async ({ page, daemon, syncConfigRoute }) => {
  const time = new Date("2026-01-01T12:00:00Z");
  await page.clock.install({ time });
  await page.clock.pauseAt(new Date(time.getTime() + 1_000));
  const initial = pendingReviews(201);
  const queue: { reviews: SourceSyncReview[]; beforeRead?: () => Promise<void> } = { reviews: initial };
  const { panel, selectAll, useSource, keepLocal } = await openScriptedSyncQueue({ page, daemon, syncConfigRoute }, queue);
  const release = Promise.withResolvers<void>();
  let readingAfterFailure = false;
  const requests: BatchRequest[] = [];
  await page.route(batchPath, async route => {
    const batch: BatchRequest = route.request().postDataJSON();
    requests.push(batch);
    if (requests.length === 2) {
      // The server resolved one more review before the acknowledgement was lost.
      queue.reviews = queue.reviews.filter(({ taskId }) => taskId !== initial[100]!.taskId);
      queue.beforeRead = async () => {
        readingAfterFailure = true;
        await release.promise;
      };
      await route.fulfill({ status: 503, json: { error: "Batch acknowledgement unavailable." } });
      return;
    }
    const accepted = new Set(batch.reviews.map(({ taskId }) => taskId));
    queue.reviews = queue.reviews.filter(({ taskId }) => !accepted.has(taskId));
    await route.fulfill({ json: { results: batch.reviews.map(({ taskId }) => ({ taskId, error: null })) } });
  });

  await selectAll.press("Space");
  await expect(panel.getByText("201 of 201 selected", { exact: true })).toBeVisible();
  try {
    await keepLocal.press("Enter");
    // With polling paused, the read can only come from the failed request's refresh.
    await expect.poll(() => readingAfterFailure).toBe(true);
    await expect(panel.getByRole("status")).toHaveText("Resolving reviews… 100 of 201 processed.");
    await expect(keepLocal).toBeDisabled();
  } finally {
    release.resolve();
  }
  await expect(panel.getByRole("status")).toHaveText("Resolved 100 of 201 selected reviews.");
  await expect(panel.getByRole("alert")).toContainText("Check the current queue before retrying. Batch acknowledgement unavailable.");
  await expect(panel.getByRole("article", { name: "Source update for acme/demo#101", exact: true })).toHaveCount(0);
  await expect(panel.getByRole("article", { name: "Source update for acme/demo#201", exact: true })).toHaveCount(1);
  await expect(useSource).toBeDisabled();
  await expect(keepLocal).toBeDisabled();
  const targets = initial.map(({ taskId, version }) => ({ taskId, version }));
  expect(requests).toEqual([
    { choice: "local", reviews: targets.slice(0, 100) },
    { choice: "local", reviews: targets.slice(100, 200) },
  ]);
});
