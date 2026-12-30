import { test, expect } from "../fixtures/test.ts";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// Settings > Keyboard's Headless mode shortcuts, against the fixture home's own Claude Code
// keybindings file: the daemon runs with that `HOME`, so no real file is touched.

test("headless shortcuts: the group edits Claude Code's keybindings file, warns, resets and reports a broken one", async ({ dashboard: page, daemon }) => {
  const dir = join(daemon.home, ".claude");
  const file = join(dir, "keybindings.json");
  mkdirSync(dir, { recursive: true });
  writeFileSync(file, JSON.stringify({ bindings: [{ context: "Chat", bindings: {
    "ctrl+s": "command:mission-key-sessions",
    "ctrl+x 1": "command:mission-session-1",
    "ctrl+x r 1": "command:mission-resident-1",
    "ctrl+shift+z": "command:compact",
  } }] }));
  const chat = () => (JSON.parse(readFileSync(file, "utf8")) as { bindings: { bindings: Record<string, string> }[] }).bindings[0]!.bindings;

  const group = page.getByRole("group", { name: "Headless mode shortcuts" });
  await page.goto(`${daemon.baseURL}/#/settings/keyboard`);
  await expect(page.getByRole("heading", { name: "Shortcuts" })).toBeVisible();
  await expect(group).toHaveCount(0);

  await page.goto(`${daemon.baseURL}/#/settings/feature-flags`);
  const headless = page.getByRole("button", { name: /^Headless mode:/ });
  await headless.click();
  await expect(headless).toHaveAttribute("aria-pressed", "true");
  await page.goto(`${daemon.baseURL}/#/settings/keyboard`);
  await expect(group.getByText("One-press shortcuts are not enabled", { exact: false })).toBeVisible();
  await expect(group.getByRole("button", { name: "Change headless shortcut for Sessions (currently ctrl+s)" })).toBeDisabled();
  await expect(group.getByRole("button", { name: "Change headless shortcut for Jump to (currently ctrl+x)" })).toBeEnabled();

  await page.goto(`${daemon.baseURL}/#/settings/feature-flags`);
  const onePress = page.getByRole("button", { name: /^One-press shortcuts:/ });
  await onePress.click();
  await expect(onePress).toHaveAttribute("aria-pressed", "true");
  await page.goto(`${daemon.baseURL}/#/settings/keyboard`);

  const row = (name: string) => group.getByRole("group", { name: `${name} headless shortcut` });
  const capture = (name: string) => row(name).getByRole("button", { name: new RegExp(`headless shortcut for ${name}`) });
  const press = async (name: string, chord: string) => {
    await capture(name).click();
    await expect(capture(name)).toHaveAccessibleName(`Recording new headless shortcut for ${name}`);
    await page.keyboard.press(chord);
  };

  await expect(row("Sessions")).toContainText(`Replaces Claude Code's "stash prompt"`);
  await expect(capture("Retro")).toHaveAccessibleName("Change headless shortcut for Retro (currently Not bound)");

  // One recorder at a time: moving on to a dashboard shortcut disarms this group's, so the key
  // meant for the dashboard never reaches the file.
  const before = readFileSync(file, "utf8");
  await capture("Sessions").click();
  await page.getByRole("button", { name: /^Change shortcut for Dispatch an agent / }).click();
  await expect(capture("Sessions")).toHaveAccessibleName("Change headless shortcut for Sessions (currently ctrl+s)");
  await page.keyboard.press("Control+y");
  await expect(page.getByRole("button", { name: /^Change shortcut for Dispatch an agent / })).toBeVisible();
  await expect(row("Sessions").getByRole("alertdialog")).toHaveCount(0);
  expect(readFileSync(file, "utf8")).toBe(before);
  // And the other way round: arming this group disarms the dashboard's.
  await page.getByRole("button", { name: /^Change shortcut for Dispatch an agent / }).click();
  await capture("Sessions").click();
  await expect(page.getByRole("button", { name: "Recording new shortcut for Dispatch an agent" })).toHaveCount(0);
  await page.keyboard.press("Escape");

  // Refused: not saved, and it says why.
  await press("Sessions", "Control+c");
  await expect(group.getByRole("alert")).toContainText("Claude Code keeps ctrl+c for interrupting");
  expect(chat()["ctrl+s"]).toBe("command:mission-key-sessions");

  // Confirm: cancel writes nothing, saving does and leaves a note.
  await press("Sessions", "Control+r");
  const confirm = row("Sessions").getByRole("alertdialog");
  await expect(confirm).toContainText(`Replaces Claude Code's "history search"`);
  await expect(confirm.getByRole("button", { name: "Save anyway" })).toBeFocused();
  await confirm.getByRole("button", { name: "Cancel" }).click();
  await expect(capture("Sessions")).toBeFocused();
  expect(chat()["ctrl+r"]).toBeUndefined();
  await press("Sessions", "Control+r");
  await confirm.getByRole("button", { name: "Save anyway" }).click();
  await expect(capture("Sessions")).toHaveAccessibleName("Change headless shortcut for Sessions (currently ctrl+r)");
  await expect(row("Sessions")).toContainText(`Replaces Claude Code's "history search"`);
  expect(chat()).toMatchObject({ "ctrl+r": "command:mission-key-sessions", "ctrl+shift+z": "command:compact" });

  // Ctrl+Shift+letter asks first, since many terminals drop the Shift.
  await press("Sessions", "Control+Shift+S");
  await expect(confirm).toContainText("Many terminals send ctrl+shift+s as ctrl+s");
  await confirm.getByRole("button", { name: "Cancel" }).click();
  expect(chat()["ctrl+shift+s"]).toBeUndefined();

  // A key the person bound is refused, even once confirmed.
  await press("Sessions", "Control+Shift+Z");
  await confirm.getByRole("button", { name: "Save anyway" }).click();
  await expect(group.getByRole("alert")).toContainText("already runs command:compact");
  expect(chat()["ctrl+shift+z"]).toBe("command:compact");

  // Jump to moves every jump chord, and touches no screen.
  await press("Jump to", "Control+n");
  await confirmNever(row("Jump to"));
  await expect(capture("Jump to")).toHaveAccessibleName("Change headless shortcut for Jump to (currently ctrl+n)");
  expect(chat()).toMatchObject({ "ctrl+n 1": "command:mission-session-1", "ctrl+n r 1": "command:mission-resident-1" });
  expect(Object.keys(chat()).filter((chord) => chord.startsWith("ctrl+x "))).toEqual([]);

  // Reset restores one row, without asking, and leaves the others.
  await row("Sessions").getByRole("button", { name: "Reset headless Sessions shortcut to ctrl+s" }).click();
  await expect(capture("Sessions")).toHaveAccessibleName("Change headless shortcut for Sessions (currently ctrl+s)");
  await expect(capture("Jump to")).toHaveAccessibleName("Change headless shortcut for Jump to (currently ctrl+n)");

  // A hand edit shows.
  const edited = chat();
  delete edited["ctrl+s"];
  edited["ctrl+t"] = "command:mission-key-sessions";
  writeFileSync(file, JSON.stringify({ bindings: [{ context: "Chat", bindings: edited }] }));
  await expect(capture("Sessions")).toHaveAccessibleName("Change headless shortcut for Sessions (currently ctrl+t)");

  // A read that fails says so, and clears once one answers.
  const unread = group.getByRole("alert").filter({ hasText: "Could not read the headless shortcuts" });
  await page.route("**/api/headless/keybindings", (route) => route.abort());
  await expect(unread).toBeVisible();
  await page.unroute("**/api/headless/keybindings");
  await expect(unread).toHaveCount(0);

  // A broken file is reported and left alone.
  const broken = "{ not json\n";
  writeFileSync(file, broken);
  await expect(group.getByRole("alert")).toContainText("not valid JSON");
  await expect(capture("Sessions")).toBeDisabled();
  expect(readFileSync(file, "utf8")).toBe(broken);
});

/** "Jump to" on an unclaimed key saves at once, with no confirmation to answer. */
async function confirmNever(row: import("@playwright/test").Locator) {
  await expect(row.getByRole("alertdialog")).toHaveCount(0);
}
