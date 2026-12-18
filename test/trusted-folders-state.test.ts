// The read and write ordering behind Settings > Trust's trusted folders
// (`src/web/lib/trusted-folders-state.ts`). Reads are controlled by hand, so each case decides
// which answer lands first. What is at stake: a slow read that lands after a folder was removed
// would draw the folder as trusted again, and a failed read that cleared the view would draw
// every trusted folder as gone.
import assert from "node:assert/strict";
import test from "node:test";
import type { TrustedFolderView, TrustedFolderWriteResult, TrustedFoldersView } from "../src/shared/trusted-folders.ts";
import type { TrustedFoldersResult } from "../src/web/lib/api.ts";
import { createTrustedFoldersController, type TrustedFoldersSnapshot } from "../src/web/lib/trusted-folders-state.ts";

function folder(path: string): TrustedFolderView {
  return {
    path,
    displayPath: path,
    resolvedNow: path,
    drift: false,
    grants: { foreman: true, workflows: true, inspector: true },
    indexed: true,
    coveredRepos: [],
    unsafe: false,
  };
}

const view = (...paths: string[]): TrustedFoldersView => ({ folders: paths.map(folder), indexManagedBy: "settings" });

/** A controller whose reads stay out until the test answers them, oldest first in `reads`. */
function harness(basis?: { current: string }) {
  const reads: ((result: TrustedFoldersResult<TrustedFoldersView>) => void)[] = [];
  const published: TrustedFoldersSnapshot[] = [];
  const controller = createTrustedFoldersController({
    read: () => new Promise((resolve) => { reads.push(resolve); }),
    publish: (snapshot) => published.push(snapshot),
    ...(basis ? { basis: () => basis.current } : {}),
  });
  const last = (): TrustedFoldersSnapshot | undefined => published.at(-1);
  const paths = (): string[] | undefined => last()?.view?.folders.map((f) => f.path);
  return { controller, reads, published, last, paths };
}

/** Let the `.then` behind an answered read run. */
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

test("a read answers into the view", async () => {
  const h = harness();
  h.controller.read();
  h.reads[0]!({ ok: true, view: view("/code") });
  await settle();
  assert.deepEqual(h.paths(), ["/code"]);
  assert.equal(h.last()?.error, null);
});

test("a read sent before a write cannot put the removed folder back", async () => {
  const h = harness();
  h.controller.read();
  h.reads[0]!({ ok: true, view: view("/code") });
  await settle();
  // A refresh goes out while the folder is still trusted...
  h.controller.read();
  // ...the removal lands and is adopted...
  h.controller.adopt(view());
  assert.deepEqual(h.paths(), []);
  // ...and the refresh, answered from before the removal, arrives last.
  h.reads[1]!({ ok: true, view: view("/code") });
  await settle();
  assert.deepEqual(h.paths(), []);
});

test("an older read answering after a newer one is dropped", async () => {
  const h = harness();
  h.controller.read();
  h.controller.read();
  h.reads[1]!({ ok: true, view: view("/code", "/dev") });
  await settle();
  h.reads[0]!({ ok: true, view: view("/code") });
  await settle();
  assert.deepEqual(h.paths(), ["/code", "/dev"]);
  assert.equal(h.published.length, 1);
});

test("a failed read keeps the last good view and says why, and the next good read clears it", async () => {
  const h = harness();
  h.controller.read();
  h.reads[0]!({ ok: true, view: view("/code") });
  await settle();

  h.controller.read();
  h.reads[1]!({ ok: false, error: "workspace scan unavailable: timed out", status: 503 });
  await settle();
  assert.deepEqual(h.paths(), ["/code"]);
  assert.equal(h.last()?.error, "workspace scan unavailable: timed out");

  h.controller.read();
  h.reads[2]!({ ok: true, view: view("/code", "/dev") });
  await settle();
  assert.deepEqual(h.paths(), ["/code", "/dev"]);
  assert.equal(h.last()?.error, null);
});

test("a failed first read leaves the view unknown, not empty", async () => {
  const h = harness();
  h.controller.read();
  h.reads[0]!({ ok: false, error: "HTTP 500" });
  await settle();
  assert.deepEqual(h.last(), { view: null, error: "HTTP 500", coverageUnknown: false, basis: null });
});

test("a write answer clears an earlier read's error", async () => {
  const h = harness();
  h.controller.read();
  h.reads[0]!({ ok: false, error: "HTTP 500" });
  await settle();
  h.controller.adopt(view("/code"));
  assert.deepEqual(h.last(), { view: view("/code"), error: null, coverageUnknown: false, basis: null });
});

test("a write answer whose scan could not run is drawn, then read again for its coverage", async () => {
  const h = harness();
  const covered = (n: number): TrustedFoldersView => ({
    folders: [{ ...folder("/code"), coveredRepos: Array.from({ length: n }, (_, i) => ({ path: `/code/r${i}`, firstSeenAt: null })) }],
    indexManagedBy: "settings",
  });
  // The write committed, but the scan behind its answer could not run: coverage is unknown.
  h.controller.adopt({ ...covered(0), repositoryScanError: "workspace scan unavailable: timed out" });
  assert.equal(h.last()?.view?.folders[0]?.coveredRepos.length, 0);
  // So a read goes out at once, without waiting for any other trigger...
  assert.equal(h.reads.length, 1);
  // ...and its answer, from a scan that ran, replaces the incomplete coverage.
  h.reads[0]!({ ok: true, view: covered(2) });
  await settle();
  assert.deepEqual(h.last()?.view?.folders[0]?.coveredRepos.map((r) => r.path), ["/code/r0", "/code/r1"]);
  assert.equal(h.last()?.error, null);
});

test("coverage stays unknown after a scan error until a read answers, through a failed read", async () => {
  const h = harness();
  h.controller.adopt({ ...view("/code"), repositoryScanError: "workspace scan unavailable: timed out" });
  // Drawn, but its empty coverage is marked unknown rather than taken as "covers nothing".
  assert.equal(h.last()?.coverageUnknown, true);
  // The refresh fails too: the view stays, and so does the mark.
  h.reads[0]!({ ok: false, error: "workspace scan unavailable: timed out", status: 503 });
  await settle();
  assert.equal(h.last()?.coverageUnknown, true);
  assert.equal(h.last()?.error, "workspace scan unavailable: timed out");
  // A read that answers clears it.
  h.controller.read();
  h.reads[1]!({ ok: true, view: view("/code") });
  await settle();
  assert.deepEqual(h.last(), { view: view("/code"), error: null, coverageUnknown: false, basis: "" });
});

test("every write answer is followed by exactly one read, whether or not its scan ran", () => {
  const h = harness();
  h.controller.adopt({ ...view("/code"), repositoryScanError: null });
  assert.equal(h.reads.length, 1);
  h.controller.adopt(view("/code"));
  assert.equal(h.reads.length, 2);
});

/** A write whose answer the test releases by hand, recording when it was sent. */
function heldWrite(sent: string[], name: string) {
  let answer!: (result: TrustedFoldersResult<TrustedFolderWriteResult>) => void;
  const send = (): Promise<TrustedFoldersResult<TrustedFolderWriteResult>> => {
    sent.push(name);
    return new Promise((resolve) => { answer = resolve; });
  };
  const ok = (v: TrustedFoldersView): void => answer({ ok: true, view: { ...v, indexWarning: null, repositoryScanError: null } });
  const refuse = (error: string): void => answer({ ok: false, error, status: 409 });
  return { send, ok, refuse };
}

test("a second folder write waits for the first, and their answers are adopted in order", async () => {
  const h = harness();
  const sent: string[] = [];
  // A typed folder's write goes out, and a group switch is flipped before it answers.
  const typed = heldWrite(sent, "typed");
  const group = heldWrite(sent, "group");
  const first = h.controller.write(typed.send);
  const second = h.controller.write(group.send);
  await settle();
  // Only the first has reached the daemon; the second is queued behind it.
  assert.deepEqual(sent, ["typed"]);

  typed.ok(view("/typed"));
  assert.equal((await first).ok, true);
  assert.deepEqual(h.paths(), ["/typed"]);
  await settle();
  assert.deepEqual(sent, ["typed", "group"]);

  // The second answer, sent after the first was applied, holds both, and lands last.
  group.ok(view("/typed", "/group"));
  assert.equal((await second).ok, true);
  assert.deepEqual(h.paths(), ["/typed", "/group"]);
});

test("a refused write does not hold up the next one, and adopts nothing", async () => {
  const h = harness();
  const sent: string[] = [];
  const refused = heldWrite(sent, "refused");
  const next = heldWrite(sent, "next");
  const first = h.controller.write(refused.send);
  const second = h.controller.write(next.send);
  await settle();
  refused.refuse("The Foreman allowlist already holds 500 entries.");
  assert.deepEqual(await first, { ok: false, error: "The Foreman allowlist already holds 500 entries.", status: 409 });
  assert.deepEqual(h.published, []);
  await settle();
  assert.deepEqual(sent, ["refused", "next"]);
  next.ok(view("/code"));
  await second;
  assert.deepEqual(h.paths(), ["/code"]);
});

test("a view records the allowlist contents it was read against, and a failed read keeps the old ones", async () => {
  const lists = { current: "/code" };
  const h = harness(lists);
  h.controller.read();
  // The lists move on while the read is out: the view still belongs to what it was sent against.
  lists.current = "/code\n/elsewhere";
  h.reads[0]!({ ok: true, view: view("/code") });
  await settle();
  assert.equal(h.last()?.basis, "/code");
  // A read against the new contents fails: the view, and its old basis, stay - so the pane
  // still sees it as stale.
  h.controller.read();
  h.reads[1]!({ ok: false, error: "HTTP 503", status: 503 });
  await settle();
  assert.equal(h.last()?.basis, "/code");
  // One that answers brings the basis up to date.
  h.controller.read();
  h.reads[2]!({ ok: true, view: view("/code", "/elsewhere") });
  await settle();
  assert.equal(h.last()?.basis, "/code\n/elsewhere");
});

test("a write answer is never certified against the page's lists; a read sent at once is", async () => {
  // A folder write answered at the daemon, but its answer is late: meanwhile another client
  // trusted a second folder, and the page's lists and a read already show both.
  const lists = { current: "/code\n/other" };
  const h = harness(lists);
  h.controller.read();
  h.reads[0]!({ ok: true, view: view("/code", "/other") });
  await settle();
  assert.equal(h.last()?.basis, "/code\n/other");
  // The late answer is drawn, but carries no basis, so the pane cannot take it as current...
  h.controller.adopt(view("/code"));
  assert.deepEqual(h.paths(), ["/code"]);
  assert.equal(h.last()?.basis, null);
  // ...and a read goes out at once, against the lists as they stand, which restores the truth.
  assert.equal(h.reads.length, 2);
  h.reads[1]!({ ok: true, view: view("/code", "/other") });
  await settle();
  assert.deepEqual(h.paths(), ["/code", "/other"]);
  assert.equal(h.last()?.basis, "/code\n/other");
});

test("a folder write waits for the step queued before it, never starting inside it", async () => {
  const h = harness();
  const order: string[] = [];
  let finishStep!: () => void;
  const stepHeld = new Promise<void>((resolve) => { finishStep = resolve; });
  // A repository add reads its lists and is about to write them...
  const step = h.controller.exclusive(async () => {
    order.push("add: read");
    await stepHeld;
    order.push("add: write");
  });
  // ...when a folder is trusted. Its write waits for the add to finish.
  const folderWrite = heldWrite(order, "folder: write");
  const second = h.controller.write(folderWrite.send);
  await settle();
  assert.deepEqual(order, ["add: read"]);
  finishStep();
  await step;
  await settle();
  assert.deepEqual(order, ["add: read", "add: write", "folder: write"]);
  folderWrite.ok(view("/code"));
  assert.equal((await second).ok, true);
  assert.deepEqual(h.paths(), ["/code"]);
});

test("a retry never supersedes a read still out, so a read slower than the retry period still lands", async () => {
  const h = harness();
  h.controller.read();
  h.reads[0]!({ ok: false, error: "workspace scan unavailable: timed out", status: 503 });
  await settle();
  // The first retry goes out and is slow...
  h.controller.retry();
  assert.equal(h.reads.length, 2);
  // ...so the next ticks wait for it rather than starting reads that would drop its answer.
  h.controller.retry();
  h.controller.retry();
  assert.equal(h.reads.length, 2);
  h.reads[1]!({ ok: true, view: view("/code") });
  await settle();
  assert.deepEqual(h.paths(), ["/code"]);
  assert.equal(h.last()?.error, null);
  // Settled, a retry reads again.
  h.controller.retry();
  assert.equal(h.reads.length, 3);
});

test("nothing is published after dispose", async () => {
  const h = harness();
  h.controller.read();
  h.controller.dispose();
  h.reads[0]!({ ok: true, view: view("/code") });
  await settle();
  h.controller.adopt(view("/dev"));
  h.controller.read();
  assert.deepEqual(h.published, []);
  assert.equal(h.reads.length, 1);
});
