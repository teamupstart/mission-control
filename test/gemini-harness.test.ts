import { test, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { tempDir } from "./temp-root.mjs";
import {
  GEMINI_HOOK_EVENTS,
  geminiHooks,
} from "../src/server/harness/gemini/hooks.ts";
import {
  buildGeminiHooksConfig,
  prepareGeminiLaunch,
} from "../src/server/harness/gemini/launch.ts";
import { geminiDetect } from "../src/server/harness/gemini/detect.ts";
import { discoverGeminiModels } from "../src/server/harness/gemini/model-catalog.ts";
import {
  computeGeminiSessionActivity,
  geminiPassiveRead,
  geminiProjectHash,
  geminiTranscript,
  parseGeminiMessages,
} from "../src/server/harness/gemini/transcript.ts";
import { resolveOwnedRuntime } from "../src/shared/owned-runtime.mjs";
import {
  HARNESSES,
  geminiResumeModeArgs,
} from "../src/server/harness/index.ts";
import {
  capabilitiesFor,
  harnessUnavailableWhy,
  pickableAgentTypes,
  portableEffortLevels,
  visibleAgentTypes,
} from "../src/shared/harness-capabilities.ts";
import { GEMINI_INTEGRATION_FLAG_ID } from "../src/shared/feature-flag-registry.ts";
import { MODEL_CATALOG } from "../src/shared/model.ts";
import { estimateGeminiApiUsage } from "../src/server/harness/gemini/pricing.ts";

const root = tempDir("mission-gemini-harness-");
const fixturesDir = fileURLToPath(new URL("./fixtures/gemini", import.meta.url));
const hookBridgeSource = fileURLToPath(new URL("../hooks/gemini-hook.mjs", import.meta.url));

after(() => {
  rmSync(root, { recursive: true, force: true });
});

test("Gemini transcript locates by project hash, .project_root slug, and conversation id", () => {
  const prevGeminiHome = process.env.GEMINI_CLI_HOME;
  const fakeHome = join(root, "locate-home");
  const cwdHash = join(root, "repo-hash");
  const cwdSlug = join(root, "repo-slug");
  mkdirSync(cwdHash, { recursive: true });
  mkdirSync(cwdSlug, { recursive: true });
  process.env.GEMINI_CLI_HOME = fakeHome;
  try {
    // 1. SHA-256 project hash directory
    const hashChats = join(fakeHome, ".gemini", "tmp", geminiProjectHash(cwdHash), "chats");
    mkdirSync(hashChats, { recursive: true });
    const hashFile = join(hashChats, "session-2026-12-07T01-00-gem001.jsonl");
    copyFileSync(join(fixturesDir, "session-transcript.jsonl"), hashFile);

    const locatedByHash = geminiTranscript.locate({
      id: "sess-hash",
      agent: "gemini",
      cwd: cwdHash,
      agentSessionId: "gem-sess-1001",
      transcriptPath: null,
      startedAt: 0,
    });
    assert.equal(locatedByHash, hashFile);

    // 2. `.project_root` slug directory
    const slugDir = join(fakeHome, ".gemini", "tmp", "my-slug-project");
    const slugChats = join(slugDir, "chats");
    mkdirSync(slugChats, { recursive: true });
    writeFileSync(join(slugDir, ".project_root"), `${cwdSlug}\n`);
    const slugFile = join(slugChats, "session-2026-12-07T02-00-legacy.json");
    copyFileSync(join(fixturesDir, "session-transcript-legacy.json"), slugFile);

    const locatedBySlug = geminiTranscript.locate({
      id: "sess-slug",
      agent: "gemini",
      cwd: cwdSlug,
      agentSessionId: "gem-legacy-2002",
      transcriptPath: null,
      startedAt: 0,
    });
    assert.equal(locatedBySlug, slugFile);

    // 3. Direct lookup by conversation id (scans tmp/*/chats)
    assert.equal(
      geminiTranscript.locateByConversation?.({
        id: "sess-conv-1",
        agent: "gemini",
        cwd: cwdHash,
        agentSessionId: "gem-sess-1001",
        transcriptPath: null,
        startedAt: 0,
      }),
      hashFile,
    );
    assert.equal(
      geminiTranscript.locateByConversation?.({
        id: "sess-conv-2",
        agent: "gemini",
        cwd: cwdSlug,
        agentSessionId: "gem-legacy-2002",
        transcriptPath: null,
        startedAt: 0,
      }),
      slugFile,
    );
    assert.equal(
      geminiTranscript.locateByConversation?.({
        id: "sess-conv-3",
        agent: "gemini",
        cwd: cwdHash,
        agentSessionId: "nonexistent-id",
        transcriptPath: null,
        startedAt: 0,
      }),
      null,
    );

    // 4. Explicit transcriptPath takes precedence when present
    assert.equal(
      geminiTranscript.locate({
        id: "sess-explicit",
        agent: "gemini",
        cwd: "/does/not/exist",
        agentSessionId: null,
        transcriptPath: hashFile,
        startedAt: 0,
      }),
      hashFile,
    );

    // 5. Concurrent sessions in the same cwd with no agentSessionId never cross-bind or cache
    const concurrentA = geminiTranscript.locate({
      id: "sess-concurrent-a",
      agent: "gemini",
      cwd: cwdHash,
      agentSessionId: null,
      transcriptPath: null,
      startedAt: Date.now(),
    });
    const concurrentB = geminiTranscript.locate({
      id: "sess-concurrent-b",
      agent: "gemini",
      cwd: cwdHash,
      agentSessionId: null,
      transcriptPath: null,
      startedAt: Date.now(),
    });
    assert.equal(concurrentA, null, "must not guess a transcript from cwd and recency alone");
    assert.equal(concurrentB, null, "second concurrent session must not cross-bind either");

    // Once a native session id arrives, the session binds cleanly to its own file.
    const secondFile = join(hashChats, "session-2026-12-07T03-00-gem002.jsonl");
    writeFileSync(
      secondFile,
      JSON.stringify({ kind: "session_metadata", sessionId: "gem-sess-2002" }) + "\n",
      "utf8",
    );
    assert.equal(
      geminiTranscript.locate({
        id: "sess-concurrent-a",
        agent: "gemini",
        cwd: cwdHash,
        agentSessionId: "gem-sess-1001",
        transcriptPath: null,
        startedAt: Date.now(),
      }),
      hashFile,
    );
    assert.equal(
      geminiTranscript.locate({
        id: "sess-concurrent-b",
        agent: "gemini",
        cwd: cwdHash,
        agentSessionId: "gem-sess-2002",
        transcriptPath: null,
        startedAt: Date.now(),
      }),
      secondFile,
    );

    // 6. Cache retention prunes unreferenced keys without throwing
    geminiTranscript.retain?.(new Set(["sess-hash"]));
  } finally {
    if (prevGeminiHome === undefined) delete process.env.GEMINI_CLI_HOME;
    else process.env.GEMINI_CLI_HOME = prevGeminiHome;
  }
});

test("Gemini JSONL transcript reads messages, tool calls, paging windows, appended turns, and passive 1M context", () => {
  const file = join(root, "paging-session.jsonl");
  copyFileSync(join(fixturesDir, "session-transcript.jsonl"), file);

  const reader = geminiTranscript.messages!;
  const initial = reader.initial(file);
  assert.equal(initial.atStart, true);
  assert.equal(initial.messages.length, 5, "fixture carries 2 user + 3 gemini turns");
  assert.equal(initial.messages[0]?.role, "user");
  assert.match(initial.messages[0]?.text ?? "", /health\.ts/i);

  const withTool = initial.messages.find((m) => m.tools.length > 0);
  assert.ok(withTool, "tool call message parsed");
  assert.equal(withTool.tools[0]?.name, "read_file");

  const smallWindow = reader.window(file, 1, 1);
  assert.equal(smallWindow.messages.length, 5, "small file fits in head+tail byte budget");
  assert.deepEqual(
    initial.messages.map((m) => m.id),
    ["u-1", "g-1", "g-2", "u-2", "g-3"],
  );

  // Split at an exact mid-file line boundary (just before `u-2`) and assert non-overlapping
  // forward/backward pages and exact cursor boundaries.
  const rawContent = readFileSync(file, "utf8");
  const splitByte = Buffer.byteLength(rawContent.slice(0, rawContent.indexOf('{"type":"user","id":"u-2"')), "utf8");
  const beforeMid = reader.before(file, splitByte, 10);
  assert.equal(beforeMid.start, 0);
  assert.equal(beforeMid.end, splitByte);
  assert.equal(beforeMid.atStart, true);
  assert.deepEqual(beforeMid.messages.map((m) => m.id), ["u-1", "g-1", "g-2"]);

  const afterMid = reader.after(file, splitByte, 10);
  assert.equal(afterMid.start, splitByte);
  assert.equal(afterMid.end, reader.size(file));
  assert.equal(afterMid.atEnd, true);
  assert.deepEqual(afterMid.messages.map((m) => m.id), ["u-2", "g-3"]);

  // Multi-page >512KB JSONL transcript exercises true multi-page cursor progression in both directions.
  const largeFile = join(root, "large-paging-session.jsonl");
  const pad = "x".repeat(40_000);
  const largeLines: string[] = [
    JSON.stringify({ kind: "session_metadata", sessionId: "gem-large-page" }),
  ];
  const expectedIds: string[] = [];
  for (let i = 0; i < 18; i += 1) {
    const id = `large-${i}`;
    expectedIds.push(id);
    largeLines.push(
      JSON.stringify({
        type: i % 2 === 0 ? "user" : "gemini",
        id,
        timestamp: new Date(Date.UTC(2026, 11, 7, 3, 0, i)).toISOString(),
        content: `turn-${i}:${pad}`,
      }),
    );
  }
  writeFileSync(largeFile, largeLines.join("\n") + "\n", "utf8");

  const page1 = reader.after(largeFile, 0, 2);
  assert.equal(page1.atEnd, false, "large file must paginate across >512KB boundary");
  assert.equal(page1.start, 0);
  assert.ok(page1.end > 0);
  const page2 = reader.after(largeFile, page1.end, 2);
  assert.equal(page2.start, page1.end, "second page starts exactly where first page ended");
  assert.ok(page2.end > page1.end);
  const page1Ids = new Set(page1.messages.map((m) => m.id));
  for (const msg of page2.messages) {
    assert.equal(page1Ids.has(msg.id), false, `duplicate message ${msg.id} across forward pages`);
  }
  const allForwardIds = [...page1.messages, ...page2.messages].map((m) => m.id);
  let cursor = page2.end;
  let atEnd = page2.atEnd;
  while (!atEnd) {
    const next = reader.after(largeFile, cursor, 2);
    assert.equal(next.start, cursor);
    assert.ok(next.end > cursor);
    allForwardIds.push(...next.messages.map((m) => m.id));
    cursor = next.end;
    atEnd = next.atEnd;
  }
  assert.deepEqual(allForwardIds, expectedIds, "chained forward pages must cover every record once");

  const back1 = reader.before(largeFile, cursor, 2);
  assert.equal(back1.end, cursor);
  assert.equal(back1.atStart, false);
  const back2 = reader.before(largeFile, back1.start, 2);
  assert.equal(back2.end, back1.start);
  const back1Ids = new Set(back1.messages.map((m) => m.id));
  for (const msg of back2.messages) {
    assert.equal(back1Ids.has(msg.id), false, `duplicate message ${msg.id} across backward pages`);
  }
  const allBackwardIds = [...back2.messages, ...back1.messages].map((m) => m.id);
  let backCursor = back2.start;
  let atStart = back2.atStart;
  while (!atStart) {
    const prev = reader.before(largeFile, backCursor, 2);
    assert.equal(prev.end, backCursor);
    assert.ok(prev.start < backCursor);
    allBackwardIds.unshift(...prev.messages.map((m) => m.id));
    backCursor = prev.start;
    atStart = prev.atStart;
  }
  assert.deepEqual(allBackwardIds, expectedIds, "chained backward pages must cover every record once");

  const sizeBefore = reader.size(file)!;
  assert.ok(sizeBefore > 0);
  assert.equal(reader.since(file, sizeBefore).messages.length, 0);

  // Append a new user + gemini reply and verify incremental `since` / `appended` / `replyEvidenceAfter`
  const appendedUser = JSON.stringify({
    id: "msg-5",
    timestamp: "2026-12-07T02:10:00.000Z",
    type: "user",
    content: "Now summarize the findings.",
  });
  const appendedReply = JSON.stringify({
    id: "msg-6",
    timestamp: "2026-12-07T02:10:05.000Z",
    type: "gemini",
    model: "gemini-3.1-pro-preview",
    content: "All checks are green.",
    tokens: { input: 209_715, output: 120, cached: 50_000, thoughts: 40, total: 209_875 },
  });
  appendFileSync(file, `\n${appendedUser}\n${appendedReply}\n`);

  const delta = reader.since(file, sizeBefore);
  assert.equal(delta.messages.length, 2);
  assert.equal(delta.messages[1]?.text, "All checks are green.");

  const appended = reader.appended(file, sizeBefore);
  assert.equal(appended.messages.length, 2);
  assert.ok(appended.pos > sizeBefore);

  const evidence = reader.replyEvidenceAfter?.(file, sizeBefore, 20);
  assert.ok(evidence);
  const assistantRecord = evidence.records.find(
    (rec) => rec.kind === "message" && rec.role === "assistant",
  );
  assert.ok(assistantRecord && assistantRecord.kind === "message");
  assert.equal(assistantRecord.text, "All checks are green.");
  assert.equal(assistantRecord.final, true);

  // Passive read extracts 1M window, modelId, ~20% context, and idle activity
  const passive = geminiPassiveRead(file);
  assert.ok(passive?.meta);
  assert.equal(passive.meta.modelId, "gemini-3.1-pro-preview");
  assert.equal(passive.meta.contextWindow, 1_048_576);
  assert.equal(passive.meta.contextTokens, 209_715);
  assert.equal(passive.meta.contextPct, 20);
  assert.equal(passive.activity?.state, "idle");
});

test("Gemini legacy .json transcript reads messages, passive metadata, and incremental deltas without replay", () => {
  const legacyFile = join(root, "legacy-growth.json");
  copyFileSync(join(fixturesDir, "session-transcript-legacy.json"), legacyFile);
  const reader = geminiTranscript.messages!;
  const win = reader.window(legacyFile, 2, 12);
  assert.equal(win.messages.length, 2);
  assert.equal(win.messages[0]?.role, "user");
  assert.equal(win.messages[1]?.role, "assistant");
  assert.match(win.messages[1]?.text ?? "", /Node\.js >=24/);

  const init = reader.initial(legacyFile);
  assert.equal(init.messages.length, 2);
  assert.equal(init.atStart, true);
  const oldSize = reader.size(legacyFile)!;
  assert.equal(init.pos, oldSize);
  assert.equal(reader.since(legacyFile, oldSize).messages.length, 0);
  assert.equal(reader.appended(legacyFile, oldSize).messages.length, 0);

  // Grow the legacy JSON snapshot from [u1, g1] to [u1, g1, u2] and verify continuation
  // yields only the newly appended message without replaying earlier turns.
  const parsed = JSON.parse(readFileSync(legacyFile, "utf8")) as {
    lastUpdated: string;
    messages: Array<Record<string, unknown>>;
  };
  parsed.lastUpdated = "2026-12-07T09:01:00.000Z";
  parsed.messages.push({
    id: "leg-u-2",
    timestamp: "2026-12-07T09:01:00.000Z",
    type: "user",
    content: "Now check tsconfig.json too.",
  });
  writeFileSync(legacyFile, JSON.stringify(parsed, null, 2) + "\n", "utf8");

  const deltaSince = reader.since(legacyFile, oldSize);
  assert.deepEqual(
    deltaSince.messages.map((m) => m.id),
    ["leg-u-2"],
    "since(oldSize) must return only newly added messages",
  );
  const deltaAppended = reader.appended(legacyFile, oldSize);
  assert.deepEqual(
    deltaAppended.messages.map((m) => m.id),
    ["leg-u-2"],
    "appended(oldSize) must return only newly added messages",
  );
  assert.equal(deltaAppended.pos, reader.size(legacyFile));

  const deltaAfter = reader.after(legacyFile, oldSize, 20);
  assert.deepEqual(
    deltaAfter.messages.map((m) => m.id),
    ["leg-u-2"],
    "after(oldSize) must return only newly added messages",
  );

  // Whole-document read at cursor 0 still returns all 3 messages.
  assert.deepEqual(
    reader.since(legacyFile, 0).messages.map((m) => m.id),
    ["leg-u-1", "leg-g-1", "leg-u-2"],
  );

  // Cold caller using raw statSync size without prior watermark still uses byte spans without replay.
  const coldFile = join(root, "legacy-cold.json");
  copyFileSync(join(fixturesDir, "session-transcript-legacy.json"), coldFile);
  const rawOldSize = statSync(coldFile).size;
  const coldDoc = JSON.parse(readFileSync(coldFile, "utf8")) as {
    lastUpdated: string;
    messages: Array<Record<string, unknown>>;
  };
  coldDoc.messages.push({
    id: "cold-u-2",
    timestamp: "2026-12-07T09:02:00.000Z",
    type: "user",
    content: "Cold follow-up prompt.",
  });
  writeFileSync(coldFile, JSON.stringify(coldDoc, null, 2) + "\n", "utf8");
  assert.deepEqual(
    reader.since(coldFile, rawOldSize).messages.map((m) => m.id),
    ["cold-u-2"],
    "cold byte-span continuation must not replay earlier messages",
  );

  const passive = geminiPassiveRead(join(fixturesDir, "session-transcript-legacy.json"));
  assert.equal(passive?.meta?.modelId, "gemini-2.5-flash");
  assert.equal(passive?.meta?.contextWindow, 1_048_576);
  assert.equal(passive?.activity?.state, "idle");
});

test("Gemini legacy .json after() honors wantTurns pagination and falls back safely on compaction/rewrite", () => {
  const reader = geminiTranscript.messages!;
  const pagedFile = join(root, "legacy-paged.json");
  const makeMsg = (index: number, id = `p-${index}`) => ({
    id,
    timestamp: new Date(Date.UTC(2026, 11, 7, 11, 0, index)).toISOString(),
    type: index % 2 === 0 ? "user" : "gemini",
    content: `Legacy turn ${index} content`,
  });

  writeFileSync(
    pagedFile,
    JSON.stringify(
      {
        sessionId: "gem-legacy-paged",
        messages: [makeMsg(0), makeMsg(1), makeMsg(2), makeMsg(3), makeMsg(4)],
      },
      null,
      2,
    ) + "\n",
    "utf8",
  );
  const fullSize = reader.size(pagedFile)!;

  // Paginate 5 turns in pages of 2: atEnd must be false until the final page and cursors must chain.
  const page1 = reader.after(pagedFile, 0, 2);
  assert.equal(page1.start, 0);
  assert.equal(page1.atEnd, false);
  assert.ok(page1.end > 0 && page1.end < fullSize);
  assert.deepEqual(page1.messages.map((m) => m.id), ["p-0", "p-1"]);

  const page2 = reader.after(pagedFile, page1.end, 2);
  assert.equal(page2.start, page1.end);
  assert.equal(page2.atEnd, false);
  assert.ok(page2.end > page1.end && page2.end < fullSize);
  assert.deepEqual(page2.messages.map((m) => m.id), ["p-2", "p-3"]);

  const page3 = reader.after(pagedFile, page2.end, 2);
  assert.equal(page3.start, page2.end);
  assert.equal(page3.end, fullSize);
  assert.equal(page3.atEnd, true);
  assert.deepEqual(page3.messages.map((m) => m.id), ["p-4"]);

  // Compaction drops earlier messages while keeping the last observed id (`p-4`) and adds new turns
  // growing past fullSize: continuation resumes right after `p-4` without skipping `p-5`.
  writeFileSync(
    pagedFile,
    JSON.stringify(
      {
        sessionId: "gem-legacy-paged",
        messages: [
          makeMsg(4, "p-4"),
          { ...makeMsg(5, "p-5"), content: "Post-compaction user prompt " + "a".repeat(240) },
          { ...makeMsg(6, "p-6"), content: "Post-compaction assistant reply " + "b".repeat(240) },
          { ...makeMsg(7, "p-7"), content: "Another post-compaction turn " + "c".repeat(240) },
        ],
      },
      null,
      2,
    ) + "\n",
    "utf8",
  );
  assert.ok(statSync(pagedFile).size > fullSize);
  assert.deepEqual(
    reader.since(pagedFile, fullSize).messages.map((m) => m.id),
    ["p-5", "p-6", "p-7"],
    "compaction with preserved tail ID must resume without skipping new records",
  );

  // Full rewrite replaces every earlier message (no preserved ID) and grows past the prior watermark:
  // continuation must fall back safely without skipping the newly rewritten records.
  const beforeRewriteSize = reader.size(pagedFile)!;
  writeFileSync(
    pagedFile,
    JSON.stringify(
      {
        sessionId: "gem-legacy-paged",
        messages: [
          { ...makeMsg(0, "rw-0"), content: "Compacted summary " + "d".repeat(350) },
          { ...makeMsg(1, "rw-1"), content: "Fresh reply after rewrite " + "e".repeat(350) },
          { ...makeMsg(2, "rw-2"), content: "Follow-up after rewrite " + "f".repeat(350) },
        ],
      },
      null,
      2,
    ) + "\n",
    "utf8",
  );
  assert.ok(statSync(pagedFile).size > beforeRewriteSize);
  const rewrittenIds: string[] = [];
  let cursor = beforeRewriteSize;
  let atEnd = false;
  while (!atEnd) {
    const page = reader.after(pagedFile, cursor, 2);
    assert.ok(page.end > cursor || page.atEnd, "rewrite fallback pagination must advance monotonically");
    rewrittenIds.push(...page.messages.map((m) => m.id));
    cursor = page.end;
    atEnd = page.atEnd;
  }
  assert.deepEqual(
    rewrittenIds,
    ["rw-0", "rw-1", "rw-2"],
    "full rewrite fallback must never skip records and must paginate to completion",
  );

  // Compaction that shrinks the file reports reset on since().
  const largeSize = reader.size(pagedFile)!;
  writeFileSync(
    pagedFile,
    JSON.stringify({ sessionId: "gem-legacy-paged", messages: [makeMsg(0, "shrunk-0")] }) + "\n",
    "utf8",
  );
  assert.ok(statSync(pagedFile).size < largeSize);
  const shrunk = reader.since(pagedFile, largeSize);
  assert.equal(shrunk.reset, true);
  assert.deepEqual(shrunk.messages, []);
});

test("computeGeminiSessionActivity keeps tool-call records working and reports text-only replies idle", () => {
  // Narration + completed tool call is still awaiting the model's final text answer.
  const withCompletedTool = computeGeminiSessionActivity([
    {
      id: "u-1",
      type: "user",
      timestamp: "2026-12-07T10:00:00.000Z",
      content: "Check health.ts",
    },
    {
      id: "g-1",
      type: "gemini",
      timestamp: "2026-12-07T10:00:02.000Z",
      content: "Let me read health.ts first.",
      toolCalls: [{ id: "tc-1", name: "read_file", status: "success" }],
    },
  ]);
  assert.equal(withCompletedTool?.state, "working");

  // Pending tool call stays working.
  const withPendingTool = computeGeminiSessionActivity([
    {
      id: "g-1",
      type: "gemini",
      timestamp: "2026-12-07T10:00:03.000Z",
      content: "",
      toolCalls: [{ id: "tc-1", name: "run_shell_command", status: "executing" }],
    },
  ]);
  assert.equal(withPendingTool?.state, "working");

  // Subsequent text-only Gemini record without tool calls transitions to idle.
  const finalReply = computeGeminiSessionActivity([
    {
      id: "g-1",
      type: "gemini",
      timestamp: "2026-12-07T10:00:02.000Z",
      content: "Reading health.ts...",
      toolCalls: [{ id: "tc-1", name: "read_file", status: "success" }],
    },
    {
      id: "g-2",
      type: "gemini",
      timestamp: "2026-12-07T10:00:05.000Z",
      content: "health.ts exports healthStatus.",
    },
  ]);
  assert.equal(finalReply?.state, "idle");

  // Cancelled/aborted turn reports idle even if tool calls were attached.
  const aborted = computeGeminiSessionActivity([
    {
      id: "g-3",
      type: "gemini",
      timestamp: "2026-12-07T10:00:06.000Z",
      content: "Partial text",
      status: "cancelled",
      toolCalls: [{ id: "tc-2", name: "read_file", status: "pending" }],
    },
  ]);
  assert.equal(aborted?.state, "idle");

  // Standalone error record with a valid timestamp closes a prior tool-bearing turn as idle.
  const errorTs = Date.parse("2026-12-07T10:00:08.000Z");
  const afterError = computeGeminiSessionActivity([
    {
      id: "g-4",
      type: "gemini",
      timestamp: "2026-12-07T10:00:07.000Z",
      content: "Running tool...",
      toolCalls: [{ id: "tc-3", name: "run_shell_command", status: "executing" }],
    },
    {
      id: "err-1",
      type: "error",
      timestamp: "2026-12-07T10:00:08.000Z",
      content: "API error: request timed out",
    },
  ]);
  assert.deepEqual(afterError, { state: "idle", lastActivity: errorTs });

  // Standalone error record without a valid timestamp is ignored during reverse scan.
  const invalidError = computeGeminiSessionActivity([
    {
      id: "g-5",
      type: "gemini",
      timestamp: "2026-12-07T10:00:09.000Z",
      content: "Running tool...",
      toolCalls: [{ id: "tc-4", name: "read_file", status: "executing" }],
    },
    {
      id: "err-no-ts",
      type: "error",
      content: "Transient warning without timestamp",
    },
  ]);
  assert.equal(invalidError?.state, "working");
});

test("parseGeminiMessages handles error/info system records cleanly", () => {
  const errMsgs = parseGeminiMessages([
    {
      id: "m-err",
      timestamp: "2026-12-07T02:11:00.000Z",
      type: "error",
      content: "Rate limit exceeded",
    },
  ]);
  assert.equal(errMsgs.length, 1);
  assert.equal(errMsgs[0]?.role, "assistant");
  assert.match(errMsgs[0]?.text ?? "", /Rate limit exceeded/);
});

test("Gemini hooks model every declared event, work cycles, prompts, and Notification", () => {
  assert.equal(geminiHooks.scope, "launch");
  assert.equal(HARNESSES.gemini.hooks, geminiHooks);

  const FALLBACK = JSON.stringify({ state: "working", activity: null });
  const filled = {
    prompt: "Implement phase 1",
    toolName: "run_shell_command",
    message: "Approve shell command",
    source: "startup",
    reason: "exit",
  };
  for (const event of GEMINI_HOOK_EVENTS) {
    const reading = geminiHooks.toState({ agent: "gemini", event, env: {}, ...filled } as never);
    assert.notEqual(JSON.stringify(reading), FALLBACK, `${event} fell through toState`);
  }

  assert.equal(
    geminiHooks.toState({ agent: "gemini", event: "Notification", message: "Approve?", env: {} } as never).state,
    "awaiting_input",
  );
  assert.equal(
    geminiHooks.toState({ agent: "gemini", event: "SessionEnd", reason: "exit", env: {} } as never).state,
    "exited",
  );
  assert.equal(
    geminiHooks.toState({ agent: "gemini", event: "AfterAgent", env: {} } as never).state,
    "idle",
  );
  assert.equal(
    geminiHooks.workCycleSignal({ agent: "gemini", event: "BeforeAgent", env: {} } as never),
    "work_started",
  );
  assert.equal(
    geminiHooks.workCycleSignal({ agent: "gemini", event: "AfterAgent", env: {} } as never),
    "turn_completed",
  );
  assert.equal(
    geminiHooks.promptText?.({ agent: "gemini", event: "BeforeAgent", prompt: "  Run tests  ", env: {} } as never),
    "Run tests",
  );
  assert.equal(
    geminiHooks.submittedPromptText?.({ agent: "gemini", event: "BeforeAgent", prompt: "  Run tests  ", env: {} } as never),
    "Run tests",
  );
});

test("prepareGeminiLaunch writes launch-scoped system defaults and preserves existing defaults without touching ~/.gemini", () => {
  const stateHome = join(root, "launch-state");
  const priorDefaults = join(root, "existing-defaults.json");
  writeFileSync(
    priorDefaults,
    JSON.stringify({
      theme: "dark",
      hooks: { BeforeTool: [{ matcher: "custom", hooks: [] }] },
    }),
  );

  const prevHookEnv = process.env.MISSION_GEMINI_HOOK;
  process.env.MISSION_GEMINI_HOOK = hookBridgeSource;
  try {
    const prep = prepareGeminiLaunch(stateHome, {
      GEMINI_CLI_SYSTEM_DEFAULTS_PATH: priorDefaults,
    });
    assert.equal(prep.instrumented, true);
    assert.deepEqual(prep.args, []);
    const defaultsFile = prep.env.GEMINI_CLI_SYSTEM_DEFAULTS_PATH;
    assert.ok(defaultsFile && existsSync(defaultsFile));
    assert.ok(defaultsFile.startsWith(stateHome), "defaults file lives in disposable stateHome");

    const parsed = JSON.parse(readFileSync(defaultsFile, "utf8")) as {
      theme?: string;
      hooks: Record<string, Array<{ matcher: string; hooks: Array<{ type: string; command: string }> }>>;
    };
    assert.equal(parsed.theme, "dark", "existing defaults preserved");
    assert.equal(parsed.hooks.BeforeTool?.length, 2, "existing BeforeTool hook preserved alongside Mission Control hook");
    for (const event of GEMINI_HOOK_EVENTS) {
      const entries = parsed.hooks[event];
      assert.ok(Array.isArray(entries) && entries.length >= 1, `missing hook entry for ${event}`);
      const mcEntry = entries.at(-1)!;
      assert.equal(mcEntry.hooks[0]?.type, "command");
      assert.ok(mcEntry.hooks[0]?.command.includes(event));
    }

    const electronRuntime = resolveOwnedRuntime({
      executable: "/Applications/Mission Control.app/Contents/MacOS/Mission Control",
      kind: "electron",
    });
    const builtElectron = buildGeminiHooksConfig("/path/with \"quote\"/gemini-hook.mjs", electronRuntime);
    assert.match(
      builtElectron.AfterAgent![0]!.hooks[0]!.command,
      /^ELECTRON_RUN_AS_NODE="1" "\/Applications\/Mission Control\.app\/Contents\/MacOS\/Mission Control" "\/path\/with \\"quote\\"\/gemini-hook\.mjs" "AfterAgent"$/,
    );

    const nodeRuntime = resolveOwnedRuntime({
      executable: "/usr/local/bin/node",
      kind: "node",
    });
    const builtNode = buildGeminiHooksConfig("/opt/mission/gemini-hook.mjs", nodeRuntime);
    assert.equal(
      builtNode.BeforeAgent![0]!.hooks[0]!.command,
      '"/usr/local/bin/node" "/opt/mission/gemini-hook.mjs" "BeforeAgent"',
    );
    assert.doesNotMatch(builtNode.BeforeAgent![0]!.hooks[0]!.command, /ELECTRON_RUN_AS_NODE/);
  } finally {
    if (prevHookEnv === undefined) delete process.env.MISSION_GEMINI_HOOK;
    else process.env.MISSION_GEMINI_HOOK = prevHookEnv;
  }
});

test("hooks/gemini-hook.mjs always writes valid JSON {} to stdout for every fixture payload", () => {
  const payloads = JSON.parse(readFileSync(join(fixturesDir, "hook-payloads.json"), "utf8")) as Record<
    string,
    Record<string, unknown>
  >;
  for (const [event, payload] of Object.entries(payloads)) {
    const res = spawnSync(process.execPath, [hookBridgeSource, event], {
      input: JSON.stringify(payload),
      encoding: "utf8",
      env: {
        PATH: process.env.PATH ?? "",
        // Unreachable local port so post fails quietly without talking to any real daemon.
        MISSION_PORT: "1",
      },
      timeout: 5_000,
    });
    assert.equal(res.status, 0, `hook bridge exited non-zero for ${event}: ${res.stderr}`);
    assert.deepEqual(JSON.parse(res.stdout.trim()), {}, `stdout must be valid JSON {} for ${event}`);
  }
});

test("geminiDetect excludes background ACP and mcp subcommands without hiding prose", () => {
  assert.deepEqual(geminiDetect.commands, ["gemini"]);
  assert.ok(geminiDetect.background?.subcommands?.includes("mcp"));
  for (const flag of ["--acp", "--experimental-acp"]) {
    assert.ok(geminiDetect.background?.flags?.includes(flag), `missing background flag ${flag}`);
  }
});

test("geminiResumeModeArgs maps Gemini allowlisted modes and drops foreign modes", () => {
  assert.deepEqual(geminiResumeModeArgs("default"), ["--approval-mode", "default"]);
  assert.deepEqual(geminiResumeModeArgs("acceptEdits"), ["--approval-mode", "auto_edit"]);
  assert.deepEqual(geminiResumeModeArgs("plan"), ["--approval-mode", "plan"]);
  assert.deepEqual(geminiResumeModeArgs("bypassPermissions"), ["--approval-mode", "yolo"]);
  // Foreign Claude/Codex mode names or null are dropped cleanly:
  assert.deepEqual(geminiResumeModeArgs("dontAsk"), []);
  assert.deepEqual(geminiResumeModeArgs("fullAccess"), []);
  assert.deepEqual(geminiResumeModeArgs(null), []);

  assert.deepEqual(HARNESSES.gemini.resume?.argv("gem-id-1", "acceptEdits"), [
    "--resume",
    "gem-id-1",
    "--approval-mode",
    "auto_edit",
  ]);
});

test("discoverGeminiModels is prompt-free: signed-out -> unavailable, signed-in -> catalog + custom model, missing/timeout -> failure", async () => {
  const signedOutHome = join(root, "catalog-signed-out");
  mkdirSync(signedOutHome, { recursive: true });
  const fakeBin = join(root, "fake-gemini-bin");
  writeFileSync(fakeBin, "#!/bin/sh\necho 0.25.0\n");
  chmodSync(fakeBin, 0o755);

  // 1. Signed out (no env keys, no ~/.gemini/oauth_creds.json or settings auth)
  const signedOut = await discoverGeminiModels(fakeBin, {
    resolve: async () => fakeBin,
    exec: async (_bin, args) => {
      assert.deepEqual(args, ["--version"]);
      return { stdout: "0.25.0\n", stderr: "", code: 0, outcomeUnknown: false, overflowed: false };
    },
    env: () => ({ HOME: signedOutHome, GEMINI_CLI_HOME: signedOutHome }),
  });
  assert.deepEqual(signedOut, { ok: false, problem: "unavailable" });

  // 2. Signed in via ~/.gemini/oauth_creds.json + custom configured model
  const signedInHome = join(root, "catalog-signed-in");
  mkdirSync(join(signedInHome, ".gemini"), { recursive: true });
  writeFileSync(join(signedInHome, ".gemini", "oauth_creds.json"), "{}");
  writeFileSync(
    join(signedInHome, ".gemini", "settings.json"),
    JSON.stringify({ model: { name: "gemini-3.5-custom" } }),
  );
  const signedIn = await discoverGeminiModels(fakeBin, {
    resolve: async () => fakeBin,
    exec: async () => ({ stdout: "0.25.0\n", stderr: "", code: 0, outcomeUnknown: false, overflowed: false }),
    env: () => ({ HOME: signedInHome, GEMINI_CLI_HOME: signedInHome }),
  });
  assert.equal(signedIn.ok, true);
  if (signedIn.ok) {
    assert.equal(signedIn.choices[0]?.id, "gemini-3.5-custom");
    for (const shipped of MODEL_CATALOG.gemini) {
      assert.ok(
        signedIn.choices.some((c) => c.id === shipped.id),
        `missing shipped model ${shipped.id}`,
      );
    }
  }

  // 3. Missing binary -> process_failed
  const missing = await discoverGeminiModels("gemini", {
    resolve: async () => null,
  });
  assert.deepEqual(missing, { ok: false, problem: "process_failed" });

  // 4. Timed out --version -> timeout
  const timedOut = await discoverGeminiModels(fakeBin, {
    resolve: async () => fakeBin,
    exec: async () => ({ stdout: "", stderr: "", code: 124, outcomeUnknown: true, overflowed: false }),
    env: () => ({ GEMINI_API_KEY: "test-key" }),
  });
  assert.deepEqual(timedOut, { ok: false, problem: "timeout" });
});

test("preview flag capability gate hides Gemini when off and retains saved values cleanly", () => {
  assert.equal(capabilitiesFor("gemini").previewFlag, GEMINI_INTEGRATION_FLAG_ID);
  assert.equal(capabilitiesFor("claude").previewFlag, null);
  assert.notEqual(HARNESSES.gemini.sdk, null);
  assert.equal(HARNESSES.gemini.sdk?.answersRequests, true);
  // Phase 3: the chat-recording reader is the single `usage_ledger` writer for every Gemini session.
  assert.equal(HARNESSES.gemini.usage?.estimate, estimateGeminiApiUsage);

  assert.equal(visibleAgentTypes(false).includes("gemini"), false);
  assert.equal(visibleAgentTypes(true).includes("gemini"), true);
  assert.equal(pickableAgentTypes(false, "gemini").includes("gemini"), true);
  assert.equal(pickableAgentTypes(false, "claude").includes("gemini"), false);

  assert.match(harnessUnavailableWhy("gemini", false) ?? "", /gemini-integration/);
  assert.equal(harnessUnavailableWhy("gemini", true), null);
  assert.equal(harnessUnavailableWhy("claude", false), null);

  assert.deepEqual(portableEffortLevels(visibleAgentTypes(false)), ["low", "medium", "high", "xhigh"]);
  assert.deepEqual(
    portableEffortLevels(visibleAgentTypes(true)),
    [],
    "portableEffortLevels returns empty when Gemini (which has no effort control) is enabled",
  );
});

test("scripts/probe-gemini-harness.ts preserves subprocess startup error code and message", () => {
  const scriptPath = fileURLToPath(new URL("../scripts/probe-gemini-harness.ts", import.meta.url));
  const res = spawnSync(
    process.execPath,
    ["--import", "tsx", scriptPath, "--bin", join(root, "does-not-exist-gemini-bin")],
    { encoding: "utf8", timeout: 15_000 },
  );
  assert.equal(res.status, 0, res.stderr);
  const summary = JSON.parse(res.stdout) as {
    versionExit: number | null;
    errors?: Record<string, { code: string | null; message: string }>;
  };
  assert.equal(summary.versionExit, null);
  assert.equal(summary.errors?.version?.code, "ENOENT");
  assert.match(summary.errors?.version?.message ?? "", /ENOENT/);
});
