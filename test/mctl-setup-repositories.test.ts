// The `repositories` step of `mctl setup`: it reports the index, and with nothing indexed and a
// terminal attached it offers the same clone `mctl clone` runs. The daemon is an in-memory fetch.
import assert from "node:assert/strict";
import test from "node:test";
import * as repositories from "../src/cli/setup-steps/repositories.ts";
import { runSetup } from "../src/cli/setup-steps/run.ts";
import type { SetupPrompt } from "../src/cli/setup-steps/types.ts";

const TOKEN = "setup-repos-token";
const FOLDER = "/home/dev/code";
const EMPTY_INDEX_MESSAGE = "no repository is indexed; clone one with `mctl clone owner/name`";

interface World {
  repos: string[];
  indexStatus?: number;
  /** The index request itself fails (a dropped connection), rather than answering an error status. */
  indexThrows?: string;
  flag?: "off";
  /** What the clone job reads as when polled; `done` when absent. */
  jobState?: "done" | "cancelled";
}

function fakeDaemon(world: World) {
  const calls: Array<{ method: string; path: string; body: unknown }> = [];
  const answer = (status: number, body: unknown) => ({ ok: status >= 200 && status < 300, status, json: async () => body });
  const job = (state: string) => ({
    id: "j1", owner: "acme", name: "widgets", directory: FOLDER, destination: FOLDER + "/widgets", state, percent: state === "done" ? 100 : null,
    phaseText: "", trust: "none", trusted: false, trustError: null, error: null, agentConfig: [], startedAt: 1, endedAt: state === "queued" ? null : 2,
  });
  const fetchFake = async (url: string, init: { method?: string; body?: string } = {}) => {
    const path = new URL(url).pathname;
    calls.push({ method: init.method ?? "GET", path, body: init.body ? JSON.parse(init.body) : undefined });
    if (path === "/api/repos" && world.indexThrows) throw new Error(world.indexThrows);
    if (path === "/api/repos") return answer(world.indexStatus ?? 200, world.repos);
    if (path.startsWith("/api/repos/clone") && world.flag === "off") return answer(404, { error: "This feature is disabled.", feature: "repository-clone" });
    if (path === "/api/repos/clone/config") return answer(200, { directory: FOLDER, source: "suggested", suggested: { path: FOLDER, source: "fallback" }, indexManagedBy: null });
    if (path === "/api/repos/clone/resolve") {
      return answer(200, {
        owner: "acme", name: "widgets", visibility: "public", isFork: false, parent: null, archived: false, diskUsageKb: 100, defaultBranch: "main",
        viewerPermission: "READ", ownedByViewer: false, onDisk: null, destination: { directory: FOLDER, path: FOLDER + "/widgets", collision: null, alternative: null },
      });
    }
    if (path === "/api/repos/clone") return answer(202, { job: job("queued"), joined: false });
    if (path === "/api/repos/clones") return answer(200, { jobs: [job(world.jobState ?? "done")] });
    return answer(404, { error: "unexpected" });
  };
  return { calls, fetch: fetchFake, cloneStarts: () => calls.filter((c) => c.method === "POST" && c.path === "/api/repos/clone") };
}

function deps(daemon: ReturnType<typeof fakeDaemon>) {
  return { env: { MISSION_API_TOKEN: TOKEN, MISSION_PORT: "7999" }, fetch: daemon.fetch, stateDir: "/nonexistent-state" };
}

function prompt(answers: Array<string | null>) {
  const asked: string[] = [];
  const out: string[] = [];
  const value: SetupPrompt = {
    ask: async (question) => { asked.push(question); return answers.shift() ?? null; },
    write: () => undefined,
    writeOut: (text) => out.push(text),
    progressInPlace: false,
    sleep: async () => undefined,
  };
  return { value, asked, out };
}

test("with repositories indexed the step only reports, and asks nothing", async () => {
  const daemon = fakeDaemon({ repos: ["/a", "/b"] });
  const p = prompt(["acme/widgets"]);
  const result = await repositories.run({ live: false, prompt: p.value, deps: deps(daemon) });
  assert.deepEqual(result, { id: "repositories", status: "ok", message: "2 repositories are indexed" });
  assert.deepEqual(p.asked, []);
  assert.deepEqual(daemon.calls.map((c) => c.path), ["/api/repos/clone/config", "/api/repos"]);
  assert.equal((await repositories.run({ live: false, deps: deps(fakeDaemon({ repos: ["/a"] })) })).message, "1 repository is indexed");

});

test("with cloning off the step is hidden: it never reads the index, never asks, and a full run prints no line for it", async () => {
  const off = fakeDaemon({ repos: ["/a"], flag: "off" });
  const p = prompt(["acme/widgets"]);
  const result = await repositories.run({ live: false, prompt: p.value, deps: deps(off) });
  assert.equal(result.hidden, true);
  assert.equal(result.status, "skipped");
  assert.deepEqual(off.calls.map((c) => c.path), ["/api/repos/clone/config"], "one probe of the preview, nothing else");
  assert.deepEqual(p.asked, []);

  const seen: string[] = [];
  const run = await runSetup({ live: false, deps: deps(off) }, (line) => seen.push(line.id), [repositories]);
  assert.deepEqual(seen, []);
  assert.deepEqual(run.lines, []);
  assert.equal(run.failed, 0);
});

test("with none indexed and a terminal, it offers a clone and runs the clone flow", async () => {
  const daemon = fakeDaemon({ repos: [] });
  const p = prompt(["acme/widgets", "n"]);
  const result = await repositories.run({ live: false, prompt: p.value, cwd: "/work", deps: deps(daemon) });
  assert.equal(result.status, "ok");
  assert.match(result.message, /cloned acme\/widgets to \/home\/dev\/code\/widgets/);
  assert.equal(p.asked[0], "No repository is indexed. Clone one now? Enter owner/name, or press Enter to skip: ");
  assert.match(p.asked[1]!, /^Trust \/home\/dev\/code\/widgets for Workflows\?/);
  assert.deepEqual(daemon.cloneStarts().map((c) => { const { requestId, ...rest } = c.body as { requestId?: string }; assert.match(String(requestId), /^[A-Za-z0-9._-]{8,100}$/); return rest; }), [{ repository: "acme/widgets", directory: FOLDER, trust: "none" }]);
  assert.match(p.out.join(""), /Cloned acme\/widgets to \/home\/dev\/code\/widgets/);
});

test("pressing Enter, or cancelling the question, skips and says how to clone later", async () => {
  for (const answer of ["", "  ", null]) {
    const daemon = fakeDaemon({ repos: [] });
    const result = await repositories.run({ live: false, prompt: prompt([answer]).value, deps: deps(daemon) });
    assert.deepEqual(result, { id: "repositories", status: "ok", message: EMPTY_INDEX_MESSAGE });
    assert.equal(daemon.cloneStarts().length, 0);
  }
});

test("without a terminal, from the app, or with cloning off, nothing is asked", async () => {
  const bare = await repositories.run({ live: false, deps: deps(fakeDaemon({ repos: [] })) });
  assert.deepEqual(bare, { id: "repositories", status: "ok", message: EMPTY_INDEX_MESSAGE });

  const off = fakeDaemon({ repos: [], flag: "off" });
  const p = prompt(["acme/widgets"]);
  const result = await repositories.run({ live: false, prompt: p.value, deps: deps(off) });
  assert.equal(result.status, "skipped");
  assert.equal(result.hidden, true);
  assert.match(result.message, /cloning is a preview and is turned off/);
  assert.deepEqual(p.asked, []);
});

test("a clone cancelled from setup is skipped, never failed, and says how to clone later", async () => {
  const daemon = fakeDaemon({ repos: [], jobState: "cancelled" });
  const p = prompt(["acme/widgets"]);
  const result = await repositories.run({ live: false, prompt: p.value, deps: deps(daemon) });
  assert.deepEqual(result, { id: "repositories", status: "skipped", message: "the clone of acme/widgets was cancelled; clone one with `mctl clone owner/name`" });
  assert.deepEqual(p.asked, ["No repository is indexed. Clone one now? Enter owner/name, or press Enter to skip: "], "a cancelled clone is never offered trust");
});

test("an invalid answer fails the step with the reason, and an unreadable index is skipped", async () => {
  const bad = await repositories.run({ live: false, prompt: prompt(["not a repo"]).value, deps: deps(fakeDaemon({ repos: [] })) });
  assert.equal(bad.status, "failed");
  assert.match(bad.message, /^could not clone not a repo: /);

  const unreadable = await repositories.run({ live: false, prompt: prompt([]).value, deps: deps(fakeDaemon({ repos: [], indexStatus: 503 })) });
  assert.equal(unreadable.status, "skipped");
  assert.match(unreadable.message, /could not read the repository index \(HTTP 503\)/);
});

test("an index request that fails outright is skipped with the reason, and nothing is offered or cloned", async () => {
  const daemon = fakeDaemon({ repos: [], indexThrows: "connect ECONNRESET" });
  const p = prompt(["acme/widgets"]);
  const result = await repositories.run({ live: false, prompt: p.value, deps: deps(daemon) });
  assert.equal(result.status, "skipped");
  assert.equal(result.hidden, undefined, "cloning is on, so the line is shown with its reason");
  assert.match(result.message, /^could not read the repository index: .*ECONNRESET/);
  assert.deepEqual(p.asked, [], "no offer is made about an index that could not be read");
  assert.equal(daemon.cloneStarts().length, 0);
  assert.deepEqual(daemon.calls.map((c) => c.path), ["/api/repos/clone/config", "/api/repos"]);
});

test("the runner reports the step as ok, and --off skips it because it undoes nothing", async () => {
  const daemon = fakeDaemon({ repos: [] });
  const seen: string[] = [];
  const run = await runSetup({ live: false, deps: deps(daemon) }, (line) => seen.push(line.id + ":" + line.status), [repositories]);
  assert.deepEqual(seen, ["repositories:ok"]);
  assert.equal(run.failed, 0);
  const off = await runSetup({ live: false, off: true, deps: deps(daemon) }, undefined, [repositories]);
  assert.deepEqual(off.lines, []);
});
