import assert from "node:assert/strict";
import test from "node:test";
import type { HomeDispatchTranscript } from "../src/shared/home-dispatch.ts";
import { TOOLS_SHOWN_PER_RUN, promptAuthor, toolName, transcriptBlocks } from "../src/modv2/hooks/inbox-transcript.ts";

/** A transcript message as the dispatch route sends it. */
type Message = HomeDispatchTranscript["messages"][number];

const turn = (id: string, role: "user" | "assistant", text: string, tools: Message["tools"] = [], extra: Partial<Message> = {}): Message => ({ id, role, text, tools, ts: Number(id) || 1, ...extra });

test("A user turn with no origin is the person; every attributed origin is not", () => {
  assert.equal(promptAuthor(undefined), null);
  assert.equal(promptAuthor("foreman"), "Foreman");
  assert.equal(promptAuthor("harness"), "Mission Control");
  assert.equal(promptAuthor("scheduler" as never), "scheduler", "an origin a newer daemon sends is named, never credited to the person");
});

test("A conversation becomes prompt, markdown reply and Name(target) tool blocks", () => {
  const blocks = transcriptBlocks([
    turn("1", "user", "fix the failing auth tests"),
    turn("2", "assistant", "Found it: the TTL is in **seconds**.\n\n- one\n- two", [{ name: "Read", input: JSON.stringify({ file_path: "/repo/src/auth.ts" }) }, { name: "Bash", input: JSON.stringify({ command: "npm test" }) }]),
  ]);
  assert.deepEqual(blocks.map((b) => b.kind), ["prompt", "reply", "tool", "tool"]);
  assert.deepEqual(blocks[0], { kind: "prompt", id: "1", author: null, text: "fix the failing auth tests" });
  assert.equal(blocks[1]?.kind === "reply" && blocks[1].markdown, "Found it: the TTL is in **seconds**.\n\n- one\n- two", "markdown keeps its newlines");
  assert.deepEqual(blocks.slice(2).map((b) => (b.kind === "tool" ? `${b.name}(${b.target})` : b.kind)), ["Read(/repo/src/auth.ts)", "Bash(npm test)"]);
});

test("A Foreman prompt is attributed to Foreman", () => {
  const [block] = transcriptBlocks([turn("1", "user", "continue", [], { origin: "foreman" })]);
  assert.deepEqual(block, { kind: "prompt", id: "1", author: "Foreman", text: "continue" });
});

test("An MCP tool is named server:tool, not by its raw name", () => {
  assert.equal(toolName({ name: "mcp__mission-control__list_tasks" }), "mission-control:list_tasks");
  assert.equal(toolName({ name: "Edit" }), "Edit");
});

test("A long run of tool-only turns folds into a few calls and a count", () => {
  const tools = Array.from({ length: 7 }, (_, i) => turn(String(i + 1), "assistant", "", [{ name: "Bash", input: JSON.stringify({ command: `npm test ${i}` }) }]));
  const blocks = transcriptBlocks(tools);
  assert.equal(blocks.length, TOOLS_SHOWN_PER_RUN + 1);
  assert.deepEqual(blocks.at(-1), { kind: "more", id: "1:more", count: 7 - TOOLS_SHOWN_PER_RUN });
});

test("Only the latest turns that fit the budget are kept, and the rest are counted", () => {
  const blocks = transcriptBlocks([turn("1", "user", "a".repeat(50)), turn("2", "assistant", "b".repeat(50)), turn("3", "user", "c".repeat(50))], 120);
  assert.deepEqual(blocks.map((b) => b.kind), ["earlier", "reply", "prompt"]);
  assert.deepEqual(blocks[0], { kind: "earlier", id: "earlier", count: 1 });
});

test("A single reply longer than the budget is cut, not dropped", () => {
  const [block] = transcriptBlocks([turn("1", "assistant", "x".repeat(500))], 100);
  assert.ok(block?.kind === "reply" && block.markdown.startsWith("x".repeat(100)) && block.markdown.includes("cut here"));
});

test("Control sequences a model wrote are removed, newlines kept", () => {
  const [block] = transcriptBlocks([turn("1", "assistant", "ok\u001b[31m red\u001b]0;title\u0007\nnext")]);
  assert.deepEqual(block, { kind: "reply", id: "1", markdown: "ok red\nnext" });
});

test("A dispatched task's launch turn draws the person's request, then the place for what Mission Control added", () => {
  const composed = "## Repository manifest\n...\n\nfix the flaky retry test\n\n## Task kind contract\n...";
  const blocks = transcriptBlocks([
    turn("1", "user", composed, [], { presentation: { kind: "launch", displayText: "fix the flaky retry test" } }),
    turn("2", "assistant", "On it."),
  ]);
  assert.deepEqual(blocks.map((b) => b.kind), ["prompt", "launch", "reply"]);
  assert.deepEqual(blocks[0], { kind: "prompt", id: "1", author: null, text: "fix the flaky retry test" }, "only the request, credited to the person");
  assert.deepEqual(blocks[1], { kind: "launch", id: "1:launch" });
});

test("A launch with no request of the person's draws the card alone, and an ordinary turn is unchanged", () => {
  const blocks = transcriptBlocks([
    turn("1", "user", "platform contract only", [], { presentation: { kind: "launch", displayText: null } }),
    turn("2", "user", "and now a real message"),
  ]);
  assert.deepEqual(blocks.map((b) => b.kind), ["launch", "prompt"]);
  assert.equal(blocks[1]?.kind === "prompt" && blocks[1].text, "and now a real message");
});
