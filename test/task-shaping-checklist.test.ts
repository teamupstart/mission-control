// Settings > Task shaping's "Is task shaping working?" checklist, Run all's targets, the last
// shaped launch and the one place a row's switch rules live, as pure functions and as the markup
// the view draws. Whether it works in a browser is `e2e/specs/task-shaping-verify.spec.ts`'s.
import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { TaskShapingView } from "../src/web/components/TaskShapingView.tsx";
import { ShaperSchema, ShapingConfigSchema, type ShapingConfigView, type ShapingSignInView, type TaskShaping } from "../src/shared/shaping.ts";
import type { Task } from "../src/shared/types.ts";
import { daemonShapingView } from "../src/server/shaping/revisions.ts";
import {
  latestShapedLaunch,
  runAllResultText,
  runAllTargets,
  shapingChecklist,
  shapingList,
  FOLDER_DRY_RUN_UNBOUND,
  FOLDER_FIRST_READ_VERDICT,
  FOLDER_UNREAD_TEXT,
  FOLDER_UNREAD_VERDICT,
  shapingDryRunTarget,
  shapingRowControls,
  shapingRunKey,
  shapingRunStale,
  shapingStageLockKey,
  SIGN_IN_OFF_TEXT,
  type ShapingChecklistInput,
  type ShapingRunAllResult,
} from "../src/web/lib/shaping-settings.ts";
import { SHAPER_SIGN_IN_OFF, type ShaperSignInProps } from "../src/web/useShaperSignIn.ts";
import { RUN_ALL_LIST_UNREAD, RUN_ALL_SHAPER_UNREAD, runAllSequence, type RunAllSteps, type ShapingRunAll } from "../src/web/useShapingRunAll.ts";

const gatherer = (id: string, extra: Record<string, unknown> = {}) => ({
  id, label: `Gatherer ${id}`, stage: "gather",
  transport: { type: "command", command: "/usr/local/bin/repo-notes", args: [], env: ["NOTES_TOKEN"] },
  ...extra,
});
const signed = {
  id: "signed-mcp", label: "Signed MCP", stage: "select",
  transport: { type: "mcp", tool: "get_guidance", server: {
    type: "http", url: "https://tools.acme.example/mcp", headers: {}, auth: { type: "oauth", scope: "mcp:context" },
  } },
};
const unsupported = { id: "future", label: "Future shaper", stage: "audit", transport: { type: "grpc" } };
const CONNECTION = "0123456789abcdef0123456789abcdef";
const REPO = "/repos/billing-api";
const NOW = Date.UTC(2026, 11, 18, 12, 0, 0);
const folder = (id: string, state: "ok" | "invalid" | "refused" | "shadowed", sha256: string | null = "a".repeat(64)) => ({
  id, path: `/state/shapers/${id}`, state, problem: state === "ok" ? null : `The ${state} reason for ${id}.`, sha256,
  shaper: state === "invalid" ? null : ShaperSchema.parse({ ...gatherer(id), label: `Folder ${id}` }),
});

function view(input: Record<string, unknown>): ShapingConfigView {
  return daemonShapingView(ShapingConfigSchema.parse(input));
}

function signInEntry(extra: Partial<ShapingSignInView> = {}): ShapingSignInView {
  return {
    id: CONNECTION, url: "https://tools.acme.example/mcp", scope: "mcp:context", issuer: null,
    state: "signed_out", storage: "keychain", expiresAt: null, attempt: null, reason: null, shapers: ["signed-mcp"], ...extra,
  };
}

function input(extra: Partial<ShapingChecklistInput> = {}): ShapingChecklistInput {
  return {
    config: view({}), discovered: [], folder: { path: "/state/shapers", ignored: 0 }, references: {},
    flags: { shaping: true, signIn: true }, signIns: [], links: {},
    runAll: { repository: REPO, results: {}, running: false }, launch: null, launchLive: false, now: NOW,
    // The panel's first folder read has answered, unless a test says otherwise.
    folderScannedAt: NOW, ...extra,
  };
}

const check = (result: ReturnType<typeof shapingChecklist>, id: string) => result.checks.find((entry) => entry.id === id)!;

function record(extra: Partial<TaskShaping> = {}): TaskShaping {
  return {
    state: "ok", at: NOW - 5 * 60_000, sessionId: "s-1", deliveryId: "d-1", durationMs: 900, entries: 4, bytes: 3_200, truncated: false,
    shapers: [{ id: "g", label: "Gatherer g", stage: "gather", origin: "registered", sha256: null, outcome: "ok", reason: null, durationMs: 900, entries: 4, bytes: 3_200, truncated: false, redacted: false, version: null }],
    ...extra,
  };
}

function task(id: string, shaping: TaskShaping | null, extra: Partial<Task> = {}): Task {
  return { id, title: `Task ${id}`, repoRoot: "/repos/billing-api", sessionId: shaping?.sessionId ?? null, shapingDelivery: shaping?.deliveryId, shaping, ...extra } as Task;
}

test("an empty config says nothing is set up yet, and offers Import beside the shapers found", () => {
  const result = shapingChecklist(input());
  assert.deepEqual(result.verdict, { state: "empty", title: "Nothing is set up yet." });
  assert.deepEqual(result.checks.map((entry) => entry.id), ["flags", "found", "switched-on", "signed-in", "environment", "dry-run", "last-launch"]);
  assert.equal(check(result, "found").title, "No shapers found");
  assert.match(check(result, "found").detail, /put a shaper's folder in \/state\/shapers/);
  assert.deepEqual(check(result, "found").fix, { kind: "import" });
  assert.equal(check(result, "dry-run").state, "idle");
  assert.equal(check(result, "dry-run").fix, null, "nothing to run");
  assert.equal(shapingChecklist(input({ config: null })).verdict.title, "Reading task shaping…");
});

test("a switched-on gatherer that answered reads as working, and names those switched off", () => {
  const config = view({ shapers: [gatherer("a"), gatherer("b")], overrides: { a: true } });
  const target = runAllTargets(shapingList(config)).targets[0]!;
  const results: Record<string, ShapingRunAllResult> = {
    a: { repository: REPO, at: 0, key: shapingRunKey(target), state: "ran", entries: 2, summary: { ...record().shapers[0]!, id: "a", durationMs: 120 } },
  };
  const result = shapingChecklist(input({ config, references: { NOTES_TOKEN: "set" }, runAll: { repository: REPO, results, running: false } }));
  assert.equal(check(result, "switched-on").title, "1 of 2 switched on");
  assert.equal(check(result, "switched-on").detail, "Off: Gatherer b.");
  assert.equal(check(result, "environment").state, "ok");
  assert.deepEqual(check(result, "dry-run").lines.map((line) => line.kind === "text" && line.text), ["Gatherer a: Answered, 2 entries, 120 ms."]);
  assert.equal(check(result, "dry-run").state, "ok");
  assert.deepEqual(check(result, "dry-run").fix, { kind: "run-all" });
  assert.deepEqual(result.verdict, { state: "ready", title: "Task shaping is working." });
});

test("with no shaper on, the switched-on check's fix is to switch one on; with one on, it presses none", () => {
  const none = view({ shapers: [gatherer("a"), gatherer("b"), unsupported] });
  const off = check(shapingChecklist(input({ config: none })), "switched-on");
  assert.equal(off.state, "warn");
  assert.deepEqual(off.fix, { kind: "switch-on", ids: ["a", "b"] }, "only shapers that can run, never an unsupported entry");
  const some = view({ shapers: [gatherer("a"), gatherer("b")], overrides: { a: true } });
  assert.equal(check(shapingChecklist(input({ config: some })), "switched-on").fix, null);
  assert.equal(check(shapingChecklist(input({ config: view({}) })), "switched-on").fix, null, "nothing to switch on");
});

test("a shaper whose run kept no record of it is not counted as answering, so the verdict stays pending", () => {
  const config = view({ shapers: [gatherer("a")], overrides: { a: true } });
  const target = runAllTargets(shapingList(config)).targets[0]!;
  const result = shapingChecklist(input({ config, references: { NOTES_TOKEN: "set" },
    runAll: { repository: REPO, results: { a: { repository: REPO, at: 0, key: shapingRunKey(target), state: "ran", entries: 0, summary: null } }, running: false } }));
  const dryRun = check(result, "dry-run");
  assert.equal(dryRun.state, "idle");
  assert.equal(dryRun.lines[0]!.kind === "text" && dryRun.lines[0]!.text, "Gatherer a: the run kept no record of it, so it did not answer here.");
  assert.deepEqual(result.verdict, { state: "pending", title: "Set up. Run all to check that each shaper answers." });
});

test("a warning before any dry run never claims shaping runs: the verdict only says something needs a look", () => {
  const config = view({ shapers: [gatherer("a")], overrides: { a: true } });
  const result = shapingChecklist(input({ config, references: { NOTES_TOKEN: "unset" } }));
  assert.equal(check(result, "dry-run").state, "idle", "not dry-run yet");
  assert.deepEqual(result.verdict, { state: "attention", title: "Something here needs a look." });
  assert.doesNotMatch(result.verdict.title, /runs|working/);
});

test("a folder shaper's result counts only once a read of the folder taken after it agrees", () => {
  const discovered = [folder("disk", "ok")] as never;
  const config = view({ overrides: { disk: true } });
  const target = runAllTargets(shapingList(config, discovered), new Set(), true).targets[0]!;
  const answered: ShapingRunAllResult = { repository: REPO, at: 1_000, key: shapingRunKey(target), state: "ran", entries: 2, summary: { ...record().shapers[0]!, id: "disk" } };
  const at = (folderScannedAt: number | null, discoveredNow = discovered) => shapingChecklist(input({
    config, discovered: discoveredNow, folderDryRun: true, folderScannedAt, runAll: { repository: REPO, results: { disk: answered }, running: false },
  }));
  // No read of the folder since the run: what ran may already be gone, so it does not count yet.
  for (const scanned of [null, 999]) {
    const waiting = at(scanned);
    const line = check(waiting, "dry-run").lines[0]!;
    assert.equal(line.kind === "text" && line.text, "Folder disk: checking that the shapers folder still holds what ran…", String(scanned));
    assert.equal(waiting.verdict.state, "pending");
  }
  // A read taken after the run still shows that manifest: it counts.
  assert.equal(at(1_000).verdict.state, "ready");
  assert.equal(shapingRunStale(answered, target, REPO, 1_500), null);
  // A later read shows another manifest: the result is for a definition no longer on disk.
  const replaced = at(1_500, [{ ...folder("disk", "ok"), sha256: "c".repeat(64) }] as never);
  assert.equal(check(replaced, "dry-run").lines[0]!.kind === "text" && (check(replaced, "dry-run").lines[0] as { text: string }).text,
    "Folder disk: changed since it was run. Run all again.");
  assert.equal(replaced.verdict.state, "pending");
  // Gone from the folder: nothing is left to count, and the verdict says no shaper is on.
  assert.equal(at(1_500, [] as never).verdict.title, "Nothing is set up yet.");
  // A registered shaper's result needs no folder read.
  assert.equal(shapingRunStale({ ...answered, key: "a@revision:r" }, { id: "a", binding: { expect: "r" } }, REPO, null), null);
});

test("a failed read of the folder stops a folder shaper's answer counting, and a good read restores it", () => {
  const discovered = [folder("disk", "ok")] as never;
  const config = view({ overrides: { disk: true } });
  const target = runAllTargets(shapingList(config, discovered), new Set(), true).targets[0]!;
  const answered: ShapingRunAllResult = { repository: REPO, at: 1_000, key: shapingRunKey(target), state: "ran", entries: 2, summary: { ...record().shapers[0]!, id: "disk" } };
  const at = (folderScannedAt: number | null, folderReadFailed: boolean) => shapingChecklist(input({
    config, discovered, folderDryRun: true, folderScannedAt, folderReadFailed, runAll: { repository: REPO, results: { disk: answered }, running: false },
  }));
  // Answered, then confirmed by a read after the run: working.
  assert.equal(at(2_000, false).verdict.state, "ready");
  // The next read fails: what is on disk now is unknown, so the answer no longer counts.
  const unread = at(null, true);
  const line = check(unread, "dry-run").lines[0]!;
  assert.equal(line.kind === "text" && line.text, "Folder disk: the shapers folder could not be read just now, so this answer is not counted until it is.");
  assert.equal(line.state, "idle");
  assert.equal(unread.verdict.state, "pending");
  assert.equal(shapingRunStale(answered, target, REPO, 2_000, true), "folder-unread", "a failure wins over an older good read");
  // A read succeeds again and still shows that manifest: it counts once more.
  assert.equal(at(3_000, false).verdict.state, "ready");
  // A registered shaper is not affected by the folder read.
  assert.equal(shapingRunStale({ ...answered, key: "a@revision:r" }, { id: "a", binding: { expect: "r" } }, REPO, null, true), null);
});

test("a failed read of the folder keeps the verdict pending even when the last good read held no folder shaper", () => {
  // A registered shaper answered, and the last good read of the folder found nothing in it.
  const config = view({ shapers: [gatherer("a")], overrides: { a: true } });
  const target = runAllTargets(shapingList(config)).targets[0]!;
  const answered: ShapingRunAllResult = { repository: REPO, at: 1_000, key: shapingRunKey(target), state: "ran", entries: 2, summary: { ...record().shapers[0]!, id: "a" } };
  const at = (folderScannedAt: number | null, folderReadFailed: boolean) => shapingChecklist(input({
    config, discovered: [], references: { NOTES_TOKEN: "set" }, folderDryRun: true, folderScannedAt, folderReadFailed,
    runAll: { repository: REPO, results: { a: answered }, running: false },
  }));
  assert.equal(at(2_000, false).verdict.state, "ready");
  // IT may have installed a shaper since, and the next read fails: the verdict cannot say every
  // shaper answers, and the shapers-found check says why.
  const unread = at(null, true);
  assert.deepEqual(unread.verdict, { state: "pending", title: FOLDER_UNREAD_VERDICT });
  assert.equal(check(unread, "found").state, "idle");
  const unreadLine = check(unread, "found").lines[0]!;
  assert.equal(unreadLine.kind === "text" && unreadLine.text, FOLDER_UNREAD_TEXT);
  assert.equal(check(unread, "dry-run").state, "ok", "the registered shaper's own answer still stands");
  // A read succeeds again: working once more, and the line goes.
  const recovered = at(3_000, false);
  assert.equal(recovered.verdict.state, "ready");
  assert.equal(check(recovered, "found").state, "ok");
  assert.deepEqual(check(recovered, "found").lines, []);
  // A real problem still outranks it: a warning says something needs a look.
  const warned = shapingChecklist(input({ config, references: { NOTES_TOKEN: "unset" }, folderReadFailed: true }));
  assert.equal(warned.verdict.title, "Something here needs a look.");
});

test("before the panel's first read of the folder answers, the verdict waits for it", () => {
  // A registered shaper's answer from earlier in this window, kept across a category switch.
  const config = view({ shapers: [gatherer("a")], overrides: { a: true } });
  const target = runAllTargets(shapingList(config)).targets[0]!;
  const answered: ShapingRunAllResult = { repository: REPO, at: 1_000, key: shapingRunKey(target), state: "ran", entries: 2, summary: { ...record().shapers[0]!, id: "a" } };
  const at = (folderScannedAt: number | null) => shapingChecklist(input({
    config, references: { NOTES_TOKEN: "set" }, folderScannedAt, runAll: { repository: REPO, results: { a: answered }, running: false },
  })).verdict;
  assert.deepEqual(at(null), { state: "pending", title: FOLDER_FIRST_READ_VERDICT }, "a shaper IT installed may not be listed yet");
  assert.equal(at(2_000).state, "ready");
});

test("Stop during a read of the shapers aborts that read and ends the run without reporting a failure", async () => {
  const abort = new AbortController();
  const signals: AbortSignal[] = [];
  const failures: string[] = [];
  const done = runAllSequence(REPO, abort.signal, {
    // Held until aborted, as a slow daemon would hold it.
    readTargets: (signal) => new Promise((resolve) => {
      signals.push(signal);
      signal.addEventListener("abort", () => resolve(null));
    }),
    test: async () => { throw new Error("not expected"); },
    put: () => {}, setCurrent: () => {}, fail: (problem) => { failures.push(problem); },
  });
  await Promise.resolve();
  abort.abort();
  await done;
  assert.equal(signals.length, 1);
  assert.equal(signals[0], abort.signal, "the read is given Stop's signal");
  assert.deepEqual(failures, []);
});

test("the checklist's anchor is one no shaper row can have", () => {
  // Every shaper id is lowercase kebab-case and a folder name cannot hold "/": a shaper named
  // `verify` anchors at `task-shaping/verify`, never at the checklist's.
  const config = view({ shapers: [gatherer("verify")] });
  const html = render({ config });
  assert.equal(html.split('data-anchor="task-shaping/checklist/verify"').length - 1, 1);
  assert.equal(html.split('data-anchor="task-shaping/verify"').length - 1, 1, "the shaper's row");
});

test("a refusal keeps saying why, even once the definition it was refused for has changed", () => {
  const refused: ShapingRunAllResult = { repository: REPO, at: 0, key: "k", state: "refused", reason: "It changed." };
  for (const stale of [null, "definition", "repository", "folder"] as const) {
    assert.deepEqual(runAllResultText("A", refused, stale), { state: "warn", text: "A: not run. It changed." }, String(stale));
  }
});

test("a result is bound to the repository it ran against: picking another one makes it stale until Run all runs again", () => {
  const config = view({ shapers: [gatherer("a")], overrides: { a: true } });
  const target = runAllTargets(shapingList(config)).targets[0]!;
  const answered: ShapingRunAllResult = { repository: REPO, at: 0, key: shapingRunKey(target), state: "ran", entries: 2, summary: { ...record().shapers[0]!, id: "a" } };
  const at = (repository: string, results: Record<string, ShapingRunAllResult>) =>
    shapingChecklist(input({ config, references: { NOTES_TOKEN: "set" }, runAll: { repository, results, running: false } }));
  // Ran and answered against the repository picked: working.
  assert.equal(at(REPO, { a: answered }).verdict.state, "ready");
  assert.equal(at(` ${REPO} `, { a: answered }).verdict.state, "ready", "the picked text is compared trimmed, as Run all sends it");
  // Another repository is picked: A's answer says nothing of it.
  const other = at("/repos/other-api", { a: answered });
  const line = check(other, "dry-run").lines[0]!;
  assert.equal(line.kind === "text" && line.text, "Gatherer a: last run against another repository. Run all again for this one.");
  assert.equal(line.state, "idle");
  assert.equal(other.verdict.state, "pending");
  assert.equal(shapingRunStale(answered, target, "/repos/other-api"), "repository");
  assert.equal(shapingRunStale(answered, { ...target, binding: { expect: "newer" } }, REPO), "definition", "a replaced definition wins over the repository");
  assert.equal(shapingRunStale(answered, target, REPO), null);
  // Run all against the new repository records it, and the verdict follows.
  assert.equal(at("/repos/other-api", { a: { ...answered, repository: "/repos/other-api" } }).verdict.state, "ready");
});

test("Run all records the repository it ran against on every result", async () => {
  const results: ShapingRunAllResult[] = [];
  await runAllSequence("/repos/other-api", new AbortController().signal, {
    readTargets: async () => [{ id: "a", label: "A", binding: { expect: "rev-a" } }],
    test: async (request) => ran(request.id, 1),
    put: (_id, result) => { results.push(result); },
    setCurrent: () => {},
    fail: () => { throw new Error("not expected"); },
  });
  assert.deepEqual(results.map((result) => [result.state, result.repository]), [["running", "/repos/other-api"], ["ran", "/repos/other-api"]]);
});

test("the verdict never says working before a current dry run shows every shaper answering", () => {
  const config = view({ shapers: [gatherer("a")], overrides: { a: true } });
  const target = runAllTargets(shapingList(config)).targets[0]!;
  const verdict = (results: Record<string, ShapingRunAllResult>, running = false) =>
    shapingChecklist(input({ config, references: { NOTES_TOKEN: "set" }, runAll: { repository: REPO, results, running } })).verdict;
  const pending = { state: "pending", title: "Set up. Run all to check that each shaper answers." };
  // Not dry-run yet, running, stopped, or stale since a replacement: nothing shows it answers.
  assert.deepEqual(verdict({}), pending);
  assert.deepEqual(verdict({ a: { repository: REPO, at: 0, key: shapingRunKey(target), state: "running" } }, true), pending);
  assert.deepEqual(verdict({ a: { repository: REPO, at: 0, key: shapingRunKey(target), state: "stopped" } }), pending);
  assert.deepEqual(verdict({ a: { repository: REPO, at: 0, key: "a@revision:older", state: "ran", entries: 2, summary: { ...record().shapers[0]!, id: "a" } } }), pending);
  // A current answer: working.
  assert.deepEqual(verdict({ a: { repository: REPO, at: 0, key: shapingRunKey(target), state: "ran", entries: 2, summary: { ...record().shapers[0]!, id: "a" } } }),
    { state: "ready", title: "Task shaping is working." });
});

test("Stop stays while a run is going, even once the last shaper it could run is switched off", () => {
  // The only runnable shaper was switched off while its dry run is in flight.
  const config = view({ shapers: [gatherer("a")], overrides: { a: false } });
  const running = check(shapingChecklist(input({ config, runAll: { repository: REPO, results: { a: { repository: REPO, at: 0, key: "a@revision:x", state: "running" } }, running: true } })), "dry-run");
  assert.deepEqual(running.fix, { kind: "run-all" });
  assert.equal(check(shapingChecklist(input({ config })), "dry-run").fix, null, "not running, nothing to run: no fix");
  const html = render({ config, runAll: { repository: "/repos/billing-api", setRepository: () => {}, running: true, current: "a", results: {}, problem: null, start: () => {}, stop: () => {} } });
  const dryRun = html.slice(html.indexOf('aria-label="Dry run"'), html.indexOf('aria-label="Last shaped launch"'));
  assert.match(dryRun, />Stop<\/button>/);
});

test("a result for a definition replaced since it ran reads as stale, not as the new one's outcome", () => {
  const config = view({ shapers: [gatherer("a")], overrides: { a: true } });
  const results: Record<string, ShapingRunAllResult> = { a: { repository: REPO, at: 0, key: "a@revision:older", state: "ran", entries: 2, summary: null } };
  const line = check(shapingChecklist(input({ config, runAll: { repository: REPO, results, running: false } })), "dry-run").lines[0]!;
  assert.equal(line.kind === "text" && line.text, "Gatherer a: changed since it was run. Run all again.");
  assert.equal(line.state, "idle");
});

test("a refused or failed run warns on its own line; the others still read", () => {
  assert.deepEqual(runAllResultText("A", { repository: REPO, at: 0, key: "k", state: "refused", reason: "It changed." }, null), { state: "warn", text: "A: not run. It changed." });
  const failed = { ...record().shapers[0]!, outcome: "timed_out" as const, reason: "No answer in 30 s.", durationMs: 30_000 };
  assert.deepEqual(runAllResultText("A", { repository: REPO, at: 0, key: "k", state: "ran", entries: 0, summary: failed }, null),
    { state: "warn", text: `A: Timed out, ${failed.durationMs.toLocaleString()} ms. No answer in 30 s.` });
  assert.deepEqual(runAllResultText("A", { repository: REPO, at: 0, key: "k", state: "ran", entries: 0, summary: null }, null),
    { state: "idle", text: "A: the run kept no record of it, so it did not answer here." }, "not applying is not answering");
  assert.deepEqual(runAllResultText("A", undefined, null), { state: "idle", text: "A: not run yet." });
  assert.deepEqual(runAllResultText("A", { repository: REPO, at: 0, key: "k", state: "stopped" }, null), { state: "idle", text: "A: stopped before it finished." });
});

test("Run all covers registered and ok folder shapers, bound to revision and manifest, and says why it leaves the rest out", () => {
  const config = view({ shapers: [gatherer("reg"), gatherer("off"), unsupported], overrides: { reg: true, future: true } });
  const groups = shapingList(config, [folder("disk", "ok"), folder("broken", "refused"), folder("unread", "ok", null)] as never);
  const { targets, skipped } = runAllTargets(groups, new Set(), true);
  assert.deepEqual(targets.map((entry) => [entry.id, entry.binding]), [
    ["reg", { expect: config.revisions.reg }],
    ["disk", { manifest: "a".repeat(64) }],
  ]);
  assert.deepEqual(skipped.map((entry) => entry.id).sort(), ["future", "unread"].sort());
  assert.equal(shapingRunKey(targets[1]!), `disk@manifest:${"a".repeat(64)}`);
  // Against a daemon that does not say it binds a folder dry run, no folder shaper is sent one.
  const unbound = runAllTargets(groups);
  assert.deepEqual(unbound.targets.map((entry) => entry.id), ["reg"]);
  assert.equal(unbound.skipped.find((entry) => entry.id === "disk")!.reason, FOLDER_DRY_RUN_UNBOUND);
  // A row waiting on its revision is left out with that reason.
  const waiting = runAllTargets(groups, new Set(["row:reg"]), true);
  assert.ok(!waiting.targets.some((entry) => entry.id === "reg"));
  assert.match(waiting.skipped.find((entry) => entry.id === "reg")!.reason, /Waiting for the update/);
  // A view from a daemon that sends no revisions leaves registered shapers out.
  const bare = { ...config, revisions: undefined } as unknown as ShapingConfigView;
  assert.match(runAllTargets(shapingList(bare)).skipped.find((entry) => entry.id === "reg")!.reason, /did not say which definition/);
});

test("a switched-on shaper that signs in names its connection by host and scope, with the controls its state offers", () => {
  const config = view({ shapers: [signed], overrides: { "signed-mcp": true } });
  const signedOut = shapingChecklist(input({ config, signIns: [signInEntry()] }));
  const line = check(signedOut, "signed-in").lines[0]!;
  assert.equal(line.kind, "sign-in");
  if (line.kind !== "sign-in") return;
  assert.equal(line.label, "tools.acme.example, scope mcp:context");
  assert.equal(line.controlKey, `connection:${CONNECTION}`);
  assert.equal(line.shaper, "signed-mcp");
  assert.equal(line.row.text, "Not signed in.");
  assert.deepEqual(signedOut.verdict, { state: "attention", title: "One shaper is not being called." });
  // Signed in, with the access token's expiry.
  const expiresAt = new Date(2026, 11, 18, 15, 40).getTime();
  const held = shapingChecklist(input({ config, signIns: [signInEntry({ state: "signed_in", expiresAt })], now: new Date(2026, 11, 18, 9, 0).getTime() }));
  const heldLine = check(held, "signed-in").lines[0]!;
  assert.equal(heldLine.kind === "sign-in" && heldLine.row.text, "Signed in. Kept in the macOS Keychain. Access token valid until 15:40.");
  assert.equal(check(held, "signed-in").state, "ok");
  // Before the daemon lists the connection: one line for the shaper, keyed by its row.
  const unlisted = check(shapingChecklist(input({ config })), "signed-in").lines[0]!;
  assert.equal(unlisted.kind === "sign-in" && unlisted.controlKey, "row:signed-mcp");
});

test("shapers sharing a connection draw one sign-in line, each shaper is counted, and signing in moves the verdict", () => {
  const OTHER = "fedcba9876543210fedcba9876543210";
  const twin = { ...signed, id: "signed-twin", label: "Signed twin" };
  const elsewhere = {
    ...signed, id: "other-mcp", label: "Other MCP",
    transport: { ...signed.transport, server: { ...signed.transport.server, url: "https://other.acme.example/mcp" } },
  };
  const config = view({ shapers: [signed, twin, elsewhere], overrides: { "signed-mcp": true, "signed-twin": true, "other-mcp": true } });
  const shared = (state: ShapingSignInView["state"]) => signInEntry({ state, shapers: ["signed-mcp", "signed-twin"], ...(state === "signed_in" ? { expiresAt: NOW + 3_600_000 } : {}) });
  const distinct = (state: ShapingSignInView["state"]) => signInEntry({
    id: OTHER, url: "https://other.acme.example/mcp", state, shapers: ["other-mcp"], ...(state === "signed_in" ? { expiresAt: NOW + 3_600_000 } : {}),
  });
  const lines = (result: ReturnType<typeof shapingChecklist>) => check(result, "signed-in").lines.map((line) =>
    line.kind === "sign-in" ? [line.label, line.controlKey, line.shaper, line.state] : null);

  // Both signed out: two lines, one per connection, and all three shapers are not being called.
  const out = shapingChecklist(input({ config, signIns: [shared("signed_out"), distinct("signed_out")] }));
  assert.deepEqual(lines(out), [
    ["tools.acme.example, scope mcp:context", `connection:${CONNECTION}`, "signed-mcp", "warn"],
    ["other.acme.example, scope mcp:context", `connection:${OTHER}`, "other-mcp", "warn"],
  ]);
  assert.equal(check(out, "signed-in").title, "0 of 2 sign-ins held");
  assert.equal(out.verdict.title, "3 shapers are not being called.");

  // The shared connection signs in: both its shapers are called; the other one still is not.
  const half = shapingChecklist(input({ config, signIns: [shared("signed_in"), distinct("signed_out")] }));
  assert.deepEqual(lines(half).map((line) => line && line[3]), ["ok", "warn"]);
  assert.equal(check(half, "signed-in").title, "1 of 2 sign-ins held");
  assert.equal(check(half, "signed-in").state, "warn");
  assert.equal(half.verdict.title, "One shaper is not being called.");

  // Both signed in: the check passes, and with no dry run yet the verdict waits on answering.
  const held = shapingChecklist(input({ config, signIns: [shared("signed_in"), distinct("signed_in")] }));
  assert.equal(check(held, "signed-in").title, "Signed in");
  assert.equal(check(held, "signed-in").state, "ok");
  assert.deepEqual(held.verdict, { state: "pending", title: "Set up. Run all to check that each shaper answers." });

  // Before the daemon lists either connection, the two shapers on one server still share a line,
  // keyed by the first one's row, and the distinct server has its own.
  const unlisted = shapingChecklist(input({ config }));
  assert.deepEqual(lines(unlisted), [
    ["tools.acme.example, scope mcp:context", "row:signed-mcp", "signed-mcp", "warn"],
    ["other.acme.example, scope mcp:context", "row:other-mcp", "other-mcp", "warn"],
  ]);
  assert.equal(unlisted.verdict.title, "3 shapers are not being called.");
});

test("the checklist draws one set of sign-in controls for a shared connection, named by it", () => {
  const twin = { ...signed, id: "signed-twin", label: "Signed twin" };
  const config = view({ shapers: [signed, twin], overrides: { "signed-mcp": true, "signed-twin": true } });
  const signIn: ShaperSignInProps = { ...SHAPER_SIGN_IN_OFF, enabled: true, signIns: [signInEntry({ shapers: ["signed-mcp", "signed-twin"] })] };
  const html = render({ config, signIn });
  const checkHtml = html.slice(html.indexOf('aria-label="Signed in"'), html.indexOf('aria-label="Environment variables"'));
  assert.equal(checkHtml.split('aria-label="Sign in tools.acme.example, scope mcp:context"').length - 1, 1);
  assert.match(html, /<strong>0 of 1 sign-in held<\/strong>/);
});

test("with shaper-sign-in off, a marked shaper is not called, the flags check links to the flag, and the line says so", () => {
  const config = view({ shapers: [signed], overrides: { "signed-mcp": true } });
  const result = shapingChecklist(input({ config, flags: { shaping: true, signIn: false } }));
  assert.equal(check(result, "flags").state, "warn");
  assert.match(check(result, "flags").detail, /Shaper sign-in is off, so the switched-on shaper that signs in is not called\./);
  assert.deepEqual(check(result, "flags").fix, { kind: "flag", flag: "shaper-sign-in" });
  assert.equal(check(result, "signed-in").detail, SIGN_IN_OFF_TEXT);
  assert.equal(result.verdict.title, "One shaper is not being called.");
});

test("found names folder entries that cannot run, and environment names variables reported unset", () => {
  const config = view({ shapers: [gatherer("a")], overrides: { a: true } });
  const result = shapingChecklist(input({ config, discovered: [folder("broken", "refused"), folder("a", "shadowed")] as never, references: { NOTES_TOKEN: "unset" } }));
  assert.equal(check(result, "found").title, "3 shapers found");
  assert.deepEqual(check(result, "found").lines.map((line) => line.kind === "text" && line.text).sort(), [
    "Folder a: Shadowed. The shadowed reason for a.",
    "Folder broken: Refused. The refused reason for broken.",
  ]);
  assert.equal(check(result, "environment").state, "warn");
  assert.deepEqual(check(result, "environment").lines.map((line) => line.kind === "text" && line.text), ["Gatherer a: NOTES_TOKEN not set."]);
  assert.equal(result.verdict.title, "Something here needs a look.");
});

test("a variable the daemon has not reported on is never counted as set: the check waits, beside set and unset ones", () => {
  const config = view({ shapers: [gatherer("a"), gatherer("b", { transport: { type: "command", command: "/bin/b", args: [], env: ["B_TOKEN", "B_HOME"] } })], overrides: { a: true, b: true } });
  const environment = (references: Record<string, "set" | "unset">) => check(shapingChecklist(input({ config, references, runAll: { repository: REPO, results: {}, running: false } })), "environment");
  // Nothing reported yet, as before the panel's first read answers.
  const waiting = environment({});
  assert.equal(waiting.state, "idle");
  assert.equal(waiting.title, "Checking environment variables…");
  assert.equal(waiting.detail, "Mission Control has not said yet whether each one is set.");
  assert.deepEqual(waiting.lines.map((line) => line.kind === "text" && line.text), [
    "Gatherer a: NOTES_TOKEN not reported yet.",
    "Gatherer b: B_TOKEN, B_HOME not reported yet.",
  ]);
  // Some set, one still unreported: still waiting, naming only the unreported one.
  const partial = environment({ NOTES_TOKEN: "set", B_TOKEN: "set" });
  assert.equal(partial.state, "idle");
  assert.deepEqual(partial.lines.map((line) => line.kind === "text" && line.text), ["Gatherer b: B_HOME not reported yet."]);
  // An unset one warns, and the unreported one is still listed after it.
  const unset = environment({ NOTES_TOKEN: "unset", B_TOKEN: "set" });
  assert.equal(unset.state, "warn");
  assert.equal(unset.title, "Environment variables not set");
  assert.deepEqual(unset.lines.map((line) => [line.state, line.kind === "text" && line.text]), [
    ["warn", "Gatherer a: NOTES_TOKEN not set."],
    ["idle", "Gatherer b: B_HOME not reported yet."],
  ]);
  // Every name reported set: the check passes.
  const set = environment({ NOTES_TOKEN: "set", B_TOKEN: "set", B_HOME: "set" });
  assert.equal(set.state, "ok");
  assert.equal(set.title, "Environment variables set");
  assert.deepEqual(set.lines, []);
});

test("the last shaped launch is the newest current record, worded from the record, and opens its session", () => {
  const older = task("t-1", record({ at: NOW - 60 * 60_000, sessionId: "s-old", deliveryId: "d-old" }));
  const newer = task("t-2", record({ at: NOW - 5 * 60_000, sessionId: "s-new", deliveryId: "d-new", state: "degraded",
    shapers: [{ ...record().shapers[0]!, outcome: "failed", reason: "Exited 1." }] }));
  // A record from an earlier delivery is not this task's current one.
  const stale = task("t-3", record({ at: NOW, sessionId: "s-stale", deliveryId: "d-a" }), { shapingDelivery: "d-b" });
  const launch = latestShapedLaunch([older, newer, stale]);
  assert.deepEqual(launch && { taskId: launch.taskId, sessionId: launch.sessionId, repository: launch.repository }, { taskId: "t-2", sessionId: "s-new", repository: "billing-api" });
  const result = shapingChecklist(input({ launch, launchLive: true }));
  const last = check(result, "last-launch");
  assert.equal(last.state, "warn");
  assert.equal(last.title, "Last shaped launch received 4 entries");
  assert.equal(last.detail, "Task t-2 in billing-api, 5m ago: degraded: g failed; 4 entries.");
  assert.deepEqual(last.fix, { kind: "open-session", sessionId: "s-new", live: true });
  assert.equal(latestShapedLaunch([task("t-4", null)]), null);
});

test("a row's switch rules live in one place: locks, revision binding and refusals to switch on", () => {
  const config = view({ shapers: [gatherer("a"), unsupported], overrides: { future: false } });
  const groups = shapingList(config, [folder("disk", "ok")] as never);
  const at = (id: string) => {
    const group = groups.find((candidate) => candidate.rows.some((row) => row.id === id))!;
    return { row: group.rows.find((row) => row.id === id)!, group };
  };
  const free = { busy: false, locked: new Set<string>(), awaitingRevision: new Set<string>(), config, folderDryRun: true };
  const a = at("a");
  const controls = shapingRowControls(a.row, a.group, free);
  assert.deepEqual(controls.switchIntent, { kind: "enable", id: "a", enabled: true, expect: config.revisions.a });
  assert.equal(controls.switchDisabled, false);
  assert.equal(controls.switchTooltip, "Switch Gatherer a on immediately in every window.");
  assert.deepEqual(controls.dryRun, { expect: config.revisions.a });
  assert.equal(controls.movable, true);
  assert.equal(controls.removable, true);
  // Its own write in flight locks the row; a move in its stage locks only the moves.
  assert.equal(shapingRowControls(a.row, a.group, { ...free, locked: new Set(["row:a"]) }).switchDisabled, true);
  const stage = shapingRowControls(a.row, a.group, { ...free, locked: new Set([shapingStageLockKey("gather")]) });
  assert.equal(stage.stageBusy, true);
  assert.equal(stage.switchDisabled, false);
  // Waiting on a revision: nothing is offered.
  const waiting = shapingRowControls(a.row, a.group, { ...free, awaitingRevision: new Set(["row:a"]) });
  assert.equal(waiting.switchDisabled, true);
  assert.equal(waiting.switchTooltip, "Waiting for the update that carries this shaper's latest change.");
  assert.equal(waiting.dryRun, null);
  // An entry this build cannot run cannot be switched on.
  const future = at("future");
  const blocked = shapingRowControls(future.row, future.group, free);
  assert.equal(blocked.switchDisabled, true);
  assert.equal(blocked.switchTooltip, "This build cannot run it, so it cannot be switched on.");
  assert.equal(blocked.dryRun, null);
  // A folder shaper is bound to its manifest, and is neither moved nor removed here.
  const disk = at("disk");
  const found = shapingRowControls(disk.row, disk.group, free);
  assert.deepEqual(found.switchIntent, { kind: "enable", id: "disk", enabled: false, manifest: "a".repeat(64) });
  assert.deepEqual(found.dryRun, { manifest: "a".repeat(64) });
  assert.equal(found.movable, false);
  assert.equal(found.removable, false);
  // The row and Run all read one rule: against a daemon that does not bind it, no folder dry run.
  assert.equal(shapingRowControls(disk.row, disk.group, { ...free, folderDryRun: false }).dryRun, null);
  for (const folderDryRun of [true, false]) {
    for (const [id, awaiting] of [["a", new Set<string>()], ["a", new Set(["row:a"])], ["disk", new Set<string>()], ["future", new Set<string>()]] as const) {
      const { row, group } = at(id);
      const own = shapingRowControls(row, group, { ...free, awaitingRevision: awaiting, folderDryRun }).dryRun;
      assert.deepEqual(own, shapingDryRunTarget(row, group, awaiting, folderDryRun).binding, `${id} ${folderDryRun}`);
    }
  }
});

// ---------------------------------------------------------------------------------------------
// Run all's sequence

/** A dry run held until the test answers it, or aborted by the signal it was sent with. */
interface HeldRun {
  id: string;
  request: Record<string, unknown>;
  signal: AbortSignal;
  answer: (reply: Awaited<ReturnType<RunAllSteps["test"]>>) => void;
}

function harness(targets: Array<{ id: string; label: string; binding: { expect: string } | { manifest: string } }>) {
  const results: Record<string, ShapingRunAllResult[]> = {};
  const runs: HeldRun[] = [];
  const waiting: Array<() => void> = [];
  const steps: RunAllSteps = {
    readTargets: async () => targets,
    test: (request, signal) => new Promise((answer) => {
      runs.push({ id: request.id, request, signal, answer });
      signal.addEventListener("abort", () => answer({ ok: false, aborted: true, reason: "The operation was aborted." }));
      for (const wake of waiting.splice(0)) wake();
    }),
    put: (id, result) => { (results[id] ??= []).push(result); },
    setCurrent: () => {},
    fail: () => { throw new Error("not expected"); },
  };
  /** Resolves once `count` dry runs have been sent. */
  const sent = async (count: number): Promise<void> => {
    while (runs.length < count) await new Promise<void>((wake) => waiting.push(wake));
  };
  return { steps, results, runs, sent };
}

const ran = (id: string, entries: number) => ({
  ok: true as const,
  run: { summary: { ...record(), shapers: [{ ...record().shapers[0]!, id }] }, section: "", entries: Array.from({ length: entries }, () => ({}) as never) },
});

test("Stop aborts the shaper running now, keeps the result before it, records it stopped and starts no later one", async () => {
  const targets = [
    { id: "a", label: "A", binding: { expect: "rev-a" } },
    { id: "b", label: "B", binding: { manifest: "b".repeat(64) } },
    { id: "c", label: "C", binding: { expect: "rev-c" } },
  ];
  const { steps, results, runs, sent } = harness(targets);
  const abort = new AbortController();
  const done = runAllSequence("/repos/billing-api", abort.signal, steps);
  await sent(1);
  runs[0]!.answer(ran("a", 2));
  await sent(2);
  // B is running, bound to its manifest, when Stop is pressed.
  assert.deepEqual(runs[1]!.request, { id: "b", repository: "/repos/billing-api", prompt: "", manifest: "b".repeat(64) });
  abort.abort();
  await done;
  assert.equal(runs[1]!.signal.aborted, true, "the request in flight is aborted");
  assert.deepEqual(results.a!.map((result) => result.state), ["running", "ran"], "the finished result stays");
  assert.deepEqual(results.b!.map((result) => result.state), ["running", "stopped"]);
  assert.equal(runs.length, 2, "C is never sent");
  assert.equal(results.c, undefined);
});

test("a refused run is recorded on its shaper and the next shaper still runs", async () => {
  const targets = [
    { id: "folder", label: "Folder", binding: { manifest: "f".repeat(64) } },
    { id: "registered", label: "Registered", binding: { expect: "rev-r" } },
  ];
  const { steps, results, runs, sent } = harness(targets);
  const done = runAllSequence("/repos/billing-api", new AbortController().signal, steps);
  await sent(1);
  runs[0]!.answer({ ok: false, aborted: false, reason: "\"folder\" changed in the shapers folder since it was shown here, so it was not run." });
  await sent(2);
  assert.deepEqual(runs[1]!.request, { id: "registered", repository: "/repos/billing-api", prompt: "", expect: "rev-r" });
  runs[1]!.answer(ran("registered", 3));
  await done;
  const { at: refusedAt, ...refused } = results.folder!.at(-1)!;
  assert.equal(typeof refusedAt, "number", "every result says when it was recorded");
  assert.deepEqual(refused, {
    key: shapingRunKey(targets[0]!), repository: "/repos/billing-api", state: "refused", reason: "\"folder\" changed in the shapers folder since it was shown here, so it was not run.",
  });
  const last = results.registered!.at(-1)!;
  assert.equal(last.state, "ran");
  assert.equal(last.state === "ran" && last.entries, 3);
  assert.equal(last.key, shapingRunKey(targets[1]!));
});

test("a shaper switched off before its turn is skipped, and one read with a new definition is keyed by it", async () => {
  let reads = 0;
  const results: Record<string, ShapingRunAllResult> = {};
  const sentIds: string[] = [];
  await runAllSequence("/repos/billing-api", new AbortController().signal, {
    // The order names both; by the time each turn starts, A has a new revision and B is off.
    readTargets: async () => (reads++ === 0
      ? [{ id: "a", label: "A", binding: { expect: "old" } }, { id: "b", label: "B", binding: { expect: "rev-b" } }]
      : [{ id: "a", label: "A", binding: { expect: "new" } }]),
    test: async (request) => { sentIds.push(`${request.id}:${"expect" in request ? request.expect : ""}`); return ran(request.id, 1); },
    put: (id, result) => { results[id] = result; },
    setCurrent: () => {},
    fail: () => { throw new Error("not expected"); },
  });
  assert.deepEqual(sentIds, ["a:new"]);
  assert.equal(results.a!.key, "a@revision:new");
  assert.equal(results.b, undefined);
});

test("a shaper list that cannot be read is never taken for an empty one, first or at a later turn", async () => {
  // The first read fails: nothing runs, and the run says why.
  const failures: string[] = [];
  const sent: string[] = [];
  const put: Record<string, ShapingRunAllResult> = {};
  const steps = (reads: Array<Array<{ id: string; label: string; binding: { expect: string } }> | null>): RunAllSteps => ({
    readTargets: async () => reads.shift() ?? null,
    test: async (request) => { sent.push(request.id); return ran(request.id, 1); },
    put: (id, result) => { put[id] = result; },
    setCurrent: () => {},
    fail: (problem) => { failures.push(problem); },
  });
  await runAllSequence("/repos/billing-api", new AbortController().signal, steps([null]));
  assert.deepEqual(failures, [RUN_ALL_LIST_UNREAD]);
  assert.deepEqual(sent, [], "no dry run starts");
  assert.deepEqual(put, {});

  // The order reads, then B's own read fails as its turn comes: B is recorded as not run, under
  // the definition the order read, and C still runs.
  const order = [
    { id: "a", label: "A", binding: { expect: "rev-a" } },
    { id: "b", label: "B", binding: { expect: "rev-b" } },
    { id: "c", label: "C", binding: { expect: "rev-c" } },
  ];
  await runAllSequence("/repos/billing-api", new AbortController().signal, steps([order, order, null, order]));
  assert.deepEqual(failures, [RUN_ALL_LIST_UNREAD], "a later failed read does not fail the whole run");
  assert.deepEqual(sent, ["a", "c"], "B is not run against a definition nobody read");
  const { at: _at, ...unreadB } = put.b!;
  assert.deepEqual(unreadB, { repository: REPO, key: "b@revision:rev-b", state: "refused", reason: RUN_ALL_SHAPER_UNREAD });
  assert.equal(put.c!.state, "ran");
  // Aborted while the first read is in flight: a stop is not reported as a failed read.
  const abort = new AbortController();
  const stopped: string[] = [];
  await runAllSequence("/repos/billing-api", abort.signal, {
    readTargets: async () => { abort.abort(); return null; },
    test: async () => { throw new Error("not expected"); },
    put: () => {}, setCurrent: () => {}, fail: (problem) => { stopped.push(problem); },
  });
  assert.deepEqual(stopped, []);
});

test("the dry-run check says when Run all could not read the shapers to start from, and on that shaper's own line", () => {
  const config = view({ shapers: [gatherer("a")], overrides: { a: true } });
  const target = runAllTargets(shapingList(config)).targets[0]!;
  const failed = check(shapingChecklist(input({ config, runAll: { repository: REPO, results: {}, running: false, problem: RUN_ALL_LIST_UNREAD } })), "dry-run");
  assert.equal(failed.state, "warn");
  assert.equal(failed.title, "Run all could not start");
  assert.equal(failed.lines[0]!.kind === "text" && failed.lines[0]!.text, RUN_ALL_LIST_UNREAD);
  const unread = check(shapingChecklist(input({ config, runAll: {
    repository: REPO, results: { a: { repository: REPO, at: 0, key: shapingRunKey(target), state: "refused", reason: RUN_ALL_SHAPER_UNREAD } }, running: false,
  } })), "dry-run");
  assert.equal(unread.state, "warn");
  assert.equal(unread.lines[0]!.kind === "text" && unread.lines[0]!.text, `Gatherer a: not run. ${RUN_ALL_SHAPER_UNREAD}`);
});

// ---------------------------------------------------------------------------------------------
// The markup

function render(props: Record<string, unknown>): string {
  return renderToStaticMarkup(createElement(TaskShapingView, {
    config: view({}), references: {}, onSet: async () => "saved" as const,
    onTest: async () => ({ ok: false as const, aborted: false, reason: "" }),
    repositories: async () => [], now: NOW, ...props,
  }));
}

/** The markup of one row, by its accessible name. */
function rowMarkup(html: string, label: string): string {
  const start = html.indexOf(`role="group" aria-label="${label}"`);
  assert.notEqual(start, -1, `no row named ${label}`);
  const next = html.indexOf('class="shaping-row"', start + 1);
  return html.slice(start, next === -1 ? undefined : next);
}

test("the panel opens on the question, its verdict and each check, before the list", () => {
  const html = render({ config: view({}) });
  const at = (text: string) => html.indexOf(text);
  assert.match(html, /<div class="shaping-verify" data-anchor="task-shaping\/checklist\/verify" role="group" aria-labelledby="shaping-verify-question"><h3 class="shaping-verify-question" id="shaping-verify-question">Is task shaping working\?<\/h3>/);
  // Each check is a list item named for what it checks, so a reader and a spec find it by name.
  for (const name of ["Feature flags", "Shapers found", "Switched on", "Signed in", "Environment variables", "Dry run", "Last shaped launch"]) {
    assert.match(html, new RegExp(`<li class="shaping-check is-[a-z]+" aria-label="${name}">`), name);
  }
  assert.doesNotMatch(html, /data-check/);
  assert.match(html, /<h4 class="shaping-verdict-title" role="status">Nothing is set up yet\.<\/h4>/);
  assert.match(html, /aria-label="1 of 7 checks pass"/);
  assert.ok(at("Is task shaping working?") < at('data-anchor="task-shaping/shapers"'));
  // The checklist's Import never shares a name with the list's own.
  assert.match(html, />Import a manifest…<\/button>/);
  assert.match(html, />Import manifest…<\/button>/);
});

test("a compact line holds the stage badge, label, chips and switch; Details holds the rest, closed by default", () => {
  const config = view({ shapers: [gatherer("a"), signed], overrides: { a: true } });
  const signIn: ShaperSignInProps = { ...SHAPER_SIGN_IN_OFF, enabled: true, signIns: [signInEntry()] };
  const html = render({ config, signIn });
  const row = rowMarkup(html, "Gatherer a");
  const line = row.slice(0, row.indexOf("<details"));
  assert.match(line, /<span class="shaping-stage-badge is-gather">Gather<\/span>/);
  assert.match(line, /<span class="shaping-chip">Command<\/span>/);
  assert.match(line, /aria-label="Gatherer a: on" aria-pressed="true"/);
  assert.doesNotMatch(line, /Remove|Dry-run|Move /, "the rest is under Details");
  assert.match(row, /<details class="shaping-row-details"><summary[^>]*>Details<\/summary>/);
  assert.match(row.slice(row.indexOf("<details")), /aria-label="Dry-run Gatherer a"/);
  // The signed shaper's badge says its state; its controls are in Details, and the checklist's
  // controls name the connection, so no two buttons share a name.
  const signedRow = rowMarkup(html, "Signed MCP");
  assert.match(signedRow.slice(0, signedRow.indexOf("<details")), /<span class="shaping-chip shaping-compact-sign-in is-signed_out">Not signed in<\/span>/);
  assert.match(signedRow, /aria-label="Sign in Signed MCP"/);
  assert.match(html, /stage-explainer"><span><strong>Gather<\/strong> Read each repository/);
});

test("Details opens itself for a removal to confirm or a sign-in refusal, and on a search jump to its row", () => {
  const config = view({ shapers: [gatherer("a"), signed] });
  const refused: ShaperSignInProps = { ...SHAPER_SIGN_IN_OFF, enabled: true, signIns: [signInEntry()], errors: { "row:signed-mcp": "Refused." } };
  assert.match(rowMarkup(render({ config, signIn: refused }), "Signed MCP"), /<details class="shaping-row-details" open="">/);
  assert.doesNotMatch(rowMarkup(render({ config, signIn: refused }), "Gatherer a"), /<details class="shaping-row-details" open="">/);
  const jumped = render({ config, jumpAnchor: "task-shaping/a", jumpRequestId: 1 });
  assert.match(rowMarkup(jumped, "Gatherer a"), /<details class="shaping-row-details" open="">/);
  assert.doesNotMatch(rowMarkup(jumped, "Signed MCP"), /<details class="shaping-row-details" open="">/);
  // The anchor stays on the row, which holds the Details it opened.
  assert.match(jumped, /data-anchor="task-shaping\/a" role="group" aria-label="Gatherer a"/);
});

test("a row's write outcome is drawn once, on its compact line, outside Details", () => {
  const config = view({ shapers: [gatherer("a")] });
  const row = rowMarkup(render({ config, errors: { "row:a": "Refused here." } }), "Gatherer a");
  assert.equal(row.split('role="alert"').length - 1, 1);
  assert.ok(row.indexOf("Refused here.") < row.indexOf("<details"));
});

test("the dry-run check offers Run all with a repository, and Stop while running", () => {
  const config = view({ shapers: [gatherer("a")], overrides: { a: true } });
  const idle: ShapingRunAll = { repository: "/repos/billing-api", setRepository: () => {}, running: false, current: null, results: {}, problem: null, start: () => {}, stop: () => {} };
  const html = render({ config, runAll: idle });
  assert.match(html, /<label class="sr-only" for="shaping-run-all-repo">Repository for Run all<\/label>/);
  assert.match(html, /<button type="button" class="btn"[^>]*>Run all<\/button>/);
  assert.match(html, /Run all runs each switched-on shaper alone against one repository/);
  const running = render({ config, runAll: { ...idle, running: true, results: { a: { repository: REPO, at: 0, key: "x", state: "running" } } } });
  assert.match(running, />Stop<\/button>/);
  assert.match(running, /Dry-running the switched-on shapers…/);
});

test("the switched-on check draws each shaper's own switch-on control, under the row's rules", () => {
  const config = view({ shapers: [gatherer("a")] });
  const html = render({ config });
  const fix = html.slice(html.indexOf('aria-label="Switched on"'), html.indexOf('aria-label="Signed in"'));
  assert.match(fix, /<button type="button" class="btn"[^>]*>Switch on Gatherer a<\/button>/);
  assert.match(fix, /Switch Gatherer a on immediately in every window\./);
  // A row write in flight holds this control too, as it holds the row's switch.
  const held = render({ config, locked: new Set(["row:a"]) });
  const heldFix = held.slice(held.indexOf('aria-label="Switched on"'), held.indexOf('aria-label="Signed in"'));
  assert.match(heldFix, /<button type="button" class="btn" disabled=""[^>]*>Switch on Gatherer a<\/button>/);
});

test("the last launch's Open is disabled once its session is gone", () => {
  const launch = latestShapedLaunch([task("t-1", record())]);
  assert.match(render({ launch, launchLive: true }), /aria-label="Open the last shaped session"[^>]*>Open<\/button>/);
  assert.match(render({ launch, launchLive: false }), /disabled="" aria-label="Open the last shaped session"|aria-label="Open the last shaped session" disabled=""/);
});
