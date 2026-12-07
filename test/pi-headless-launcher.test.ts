import assert from "node:assert/strict";
import test from "node:test";
import { LAUNCHER_WIDGET, PI_PICKER_HINT, RECEIPT_ENTRY } from "../src/pi/headless/launcher.ts";
import { NUDGE_MESSAGE } from "../src/pi/headless/index.ts";
import { parseKey } from "../src/pi/headless/keys.ts";
import { stripAnsi } from "../src/pi/headless/text.ts";
import { MENU_TITLE } from "../src/modv2/hooks/launcher-draw.ts";
import { settle } from "./helpers/fake-pi.ts";
import { piRig, registrationAnswer } from "./helpers/pi-headless-rig.ts";

// Pi headless mode phases 2 and 3: the first menu, the task chip, Task details, `/mission-dispatch`
// and `start_dispatch`, against a daemon double. No model is called.

const ESC = "\u001b";
const DOWN = `${ESC}[B`;
const RIGHT = `${ESC}[C`;

function summary(over: Record<string, unknown> = {}) {
  return {
    draftId: "d1", repoRoot: "/repo", kind: "bugfix", kindLabel: "Bug fix", agent: "claude", afterWork: "Bug Fix Review",
    afterWorkApplies: true, words: "", context: null, needs: [], brief: "", text: "", ...over,
  };
}

const OPTIONS = {
  questions: [{ id: "after-work", header: "After work", question: "What runs after the work?", options: [{ value: "wf-bug", label: "Bug Fix Review" }, { value: "none", label: "None" }] }],
  agents: { default: "claude", options: [{ value: "claude", label: "Claude Code" }, { value: "codex", label: "Codex" }, { value: "pi", label: "Pi" }] },
};

function launcherRig(over: { offered?: boolean; confirm?: (body: unknown) => { status: number; body: unknown } } = {}) {
  return piRig({
    register: () => ({ status: 200, body: registrationAnswer({ offerLauncher: over.offered ?? true }) }),
    routes: {
      "/dispatch/dispatch-options": () => ({ status: 200, body: OPTIONS }),
      "/dispatch/drafts": (body) => ({ status: 200, body: summary({ words: (body as { words?: string }).words ?? "" }) }),
      "/dispatch/drafts/*": (body) => (over.confirm ?? (() => ({ status: 200, body: { choice: (body as { choice: string }).choice, taskId: "t1", started: true } })))(body),
    },
  });
}

const launcherText = (rig: ReturnType<typeof piRig>) => rig.pi.widget(LAUNCHER_WIDGET).map(stripAnsi).join("\n");

test("keys: legacy bytes and the kitty protocol read the same, and a chord is left to Pi", () => {
  assert.deepEqual(parseKey("\r"), { name: "return" });
  assert.deepEqual(parseKey(`${ESC}[13u`), { name: "return" });
  assert.deepEqual(parseKey(`${ESC}[13;2u`), { name: "return", shift: true });
  assert.deepEqual(parseKey(`${ESC}[27u`), { name: "escape" });
  assert.deepEqual(parseKey(`${ESC}[50u`), { name: "char", char: "2" });
  assert.equal(parseKey(`${ESC}[109;3u`), null, "a modified key is a chord");
  assert.deepEqual(parseKey(`${ESC}OB`), { name: "down" });
  assert.deepEqual(parseKey("x"), { name: "char", char: "x" });
});

test("a fresh session shows modv2's menu once the daemon offers it; a digit picks a row and opens the chip", async () => {
  const rig = launcherRig();
  await rig.start();
  const menu = launcherText(rig);
  assert.ok(menu.includes(MENU_TITLE));
  assert.match(menu, /› 1 {2}Ship a change\s+Build it and open a PR · ship/);
  assert.match(menu, /6 {2}Just chat\s+Work here in this session/);
  assert.equal(rig.pi.key("2"), true, "the digit is the launcher's while the prompt is empty");
  await settle(10);
  const chip = launcherText(rig);
  assert.match(chip, /● Fix a bug · repo · Claude Code · then Bug Fix Review/);
  assert.match(chip, /Describe the bug below · ⏎ start now · ⇥ details · esc back/);
});

test("Enter on the chip files the task without a model turn and leaves a receipt the model never reads", async () => {
  const rig = launcherRig();
  await rig.start();
  rig.pi.key("2");
  await settle(10);
  const answer = await rig.pi.fire("input", { text: "The retry banner flickers", source: "interactive" });
  assert.deepEqual(answer, { action: "handled" });
  await settle(20);
  assert.deepEqual(rig.daemon.callsTo("/dispatch/drafts").map((c) => (c.body as { words: string; kind: string }).kind), ["bugfix"]);
  assert.deepEqual(rig.daemon.callsTo("/dispatch/drafts/").map((c) => (c.body as { choice: string }).choice), ["start"]);
  assert.deepEqual(rig.pi.entries, [{ customType: RECEIPT_ENTRY, data: { text: "Started: Fix a bug in repo." } }]);
  assert.ok(rig.pi.notices.some((n) => n.message === "Started: Fix a bug in repo."));
  assert.equal(launcherText(rig), "", "the chip is gone");
});

test("a refusal keeps the chip, says why, and puts the description back in the prompt", async () => {
  const rig = launcherRig({ confirm: () => ({ status: 409, body: { error: "the task needs a repo" } }) });
  await rig.start();
  rig.pi.key("2");
  await settle(10);
  await rig.pi.fire("input", { text: "fix it", source: "interactive" });
  await settle(20);
  assert.match(launcherText(rig), /This task needs a repo\. Press Tab to choose or type one\./);
  assert.equal(rig.pi.editorText, "fix it");
});

test("Esc on a chip from the menu goes back to the menu on that row; typing puts the menu away", async () => {
  const rig = launcherRig();
  await rig.start();
  rig.pi.key(DOWN);
  rig.pi.key(DOWN);
  rig.pi.key("\r");
  await settle(10);
  assert.match(launcherText(rig), /● Make a plan/);
  assert.equal(rig.pi.key(ESC), true);
  assert.match(launcherText(rig), /› 3 {2}Make a plan/);
  assert.equal(rig.pi.key("h"), false, "a typed character goes to the prompt");
  assert.equal(launcherText(rig), "");
  assert.equal(rig.pi.editorText, "h");
});

test("no menu on a resume, nor when the daemon does not offer it", async () => {
  const resumed = launcherRig();
  await resumed.start("resume");
  assert.equal(launcherText(resumed), "");
  const notOffered = launcherRig({ offered: false });
  await notOffered.start();
  assert.equal(launcherText(notOffered), "");
});

test("Tab opens Task details; ←→ picks another agent, which the chip then names, and Esc closes it", async () => {
  const rig = launcherRig();
  await rig.start();
  rig.pi.key("2");
  await settle(10);
  assert.equal(rig.pi.key("\t"), true);
  await settle(5);
  const overlay = rig.pi.overlay();
  assert.ok(overlay, "Task details is an overlay");
  const card = overlay.component.render(70).map(stripAnsi).join("\n");
  assert.match(card, /Task details/);
  assert.match(card, /Agent {7}Claude Code · Codex · Pi/);
  assert.ok(card.includes(PI_PICKER_HINT));
  overlay.component.handleInput!(DOWN);
  overlay.component.handleInput!(RIGHT);
  await settle(5);
  assert.match(launcherText(rig), /● Fix a bug · repo · Codex · then Bug Fix Review/);
  overlay.component.handleInput!(ESC);
  await settle(5);
  assert.equal(rig.pi.overlay(), undefined);
  await rig.pi.fire("input", { text: "fix it", source: "interactive" });
  await settle(20);
  assert.equal((rig.daemon.callsTo("/dispatch/drafts")[0]!.body as { agent?: string }).agent, "codex", "the picked agent is filed");
});

test("/mission-dispatch opens the chip for a named kind with the words in the prompt", async () => {
  const rig = launcherRig();
  await rig.start("resume");
  await rig.pi.command("mission-dispatch", "scout why the e2e shard flakes");
  await settle(10);
  assert.match(launcherText(rig), /● Scout it out/);
  assert.equal(rig.pi.editorText, "why the e2e shard flakes");
});

test("start_dispatch proposes without filing, refuses a confirm before the person replies, then files inside the call", async () => {
  const rig = launcherRig();
  await rig.start();
  const tool = rig.pi.tools.get("start_dispatch");
  assert.ok(tool, "the tool is registered once the daemon says the launcher is on");
  const text = async (args: Record<string, unknown>) => ((await tool.execute("call", args)).content[0] as { text: string }).text;

  const proposed = await text({ brief: "fix the flaky test", title: "Flaky test", kind: "bugfix", context: "seen in CI" });
  const code = /mc-\d+/.exec(proposed)?.[0];
  assert.ok(code, `the proposal carries a confirmation code: ${proposed}`);
  assert.equal(rig.daemon.callsTo("/dispatch/drafts").length, 0, "the first call files nothing");
  assert.match(await text({ confirm: code }), /has not replied to the proposal yet/, "Pi cannot approve its own proposal");

  await rig.pi.fire("input", { text: "yes, go ahead", source: "interactive" });
  assert.equal(await text({ confirm: code }), 'Started "Flaky test": Fix a bug in repo.');
  assert.deepEqual(rig.daemon.callsTo("/dispatch/drafts").map((c) => (c.body as { kind: string }).kind), ["bugfix"]);
  assert.equal(rig.pi.entries.length, 0, "the tool's receipt goes to Pi, not the transcript");
  assert.match(await text({ confirm: code }), /not the latest proposal/, "a code files once");
});

test("a slash command is not the person's reply to a proposal", async () => {
  const rig = launcherRig();
  await rig.start("resume");
  const tool = rig.pi.tools.get("start_dispatch") ?? null;
  // The tool registers once the daemon answers; a resumed session registers on its first poll.
  assert.ok(tool);
  const proposed = ((await tool.execute("call", { brief: "ship it" })).content[0] as { text: string }).text;
  const code = /mc-\d+/.exec(proposed)![0];
  await rig.pi.fire("input", { text: "/model", source: "interactive" });
  assert.match(((await tool.execute("call", { confirm: code })).content[0] as { text: string }).text, /has not replied/);
});

test("words that ask for Mission Control nudge Pi to its tool for that turn only", async () => {
  const rig = launcherRig();
  await rig.start("resume");
  await rig.pi.fire("input", { text: "hand this to Mission Control", source: "interactive" });
  const nudged = await rig.pi.fire("before_agent_start", {});
  assert.deepEqual(nudged, { message: { customType: NUDGE_MESSAGE, content: "The person asked to run this now in Mission Control. Call start_dispatch with intent now. Then return to what you were doing.", display: false } });
  assert.equal(await rig.pi.fire("before_agent_start", {}), undefined);
});
