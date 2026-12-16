import assert from "node:assert/strict";
import test from "node:test";
import {
  boundedReplyText, longestSuppliedVersion, NO_SPOKEN_VERSION, REPLY_TEXT_LIMIT_BYTES, replyComplete, replyHoldsUnspokenContent,
  replyPlaybackVersion, replyTitle,
} from "../src/shared/voice-replies.ts";
import { parseRequestLine, REQUEST_CANDIDATES, requestLine, SpokenReplyInputSchema, withRequestLine } from "../src/shared/voice-direct-answers.ts";
import { foldAttention, foldWhileDismissalsUnknown } from "../src/shared/inbox/fold.ts";
import type { VoiceReplyItem } from "../src/shared/voice-replies.ts";

// Voice replies in the inbox, Phase 2: the browser-safe rules the daemon files by and the
// dashboard draws with. O1 option A: the agent attests `covers`, the daemon vetoes.

const takeaway = "CI passed on the branch.";
const covering = { covers: true, takeaway, spokenAnswer: null };

test("O1: complete only when covers is attested, the longest version played and nothing is vetoed", () => {
  assert.equal(replyComplete(covering, "takeaway", "CI passed on the branch."), true);
  assert.equal(replyComplete({ ...covering, covers: false }, "takeaway", "CI passed."), false, "covers absent");
  assert.equal(replyComplete(covering, "cue", "CI passed."), false, "the generic cue is never complete");
  // `covers` describes the longest version supplied: a spoken answer that fell back to the takeaway is not complete.
  assert.equal(replyComplete({ ...covering, spokenAnswer: "A longer answer for listening." }, "takeaway", "CI passed."), false);
  assert.equal(replyComplete({ ...covering, spokenAnswer: "A longer answer for listening." }, "spoken-answer", "CI passed."), true);
  assert.equal(longestSuppliedVersion({ takeaway: null, spokenAnswer: null }), null);
  assert.equal(replyComplete({ covers: true, takeaway: null, spokenAnswer: null }, "takeaway", "CI passed."), false);
});

test("O1: the daemon vetoes covers for every kind of content a spoken version cannot carry", () => {
  const vetoed = {
    "a link with a scheme": "See https://ci.example.com/runs/1 for the log.",
    "a link without a scheme": "The log is at ci.example.com now.",
    "a Markdown link": "See [the run](runs/1).",
    "a link with balanced parentheses": "Read [details](#result(ok)).",
    "an image with balanced parentheses": "![chart](#a(b))",
    "an indented table": "  | a | b |\n  | --- | --- |",
    "a path": "I changed src/server/db.ts and nothing else.",
    "a home path": "It lives in ~/notes.",
    "a lone absolute path": "Read /etc for details.",
    "inline code": "Run `npm test` again.",
    "a fenced block": "Here it is:\n```\nnpm test\n```",
    "a Markdown table": "| Check | Result |\n| --- | --- |\n| lint | pass |",
    "an image": "![chart](chart.png)",
  };
  for (const [kind, text] of Object.entries(vetoed)) {
    assert.equal(replyHoldsUnspokenContent(text), true, kind);
    assert.equal(replyComplete(covering, "takeaway", text), false, kind);
  }
  for (const plain of ["CI passed on the branch.", "Version 2.3 shipped, e.g. today.", "Three checks ran. All passed!"]) {
    assert.equal(replyHoldsUnspokenContent(plain), false, plain);
  }
});

test("O1: the veto takes linear time on adversarial 64 KiB finals", () => {
  const size = 64 * 1024;
  for (const [name, text] of Object.entries({
    letters: "A".repeat(size), dots: "a.".repeat(size / 2), brackets: "[".repeat(size), openLinks: "[a](".repeat(size / 4),
    newlines: "\n".repeat(size), pipes: "| ".repeat(size / 2), backticks: "`a".repeat(size / 2), slashes: "a/".repeat(size / 2),
    paddedProse: " ".repeat(size) + "CI passed.", tabs: "\t".repeat(size) + "x", nestedOpens: "[a](b(".repeat(size / 6),
    imageOpens: "![a](".repeat(size / 5),
  })) {
    const started = performance.now();
    replyHoldsUnspokenContent(text);
    assert.ok(performance.now() - started < 250, name + " took " + Math.round(performance.now() - started) + " ms");
  }
  // The linear bare-link scan still finds what the regex did.
  for (const linked of ["See docs.example.com now", "Edit README.md", "(at ci.example.io)"]) assert.equal(replyHoldsUnspokenContent(linked), true, linked);
  for (const plain of ["e.g. this", "Version 2.3 and v10.4.1", "It ended.", "Mr. Smith left"]) assert.equal(replyHoldsUnspokenContent(plain), false, plain);
});

test("Play speaks the stored takeaway through the spoken-line filter, or nothing", () => {
  assert.deepEqual(replyPlaybackVersion({ takeaway, spokenAnswer: null }), { text: takeaway, version: "takeaway", level: null });
  for (const unsafe of [null, "", "See https://example.com", "The token is secret.", "One. Two. Three."]) {
    assert.equal(replyPlaybackVersion({ takeaway: unsafe, spokenAnswer: null }), null, String(unsafe));
  }
  assert.equal(NO_SPOKEN_VERSION, "No spoken version was written.");
});

test("a written final keeps its first 64 KiB at a character boundary and says it was cut", () => {
  assert.deepEqual(boundedReplyText("short"), { text: "short", truncated: false });
  const long = "é".repeat(REPLY_TEXT_LIMIT_BYTES);
  const bounded = boundedReplyText(long);
  assert.equal(bounded.truncated, true);
  assert.ok(new TextEncoder().encode(bounded.text).byteLength <= REPLY_TEXT_LIMIT_BYTES);
  assert.ok(!bounded.text.includes("�"));
  assert.ok(long.startsWith(bounded.text));
});

test("a collapsed Reply shows its first line of prose", () => {
  assert.equal(replyTitle("\n\n## CI is **green**\nDetails follow."), "CI is green");
  assert.equal(replyTitle("- `lint` passed"), "lint passed");
  assert.equal(replyTitle(""), "Reply");
  assert.equal(replyTitle("x".repeat(200)).length, 120);
});

test("the covers request line is written and read back only as a candidate variant", () => {
  for (const explicit of [true, false]) {
    const line = requestLine("req-1", { explicit, covers: true });
    assert.match(line, /Set covers to true only if your spoken version carries the whole reply\./u);
    const marked = withRequestLine("Did CI pass?", "req-1", { explicit, covers: true });
    assert.deepEqual(parseRequestLine(marked), { requestId: "req-1", words: "Did CI pass?", suffix: line });
    // The legacy line is unchanged and still parses.
    assert.doesNotMatch(requestLine("req-1", { explicit }), /covers/u);
    assert.equal(parseRequestLine(withRequestLine("Did CI pass?", "req-1", { explicit }))?.requestId, "req-1");
  }
  // Every shape requestLine can write is read back, from the one generated candidate list.
  // None, and both explicit values across covers (three values: absent, legacy, strict) and the answer level (three, `voice-answer-length`).
  assert.equal(REQUEST_CANDIDATES.length, 19);
  assert.equal(new Set(REQUEST_CANDIDATES.map(candidate => requestLine("req-1", candidate))).size, REQUEST_CANDIDATES.length);
  for (const candidate of REQUEST_CANDIDATES) {
    assert.equal(parseRequestLine(withRequestLine("Did CI pass?", "req-1", candidate))?.requestId, "req-1", JSON.stringify(candidate));
  }
  const strictLine = requestLine("req-1", { explicit: true, covers: "strict" });
  assert.match(strictLine, /carries every result, exception, remaining action and verification detail/u);
  assert.deepEqual(parseRequestLine(withRequestLine("Did CI pass?", "req-1", { explicit: true, covers: "strict" })),
    { requestId: "req-1", words: "Did CI pass?", suffix: strictLine });
  assert.equal(SpokenReplyInputSchema.parse({ requestId: "req-1", kind: "information", covers: true }).covers, true);
  assert.equal(SpokenReplyInputSchema.safeParse({ requestId: "req-1", kind: "information", covers: "yes" }).success, false);
});

function reply(id: string, speaker: string, filedAt: number): VoiceReplyItem {
  return { id, sessionId: speaker.slice("session:".length), taskId: null, repository: null,
    author: { key: speaker, name: speaker.slice("session:".length), residentProfileId: null }, voiceId: "supertonic-3/F1",
    channel: "voice", text: "Reply " + id, truncated: false, playable: true, filedAt, followUpTaskId: null };
}

test("Replies fold one row per speaker before Reports, count toward to read only, and only a Replies mute hides them (R8)", () => {
  const voiceReplies = [reply("b-1", "session:b", 3), reply("a-1", "session:a", 1), reply("a-2", "session:a", 5)];
  const fold = foldAttention({ sessions: [], reviews: [], ensembles: [], voiceReplies,
    // A report mute on the same agent never hides its Replies.
    mutedAuthors: new Set(["session:a"]) });
  assert.deepEqual(fold.items.map(item => item.kind === "voice_replies" ? [item.speakerKey, item.replies.map(r => r.id)] : null),
    [["session:a", ["a-1", "a-2"]], ["session:b", ["b-1"]]], "speakers by their oldest Reply, Replies oldest first");
  assert.equal(fold.toRead, 3);
  assert.equal(fold.total, 0, "never an answer owed");
  const muted = foldAttention({ sessions: [], reviews: [], ensembles: [], voiceReplies, mutedReplySpeakers: new Set(["session:a"]) });
  assert.deepEqual(muted.items.map(item => item.id), ["voice-replies:session:b"]);
  assert.equal(muted.toRead, 1);
  const off = foldAttention({ sessions: [], reviews: [], ensembles: [], voiceReplies, categories: { replies: false } });
  assert.equal(off.items.length, 0);
  // Replies have no dismissal, so a held inbox keeps them.
  assert.equal(foldWhileDismissalsUnknown([], [], undefined, { voiceReplies }).toRead, 3);
  assert.equal(foldAttention({ sessions: [], reviews: [], ensembles: [] }).items.length, 0, "absent: no section");
});

test("ReplyManager is the only writer of the Replies tables and the only publisher of their events", async () => {
  const { readdirSync, readFileSync } = await import("node:fs");
  const { join } = await import("node:path");
  const { fileURLToPath } = await import("node:url");
  const root = fileURLToPath(new URL("../src/", import.meta.url));
  const owner = join(root, "server/voice-replies.ts");
  const registry = join(root, "server/registry.ts");
  const writes = /\b(?:INSERT\s+(?:OR\s+\w+\s+)?INTO|UPDATE|DELETE\s+FROM)\s+(?:voice_replies|reply_mutes)\b/iu;
  const publishes = /\.(?:upsertVoiceReply|removeVoiceReply|clearVoiceReplies|setReplyMutes)\(/u;
  const offenders: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (/\.tsx?$/u.test(entry.name) && path !== owner) {
        const source = readFileSync(path, "utf8");
        if (writes.test(source) || (path !== registry && publishes.test(source))) offenders.push(path.slice(root.length));
      }
    }
  };
  walk(root);
  assert.deepEqual(offenders, []);
});
