import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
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
 * Gemini CLI inside the Mission Control ecosystem (Phase 3), end to end on the embedded runtime:
 * a two-repository task dispatched from the dashboard reaches `gemini --acp` with the secondary
 * checkout as an `--include-directories` root, Mission's MCP server in `session/new`, the
 * workspace trust that lets it start and the policy that lets its question tool run. The agent
 * asks through the real `request_input` tool, the question is answered in the Attention Inbox
 * and the answer reaches the agent as its next turn, and the chat file's tokens become the
 * card's spend through the one `usage_ledger` writer.
 *
 * The agent is `e2e/fixtures/fake-gemini.mjs --acp`: no model tokens, no Google API, and no read
 * of the operator's `~/.gemini` (the daemon's `GEMINI_CLI_HOME` is disposable).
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
  return recordsIn<{ params: T }>(join(daemon.recordDir, "gemini-acp"), (file) => file.startsWith(prefix)).map((r) => r.params);
}

async function sessions(daemon: DaemonHandle): Promise<Session[]> {
  return (await (await fetch(`${daemon.baseURL}/api/sessions`)).json()) as Session[];
}

async function task(daemon: DaemonHandle, id: string): Promise<Task | undefined> {
  const tasks = (await (await fetch(`${daemon.baseURL}/api/tasks`)).json()) as Task[];
  return tasks.find((t) => t.id === id);
}

test("a two-repo Gemini task carries Mission's tools, asks in the inbox, writes both checkouts and shows its spend", async ({
  dashboard: page,
  daemon,
}) => {
  test.setTimeout(180_000);
  await page.goto(`${daemon.baseURL}/#/settings/feature-flags`);
  const flag = page.getByRole("button", { name: /^Gemini CLI and SDK:/ });
  await flag.click();
  await expect(flag).toHaveAccessibleName("Gemini CLI and SDK: on");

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
  await dialog.getByPlaceholder("What should this agent do?").fill("GEMINI_MCP choose the schema");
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

  // The launch: the secondary checkout as a workspace root, Mission's policy, and workspace trust.
  await expect.poll(() => acp(daemon, "session/new").length, { timeout: 30_000 }).toBe(1);
  const launch = recordsIn<{ argv: string[]; trustWorkspace: string | null }>(join(daemon.recordDir, "gemini"), () => true)
    .find((i) => i.argv[0] === "--acp")!;
  expect(launch.argv).toContain("--include-directories");
  expect(launch.argv[launch.argv.indexOf("--include-directories") + 1]).toBe(secondary);
  expect(launch.argv).toContain("--policy");
  expect(launch.trustWorkspace).toBe("true");
  const opened = acp<{ cwd: string; mcpServers: Array<{ name: string; command: string }> }>(daemon, "session/new")[0]!;
  expect(opened.cwd).toBe(running!.worktreePath);
  expect(opened.mcpServers.map((s) => s.name)).toEqual(["mission-control"]);

  // The agent wrote into the secondary checkout it was granted.
  await expect.poll(() => existsSync(join(secondary, "GEMINI_SECONDARY.md")), { timeout: 30_000 }).toBe(true);

  const session = (await sessions(daemon)).find((s) => s.task?.id === taskId)!;
  expect(session.runtime).toBe("sdk");
  const row = page.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row", { hasText: running!.title });
  await row.click();
  const detail = page.locator(".console-detail");
  // The real `request_input` tool answered with its receipt, so the question is a filed review.
  await expect(detail.getByText(/request_input answered: Filed, not answered/)).toBeVisible({ timeout: 30_000 });
  await expect(detail.getByText("wrote 1 secondary checkout(s)")).toBeVisible();

  // The chat file's one long-context request (400k in, 2k out on gemini-2.5-pro) is the spend:
  // 400k x $1.25 x 2 + 2k x $10 x 1.5 per million = $1.03. A second writer would double it.
  const cost = detail.locator(".cost-chip");
  await expect(cost).toHaveText("≈$1.03", { timeout: 30_000 });
  await shoot(page, "asked-and-priced");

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
  await expect(detail.getByText(/gemini answered: \[mission-control:answer review=/).first()).toBeVisible({ timeout: 30_000 });
  // The answer turn's small request adds to the same ledger, and the chip stays one count.
  await expect(cost).toHaveText("≈$1.03");
  await shoot(page, "answered");
});

test("a Gemini SDK session receives the repository's standing instructions out of band, not in turn one", async ({
  dashboard: page,
  daemon,
}) => {
  test.setTimeout(120_000);
  const rule = "Run the Gemini linter before every commit.";
  await page.goto(`${daemon.baseURL}/#/settings/feature-flags`);
  const flag = page.getByRole("button", { name: /^Gemini CLI and SDK:/ });
  await flag.click();
  await expect(flag).toHaveAccessibleName("Gemini CLI and SDK: on");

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

  // The reach block names how each Gemini runtime carries the rule: out of band on both.
  const reach = card.locator(".si-reach");
  await reach.scrollIntoViewIfNeeded();
  for (const runtime of ["sdk", "terminal"]) {
    const row = reach.locator("li").filter({ hasText: `gemini · ${runtime}` });
    await expect(row).toContainText("system prompt");
    await expect(row).toContainText("global GEMINI.md in a launch-private GEMINI_CLI_HOME");
    await expect(row).not.toContainText("composed above turn one");
  }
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

  // The launch ran under a private home whose global memory holds the rule...
  await expect.poll(() => acp(daemon, "session/prompt").length, { timeout: 30_000 }).toBeGreaterThan(0);
  const launch = recordsIn<{ argv: string[]; envHome: string | null; globalMemory: string | null }>(
    join(daemon.recordDir, "gemini"),
    () => true,
  ).find((i) => i.argv[0] === "--acp")!;
  expect(launch.envHome).toMatch(/gemini-home$/);
  expect(launch.globalMemory).toContain(rule);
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
    .toBe("gemini-home-memory");
  await page.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row").first().click();
  await page.getByRole("button", { name: "See standing instructions" }).click();
  const received = page.getByRole("dialog", { name: "Standing instructions this session received" });
  await expect(received.locator(".si-delivery-text")).toContainText(rule);
  await expectContentClearsBorder(received);
  await shoot(page, "gemini-standing-received");
});

test("the Skills panel names Gemini CLI's skills directory only while its preview flag is on", async ({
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
  await expect(blurb).not.toContainText("Gemini CLI");

  await page.goto(`${daemon.baseURL}/#/settings/feature-flags`);
  const flag = page.getByRole("button", { name: /^Gemini CLI and SDK:/ });
  await flag.click();
  await expect(flag).toHaveAccessibleName("Gemini CLI and SDK: on");

  await page.goto(`${daemon.baseURL}/#/settings/skills`);
  await expect(globalInstall).toContainText("~/.gemini/skills");
  await expect(blurb).toContainText("Dispatched, identity-bound Pi or Gemini CLI sessions also reload at idle");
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
  expect(await rosterOffers()).not.toContain("Gemini CLI");

  await page.goto(`${daemon.baseURL}/#/settings/feature-flags`);
  const flag = page.getByRole("button", { name: /^Gemini CLI and SDK:/ });
  await flag.click();
  await expect(flag).toHaveAccessibleName("Gemini CLI and SDK: on");
  expect(await rosterOffers()).toEqual(expect.arrayContaining(["Claude Code", "Codex", "Gemini CLI"]));
  await shoot(page, "ensemble-roster");
});

test("Setup offers Gemini CLI MCP trust only while the preview is on, and trusts the registered entry", async ({
  dashboard: page,
  daemon,
}) => {
  const rowIds = async (): Promise<string[]> => {
    const checks = (await (await fetch(`${daemon.baseURL}/api/setup/checks`)).json()) as {
      rows: Array<{ rowId: { source: string; id: string } }>;
    };
    return checks.rows.filter((r) => r.rowId.source === "dependency").map((r) => r.rowId.id);
  };
  expect(await rowIds()).not.toContain("gemini-mcp-trust");

  // A registration as `gemini mcp add` writes it, with a comment Gemini CLI would keep.
  const settings = join(daemon.home, "gemini-home", ".gemini", "settings.json");
  mkdirSync(join(daemon.home, "gemini-home", ".gemini"), { recursive: true });
  const original = '{\n  // mine\n  "mcpServers": {\n    "mission-control": { "command": "node", "args": ["server.mjs"] }\n  }\n}\n';
  writeFileSync(settings, original);

  await page.goto(`${daemon.baseURL}/#/settings/feature-flags`);
  const flag = page.getByRole("button", { name: /^Gemini CLI and SDK:/ });
  await flag.click();
  await expect(flag).toHaveAccessibleName("Gemini CLI and SDK: on");
  await expect.poll(rowIds).toContain("gemini-mcp-trust");

  await page.goto(`${daemon.baseURL}/#/settings/setup`);
  await openSetupFamily(page, "extensions");
  const anchor = "dependency-gemini-mcp-trust";
  const row = setupRow(page, anchor);
  await expect(row.getByText("Gemini CLI Mission Control MCP trust", { exact: true })).toBeVisible();
  await expectRowStatus(page, anchor, "Needs setup");
  await row.getByRole("button", { name: "Trust Mission Control in Gemini CLI" }).click();
  await expectRowStatus(page, anchor, "Ready");
  await shoot(page, "gemini-mcp-trust-ready");
  const written = readFileSync(settings, "utf8");
  expect(written).toContain("// mine");
  expect(written).toMatch(/"trust": true/);
});
