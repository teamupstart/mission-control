// The `repository-files` built-in gatherer, against real temporary worktrees: every skip reason,
// the cuts, the facts file, the limits, a signal between files, and the races its checks close,
// driven through the filesystem seam the reader takes as an argument. Then the engine and the
// `builtin` transport around it. Nothing here starts a shaper process.
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import {
  appendFileSync,
  chmodSync,
  linkSync,
  mkdirSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  truncateSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { after, test } from "node:test";
import {
  ShaperSchema, ShapingConfigSchema, SHAPING_LIMITS, SHAPING_PROTOCOL, ShapingRequestSchema, ShapingResultSchema, utf8Length,
  type Shaper, type ShapingRequest,
} from "../src/shared/shaping.ts";
import {
  boundedReadBytes, CallStopped, callRepositoryFiles, contentWithinCap, fileText, FsGate, gatherRepositoryFiles, NODE_REPOSITORY_FILES_FS, quotedPath,
  readWorktreeFile, REPOSITORY_FILE_MAX_BYTES, REPOSITORY_FILES_GATE, REPOSITORY_FILES_HANDLE_SLOT, skipNotes,
  type RepositoryFilesFs,
} from "../src/server/shaping/builtin/repository-files.ts";
import { shapeTask, type ShapeTaskInput } from "../src/server/shaping/engine.ts";
import { callBuiltin } from "../src/server/shaping/transports/builtin.ts";
import { SHAPING_TRANSPORT_CALLS, type TransportContext } from "../src/server/shaping/transports/index.ts";
import { tempDir } from "./temp-root.mjs";

const base = realpathSync(tempDir("mission-shaping-files-"));
after(() => rmSync(base, { recursive: true, force: true }));
let counter = 0;
/** A fresh worktree and a sibling directory outside it, each holding the files named. */
function fixture(files: Record<string, string | Buffer> = {}, outsideFiles: Record<string, string> = {}) {
  const dir = join(base, `case-${++counter}`);
  const root = join(dir, "worktree");
  const outside = join(dir, "outside");
  mkdirSync(root, { recursive: true });
  mkdirSync(outside, { recursive: true });
  const write = (at: string, entries: Record<string, string | Buffer>) => {
    for (const [name, body] of Object.entries(entries)) {
      mkdirSync(join(at, name, ".."), { recursive: true });
      writeFileSync(join(at, name), body);
    }
  };
  write(root, files);
  write(outside, outsideFiles);
  return { root, outside };
}
const never = new AbortController().signal;
const options = (patch: { include?: Array<{ path: string; maxBytes?: number }>; summary?: string; facts?: string }) => ({
  include: (patch.include ?? []).map((entry) => ({ maxBytes: SHAPING_LIMITS.entryBytes, ...entry })),
  ...(patch.summary ? { summary: patch.summary } : {}),
  ...(patch.facts ? { facts: patch.facts } : {}),
});
const mkfifo = (at: string) => execFileSync("mkfifo", [at]);

test("every skip reason, each recorded as one note, and none of them a failure", async (t) => {
  const { root, outside } = fixture({ "AGENTS.md": "# Agents\nRead me.\n", "empty.md": "", "blank.md": " \n\t\n", "bom.md": "﻿", "dir/inner.md": "x" },
    { "secret.md": "outside text" });
  symlinkSync(join(outside, "secret.md"), join(root, "leaves.md"));
  mkfifo(join(root, "pipe"));
  writeFileSync(join(root, "huge.md"), "");
  truncateSync(join(root, "huge.md"), REPOSITORY_FILE_MAX_BYTES + 1);
  writeFileSync(join(root, "locked.md"), "no access");
  chmodSync(join(root, "locked.md"), 0o000);
  t.after(() => chmodSync(join(root, "locked.md"), 0o644));
  const asRoot = process.getuid?.() === 0;

  const cases: Array<[string, string]> = [
    ["absent.md", "missing"],
    ["AGENTS.md/below", "missing"],
    ["/etc/hosts", "outside-worktree"],
    ["../outside/secret.md", "outside-worktree"],
    ["dir/../AGENTS.md", "outside-worktree"],
    ["leaves.md", "outside-worktree"],
    ["dir", "not-a-regular-file"],
    // Written as a directory: a trailing `/` or `/.` keeps that meaning, though `AGENTS.md` is a file.
    ["AGENTS.md/.", "not-a-regular-file"],
    ["AGENTS.md/", "not-a-regular-file"],
    ["dir/", "not-a-regular-file"],
    [".", "not-a-regular-file"],
    ["pipe", "not-a-regular-file"],
    ["huge.md", "too-large"],
    ["empty.md", "empty"],
    ["blank.md", "empty"],
    ["bom.md", "empty"],
    ...(asRoot ? [] : [["locked.md", "unreadable"] as [string, string]]),
  ];
  for (const [configured, skip] of cases) {
    assert.deepEqual(await readWorktreeFile(root, configured, 1024), { ok: false, skip }, configured);
  }

  const result = await gatherRepositoryFiles(root, options({ include: [{ path: "AGENTS.md" }, ...cases.map(([path]) => ({ path }))] }), never);
  assert.ok(result);
  assert.deepEqual(result.guidance.map((entry) => entry.id), ["AGENTS.md"]);
  // One sentence per skip, in order. Past 16 skips they share notes, so read them joined.
  assert.equal(result.notes!.join(" "), cases.map(([configured, skip], at) =>
    `Skipped include ${at + 2} ${JSON.stringify(configured)} (${skip}).`).join(" "));
  assert.equal(result.degraded, undefined, "a skip never marks the reply degraded");
  assert.ok(ShapingResultSchema.safeParse(result).success);
  assert.doesNotMatch(JSON.stringify(result), /outside text/);
});

test("a path written as a directory is never resolved to a file of the same name", async () => {
  const { root } = fixture({ "AGENTS.md": "# Agents\n", "docs/guide.md": "guide\n" });
  const calls: string[] = [];
  const fs: RepositoryFilesFs = {
    realpath: (target) => { calls.push(`realpath ${target}`); return NODE_REPOSITORY_FILES_FS.realpath(target); },
    lstat: (target) => { calls.push(`lstat ${target}`); return NODE_REPOSITORY_FILES_FS.lstat(target); },
    open: (target, flags) => { calls.push(`open ${target}`); return NODE_REPOSITORY_FILES_FS.open(target, flags); },
  };
  for (const configured of ["AGENTS.md/.", "AGENTS.md/", "docs/guide.md/.", "AGENTS.md/./"]) {
    assert.deepEqual(await readWorktreeFile(root, configured, 1024, fs), { ok: false, skip: "not-a-regular-file" }, configured);
  }
  assert.deepEqual(calls, [], "decided on the path as written: nothing is looked up, opened or read");
  // A `.` segment anywhere else is only a step through the tree.
  assert.deepEqual(await readWorktreeFile(root, "./docs/./guide.md", 1024), { ok: true, text: "guide\n", truncated: false });
});

test("a link that stays inside the worktree is read as its target, and a file hard-linked in is a worktree file", async () => {
  const { root, outside } = fixture({ "docs/guide.md": "the guide\n" }, { "linked.md": "hard-linked text\n" });
  symlinkSync("docs/guide.md", join(root, "GUIDE.md"));
  linkSync(join(outside, "linked.md"), join(root, "linked.md"));
  assert.deepEqual(await readWorktreeFile(root, "GUIDE.md", 1024), { ok: true, text: "the guide\n", truncated: false });
  assert.deepEqual(await readWorktreeFile(root, "./linked.md", 1024), { ok: true, text: "hard-linked text\n", truncated: false });
});

test("text is cut at the last line boundary within the cap, invalid UTF-8 is replaced and a byte order mark dropped", async () => {
  const lines = "one\ntwo\nthree\nfour\n";
  const { root } = fixture({
    "lines.md": lines,
    "bom.md": Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from("after the mark\n")]),
    "bad.md": Buffer.from([0x61, 0xff, 0x62, 0x0a]),
    "long-line.md": "x".repeat(50),
    "multibyte.md": "é".repeat(20),
  });
  assert.deepEqual(await readWorktreeFile(root, "lines.md", 10), { ok: true, text: "one\ntwo", truncated: true }, "the partial third line is dropped");
  assert.deepEqual(await readWorktreeFile(root, "lines.md", 7), { ok: true, text: "one\ntwo", truncated: true }, "the cap lands on a line's end");
  assert.deepEqual(await readWorktreeFile(root, "lines.md", lines.length), { ok: true, text: lines, truncated: false }, "an exact fit is whole");
  assert.deepEqual(await readWorktreeFile(root, "bom.md", 1024), { ok: true, text: "after the mark\n", truncated: false });
  assert.deepEqual(await readWorktreeFile(root, "bad.md", 1024), { ok: true, text: "a�b\n", truncated: false });
  assert.deepEqual(await readWorktreeFile(root, "long-line.md", 16), { ok: true, text: "x".repeat(16), truncated: true }, "one long line still contributes");
  const cut = await readWorktreeFile(root, "multibyte.md", 9);
  assert.deepEqual(cut, { ok: true, text: "é".repeat(4), truncated: true }, "never ends inside a character");

  // Every invalid byte decodes to three bytes of U+FFFD: the cap applies to the text, not the bytes read.
  const decoded = fileText(Buffer.alloc(30, 0xff), 30, false);
  assert.equal(decoded.truncated, true);
  assert.ok(utf8Length(decoded.text) <= 30);
});

test("include entries carry their path as id and title, truncation, and their own cap", async () => {
  const body = Array.from({ length: 40 }, (_, i) => `line ${i}`).join("\n");
  const { root } = fixture({ "AGENTS.md": "short\n", "docs/long.md": body });
  const result = await gatherRepositoryFiles(root, options({ include: [{ path: "AGENTS.md" }, { path: "docs/long.md", maxBytes: 20 }] }), never);
  assert.deepEqual(result?.guidance, [
    { id: "AGENTS.md", title: "AGENTS.md", path: "AGENTS.md", body: "short\n" },
    { id: "docs/long.md", title: "docs/long.md", path: "docs/long.md", body: "line 0\nline 1\nline 2", truncated: true },
  ]);
  assert.equal(result?.notes, undefined);
});

test("the summary is cut to 4 KiB at a line boundary and returned as repo.summary", async () => {
  const line = `${"s".repeat(99)}\n`;
  const { root } = fixture({ "SUMMARY.md": line.repeat(60) });
  const result = await gatherRepositoryFiles(root, options({ summary: "SUMMARY.md" }), never);
  const summary = result?.repo?.summary ?? "";
  assert.ok(utf8Length(summary) <= SHAPING_LIMITS.summaryBytes);
  assert.equal(summary, line.repeat(40).slice(0, -1), "the last whole line within 4 KiB");
  assert.deepEqual(result?.guidance, []);
  // The summary goes only to the selectors and routers, so cutting it is no cut of what the session
  // receives: the reply is not truncated, and its notes say what those stages were given.
  assert.equal(result?.truncated, undefined, "a cut summary is not a cut of the section");
  assert.deepEqual(result?.notes, [
    `Cut the summary "SUMMARY.md" at its ${SHAPING_LIMITS.summaryBytes}-byte cap for the selectors and routers; a summary is not added to turn one.`,
  ]);

  const { root: whole } = fixture({ "SUMMARY.md": "short summary\n" });
  const uncut = await gatherRepositoryFiles(whole, options({ summary: "SUMMARY.md" }), never);
  assert.deepEqual([uncut?.truncated, uncut?.notes], [undefined, undefined]);
});

test("a newline at offset zero is a line boundary, so a cut never publishes part of the next line", async () => {
  const { root } = fixture({ "blank-first.md": `\n${"x".repeat(100)}\n`, "two.md": `\n\n${"y".repeat(100)}` });
  assert.deepEqual(await readWorktreeFile(root, "blank-first.md", 20), { ok: true, text: "", truncated: true });
  assert.deepEqual(fileText(Buffer.from(`\n${"z".repeat(50)}`), 20, false), { text: "", truncated: true }, "a complete read cut the same way");
  assert.deepEqual(fileText(Buffer.from("x".repeat(50)), 20, false), { text: "x".repeat(20), truncated: true }, "no boundary: one long line still contributes");
  const result = await gatherRepositoryFiles(root, options({ include: [{ path: "blank-first.md", maxBytes: 20 }, { path: "two.md", maxBytes: 20 }] }), never);
  assert.deepEqual(result?.guidance, [], "a cut to nothing is no entry");
  assert.equal(result?.truncated, true, "but the reply still says content was cut");
  assert.doesNotMatch(JSON.stringify(result), /x{5}|y{5}/);
});

test("a CRLF separator just past the cap keeps the line it ends, and a cut leaves no carriage return", async () => {
  const crlf = "one\r\ntwo\r\nthree";
  const { root } = fixture({ "crlf.md": crlf, "lf.md": "one\ntwo\nthree" });
  // A cap of 8 lands just before the second CRLF, as one of 7 lands just before the second LF.
  assert.deepEqual(await readWorktreeFile(root, "crlf.md", 8), { ok: true, text: "one\r\ntwo", truncated: true });
  assert.deepEqual(await readWorktreeFile(root, "lf.md", 7), { ok: true, text: "one\ntwo", truncated: true });
  // Between the carriage return and the line feed: the first line, without its carriage return.
  assert.deepEqual(await readWorktreeFile(root, "crlf.md", 4), { ok: true, text: "one", truncated: true });
  // Inside the second line: back to the first, again without its carriage return.
  assert.deepEqual(await readWorktreeFile(root, "crlf.md", 7), { ok: true, text: "one", truncated: true });
  // Both separator bytes past the cap: the line keeps a carriage return of its own.
  const { root: own } = fixture({ "cr.md": "first\r\r\nsecond" });
  assert.deepEqual(await readWorktreeFile(own, "cr.md", 6), { ok: true, text: "first\r", truncated: true });
  // A cap one byte later lands between that CRLF's CR and LF: the separator's CR goes, the line's stays.
  assert.deepEqual(await readWorktreeFile(own, "cr.md", 7), { ok: true, text: "first\r", truncated: true });
  // A complete read cut by the cap follows the same rule.
  assert.deepEqual(fileText(Buffer.from(`${crlf}�`), 8, false), { text: "one\r\ntwo", truncated: true });
  assert.equal(boundedReadBytes(8), 8 + 3 + 2, "the read asks for the cap, a byte order mark and the two-byte lookahead");
});

test("a whole file whose replacement characters outgrow the cap is cut, never reported empty", async () => {
  // Four bytes on disk, read whole: "\n" then two invalid bytes, which decode to seven bytes.
  const { root } = fixture({ "invalid.md": Buffer.from([0x0a, 0xff, 0xfe]) });
  assert.deepEqual(await readWorktreeFile(root, "invalid.md", 4), { ok: true, text: "", truncated: true });
  const result = await gatherRepositoryFiles(root, options({ include: [{ path: "invalid.md", maxBytes: 4 }] }), never);
  assert.deepEqual(result?.guidance, []);
  assert.equal(result?.truncated, true);
  assert.deepEqual(result?.notes, ['Skipped include 1 "invalid.md" (cut to nothing at its 4-byte cap).']);
});

test("an include path longer than an entry id is skipped unread, and the other entries stay valid", async () => {
  const { root } = fixture({ "AGENTS.md": "agents\n" });
  const long = Array.from({ length: 6 }, () => "d".repeat(100)).join("/");
  const opened: string[] = [];
  const fs: RepositoryFilesFs = { ...NODE_REPOSITORY_FILES_FS, open: async (target, flags) => { opened.push(target); return NODE_REPOSITORY_FILES_FS.open(target, flags); } };
  const result = await gatherRepositoryFiles(root, options({ include: [{ path: long }, { path: "AGENTS.md" }] }), never, fs);
  assert.ok(ShapingResultSchema.safeParse(result).success, "the reply is valid");
  assert.deepEqual(result?.guidance.map((entry) => entry.id), ["AGENTS.md"]);
  assert.equal(result?.notes?.length, 1);
  assert.match(result!.notes![0]!, /\(path longer than 512 characters, the limit on an entry's id\)\.$/);
  assert.deepEqual(opened, [join(root, "AGENTS.md")], "the long path was never opened");
});

test("a valid facts file becomes repo.facts; anything else is a note and no facts", async () => {
  const many = Object.fromEntries(Array.from({ length: SHAPING_LIMITS.facts + 1 }, (_, i) => [`k${i}`, "v"]));
  const { root } = fixture({
    "facts.json": JSON.stringify({ language: "python", framework: ["django", "celery"] }),
    "list.json": "[]",
    "nested.json": JSON.stringify({ language: { name: "python" } }),
    "number.json": JSON.stringify({ port: 8080 }),
    "too-many.json": JSON.stringify(many),
    "broken.json": "{ not json",
    "null.json": "null",
    "big.json": JSON.stringify({ blob: "x".repeat(70 * 1024) }),
  });
  const valid = await gatherRepositoryFiles(root, options({ facts: "facts.json" }), never);
  assert.deepEqual(valid?.repo, { facts: { language: "python", framework: ["django", "celery"] } });
  assert.equal(valid?.notes, undefined);
  for (const name of ["list.json", "nested.json", "number.json", "too-many.json", "broken.json", "null.json", "big.json"]) {
    const result = await gatherRepositoryFiles(root, options({ facts: name }), never);
    assert.equal(result?.repo, undefined, name);
    assert.equal(result?.notes?.length, 1, name);
    const why = name === "big.json"
      ? "larger than 64 KiB once decoded, so no facts"
      : "not a flat JSON object of strings or string lists with at most 64 names, so no facts";
    assert.deepEqual(result?.notes, [`Skipped the facts file "${name}" (${why}).`], name);
  }
  const missing = await gatherRepositoryFiles(root, options({ facts: "absent.json", summary: "absent.md" }), never);
  assert.deepEqual(missing?.notes, ['Skipped the summary "absent.md" (missing).', 'Skipped the facts file "absent.json" (missing).']);
});

test("the limits: at most 16 includes of at most 16 KiB each, and notes stay within the reply's cap", async () => {
  const definition = (include: unknown[]) => ShaperSchema.safeParse({
    id: "files", label: "Files", stage: "gather", transport: { type: "builtin", builtin: "repository-files", options: { include } },
  });
  assert.equal(definition(Array.from({ length: 16 }, (_, i) => ({ path: `f${i}` }))).success, true);
  assert.equal(definition(Array.from({ length: 17 }, (_, i) => ({ path: `f${i}` }))).success, false);
  assert.equal(definition([{ path: "a", maxBytes: SHAPING_LIMITS.entryBytes + 1 }]).success, false);
  assert.ok(16 <= SHAPING_LIMITS.replyEntries, "a full include list can never be refused for its entry count");

  const { root } = fixture({ "big.md": "y\n".repeat(20_000) });
  const big = await readWorktreeFile(root, "big.md", SHAPING_LIMITS.entryBytes);
  assert.ok(big.ok && big.truncated && utf8Length(big.text) <= SHAPING_LIMITS.entryBytes);

  // The most a valid config can skip: 16 includes, the summary and the facts file, with paths as
  // long as a note quotes. Every skip keeps its path and reason, and the reply stays valid.
  // Directories of 100 characters each, so no one name passes the filesystem's limit.
  const long = (tag: string) => `${tag}/${Array.from({ length: 3 }, () => "p".repeat(100)).join("/")}`;
  const paths = [...Array.from({ length: 16 }, (_, i) => long(`absent-${i}`)), long("summary"), long("facts")];
  const all = await gatherRepositoryFiles(root, options({
    include: paths.slice(0, 16).map((path) => ({ path })), summary: paths[16], facts: paths[17],
  }), never);
  assert.ok(all?.notes && all.notes.length <= SHAPING_LIMITS.replyNotes);
  assert.ok(all.notes.every((note) => note.length <= SHAPING_LIMITS.replyNoteChars));
  const said = all.notes.join(" ");
  for (const path of paths) {
    const quoted = quotedPath(path);
    assert.ok(quoted.length <= 200 + 5, "within its bound, with the quotes and the ellipsis");
    assert.ok(quoted.startsWith(JSON.stringify(path.slice(0, 100)).slice(0, -1)) && quoted.endsWith(`${"p".repeat(97)}"`));
    assert.ok(said.includes(`${quoted} (missing).`), path.slice(0, 12));
  }
  assert.equal(said.match(/Skipped /g)?.length, 18, "18 skips, none reduced to a count");
  assert.ok(ShapingResultSchema.safeParse(all).success);
  assert.deepEqual(skipNotes(["a", "b"]), ["a", "b"], "one note per skip while they fit the cap");
  // Short sentences past the cap share notes in order.
  const many = Array.from({ length: 18 }, (_, i) => `Skipped "f${i}" (missing).`);
  assert.deepEqual(skipNotes(many), [many.join(" ")]);
});

test("a byte order mark never counts against a file's cap", async () => {
  const bom = Buffer.from([0xef, 0xbb, 0xbf]);
  // A facts object of exactly 64 KiB of JSON, every value within its own limit.
  const facts: Record<string, string> = Object.fromEntries(Array.from({ length: SHAPING_LIMITS.facts }, (_, i) => [`k${String(i).padStart(2, "0")}`, ""]));
  let room = 64 * 1024 - Buffer.byteLength(JSON.stringify(facts));
  for (const name of Object.keys(facts)) {
    const take = Math.min(room, SHAPING_LIMITS.factValueChars);
    facts[name] = "v".repeat(take);
    room -= take;
  }
  const json = JSON.stringify(facts);
  assert.equal(Buffer.byteLength(json), 64 * 1024);
  const { root } = fixture({
    "facts.json": Buffer.concat([bom, Buffer.from(json)]),
    "ten.md": Buffer.concat([bom, Buffer.from("0123456789")]),
    "eleven.md": Buffer.concat([bom, Buffer.from("01234\n56789")]),
  });
  const result = await gatherRepositoryFiles(root, options({ facts: "facts.json" }), never);
  assert.equal(result?.notes, undefined, "64 KiB of JSON behind a mark is whole");
  assert.deepEqual(result?.repo?.facts, facts);
  assert.deepEqual(await readWorktreeFile(root, "ten.md", 10), { ok: true, text: "0123456789", truncated: false });
  assert.deepEqual(await readWorktreeFile(root, "eleven.md", 10), { ok: true, text: "01234", truncated: true }, "one byte over the cap is still cut");
  assert.deepEqual(contentWithinCap(Buffer.concat([bom, Buffer.from("abc")]), 3), { bytes: Buffer.from("abc"), exceeded: false });
});

test("an incomplete UTF-8 sequence at the true end of a file is replaced, and one at a cut is dropped", async () => {
  // é is 0xC3 0xA9: a file ending in a lone 0xC3 is malformed, not cut.
  const object = Buffer.from(JSON.stringify({ language: "python" }));
  const { root } = fixture({ "facts.json": Buffer.concat([object, Buffer.from([0xc3])]), "tail.md": Buffer.from([0x61, 0x0a, 0x62, 0xc3]) });
  assert.deepEqual(await readWorktreeFile(root, "tail.md", 1024), { ok: true, text: "a\nb�", truncated: false });
  const result = await gatherRepositoryFiles(root, options({ facts: "facts.json" }), never);
  assert.equal(result?.repo, undefined, "trailing malformed bytes never let the valid prefix through as facts");
  assert.match(result!.notes![0]!, /^Skipped the facts file "facts\.json" \(not a flat JSON object/);
  // At a cut, the bytes after the cap are still in the file: the partial character is dropped.
  assert.deepEqual(fileText(Buffer.from("aé"), 2, true), { text: "a", truncated: true });
  assert.deepEqual(fileText(Buffer.from([0x61, 0xc3]), 4, false), { text: "a�", truncated: false }, "U+FFFD is three bytes, within a cap of four");
});

test("a file whose capped prefix is white space is cut, not empty: no entry, and a facts file still reports its size", async () => {
  const { root } = fixture({
    "spaced.md": `${" ".repeat(64)}\n${"text".repeat(8)}\n`,
    "SUMMARY.md": `${"\n".repeat(5000)}summary\n`,
    "facts.json": `${" ".repeat(70 * 1024)}{"language":"python"}`,
  });
  const read = await readWorktreeFile(root, "spaced.md", 32);
  assert.ok(read.ok, "not reported empty");
  assert.equal(read.truncated, true);
  const result = await gatherRepositoryFiles(root, options({ include: [{ path: "spaced.md", maxBytes: 32 }], summary: "SUMMARY.md", facts: "facts.json" }), never);
  assert.deepEqual(result?.guidance, [], "a blank cut is no context");
  assert.equal(result?.truncated, true, "a blank cut still marks the reply truncated");
  const summaryOnly = await gatherRepositoryFiles(root, options({ summary: "SUMMARY.md" }), never);
  assert.deepEqual([summaryOnly?.repo, summaryOnly?.truncated], [undefined, undefined], "a summary cut to nothing is noted, not a cut of the section");
  assert.deepEqual(summaryOnly?.notes, [`Skipped the summary "SUMMARY.md" (cut to nothing at its ${SHAPING_LIMITS.summaryBytes}-byte cap).`]);
  assert.equal(result?.repo, undefined);
  assert.deepEqual(result?.notes, [
    // The summary's note leads: it is the only record that the summary was cut.
    `Skipped the summary "SUMMARY.md" (cut to nothing at its ${SHAPING_LIMITS.summaryBytes}-byte cap).`,
    'Skipped include 1 "spaced.md" (cut to nothing at its 32-byte cap).',
    'Skipped the facts file "facts.json" (larger than 64 KiB once decoded, so no facts).',
  ]);
  assert.ok(result!.notes!.every((note) => !note.includes("(empty)")));
});

test("a skipped path of control characters is quoted within its bound, so the reply and its read entries stay valid", async () => {
  // Every \u0001 escapes to six characters: a raw 200-character clip would quote 1,200.
  const control = "\u0001".repeat(100);
  const path = (tag: string) => `${tag}/${control}/${control}/${control}`;
  const { root } = fixture({ "AGENTS.md": "read this\n" });
  const paths = [...Array.from({ length: 15 }, (_, i) => path(`absent-${i}`)), path("summary"), path("facts")];
  const result = await gatherRepositoryFiles(root, options({
    include: [{ path: "AGENTS.md" }, ...paths.slice(0, 15).map((entry) => ({ path: entry }))], summary: paths[15], facts: paths[16],
  }), never);
  assert.ok(ShapingResultSchema.safeParse(result).success, "the reply is valid");
  assert.deepEqual(result?.guidance.map((entry) => entry.id), ["AGENTS.md"], "the file that was read keeps its entry");
  assert.ok(result!.notes!.length <= SHAPING_LIMITS.replyNotes);
  assert.ok(result!.notes!.every((note) => note.length <= SHAPING_LIMITS.replyNoteChars));
  assert.equal(result!.notes!.join(" ").match(/Skipped /g)?.length, 17, "every skip is still named");

  // The escaped form is what is bounded, and the cut never splits an escape or a surrogate pair.
  const quoted = quotedPath(control.repeat(3));
  assert.equal(quoted, `"${"\\u0001".repeat(16)}...${"\\u0001".repeat(17)}"`);
  assert.equal(quotedPath("😀".repeat(150)), `"${"😀".repeat(50)}...${"😀".repeat(50)}"`);
  // Two long paths under one deep directory keep their file names, so their notes differ.
  const deep = Array.from({ length: 4 }, () => "d".repeat(80)).join("/");
  const [first, second] = [quotedPath(`${deep}/first.md`), quotedPath(`${deep}/second.md`)];
  assert.notEqual(first, second);
  assert.ok(first.endsWith('/first.md"') && second.endsWith('/second.md"'));
  // Two long paths that share their start and their last 100 characters quote alike, so each
  // include note names its position too, and the two skips still read differently.
  const shared = "s".repeat(150);
  const [left, right] = [`${deep}/a-${shared}.md`, `${deep}/b-${shared}.md`];
  assert.equal(quotedPath(left), quotedPath(right), "the quotes alone cannot tell them apart");
  const twins = await gatherRepositoryFiles(fixture().root, options({ include: [{ path: left }, { path: right }] }), never);
  assert.deepEqual(twins?.notes, [
    `Skipped include 1 ${quotedPath(left)} (missing).`,
    `Skipped include 2 ${quotedPath(right)} (missing).`,
  ]);
  assert.equal(quotedPath('a "b" \\ c'), JSON.stringify('a "b" \\ c'), "a short path is quoted whole, as JSON");
  // Both caps are enforced even for sentences no gatherer writes: none longer than a note, never more than the count.
  const huge = Array.from({ length: 40 }, (_, i) => `${i}`.padEnd(1500, "x"));
  const packed = skipNotes(huge);
  assert.equal(packed.length, SHAPING_LIMITS.replyNotes);
  assert.ok(packed.every((note) => note.length <= SHAPING_LIMITS.replyNoteChars));
});

/** The real filesystem, with a hook before or after chosen calls. */
function seam(hooks: {
  afterLstat?: (target: string, call: number) => void;
  beforeOpen?: (target: string) => void;
  afterOpen?: (target: string) => void;
  afterFstat?: () => void;
}): RepositoryFilesFs & { opened: string[] } {
  let lstats = 0;
  const opened: string[] = [];
  return {
    opened,
    realpath: (target) => NODE_REPOSITORY_FILES_FS.realpath(target),
    async lstat(target) {
      const info = await NODE_REPOSITORY_FILES_FS.lstat(target);
      hooks.afterLstat?.(target, ++lstats);
      return info;
    },
    async open(target, flags) {
      hooks.beforeOpen?.(target);
      opened.push(target);
      const handle = await NODE_REPOSITORY_FILES_FS.open(target, flags);
      hooks.afterOpen?.(target);
      return {
        ...handle,
        async stat() {
          const info = await handle.stat();
          hooks.afterFstat?.();
          return info;
        },
      };
    },
  };
}

test("a file swapped for a link out of the worktree after its path was resolved is refused", async () => {
  const { root, outside } = fixture({ "AGENTS.md": "inside\n" }, { "secret.md": "outside text\n" });
  const target = join(root, "AGENTS.md");
  const fs = seam({
    afterLstat(at, call) {
      if (call !== 1 || at !== target) return;
      unlinkSync(target);
      symlinkSync(join(outside, "secret.md"), target);
    },
  });
  const read = await readWorktreeFile(root, "AGENTS.md", 1024, fs);
  assert.equal(read.ok, false);
  assert.equal(fs.opened.length, 1, "the open itself refused the link");
});

test("a directory on the way swapped for a link out of the worktree while the open runs is refused", async () => {
  const { root, outside } = fixture({ "docs/guide.md": "inside\n" }, { "docs/guide.md": "outside text\n" });
  const fs = seam({
    beforeOpen() {
      renameSync(join(root, "docs"), join(root, "docs-moved"));
      symlinkSync(join(outside, "docs"), join(root, "docs"));
    },
  });
  // The open follows the swapped directory and returns the outside file's handle: the identity
  // check is what refuses it, before a byte is read.
  assert.deepEqual(await readWorktreeFile(root, "docs/guide.md", 1024, fs), { ok: false, skip: "outside-worktree" });
  assert.equal(fs.opened.length, 1);
});

test("a file that grows past the limit while it is read is cut off at the limit", async () => {
  const { root } = fixture({ "growing.md": "a\n" });
  const fs = seam({ afterFstat: () => appendFileSync(join(root, "growing.md"), "b\n".repeat(10_000)) });
  const read = await readWorktreeFile(root, "growing.md", 100, fs);
  assert.ok(read.ok);
  assert.equal(read.truncated, true);
  assert.ok(utf8Length(read.text) <= 100);
});

/**
 * Both named-pipe reads, run in a child process. An open that waits for a writer never returns,
 * and nothing in the process that made it can release it, so the reads run where the test can
 * kill them: the child is killed at its timeout, and the test fails instead of hanging. Nothing
 * is decided by timing inside the reads themselves.
 */
const FIFO_CHILD = `
const m = await import(process.env.SHAPING_READER_URL);
const { unlinkSync } = await import("node:fs");
const { execFileSync } = await import("node:child_process");
const { join } = await import("node:path");
const root = process.env.SHAPING_FIFO_ROOT;
const base = m.NODE_REPOSITORY_FILES_FS;
const counting = (opened, hooks = {}) => ({
  ...base,
  async lstat(target) { const info = await base.lstat(target); hooks.afterLstat?.(target); return info; },
  async open(target, flags) { opened.push(target); return base.open(target, flags); },
});
const presentOpened = [];
const present = await m.readWorktreeFile(root, "pipe", 1024, counting(presentOpened));
const target = join(root, "notes.md");
let lstats = 0;
const swappedOpened = [];
const swapped = await m.readWorktreeFile(root, "notes.md", 1024, counting(swappedOpened, {
  afterLstat(at) { if (++lstats === 1 && at === target) { unlinkSync(target); execFileSync("mkfifo", [target]); } },
}));
process.stdout.write(JSON.stringify({ present, presentOpened: presentOpened.length, swapped, swappedOpened: swappedOpened.length }));
`;

test("a named pipe with no writer is skipped at once, there from the start or swapped in after the lookup", async () => {
  const { root } = fixture({ "notes.md": "regular\n" });
  mkfifo(join(root, "pipe"));
  const reader = new URL("../src/server/shaping/builtin/repository-files.ts", import.meta.url).href;
  const run = await new Promise<{ stdout: string; stderr: string; error: (Error & { killed?: boolean }) | null }>((done) => {
    execFile(process.execPath, ["--import", "tsx", "--input-type=module", "-e", FIFO_CHILD], {
      cwd: fileURLToPath(new URL("..", import.meta.url)),
      env: { ...process.env, SHAPING_READER_URL: reader, SHAPING_FIFO_ROOT: root },
      // Generous for a busy runner starting tsx: the reads themselves take milliseconds.
      timeout: 30_000, killSignal: "SIGKILL",
    }, (error, stdout, stderr) => done({ stdout, stderr, error }));
  });
  // Killed only at the timeout: an open waited for a writer. Any other failure, such as a child that
  // could not load tsx, is reported by the next assertion, with its stderr.
  assert.notEqual(run.error?.killed, true, "an open waited for a writer, so the child was killed at its timeout");
  assert.equal(run.error, null, run.stderr);
  assert.deepEqual(JSON.parse(run.stdout), {
    present: { ok: false, skip: "not-a-regular-file" },
    presentOpened: 0,
    swapped: { ok: false, skip: "not-a-regular-file" },
    swappedOpened: 1,
  }, "a pipe there from the start is never opened; one swapped in is opened without blocking and refused on the handle");
});

test("a signal stops the run between files", async () => {
  const { root } = fixture({ "one.md": "one\n", "two.md": "two\n" });
  const stop = new AbortController();
  const fs = seam({ afterOpen: () => stop.abort() });
  const options_ = options({ include: [{ path: "one.md" }, { path: "two.md" }], summary: "one.md" });
  assert.equal(await gatherRepositoryFiles(root, options_, stop.signal, fs), null);
  assert.deepEqual(fs.opened, [join(root, "one.md")], "the second file was never opened");

  const request = gatherRequest(root);
  const reply = await callRepositoryFiles(request, options_, { signal: AbortSignal.abort() });
  assert.equal(reply.kind, "timed_out");
});

test("the gate runs one call at a time, and a waiter stopped before its turn starts nothing", async () => {
  const gate = new FsGate();
  let release!: () => void;
  const held = gate.run(() => new Promise<string>((done) => { release = () => done("first"); }));
  let started = 0;
  const stop = new AbortController();
  const stoppedWaiter = gate.run(async () => { started++; return "never"; }, stop.signal);
  const patientWaiter = gate.run(async () => { started++; return "second"; });
  await new Promise((done) => setImmediate(done));
  assert.equal(gate.queued, 2, "both wait while the first call holds the gate");
  stop.abort();
  await assert.rejects(stoppedWaiter, CallStopped);
  assert.equal(gate.queued, 1, "a stopped waiter leaves the queue at once");
  release();
  assert.equal(await held, "first");
  assert.equal(await patientWaiter, "second");
  assert.equal(started, 1, "the stopped waiter's call never started");
  assert.equal(gate.queued, 0);
  await assert.rejects(gate.run(async () => "late", AbortSignal.abort()), CallStopped, "an already-stopped call never starts");

  // A release wakes the first waiter. If that waiter was stopped in the meantime, it passes the
  // turn on as it leaves, so the waiter behind it is not stranded on a gate nobody holds.
  // The front waiter's signal becomes stopped exactly as the release wakes it: the gate removes its
  // abort listener when it wakes a waiter, so that is when this signal flips.
  let releaseAgain!: () => void;
  const holding = gate.run(() => new Promise<void>((done) => { releaseAgain = done; }));
  const wokenThenStopped = { aborted: false, addEventListener() {}, removeEventListener() { this.aborted = true; } };
  const front = gate.run(async () => "front", wokenThenStopped as unknown as AbortSignal);
  const back = gate.run(async () => "back");
  await new Promise((done) => setImmediate(done));
  assert.equal(gate.queued, 2);
  releaseAgain();
  await holding;
  await assert.rejects(front, CallStopped);
  assert.equal(await back, "back", "the waiter behind a stopped one still gets its turn");
  assert.equal(gate.queued, 0);
});

test("concurrent reads keep one filesystem call in flight daemon-wide, and a read stuck behind a hung call gives up", async () => {
  const { root } = fixture(Object.fromEntries(Array.from({ length: 6 }, (_, i) => [`f${i}.md`, `file ${i}\n`])));
  let inFlight = 0;
  let most = 0;
  let closing = 0;
  let mostClosing = 0;
  const tracked = <T,>(op: () => Promise<T>) => async () => {
    inFlight++;
    most = Math.max(most, inFlight);
    try { return await op(); } finally { inFlight--; }
  };
  const counting: RepositoryFilesFs = {
    realpath: (target) => tracked(() => NODE_REPOSITORY_FILES_FS.realpath(target))(),
    lstat: (target) => tracked(() => NODE_REPOSITORY_FILES_FS.lstat(target))(),
    async open(target, flags) {
      const handle = await tracked(() => NODE_REPOSITORY_FILES_FS.open(target, flags))();
      return {
        read: ((...args: Parameters<typeof handle.read>) => tracked(() => handle.read(...args))()) as typeof handle.read,
        stat: () => tracked(() => handle.stat())(),
        close: async () => {
          closing++;
          mostClosing = Math.max(mostClosing, closing);
          try { return await handle.close(); } finally { closing--; }
        },
      };
    },
  };
  const reads = await Promise.all(Array.from({ length: 6 }, (_, i) => readWorktreeFile(root, `f${i}.md`, 1024, counting)));
  assert.deepEqual(reads.map((read) => read.ok && read.text), Array.from({ length: 6 }, (_, i) => `file ${i}\n`));
  assert.equal(most, 1, "never more than one lookup, open, stat or read on the worker pool at once");
  assert.equal(mostClosing, 1, "and never more than one close: two threads at most, whatever the mount does");

  // A lookup on a hung mount holds the gate. A read behind it waits without starting anything, and
  // its deadline releases it as stopped.
  let unhang!: () => void;
  let lookups = 0;
  const hung: RepositoryFilesFs = {
    ...NODE_REPOSITORY_FILES_FS,
    // Only the first lookup hangs: the mount answers again once it is released.
    realpath: (target) => (++lookups === 1
      ? new Promise((done) => { unhang = () => done(NODE_REPOSITORY_FILES_FS.realpath(target)); })
      : NODE_REPOSITORY_FILES_FS.realpath(target)),
  };
  const stuck = readWorktreeFile(root, "f0.md", 1024, hung);
  try {
    await new Promise((done) => setImmediate(done));
    let calls = 0;
    const behind: RepositoryFilesFs = { ...NODE_REPOSITORY_FILES_FS, realpath: (target) => { calls++; return NODE_REPOSITORY_FILES_FS.realpath(target); } };
    const deadline = new AbortController();
    const waiting = readWorktreeFile(root, "f1.md", 1024, behind, deadline.signal);
    await new Promise((done) => setImmediate(done));
    assert.equal(REPOSITORY_FILES_GATE.queued, 1);
    deadline.abort();
    assert.deepEqual(await waiting, { ok: false, stopped: true });
    assert.equal(calls, 0, "it never reached the filesystem");
  } finally {
    unhang();
  }
  assert.equal((await stuck).ok, true, "the hung call finishes once its mount answers");
  assert.equal(REPOSITORY_FILES_GATE.queued, 0);
});

test("a stopped run closes its file at once, though another run's lookup is stalled on a hung mount", async () => {
  const { root } = fixture({ "open.md": "open\n", "hung.md": "hung\n" });
  let unhang: (() => void) | undefined;
  let hungRun: Promise<unknown> | undefined;
  const deadline = new AbortController();
  let closes = 0;
  // Run B: its first lookup hangs until released.
  let lookups = 0;
  const hangingFs: RepositoryFilesFs = {
    ...NODE_REPOSITORY_FILES_FS,
    realpath: (target) => (++lookups === 1
      ? new Promise((done) => { unhang = () => done(NODE_REPOSITORY_FILES_FS.realpath(target)); })
      : NODE_REPOSITORY_FILES_FS.realpath(target)),
  };
  // Run A: while it checks its open handle, run B starts and queues for the gate, and A's deadline
  // passes. A then stops with its file open, while B's lookup holds the gate.
  const openFs: RepositoryFilesFs = {
    ...NODE_REPOSITORY_FILES_FS,
    async open(target, flags) {
      const handle = await NODE_REPOSITORY_FILES_FS.open(target, flags);
      return {
        read: handle.read,
        close: () => { closes++; return handle.close(); },
        async stat() {
          const info = await handle.stat();
          hungRun = readWorktreeFile(root, "hung.md", 1024, hangingFs);
          deadline.abort();
          return info;
        },
      };
    },
  };
  try {
    const first = readWorktreeFile(root, "open.md", 1024, openFs, deadline.signal);
    const outcome = await Promise.race([first, new Promise((done) => setTimeout(() => done("still waiting to close"), 2_000))]);
    assert.deepEqual(outcome, { ok: false, stopped: true }, "the stopped run finished: its close did not wait for the stalled lookup");
    assert.equal(closes, 1, "and its file was closed");
    assert.ok(unhang, "the other run's lookup really was stalled on the gate while that happened");
  } finally {
    unhang?.();
  }
  assert.equal(((await hungRun) as { ok: boolean }).ok, true);
});

test("a stalled close holds the one handle slot, so later runs open nothing and leave at their deadline", async () => {
  const { root } = fixture({ "a.md": "a\n", "b.md": "b\n", "c.md": "c\n" });
  let unstall: (() => void) | undefined;
  // Run A's close never returns until released: a mount that hung while the file was open.
  const stallingClose: RepositoryFilesFs = {
    ...NODE_REPOSITORY_FILES_FS,
    async open(target, flags) {
      const handle = await NODE_REPOSITORY_FILES_FS.open(target, flags);
      return {
        read: handle.read, stat: handle.stat,
        close: () => new Promise<void>((done) => { unstall = () => { void handle.close().then(done); }; }),
      };
    },
  };
  let opens = 0;
  const countingOpens: RepositoryFilesFs = { ...NODE_REPOSITORY_FILES_FS, open: (target, flags) => { opens++; return NODE_REPOSITORY_FILES_FS.open(target, flags); } };
  const runA = readWorktreeFile(root, "a.md", 1024, stallingClose);
  try {
    while (!unstall) await new Promise((done) => setImmediate(done));
    assert.equal(REPOSITORY_FILES_HANDLE_SLOT.held, true, "A's stalled close still holds the slot");
    // Every later run, retries included, waits for the slot instead of opening another descriptor.
    const deadlines = [new AbortController(), new AbortController()];
    const later = [
      readWorktreeFile(root, "b.md", 1024, countingOpens, deadlines[0]!.signal),
      readWorktreeFile(root, "c.md", 1024, countingOpens, deadlines[1]!.signal),
    ];
    await new Promise((done) => setTimeout(done, 50));
    assert.equal(REPOSITORY_FILES_HANDLE_SLOT.queued, 2, "both are waiting for the slot");
    for (const deadline of deadlines) deadline.abort();
    assert.deepEqual(await Promise.all(later), [{ ok: false, stopped: true }, { ok: false, stopped: true }]);
    assert.equal(opens, 0, "neither opened a file: at most one descriptor however long the close hangs");
    assert.equal(REPOSITORY_FILES_HANDLE_SLOT.queued, 0);
  } finally {
    unstall?.();
  }
  assert.equal((await runA).ok, true, "A finishes once its close returns");
  assert.equal(REPOSITORY_FILES_HANDLE_SLOT.held, false, "and gives the slot back");
  assert.deepEqual(await readWorktreeFile(root, "b.md", 1024), { ok: true, text: "b\n", truncated: false }, "the next run opens normally");
});

test("a signal that fires during a file's lookup or its identity checks starts no new I/O for it", async () => {
  const { root } = fixture({ "one.md": "one\n" });
  /** The real filesystem, counting opens, reads and closes, with `stop` fired at a chosen point. */
  const counted = (stopAt: "lookup" | "identity") => {
    const stop = new AbortController();
    const seen = { opens: 0, reads: 0, closes: 0 };
    const fs: RepositoryFilesFs = {
      realpath: (target) => NODE_REPOSITORY_FILES_FS.realpath(target),
      async lstat(target) {
        const info = await NODE_REPOSITORY_FILES_FS.lstat(target);
        if (stopAt === "lookup") stop.abort();
        return info;
      },
      async open(target, flags) {
        seen.opens++;
        const handle = await NODE_REPOSITORY_FILES_FS.open(target, flags);
        return {
          read: ((...args: Parameters<typeof handle.read>) => { seen.reads++; return handle.read(...args); }) as typeof handle.read,
          close: () => { seen.closes++; return handle.close(); },
          async stat() {
            const info = await handle.stat();
            if (stopAt === "identity") stop.abort();
            return info;
          },
        };
      },
    };
    return { stop, seen, fs };
  };

  // A lookup that returns after the deadline: the file is never opened.
  const lookup = counted("lookup");
  assert.deepEqual(await readWorktreeFile(root, "one.md", 1024, lookup.fs, lookup.stop.signal), { ok: false, stopped: true });
  assert.deepEqual(lookup.seen, { opens: 0, reads: 0, closes: 0 });

  // The deadline passes while the opened handle is checked: nothing is read, and the handle is closed.
  const identity = counted("identity");
  assert.deepEqual(await readWorktreeFile(root, "one.md", 1024, identity.fs, identity.stop.signal), { ok: false, stopped: true });
  assert.deepEqual(identity.seen, { opens: 1, reads: 0, closes: 1 });

  // Every point: stopped as the Nth filesystem call returns, the reader starts no other call but
  // the handle's close. Unstopped, the calls are realpath, lstat, open, stat, realpath, lstat, read.
  const recording = (stopAfter: number) => {
    const stop = new AbortController();
    const calls: string[] = [];
    const note = (name: string) => { calls.push(name); if (calls.length === stopAfter) stop.abort(); };
    const fs: RepositoryFilesFs = {
      async realpath(target) { const value = await NODE_REPOSITORY_FILES_FS.realpath(target); note("realpath"); return value; },
      async lstat(target) { const info = await NODE_REPOSITORY_FILES_FS.lstat(target); note("lstat"); return info; },
      async open(target, flags) {
        const handle = await NODE_REPOSITORY_FILES_FS.open(target, flags);
        note("open");
        return {
          read: (async (...args: Parameters<typeof handle.read>) => { const result = await handle.read(...args); note("read"); return result; }) as typeof handle.read,
          close: () => { calls.push("close"); return handle.close(); },
          async stat() { const info = await handle.stat(); note("stat"); return info; },
        };
      },
    };
    return { stop, calls, fs };
  };
  const whole = recording(Infinity);
  assert.equal((await readWorktreeFile(root, "one.md", 1024, whole.fs, whole.stop.signal)).ok, true);
  const unstopped = whole.calls.filter((call) => call !== "close");
  assert.deepEqual(unstopped.slice(0, 6), ["realpath", "lstat", "open", "stat", "realpath", "lstat"]);
  for (let at = 1; at < unstopped.length; at++) {
    const run = recording(at);
    assert.deepEqual(await readWorktreeFile(root, "one.md", 1024, run.fs, run.stop.signal), { ok: false, stopped: true }, `stopped after call ${at}`);
    const opened = run.calls.slice(0, at).includes("open");
    assert.deepEqual(run.calls, [...unstopped.slice(0, at), ...(opened ? ["close"] : [])], `nothing starts after call ${at} (${unstopped[at - 1]})`);
  }
  // The worktree's own lookups: a stop as its realpath returns starts no lstat.
  const rootRun = recording(1);
  assert.equal((await callRepositoryFiles(gatherRequest(root), options({ include: [{ path: "one.md" }] }), { signal: rootRun.stop.signal }, rootRun.fs)).kind, "timed_out");
  assert.deepEqual(rootRun.calls, ["realpath"]);

  // The gatherer stops there too, with no skip recorded for the file it did not read.
  const gathered = counted("identity");
  assert.equal(await gatherRepositoryFiles(root, options({ include: [{ path: "one.md" }] }), gathered.stop.signal, gathered.fs), null);
  assert.deepEqual(gathered.seen, { opens: 1, reads: 0, closes: 1 });
});

const filesShaper = (opts: Record<string, unknown>, extra: Record<string, unknown> = {}) => ShaperSchema.parse({
  id: "files", label: "Repository files", stage: "gather", transport: { type: "builtin", builtin: "repository-files", options: opts }, ...extra,
});
function gatherRequest(path: string | undefined, stage: "gather" | "select" = "gather"): ShapingRequest {
  return ShapingRequestSchema.parse({
    protocol: SHAPING_PROTOCOL, stage, task: "t", repo: { name: "billing-api", ...(path ? { path } : {}) },
    context: {
      taskId: null, title: "t", kind: "ship", harness: null, runtime: null, afterWork: null, labels: [], priority: null,
      repositories: [{ slot: "repo-01", name: "billing-api", role: "primary", branch: null, baseSha: null }],
      target: "repo-01", caller: { user: null, agent: null, conversation: null },
    },
    limits: { maxBytes: 16384, deadlineMs: 5000 },
  });
}
const ctx = (): TransportContext => ({
  deadline: Date.now() + 5000, timeoutMs: 5000, signal: new AbortController().signal,
  scope: { shared: new Map(), defer() {} }, root: null, trace: null, workUnitId: null,
});

test("the builtin transport dispatches by id, and answers unavailable off its stage or without a worktree", async () => {
  const { root } = fixture({ "AGENTS.md": "agents\n" });
  const shaper = filesShaper({ include: [{ path: "AGENTS.md" }] });
  const reply = await callBuiltin(gatherRequest(root), shaper as Parameters<typeof callBuiltin>[1], ctx());
  assert.equal(reply.kind, "data");
  assert.deepEqual((reply as { data: { guidance: unknown[] } }).data.guidance.length, 1);

  // The schema refuses a built-in off its stage; the transport refuses one that got past it anyway.
  const offStage = { ...shaper, stage: "select" } as Parameters<typeof callBuiltin>[1];
  assert.deepEqual(await callBuiltin(gatherRequest(root, "select"), offStage, ctx()), {
    kind: "unavailable", reason: 'The built-in "repository-files" does not run at the select stage.',
  });
  assert.equal((await callBuiltin(gatherRequest(undefined), shaper as Parameters<typeof callBuiltin>[1], ctx())).kind, "unavailable");
  assert.equal((await callBuiltin(gatherRequest(join(root, "AGENTS.md")), shaper as Parameters<typeof callBuiltin>[1], ctx())).kind, "unavailable",
    "a worktree that is a file is no worktree");
});

test("the engine hands the gatherer's facts and summary to a selector, and two worktrees at one path give two entries", async () => {
  const one = fixture({ "AGENTS.md": "rules of the first worktree\n", "SUMMARY.md": "first summary\n", "facts.json": '{"language":"python"}' });
  const two = fixture({ "AGENTS.md": "rules of the second worktree\n", "SUMMARY.md": "second summary\n", "facts.json": '{"language":"go"}' });
  const selector = ShaperSchema.parse({ id: "sel", label: "Selector", stage: "select", transport: { type: "command", command: "/usr/bin/true" } });
  const files = filesShaper({ include: [{ path: "AGENTS.md" }, { path: "MISSING.md" }], summary: "SUMMARY.md", facts: "facts.json" });
  const config = ShapingConfigSchema.parse({ shapers: [files, selector], overrides: { files: true, sel: true } });
  const seen: ShapingRequest[] = [];
  const input: ShapeTaskInput = {
    task: "Retry failed charges",
    context: {
      taskId: "t_1", title: "Retry", kind: "ship", harness: "claude", runtime: "sdk", afterWork: null, labels: [], priority: null,
      repositories: [
        { name: "billing-api", role: "primary", branch: "a", baseSha: null, path: one.root },
        { name: "billing-api", role: "additional", branch: "b", baseSha: null, path: two.root },
      ],
    },
  };
  const result = await shapeTask(input, {
    config, discovered: [], enabled: true,
    transports: {
      ...SHAPING_TRANSPORT_CALLS,
      command: async (request) => { seen.push(request); return { kind: "data", data: { guidance: [] } }; },
    },
  });
  assert.deepEqual(seen.map((request) => [request.context.target, request.repo.facts, request.repo.summary]), [
    ["repo-01", { language: "python" }, "first summary\n"],
    ["repo-02", { language: "go" }, "second summary\n"],
  ]);
  assert.deepEqual(result.entries.map((entry) => [entry.shaperId, entry.id, entry.body]), [
    ["files", "AGENTS.md", "rules of the first worktree\n"],
    ["files", "AGENTS.md", "rules of the second worktree\n"],
  ]);
  const record = result.summary!.shapers.find((entry) => entry.id === "files")!;
  assert.equal(record.outcome, "ok", "a skipped file is not a failure");
  assert.equal(result.summary!.state, "ok");
  assert.match(record.reason ?? "", /Skipped include 2 "MISSING\.md" \(missing\)\./, "the skip is recorded");
});

test("a summary cut for the selectors leaves the launch record uncut, and an include cut at its cap still cuts it", async () => {
  const long = `${"- rule\n".repeat(1000)}`;
  assert.ok(utf8Length(long) > SHAPING_LIMITS.summaryBytes);
  const { root } = fixture({ "AGENTS.md": long, "docs/runbook.md": "step 1\nstep 2\nstep 3\n" });
  const run = async (shaper: Shaper) => {
    const config = ShapingConfigSchema.parse({ shapers: [shaper], overrides: { files: true } });
    const input: ShapeTaskInput = {
      task: "Drain the queue",
      context: {
        taskId: "t_1", title: "Drain", kind: "ship", harness: "claude", runtime: "sdk", afterWork: null, labels: [], priority: null,
        repositories: [{ name: "billing-api", role: "primary", branch: "a", baseSha: null, path: root }],
      },
    };
    return await shapeTask(input, { config, discovered: [], enabled: true, transports: SHAPING_TRANSPORT_CALLS });
  };

  const summarised = await run(filesShaper({ include: [{ path: "docs/runbook.md" }], summary: "AGENTS.md" }));
  assert.deepEqual(summarised.entries.map((entry) => [entry.id, entry.body, entry.truncated]), [["docs/runbook.md", "step 1\nstep 2\nstep 3\n", false]]);
  assert.ok(!summarised.section.includes("- rule"), "a summary is never part of the section");
  const quiet = summarised.summary!;
  assert.equal(quiet.truncated, false, "nothing the session receives was cut");
  assert.equal(quiet.shapers[0]!.truncated, false);
  assert.equal(quiet.state, "ok");
  assert.equal(quiet.shapers[0]!.reason,
    `Cut the summary "AGENTS.md" at its ${SHAPING_LIMITS.summaryBytes}-byte cap for the selectors and routers; a summary is not added to turn one.`);

  const capped = await run(filesShaper({ include: [{ path: "docs/runbook.md", maxBytes: 8 }] }));
  assert.equal(capped.summary!.truncated, true, "an entry cut at its cap is a cut of what the session receives");
  assert.equal(capped.summary!.shapers[0]!.truncated, true);
});

test("a summary cut note survives the reason's bound when skipped includes fill it", async () => {
  const long = `${"- rule\n".repeat(1000)}`;
  const { root } = fixture({ "AGENTS.md": long });
  // Sixteen missing includes with long paths: their skip sentences alone pass the reason's bound.
  const missing = Array.from({ length: 16 }, (_, i) => ({ path: `docs/missing-${i}/${"p".repeat(60)}.md` }));
  const shaper = filesShaper({ include: missing, summary: "AGENTS.md" });
  const config = ShapingConfigSchema.parse({ shapers: [shaper], overrides: { files: true } });
  const input: ShapeTaskInput = {
    task: "Drain the queue",
    context: {
      taskId: "t_1", title: "Drain", kind: "ship", harness: "claude", runtime: "sdk", afterWork: null, labels: [], priority: null,
      repositories: [{ name: "billing-api", role: "primary", branch: "a", baseSha: null, path: root }],
    },
  };
  const result = await shapeTask(input, { config, discovered: [], enabled: true, transports: SHAPING_TRANSPORT_CALLS });
  const reason = result.summary!.shapers[0]!.reason ?? "";
  assert.equal(reason.length, SHAPING_LIMITS.reasonChars, "the skips fill the reason to its bound");
  assert.ok(reason.startsWith(
    `Cut the summary "AGENTS.md" at its ${SHAPING_LIMITS.summaryBytes}-byte cap for the selectors and routers; a summary is not added to turn one.`,
  ), "the summary cut is still recorded");
  assert.match(reason, /Skipped include 1 /, "the include skips follow it");
});

test("a registered built-in gatherer never reads a file its options do not name", async () => {
  const { root } = fixture({ "AGENTS.md": "named\n", "secret.env": "TOKEN=unnamed\n" });
  const opened: string[] = [];
  const fs: RepositoryFilesFs = { ...NODE_REPOSITORY_FILES_FS, open: async (target, flags) => { opened.push(target); return NODE_REPOSITORY_FILES_FS.open(target, flags); } };
  const shaper: Shaper = filesShaper({ include: [{ path: "AGENTS.md" }] });
  const transport = shaper.transport as Extract<Shaper["transport"], { type: "builtin" }>;
  await callRepositoryFiles(gatherRequest(root), transport.options, ctx(), fs);
  assert.deepEqual(opened, [join(root, "AGENTS.md")]);
});
