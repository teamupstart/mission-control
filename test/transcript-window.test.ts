import { test, after } from "node:test";
import assert from "node:assert/strict";
import { appendFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { claudeTranscript } from "../src/server/harness/claude/transcript.ts";
import { codexTranscript } from "../src/server/harness/codex/transcript.ts";
import { geminiTranscript } from "../src/server/harness/gemini/transcript.ts";
import { piTranscript } from "../src/server/harness/pi/transcript.ts";
import { tempDir } from "./temp-root.mjs";

// What is at stake: a reader that asks for "the session's turns" must get the opening ask
// AND the recent context out of a file too big to parse, and must be told when the middle
// went missing - a window that silently drops the goal is one the Foreman then judges a
// session against the last ten minutes of it.
//
// Driven through the harness capability rather than a bare function, because that is how
// every caller reaches it; the byte arithmetic lives in `transcript.ts` and the record
// shape in `harness/claude/`, and this exercises the pair as assembled.
const messages = claudeTranscript.messages!;

const dir = tempDir("mission-window-");
after(() => rmSync(dir, { recursive: true, force: true }));

/** One JSONL transcript record for a user/assistant text turn. */
function turn(role: "user" | "assistant", text: string, i: number): string {
  return JSON.stringify({
    type: role,
    uuid: `${role}-${i}`,
    timestamp: new Date(0).toISOString(),
    message: { role, content: [{ type: "text", text }] },
  });
}

test("a small transcript is returned whole, not truncated", () => {
  const path = join(dir, "small.jsonl");
  writeFileSync(
    path,
    [turn("user", "the goal", 0), turn("assistant", "on it", 1), turn("user", "thanks", 2)].join("\n"),
  );
  const w = messages.window(path);
  assert.equal(w.truncated, false);
  assert.equal(w.headCount, 0, "no split, so every turn is contiguous");
  assert.equal(w.messages.length, 3);
  assert.equal(w.messages[0]?.text, "the goal");
  assert.equal(w.messages.at(-1)?.text, "thanks");
});

test("a split transcript window keeps its opening and tail at the frozen offset", () => {
  const path = join(dir, "big.jsonl");
  const lines: string[] = [turn("user", "THE ORIGINAL GOAL", 0)];
  // Pad past the head+tail byte windows (~512KB) so the middle is elided.
  const filler = "x".repeat(1000);
  for (let i = 1; i <= 900; i++) lines.push(turn("assistant", `${filler} step ${i}`, i));
  lines.push(turn("assistant", "THE FINAL TURN", 901));
  const prefix = lines.join("\n") + "\n";
  writeFileSync(path, prefix);
  appendFileSync(path, turn("assistant", "POST-CAPTURE TURN", 902) + "\n");
  assert.equal(messages.window(path, 12, 48).messages.at(-1)?.text, "POST-CAPTURE TURN");

  const w = messages.window(path, 12, 48, Buffer.byteLength(prefix));
  assert.ok(w.messages.every(message => message.text !== "POST-CAPTURE TURN"));
  assert.equal(w.truncated, true);
  // The opening goal is always present (head window)...
  assert.equal(w.messages[0]?.text, "THE ORIGINAL GOAL");
  // ...and so is the most recent turn (tail window).
  assert.equal(w.messages.at(-1)?.text, "THE FINAL TURN");
  // Bounded: head (<=12) + tail (<=48), nowhere near all 902 turns.
  assert.ok(w.messages.length <= 60, `expected a bounded window, got ${w.messages.length}`);
  // The head/tail boundary is reported, so a reader wanting the genuinely recent turns can
  // slice forward from it instead of back from the end (which would land in the opening).
  assert.equal(w.headCount, 12);
  assert.equal(w.messages[w.headCount - 1]?.text.includes("step"), true);
  assert.ok(w.messages.slice(w.headCount).every((m) => !m.text.includes("THE ORIGINAL GOAL")));
});

test("a missing file yields an empty, non-truncated window", () => {
  const w = messages.window(join(dir, "nope.jsonl"));
  assert.deepEqual(w, { messages: [], truncated: false, headCount: 0 });
});

test("small files under 512 KiB still honor head+tail turn limits across all four harnesses", () => {
  const total = 115;
  const harnesses = [
    {
      name: "claude",
      reader: claudeTranscript.messages!,
      lines: Array.from({ length: total }, (_, i) => turn(i % 2 === 0 ? "user" : "assistant", `turn-${i}`, i)),
    },
    {
      name: "gemini",
      reader: geminiTranscript.messages!,
      lines: Array.from({ length: total }, (_, i) => JSON.stringify({
        step_index: i,
        type: i % 2 === 0 ? "USER_INPUT" : "PLANNER_RESPONSE",
        status: "DONE",
        created_at: new Date(1_700_000_000_000 + i * 1000).toISOString().replace(/\.\d{3}Z$/, "Z"),
        content: i % 2 === 0 ? `<USER_REQUEST>\nturn-${i}\n</USER_REQUEST>` : `turn-${i}`,
      })),
    },
    {
      name: "codex",
      reader: codexTranscript.messages!,
      lines: Array.from({ length: total }, (_, i) => JSON.stringify({
        timestamp: new Date(1_700_000_000_000 + i * 1000).toISOString(),
        type: "event_msg",
        payload: {
          type: i % 2 === 0 ? "user_message" : "agent_message",
          message: `turn-${i}`,
        },
      })),
    },
    {
      name: "pi",
      reader: piTranscript.messages!,
      lines: [
        JSON.stringify({ type: "session", id: "pi-small-window", cwd: "/repo", timestamp: new Date(0).toISOString() }),
        ...Array.from({ length: total }, (_, i) => JSON.stringify({
          type: "message",
          id: `pi-${i}`,
          parentId: i === 0 ? null : `pi-${i - 1}`,
          timestamp: new Date(1_700_000_000_000 + i * 1000).toISOString(),
          message: { role: i % 2 === 0 ? "user" : "assistant", content: [{ type: "text", text: `turn-${i}` }] },
        })),
      ],
    },
  ];

  for (const harness of harnesses) {
    const path = join(dir, `small-many-${harness.name}.jsonl`);
    const body = harness.lines.join("\n") + "\n";
    assert.ok(Buffer.byteLength(body) < 512 * 1024, `${harness.name} fixture must stay under 512 KiB`);
    writeFileSync(path, body);

    const w = harness.reader.window(path, 12, 68);
    assert.equal(w.truncated, true, `${harness.name} must mark elision under 512 KiB`);
    assert.equal(w.headCount, 12, `${harness.name} headCount`);
    assert.equal(w.messages.length, 80, `${harness.name} must bound to 12 + 68 turns`);
    assert.equal(w.messages[0]?.text, "turn-0");
    assert.equal(w.messages[11]?.text, "turn-11");
    assert.equal(w.messages[12]?.text, `turn-${total - 68}`);
    assert.equal(w.messages.at(-1)?.text, `turn-${total - 1}`);

    const tailOnly = harness.reader.window(path, 0, 10);
    assert.equal(tailOnly.truncated, true, `${harness.name} headTurns=0 must mark truncation`);
    assert.equal(tailOnly.headCount, 0, `${harness.name} headTurns=0 must report headCount=0`);
    assert.equal(tailOnly.messages.length, 10);
    assert.equal(tailOnly.messages[0]?.text, `turn-${total - 10}`);
    assert.equal(tailOnly.messages.at(-1)?.text, `turn-${total - 1}`);
  }
});

test("window filter skips tool-only empty turns before counting head and tail on small and large files", () => {
  const nonEmpty = (m: { text: string }) => m.text.trim().length > 0;
  const geminiStep = (stepIndex: number, role: "user" | "assistant", text: string, tool?: string) => JSON.stringify({
    step_index: stepIndex,
    type: role === "user" ? "USER_INPUT" : "PLANNER_RESPONSE",
    status: "DONE",
    created_at: new Date(1_700_000_000_000 + stepIndex * 1000).toISOString().replace(/\.\d{3}Z$/, "Z"),
    content: role === "user" ? `<USER_REQUEST>\n${text}\n</USER_REQUEST>` : text,
    ...(tool ? { tool_calls: [{ name: tool, args: { cmd: JSON.stringify("npm test") } }] } : {}),
  });

  // 1) Small file (<= 512 KiB): 110 raw messages (80 tool-only + 30 prose).
  const smallLines: string[] = [];
  let idx = 0;
  for (let i = 0; i < 30; i++) {
    smallLines.push(geminiStep(idx++, i === 0 ? "user" : "assistant", `prose-${i}`));
    for (let t = 0; t < 3 && idx < 110; t++) {
      smallLines.push(geminiStep(idx++, "assistant", "", "run_command"));
    }
  }
  const smallPath = join(dir, "gemini-tool-heavy-small.jsonl");
  const smallBody = smallLines.join("\n") + "\n";
  assert.ok(Buffer.byteLength(smallBody) < 512 * 1024);
  writeFileSync(smallPath, smallBody);

  const unfiltered = geminiTranscript.messages!.window(smallPath, 12, 68);
  assert.equal(unfiltered.messages.length, 80);
  assert.equal(unfiltered.truncated, true);

  const filtered = geminiTranscript.messages!.window(smallPath, 12, 68, undefined, { filter: nonEmpty });
  assert.equal(filtered.truncated, false, "all 30 substantive turns fit in 12+68");
  assert.equal(filtered.headCount, 0);
  assert.equal(filtered.messages.length, 30);
  assert.equal(filtered.messages[0]?.text, "prose-0");
  assert.equal(filtered.messages.at(-1)?.text, "prose-29");

  // 2) Large file (> 512 KiB): 100 prose turns interleaved with bulky tool-only steps.
  const largeLines: string[] = [];
  const bulky = "z".repeat(4000);
  let step = 0;
  for (let i = 0; i < 100; i++) {
    largeLines.push(geminiStep(step++, i === 0 ? "user" : "assistant", `large-prose-${i}`));
    for (let t = 0; t < 2; t++) {
      largeLines.push(JSON.stringify({
        step_index: step++,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        created_at: new Date(1_700_000_000_000 + step * 1000).toISOString().replace(/\.\d{3}Z$/, "Z"),
        content: "",
        tool_calls: [{ name: "run_command", args: { output: JSON.stringify(bulky) } }],
      }));
    }
  }
  const largePath = join(dir, "gemini-tool-heavy-large.jsonl");
  const largeBody = largeLines.join("\n") + "\n";
  assert.ok(Buffer.byteLength(largeBody) > 512 * 1024, "large fixture must exceed 512 KiB");
  writeFileSync(largePath, largeBody);

  const filteredLarge = geminiTranscript.messages!.window(largePath, 12, 68, undefined, { filter: nonEmpty });
  assert.equal(filteredLarge.truncated, true);
  assert.equal(filteredLarge.headCount, 12);
  assert.equal(filteredLarge.messages.length, 80, "retains 12 head + 68 tail substantive turns, not blank tool stubs");
  assert.ok(filteredLarge.messages.every((m) => m.text.trim().length > 0));
  assert.equal(filteredLarge.messages[0]?.text, "large-prose-0");
  assert.equal(filteredLarge.messages[11]?.text, "large-prose-11");
  assert.equal(filteredLarge.messages[12]?.text, "large-prose-32");
  assert.equal(filteredLarge.messages.at(-1)?.text, "large-prose-99");
});

test("window enforces exact 79/80/81 turn boundaries and zero-tail requests on both sides of 512 KiB", () => {
  const dir = tempDir("window-exact-bounds-");
  const makeLine = (index: number, pad = "") => JSON.stringify({
    step_index: index,
    type: index === 0 ? "USER_INPUT" : "PLANNER_RESPONSE",
    status: "DONE",
    created_at: new Date(1_700_000_000_000 + index * 1000).toISOString().replace(/\.\d{3}Z$/, "Z"),
    content: index === 0 ? `<USER_REQUEST>\nturn-${index}${pad}\n</USER_REQUEST>` : `turn-${index}${pad}`,
  });

  // Table-driven exact boundary checks around 12 + 68 = 80 turns.
  for (const total of [79, 80, 81]) {
    const path = join(dir, `exact-${total}.jsonl`);
    const body = Array.from({ length: total }, (_, i) => makeLine(i)).join("\n") + "\n";
    assert.ok(Buffer.byteLength(body) < 512 * 1024);
    writeFileSync(path, body);

    const win = geminiTranscript.messages!.window(path, 12, 68);
    if (total <= 80) {
      assert.equal(win.truncated, false, `${total} turns must not report truncation`);
      assert.equal(win.headCount, 0, `${total} turns must report headCount=0`);
      assert.deepEqual(
        win.messages.map((m) => m.id),
        Array.from({ length: total }, (_, i) => `step-${i}`),
        `${total} turns must retain every turn in order`,
      );
    } else {
      assert.equal(win.truncated, true, "81 turns must report truncation");
      assert.equal(win.headCount, 12, "81 turns must report headCount=12");
      assert.deepEqual(
        win.messages.map((m) => m.id),
        [
          ...Array.from({ length: 12 }, (_, i) => `step-${i}`),
          ...Array.from({ length: 68 }, (_, i) => `step-${13 + i}`),
        ],
        "81 turns must elide only step-12 and retain step-0..11 plus step-13..80",
      );
    }
  }

  // Zero-tail request (12 opening, 0 tail) on both <=512 KiB and >512 KiB over-budget files.
  const smallZeroTailPath = join(dir, "zero-tail-small.jsonl");
  const smallZeroTailBody = Array.from({ length: 30 }, (_, i) => makeLine(i)).join("\n") + "\n";
  assert.ok(Buffer.byteLength(smallZeroTailBody) < 512 * 1024);
  writeFileSync(smallZeroTailPath, smallZeroTailBody);

  const smallZeroTail = geminiTranscript.messages!.window(smallZeroTailPath, 12, 0);
  assert.equal(smallZeroTail.truncated, true);
  assert.equal(smallZeroTail.headCount, 12);
  assert.deepEqual(
    smallZeroTail.messages.map((m) => m.id),
    Array.from({ length: 12 }, (_, i) => `step-${i}`),
    "<=512 KiB zero-tail request must keep only the 12 opening turns",
  );

  const largeZeroTailPath = join(dir, "zero-tail-large.jsonl");
  const largePad = " " + "q".repeat(16 * 1024);
  const largeZeroTailBody = Array.from({ length: 45 }, (_, i) => makeLine(i, largePad)).join("\n") + "\n";
  assert.ok(Buffer.byteLength(largeZeroTailBody) > 512 * 1024);
  writeFileSync(largeZeroTailPath, largeZeroTailBody);

  const largeZeroTail = geminiTranscript.messages!.window(largeZeroTailPath, 12, 0);
  assert.equal(largeZeroTail.truncated, true);
  assert.equal(largeZeroTail.headCount, 12);
  assert.deepEqual(
    largeZeroTail.messages.map((m) => m.id),
    Array.from({ length: 12 }, (_, i) => `step-${i}`),
    ">512 KiB zero-tail request must keep only the 12 opening turns",
  );
});
