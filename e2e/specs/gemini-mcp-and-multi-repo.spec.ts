import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Page } from "@playwright/test";
import type { Session, Task } from "../../src/shared/types.ts";
import { test, expect } from "../fixtures/test.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { recordsIn } from "../fixtures/records.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";
import { expectRowStatus, openSetupFamily, setupRow } from "../fixtures/setup-panel.ts";

/**
 * Gemini (Antigravity) inside the Mission Control ecosystem, end to end on `agy acp`: a
 * two-repository task dispatched from the dashboard reaches agy with the secondary checkout in
 * `session/new`'s `additionalDirectories` and Mission's MCP server in its `mcpServers`, never as
 * command-line flags. agy asks permission for every MCP call (`call_mcp_tool`); the driver allows
 * Mission's own operator-input tool without a card, so the agent asks through the real
 * `request_input` tool, the question is answered in the Attention Inbox and the answer reaches
 * the agent as its next turn. Each turn's `PromptResponse.usage` is one `usage_ledger` row,
 * valued at Google's published rate for the model. The MCP call is in the Activity rail under
 * its server and tool, read back from agy's transcript.
 *
 * The agent is `e2e/fixtures/fake-agy.mjs`: no model tokens, no Google API, and no read of the
 * operator's `~/.gemini` (the daemon's `HOME` is disposable).
 */

test.use({ viewport: { width: 1400, height: 900 }, daemonEnv: { MISSION_POLL_MS: "100" } });

const EVIDENCE = artifactsDir("gemini-mcp-and-multi-repo");

async function shoot(page: Page, name: string): Promise<void> {
  if (!process.env.MC_E2E_EVIDENCE) return;
  mkdirSync(EVIDENCE, { recursive: true });
  await page.mouse.move(0, 0);
  await page.screenshot({ path: join(EVIDENCE, `${name}.png`) });
}

/** Every ACP request the fake received for one method, oldest first. */
function acp<T = Record<string, unknown>>(daemon: DaemonHandle, method: string): T[] {
  const prefix = `${method.replace(/\//g, "_")}-`;
  return recordsIn<{ params: T }>(join(daemon.recordDir, "agy-acp"), (file) => file.startsWith(prefix)).map((r) => r.params);
}

async function sessions(daemon: DaemonHandle): Promise<Session[]> {
  return (await (await fetch(`${daemon.baseURL}/api/sessions`)).json()) as Session[];
}

async function task(daemon: DaemonHandle, id: string): Promise<Task | undefined> {
  const tasks = (await (await fetch(`${daemon.baseURL}/api/tasks`)).json()) as Task[];
  return tasks.find((t) => t.id === id);
}

test("a two-repo Gemini task carries Mission's tools, asks in the inbox, writes both checkouts and records its tokens", async ({
  dashboard: page,
  daemon,
}) => {
  test.setTimeout(180_000);
  // Preserve this test's paid-account pricing check. The default fake uses Google plan quota.
  writeFileSync(join(daemon.recordDir, "fake-agy-state.json"), JSON.stringify({ apiKey: true }));
  await page.goto(`${daemon.baseURL}/#/settings/feature-flags`);
  const flag = page.getByRole("button", { name: /^Gemini via Antigravity CLI:/ });
  await flag.click();
  await expect(flag).toHaveAccessibleName("Gemini via Antigravity CLI: on");

  // Exercise the driver's Mission MCP allowlist through a native permission request.
  // The fixture handles this command without a permission request in Auto.
  const config = await page.request.put(`${daemon.baseURL}/api/harnesses/config`, { data: { autoModeOnDispatch: false } });
  expect(config.ok(), await config.text()).toBe(true);

  await page.goto(`${daemon.baseURL}/#/fleet`);
  await page.getByRole("button", { name: "Dispatch" }).click();
  const dialog = page.getByRole("dialog", { name: "Dispatch an agent" });
  // `Escape` after each repo field closes the portaled listbox before the next control.
  await dialog.getByPlaceholder("search repos or type a path…").fill(daemon.repo);
  await page.keyboard.press("Escape");
  await dialog.getByLabel("Agent").selectOption("gemini");
  // Gemini now declares multi-repository dispatch, so the dialog offers a second checkout.
  await dialog.getByRole("button", { name: "Add another repo" }).click();
  await dialog.getByPlaceholder("repo to attach…").fill(daemon.secondRepo);
  await page.keyboard.press("Escape");
  await dialog.getByRole("button", { name: "Attach repo" }).click();
  await expect(dialog.getByRole("button", { name: `Detach repo: ${daemon.secondRepo}` })).toBeVisible();
  await dialog.getByPlaceholder("What should this agent do?").fill("AGY_MCP choose the schema");
  await dialog.getByLabel("Kind").selectOption("ship");
  await dialog.locator("select").filter({ hasText: "finish without a Workflow" }).selectOption("__none");
  await expectContentClearsBorder(dialog);
  await shoot(page, "dispatch-two-repos");
  const created = page.waitForResponse((r) => r.url().endsWith("/api/tasks") && r.request().method() === "POST");
  await dialog.getByRole("button", { name: "Dispatch now" }).click();
  const response = await created;
  expect(response.ok(), await response.text()).toBe(true);
  const { id: taskId } = (await response.json()) as Task;
  await expect(dialog).toBeHidden();

  let running: Task | undefined;
  await expect
    .poll(async () => {
      running = await task(daemon, taskId);
      return Boolean(running?.worktreePath && running.extraRepos.length === 1 && running.extraRepos[0]!.worktreePath);
    }, { timeout: 30_000 })
    .toBe(true);
  const secondary = running!.extraRepos[0]!.worktreePath!;
  expect(secondary).not.toBe(running!.worktreePath);

  // The private agy directory carries session-scoped skills. The repo and MCP server ride session/new.
  await expect.poll(() => acp(daemon, "session/new").length, { timeout: 30_000 }).toBe(1);
  const launch = recordsIn<{ argv: string[] }>(join(daemon.recordDir, "agy"), () => true).find((i) => i.argv[0] === "acp")!;
  expect(launch.argv).toEqual([
    "acp", "--disable-telemetry", "--gemini-dir", expect.stringMatching(/[/\\]agy-gemini-dir$/),
  ]);
  const opened = acp<{ cwd: string; additionalDirectories: string[]; mcpServers: Array<{ name: string; command: string }> }>(daemon, "session/new")[0]!;
  expect(opened.cwd).toBe(running!.worktreePath);
  expect(opened.additionalDirectories).toEqual([secondary]);
  expect(opened.mcpServers.map((s) => s.name)).toEqual(["mission-control"]);

  // The agent wrote into the secondary checkout it was granted.
  await expect.poll(() => existsSync(join(secondary, "AGY_SECONDARY.md")), { timeout: 30_000 }).toBe(true);
  // agy asked to call Mission's operator-input tool; the driver allowed it without a card.
  await expect
    .poll(() => acp<{ outcome: string; tool: string }>(daemon, "permission_answer"), { timeout: 30_000 })
    .toEqual([{ outcome: "allow", tool: "call_mcp_tool" }]);

  const session = (await sessions(daemon)).find((s) => s.task?.id === taskId)!;
  expect(session.runtime).toBe("sdk");
  const row = page.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row", { hasText: running!.title });
  await row.click();
  const detail = page.locator(".console-detail");
  // The real `request_input` tool answered with its receipt, so the question is a filed review.
  await expect(detail.getByText(/request_input answered: Filed, not answered/)).toBeVisible({ timeout: 30_000 });
  await expect(detail.getByText("wrote 1 secondary checkout(s)")).toBeVisible();

  // The turn's one long-context request (400k in, 200 cached, 40 out) on Gemini 4 Neon is a single
  // driver-written ledger row, valued at Google's published rate ($3.00 in, $0.15 cached, $15.00
  // out per 1M tokens, so about $1.20). A second writer would double it.
  const cost = detail.locator(".cost-chip");
  await expect(cost).toHaveText("≈$1.20", { timeout: 30_000 });
  const rail = detail.getByRole("region", { name: "Conversation rail" });
  await rail.getByRole("tab", { name: "Activity" }).click();
  await expect(rail.getByText("mission-control:request_input", { exact: true })).toBeVisible();
  const ledger = async () => (await sessions(daemon)).find((s) => s.task?.id === taskId)?.cost ?? null;
  expect(await ledger()).toMatchObject({ input: 400_000, cacheRead: 200, output: 40, basis: "api-equivalent" });
  await shoot(page, "asked-and-recorded");

  // Answered in the Attention Inbox; the answer is the agent's next turn.
  await page.locator("button.pulse-seg", { hasText: "to answer" }).click();
  const inbox = page.getByRole("dialog", { name: "Attention inbox" });
  await expect(inbox).toBeVisible();
  const choice = inbox.getByRole("radio", { name: /v2/ });
  await expect(choice).toBeVisible();
  await expect(inbox).toContainText("Which schema should Gemini use?");
  await shoot(page, "question-in-inbox");
  await choice.check();
  await inbox.getByRole("button", { name: "Submit" }).click();
  await expect(inbox.getByRole("radio", { name: /v2/ })).toHaveCount(0);
  await page.keyboard.press("Escape");

  await expect
    .poll(() => acp<{ prompt: Array<{ text: string }> }>(daemon, "session/prompt").map((p) => p.prompt.map((b) => b.text).join("\n")), { timeout: 30_000 })
    .toContainEqual(expect.stringMatching(/Which schema should Gemini use\?\s+→ v2/));
  await expect(detail.getByText(/agy answered: \[mission-control:answer review=/).first()).toBeVisible({ timeout: 30_000 });
  // The answer turn's small request (1,200 in, 200 cached, 40 out) is one more row on the same card.
  await expect.poll(async () => (await ledger())?.input ?? 0, { timeout: 30_000 }).toBe(401_200);
  await expect(cost).toHaveText("≈$1.20");
  await shoot(page, "answered");
});

test("a Gemini SDK session receives the repository's standing instructions out of band, not in turn one", async ({
  dashboard: page,
  daemon,
}) => {
  test.setTimeout(120_000);
  const rule = "Run the Gemini linter before every commit.";
  await page.goto(`${daemon.baseURL}/#/settings/feature-flags`);
  const flag = page.getByRole("button", { name: /^Gemini via Antigravity CLI:/ });
  await flag.click();
  await expect(flag).toHaveAccessibleName("Gemini via Antigravity CLI: on");

  await page.goto(`${daemon.baseURL}/#/settings/standing-instructions`);
  await page.getByPlaceholder("/path/to/repository (or a subdirectory)").fill(daemon.repo);
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Add", exact: true }).click();
  await page.getByRole("button", { name: new RegExp(`^${daemon.repo.split("/").pop()!} `) }).click();
  const card = page.locator(".si-card").filter({ has: page.getByLabel(`Standing instructions for ${daemon.repo}`) });
  await page.getByLabel(`Standing instructions for ${daemon.repo}`).fill(rule);
  await card.getByRole("button", { name: "Save", exact: true }).click();
  await expect
    .poll(async () => ((await (await page.request.get(`${daemon.baseURL}/api/instructions`)).json()) as {
      repositories: Record<string, string>;
    }).repositories[daemon.repo] ?? null)
    .toBe(rule);

  // The reach block names how Gemini's one runtime carries the rule: agy's system-prompt append.
  const reach = card.locator(".si-reach");
  await reach.scrollIntoViewIfNeeded();
  const sdkRow = reach.locator("li").filter({ hasText: "gemini · sdk" });
  await expect(sdkRow).toContainText("system prompt");
  await expect(sdkRow).toContainText("_meta.antigravity.systemPrompt.append");
  await expect(sdkRow).not.toContainText("composed above turn one");
  await expect(reach.locator("li").filter({ hasText: "gemini · terminal" })).toHaveCount(0);
  await shoot(page, "gemini-standing-reach");

  await page.goto(`${daemon.baseURL}/#/fleet`);
  await page.getByRole("button", { name: "Dispatch" }).click();
  const dialog = page.getByRole("dialog", { name: "Dispatch an agent" });
  await dialog.getByPlaceholder("search repos or type a path…").fill(daemon.repo);
  await page.keyboard.press("Escape");
  await dialog.getByLabel("Agent").selectOption("gemini");
  await dialog.getByPlaceholder("What should this agent do?").fill("tidy the readme");
  await dialog.getByLabel("Kind").selectOption("ship");
  await dialog.locator("select").filter({ hasText: "finish without a Workflow" }).selectOption("__none");
  await dialog.getByRole("button", { name: "Dispatch now" }).click();
  await expect(dialog).toBeHidden();

  // The session opened with the rule in agy's system-prompt append...
  await expect.poll(() => acp(daemon, "session/prompt").length, { timeout: 30_000 }).toBeGreaterThan(0);
  const opened = acp<{ _meta?: { antigravity?: { systemPrompt?: { append?: string } } } }>(daemon, "session/new")[0]!;
  expect(opened._meta?.antigravity?.systemPrompt?.append).toContain(rule);
  // ...and turn one is the intent alone.
  const first = acp<{ prompt: Array<{ text: string }> }>(daemon, "session/prompt")[0]!;
  const turnOne = first.prompt.map((b) => b.text).join("\n");
  expect(turnOne).toContain("tidy the readme");
  expect(turnOne).not.toContain(rule);

  // The session's own record says which channel carried it.
  const session = (await sessions(daemon)).find((s) => s.agent === "gemini")!;
  await expect
    .poll(async () => {
      const res = await page.request.get(`${daemon.baseURL}/api/sessions/${encodeURIComponent(session.id)}/standing-instructions`);
      return res.ok() ? ((await res.json()) as { mechanism: string }).mechanism : null;
    })
    .toBe("agy-system-prompt-append");
  await page.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row").first().click();
  await page.getByRole("button", { name: "See standing instructions" }).click();
  const received = page.getByRole("dialog", { name: "Standing instructions this session received" });
  await expect(received.locator(".si-delivery-text")).toContainText(rule);
  await expectContentClearsBorder(received);
  await shoot(page, "gemini-standing-received");
});

test("the Skills panel names Gemini's skills directory only while its preview flag is on", async ({
  dashboard: page,
  daemon,
}) => {
  await page.goto(`${daemon.baseURL}/#/settings/skills`);
  const blurb = page.locator(".skills-blurb");
  const globalInstall = page.locator(".kb-row").filter({
    has: page.getByRole("checkbox", { name: "Also install for sessions Mission Control didn't start" }),
  });
  await expect(globalInstall).toContainText("~/.claude/skills");
  // Off: the reconciler writes nothing into ~/.gemini/skills, so the panel does not claim it.
  await expect(globalInstall).not.toContainText("~/.gemini/skills");
  await expect(blurb).not.toContainText("Gemini");

  await page.goto(`${daemon.baseURL}/#/settings/feature-flags`);
  const flag = page.getByRole("button", { name: /^Gemini via Antigravity CLI:/ });
  await flag.click();
  await expect(flag).toHaveAccessibleName("Gemini via Antigravity CLI: on");

  await page.goto(`${daemon.baseURL}/#/settings/skills`);
  await expect(globalInstall).toContainText("~/.gemini/skills");
  // agy acp has no reload command: its sessions read a change when they next open.
  await expect(blurb).toContainText("Dispatched, identity-bound Pi sessions also reload at idle");
  await expect(blurb).toContainText("Gemini (Antigravity) sessions load changes when they next launch or resume.");
  await shoot(page, "skills-panel-gemini-on");
});

test("the Ensemble roster offers Gemini as a candidate only while its preview flag is on", async ({
  dashboard: page,
  daemon,
}) => {
  // A member submits through Mission's MCP launch, which Gemini now carries, so it is a candidate
  // like Claude and Codex. While the preview is off it is not offered at all.
  const rosterOffers = async (): Promise<string[]> => {
    await page.goto(`${daemon.baseURL}/#/fleet`);
    await page.getByRole("button", { name: "Dispatch" }).click();
    const dialog = page.getByRole("dialog", { name: "Dispatch an agent" });
    await dialog.getByRole("radio", { name: "Ensemble" }).click();
    const agent = dialog.getByLabel("Candidate 1 agent");
    await expect(agent).toBeVisible();
    const offered = await agent.locator("option").allTextContents();
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    return offered;
  };
  expect(await rosterOffers()).not.toContain("Gemini (Antigravity)");

  await page.goto(`${daemon.baseURL}/#/settings/feature-flags`);
  const flag = page.getByRole("button", { name: /^Gemini via Antigravity CLI:/ });
  await flag.click();
  await expect(flag).toHaveAccessibleName("Gemini via Antigravity CLI: on");
  expect(await rosterOffers()).toEqual(expect.arrayContaining(["Claude Code", "Codex", "Gemini (Antigravity)"]));
  await shoot(page, "ensemble-roster");
});

test("Setup offers Gemini (Antigravity) MCP trust, retires legacy gemini-mcp-trust, and leaves old Gemini CLI registration untouched", async ({
  dashboard: page,
  daemon,
}) => {
  test.setTimeout(120_000);
  const rowIds = async (): Promise<string[]> => {
    const checks = (await (await fetch(`${daemon.baseURL}/api/setup/checks`)).json()) as {
      rows: Array<{ rowId: { source: string; id: string } }>;
    };
    return checks.rows.filter((r) => r.rowId.source === "dependency").map((r) => r.rowId.id);
  };
  // A registration an older build wrote, as `gemini mcp add` does, with the operator's comment.
  const geminiHome = join(daemon.home, ".gemini");
  const settings = join(geminiHome, "settings.json");
  const original = '{\n  // mine\n  "mcpServers": {\n    "mission-control": { "command": "node", "args": ["server.mjs"] }\n  }\n}\n';
  writeFileSync(settings, original);

  await page.goto(`${daemon.baseURL}/#/settings/feature-flags`);
  const flag = page.getByRole("button", { name: /^Gemini via Antigravity CLI:/ });
  await flag.click();
  await expect(flag).toHaveAccessibleName("Gemini via Antigravity CLI: on");
  // Legacy `gemini-mcp-trust` stays retired; `agy-mcp-trust` is offered under Agent extensions.
  await expect.poll(rowIds).toContain("agy-cli");
  expect(await rowIds()).toContain("agy-mcp-trust");
  expect(await rowIds()).not.toContain("gemini-mcp-trust");
  await page.goto(`${daemon.baseURL}/#/settings/setup`);
  await openSetupFamily(page, "extensions");
  await expect(setupRow(page, "dependency-gemini-mcp-trust")).toHaveCount(0);
  const agyTrustRow = setupRow(page, "dependency-agy-mcp-trust");
  await expect(agyTrustRow).toBeVisible();
  await agyTrustRow.getByRole("button", { name: "Trust Mission Control in Gemini (Antigravity)" }).click();
  await expectRowStatus(page, "dependency-agy-mcp-trust", "Ready");
  await shoot(page, "setup-agy-mcp-trust-ready");

  // A Gemini session runs, and the legacy Gemini CLI settings.json stays byte-identical.
  await page.goto(`${daemon.baseURL}/#/fleet`);
  await page.getByRole("button", { name: "Dispatch" }).click();
  const dialog = page.getByRole("dialog", { name: "Dispatch an agent" });
  await dialog.getByPlaceholder("search repos or type a path…").fill(daemon.repo);
  await page.keyboard.press("Escape");
  await dialog.getByLabel("Agent").selectOption("gemini");
  await dialog.getByPlaceholder("What should this agent do?").fill("say hello");
  await dialog.locator("select").filter({ hasText: "finish without a Workflow" }).selectOption("__none");
  await dialog.getByRole("button", { name: "Dispatch now" }).click();
  await expect(dialog).toBeHidden();
  await expect.poll(() => acp(daemon, "session/prompt").length, { timeout: 30_000 }).toBeGreaterThan(0);
  expect(readFileSync(settings, "utf8")).toBe(original);
  expect(readdirSync(geminiHome).sort()).toEqual(["antigravity-cli", "settings.json"]);
  expect(JSON.parse(readFileSync(join(geminiHome, "antigravity-cli", "settings.json"), "utf8"))).toEqual({
    permissions: { allow: ["mcp(mission-control/*)"] },
  });
});

async function enableGeminiManualApproval(page: Page, daemon: DaemonHandle): Promise<void> {
  await page.goto(`${daemon.baseURL}/#/settings/feature-flags`);
  const flag = page.getByRole("button", { name: /^Gemini via Antigravity CLI:/ });
  await flag.click();
  await expect(flag).toHaveAccessibleName("Gemini via Antigravity CLI: on");
  const config = await page.request.put(`${daemon.baseURL}/api/harnesses/config`, { data: { autoModeOnDispatch: false } });
  expect(config.ok(), await config.text()).toBe(true);
}

async function dispatchGeminiTask(page: Page, daemon: DaemonHandle, prompt: string): Promise<string> {
  await page.goto(`${daemon.baseURL}/#/fleet`);
  await page.getByRole("button", { name: "Dispatch" }).click();
  const dialog = page.getByRole("dialog", { name: "Dispatch an agent" });
  await dialog.getByPlaceholder("search repos or type a path…").fill(daemon.repo);
  await page.keyboard.press("Escape");
  await dialog.getByLabel("Agent").selectOption("gemini");
  await dialog.getByPlaceholder("What should this agent do?").fill(prompt);
  await dialog.getByLabel("Kind").selectOption("ship");
  await dialog.locator("select").filter({ hasText: "finish without a Workflow" }).selectOption("__none");
  const created = page.waitForResponse((r) => r.url().endsWith("/api/tasks") && r.request().method() === "POST");
  await dialog.getByRole("button", { name: "Dispatch now" }).click();
  const res = await created;
  expect(res.ok(), await res.text()).toBe(true);
  await expect(dialog).toBeHidden();
  return ((await res.json()) as Task).id;
}

async function openInbox(page: Page) {
  const trigger = page.locator("button.pulse-seg", { hasText: "to answer" });
  await expect(trigger).toBeVisible({ timeout: 30_000 });
  await trigger.click();
  return page.getByRole("dialog", { name: "Attention inbox" });
}

async function answerInbox(page: Page, expectedText: string, buttonName: string, screenshotName?: string): Promise<void> {
  const inbox = await openInbox(page);
  await expect(inbox).toContainText(expectedText);
  if (screenshotName) await shoot(page, screenshotName);
  await inbox.getByRole("button", { name: buttonName }).click();
  await page.keyboard.press("Escape");
}

test("reproduces the create_task approval prompt, removes it via Setup trust for new sessions, and preserves unrelated prompts and Mission auth", async ({
  dashboard: page,
  daemon,
}) => {
  test.setTimeout(180_000);
  await enableGeminiManualApproval(page, daemon);

  const allTasks = async (): Promise<Task[]> => (await (await fetch(`${daemon.baseURL}/api/tasks`)).json()) as Task[];

  // 1. Reproduce the observed prompt from 'Assess Shared Worktree Access for Persona Judges':
  //    before Gemini MCP trust is configured, create_task raises an Attention Inbox approval card.
  const untrustedTaskId = await dispatchGeminiTask(page, daemon, "AGY_MCP_CREATE_TASK:Persona Judges Untrusted Phase");
  await answerInbox(
    page,
    "Gemini wants to use the MCP tool create_task from mission-control.",
    "1 Yes",
    "untrusted-create-task-prompt",
  );
  await expect.poll(async () => (await allTasks()).some((t) => t.title === "Persona Judges Untrusted Phase"), { timeout: 30_000 }).toBe(true);
  const asksBeforeTrust = acp<{ mcpTool?: string; mcpServer?: string; outcome?: string }>(daemon, "permission_answer").length;
  expect(asksBeforeTrust).toBe(1);

  // 2. Enable Gemini (Antigravity) MCP trust in Settings > Setup > Agent extensions.
  await page.goto(`${daemon.baseURL}/#/settings/setup`);
  await openSetupFamily(page, "extensions");
  const trustRow = setupRow(page, "dependency-agy-mcp-trust");
  await trustRow.getByRole("button", { name: "Trust Mission Control in Gemini (Antigravity)" }).click();
  await expectRowStatus(page, "dependency-agy-mcp-trust", "Ready");

  // 3. Already-running session still requires restart: its next create_task turn still prompts.
  const firstSession = (await sessions(daemon)).find((s) => s.task?.id === untrustedTaskId)!;
  const sendRunning = await page.request.post(`${daemon.baseURL}/api/sessions/${encodeURIComponent(firstSession.id)}/send`, {
    data: { text: "AGY_MCP_CREATE_TASK:Persona Judges Still Running" },
  });
  expect(sendRunning.ok(), await sendRunning.text()).toBe(true);
  await answerInbox(page, "Gemini wants to use the MCP tool create_task from mission-control.", "2 No");
  await expect.poll(() => acp(daemon, "permission_answer").length, { timeout: 30_000 }).toBe(asksBeforeTrust + 1);

  // 4. Newly launched session picks up mcp(mission-control/*): create_task runs end-to-end with
  //    NO approval card and creates the real backlog task.
  const trustedTaskId = await dispatchGeminiTask(page, daemon, "AGY_MCP_CREATE_TASK:Persona Judges Trusted Phase");
  let createdTrustedTask: Task | undefined;
  await expect.poll(async () => {
    createdTrustedTask = (await allTasks()).find((t) => t.title === "Persona Judges Trusted Phase");
    return Boolean(createdTrustedTask?.id);
  }, { timeout: 30_000 }).toBe(true);
  expect(acp(daemon, "permission_answer").length).toBe(asksBeforeTrust + 1);

  // 5. Mission Control's own authorization checks still run (read_sessions without Control other sessions is refused).
  const trustedSession = (await sessions(daemon)).find((s) => s.task?.id === trustedTaskId)!;
  const sendAuthCheck = await page.request.post(`${daemon.baseURL}/api/sessions/${encodeURIComponent(trustedSession.id)}/send`, {
    data: { text: "AGY_MCP_READ_SESSIONS" },
  });
  expect(sendAuthCheck.ok(), await sendAuthCheck.text()).toBe(true);
  await page.goto(`${daemon.baseURL}/#/fleet`);
  const trustedTask = await task(daemon, trustedTaskId);
  await page.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row", { hasText: trustedTask!.title }).click();
  const detail = page.locator(".console-detail");
  await expect(
    detail.getByText(/create_task answered:[\s\S]*"title":\s*"Persona Judges Trusted Phase"[\s\S]*"status":\s*"backlog"/),
  ).toBeVisible({ timeout: 30_000 });
  await expect(
    detail.getByText(/read_sessions answered:[\s\S]*Reading other sessions requires read-only inspection or Control other sessions/i),
  ).toBeVisible({ timeout: 30_000 });
  // Activity rail and agy's transcript.jsonl record both MCP calls and their raw tool-result receipts.
  const rail = detail.getByRole("region", { name: "Conversation rail" });
  await expect(rail.getByText("mission-control:create_task", { exact: true })).toBeVisible();
  await expect(rail.getByText("mission-control:read_sessions", { exact: true })).toBeVisible();
  const transcriptPath = join(
    daemon.home,
    ".gemini",
    "antigravity-cli",
    "brain",
    trustedSession.agentSessionId!,
    ".system_generated",
    "logs",
    "transcript.jsonl",
  );
  const transcriptLines = readFileSync(transcriptPath, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as { type?: string; content?: string });
  const genericContents = transcriptLines.filter((step) => step.type === "GENERIC").map((step) => step.content ?? "");
  expect(genericContents.some((c) => c.includes(createdTrustedTask!.id) && c.includes("Persona Judges Trusted Phase"))).toBe(true);
  expect(genericContents.some((c) => /Reading other sessions requires read-only inspection or Control other sessions/i.test(c))).toBe(true);
  expect(acp(daemon, "permission_answer").length).toBe(asksBeforeTrust + 1);

  // 6. Unrelated MCP server is NOT trusted: other-server:create_task still asks in Attention Inbox.
  const sendOther = await page.request.post(`${daemon.baseURL}/api/sessions/${encodeURIComponent(trustedSession.id)}/send`, {
    data: { text: "AGY_MCP_OTHER" },
  });
  expect(sendOther.ok(), await sendOther.text()).toBe(true);
  await answerInbox(page, "Gemini wants to use the MCP tool create_task from other-server.", "2 No");
  await expect.poll(() => acp(daemon, "permission_answer").length, { timeout: 30_000 }).toBe(asksBeforeTrust + 2);

  // 7. Mission Control's own operator decision prompts (request_input) still reach the Attention Inbox.
  const sendAsk = await page.request.post(`${daemon.baseURL}/api/sessions/${encodeURIComponent(trustedSession.id)}/send`, {
    data: { text: "AGY_MCP" },
  });
  expect(sendAsk.ok(), await sendAsk.text()).toBe(true);
  const inbox = await openInbox(page);
  await expect(inbox).toContainText("Which schema should Gemini use?");
  await expect(inbox.getByRole("radio", { name: /v2/ })).toBeVisible();
  await page.keyboard.press("Escape");
  expect(acp(daemon, "permission_answer").length).toBe(asksBeforeTrust + 2);
});

test("enforces explicit deny rules over allow rules for Mission Control and unrelated MCP servers", async ({
  dashboard: page,
  daemon,
}) => {
  test.setTimeout(120_000);
  await enableGeminiManualApproval(page, daemon);

  // Seed explicit deny restrictions alongside the default Mission Control allow rule.
  const settingsDir = join(daemon.home, ".gemini", "antigravity-cli");
  mkdirSync(settingsDir, { recursive: true });
  writeFileSync(
    join(settingsDir, "settings.json"),
    JSON.stringify({
      permissions: {
        allow: ["mcp(mission-control/*)"],
        deny: ["mcp(other-server/*)", "mcp(mission-control/request_input)"],
      },
    }, null, 2),
  );

  const allTasks = async (): Promise<Task[]> => (await (await fetch(`${daemon.baseURL}/api/tasks`)).json()) as Task[];
  const taskId = await dispatchGeminiTask(page, daemon, "AGY_MCP_CREATE_TASK:Allowed Under Deny Rules");
  await expect.poll(async () => (await allTasks()).some((t) => t.title === "Allowed Under Deny Rules"), { timeout: 30_000 }).toBe(true);
  const session = (await sessions(daemon)).find((s) => s.task?.id === taskId)!;

  // Denied unrelated server call fails immediately without asking or reporting success.
  const sendOther = await page.request.post(`${daemon.baseURL}/api/sessions/${encodeURIComponent(session.id)}/send`, {
    data: { text: "AGY_MCP_OTHER" },
  });
  expect(sendOther.ok(), await sendOther.text()).toBe(true);

  // Explicit deny on mission-control/request_input overrides mcp(mission-control/*) allow rule.
  const sendRequestInput = await page.request.post(`${daemon.baseURL}/api/sessions/${encodeURIComponent(session.id)}/send`, {
    data: { text: "AGY_MCP" },
  });
  expect(sendRequestInput.ok(), await sendRequestInput.text()).toBe(true);

  await page.goto(`${daemon.baseURL}/#/fleet`);
  const dispatched = await task(daemon, taskId);
  await page.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row", { hasText: dispatched!.title }).click();
  const detail = page.locator(".console-detail");
  await expect(detail.getByText(/other-server:create_task denied:[\s\S]*Permission denied for mcp\(other-server\/create_task\)/)).toBeVisible({ timeout: 30_000 });
  await expect(detail.getByText(/request_input denied:[\s\S]*Permission denied for mcp\(mission-control\/request_input\)/)).toBeVisible({ timeout: 30_000 });
  expect(acp(daemon, "permission_answer").length).toBe(0);
});
