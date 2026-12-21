import { mkdirSync, writeFileSync } from "node:fs";
import { expect, test } from "../fixtures/test.ts";
import { taskSourcesRevision } from "../fixtures/task-sources.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import type { Locator, Page } from "@playwright/test";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import type { Task } from "../../src/shared/types.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";
import { GITHUB_KIND_MAPPING_EDITOR_FLAG_ID } from "../../src/shared/feature-flag-registry.ts";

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
async function configure(page: Page, daemon: DaemonHandle) {
  upstream(daemon);
  const res = await page.request.put(`${daemon.baseURL}/api/task-sources/config`,{data:{revision: await taskSourcesRevision(page, daemon), sources:[{
    id:"s",kind:"github-issues",label:"Sync test issues",repoRoot:daemon.repo,enabled:false,config:{repo:"acme/demo"},
  }]}});
  expect(res.ok()).toBe(true);
  await page.goto(`${daemon.baseURL}/#/settings/task-sources`);
  await expect(page.getByRole("checkbox",{name:"Keep imported backlog tasks updated"})).not.toBeChecked();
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
  await configure(page,daemon);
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
  await configure(page, daemon);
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
    await configure(page, daemon); await sweep(page); await enable(page, daemon);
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
  await configure(page, daemon);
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
  await configure(page, daemon);
  const advanced = page.getByText("Advanced", { exact: true });
  const mapping = page.getByRole("checkbox", { name: "Map GitHub labels to task kinds" });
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
