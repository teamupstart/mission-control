import assert from "node:assert/strict";
import test from "node:test";
import { DISPATCH_COMMAND } from "../src/mod/constants.ts";
import { DAEMON_DOWN_NOTICE, TOKEN_REFUSED_NOTICE } from "../src/mod/core.ts";
import { FLOW_OFF_NOTICE } from "../src/mod/flows/dispatch.ts";
import {
  LAUNCHER_BUSY,
  LAUNCHER_COMMAND,
  LAUNCHER_FLAG_OFF,
  parseLauncherCommand,
  registrationFailedLine,
} from "../src/modv2/hooks/launcher-command.ts";

test("the command keeps v1's name and arguments, and needs the terminal", () => {
  assert.equal(LAUNCHER_COMMAND.name, DISPATCH_COMMAND);
  assert.equal(LAUNCHER_COMMAND.name, "mission-dispatch");
  assert.equal(LAUNCHER_COMMAND.argumentHint, "[kind] [what to do] | inbox | check | pane");
  assert.equal(LAUNCHER_COMMAND.isTerminalOnly, true);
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

test("a registration that did not answer is told in v1's words", () => {
  assert.equal(registrationFailedLine({ kind: "down" }), DAEMON_DOWN_NOTICE);
  assert.equal(registrationFailedLine({ kind: "off" }), FLOW_OFF_NOTICE);
  assert.equal(registrationFailedLine({ kind: "unauthorized" }), TOKEN_REFUSED_NOTICE);
  assert.equal(registrationFailedLine({ kind: "error", status: 409, message: "this is a worker session" }), "this is a worker session");
  assert.equal(registrationFailedLine({ kind: "error", status: 500 }), "Mission Control could not open the launcher (HTTP 500).");
});
