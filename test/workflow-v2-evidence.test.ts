import assert from "node:assert/strict";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { WORKFLOW_IMAGE_LIMITS, WORKFLOW_TEXT_EVIDENCE_LIMITS } from "../src/shared/workflow.ts";
import { createV2Fixture, type V2Fixture } from "./helpers/workflow-v2.ts";
import { tempDir } from "./temp-root.mjs";

// What `submit_work` does with evidence. Nothing here may refuse a submission, so every case ends
// with a round that started.

const home = tempDir("mission-workflow-v2-evidence-");
process.env.MISSION_HOME = home;
const { closeDb } = await import("../src/server/db.ts");

after(async () => {
  await (await createV2Fixture()).stop();
  closeDb();
  rmSync(home, { recursive: true, force: true });
});

const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");
const KB = 1_024;

async function bound(): Promise<V2Fixture> {
  const f = await createV2Fixture({ stages: [["Ann"]] });
  f.bind();
  return f;
}
const put = (f: V2Fixture, path: string, data: string | Buffer): void => {
  mkdirSync(join(f.repo, path, ".."), { recursive: true });
  writeFileSync(join(f.repo, path), data);
};
const kept = (f: V2Fixture) => f.v2.run.deps.evidence.forRound(f.run(), f.run().round);
const textOf = (f: V2Fixture, path: string): string | undefined =>
  f.v2.files.read(kept(f).find((row) => row.path === path)?.sha256 ?? null)?.toString("utf8");

test("a file, a screenshot and a command are kept as they were when they were attached", async () => {
  const f = await bound();
  put(f, "notes/result.txt", "all good");
  put(f, "shot.png", PNG);
  const reply = await f.submit("Done.", [
    { path: "notes/result.txt", caption: "The result" },
    { path: join(f.repo, "shot.png"), repo: "repo-01" },
    { command: "npm test", exitCode: 1, output: "1 failed\n" },
  ]);
  assert.deepEqual(reply.evidence, [
    { item: "notes/result.txt", attached: true },
    { item: join(f.repo, "shot.png"), attached: true },
    { item: "npm test", attached: true },
  ]);

  // Changed and deleted afterwards: the judges still get what was attached.
  put(f, "notes/result.txt", "changed");
  rmSync(join(f.repo, "shot.png"));
  assert.deepEqual(kept(f).map(({ kind, path, exitCode, caption }) => [kind, path, exitCode, caption]), [
    ["text", "notes/result.txt", null, "The result"],
    ["image", "shot.png", null, ""],
    ["command", "npm test", 1, ""],
  ]);
  assert.equal(textOf(f, "notes/result.txt"), "all good");
  assert.equal(textOf(f, "npm test"), "1 failed");

  const page = f.v2.run.details(f.run().id)!;
  const image = page.evidence.find((item) => item.kind === "image")!;
  assert.equal(f.v2.fileOf(f.run().id, image.fileKey!)?.mime, "image/png");
  assert.equal(f.v2.fileOf(f.run().id, "0".repeat(64)), null, "only this run's own files are served");
});

test("what can't be kept is named in the reply, and the work is submitted anyway", async () => {
  const f = await bound();
  put(f, ".env", "TOKEN=1");
  put(f, "binary.dat", Buffer.from([0xff, 0xfe, 0, 1]));
  put(f, "fake.png", "not an image");
  const outside = join(tempDir("workflow-v2-outside-"), "note.txt");
  writeFileSync(outside, "elsewhere");
  const reply = await f.submit("Done.", [
    { path: ".env" }, { path: "gone.txt" }, { path: outside }, { path: "../../etc/hosts" }, { path: "a.txt", repo: "repo-07" },
    { path: "binary.dat" }, { path: "fake.png" }, { command: "  " }, {},
  ]);
  const because = reply.evidence.map((item) => { assert.equal(item.attached, false, item.item); return item.note ?? ""; });
  assert.match(because[0]!, /secrets deny list/);
  assert.match(because[2]!, /outside this task's checkouts/);
  assert.match(because[3]!, /outside this task's checkouts/);
  assert.match(because[4]!, /There is no repository repo-07 here\. Use repo-01\./);
  assert.match(because[7]!, /command is empty/);
  assert.match(because[8]!, /Give a path/);
  for (const note of because) assert.ok(note.length > 0);
  assert.match(reply.message, /Round 1 is being reviewed/);
  assert.equal(kept(f).length, 0);
});

test("long text loses its middle, and long captions their end", async () => {
  const f = await bound();
  const max = WORKFLOW_TEXT_EVIDENCE_LIMITS.maxBytesPerArtifact;
  put(f, "long.txt", `start ${"x".repeat(max * 2)} end`);
  const reply = await f.submit("Done.", [
    { path: "long.txt", caption: "c".repeat(WORKFLOW_IMAGE_LIMITS.captionChars + 5) },
    { command: "make", output: `first ${"y".repeat(max * 2)} last` },
  ]);
  assert.match(reply.evidence[0]!.note!, /Longer than 64 KB, so its middle was left out\. The caption was cut\./);
  assert.match(reply.evidence[1]!.note!, /middle was left out/);
  for (const [path, start, end] of [["long.txt", "start", "end"], ["make", "first", "last"]] as const) {
    const text = textOf(f, path)!;
    assert.ok(Buffer.byteLength(text) <= max);
    assert.ok(text.startsWith(start) && text.endsWith(end), path);
  }
});

test("the newest items win once there are too many, or too many bytes", async () => {
  const f = await bound();
  const { maxCount } = WORKFLOW_TEXT_EVIDENCE_LIMITS;
  await f.submit("Done.", Array.from({ length: maxCount + 2 }, (_, index) => ({ command: `check ${index}`, output: `ok ${index}` })));
  assert.equal(kept(f).length, maxCount);
  const left = f.v2.run.details(f.run().id)!.evidence.filter((item) => item.dropped);
  assert.deepEqual(left.map((item) => item.label), ["check 0", "check 1"]);
  assert.match(left[0]!.dropped!, /Newer items went first/);

  const g = await bound();
  const each = 60 * KB;
  const fits = Math.floor(WORKFLOW_TEXT_EVIDENCE_LIMITS.maxAggregateBytes / each);
  await g.submit("Done.", Array.from({ length: fits + 1 }, (_, index) => ({ command: `big ${index}`, output: `${index}`.padEnd(each, "z") })));
  assert.deepEqual(kept(g).map((row) => row.path), Array.from({ length: fits }, (_, index) => `big ${index + 1}`));
});

test("attaching an item again replaces it, in the round it belongs to", async () => {
  const f = await bound();
  await f.submit("Done.", [{ command: "npm test", exitCode: 1, output: "red" }, { command: "lint", exitCode: 0, output: "clean" }]);
  f.judges.fail("Ann");
  await f.pass();
  await f.submit("Repaired.", [{ command: "npm test", exitCode: 0, output: "green" }]);
  assert.equal(f.run().round, 2);
  const { evidence } = f.v2.run.deps;
  assert.deepEqual(evidence.forRound(f.run(), 1).map((row) => [row.path, row.exitCode]), [["npm test", 1], ["lint", 0]]);
  assert.deepEqual(evidence.forRound(f.run(), 2).map((row) => [row.path, row.exitCode]), [["lint", 0], ["npm test", 0]]);
});
