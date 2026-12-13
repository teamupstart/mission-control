import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { after, test } from "node:test";
import { tempDir } from "./temp-root.mjs";

// Schema 123: the merge commit `gh` reports is parsed by the pull request poller and stored by
// the merge stamp beside `merged_at`, with COALESCE, in every table the stamp writes, and it
// travels with a binding archived on rollover. The same upgrade marks the lesson rows recorded
// before approval keys, once.

const home = tempDir("mission-pr-merge-commit-");
process.env.HARNESS_HOME = home;

const db = await import("../src/server/db.ts");
const {
  closeDb, openDb, bindTaskWorkEpisode, markWorkEpisodeMerged, episodePullRequest, replaceSessionWorkEpisode, sessionWorkEpisodeFor,
  taskWorkEpisodeForTask,
} = db;
const { mergeCommitShaOf, parsePrCandidate, parsePrView } = await import("../src/server/pr.ts");
const { onWorkEpisodeMerged } = await import("../src/server/outcome-ledger/merge-signal.ts");

after(() => {
  db.closeDb();
  rmSync(home, { recursive: true, force: true });
});

const SHA = "a".repeat(40);
const OTHER = "b".repeat(40);
const URL = "https://github.com/fixture/repo/pull/7";

const listed = (over: Record<string, unknown>) => ({
  url: URL, number: 7, state: "MERGED", statusCheckRollup: [], createdAt: "2026-12-01T00:00:00Z",
  mergedAt: "2026-12-02T00:00:00Z", headRefOid: "c".repeat(40), ...over,
});

test("the poller parses mergeCommit.oid, and null when gh reports none", () => {
  assert.equal(parsePrCandidate(listed({ mergeCommit: { oid: SHA } }), null, 1)?.mergeCommitSha, SHA);
  assert.equal(parsePrCandidate(listed({ mergeCommit: { oid: SHA.toUpperCase() } }), null, 1)?.mergeCommitSha, SHA, "normalized to lowercase");
  assert.equal(parsePrCandidate(listed({}), null, 1)?.mergeCommitSha, null, "an older gh, or no field");
  assert.equal(parsePrCandidate(listed({ mergeCommit: null }), null, 1)?.mergeCommitSha, null);
  assert.equal(parsePrCandidate(listed({ mergeCommit: { oid: "not-a-sha" } }), null, 1)?.mergeCommitSha, null);
  assert.equal(parsePrCandidate(listed({ state: "OPEN", mergedAt: null, mergeCommit: { oid: SHA } }), null, 1)?.mergeCommitSha, null,
    "only a merged pull request has a merge commit");
  assert.equal(mergeCommitShaOf({ mergeCommit: "oops" }), null);

  assert.deepEqual(parsePrView(JSON.stringify({ state: "MERGED", mergedAt: "2026-12-02T00:00:00Z", mergeCommit: { oid: SHA } })),
    { state: "merged", mergedAt: Date.parse("2026-12-02T00:00:00Z"), mergeCommitSha: SHA });
  assert.deepEqual(parsePrView(JSON.stringify({ state: "MERGED", mergedAt: "2026-12-02T00:00:00Z" })),
    { state: "merged", mergedAt: Date.parse("2026-12-02T00:00:00Z"), mergeCommitSha: null });
  assert.deepEqual(parsePrView(JSON.stringify({ state: "CLOSED", mergeCommit: null })), { state: "closed", mergedAt: null });
  assert.equal(parsePrView("not json"), "error");
});

function seedEpisode(taskId: string, episodeId: string, sessionId: string): void {
  const d = openDb();
  d.prepare(`INSERT INTO session_work_episodes (session_id, episode_id, agent_session_id, branch, pr_url, started_at, updated_at)
    VALUES (?, ?, 'agent', 'feat/x', ?, 1, 1)`).run(sessionId, episodeId, URL);
  bindTaskWorkEpisode({ taskId, episodeId, sessionId, agentSessionId: "agent", branch: "feat/x", prUrl: URL, prHeadSha: null, mergedAt: null, boundAt: 1, updatedAt: 1 });
  d.prepare(`INSERT INTO historical_task_work_episode_bindings (task_id, episode_id, session_id, agent_session_id, branch, pr_url, bound_at, updated_at)
    VALUES (?, ?, ?, 'agent', 'feat/x', ?, 1, 1)`).run(`${taskId}-old`, episodeId, sessionId, URL);
  d.prepare(`INSERT INTO work_episode_prs (episode_id, repo_root, session_id, task_id, pr_url, updated_at) VALUES (?, '/fake/attached', ?, ?, ?, 1)`)
    .run(episodeId, sessionId, taskId, URL);
  d.prepare(`INSERT INTO work_episode_sibling_prs (episode_id, pr_url, session_id, task_id, recorded_at, updated_at) VALUES (?, ?, ?, ?, 1, 1)`)
    .run(episodeId, URL, sessionId, taskId);
}

const shas = (episodeId: string) => {
  const d = openDb();
  return [
    d.prepare("SELECT merge_commit_sha AS s FROM session_work_episodes WHERE episode_id = ?").get(episodeId),
    d.prepare("SELECT merge_commit_sha AS s FROM task_work_episode_bindings WHERE episode_id = ?").get(episodeId),
    d.prepare("SELECT merge_commit_sha AS s FROM historical_task_work_episode_bindings WHERE episode_id = ?").get(episodeId),
    d.prepare("SELECT merge_commit_sha AS s FROM work_episode_prs WHERE episode_id = ?").get(episodeId),
    d.prepare("SELECT merge_commit_sha AS s FROM work_episode_sibling_prs WHERE episode_id = ?").get(episodeId),
  ].map((row) => (row as { s: string | null }).s);
};

test("the merge stamp writes the merge commit beside merged_at in all five tables, with COALESCE", () => {
  seedEpisode("task-stamp", "ep-stamp", "sess-stamp");
  const merges: string[] = [];
  const off = onWorkEpisodeMerged((url) => merges.push(url));
  try {
    // A stamp without a sha (an older poll) leaves room for one.
    assert.equal(markWorkEpisodeMerged("sess-stamp", "ep-stamp", URL, 1_000), true);
    assert.deepEqual(shas("ep-stamp"), [null, null, null, null, null]);
    assert.equal(markWorkEpisodeMerged("sess-stamp", "ep-stamp", URL, 2_000, SHA), true);
    assert.deepEqual(shas("ep-stamp"), [SHA, SHA, SHA, SHA, SHA]);
    // A recorded sha is never replaced, and merged_at keeps its first value.
    markWorkEpisodeMerged("sess-stamp", "ep-stamp", URL, 3_000, OTHER);
    assert.deepEqual(shas("ep-stamp"), [SHA, SHA, SHA, SHA, SHA]);
    const merged = openDb().prepare("SELECT merged_at FROM task_work_episode_bindings WHERE episode_id = 'ep-stamp'").get() as { merged_at: number };
    assert.equal(merged.merged_at, 1_000);
    assert.deepEqual(merges, [URL, URL, URL], "the ledger hears every stamp");
  } finally {
    off();
  }
  assert.deepEqual(episodePullRequest("task-stamp", "ep-stamp", null), { prUrl: URL, mergedAt: 1_000, mergeCommitSha: SHA });
  assert.deepEqual(episodePullRequest("task-stamp", "ep-stamp", "/fake/attached"), { prUrl: URL, mergedAt: 1_000, mergeCommitSha: SHA });
  assert.equal(episodePullRequest("task-stamp", "ep-stamp", "/fake/elsewhere"), null);
});

test("a rollover archives the merge commit with its episode and clears it from the new one", () => {
  seedEpisode("task-roll", "ep-roll-1", "sess-roll");
  markWorkEpisodeMerged("sess-roll", "ep-roll-1", URL, 1_000, SHA);
  bindTaskWorkEpisode({ taskId: "task-roll", episodeId: "ep-roll-2", sessionId: "sess-roll", agentSessionId: "agent", branch: "feat/y", prUrl: null, prHeadSha: null, mergedAt: null, boundAt: 5, updatedAt: 5 });
  const current = openDb().prepare("SELECT episode_id, merge_commit_sha FROM task_work_episode_bindings WHERE task_id = 'task-roll'").get();
  assert.deepEqual({ ...current }, { episode_id: "ep-roll-2", merge_commit_sha: null });
  assert.deepEqual(episodePullRequest("task-roll", "ep-roll-1", null), { prUrl: URL, mergedAt: 1_000, mergeCommitSha: SHA }, "kept on the historical row");
});

test("rewriting a merged binding or session episode for the same episode keeps its merge commit; a rollover drops it", () => {
  seedEpisode("task-keep", "ep-keep-1", "sess-keep");
  assert.equal(markWorkEpisodeMerged("sess-keep", "ep-keep-1", URL, 1_000, SHA), true);
  assert.deepEqual(shas("ep-keep-1"), [SHA, SHA, SHA, SHA, SHA]);

  // The ordinary rewrites of a merged episode, as the registry makes them: the rows read back
  // and written again, merged_at and all. Neither column is in the written values.
  const binding = taskWorkEpisodeForTask("task-keep")!;
  assert.equal(binding.mergedAt, 1_000);
  bindTaskWorkEpisode({ ...binding, updatedAt: 10 });
  const episode = sessionWorkEpisodeFor("sess-keep")!;
  assert.equal(episode.mergedAt, 1_000);
  replaceSessionWorkEpisode({ ...episode, updatedAt: 10 });
  assert.deepEqual(shas("ep-keep-1"), [SHA, SHA, SHA, SHA, SHA], "every table keeps the sha across a same-episode rewrite");
  assert.deepEqual(episodePullRequest("task-keep", "ep-keep-1", null), { prUrl: URL, mergedAt: 1_000, mergeCommitSha: SHA });

  // A rollover to a new episode: the new episode's rows carry no merge commit of the old one.
  replaceSessionWorkEpisode({ ...episode, episodeId: "ep-keep-2", prUrl: null, prHeadSha: null, mergedAt: null, startedAt: 20, updatedAt: 20 });
  bindTaskWorkEpisode({ ...binding, episodeId: "ep-keep-2", prUrl: null, prHeadSha: null, mergedAt: null, boundAt: 20, updatedAt: 20 });
  const read = (table: string, key: string, id: string) =>
    ({ ...openDb().prepare(`SELECT episode_id, merge_commit_sha FROM ${table} WHERE ${key} = ?`).get(id) });
  assert.deepEqual(read("session_work_episodes", "session_id", "sess-keep"), { episode_id: "ep-keep-2", merge_commit_sha: null });
  assert.deepEqual(read("task_work_episode_bindings", "task_id", "task-keep"), { episode_id: "ep-keep-2", merge_commit_sha: null });
  assert.deepEqual(episodePullRequest("task-keep", "ep-keep-1", null), { prUrl: URL, mergedAt: 1_000, mergeCommitSha: SHA },
    "the old episode keeps it on its historical row");
});

test("a task bound to an episode after its merge was stamped takes the session episode's merge commit", () => {
  const d = openDb();
  d.prepare(`INSERT INTO session_work_episodes (session_id, episode_id, agent_session_id, branch, pr_url, started_at, updated_at)
    VALUES ('sess-late', 'ep-late', 'agent', 'feat/x', ?, 1, 1)`).run(URL);
  // Merged before any task owned the episode: only the session episode is stamped.
  assert.equal(markWorkEpisodeMerged("sess-late", "ep-late", URL, 1_000, SHA), true);
  const episode = sessionWorkEpisodeFor("sess-late")!;
  const sessionSha = (d.prepare("SELECT merge_commit_sha AS s FROM session_work_episodes WHERE session_id = 'sess-late'").get() as { s: string | null }).s;
  assert.deepEqual([episode.mergedAt, sessionSha], [1_000, SHA]);
  // The registry binds the task from the session episode, `mergedAt` and all; the binding type
  // carries no sha, so the write takes it from the session episode.
  bindTaskWorkEpisode({
    taskId: "task-late", episodeId: "ep-late", sessionId: "sess-late", agentSessionId: "agent", branch: "feat/x", prUrl: URL,
    prHeadSha: null, mergedAt: episode.mergedAt, boundAt: 5, updatedAt: 5,
  });
  assert.deepEqual(episodePullRequest("task-late", "ep-late", null), { prUrl: URL, mergedAt: 1_000, mergeCommitSha: SHA });
  // An unmerged binding written for the same session episode takes none.
  bindTaskWorkEpisode({
    taskId: "task-late-open", episodeId: "ep-late-open", sessionId: "sess-late-open", agentSessionId: "agent", branch: "feat/x", prUrl: URL,
    prHeadSha: null, mergedAt: null, boundAt: 5, updatedAt: 5,
  });
  assert.equal(episodePullRequest("task-late-open", "ep-late-open", null)?.mergeCommitSha, null);
});

test("the upgrade to schema 123 marks the lesson rows recorded before approval keys, once", () => {
  const d = openDb();
  d.prepare(`INSERT INTO task_outcomes (id, task_id, completed_at, repo_root, task_title, task_kind, outcome, reason, recorded_at, updated_at)
    VALUES ('o-old', 't-old', 1, '/fake', 'Old', 'ship', 'lesson', 'committed', 1, 1)`).run();
  // Prepared on whichever connection is open: the test closes and reopens the database.
  const lesson = (path: string, approval: string | null) => openDb().prepare(`INSERT INTO task_outcome_lessons
      (outcome_id, repo_root, path, change, content_sha256, commit_sha, review_id, state, approval, recorded_at, updated_at)
    VALUES ('o-old', '/fake', ?, 'added', ?, ?, 'rv', 'committed', ?, 1, 1)`).run(path, "2".repeat(64), "3".repeat(40), approval);
  lesson(".agents/memory/old.md", null);
  lesson(".agents/memory/keyed.md", "rv");
  // The database a phase 2 build left: schema 122.
  d.exec("PRAGMA user_version = 122");
  closeDb();
  const problems = () => openDb().prepare("SELECT path, receipt_problem FROM task_outcome_lessons ORDER BY path").all().map((row) => ({ ...row }));
  assert.deepEqual(problems(), [
    { path: ".agents/memory/keyed.md", receipt_problem: null },
    { path: ".agents/memory/old.md", receipt_problem: "recorded before approval keys" },
  ]);
  assert.equal((openDb().prepare("PRAGMA user_version").get() as { user_version: number }).user_version, db.CURRENT_DATABASE_SCHEMA_VERSION);
  // A row written after the upgrade is its own receipt's, however many times the database reopens.
  lesson(".agents/memory/new.md", null);
  closeDb();
  assert.equal((problems().find((row) => row.path === ".agents/memory/new.md") as { receipt_problem: string | null }).receipt_problem, null);
  for (const table of ["session_work_episodes", "task_work_episode_bindings", "historical_task_work_episode_bindings", "work_episode_prs", "work_episode_sibling_prs"]) {
    const columns = (openDb().prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name);
    assert.ok(columns.includes("merge_commit_sha"), table);
  }
});
