import assert from "node:assert/strict";
import test from "node:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { buildReport, entriesFromJson, formatReport, main, type HeardLogReport, type ReportEntry } from "../scripts/voice-spike/heard-log-report.mjs";
import { tempDir } from "./temp-root.mjs";

// `scripts/voice-spike/heard-log-report.mjs` over what voice dropped on 2026-12-04: four
// utterances that named Sidekick after a word or two, and four with no name at all.

const DROPPED_2026_12_04 = [
  "Hey sidekick, let's dispatch the release fix.",
  "Yeah. Sidekick, I'm having issues with the build.",
  "Yeah. Sidekick, schedule an Opus 5.5 review.",
  "Mm. Sidekick.",
  "Yeah.",
  "Okay.",
  "Mm.",
  "So",
];

const at = Date.UTC(2026, 11, 4, 15);
const entries: ReportEntry[] = DROPPED_2026_12_04.map((text, i) => ({
  id: `heard-${i}`, time: at + i * 1000, text, outcome: "ignored", rule: "no-name", matchedName: null, pauseMs: null, detail: "",
}));

test("dropped speech with a roster name in its first five words is counted, listed and ranked by what came before", () => {
  const report = buildReport(entries, { names: ["Sidekick"] });
  assert.equal(report.dropped, 8);
  assert.equal(report.droppedWithName, 4);
  assert.equal(report.share, 0.5);
  assert.deepEqual(report.byOutcome, [{ value: "ignored", count: 8 }]);
  assert.deepEqual(report.byRule, [{ value: "no-name", count: 8 }]);
  assert.deepEqual(report.utterances.map(row => [row.text, row.name, row.position, row.match, row.prefix]), [
    ["Hey sidekick, let's dispatch the release fix.", "Sidekick", 2, "exact", "hey"],
    ["Yeah. Sidekick, I'm having issues with the build.", "Sidekick", 2, "exact", "yeah"],
    ["Yeah. Sidekick, schedule an Opus 5.5 review.", "Sidekick", 2, "exact", "yeah"],
    ["Mm. Sidekick.", "Sidekick", 2, "exact", "mm"],
  ]);
  assert.deepEqual(report.prefixes, [
    { prefix: "yeah", position: 2, count: 2, names: ["Sidekick"] },
    { prefix: "hey", position: 2, count: 1, names: ["Sidekick"] },
    { prefix: "mm", position: 2, count: 1, names: ["Sidekick"] },
  ]);
  const text = formatReport(report);
  assert.match(text, /4 of 8 dropped utterances \(50\.0%\) should have routed\./);
  assert.match(text, /1 +yeah +2 +2 +Sidekick/);
});

test("a saved GET /api/voice/heard answer reads without --names, from the names the router matched", () => {
  const routed: ReportEntry = { id: "routed", time: at + 9000, text: "Sidekick, check the build", outcome: "sent", rule: "exact",
    matchedName: "Sidekick", pauseMs: 120, detail: "" };
  // The log's copy of an in-memory entry carries the mode and nearest name; the in-memory outcome is newer.
  const logged = { ...entries[0]!, outcome: "pending", mode: "always-on", closest: { name: "Sidekick", position: 2, match: "exact" } };
  const answer = { entries: [routed, ...entries], log: { enabled: true, entries: [logged] } };
  const merged = entriesFromJson(answer);
  assert.equal(merged.length, 9);
  assert.deepEqual(merged.find(entry => entry.id === "heard-0"), { ...entries[0], mode: "always-on", closest: logged.closest });
  const report = buildReport(merged);
  assert.deepEqual(report.roster, ["Sidekick"]);
  assert.equal(report.droppedWithName, 4);
  assert.deepEqual(report.byOutcome, [{ value: "ignored", count: 8 }, { value: "sent", count: 1 }]);
  assert.deepEqual(report.byMode, [{ value: "unknown", count: 8 }, { value: "always-on", count: 1 }]);
});

test("the command line reads a saved answer, keeps what was heard since --since, and prints text or JSON", () => {
  const file = join(tempDir("mission-heard-log-report-"), "heard.json");
  writeFileSync(file, JSON.stringify({ entries }));
  const since = at + 2000;
  const json = JSON.parse(main(["--json", file, "--names", "Sidekick", "--since", String(since), "--format", "json"])) as HeardLogReport;
  assert.equal(json.total, 6);
  assert.deepEqual(json.utterances.map(row => row.text), ["Mm. Sidekick.", "Yeah. Sidekick, schedule an Opus 5.5 review."]);
  // A date reads the same as its epoch milliseconds.
  assert.deepEqual(JSON.parse(main(["--json", file, "--names", "Sidekick", "--since", new Date(since).toISOString(), "--format", "json"])), json);
  const text = main(["--json", file, "--names", "Sidekick"]);
  assert.match(text, /^Heard log report: 8 entries\. Roster matched: Sidekick\./);
  assert.match(text, /4 of 8 dropped utterances \(50\.0%\) should have routed\./);
});

test("the command line refuses an unknown --format or a --since that is not a time", () => {
  const file = join(tempDir("mission-heard-log-report-"), "heard.json");
  writeFileSync(file, JSON.stringify({ entries }));
  assert.throws(() => main(["--json", file, "--format", "csv"]), { message: "--format is text or json." });
  assert.throws(() => main(["--json", file, "--since", "last tuesday"]), { message: "--since last tuesday is neither epoch milliseconds nor a date." });
  assert.throws(() => main(["--json", file, "--verbose"]), { code: "ERR_PARSE_ARGS_UNKNOWN_OPTION" });
});
