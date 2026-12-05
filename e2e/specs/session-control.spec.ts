import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { _electron as electron } from "playwright";
import { buildSync } from "esbuild";
import type { Session } from "../../src/shared/types.ts";
import { test, expect } from "../fixtures/test.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { api, connect, dispatch } from "../fixtures/session-control.ts";

test("standalone browser and headerless local HTTP cannot grant session control", async ({ dashboard, daemon }) => {
  const controller = await dispatch(daemon, "Browser controller");
  await dashboard.reload();
  await dashboard.getByRole("navigation", { name: "Sessions" }).locator("button.rail-row").filter({ hasText: "Browser controller" }).click();
  const controlButton = dashboard.getByRole("button", { name: "Session control" });
  await controlButton.click();
  const toggle = dashboard.getByRole("menuitemradio", { name: "On", exact: true });
  await expect(toggle).not.toBeChecked();
  await expect(toggle).toBeDisabled();
  await expect(dashboard.getByRole("menu", { name: "Control other sessions" })).toContainText("Open the desktop app to change session control.");
  if (process.env.MC_E2E_EVIDENCE === "1") {
    mkdirSync(artifactsDir("session-control"), { recursive: true });
    await dashboard.screenshot({ path: join(artifactsDir("session-control"), "browser-control-tooltip.png") });
  }
  await dashboard.mouse.move(0, 0);
  for (const extra of [{}, { requestId: crypto.randomUUID() }]) {
    const refused = await fetch(`${daemon.baseURL}/api/sessions/${encodeURIComponent(controller.id)}/session-control`, {
      method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify({ enabled: true, ...extra }),
    });
    expect(refused.status).toBe(403);
  }
  expect((await api(daemon, "/api/sessions") as Session[]).find((s) => s.id === controller.id)?.sessionControlEnabled).toBe(false);
  if (process.env.MC_E2E_EVIDENCE === "1") {
    mkdirSync(artifactsDir("session-control"), { recursive: true });
    await dashboard.screenshot({ path: join(artifactsDir("session-control"), "browser-refused.png") });
  }
});

test("operator desktop clicks grant and revoke a controller; real MCP messages and prompt answers reach another session", async ({ daemon }) => {
  test.skip(process.platform !== "darwin", "the real sandboxed desktop fixture requires the macOS GUI");
  // Transfer only this fixture's isolated state to a real Electron-owned utility process.
  // There is no production HTTP or environment bypass for the authorization under test.
  await daemon.crash();
  const authorizationModule = join(daemon.home, "session-control-authorization.cjs");
  // The shell's own click registrar travels with the module, so the fixture replies the way main does.
  buildSync({ stdin: { contents: 'export * from "./src/main/session-control-authorization.ts"; export * from "./src/main/dashboard-click-ipc.ts";', resolveDir: process.cwd(), loader: "ts" },
    outfile: authorizationModule, bundle: true, platform: "node", format: "cjs" });
  const application = await electron.launch({ args: [fileURLToPath(new URL("../fixtures/desktop-session-control.cjs", import.meta.url)), authorizationModule] });
  try {
    const dashboard = await application.firstWindow();
    const daemonPid = await application.evaluate(async (_electron, config) =>
      (globalThis as unknown as { startControlDaemon(config: unknown): Promise<number> }).startControlDaemon(config), daemon.desktopLaunchConfig());
    await expect.poll(async () => {
      const response = await fetch(`${daemon.baseURL}/api/health`).catch(() => null);
      return response?.ok ? (await response.json()).pid : null;
    }).toBe(daemonPid);
    await dashboard.goto(`${daemon.baseURL}/#/fleet`);
    const controller = await dispatch(daemon, "Controller");
    const target = await dispatch(daemon, "Target");
    const client = await connect(daemon, controller);
    try {
      await api(daemon, "/api/ui/config", { layout: "console", conversationView: "chat", lineDensity: "expanded" }, "PUT");
      await dashboard.reload();
      const rail = dashboard.getByRole("navigation", { name: "Sessions" });
      await rail.locator("button.rail-row").filter({ hasText: "Controller" }).click();
      const controlButton = dashboard.getByRole("button", { name: "Session control" });
      await controlButton.click();
      const toggle = dashboard.getByRole("menuitemradio", { name: "On", exact: true });
      await expect(toggle).not.toBeChecked();
      await expect(dashboard.getByRole("menu", { name: "Control other sessions" })).toContainText("Resets when this conversation changes or Mission Control restarts.");
      expect((await client.callTool({ name: "read_sessions", arguments: {} })).isError).toBe(true);
      await toggle.evaluate((input: HTMLButtonElement) => input.click());
      await expect(toggle).not.toBeChecked();
      await expect(dashboard.getByRole("alert").filter({ hasText: "Use the session control menu" })).toBeVisible();
      expect(await dashboard.evaluate((sessionId) => {
        const bridge = window.missionDesktop!;
        return [bridge.claimSessionControlAuthorization?.(), bridge.authorizeSessionControl?.("forged", { sessionId, enabled: true, requestId: crypto.randomUUID() })];
      }, controller.id)).toEqual([null, false]);
      const unarmed = await fetch(`${daemon.baseURL}/api/sessions/${encodeURIComponent(controller.id)}/session-control`, {
        method: "PUT", headers: { "content-type": "application/json", origin: daemon.baseURL },
        body: JSON.stringify({ enabled: true, requestId: crypto.randomUUID() }),
      });
      expect(unarmed.status).toBe(403);
      await dashboard.route("**/api/sessions/*/session-control", (route) => route.fulfill({ status: 409, contentType: "application/json", body: JSON.stringify({ error: "Grant temporarily unavailable" }) }), { times: 1 });
      await toggle.click();
      await expect(dashboard.getByRole("alert").filter({ hasText: "Grant temporarily unavailable" })).toBeVisible();
      await expect(toggle).not.toBeChecked();
      const grantRequest = dashboard.waitForRequest((request) => request.url().endsWith("/session-control") && request.method() === "PUT");
      await toggle.click();
      await expect(toggle).toBeChecked();
      const usedGrant = (await grantRequest).postDataJSON();
      const replay = await fetch(`${daemon.baseURL}/api/sessions/${encodeURIComponent(controller.id)}/session-control`, {
        method: "PUT", headers: { "content-type": "application/json" }, body: JSON.stringify(usedGrant),
      });
      expect(replay.status).toBe(403);
      await expect.poll(async () => (await api(daemon, "/api/sessions") as Session[]).find((s) => s.id === controller.id)?.sessionControlEnabled).toBe(true);
      await dashboard.reload();
      await rail.locator("button.rail-row").filter({ hasText: "Controller" }).click();
      await controlButton.click();
      await expect(toggle).toBeChecked();
      const tabs = dashboard.getByRole("tablist", { name: "Session detail" });
      await tabs.getByRole("tab", { name: /Diff$/ }).click();
      await expect(toggle).toHaveCount(0);
      await tabs.getByRole("tab", { name: /Conversation$/ }).click();
      await controlButton.click();
      await expect(toggle).toBeChecked();
      await dashboard.keyboard.press("Escape");

      const act = (command: unknown) => client.callTool({ name: "control_session", arguments: { sessionId: target.id, command } });
      const list = await client.callTool({ name: "read_sessions", arguments: {} });
      expect(list.isError).toBe(false);
      expect(JSON.stringify(list)).toContain(target.id);
      expect((await act({ action: "message", text: "A delegated follow-up about CSS" })).isError).toBe(false);
      await rail.locator("button.rail-row").filter({ hasText: "Target" }).click();
      await expect(controlButton).toHaveAttribute("aria-label", "Session control: Off");
      await expect(dashboard.getByText("A delegated follow-up about CSS", { exact: true }).first()).toBeVisible();
      // The target's log names the controller and wears the delegated colour, never the human's.
      const delegatedTurn = dashboard.getByRole("article", { name: "Delegated session from Controller", exact: true }).first();
      await expect(delegatedTurn).toBeVisible();
      await expect(delegatedTurn).toContainText("Delegated session");
      await expect(delegatedTurn).toContainText("from Controller");
      // Hovering the sender reveals which session sent it, in both renderings.
      await expect(delegatedTurn.getByText("from Controller", { exact: true })).toHaveAccessibleDescription(`Sent by session ${controller.id}`);
      await expect(delegatedTurn.getByText("Delegated session", { exact: true })).toHaveCSS("color", "rgb(219, 97, 162)");
      // The operator's own launch request is in the same log; the two bubbles must differ.
      const bubbleColor = (turn: typeof delegatedTurn, text: string | RegExp) =>
        turn.getByText(text).first().evaluate((node) => getComputedStyle(node.closest(".turn-text") ?? node).backgroundColor);
      const operatorTurn = dashboard.getByRole("article", { name: "you", exact: true }).first();
      await expect(operatorTurn).toContainText("write a haiku about Target");
      expect(await bubbleColor(delegatedTurn, "A delegated follow-up about CSS"))
        .not.toBe(await bubbleColor(operatorTurn, "write a haiku about Target"));
      if (process.env.MC_E2E_EVIDENCE === "1") {
        mkdirSync(artifactsDir("session-control"), { recursive: true });
        await dashboard.screenshot({ path: join(artifactsDir("session-control"), "delegated-message.png") });
      }
      // The terminal rendering says the same thing on its shell host.
      await api(daemon, "/api/ui/config", { conversationView: "terminal" }, "PUT");
      await dashboard.reload();
      await rail.locator("button.rail-row").filter({ hasText: "Target" }).click();
      const delegatedEntry = dashboard.getByRole("article", { name: "Delegated session from Controller", exact: true }).first();
      const terminalHost = delegatedEntry.getByText("Controller@session", { exact: true });
      await expect(terminalHost).toHaveCSS("color", "rgb(219, 97, 162)");
      await expect(terminalHost).toHaveAccessibleDescription(`Sent by session ${controller.id}`);
      await terminalHost.hover();
      await expect(dashboard.locator(".tooltip")).toHaveText(`Sent by session ${controller.id}`);
      if (process.env.MC_E2E_EVIDENCE === "1") {
        await dashboard.screenshot({ path: join(artifactsDir("session-control"), "delegated-message-terminal.png") });
      }
      await api(daemon, "/api/ui/config", { conversationView: "chat" }, "PUT");
      await dashboard.reload();
      await rail.locator("button.rail-row").filter({ hasText: "Target" }).click();

      // A delegated message makes the target ask, and a dispatched task asks through its own
      // `request_input` - a review bound to the target - which the controller answers with a
      // structured choice, through the same built MCP tool.
      expect((await act({ action: "message", text: "ask me which linter to use" })).isError).toBe(false);
      let asked: { id: string; decisions?: Array<{ id: string; options: Array<{ id: string; label: string }> }> } | undefined;
      await expect.poll(async () => {
        const reviews: Array<typeof asked & { sessionId: string | null; status: string }> = await api(daemon, "/api/reviews");
        asked = reviews.find((r) => r.sessionId === target.id && r.status === "pending");
        return !!asked;
      }, { timeout: 30_000 }).toBe(true);
      const decision = asked!.decisions![0]!;
      const biome = decision.options.find((o) => o.label === "biome")!;
      expect((await act({ action: "resolve_review", reviewId: asked!.id, resolution: {
        action: "answer", response: "biome", selections: [{ decisionId: decision.id, selected: [biome.id] }],
      } })).isError).toBe(false);
      await expect(dashboard.getByText(`session ${controller.id} answered`, { exact: true }).first()).toBeVisible();
      // `request_input` files the question and returns at once (`asyncInputReceipt`); the
      // controller's choice then reaches the target agent as the answer message.
      await expect(dashboard.getByText(`request_input answered: Filed, not answered: your question is in the operator's Mission Control inbox (review ${asked!.id})`, { exact: false }).first()).toBeVisible();
      await expect(dashboard.getByText(`Mission Control answer to question ${asked!.id}`, { exact: false }).first()).toBeVisible({ timeout: 15_000 });
      await expect(dashboard.getByText(`Delegated response from session ${controller.id}: biome`, { exact: true }).first()).toBeVisible({ timeout: 15_000 });
      await expect(dashboard.getByLabel("Chosen: biome").first()).toBeVisible();

      // The review channel also carries a free-text answer to a review the target did not ask itself.
      const tokenHeaders = { "content-type": "application/json", "x-harness-token": (await import("node:fs")).readFileSync(join(daemon.home, "token"), "utf8").trim() };
      const reviewResponse = await fetch(`${daemon.baseURL}/mcp/reviews`, { method: "POST", headers: tokenHeaders,
        body: JSON.stringify({ env: {}, sessionId: target.id, cwd: target.cwd, kind: "input", title: "Delegated review", body: "Which direction?" }) });
      expect(reviewResponse.ok).toBe(true);
      const review = await reviewResponse.json() as { id: string };
      expect((await act({ action: "resolve_review", reviewId: review.id, resolution: { action: "answer", response: "Continue with the focused change" } })).isError).toBe(false);
      await expect(dashboard.getByText("Continue with the focused change", { exact: true }).first()).toBeVisible();
      await dashboard.reload();
      await rail.locator("button.rail-row").filter({ hasText: "Target" }).click();
      await expect(dashboard.getByText("Continue with the focused change", { exact: true }).first()).toBeVisible();

      if (process.env.MC_E2E_EVIDENCE === "1") {
        mkdirSync(artifactsDir("session-control"), { recursive: true });
        await dashboard.screenshot({ path: join(artifactsDir("session-control"), "delegated-answers.png") });
      }
      await rail.locator("button.rail-row").filter({ hasText: "Controller" }).click();
      await controlButton.click();
      await expect(toggle).toBeChecked();
      if (process.env.MC_E2E_EVIDENCE === "1") {
        await dashboard.getByRole("menu", { name: "Control other sessions" }).focus();
        await dashboard.mouse.move(0, 0);
        await dashboard.screenshot({ path: join(artifactsDir("session-control"), "controller-enabled.png") });
      }
      await dashboard.getByRole("menuitemradio", { name: "Off", exact: true }).click();
      await expect(toggle).not.toBeChecked();
      expect((await act({ action: "message", text: "must be refused after revocation" })).isError).toBe(true);
      expect((await client.callTool({ name: "read_sessions", arguments: {} })).isError).toBe(true);
      await toggle.click();
      await expect(toggle).toBeChecked();
      await application.evaluate(() => (globalThis as unknown as { stopControlDaemon(): Promise<void> }).stopControlDaemon());
      const restartedPid = await application.evaluate(async (_electron, config) =>
        (globalThis as unknown as { startControlDaemon(config: unknown): Promise<number> }).startControlDaemon(config), daemon.desktopLaunchConfig());
      await expect.poll(async () => {
        const response = await fetch(`${daemon.baseURL}/api/health`).catch(() => null);
        return response?.ok ? (await response.json()).pid : null;
      }).toBe(restartedPid);
      await dashboard.reload();
      await rail.locator("button.rail-row").filter({ hasText: "Controller" }).click();
      await controlButton.click();
      await expect(toggle).not.toBeChecked();
      expect((await client.callTool({ name: "read_sessions", arguments: {} })).isError).toBe(true);
      // The restart forgot every in-memory label; the target still names who sent its message.
      await dashboard.keyboard.press("Escape");
      await rail.locator("button.rail-row").filter({ hasText: "Target" }).click();
      const afterRestart = dashboard.getByRole("article", { name: "Delegated session from Controller", exact: true }).first();
      await expect(afterRestart).toContainText("A delegated follow-up about CSS");
      await expect(afterRestart.getByText("Delegated session", { exact: true })).toHaveCSS("color", "rgb(219, 97, 162)");
      if (process.env.MC_E2E_EVIDENCE === "1") {
        await afterRestart.scrollIntoViewIfNeeded();
        await dashboard.screenshot({ path: join(artifactsDir("session-control"), "delegated-message-after-restart.png") });
      }
    } finally { await client.close(); }
  } finally {
    await application.evaluate(() => (globalThis as unknown as { stopControlDaemon(): Promise<void> }).stopControlDaemon());
    await application.close();
  }
});
