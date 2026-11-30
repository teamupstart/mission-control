import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { tempDir } from "./temp-root.mjs";
import { foreignLine, installLogTimestamps, stampLines } from "../src/server/log-timestamps.ts";

const STAMP = "2026-11-29T13:50:09.600Z";
const ISO_LINE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z /;

test("every line a write starts is stamped, and a write that ends mid-line is continued unstamped", () => {
  assert.deepEqual(stampLines("[workflow] run=r1 event=binding_orphaned\n", true, STAMP),
    { text: `${STAMP} [workflow] run=r1 event=binding_orphaned\n`, atLineStart: true });
  assert.deepEqual(stampLines("a\nb\n", true, STAMP), { text: `${STAMP} a\n${STAMP} b\n`, atLineStart: true });
  // A partial line: the next write continues it, so it must not be stamped again.
  const first = stampLines("progress: 1", true, STAMP);
  assert.deepEqual(first, { text: `${STAMP} progress: 1`, atLineStart: false });
  assert.deepEqual(stampLines(", 2\nnext\n", first.atLineStart, STAMP), { text: `, 2\n${STAMP} next\n`, atLineStart: true });
  // Blank lines inside a write are still lines.
  assert.equal(stampLines("x\n\ny\n", true, STAMP).text, `${STAMP} x\n${STAMP} \n${STAMP} y\n`);
  assert.deepEqual(stampLines("", true, STAMP), { text: "", atLineStart: true });
});

test("a line that already starts with a timestamp is not stamped twice", () => {
  const own = "2026-11-29T13:50:14.700Z [watchdog] event_loop_blocking ms=5003\n";
  assert.equal(stampLines(own, true, STAMP).text, own);
  assert.equal(stampLines(`plain\n${own}`, true, STAMP).text, `${STAMP} plain\n${own}`);
});

test("the installed wrapper stamps string and byte writes alike, and restores the original", () => {
  const written: unknown[] = [];
  const stream = { write(chunk: unknown) { written.push(chunk); return true; } } as unknown as NodeJS.WriteStream;
  const original = stream.write;
  const restore = installLogTimestamps([stream], () => new Date(STAMP));
  stream.write("hello\n");
  stream.write(Buffer.from("raw bytes\n"));
  // A multi-byte character split across two writes is held back until it is whole, never mangled.
  const euro = Buffer.from("price \u20ac5\n");
  stream.write(euro.subarray(0, 7));
  stream.write(new Uint8Array(euro.subarray(7)));
  stream.write("after\n", "utf8");
  // A string in another encoding is decoded before stamping: hex "68690a" is "hi\n".
  stream.write("68690a", "hex");
  stream.write(Buffer.from("base64 line\n").toString("base64"), "base64");
  restore();
  assert.equal(stream.write, original);
  stream.write("unstamped\n");
  assert.deepEqual(written, [
    `${STAMP} hello\n`, `${STAMP} raw bytes\n`, `${STAMP} price `, "\u20ac5\n", `${STAMP} after\n`,
    `${STAMP} hi\n`, `${STAMP} base64 line\n`, "unstamped\n",
  ]);
});

test("a writer that bypasses the stream gets its own line, and the stream's next write is stamped as a new line", () => {
  const written: string[] = [];
  const stream = { write(chunk: string) { written.push(chunk); return true; } } as unknown as NodeJS.WriteStream;
  const state = new SharedArrayBuffer(4);
  new Int32Array(state)[0] = 1;
  const restore = installLogTimestamps([stream], () => new Date(STAMP), new Map([[stream, state]]));
  try {
    stream.write("progress: 1");
    // The watchdog worker, writing straight to fd 1 while the main thread is blocked mid-line.
    const alert = foreignLine(state, `${STAMP} [watchdog] event_loop_blocking ms=5003`);
    assert.equal(alert, `\n${STAMP} [watchdog] event_loop_blocking ms=5003\n`);
    written.push(alert);
    stream.write(", 2\n");
    // At a line start, the bypassing writer adds no blank line.
    assert.equal(foreignLine(state, "x"), "x\n");
  } finally {
    restore();
  }
  assert.deepEqual(written.join("").split("\n"), [
    `${STAMP} progress: 1`, `${STAMP} [watchdog] event_loop_blocking ms=5003`, `${STAMP} , 2`, "",
  ]);
});

test("the daemon's side-effect import stamps console and direct stream output on both streams", () => {
  const module = fileURLToPath(new URL("../src/server/daemon-log-timestamps.ts", import.meta.url));
  const script = `await import(${JSON.stringify(module)});
console.log("[workflow] run=r1 event=binding_orphaned");
console.warn("[watchdog] MISSION_LOOP_STALL_MS is not usable");
console.error(new Error("boom").message);
process.stdout.write("partial ");
process.stdout.write("line\\n");
console.log("two\\nlines");`;
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  const out = result.stdout.trimEnd().split("\n");
  const err = result.stderr.trimEnd().split("\n");
  assert.equal(out.length, 4, result.stdout);
  assert.equal(err.length, 2, result.stderr);
  for (const line of [...out, ...err]) assert.match(line, ISO_LINE, line);
  assert.match(out[0]!, / \[workflow\] run=r1 event=binding_orphaned$/);
  assert.match(out[1]!, / partial line$/);
  assert.match(err[0]!, / \[watchdog\] MISSION_LOOP_STALL_MS is not usable$/);
});

test("in a stamped process, the watchdog's in-stall line lands on its own line even when stdout was mid-line", () => {
  const stamping = fileURLToPath(new URL("../src/server/daemon-log-timestamps.ts", import.meta.url));
  const watchdog = fileURLToPath(new URL("../src/server/loop-watchdog.ts", import.meta.url));
  const reportDir = join(tempDir("mission-log-timestamps-watchdog-"), "loop-stalls");
  const script = `await import(${JSON.stringify(stamping)});
const { startLoopWatchdog } = await import(${JSON.stringify(watchdog)});
// The watchdog never keeps a process alive by itself: hold this one, boundedly, for the result.
const keepalive = setTimeout(() => process.exit(2), 20_000);
const w = startLoopWatchdog({ thresholdMs: 1000, reportDir: ${JSON.stringify(reportDir)}, log: (l) => console.log(l),
  onStall: () => { clearTimeout(keepalive); process.stdout.write(" resumed\\n"); void w.stop().then(() => process.exit(0)); } });
// Block only once the worker is polling, however slow the machine.
if (!(await w.ready)) process.exit(3);
process.stdout.write(Buffer.from("partial line before the block"));
const until = Date.now() + 2500; while (Date.now() < until);`;
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", script], { encoding: "utf8", timeout: 30_000 });
  assert.equal(result.status, 0, result.stderr);
  const lines = result.stdout.trimEnd().split("\n");
  for (const line of lines) assert.match(line, ISO_LINE, result.stdout);
  const blocking = lines.findIndex((l) => / \[watchdog\] event_loop_blocking ms=\d+ /.test(l));
  assert.ok(blocking > 0, result.stdout);
  assert.match(lines[blocking - 1]!, / partial line before the block$/, "the partial line was left whole");
  assert.match(lines[blocking]!, /^\S+Z \[watchdog\] event_loop_blocking /, "the alert starts its own line");
  assert.ok(lines.some((l) => / \[watchdog\] event_loop_blocked ms=\d+ /.test(l)), result.stdout);
  assert.ok(lines.some((l) => /^\S+Z  resumed$/.test(l)), "the main thread's next write is stamped as a new line");
});
