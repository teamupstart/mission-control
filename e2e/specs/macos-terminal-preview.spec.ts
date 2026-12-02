import { openSetupFamily, setupRow } from "../fixtures/setup-panel.ts";
import { expect, test } from "../fixtures/test.ts";

// Setup needs a detected multiplexer. This test saves a preference and never starts it.
test.use({ daemonEnv: { MISSION_TMUX_BIN: "/usr/bin/true" } });

test("macOS Terminal is listed as a terminal and offered as a multiplexer focus option", async ({
  dashboard, context, daemon,
}) => {
  await dashboard.goto(`${daemon.baseURL}/#/settings`);
  await dashboard.getByRole("tab", { name: /Harnesses/ }).click();
  await dashboard.getByRole("combobox", {
    name: "Session runtime for dispatched Claude Code sessions",
  }).selectOption("terminal");
  await dashboard.getByRole("button", { name: /Terminal preference for Claude Code/ }).click();
  const menu = dashboard.getByRole("menu", {
    name: "Choose a terminal for dispatched Claude Code sessions",
  });
  await expect(menu.getByText("WezTerm", { exact: true })).toBeVisible();
  const terminal = menu.getByRole("menuitemradio", { name: /macOS Terminal/ });
  await expect(terminal).toBeVisible();
  await expect(terminal).toBeDisabled();
  if (process.platform === "darwin") {
    await expect(terminal).toContainText("Choose a multiplexer for dispatch");
  } else {
    await expect(terminal).toContainText("Terminal.app is available on macOS only.");
  }

  const setup = await context.newPage();
  await setup.goto(`${daemon.baseURL}/#/settings/setup`);
  await openSetupFamily(setup, "terminals");
  const setupTerminal = setupRow(setup, "dependency-macos-terminal");
  await expect(setupTerminal.getByText("macOS Terminal", { exact: true })).toBeVisible();
  const focus = setupRow(setup, "dependency-tmux").getByRole("button", {
    name: /^Terminal app for tmux sessions/,
  });
  await focus.click();
  const focusOption = setup.getByRole("menuitemradio", { name: /macOS Terminal/ });
  await expect(focusOption).toBeVisible();
  if (process.platform === "darwin") {
    await expect(focusOption).toBeEnabled();
    await focusOption.click();
    await expect(focus).toContainText("macOS Terminal");
  } else {
    await expect(focusOption).toBeDisabled();
  }
});
