// The GitHub group's request rules (plan section 7.1), pure: at most one recent request per
// opening, a 300 ms debounce, a stale search aborted, nothing for text under two characters, and
// the local group drawn from props before any GitHub answer exists. Also what the group draws.
import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { GitHubRepositoriesView, GitHubRepositoryRow } from "../src/shared/repo-clone.ts";
import {
  createGitHubPickerRequests,
  githubGroup,
  githubQueryFor,
  type GitHubAnswer,
} from "../src/web/lib/github-picker.ts";
import { RepoCombobox } from "../src/web/components/RepoCombobox.tsx";

const row = (owner: string, name: string, over: Partial<GitHubRepositoryRow> = {}): GitHubRepositoryRow => ({
  owner, name, visibility: "public", isFork: false, archived: false, pushedAt: null, diskUsageKb: 1, onDisk: null, ...over,
});
const view = (rows: GitHubRepositoryRow[], over: Partial<GitHubRepositoriesView> = {}): GitHubRepositoriesView => ({
  login: "ada", mode: "recent", query: null, repositories: rows, hasMore: false, paused: null, sso: [], omittedOwners: 0, ...over,
});

interface Call { kind: "recent" | "search"; text: string | null; signal: AbortSignal; resolve(answer: GitHubAnswer): void }

function harness() {
  const calls: Call[] = [];
  const timers: { run: () => void; ms: number; live: boolean }[] = [];
  const requests = createGitHubPickerRequests({
    fetchRecent: (signal) => new Promise((resolve) => calls.push({ kind: "recent", text: null, signal, resolve })),
    fetchSearch: (text, signal) => new Promise((resolve) => calls.push({ kind: "search", text, signal, resolve })),
    setTimer: (run, ms) => {
      const timer = { run, ms, live: true };
      timers.push(timer);
      return timer;
    },
    clearTimer: (handle) => { (handle as { live: boolean }).live = false; },
  });
  const fire = (): void => {
    for (const timer of timers) if (timer.live) { timer.live = false; timer.run(); }
  };
  return { requests, calls, timers, fire };
}
const tick = () => new Promise((resolve) => setImmediate(resolve));

test("the recent list is asked for once per opening, not per keystroke or re-render", async () => {
  const { requests, calls } = harness();
  requests.open();
  requests.open();
  requests.search(null);
  assert.equal(calls.length, 1);
  calls[0]!.resolve({ ok: true, value: view([row("ada", "tool")]) });
  await tick();
  assert.equal(requests.state().recent.status, "ok");
  requests.close();
  requests.open();
  assert.equal(calls.length, 2, "a new opening asks again (the daemon answers from its cache)");
  // The last answer stays on screen while the next one is asked for.
  const reloading = requests.state().recent;
  assert.equal(reloading.status === "loading" && reloading.previous?.login, "ada");
});

test("a search starts 300 ms after typing stops and ends the one before it", async () => {
  const { requests, calls, timers, fire } = harness();
  requests.open();
  requests.search("wi");
  requests.search("wid");
  assert.equal(calls.filter((call) => call.kind === "search").length, 0, "nothing before the pause");
  assert.deepEqual(timers.filter((timer) => timer.live).map((timer) => timer.ms), [300], "one pending timer, 300 ms");
  fire();
  const first = calls.find((call) => call.kind === "search")!;
  assert.equal(first.text, "wid");
  requests.search("widg");
  assert.equal(first.signal.aborted, true, "the request typed past is aborted");
  fire();
  const second = calls.filter((call) => call.kind === "search")[1]!;
  assert.equal(second.text, "widg");
  // A late answer for the aborted one never replaces the newer search.
  first.resolve({ ok: true, value: view([row("ada", "old")], { mode: "search" }) });
  second.resolve({ ok: true, value: view([row("ada", "widgets")], { mode: "search" }) });
  await tick();
  const search = requests.state().search;
  assert.equal(search?.text, "widg");
  assert.equal(search?.slot.status === "ok" && search.slot.view.repositories[0]?.name, "widgets");
});

test("exactly two characters is a search: the same text is sent once the pause passes, and one character is not", () => {
  const { requests, calls, fire } = harness();
  requests.open();
  requests.search("w");
  fire();
  assert.equal(calls.filter((call) => call.kind === "search").length, 0, "one character asks GitHub for nothing");
  assert.deepEqual(githubQueryFor({ value: "w", repos: [], picked: null }), { kind: "recent", text: "w" });

  requests.search("wi");
  assert.equal(calls.filter((call) => call.kind === "search").length, 0, "not before the pause");
  fire();
  const sent = calls.filter((call) => call.kind === "search");
  assert.equal(sent.length, 1, "two characters is enough");
  assert.equal(sent[0]!.text, "wi", "and the text sent is exactly what was typed");
  assert.deepEqual(githubQueryFor({ value: "wi", repos: [], picked: null }), { kind: "search", text: "wi" });
});

test("no request is made for text under two characters, and a pending search is dropped", () => {
  const { requests, calls, timers } = harness();
  requests.open();
  requests.search("w");
  requests.search(" w ");
  requests.search(null);
  assert.equal(calls.filter((call) => call.kind === "search").length, 0);
  assert.equal(timers.length, 0);
  requests.search("wid");
  requests.search("w");
  assert.equal(timers.every((timer) => !timer.live), true, "typing back under two characters cancels the pending search");
  assert.equal(requests.state().search, null);
});

test("closing the list ends every request in flight and forgets the search", () => {
  const { requests, calls, fire } = harness();
  requests.open();
  requests.search("wid");
  fire();
  requests.close();
  assert.equal(calls.every((call) => call.signal.aborted), true);
  assert.equal(requests.state().search, null);
  const before = calls.length;
  requests.search("wid");
  fire();
  assert.equal(calls.length, before, "a search while closed asks for nothing");
});

test("a failure is kept for the group to draw, and Retry asks again", async () => {
  const { requests, calls } = harness();
  requests.open();
  calls[0]!.resolve({ ok: false, error: "Not signed in to github.com.", code: "gh-auth" });
  await tick();
  const failed = requests.state().recent;
  assert.equal(failed.status === "error" && failed.error.code, "gh-auth");
  requests.retry();
  assert.equal(calls.length, 2);
});

test("Retry after a failed search asks for the same search again, and its answer replaces the error", async () => {
  const { requests, calls, fire } = harness();
  requests.open();
  calls[0]!.resolve({ ok: true, value: view([row("ada", "tool")]) });
  await tick();
  requests.search("wid");
  fire();
  const failed = calls.filter((call) => call.kind === "search")[0]!;
  assert.equal(failed.text, "wid");
  failed.resolve({ ok: false, error: "GitHub did not answer in time.", code: "timeout" });
  await tick();
  const error = requests.state().search;
  assert.equal(error?.text, "wid");
  assert.equal(error?.slot.status === "error" && error.slot.error.code, "timeout");

  requests.retry();
  const searches = calls.filter((call) => call.kind === "search");
  assert.equal(searches.length, 2, "the search is asked for again");
  assert.equal(searches[1]!.text, "wid", "the same text");
  assert.equal(calls.filter((call) => call.kind === "recent").length, 1, "the recent list, which had answered, is not asked for again");
  assert.equal(requests.state().search?.slot.status, "loading", "the error is replaced by a loading state while it runs");
  searches[1]!.resolve({ ok: true, value: view([row("ada", "widgets")], { mode: "search" }) });
  await tick();
  const answered = requests.state().search;
  assert.equal(answered?.slot.status === "ok" && answered.slot.view.repositories[0]?.name, "widgets");
});

test("the group is drawn from the field's text: recent when empty or an indexed repo, narrowed locally for one character, a search from two", () => {
  const repos = ["/w/alpha", "/w/beta"];
  assert.deepEqual(githubQueryFor({ value: "", repos, picked: null }), { kind: "recent", text: "" });
  assert.deepEqual(githubQueryFor({ value: "/w/alpha", repos, picked: null }), { kind: "recent", text: "" });
  assert.deepEqual(githubQueryFor({ value: "w", repos, picked: null }), { kind: "recent", text: "w" });
  assert.deepEqual(githubQueryFor({ value: "wid", repos, picked: null }), { kind: "search", text: "wid" });
  assert.deepEqual(githubQueryFor({ value: "acme/wid", repos, picked: null }), { kind: "search", text: "acme/wid" });
  assert.deepEqual(githubQueryFor({ value: "acme/", repos, picked: null }), { kind: "recent", text: "" });
  assert.deepEqual(githubQueryFor({ value: "/w/alp", repos, picked: null }), { kind: "none" }, "a path is not a name");
  assert.deepEqual(githubQueryFor({ value: "https://github.com/a/b", repos, picked: null }), { kind: "none" });
  assert.deepEqual(githubQueryFor({ value: "acme/widgets", repos, picked: "acme/widgets" }), { kind: "recent", text: "" }, "reopening on a pick shows the recent list, and searches for nothing");

  const state = { recent: { status: "ok", view: view(Array.from({ length: 12 }, (_, index) => row("acme", `repo-${index}`)), { hasMore: true }) }, search: null } as const;
  const all = githubGroup(state, { kind: "recent", text: "" });
  assert.equal(all?.rows.length, 8, "at most eight rows");
  assert.equal(all?.notes.some((note) => note.kind === "more"), true, "and keep typing to narrow");
  assert.deepEqual(githubGroup(state, { kind: "recent", text: "repo-1" })?.rows.map((r) => r.name), ["repo-1", "repo-10", "repo-11"]);
  const searching = githubGroup({ ...state, search: { text: "wid", slot: { status: "loading", previous: null } } }, { kind: "search", text: "wid" });
  assert.deepEqual(searching?.notes, [{ kind: "loading" }]);
  assert.equal(searching?.rows.length, 0, "no stale rows under a search that has not answered");
  assert.equal(githubGroup(state, { kind: "none" }), null);
  const scoped = githubGroup({ ...state, search: { text: "zz", slot: { status: "ok", view: view([row("acme", "zzz")], { mode: "search", omittedOwners: 3 }) } } }, { kind: "search", text: "zz" });
  assert.deepEqual(scoped?.notes, [{ kind: "scope", omitted: 3 }], "a search that skipped organizations says so");
  const paused = githubGroup({ ...state, search: { text: "zz", slot: { status: "ok", view: view([], { mode: "search", paused: { until: "2026-12-18T13:00:00Z" } }) } } }, { kind: "search", text: "zz" });
  assert.deepEqual(paused?.notes, [{ kind: "paused", until: "2026-12-18T13:00:00Z" }]);
});

test("a search answer is shown only for the text it answered; for other text the group is loading", () => {
  const state = { recent: { status: "ok", view: view([row("ada", "tool")]) }, search: { text: "wid", slot: { status: "ok", view: view([row("acme", "widgets")], { mode: "search" }) } } } as const;
  assert.deepEqual(githubGroup(state, { kind: "search", text: "wid" })?.rows.map((r) => r.name), ["widgets"]);
  const moved = githubGroup(state, { kind: "search", text: "widg" });
  assert.equal(moved?.rows.length, 0, "the old text's rows are not shown under new text");
  assert.deepEqual(moved?.notes, [{ kind: "loading" }]);
});

test("one character with no recent match asks to type two, rather than claiming GitHub has nothing", () => {
  const state = { recent: { status: "ok", view: view([row("ada", "tool")]) }, search: null } as const;
  assert.deepEqual(githubGroup(state, { kind: "recent", text: "z" })?.notes, [{ kind: "type-more" }]);
  assert.deepEqual(githubGroup({ recent: { status: "ok", view: view([]) }, search: null }, { kind: "recent", text: "" })?.notes, [{ kind: "empty" }]);
});

test("a combobox without `remote` draws the flat list it always did, and one with it draws no GitHub rows before an answer", () => {
  const props = { repos: ["/w/alpha", "/w/beta"], value: "", onChange: () => undefined };
  const flat = renderToStaticMarkup(createElement(RepoCombobox, props));
  assert.ok(!flat.includes("On GitHub") && !flat.includes("On this machine"));
  // The list is portaled and closed in a static render; the input is the same either way.
  assert.equal(renderToStaticMarkup(createElement(RepoCombobox, { ...props, remote: { cloneFolder: null } })), flat);
});
