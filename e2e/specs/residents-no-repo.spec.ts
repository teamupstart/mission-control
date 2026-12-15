import { existsSync, mkdirSync, writeFileSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "../fixtures/test.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { settled } from "../fixtures/settle.ts";
import type { Session, Task } from "../../src/shared/types.ts";

// The fake otherwise mints its conversation id from its pid, which changes on restart.
test.use({ daemonEnv: { MC_E2E_CODEX_THREAD_ID: "01999999-7777-7000-8000-000000000001", CODEX_HOME: "", MC_E2E_CODEX_ACTIVE_HOME_LAYER: "1", MC_E2E_NODE_REPL_TOKEN: "e2e-node-repl-sentinel" } });

for (const [agent, inheritDefaults] of [["claude", true], ["codex", false], ["codex", true]] as const) {
  const defaults = agent === "codex" && inheritDefaults;
  test(`a ${agent} resident without a repository survives restart and removes its workspace on End without shipping${defaults ? " with default MCP inheritance" : ""}`, async ({ dashboard: page, daemon }) => {
    const topic = defaults ? "residents-default-mcp" : "residents-no-repo";
    const evidence = artifactsDir(process.env.MC_E2E_RESIDENT_EVIDENCE_TOPIC ? `${process.env.MC_E2E_RESIDENT_EVIDENCE_TOPIC}/${topic}` : topic);
    if (process.env.MC_E2E_EVIDENCE) mkdirSync(evidence, { recursive: true });
    const read = async <T,>(path: string): Promise<T> => {
      const response = await fetch(`${daemon.baseURL}${path}`);
      expect(response.ok).toBeTruthy();
      return response.json() as Promise<T>;
    };
    const configured = await fetch(`${daemon.baseURL}/api/ui/config`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ groupBoardByRepo: true }) });
    expect(configured.ok).toBeTruthy();
    await page.goto(`${daemon.baseURL}/#/residents`);
    await page.getByRole("complementary", { name: "Resident profiles" }).getByRole("button", { name: "New" }).click();
    const name = `Repository-free ${agent}`;
    const editor = page.getByRole("region", { name: "New resident profile" });
    await editor.getByLabel("Name").fill(name);
    await editor.getByRole("combobox", { name: "Persona" }).selectOption({ label: "Code Risk Reviewer · built-in" });
    await editor.getByRole("combobox", { name: "Harness" }).selectOption(agent);
    if (agent === "codex") {
      await editor.getByRole("radio", { name: "Pinned at launch" }).check();
      // Phase 3 requires a priced explicit model and native context metadata. Keep both
      // fixtures inside this daemon's home; every actual agent invocation stays faked.
      await editor.getByRole("combobox", { name: "Model", exact: true }).selectOption("gpt-5.4");
      const codexHome = join(daemon.home, ".codex");
      mkdirSync(codexHome, { recursive: true });
      writeFileSync(join(codexHome, "models_cache.json"), JSON.stringify({ models: [
        { slug: "gpt-5.4", context_window: 272_000, effective_context_window_percent: 95 },
      ] }));
      // Setup's own registration must not block launch or resume when Codex would otherwise
      // rediscover the operator home as an active project layer (issue #1513).
      writeFileSync(join(codexHome, "config.toml"), '[mcp_servers.mission-control]\ncommand = "native-mission"\n[mcp_servers.node_repl]\ncommand = "native-repl"\nenv_vars = ["MC_E2E_NODE_REPL_TOKEN"]\n');
      const inheritance = editor.getByRole("checkbox", { name: "Inherit harness defaults" });
      await expect(inheritance).toBeChecked();
      if (!inheritDefaults) await inheritance.uncheck();
    }
    // Exercise clearing an existing default in both the editor and Dispatch.
    await editor.getByLabel("Default repository").fill(daemon.repo);
    await page.keyboard.press("Escape");
    await editor.getByRole("button", { name: "No repository" }).click();
    await expect(editor.getByLabel("Default repository")).toHaveValue("");
    await editor.getByRole("button", { name: "No repository" }).hover();
    await expect(page.locator(".tooltip")).toHaveText("Clear the default repository for this resident profile");
    if (process.env.MC_E2E_EVIDENCE) await page.screenshot({ path: join(evidence, `${agent}-editor-tooltip.png`) });
    await editor.getByRole("button", { name: "Save" }).click();
    const saved = page.getByRole("region", { name: `Resident profile ${name}` });
    await saved.getByRole("button", { name: "Launch" }).click();
    const dialog = page.getByRole("dialog", { name: "Dispatch an agent" });
    if (defaults) await expect(dialog).toContainText("MCP: defaults");
    await dialog.getByLabel("Repository").fill(daemon.repo);
    await page.keyboard.press("Escape");
    await dialog.getByRole("button", { name: "No repository" }).click();
    await expect(dialog.getByLabel("Repository")).toHaveValue("");
    await dialog.getByRole("button", { name: "No repository" }).hover();
    await expect(page.locator(".tooltip")).toHaveText("Launch in a private working directory without a repository");
    if (process.env.MC_E2E_EVIDENCE) await page.screenshot({ path: join(evidence, `${agent}-dispatch-tooltip.png`) });
    await expectContentClearsBorder(dialog);
    if (process.env.MC_E2E_EVIDENCE) {
      mkdirSync(evidence, { recursive: true });
      await dialog.screenshot({ path: join(evidence, `${agent}-dispatch.png`) });
    }
    // Whitespace-only input has the same meaning as an empty repository. Inspect the
    // actual request as well as the successful launch; Codex keeps the empty-input case.
    if (agent === "claude") {
      await dialog.getByLabel("Repository").fill("   ");
      await page.keyboard.press("Escape");
    }
    const [request] = await Promise.all([
      page.waitForRequest((request) => request.method() === "POST" && /\/residents\/profiles\/[^/]+\/launch$/.test(request.url())),
      dialog.getByRole("button", { name: "Launch resident" }).click(),
    ]);
    expect(request.postDataJSON().repoRoot).toBeNull();
    await expect(dialog).toBeHidden({ timeout: 60_000 });
    // Dispatch closes once the launch is accepted; the resident keeps starting on its task.
    let task: Task | undefined;
    await expect.poll(async () => {
      task = (await read<Task[]>("/api/tasks")).find((candidate) => candidate.kind === "resident");
      return task?.status ?? null;
    }, { timeout: 60_000 }).toBe("running");
    if (!task) throw new Error("the resident task disappeared");
    expect(task).toMatchObject({ status: "running", workspaceKind: "resident-workspace", worktreePath: null, branch: null, provider: null });
    expect(task.repoRoot).toContain("/residents/runs/");
    expect(existsSync(task.repoRoot)).toBeTruthy();
    const sentinel = join(task.repoRoot, "notes.txt");
    writeFileSync(sentinel, "Retain this while the run is alive.");
    const session = (await read<Session[]>("/api/sessions")).find((candidate) => candidate.id === task.sessionId)!;
    expect(session).toMatchObject({ cwd: task.repoRoot, repoRoot: null, gitRoot: null, gitBranch: null });
    const diff = await read<{ ok: boolean; patch: string }>(`/api/sessions/${session.id}/diff`);
    expect(diff).toMatchObject({ ok: false, patch: "" });
    const files = await read<{ files: Array<{ path: string }> }>(`/api/sessions/${session.id}/files`);
    expect(files.files).toContainEqual({ path: "notes.txt" });

    const profile = (await read<Array<{ id: string; name: string }>>("/api/residents/profiles")).find((p) => p.name === name)!;
    const stateUrl = `/api/residents/profiles/${profile.id}/state`;
    const state = await read<{ directory: string }>(stateUrl);
    writeFileSync(join(state.directory, "MEMORY.md"), "Do not notify twice: handled reply 42.");
    const launchRecords = () => readdirSync(join(daemon.recordDir, agent)).filter((f) => f.startsWith("invocation-")).map((file) => ({
      ...JSON.parse(readFileSync(join(daemon.recordDir, agent, file), "utf8")), file,
    })).filter((r) => r.cwd === task!.repoRoot);
    const assertMemoryLaunch = (records = launchRecords()) => {
      expect(records.length).toBeGreaterThan(0);
      for (const record of records) {
        expect(record.residentStateDir).toBe(state.directory);
        if (agent === "claude") {
          const flags = JSON.parse(record.argv[record.argv.indexOf("--settings") + 1]);
          expect(flags.autoMemoryDirectory).toBe(state.directory);
          expect(flags.autoMemoryEnabled).toBe(true);
        } else {
          expect(record.argv.join(" ")).toContain(state.directory);
          expect(record.argv).toContain("project_root_markers=[]");
        }
      }
      if (agent === "codex") {
        const mcpRoot = join(daemon.home, "residents", "mcp");
        const overlays = readdirSync(mcpRoot).map((run) => join(mcpRoot, run, "codex-home", "config.toml")).filter(existsSync);
        expect(overlays).toHaveLength(1);
        const config = readFileSync(overlays[0]!, "utf8");
        if (defaults) expect(config).toContain('[mcp_servers."node_repl"]');
        else expect(config).not.toContain('[mcp_servers."node_repl"]');
        expect(config).not.toContain("e2e-node-repl-sentinel");
        expect(config).not.toContain("env_vars");
      }
    };
    assertMemoryLaunch();
    const refused = await fetch(`${daemon.baseURL}${stateUrl}/reset`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ confirm: true }) });
    expect(refused.status).toBe(409);

    // A restart resumes a bound conversation. Launch acceptance precedes the driver's
    // binding event; crashing before it would correctly take the unresumable exit path.
    await expect.poll(async () => (await read<Session[]>("/api/sessions")).find((candidate) => candidate.id === session.id)?.agentSessionId).toBeTruthy();
    const beforeRestart = new Set(launchRecords().map((record) => record.file));
    await daemon.crash();
    await daemon.restart(defaults ? { MC_E2E_NODE_REPL_TOKEN: "changed-after-launch" } : undefined);
    const resumedLaunches = () => launchRecords().filter((record) => !beforeRestart.has(record.file));
    await expect.poll(() => resumedLaunches().length).toBeGreaterThan(0);
    assertMemoryLaunch(resumedLaunches());
    await expect.poll(async () => (await read<Session[]>("/api/sessions")).some((candidate) => candidate.id === session.id)).toBeTruthy();
    expect(existsSync(sentinel)).toBeTruthy();
    expect((await read<{ directory: string }>(stateUrl)).directory).toBe(state.directory);
    expect(readFileSync(join(state.directory, "MEMORY.md"), "utf8")).toContain("reply 42");
    const restored = (await read<Session[]>("/api/sessions")).find((candidate) => candidate.id === session.id)!;
    expect(restored).toMatchObject({ cwd: task.repoRoot, repoRoot: null, gitRoot: null });
    await page.goto(`${daemon.baseURL}/#/fleet`);
    await page.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row").first().click();
    const card = page.locator(".console-detail");
    await expect(card.locator(".detail-sub")).toContainText("no repository");
    await expect(card.getByRole("tab", { name: "Diff" })).toHaveCount(0);
    await expect(card.getByRole("button", { name: /reset/i })).toHaveCount(0);
    await expect(page.locator(".rail-repo-group, .board-repo-head")).toHaveCount(0);
    await card.getByRole("tab", { name: "Files", exact: true }).click();
    await expect(card.getByRole("option", { name: "notes.txt", exact: true })).toBeVisible();
    await expect(card.getByRole("region", { name: "Managed plans" })).toHaveCount(0);
    await card.getByRole("tab", { name: "Conversation", exact: true }).click();
    if (process.env.MC_E2E_EVIDENCE) await card.screenshot({ path: join(evidence, `${agent}-running.png`) });
    const boardConfig = await fetch(`${daemon.baseURL}/api/ui/config`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ layout: "board" }) });
    expect(boardConfig.ok).toBeTruthy();
    await page.reload();
    await expect(page.locator(".tile .tile-branch")).toContainText("no repository");
    await expect(page.locator(".board-repo-head")).toHaveCount(0);
    if (process.env.MC_E2E_EVIDENCE) await page.screenshot({ path: join(evidence, `${agent}-board.png`) });
    const consoleConfig = await fetch(`${daemon.baseURL}/api/ui/config`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ layout: "console" }) });
    expect(consoleConfig.ok).toBeTruthy();
    await page.reload();
    await page.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row").first().click();
    const complete = card.getByRole("button", { name: "Complete" });
    await expect(complete).toBeVisible();
    await settled(complete);
    await complete.click();
    const closing = page.getByRole("dialog", { name: "Complete task and close session" });
    await expectContentClearsBorder(closing);
    await closing.getByRole("button", { name: "End without shipping", exact: true }).click();
    await expect(closing).toBeHidden();
    await expect.poll(async () => (await read<Task[]>("/api/tasks")).find((candidate) => candidate.id === task.id)?.status).toBe("done");
    await expect.poll(() => existsSync(task.repoRoot), { timeout: 30_000 }).toBeFalsy();
    expect(existsSync(join(state.directory, "MEMORY.md"))).toBeTruthy();
    await page.goto(`${daemon.baseURL}/#/residents/${profile.id}`);
    const statePanel = page.getByRole("region", { name: "Durable resident state" });
    const mcpSection = page.getByRole("region", { name: "MCP servers", exact: true });
    const headingStyle = await mcpSection.getByRole("heading").evaluate((el) => {
      const css = getComputedStyle(el);
      return { fontSize: css.fontSize, fontWeight: css.fontWeight, letterSpacing: css.letterSpacing, textTransform: css.textTransform };
    });
    await expect.poll(() => statePanel.getByRole("heading", { name: "Durable state", exact: true }).evaluate((el) => {
      const css = getComputedStyle(el);
      return { fontSize: css.fontSize, fontWeight: css.fontWeight, letterSpacing: css.letterSpacing, textTransform: css.textTransform };
    })).toEqual(headingStyle);
    const descriptionSize = await mcpSection.locator("p.resident-section-blurb").evaluate((el) => getComputedStyle(el).fontSize);
    await expect(statePanel.locator("p").first()).toHaveCSS("font-size", descriptionSize);
    await statePanel.getByRole("button", { name: "View state", exact: true }).hover();
    await expect(page.locator(".tooltip")).toHaveText("Browse this profile’s saved notes, watermarks and auto-memory");
    await statePanel.getByRole("button", { name: "View state", exact: true }).click();
    const stateViewer = page.getByRole("dialog", { name: `Durable state: ${profile.name}` });
    await expect(stateViewer).toContainText(state.directory);
    // The viewer opens with focus on Close, whose focus tooltip may stay up beside a hovered one.
    await stateViewer.getByRole("button", { name: "Refresh", exact: true }).hover();
    await expect(page.locator(".tooltip", { hasText: "Reload this profile’s saved state files" })).toBeVisible();
    await stateViewer.getByRole("button", { name: "MEMORY.md", exact: true }).hover();
    await expect(page.locator(".tooltip", { hasText: "Preview MEMORY.md without changing it" })).toBeVisible();
    await expect(stateViewer.getByRole("region", { name: "State file MEMORY.md" })).toContainText("handled reply 42");
    if (process.env.MC_E2E_EVIDENCE) {
      await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
      await page.mouse.move(0, 0);
      await expect(page.locator(".tooltip")).toHaveCount(0);
      await stateViewer.screenshot({ path: join(evidence, `${agent}-durable-state.png`) });
    }
    await stateViewer.getByRole("button", { name: "Close", exact: true }).click();
    await expect(stateViewer).toBeHidden();
    // Closing hands focus back to View state; drop it so its focus tooltip does not cover the next hover.
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    if (process.env.MC_E2E_EVIDENCE) await page.screenshot({ path: join(evidence, `${agent}-state-typography.png`) });
    await statePanel.getByRole("button", { name: "Reset state", exact: true }).hover();
    await expect(page.locator(".tooltip")).toHaveText("Clear saved notes, watermarks and auto-memory after closing all runs");
    if (process.env.MC_E2E_EVIDENCE) await page.screenshot({ path: join(evidence, `${agent}-state-reset-tooltip.png`) });
    await statePanel.getByRole("button", { name: "Reset state", exact: true }).click();
    const resetDialog = page.getByRole("dialog", { name: "Reset resident state" });
    await expectContentClearsBorder(resetDialog);
    await resetDialog.getByRole("button", { name: "Cancel", exact: true }).click();
    expect(existsSync(join(state.directory, "MEMORY.md"))).toBeTruthy();
    await statePanel.getByRole("button", { name: "Reset state", exact: true }).click();
    await resetDialog.getByRole("button", { name: "Delete saved state", exact: true }).click();
    await expect(statePanel.getByRole("status")).toHaveText("Saved state cleared.");
    expect(existsSync(join(state.directory, "MEMORY.md"))).toBeFalsy();

  });
}

for (const layout of ["console", "board"] as const) {
  test(`a pending repo-less resident describes its directory in the ${layout} placeholder`, async ({ dashboard: page, daemon }) => {
    const { mkTask } = await import("../../test/helpers/session-fixture.ts");
    const configured = await fetch(`${daemon.baseURL}/api/ui/config`, { method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ layout }) });
    expect(configured.ok).toBeTruthy();
    const stream = await fetch(`${daemon.baseURL}/events`);
    const reader = stream.body!.getReader();
    const decoder = new TextDecoder();
    let text = "";
    try {
      while (!text.includes("\n\n")) {
        const chunk = await reader.read();
        if (chunk.done) throw new Error("SSE closed before its snapshot");
        text += decoder.decode(chunk.value, { stream: true });
      }
    } finally { await reader.cancel(); }
    const snapshot = JSON.parse(text.split("\n").find((line) => line.startsWith("data: "))!.slice(6));
    // Hold the brief pre-session projection while the browser inspects it. Launch and
    // cleanup run through the real daemon in the tests above; this case asserts its copy.
    const task = mkTask({ id: "pending-resident", title: "Starting resident", kind: "resident", workspaceKind: "resident-workspace", status: "dispatching", sessionId: null, worktreePath: null, branch: null, dispatchedAt: null });
    await page.route("**/events", (route) => route.fulfill({ contentType: "text/event-stream", body: `data: ${JSON.stringify({ ...snapshot, tasks: [task], sessions: [] })}\n\n` }));
    await page.reload();
    const row = page.getByRole("list", { name: "Starting" }).getByRole("listitem").filter({ hasText: "Starting resident" });
    await expect(row).toContainText("Preparing its working directory");
    await expect(row).toContainText("no repository");
    await expect(row).not.toContainText("Provisioning its worktree");
  });
}
