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

test("O1: the daemon vetoes covers only for non-speakable visual blocks, allowing formatted prose and links", () => {
  const vetoed = {
    "a fenced block": "Here it is:\n```\nnpm test\n```",
    "a tilde fenced block": "Output:\n~~~\nok\n~~~",
    "a blockquote-nested fenced block": "> ```sh\n> npm test\n> ```",
    "a list-nested fenced block": "- Run:\n  ```sh\n  npm test\n  ```",
    "an ordered-list-nested tilde fence": "1. Run:\n   ~~~ts\n   const ok = true;\n   ~~~",
    "a Markdown table": "| Check | Result |\n| --- | --- |\n| lint | pass |",
    "a single-hyphen GFM table": "Name | Status\n- | -\nBuild | Passed",
    "a blockquote-nested single-hyphen GFM table": "> Name | Status\n> - | -\n> Build | Passed",
    "a compact aligned GFM table": "Name | Status\n:-|-:\nBuild | Passed",
    "a GFM table with escaped pipe in two-cell header": "A \\| B | Status\n- | -\n1 | ok",
    "an indented table": "  | a | b |\n  | --- | --- |",
    "a blockquote-nested table": "> | Check | Result |\n> | --- | --- |\n> | lint | pass |",
    "an image": "![chart](chart.png)",
    "an image with balanced parentheses": "![chart](#a(b))",
    "an image with angle-bracket destination holding unmatched paren": "![chart](<chart(1.png>)",
    "an image with angle-bracket destination holding closing paren": "![chart](<a)b.png>)",
    "an image with unmatched paren inside quoted title": "![chart](chart.png \"Latency (draft\")",
    "an image with unmatched paren inside single-quoted title": "![chart](chart.png 'Latency (draft')",
    "an image with backtick in quoted title followed by backtick": "![chart](chart.png \"Draft `\") and `follow-up",
    "an image with nested brackets in alt": "![Chart for [build 42]](chart.png)",
    "a reference-style image with nested brackets in alt": "![Chart for [build 42]][plot]\n\n[plot]: https://example.com/chart.png",
    "a reference-style image with backticked label": "See ![chart][`plot`].\n\n[`plot`]: chart.png",
    "a shortcut reference-style image with backticked label": "See ![`plot`].\n\n[`plot`]: chart.png",
    "a 998-char reference-style image label": `See ![chart][${"a".repeat(998)}].\n\n[${"a".repeat(998)}]: chart.png`,
    "a 999-char reference-style image label": `See ![chart][${"b".repeat(999)}].\n\n[${"b".repeat(999)}]: chart.png`,
    "a 999-char shortcut reference-style image label": `See ![${"c".repeat(999)}].\n\n[${"c".repeat(999)}]: chart.png`,
    "an image between paragraphs with unmatched backticks": "First paragraph with unmatched ` backtick.\n\n![diagram](diagram.png)\n\nSecond paragraph with unmatched ` backtick.",
    "an image between list items with unmatched backticks": "- Note with ` unmatched.\n- ![diagram](diagram.png)\n- Another ` unmatched.",
    "an image after heading with unmatched backtick": "# Heading with `\n![diagram](diagram.png)\nTrailing `",
    "an image after list-nested heading with unmatched backtick": "- # Heading with `\n  ![diagram](diagram.png)\n  Closing `",
    "an image after Setext heading with unmatched backtick": "Heading with `\n===\n![diagram](diagram.png)\nClosing `",
    "an HTML image tag": "See <img src=\"chart.png\" alt=\"chart\">.",
    "a full reference-style image": "See ![chart][plot].\n\n[plot]: https://example.com/chart.png",
    "a relative reference-style image": "See ![chart][latency].\n\n[latency]: chart.png",
    "a collapsed reference-style image": "See ![chart][].\n\n[chart]: chart.png",
    "a shortcut reference-style image": "See ![chart].\n\n[chart]: chart.png",
    "a next-line reference-style image definition": "See ![chart][plot].\n\n[plot]:\n  https://example.com/chart.png",
    "a next-line reference-style image definition with title": "See ![chart][plot].\n\n[plot]:\n  https://example.com/chart.png\n  \"Chart\"",
    "a quoted multiline image": "> ![chart](chart.png\n> \"Latency\")",
    "a table delimiter with trailing spaces": "| Name | Status |\n| --- | --- |   \n| CI | Pass |",
    "a table delimiter with trailing tab": "Name | Status\n- | -\t\nCI | Pass",
    "a table inside one list item": "- Name | Status\n  --- | ---",
    "a single-hyphen table inside one list item": "- Name | Status\n  - | -",
    "a table inside a quoted list item": "> - Name | Status\n>   --- | ---",
    "a malformed same-line ref def with strikethrough": "[note]: keep ~~old~~ replaced",
    "a malformed next-line ref def with strikethrough": "[note]:\nkeep ~~old~~ replaced",
    "a ref def with trailing prose after title": "[note]: https://example.com/page \"title\" ~~old~~",
    "strikethrough on line after valid ref def": "[note]: https://example.com/page\n~~old~~",
    "strikethrough": "~~Deploy to production.~~ Deploy to staging.",
    "inline strikethrough": "The ~~old~~ new setting is live.",
    "strikethrough across lazy blockquote continuation": "> ~~old\nsetting~~",
    "strikethrough inside link label": "See [~~old~~](https://example.com/report).",
    "strikethrough around inline code": "Replaced ~~`old`~~ with `new`.",
    "strikethrough around inline code identifier": "~~`old_setting`~~ is removed.",
  };
  for (const [kind, text] of Object.entries(vetoed)) {
    assert.equal(replyHoldsUnspokenContent(text), true, kind);
    assert.equal(replyComplete(covering, "takeaway", text), false, kind);
  }
  const allowed = [
    "CI passed on the branch.",
    "Version 2.3 shipped, e.g. today.",
    "Three checks ran. All passed!",
    "Tests and/or lint passed.",
    "Opened the archived Investigate recent Local Inspector failures scout report (report.html) in your default browser.",
    "See https://ci.example.com/runs/1 for the log.",
    "The log is at ci.example.com now.",
    "See [the run](runs/1) and [PR #42](https://github.com/org/repo/pull/42).",
    "See [report](https://example.com/~~draft~~).",
    "See [report](report.html \"![chart](chart.png)\").",
    "See [report](report.html \"<img src='chart.png'>\").",
    "See <https://example.com/~~draft~~>.",
    "See [report][r].\n\n[r]: https://example.com/~~draft~~",
    "See [report][r].\n\n[r]: https://example.com/page\n\"~~draft~~\"",
    "See [PR #42][pr].\n\n[pr]: https://github.com/org/repo/pull/42",
    "> ![chart](chart.png\n>\n> \"Latency\")",
    "- Name | Status\n- - | -",
    "- Name | Status\n- | -",
    "> - Name | Status\n> - - | -",
    "- Name | Status\n  - - | -",
    `See ![chart][${"d".repeat(1000)}].\n\n[${"d".repeat(1000)}]: chart.png`,
    `See ![${"e".repeat(1000)}].\n\n[${"e".repeat(1000)}]: chart.png`,
    "Read [details](#result(ok)).",
    "I changed src/server/db.ts and nothing else.",
    "It lives in ~/notes and /etc.",
    "Run `npm test` again.",
    "Run ```npm test``` inline.",
    "```npm test``` passed.",
    "```npm test```",
    "Escaped \\`` backticks beside ~~mask.",
    "Escaped \\``~~removed~~` inline span.",
    "Updated `~~mask` and `~~removed~~` in inline code.",
    "Use ~~mask for bit inversion.",
    "Saved backup to /tmp/~~backup.",
    "Use ~~mask and /tmp/~~backup together.",
    "- ~~draft\n- released~~",
    "Escaped \\~~not struck\\~~ text.",
    "Use `![chart][plot]` in Markdown.\n\n[plot]: chart.png",
    "Name | Status | Extra\n- | -\nBuild | Passed",
    "A \\| B\n- | -\n1 | ok",
    "Just prose with no pipes\n- | -",
    "## Summary\n- Build passed\n1. Lint passed",
  ];
  for (const text of allowed) {
    assert.equal(replyHoldsUnspokenContent(text), false, text);
    assert.equal(replyComplete(covering, "takeaway", text), true, text);
  }
});

test("O1: the veto takes linear time on adversarial 64 KiB finals", () => {
  const size = 64 * 1024;
  let growingTicks = "";
  for (let n = 1; growingTicks.length < size; n++) growingTicks += "`".repeat(n) + "a";
  const adversarial: Record<string, { text: string; expected: boolean }> = {
    letters: { text: "A".repeat(size), expected: false },
    dots: { text: "a.".repeat(size / 2), expected: false },
    brackets: { text: "[".repeat(size), expected: false },
    openLinks: { text: "[a](".repeat(size / 4), expected: false },
    newlines: { text: "\n".repeat(size), expected: false },
    pipes: { text: "| ".repeat(size / 2), expected: false },
    backticks: { text: "`a".repeat(size / 2), expected: false },
    slashes: { text: "a/".repeat(size / 2), expected: false },
    paddedProse: { text: " ".repeat(size) + "CI passed.", expected: false },
    tabs: { text: "\t".repeat(size) + "x", expected: false },
    nestedOpens: { text: "[a](b(".repeat(size / 6), expected: false },
    imageOpens: { text: "![a](".repeat(size / 5), expected: false },
    imageOpensClosed: { text: "![a](".repeat(size / 5) + ")", expected: true },
    refOpens: { text: "[x]: x.png\n\n" + "![a][".repeat(size / 5), expected: false },
    nestedImageBrackets: { text: "![".repeat(size / 2), expected: false },
    nestedBalancedImageRef: { text: "[x]: x.png\n\n" + "![".repeat(16_000) + "]".repeat(16_000), expected: false },
    angleOpens: { text: "![a](<".repeat(Math.floor(size / 6)), expected: false },
    angleOpensClosed: { text: "![a](<".repeat(Math.floor(size / 6)) + ">)", expected: true },
    quotedTitleOpens: { text: "![a](x \"".repeat(Math.floor(size / 8)), expected: false },
    tildes: { text: "~~a ".repeat(size / 4), expected: false },
    growingTicks: { text: growingTicks + " ~~mask", expected: false },
    repeatedListMarkers: { text: "- ".repeat(size / 2) + "done", expected: false },
    repeatedListMarkersWithTailBreak: { text: "* ".repeat(size / 4) + "- - -", expected: false },
    repeatedListMarkersWithStrikeCandidate: { text: "- ".repeat(size / 4) + "~~mask", expected: false },
  };
  for (const [name, { text, expected }] of Object.entries(adversarial)) {
    const started = performance.now();
    const verdict = replyHoldsUnspokenContent(text);
    const elapsed = performance.now() - started;
    assert.equal(verdict, expected, name + " verdict");
    assert.ok(elapsed < 250, name + " took " + Math.round(elapsed) + " ms");
  }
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
