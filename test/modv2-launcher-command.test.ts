import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { DAEMON_DOWN_NOTICE, TOKEN_REFUSED_NOTICE } from "../src/mod/core.ts";
import { FLOW_OFF_NOTICE } from "../src/mod/flows/dispatch.ts";
import {
  CONTROL_DISPATCH_COMMAND,
  LAUNCHER_BUSY,
  LAUNCHER_FLAG_OFF,
  parseLauncherCommand,
  registrationFailedLine,
} from "../src/modv2/hooks/launcher-command.ts";

test("the launcher command is /mission-control-dispatch, takes the kind, brief and pane arguments, and needs the terminal", () => {
  assert.equal(CONTROL_DISPATCH_COMMAND.name, "mission-control-dispatch");
  assert.equal(CONTROL_DISPATCH_COMMAND.argumentHint, "[kind] [what to do] | inbox | check | pane");
  assert.equal(CONTROL_DISPATCH_COMMAND.isTerminalOnly, true);
});

test("no mod registers /mission-dispatch: the v2 hooks name no such command and src/mod registers none", () => {
  const registered = (dir: string) => readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && /\.(ts|tsx)$/.test(entry.name) && !entry.parentPath.includes("engine-tests"))
    .map((entry) => join(entry.parentPath, entry.name));
  for (const file of registered("src/mod")) {
    assert.doesNotMatch(readFileSync(file, "utf8"), /command\.register|command\.run/, `${file} must not register or run a slash command`);
  }
  for (const file of registered("src/modv2")) {
    assert.doesNotMatch(readFileSync(file, "utf8"), /["'`]mission-dispatch["'`]/, `${file} must not name the removed command`);
  }
});

test("no arguments opens the menu", () => {
  assert.deepEqual(parseLauncherCommand(""), { type: "launcher" });
  assert.deepEqual(parseLauncherCommand("   "), { type: "launcher" });
});

test("a kind opens its chip, with what follows as the description", () => {
  assert.deepEqual(parseLauncherCommand("bugfix"), { type: "launcher", kind: "bugfix" });
  assert.deepEqual(parseLauncherCommand("Ship  tidy the logging "), { type: "launcher", kind: "ship", words: "tidy the logging" });
  assert.deepEqual(parseLauncherCommand("scout why the poller stalls"), { type: "launcher", kind: "scout", words: "why the poller stalls" });
});

test("chat is never a kind the command offers", () => {
  const parsed = parseLauncherCommand("chat about the release");
  assert.equal(parsed.type, "launcher");
  assert.notEqual(parsed.type === "launcher" ? parsed.kind : undefined, "chat");
});

test("any other text is a brief on the recommended kind's chip", () => {
  assert.deepEqual(parseLauncherCommand("fix the broken login"), { type: "launcher", kind: "bugfix", words: "fix the broken login" });
  assert.deepEqual(parseLauncherCommand("investigate why the poller stalls"), { type: "launcher", kind: "scout", words: "investigate why the poller stalls" });
});

test("a pane word counts only when it is the whole argument", () => {
  assert.deepEqual(parseLauncherCommand("inbox"), { type: "inbox" });
  assert.deepEqual(parseLauncherCommand("CHECK"), { type: "inbox" });
  assert.deepEqual(parseLauncherCommand("pane"), { type: "pane" });
  const brief = parseLauncherCommand("check the flaky logs");
  assert.equal(brief.type, "launcher");
  assert.equal(brief.type === "launcher" ? brief.words : undefined, "check the flaky logs");
});

test("the flag-off line says the preview is off, where to turn it on, and how to retry", () => {
  assert.match(LAUNCHER_FLAG_OFF, /preview that is turned off/);
  assert.match(LAUNCHER_FLAG_OFF, /Settings > Feature flags/);
  assert.match(LAUNCHER_FLAG_OFF, /Headless mode/);
  assert.match(LAUNCHER_FLAG_OFF, /\/mission-control-dispatch/);
  assert.match(LAUNCHER_FLAG_OFF, /then try again\.$/);
  assert.match(LAUNCHER_BUSY, /Press Enter to send it or Esc to drop it, then try again\.$/);
  // The `ctrl+x d` shortcut answers with these too, so neither names a command its presser never ran.
  assert.doesNotMatch(`${LAUNCHER_FLAG_OFF} ${LAUNCHER_BUSY}`, /\/mission-dispatch/);
});

test("a registration that did not answer is told in the old start dialog's words", () => {
  assert.equal(registrationFailedLine({ kind: "down" }), DAEMON_DOWN_NOTICE);
  assert.equal(registrationFailedLine({ kind: "off" }), FLOW_OFF_NOTICE);
  assert.equal(registrationFailedLine({ kind: "unauthorized" }), TOKEN_REFUSED_NOTICE);
  assert.equal(registrationFailedLine({ kind: "error", status: 409, message: "this is a worker session" }), "this is a worker session");
  assert.equal(registrationFailedLine({ kind: "error", status: 500 }), "Mission Control could not open the launcher (HTTP 500).");
});
