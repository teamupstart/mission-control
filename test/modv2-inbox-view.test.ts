import assert from "node:assert/strict";
import test from "node:test";
import { spansText } from "../src/mod/pane/roles.ts";
import { groupInbox, type InboxTab } from "../src/modv2/hooks/inbox-model.ts";
import { inboxNodes, type ChatSnapshot, type InboxActions, type InboxNode, type InboxSnapshot } from "../src/modv2/hooks/inbox-view.ts";
import { inbox, item, resident, run } from "./helpers/modv2-inbox-fixtures.ts";

const followed: string[] = [];
const actions: InboxActions = {
  selectTab: () => undefined,
  follow: (target) => void followed.push(target.taskId),
  back: () => undefined,
  setDraft: () => undefined,
  send: () => undefined,
};

/** The pane as a person reads it: a card as its heading in brackets and its lines, every other node as one line. */
function read(nodes: readonly InboxNode[]): string[] {
  return nodes.flatMap((node) => {
    switch (node.kind) {
      case "text":
        return [spansText(node.line.spans) + (node.line.right ? `  ${spansText(node.line.right)}` : "")];
      case "button":
        return [`[${node.button.spans ? spansText(node.button.spans) : node.button.label}]`];
      case "card":
        return [node.press ? `[${spansText(node.card.heading)}]` : spansText(node.card.heading), ...node.card.lines.map((line) => `  ${spansText(line)}`)];
      case "input":
      case "composer":
        return [`<${node.input.placeholder}>`];
      case "link":
        return [`${node.label} -> ${node.href}`];
      case "block":
        return [`{${node.block.kind}:${node.agent}}`];
    }
  });
}

const SECTIONS = groupInbox(
  inbox(
    [
      item({ taskId: "ask", title: "auth-docs", state: "waiting", changedAt: 0, pending: { reviewId: "r", kind: "question", question: "Delete the shim?", allowsText: true, dashboardOnly: false } }),
      item({ taskId: "fix", title: "fix-auth-bug", model: "Opus 4.8", elapsedMs: 5 * 60_000, run: run({ step: 2, of: 3, stages: [{ name: "Checks", tone: "passed" }, { name: "Review", tone: "running" }], stageIndex: 1 }) }),
      item({ taskId: "dead", title: "old-worktree", state: "ready", runtime: null }),
      item({ taskId: "next", title: "headless-banner", state: "queued", queuePosition: 1, runtime: null }),
      item({ taskId: "parked", title: "parked-idea", state: "shelved", runtime: null }),
    ],
    ["ask"],
  ),
  [resident({ runId: "r1", name: "Librarian", loopState: "waiting" })],
);

function snapshot(overrides: Partial<InboxSnapshot> = {}): InboxSnapshot {
  return { health: "live", sections: SECTIONS, dashboardUrl: "http://127.0.0.1:7317/", tab: "sessions", now: 3 * 60_000, chat: null, notice: null, ...overrides };
}

const listOn = (tab: InboxTab): string[] => read(inboxNodes(snapshot({ tab }), 48, actions));

function chat(overrides: Partial<ChatSnapshot> & Pick<ChatSnapshot, "taskId" | "title">): ChatSnapshot {
  return { messages: [], canMessage: true, ended: false, error: null, sending: false, draft: "", ...overrides };
}

test("Tabs read Running, Backlog, Needs you, Residents, each with its count, on hotkeys 1 to 4", () => {
  const tabs = inboxNodes(snapshot(), 48, actions).flatMap((node) => (node.kind === "button" && node.button.group === "tab" ? [node.button] : []));
  assert.deepEqual(tabs.map((tab) => spansText(tab.spans ?? [])), ["Running 1", "Backlog 2", "Needs you 1", "Residents 1"]);
  assert.deepEqual(tabs.map((tab) => tab.hotkey), ["1", "2", "3", "4"]);
  assert.equal(tabs[0]?.open, true, "Running is selected first");
});

test("The Running tab draws each active session as a card, and pressing its heading follows it", () => {
  const nodes = inboxNodes(snapshot(), 48, actions);
  const lines = read(nodes);
  const at = lines.indexOf("[● fix-auth-bug]");
  assert.ok(at >= 0, lines.join("\n"));
  assert.equal(lines[at + 1], "  ship · Opus 4.8 · 5m");
  assert.ok(lines[at + 2]?.includes("Review 2/2"));
  assert.equal(lines[at + 3], "  rounds ●●○ R2/3");
  assert.ok(!lines.some((line) => line.includes("old-worktree")), "a finished task whose session is gone is not listed");
  assert.ok(!lines.some((line) => line.includes("auth-docs")), "what needs you lives in its own tab");
  const card = nodes.find((node) => node.kind === "card");
  assert.ok(card?.kind === "card" && card.press);
  card.press();
  assert.deepEqual(followed.splice(0), ["fix"]);
});

test("The Backlog tab draws each waiting task as a card with its autopilot state, and a card cannot be followed", () => {
  const nodes = inboxNodes(snapshot({ tab: "backlog" }), 48, actions);
  const lines = read(nodes);
  assert.deepEqual(lines.slice(lines.indexOf("◌ headless-banner")), [
    "◌ headless-banner",
    "  ship · Claude Code",
    "  autopilot on · #1",
    "◌ parked-idea",
    "  ship · Claude Code",
    "  autopilot off",
    "Open Mission Control ↗ -> http://127.0.0.1:7317/",
  ]);
  assert.ok(!lines.some((line) => line.includes("fix-auth-bug")), "running work lives in its own tab");
  assert.ok(nodes.filter((node) => node.kind === "card").every((node) => node.kind === "card" && node.press === null));
});

test("The Needs you and Residents tabs draw their own cards", () => {
  const needs = listOn("needs-you");
  assert.ok(needs.includes("[▲ auth-docs]"));
  assert.ok(needs.includes("  waited 3m · question"));
  assert.ok(needs.includes("  Delete the shim?"));
  assert.ok(!needs.some((line) => line.includes("fix-auth-bug")));
  assert.ok(listOn("residents").includes("[◌ Librarian]"));
});

test("An empty tab says so, and a daemon that is down says so above the last list it had", () => {
  assert.ok(read(inboxNodes(snapshot({ sections: groupInbox(inbox([]), []) }), 48, actions)).includes("No running sessions."));
  assert.ok(read(inboxNodes(snapshot({ tab: "backlog", sections: groupInbox(inbox([]), []) }), 48, actions)).includes("Backlog is empty."));
  const lines = read(inboxNodes(snapshot({ health: "down" }), 48, actions));
  assert.ok(lines.includes("Mission Control isn't running. Retrying…"));
  assert.ok(lines.includes("[● fix-auth-bug]"));
});

test("Following a session leads with Back, its card as the header, then its turns named by agent and the composer", () => {
  const lines = read(
    inboxNodes(
      snapshot({
        chat: chat({
          taskId: "fix",
          title: "fix-auth-bug",
          messages: [
            { id: "1", role: "user", text: "fix it", tools: [], ts: 1 },
            { id: "2", role: "assistant", text: "Done.", tools: [{ name: "Bash", input: JSON.stringify({ command: "npm test" }) }], ts: 2 },
          ],
        }),
      }),
      48,
      actions,
    ),
  );
  assert.equal(lines[0], "[← Back to inbox]");
  assert.equal(lines[1], "● fix-auth-bug", "the header card is not a button");
  assert.deepEqual(lines.filter((line) => line.startsWith("{")), ["{prompt:Claude Code}", "{reply:Claude Code}", "{tool:Claude Code}"]);
  assert.equal(lines.at(-1), "<Message fix-auth-bug>");
  assert.ok(!lines.some((line) => line.startsWith("[Running")), "the tabs give way to the followed session");
});

test("Following a session that needs you points to Mission Control and offers no answer controls", () => {
  const nodes = inboxNodes(snapshot({ chat: chat({ taskId: "ask", title: "auth-docs" }) }), 48, actions);
  const lines = read(nodes);
  assert.ok(lines.includes("▲ Waiting on you: question"));
  assert.ok(lines.includes("Answer in Mission Control ↗ -> http://127.0.0.1:7317/"));
  const buttons = nodes.flatMap((node) => (node.kind === "button" ? [node.button.label] : []));
  assert.deepEqual(buttons, ["← Back to inbox"]);
});

test("An ended session keeps its conversation and drops the composer", () => {
  const ended = chat({ taskId: "dead", title: "old-worktree", messages: [{ id: "1", role: "assistant", text: "All 41 tests pass.", tools: [], ts: 1 }], ended: true });
  const lines = read(inboxNodes(snapshot({ chat: ended }), 48, actions));
  assert.ok(lines.includes("{reply:Claude Code}"));
  assert.ok(lines.includes("This session has ended. Its conversation stays readable here."));
  assert.ok(!lines.some((line) => line.startsWith("<")));
});
