import assert from "node:assert/strict";
import test from "node:test";
import { span } from "../src/mod/pane/roles.ts";
import { drawInbox, type InboxElements } from "../src/modv2/hooks/inbox-draw.ts";
import type { InboxNode } from "../src/modv2/hooks/inbox-view.ts";

/** An element as the recorder keeps it: its type and props. */
interface Drawn {
  type: string;
  props: Record<string, unknown>;
}

const record = (type: string) => (props: Record<string, unknown>): Drawn => ({ type, props });
const UI: InboxElements = { Box: record("Box"), Text: record("Text"), Button: record("Button"), Input: record("Input"), Link: record("Link"), Markdown: record("Markdown") };

/** Every element in a tree, depth first. */
function walk(node: unknown): Drawn[] {
  if (!node || typeof node !== "object") return [];
  if (Array.isArray(node)) return node.flatMap(walk);
  const drawn = node as Drawn;
  return [drawn, ...walk(drawn.props.children)];
}

const card = (attention: boolean, press: (() => void) | null): InboxNode => ({
  kind: "card",
  card: { key: "session:a", label: "a", heading: [span("● a", "strong")], lines: [[span("ship", "meta")]], attention, follow: { taskId: "a", title: "a" } },
  press,
});

test("A card is a rounded box, amber when it waits on the person, whose heading is its button in the list", () => {
  const [plainCard] = drawInbox(UI, [card(false, () => undefined)]) as Drawn[];
  assert.equal(plainCard?.props.borderStyle, "round");
  assert.equal(plainCard?.props.borderColor, "subtle");
  assert.ok(walk(plainCard).some((el) => el.type === "Button" && el.props.key === "session:a"));
  const [waiting] = drawInbox(UI, [card(true, null)]) as Drawn[];
  assert.equal(waiting?.props.borderColor, "warning");
  assert.ok(!walk(waiting).some((el) => el.type === "Button"), "a header card is not pressable");
});

const workingCard = (press: (() => void) | null): InboxNode => ({
  kind: "card",
  card: { key: "resident:r1", label: "Librarian", heading: [span("✻", "running"), span(" "), span("Librarian", "strong")], lines: [[span("running", "running")]], attention: false, working: true, follow: { taskId: "t", title: "Librarian" } },
  press,
});

test("A working card's glyph turns beside its heading where the surface runs modules, and stays still where it cannot", () => {
  const withClient: InboxElements = { ...UI, Client: record("Client") };
  const turning = walk(drawInbox(withClient, [workingCard(() => undefined)]));
  const client = turning.find((el) => el.type === "Client");
  assert.equal(client?.props.module, "./working-glyph.js");
  const button = turning.find((el) => el.type === "Button");
  assert.ok(button && !walk(button.props.children).some((el) => el.props.children === "✻"), "the glyph sits outside the button, which holds only text");

  const still = walk(drawInbox(UI, [workingCard(null)]));
  assert.ok(!still.some((el) => el.type === "Client"));
  assert.ok(still.some((el) => el.type === "Text" && el.props.children === "✻" && el.props.color === "claude"), "the still glyph keeps the running colour");
});

test("The live line turns its glyph only while the agent works", () => {
  const withClient: InboxElements = { ...UI, Client: record("Client") };
  const line = [span("✻", "running"), span(" "), span("Working", "running"), span(" · ", "meta"), span("12m", "meta")];
  const working = walk(drawInbox(withClient, [{ kind: "activity", spans: line, working: true }]));
  assert.ok(working.some((el) => el.type === "Client" && el.props.module === "./working-glyph.js"));
  assert.ok(working.some((el) => el.type === "Text" && el.props.children === "Working" && el.props.color === "claude"));
  const idle = walk(drawInbox(withClient, [{ kind: "activity", spans: [span("◌", "meta"), span(" "), span("Idle, waiting for a message")], working: false }]));
  assert.ok(!idle.some((el) => el.type === "Client"));
  assert.ok(idle.some((el) => el.type === "Text" && el.props.children === "◌" && el.props.dimColor === true));
});

test("The person's turn sits on Claude's accent rail, the agent's on a grey rail with its name, a tool call in the tool colour", () => {
  const drawn = drawInbox(UI, [
    { kind: "block", agent: "Codex", block: { kind: "prompt", id: "1", author: null, text: "fix it" } },
    { kind: "block", agent: "Codex", block: { kind: "reply", id: "2", markdown: "Done." } },
    { kind: "block", agent: "Codex", block: { kind: "tool", id: "3", name: "Bash", target: "npm test" } },
  ]);
  const rails = walk(drawn).filter((el) => el.type === "Box" && el.props.width === 1);
  assert.deepEqual(rails.map((rail) => rail.props.backgroundColor), ["claude", "inactive"]);
  const texts = walk(drawn).filter((el) => el.type === "Text");
  assert.ok(texts.some((el) => el.props.children === "You" && el.props.color === "claude"));
  assert.ok(texts.some((el) => el.props.children === "Codex" && el.props.bold === true));
  assert.ok(walk(drawn).some((el) => el.type === "Markdown" && el.props.text === "Done."));
  assert.ok(texts.some((el) => el.props.children === "Bash" && el.props.color === "suggestion"));
});

test("A turn another author wrote is named and dimmed, never drawn as the person's", () => {
  const drawn = drawInbox(UI, [{ kind: "block", agent: "Claude Code", block: { kind: "prompt", id: "1", author: "Foreman", text: "continue" } }]);
  const rail = walk(drawn).find((el) => el.type === "Box" && el.props.width === 1);
  assert.equal(rail?.props.backgroundColor, "subtle");
  assert.ok(!walk(drawn).some((el) => el.type === "Text" && el.props.children === "You"));
});

test("A question's answer controls sit inside its card: the options on one wrapping row, then the field", () => {
  const press = () => undefined;
  const [drawn] = drawInbox(UI, [
    {
      ...card(true, press),
      controls: [
        { kind: "button", button: { key: "answer:a:1", label: "Yes", group: "action", press } },
        { kind: "button", button: { key: "answer:a:2", label: "No", group: "action", press } },
        { kind: "input", input: { key: "answer-text:a", placeholder: "Or write an answer", value: "", submitLabel: "Send", onInput: () => undefined, onSubmit: () => undefined } },
      ],
    } as InboxNode,
  ]) as Drawn[];
  const inside = walk(drawn);
  const row = inside.find((el) => el.type === "Box" && el.props.flexWrap === "wrap");
  assert.deepEqual(walk(row).filter((el) => el.type === "Button").map((el) => el.props.key), ["answer:a:1", "answer:a:2"]);
  assert.ok(inside.some((el) => el.type === "Input" && el.props.key === "answer-text:a"));
});

test("Added by Mission Control sits on a neutral rail, its summary and rows are buttons, and an open skill is drawn as markdown", async () => {
  const { launchCard } = await import("../src/modv2/hooks/inbox-launch.ts");
  const read = {
    sessionId: "w",
    bytes: 40,
    sections: [
      { id: "skill", label: "Task skill", token: "bugfix skill", state: "sent" as const, detail: ".claude/skills/bugfix/SKILL.md", bytes: 40, text: "# Bug fix\n\n- reproduce first", format: "markdown" as const, note: "Appended to turn one." },
      { id: "context", label: "Task context", token: "task context", state: "absent" as const, detail: "none · task shaping is off", bytes: null, text: null, format: "markdown" as const, note: null },
    ],
  };
  const noop = () => undefined;
  const node: InboxNode = { kind: "launch", card: launchCard("t", { read, open: true, section: "skill" }, 60, { toggleLaunch: noop, toggleLaunchSection: noop }) };
  const [drawn] = drawInbox(UI, [node]) as Drawn[];
  const elements = walk(drawn);
  const rail = elements.find((el) => el.type === "Box" && el.props.width === 1);
  assert.equal(rail?.props.backgroundColor, "subtle", "neither the person's accent nor the agent's grey");
  const buttons = elements.filter((el) => el.type === "Button").map((el) => el.props.key);
  assert.deepEqual(buttons, ["launch:t", "launch:t:skill"], "the absent section is not a control");
  const markdown = elements.find((el) => el.type === "Markdown");
  assert.equal(markdown?.props.text, "# Bug fix\n\n- reproduce first");
  assert.ok(elements.some((el) => el.type === "Text" && el.props.dimColor === true && el.props.children === "Appended to turn one."));
});

test("A running glyph in a line is its own module where the surface runs one, and a still dot where it cannot", () => {
  const running: InboxNode = {
    kind: "card",
    card: { key: "session:a", label: "a", heading: [span("● a", "strong")], lines: [[span("⠹", "running"), span(" design  "), span("⠹", "running"), span(" lint")]], attention: false, follow: { taskId: "a", title: "a" } },
    press: null,
  };
  const texts = (ui: InboxElements): unknown[] => walk(drawInbox(ui, [running])).filter((el) => el.type === "Text").map((el) => el.props.children);
  assert.ok(!texts(UI).includes("⠹"), "no braille placeholder is ever drawn as text");
  assert.equal(texts(UI).filter((t) => t === "●").length, 2);
  const turning = walk(drawInbox({ ...UI, Client: record("Client") }, [running]));
  const clients = turning.filter((el) => el.type === "Client");
  assert.equal(clients.length, 2, "each running glyph is its own module instance");
  assert.equal(new Set(clients.map((el) => el.props.key)).size, 2, "with its own key, so each keeps its own frame clock");
  assert.ok(clients.every((el) => el.props.module === "./working-glyph.js"));
  assert.ok(!turning.some((el) => el.type === "Text" && el.props.children === "⠹"));
});

test("Text that merely contains the spinner character is drawn as given, never swapped or turned", () => {
  const literal: InboxNode = {
    kind: "card",
    card: { key: "session:a", label: "a", heading: [span("● a", "strong")], lines: [[span("⠹", "meta"), span(" fix ⠹ in the title")]], attention: false, follow: { taskId: "a", title: "a" } },
    press: null,
  };
  for (const ui of [UI, { ...UI, Client: record("Client") }]) {
    const drawn = walk(drawInbox(ui, [literal]));
    assert.ok(!drawn.some((el) => el.type === "Client"));
    assert.ok(drawn.some((el) => el.props.children === " fix ⠹ in the title"));
    assert.ok(drawn.some((el) => el.props.children === "⠹"), "a glyph-only span outside the running role is untouched");
  }
});
