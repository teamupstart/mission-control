// Which dropped speech should have routed: a report over the voice heard log. Reads only.
//
//   node --import tsx scripts/voice-spike/heard-log-report.mjs [--db <harness.db>] [--names Sidekick,Steve]
//   node --import tsx scripts/voice-spike/heard-log-report.mjs --json heard.json [--names Sidekick]
//     [--since <ISO date or epoch ms>] [--format text|json]
//
// Input is the daemon's `voice_heard_log` table (opened read-only, `harness.db` in the state home
// by default, rows from the last seven days only), or a saved `GET /api/voice/heard` answer: the in-memory `entries`, the log's
// `log.entries`, or both, deduplicated by entry ID. A bare array of entries also reads.
//
// It prints counts by outcome, rule and capture mode; the dropped (`ignored`) utterances with a
// roster name, exact or sound-alike, within their first five words, which should have routed;
// their share of all dropped utterances; and a ranked table of the words heard before the name
// with the name's word position. The roster is `--names`; without it, each log row's stored
// nearest name, then every name the router matched or suggested anywhere in the input.
//
// The output holds speech. Keep it on this machine.

import { readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { stateDir } from "../../src/shared/harness-runtime.mjs";
import { closestRosterName, heardPrefixWords, HEARD_LOG_NAME_WORDS, HEARD_LOG_RETENTION_MS } from "../../src/shared/voice-heard-log.ts";

/** Entries from a saved `GET /api/voice/heard` answer, a log page, or a bare array. */
export function entriesFromJson(value) {
  const lists = Array.isArray(value) ? [value] : [value?.log?.entries ?? [], value?.entries ?? []];
  const byId = new Map();
  // The log row carries the capture mode and nearest name; the in-memory entry is newer, so it wins.
  for (const entry of lists.flat()) {
    if (!entry || typeof entry.text !== "string") continue;
    byId.set(entry.id, { ...byId.get(entry.id), ...entry });
  }
  return [...byId.values()].sort((a, b) => (b.time ?? 0) - (a.time ?? 0));
}

/**
 * Rows of the heard log, newest first, as `GET /api/voice/heard?limit=…` returns them: never one
 * heard more than seven days before `now`. Such a row is still in the file until the daemon's next
 * save or start prunes it, and the route no longer shows it either.
 */
export function readLogDatabase(path, since = 0, now = Date.now()) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const table = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'voice_heard_log'").get();
    if (!table) throw new Error(`${path} has no heard log (voice_heard_log). Update Mission Control, or use --json.`);
    return db.prepare(`SELECT * FROM voice_heard_log WHERE heard_at >= ? ORDER BY heard_at DESC, id DESC`).all(Math.max(since, now - HEARD_LOG_RETENTION_MS)).map(row => ({
      id: row.id, time: row.heard_at, mode: row.mode, text: row.text, outcome: row.outcome, rule: row.rule,
      matchedName: row.matched_name, ...(row.prefix !== null && { prefix: row.prefix }),
      ...(row.suggested_json && { suggested: JSON.parse(row.suggested_json) }), pauseMs: row.pause_ms, detail: row.detail,
      closest: row.closest_name === null ? null : { name: row.closest_name, position: row.closest_position, match: row.closest_match },
    }));
  } finally {
    db.close();
  }
}

function counts(entries, key) {
  const tally = new Map();
  for (const entry of entries) tally.set(key(entry), (tally.get(key(entry)) ?? 0) + 1);
  return [...tally].sort((a, b) => b[1] - a[1] || String(a[0]).localeCompare(String(b[0])))
    .map(([value, count]) => ({ value, count }));
}

/**
 * The report over `entries`. `names` is the roster to match; without it a log row keeps the
 * nearest name it was stored with and any other entry is matched against every name the input
 * shows the router knew.
 */
export function buildReport(entries, { names } = {}) {
  const roster = names?.length ? names.map(name => ({ name })) : null;
  const known = roster ?? [...new Set(entries.flatMap(entry => [entry.matchedName, ...(entry.suggested ?? []), entry.closest?.name])
    .filter(Boolean))].map(name => ({ name }));
  const nearest = entry => !roster && entry.closest !== undefined ? entry.closest : closestRosterName(entry.text, known);
  const dropped = entries.filter(entry => entry.outcome === "ignored");
  const named = dropped.flatMap(entry => {
    const match = nearest(entry);
    return match ? [{ entry, match, prefix: heardPrefixWords(entry.text, match.position).join(" ") }] : [];
  });
  const prefixes = new Map();
  for (const { match, prefix } of named) {
    const key = prefix + "\u0000" + match.position;
    const row = prefixes.get(key) ?? { prefix, position: match.position, count: 0, names: new Set() };
    row.count++;
    row.names.add(match.name);
    prefixes.set(key, row);
  }
  return {
    total: entries.length,
    roster: known.map(entry => entry.name),
    byOutcome: counts(entries, entry => entry.outcome),
    byRule: counts(entries, entry => entry.rule),
    byMode: counts(entries, entry => entry.mode ?? "unknown"),
    dropped: dropped.length,
    droppedWithName: named.length,
    share: dropped.length ? named.length / dropped.length : 0,
    utterances: named.map(({ entry, match, prefix }) => ({
      id: entry.id, time: entry.time, mode: entry.mode ?? null, rule: entry.rule, text: entry.text,
      name: match.name, position: match.position, match: match.match, prefix,
    })),
    prefixes: [...prefixes.values()]
      .sort((a, b) => b.count - a.count || a.position - b.position || a.prefix.localeCompare(b.prefix))
      .map(({ prefix, position, count, names: heard }) => ({ prefix, position, count, names: [...heard].sort() })),
  };
}

function table(headers, rows) {
  const widths = headers.map((header, i) => Math.max(header.length, ...rows.map(row => String(row[i]).length)));
  const line = cells => cells.map((cell, i) => String(cell).padEnd(widths[i])).join("  ").trimEnd();
  return [line(headers), line(widths.map(width => "-".repeat(width))), ...rows.map(line)].join("\n");
}

const percent = share => `${(share * 100).toFixed(1)}%`;

export function formatReport(report) {
  const section = (title, body) => `${title}\n\n${body}\n`;
  const tally = rows => rows.length ? table(["", "Count"], rows.map(row => [row.value, row.count])) : "None.";
  return [
    `Heard log report: ${report.total} entries. Roster matched: ${report.roster.join(", ") || "none"}.\n`,
    section("By outcome", tally(report.byOutcome)),
    section("By rule", tally(report.byRule)),
    section("By capture mode", tally(report.byMode)),
    section(`Dropped with a roster name in the first ${HEARD_LOG_NAME_WORDS} words`,
      `${report.droppedWithName} of ${report.dropped} dropped utterances (${percent(report.share)}) should have routed.`
      + (report.utterances.length ? "\n\n" + table(["Heard", "Name", "Word", "Match", "Rule", "Text"],
        report.utterances.map(row => [row.time ? new Date(row.time).toLocaleString("sv-SE") : "", row.name,
          row.position, row.match, row.rule, row.text.length > 80 ? row.text.slice(0, 79) + "…" : row.text])) : "")),
    section("Words before the name",
      report.prefixes.length ? table(["Rank", "Before the name", "Name at word", "Count", "Names"],
        report.prefixes.map((row, i) => [i + 1, row.prefix || "(nothing: name first)", row.position, row.count, row.names.join(", ")]))
        : "None."),
  ].join("\n");
}

function sinceTime(value) {
  if (value === undefined) return 0;
  const time = /^\d+$/.test(value) ? Number(value) : Date.parse(value);
  if (!Number.isFinite(time)) throw new Error(`--since ${value} is neither epoch milliseconds nor a date.`);
  return time;
}

export function main(argv = process.argv.slice(2)) {
  const { values } = parseArgs({ args: argv, options: {
    db: { type: "string" }, json: { type: "string" }, names: { type: "string" },
    since: { type: "string" }, format: { type: "string", default: "text" },
  } });
  if (values.format !== "text" && values.format !== "json") throw new Error("--format is text or json.");
  const since = sinceTime(values.since);
  const entries = values.json !== undefined
    ? entriesFromJson(JSON.parse(readFileSync(values.json === "-" ? 0 : values.json, "utf8"))).filter(entry => (entry.time ?? 0) >= since)
    : readLogDatabase(values.db ?? join(stateDir(), "harness.db"), since);
  const names = values.names?.split(",").map(name => name.trim()).filter(Boolean);
  const report = buildReport(entries, { names });
  return values.format === "json" ? JSON.stringify(report, null, 2) : formatReport(report);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    console.log(main());
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
