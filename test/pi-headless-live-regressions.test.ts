import assert from "node:assert/strict";
import test from "node:test";
import { BANNER_WIDGET } from "../src/pi/headless/session.ts";
import { LAUNCHER_WIDGET, optionsInSight } from "../src/pi/headless/launcher.ts";
import { drawInboxNodes } from "../src/pi/headless/inbox-render.ts";
import { PLAIN_THEME } from "./helpers/fake-pi.ts";
import { stripAnsi } from "../src/pi/headless/text.ts";
import { settle } from "./helpers/fake-pi.ts";
import { inbox, item } from "./helpers/modv2-inbox-fixtures.ts";
import { openTaskDetails, piRig, registrationAnswer } from "./helpers/pi-headless-rig.ts";

// Regressions found driving Pi headless mode live in a real Pi: who has the keyboard as the inbox
// and Task details open and close, the inbox's width, Pi's own keys, and a session where the daemon
// has not said Pi headless mode is on. The Pi double keeps focus by pi-tui's rules (`fake-pi.ts`).

const ESC = "\u001b";
const CTRL_X = "\u0018";
const CTRL_C = "\u0003";
const RIGHT = `${ESC}[C`;

const RUNNING = item({ taskId: "t-run", title: "Docs: Pi headless mode", state: "running", kind: "document" });

const OPTIONS = {
  questions: [{
    id: "after-work", header: "After work", question: "What runs after the work?",
    options: ["Plan Validation", "None", "Bug Fix Review", "Documentation Review", "General Review", "Local Plan Validation", "No-Mistakes Review (High Rigor)"]
      .map((label, i) => ({ value: `wf-${i}`, label })),
  }],
  agents: [{ value: "claude", label: "Claude Code", defaultModel: "Opus 5.5" }, { value: "codex", label: "Codex", defaultModel: null }],
  kindAgent: "claude",
};

function rig(over: { offered?: boolean; register?: () => { status: number; body: unknown } } = {}) {
  return piRig({
    inbox: () => inbox([RUNNING]),
    register: over.register ?? (() => ({ status: 200, body: registrationAnswer({ offerLauncher: over.offered ?? false }) })),
    routes: {
      "/dispatch/dispatch-options": () => ({ status: 200, body: OPTIONS }),
      "/dispatch/residents": () => ({ status: 200, body: { residents: [] } }),
    },
  });
}

async function chord(r: ReturnType<typeof piRig>, ...keys: string[]) {
  for (const key of [CTRL_X, ...keys]) r.pi.key(key);
  await settle(20);
}

const overlayText = (r: ReturnType<typeof piRig>, width = 60) => r.pi.overlay()!.component.render(width).map(stripAnsi).join("\n");

test("an inbox opened again without the keys leaves them at the prompt", async () => {
  const r = rig();
  await r.start("resume");
  await chord(r, "i");
  await chord(r, "i");
  assert.equal(r.pi.overlay()?.handle.hidden, true, "closed");
  await r.pi.command("mission-control-inbox");
  await settle(10);
  assert.equal(r.pi.overlay()?.handle.hidden, false, "shown again");
  r.pi.type("abc");
  assert.equal(r.pi.editorText, "abc", "what the person types reaches the prompt, not the inbox's hotkeys");
});

test("closing Task details over a shown inbox gives the keys back to the prompt, so Enter files", async () => {
  const r = rig({ offered: true });
  await r.start("startup");
  await r.pi.command("mission-control-inbox");
  await settle(10);
  r.pi.key("1");
  await settle(10);
  r.pi.key("\t");
  await settle(10);
  const details = r.pi.customs.at(-1)!;
  details.component.render(80);
  details.component.handleInput!(ESC);
  await settle(10);
  r.pi.type("x");
  assert.equal(r.pi.editorText, "x");
  assert.equal(r.pi.overlay()?.handle.focused, false);
});

test("Esc in the inbox gives the keys to the prompt Pi shows now, even after another extension replaced it", async () => {
  const r = rig();
  r.store.write({ inbox: true });
  await r.start("resume");
  assert.equal(r.pi.overlay()?.handle.hidden, false, "shown from the stored setting");
  // Another extension sets its own editor after the inbox was created.
  r.pi.replaceEditor();
  await chord(r, "i");
  assert.equal(r.pi.overlay()?.handle.focused, true);
  r.pi.key(ESC);
  r.pi.type("def");
  assert.equal(r.pi.editorText, "def");
});

test("Ctrl+C while the inbox has the keys reaches Pi, which clears, interrupts or quits as it always does", async () => {
  const r = rig();
  await r.start("resume");
  await chord(r, "i");
  assert.equal(r.pi.overlay()?.handle.focused, true);
  r.pi.key(CTRL_C);
  assert.deepEqual(r.pi.editorKeys, [CTRL_C]);
  assert.equal(r.pi.overlay()?.handle.hidden, false, "the inbox stays open");
});

test("the inbox takes the whole width under 100 columns and while following a session, 45% otherwise, for its whole life", async () => {
  const r = rig();
  r.pi.terminal.columns = 160;
  await r.start("resume");
  await chord(r, "i");
  assert.equal(r.pi.overlayWidth(), "45%");
  r.pi.terminal.columns = 90;
  assert.equal(r.pi.overlayWidth(), "100%", "a terminal narrowed after it opened");
  r.pi.terminal.columns = 160;
  assert.equal(r.pi.overlayWidth(), "45%");
  r.pi.overlay()!.component.render(70);
  r.pi.overlay()!.component.handleInput!("\r");
  await settle(20);
  assert.equal(r.pi.overlayWidth(), "100%", "following the running session");
});

test("an inbox opened before its list arrives puts the focus on the first card once it does, so Enter follows it", async () => {
  const r = rig();
  await r.start("resume");
  // Hold the inbox's list reads until the overlay has drawn once without them.
  const fetch = r.daemon.fetcher.fetch;
  const held: (() => void)[] = [];
  r.daemon.fetcher.fetch = (path, init) => (path.startsWith("/dispatch/inbox")
    ? new Promise((resolve) => { held.push(() => resolve(fetch(path, init))); })
    : fetch(path, init));
  r.pi.key(CTRL_X);
  r.pi.key("i");
  await settle(20);
  const overlay = r.pi.overlay()!;
  assert.doesNotMatch(overlayText(r), /Docs: Pi headless mode/, "drawn before the list");
  for (const release of held.splice(0)) release();
  await settle(20);
  assert.match(overlayText(r), /Docs: Pi headless mode/);
  overlay.component.handleInput!("\r");
  await settle(20);
  assert.ok(r.daemon.callsTo("/dispatch/tasks/").length > 0, "Enter followed the card");
});

test("following a session whose conversation arrives late puts the focus on the composer, at the latest of it", async () => {
  const r = piRig({
    inbox: () => inbox([RUNNING]),
    routes: {
      "/dispatch/residents": () => ({ status: 200, body: { residents: [] } }),
      "/dispatch/tasks/*": (body) => (body
        ? { status: 200, body: { ok: true, at: 2 } }
        : { status: 200, body: { sessionId: "s", next: 10, canMessage: true, state: "running", elapsedMs: 1_000, costUsd: null, subagents: [], messages: [{ id: "m1", role: "assistant", text: "Found it.", tools: [], ts: 1 }] } }),
    },
  });
  await r.start("resume");
  await chord(r, "i");
  const overlay = r.pi.overlay()!;
  overlay.component.render(60);
  const fetch = r.daemon.fetcher.fetch;
  const held: (() => void)[] = [];
  r.daemon.fetcher.fetch = (path, init) => (path.startsWith("/dispatch/tasks/") && !init?.body
    ? new Promise((resolve) => { held.push(() => resolve(fetch(path, init))); })
    : fetch(path, init));
  overlay.component.handleInput!("\r");
  await settle(20);
  overlay.component.render(60);
  for (const release of held.splice(0)) release();
  await settle(20);
  assert.match(overlayText(r), /Found it\./);
  for (const ch of "ok") overlay.component.handleInput!(ch);
  overlay.component.handleInput!("\r");
  await settle(20);
  const sent = r.daemon.calls.filter((call) => call.method === "POST" && call.path.startsWith("/dispatch/tasks/"));
  assert.equal(sent.length, 1, "what was typed went to the composer and was sent");
});

test("Enter on a tab with nothing to press stays on that tab", async () => {
  const r = rig();
  await r.start("resume");
  await chord(r, "i");
  const overlay = r.pi.overlay()!;
  overlay.component.render(60);
  overlay.component.handleInput!("3");
  assert.match(overlayText(r), /Nothing needs you/);
  overlay.component.handleInput!("\r");
  assert.match(overlayText(r), /Nothing needs you/, "not sent to Running");
  assert.match(overlayText(r), /› Needs you/, "the focus is on the tab that shows");
});

test("a link reads its label once, with the address after it", () => {
  const drawn = drawInboxNodes([{ kind: "link", href: "http://127.0.0.1:7417/", label: "Answer in Mission Control ↗" }], 60, PLAIN_THEME, -1);
  assert.equal(drawn.lines[0]!.trimEnd(), "Answer in Mission Control ↗ http://127.0.0.1:7417/");
});

test("the shortcut sheet does not tell a Pi user to leave the prompt before a chord", async () => {
  const r = rig();
  await r.start("resume");
  await chord(r, "/");
  const sheet = overlayText(r, 80);
  assert.match(sheet, /Keyboard shortcuts/);
  assert.doesNotMatch(sheet, /Shift\+Tab before a shortcut/);
});

test("with no daemon Pi draws nothing and every key is Pi's, ctrl+x included", async () => {
  const r = rig({ register: () => ({ status: 503, body: "" }) });
  r.pi.terminal.columns = 120;
  // A fetcher that cannot connect is what `down` is; the rig's double answers, so make it throw.
  r.daemon.fetcher.fetch = async () => { throw new Error("ECONNREFUSED"); };
  await r.start("startup");
  assert.deepEqual(r.pi.widget(BANNER_WIDGET), []);
  assert.deepEqual(r.pi.widget(LAUNCHER_WIDGET), []);
  r.pi.key(CTRL_X);
  assert.deepEqual(r.pi.passed, [CTRL_X], "ctrl+x reaches Pi at once");
  assert.equal(r.pi.notices.length, 0, "no Mission Control toast in a plain Pi session");
});

test("with Pi headless mode off a stored open inbox stays closed and ctrl+x i is Pi's", async () => {
  const r = rig({ register: () => ({ status: 404, body: { error: "This feature is disabled.", feature: "pi-headless" } }) });
  r.store.write({ inbox: true });
  await r.start("resume");
  assert.equal(r.pi.overlay()?.handle.hidden ?? true, true);
  r.pi.key(CTRL_X);
  r.pi.key("i");
  assert.deepEqual(r.pi.passed, [CTRL_X, "i"]);
  assert.equal(r.pi.notices.length, 0);
});

test("a Task details row scrolls with its choice, so what is chosen is never cut off", async () => {
  const labels = OPTIONS.questions[0]!.options.map((o) => o.label);
  const last = labels.length - 1;
  const inSight = optionsInSight(labels, last, 60);
  assert.equal(inSight.to, labels.length);
  assert.ok(inSight.from > 0, "the first options give way");
  assert.deepEqual(optionsInSight(labels, 0, 1000), { from: 0, to: labels.length }, "everything, when it fits");
  assert.deepEqual(optionsInSight(labels, 3, 5), { from: 3, to: 4 }, "the choice alone, when nothing else fits");

  // After work is a chip slot now, showing one choice at a time; the Kind row is the one in Task
  // details whose options outrun a narrow card.
  const r = rig({ offered: true });
  await r.start("startup");
  r.pi.key("1");
  await settle(10);
  await openTaskDetails(r.pi);
  const details = r.pi.customs.at(-1)!;
  const kindRow = () => details.component.render(40).map(stripAnsi).find((line) => line.includes("Kind"))!;
  // From Ship a change to the last kind, which does not fit beside the others at 40 columns.
  for (let i = 0; i < 5; i += 1) {
    if (kindRow().includes("Update the docs")) return;
    details.component.handleInput!(RIGHT);
  }
  assert.fail(`the last kind never came into sight: ${kindRow()}`);
});
