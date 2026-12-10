# Outcome ledger

The outcome ledger records what each finished task taught. While the **Outcome ledger** preview
(`outcome-ledger`) is on, every task completion writes one row: a clean run reads `no-lesson`
straight away, with no model turn, and a run a human steered, or one whose Inspector findings
were resolved, reads as waiting for its retro (`retro-pending`). The rows are served read-only
through `GET /api/outcomes`, `GET /api/outcomes/:id` and `GET /api/lessons`, and through an
in-process read module that headless mode (FR-05) wraps in its own `/dispatch/` routes.

A retro tells the ledger what it produced through the `report_retro_outcome` MCP tool, and the
row settles as `lesson`, `no-lesson` or `dismissed`, with one lesson row per memory file the
retro committed ([Retro reports](#retro-reports)). Each lesson carries a receipt
([The receipt](#the-receipt)): the retro writes `approval: <review id>` into the memory's front
matter, and the lesson moves through `approved`, `committed` and `published`, which it reaches
only when the pull request carrying it merges. The design is
[the FR-06 outcome ledger plan](plans/fr06-outcome-ledger/plan.md).

## What is recorded, and when

One `task_outcomes` row per task completion, written inside the same SQLite transaction that
writes `done`. Both writers of `done` share one ledger write:
`TaskManager.finishCompletion`, which every Mark done, MCP `complete`, merge and inferred
completion ends in, and the managed end route (`completeManagedEpisode`). A completion that both
touch in one transaction gets one row.

- Only a transition to `done` counts. Marking an already done task done again adds nothing, and
  the `(task_id, completed_at)` key makes a replayed completion a no-op.
- A reopened task that completes again gets a second row; the first is kept.
- No row for a resident task (its retro changes standing instructions, not repository memory), a
  tour's demo task, or a post-merge retro follow-up task (its report settles its source task's
  row instead).
- No row for a cancelled or failed task, and none for a completion before the flag was on.
  Nothing is backfilled.
- The task's title, kind, repository and origin are snapshots, so a deleted task's row still reads.

The write runs in its own SAVEPOINT. A ledger failure is logged with `[outcome-ledger]` and the
task id, rolled back on its own, and never blocks or rolls back the completion. The write reads
only the database: no git and no network.

| At completion | `outcome` | `reason` |
| --- | --- | --- |
| A retro report is waiting for this completion | From the report | From the report |
| No evidence | `no-lesson` | `clean` |
| Evidence | null | `retro-pending` |

A `retro-pending` row waits until a person clicks **Run retro**, as the dashboard offers today.
Nothing starts a retro automatically. A row settled from a report keeps the evidence's
`retroReasons`, which say why the run was worth a retro rather than what it taught.

## The evidence

The ledger reads the same per-session evidence as the dashboard's Run retro offer and combines it
with the same function, `retroSummary()` in `src/server/retro-summary.ts`, so the two cannot
disagree about why a run is worth a retro. `retroReasons` lists the reasons in that function's
fixed order.

- `corrections`: the session's human steered it. True when there is a durable
  `session_retro_corrections` row, the live registry flag, or a human-resolved review
  (`hasHumanResolvedReview`). A Foreman-resolved review is not steering.
- `findings`: resolved Inspector findings on the completing episode's pull requests, primary and
  secondary.

The session is the task's session, else the session of its current work episode binding.

The transcript half of the corrections signal is otherwise held only in memory. While the flag
is on, the first time the registry records it for a session it is also written to
`session_retro_corrections`, so a completion after a daemon restart, or after the session has
gone, still sees it. Rows older than 180 days are deleted at daemon start. A session that flipped
before the flag was on, and is gone by the time its task completes, reads `clean` unless a
human-resolved review or resolved findings exist. When a managed episode moves to a new session
(receipt or transfer adoption), the correction row is copied to the new session in the same
transaction.

The completion write reads only the database, so it does not rescan the transcript. A correction
typed within one scan interval (`MISSION_RETRO_SCAN_MS`, 10 seconds by default) of a completion
made while the session is still live can read `clean`. A session that exits is scanned once more
as it exits.

## Retro reports

The [retro skill](../skills/retro/SKILL.md)'s last step calls the Mission Control MCP tool
`report_retro_outcome` once, with what the retro produced:

| `result` | Also sent | Review check | Settles the row as |
| --- | --- | --- | --- |
| `committed` | `reviewId`, `commits` (one to three shas) | Answered by the human | `lesson` / `committed` |
| `none-approved` | `reviewId` | Answered by the human | `no-lesson` / `none-approved` |
| `dismissed` | `reviewId` | Dismissed by the human | `dismissed` / `dismissed` |
| `nothing-to-propose` | nothing | No review | `no-lesson` / `nothing-to-propose` |

The tool posts to `POST /mcp/retros/outcome` (`ReportRetroOutcomeSchema` in
`src/shared/outcome-ledger.ts`). Like `complete_retro_no_change`, it names no task, path or
hash. `src/server/outcome-ledger/report.ts` is the one place a report is checked:

1. **The caller.** The session is attributed from its evidence (`findSessionByEnv`), then its
   task (`taskForSession`). No session or no task is 404.
2. **The target.** A post-merge retro follow-up reports for its source task's merged episode
   (`retro_followups`). Any other task reports for itself and its current work episode, or
   `none`. A resident or a tour's demo task is refused: neither has a row.
3. **The review.** It must be this session's own `request_plan_decisions` form, resolved by the
   human (`isHumanResolvedReview`, so a Foreman answer does not count), `answered` for
   `committed` and `none-approved` and `dismissed` for `dismissed`. A `request_plan_decisions`
   receipt, its answer message and a result the call waited for each name the review id.
4. **The commits.** For `committed`, the daemon resolves each sha in the reporting task's own
   checkouts, the one the session stands in first. Each must be a commit reachable from that
   checkout's `HEAD`. It lists what the commits changed under `.agents/memory/` with
   `git diff-tree --no-renames`, so a rename is a removal plus an addition, and skips
   `MEMORY.md`. Each file becomes a lesson: `added`, `updated` or `removed`, judged from before the
   first named commit to after the last, with the sha256 of its bytes at the last commit that
   touched it. A file is judged by whether a regular file is there, so one replaced by a
   symlink is `removed`. The report is refused by any of these: a file larger than 256 KiB, an
   unknown or unreachable sha, a merge commit, two commits in one repository that are not on one
   line of history (their order, and so which version of a file is the last, would be a guess),
   or commits that change no memory file. The daemon only reads git; it never commits.
5. **The approvals.** For `committed`, each lesson is matched to the human's answer for it, and
   its committed file's `approval:` key is read ([The receipt](#the-receipt)). A lesson the human
   did not approve refuses the whole report, naming its path.

A refused report is 409 with the reason. The skill treats a refusal as information: the commit
and the pull request are unaffected. With the preview off, the route's 404 is the expected
state, not a refusal. The MCP tool answers it as a plain result saying the ledger is off, not
as an error, and the skill says nothing about it, so a retro outside the preview ends silently.

### When a report reaches its row

The usual retro runs while the work pull request is still open, so its report arrives before
the completion it describes:

- **Filed before completion,** the report waits, holding the lesson fields it computed. It waits
  under the work episode bound when it is stored, which is read inside the write lock and is
  the episode the task's next completion records. That completion, through either writer of
  `done`, takes the report inside the same ledger write: the new row settles from it and the
  lesson rows are written under it, with no git read. If the task was rebound to a new work
  episode after the report, the completion takes the task's newest waiting report instead, so
  a rollover does not strand it. A report for the completion's own episode always wins. The
  completion that takes a report retires the task's other waiting reports, because it ended the
  cycle they were filed in: a retired report is kept but never settles a later completion and
  never blocks a new report.
- **Filed after completion,** it settles the row of the task's current completion
  (`(task_id, completed_at)`) at once when that row is `retro-pending` or `clean`, and writes
  the lesson rows. An older completion's row is never settled in its place.
- **A post-merge follow-up never waits.** It settles the row of its source's merged episode,
  even if the source task has since been reopened, and is refused when that completion was not
  recorded.
- **One report per completion.** An identical report is a no-op (`replayed: true`); a different
  one is 409, whether the first is waiting or attached. A done task whose current completion has
  no row (it completed while the flag was off), or whose row is already settled by a retro,
  refuses the report.
- **Reopen, then complete again:** the new completion writes a new row. The earlier report and
  its lessons stay with the earlier row, and the new row is classified from evidence and can
  take a report of its own.

Lesson rows are written only when a report attaches, so every lesson row names a real outcome
row and `lessons` is non-empty only when `outcome` is `lesson`. A waiting report's lessons are
served by no route. Each lesson row takes the state, `approval` and `receiptProblem` its receipt
checks computed when the report was filed, with `approvedAt` (and, for a `committed` lesson,
`committedAt`) set to the time of the report, and `prUrl` when the carrying pull request already
exists ([The receipt](#the-receipt)).

A post-merge follow-up's report sets the source row's `retroTaskId` to the follow-up. A
follow-up that completes with no approved change (`complete_retro_no_change`) without having
reported settles its source row as `no-lesson` / `no-change`, if that row is still
`retro-pending`. The skill reports first, so a follow-up that did report keeps its result.

Sessions launched before this tool existed do not have it granted: the call meets a permission
prompt or a refusal, and the row stays `retro-pending`.

## The receipt

Every lesson carries a receipt: proof that a human approved that file, that the committed file
names the approving review, and that the pull request carrying it merged. The retro skill writes
`approval: <review id>` into each memory's front matter, gives each memory's decision the
memory's slug as its id (`grep-wrapper-lies` for `.agents/memory/grep-wrapper-lies.md`), and
gives every memory decision, a deletion and a promotion included, the option ids `add` (make this
change) and `skip` (do not). `src/server/outcome-ledger/receipt.ts` checks the first two at report
time; `publish.ts` checks the third at merge.

| State | Reached when | What it reads |
| --- | --- | --- |
| `approved` | The report's review is the session's own and human-resolved, and either its answer for the lesson's decision approved it or no decision matched the lesson. A lesson held here always has a `receiptProblem`. With `no decision for this lesson`, no human approval of that specific file was seen. Only a `committed` or `published` lesson proves one. | The review's decisions and answers |
| `committed` | Also, for `added` and `updated`, the file's `approval:` key at the lesson's commit equals the review id. A `removed` lesson needs only the commit check. | The file at `commit` |
| `published` | The pull request carrying the commit merged, and the file was read at its merge commit | The file at `mergeSha` |

**Approval is `add` or a rewrite.** An answer approves its lesson when it chose `add`, or chose
nothing and typed a rewrite in "Other". Any other answer, `skip`, any other option id, or "Chat
about it", refuses the whole report with 409 naming the path: the commit changed a memory the
human did not approve, so nothing from the report is written. That holds for a deletion and a
promotion as much as for an addition.

**The states are decided once.** Whether a lesson is `approved` or `committed` is computed when
the report is filed, stored in the report, and copied onto the lesson row when the report
attaches. A lesson never moves from `approved` to `committed` later, and `published` is reached
only from `committed`, so a lesson held at `approved` by a problem stays there after its merge.

**The carrying pull request** is the one the reporting task's work episode opened in the
lesson's repository: the episode's binding for the task's primary repository, or its
`work_episode_prs` row for an attached one. For an in-session retro that is the task's own work
pull request; for a post-merge follow-up, the follow-up's own pull request. The episode is the
one bound when the report was filed. `prUrl` is set when the lesson row is written if that pull
request exists, and otherwise when it merges.

**Publication.** Each time merge tracking stamps a pull request merged (`markWorkEpisodeMerged`),
the ledger queues an evaluation of the `committed`, unpublished lessons it carries. The
completion that attaches a report queues its own lessons too, which is how a lesson published in
the session that did the work reaches `published`: the merge is stamped first, and the
merge-driven completion attaches the report just after it. Every evaluation runs off the path
that queued it, so neither the merge stamp nor the completion waits for git. A sweep at daemon
start and every ten minutes evaluates up to 50 lessons whose carrying pull request has merged, so
a merge recorded while the daemon was down, or an evaluation that was lost, still publishes. The
sweep rotates: a lesson left waiting (no readable merge commit yet) goes to the back, so lessons
that wait cannot hold the batch while others go unread. A merge stamp or an attachment
evaluates every lesson it names, never capped, even when it arrives beside a pending sweep.

To publish, the ledger takes the merge commit merge tracking recorded beside `merged_at`
(`merge_commit_sha`, which the pull request poller now asks `gh` for), or the Inspector's
`merge_commit_sha` for a pull request it watched. It reads the lesson's path at that commit in
the repository, after `git fetch origin` when the commit is not there yet. Reading the file,
rather than asking whether the lesson commit is an ancestor of the merge, is what makes squash
and rebase merges work. An added or updated lesson becomes `published` with `mergeSha`,
`publishedAt` (the pull request's merge time), `publishedSha256` (the file's sha256 at the merge)
and `prUrl`. A removed lesson is published when its path is absent at the merge commit.

**A pull request closed unmerged** never merges, so its lessons stay `committed` and are never
`published`. That is what publication means: the lesson reached the branch every later session
reads.

`receiptProblem` records why a check failed, each problem once, joined by `; `:

| Problem | Meaning | State it leaves |
| --- | --- | --- |
| `no decision for this lesson` | The review has no decision whose id is the lesson's slug (the retro loaded the skill before slug ids), so no human approval of this file was seen | `approved` |
| `missing approval key` | The added or updated file has no `approval:` key at its commit | `approved` |
| `approval key names another review` | Its `approval:` key names a review other than the report's | `approved` |
| `recorded before approval keys` | The lesson was recorded before receipts existed: no key was written and none was checked. Set on every lesson row the schema 123 upgrade finds, and on the lessons of a report filed before it. | `committed`, and `published` at its merge |
| `content changed after approval` | The file's sha256 at the merge differs from `contentSha256`, the bytes the human approved | `published` |
| `file still present at merge` | A removed lesson's file is still there at the merge commit | `committed`, no longer evaluated |
| `file absent at merge` | An added or updated lesson's file is not there at the merge commit | `committed`, no longer evaluated |
| `file too large at merge` | The file at the merge commit is larger than 256 KiB | `committed`, no longer evaluated |
| `merge commit unknown` | A week after the merge, its merge commit is still unknown, or git still cannot read the lesson at it: the commit is missing even after a fetch, or the fetch or the read fails. Each failed read is logged and retried until then. | `committed`, no longer evaluated |

A later phase may add a problem, but never weakens a check or reuses a text for a different
meaning.

## The flag, and what it does not gate

`outcome-ledger` is a preview, off by default. It gates the completion write, the
`session_retro_corrections` write and prune, the report route and the three read routes. With it
off, the routes answer 404 `{ "error": "This feature is disabled.", "feature": "outcome-ledger" }`
and completion behaves exactly as before. With it on, a completion that would otherwise write its
task row on its own (no episode, no worktree and no other joined state) writes it inside a
transaction with the ledger row; the persisted task and its `task_upsert` are the same.

Not gated:

- The schema 121 and 122 migrations, which create the four tables empty.
- The `report_retro_outcome` tool in the MCP server's list, and its grant beside
  `request_input` and `request_plan_decisions` in every MCP-client launch and in the post-merge
  retro dispatch.
- The retro skill's reporting step, and the review id a waited `request_plan_decisions` result
  now ends with (`Review id: <id>`).
- The retro skill's `approval:` front matter key, slug decision ids and `add`/`skip` option ids.
- The `mergeCommit` field the pull request poller asks `gh` for, the schema 123 migration that
  adds `merge_commit_sha` beside `merged_at`, and storing it there.

The flag gates the receipt checks at report time (they are part of the report route),
publication on merge and at attachment, and the sweep.

## Contract for FR-05

This section is what headless mode builds against. Every schema lives in
`src/shared/outcome-ledger.ts`. After the phase that introduced it, changes to that file are
additive only: a new optional field or a new schema, in its own `contract:` commit (FR-05 rule
8.1.3). Enum values are fixed.

### Shapes

```ts
export const OUTCOME_LEDGER_FLAG_ID = "outcome-ledger";
export const TASK_OUTCOMES = ["lesson", "no-lesson", "dismissed"] as const;
export const OUTCOME_REASONS = ["clean", "retro-pending", "nothing-to-propose",
  "none-approved", "dismissed", "committed", "no-change"] as const;
export const RETRO_REASONS = ["corrections", "findings"] as const;
export const LESSON_CHANGES = ["added", "updated", "removed"] as const;
export const LESSON_STATES = ["approved", "committed", "published"] as const;

interface TaskOutcome {
  id: string;
  taskId: string;
  taskTitle: string;
  taskKind: TaskKind;
  origin: "home-session" | "mctl" | null;
  repoRoot: string;
  sessionId: string | null;
  episodeId: string | null;
  completedAt: number;              // epoch ms
  outcome: TaskOutcomeValue | null; // null while the retro is pending
  reason: OutcomeReason;
  retroReasons: RetroReason[];      // [] for a clean run
  reviewId: string | null;
  retroTaskId: string | null;
  workPr: { url: string; mergedAt: number | null; mergeSha: string | null } | null;
  lessons: LessonRecord[];          // [] until retro reporting, and for every non-lesson outcome
  recordedAt: number;
  settledAt: number | null;
  updatedAt: number;
}

interface LessonRecord {
  outcomeId: string;
  taskId: string;
  repoRoot: string;
  path: string;                     // ".agents/memory/<slug>.md"
  change: LessonChange;
  contentSha256: string | null;     // null for "removed"
  commit: string;
  reviewId: string;
  state: LessonState;
  approval: string | null;          // the committed file's `approval:` key; null for "removed"
  prUrl: string | null;             // null until the carrying pull request is known
  mergeSha: string | null;
  publishedAt: number | null;
  publishedSha256: string | null;
  receiptProblem: string | null;
  approvedAt: number | null;
  committedAt: number | null;
  updatedAt: number;
}
```

`workPr` is the task's own pull request as completion saw it (`primaryRepoPrForTask`), with the
Inspector's merge commit when it watched the pull request.

Every lesson field is filled. `state`, `approval`, `receiptProblem` and `prUrl` are written when
the lesson row is, from the receipt checks; `prUrl` (if it was not yet known), `mergeSha`,
`publishedAt` and `publishedSha256` are written when the lesson is `published`
([The receipt](#the-receipt)). A lesson's change moves its outcome row's `updatedAt` too, so a
reader polling outcomes with `updatedAfter` sees it.

The same file also exports `RETRO_REPORT_RESULTS` and `ReportRetroOutcomeSchema`, the body of
the report route ([Retro reports](#retro-reports)). A reader does not need them.

### Routes

Loopback only, like every `/api` route, and gated by `outcome-ledger`. Queries are parsed with
`TaskOutcomeQuerySchema` and `LessonQuerySchema`; an invalid query, or an unknown parameter, is
400 with the schema's message.

| Route | Answer |
| --- | --- |
| `GET /api/outcomes?repo=&task=&outcome=&pending=&origin=&updatedAfter=&cursor=&limit=` | `{ outcomes: TaskOutcome[], nextCursor: string \| null }` |
| `GET /api/outcomes/:id` | `{ outcome: TaskOutcome }`, or 404 `{ error: "no such outcome" }` |
| `GET /api/lessons?repo=&task=&state=&updatedAfter=&cursor=&limit=` | `{ lessons: LessonRecord[], nextCursor: string \| null }` |

Filters:

- `repo` is a repository root and matches `repoRoot` exactly.
- `task` is a task id.
- `outcome` is one of `TASK_OUTCOMES`; `state` is one of `LESSON_STATES`.
- `pending=true` returns only rows whose outcome is null; `pending=false` only settled rows.
- `origin` is `home-session`, `mctl` or `dashboard` (a null origin).
- `updatedAfter` is epoch ms and compares `updatedAt` strictly.

Outcomes come newest `completedAt` first, ties broken by id; lessons newest `updatedAt` first,
ties broken by `(outcomeId, repoRoot, path)`. `limit` defaults to 50, from 1 to 200. `cursor` is
opaque and valid only with the same filters (the page size may change between pages); a cursor
from other filters is 400.

### The read module

FR-05's `/dispatch/` handlers call these in process. They never call `/api`, because the mod may
not (FR-05 7.10). The `/api` routes are thin wrappers over the same functions.

```ts
// src/server/outcome-ledger/read.ts
listTaskOutcomes(query: TaskOutcomeQueryInput): { outcomes: TaskOutcome[]; nextCursor: string | null };
getTaskOutcome(id: string): TaskOutcome | null;
listLessons(query: LessonQueryInput): { lessons: LessonRecord[]; nextCursor: string | null };
outcomeLedgerEnabled(): boolean;
```

The list functions accept typed values or the strings a query string carries, and throw
`OutcomeLedgerQueryError` for an invalid query or a mismatched cursor. They do not check the flag;
callers answer 404 while `outcomeLedgerEnabled()` is false.

### Rules a reader can rely on

1. A row exists only for a completion recorded while `outcome-ledger` was on. Older completions
   have none.
2. `outcome` is null exactly when `reason` is `retro-pending`. It can move from null to a value,
   or from `no-lesson`/`clean` to a retro result, once. A settled retro result never changes.
3. A lesson's `state` only moves forward. `published` implies `publishedAt`, `mergeSha` and
   `prUrl` are set.
4. `lessons` is non-empty only when `outcome` is `lesson`.
5. No body text: a lesson row never carries the memory's text. A reader that wants it reads the
   file at `commit` or `mergeSha`.
6. Changes to `src/shared/outcome-ledger.ts` are additive, in their own `contract:` commit.
7. There is no push event. Poll with `updatedAfter`; one indexed query per poll.

### What FR-05 does on its side

- Wrap the read module in `/dispatch/` routes, behind `headless-mode` and `x-harness-token`, and
  answer 404 while `outcomeLedgerEnabled()` is false.
- Apply the home-session rules (FR-05 7.2) by filtering: a home session passes its own
  `repoRoot`; `mctl` passes the repository it names and `origin` for home-dispatched tasks.
- The "report a finish" route needs no ledger call: completing the task through `TaskManager`
  writes the row.

### Example

Fake values:

```json
{
  "outcomes": [
    {
      "id": "0b7d6c1e-0000-4000-8000-000000000001",
      "taskId": "task-fake-1",
      "taskTitle": "Fix the flaky upload test",
      "taskKind": "ship",
      "origin": "home-session",
      "repoRoot": "/fake/repos/example",
      "sessionId": "session-fake-1",
      "episodeId": "episode-fake-1",
      "completedAt": 1765300000000,
      "outcome": "lesson",
      "reason": "committed",
      "retroReasons": ["corrections"],
      "reviewId": "review-fake-1",
      "retroTaskId": null,
      "workPr": { "url": "https://github.com/example/example/pull/1", "mergedAt": 1765300000000, "mergeSha": "1111111111111111111111111111111111111111" },
      "lessons": [
        {
          "outcomeId": "0b7d6c1e-0000-4000-8000-000000000001",
          "taskId": "task-fake-1",
          "repoRoot": "/fake/repos/example",
          "path": ".agents/memory/upload-test-needs-a-build.md",
          "change": "added",
          "contentSha256": "2222222222222222222222222222222222222222222222222222222222222222",
          "commit": "3333333333333333333333333333333333333333",
          "reviewId": "review-fake-1",
          "state": "published",
          "approval": "review-fake-1",
          "prUrl": "https://github.com/example/example/pull/1",
          "mergeSha": "1111111111111111111111111111111111111111",
          "publishedAt": 1765300000000,
          "publishedSha256": "2222222222222222222222222222222222222222222222222222222222222222",
          "receiptProblem": null,
          "approvedAt": 1765290000000,
          "committedAt": 1765290000000,
          "updatedAt": 1765300000000
        }
      ],
      "recordedAt": 1765300000000,
      "settledAt": 1765300000000,
      "updatedAt": 1765300000000
    }
  ],
  "nextCursor": null
}
```

## Storage

Schemas 121, 122 and 123 in `src/server/db.ts`:

- `task_outcomes`: one row per completion, `UNIQUE (task_id, completed_at)`, with CHECKs for the
  outcome, reason and origin values and for `outcome IS NULL` exactly when `reason` is
  `retro-pending`. Indexed on `(repo_root, completed_at)`, `(updated_at)` and `(task_id)`.
- `task_outcome_lessons`: one row per memory file a retro changed, primary key
  `(outcome_id, repo_root, path)`, with every receipt column. Written only once a retro report
  attaches to an outcome row; a foreign key to `task_outcomes(id)` refuses an orphan.
- `session_retro_corrections`: `session_id` and `observed_at`, the durable transcript-correction
  signal.
- `retro_outcome_reports` (schema 122): one row per report, with its target
  `(task_id, episode_key)` (`episode_key` is the episode id or `none`), the session and the task
  that made it (`reporter_task_id`, the follow-up for a post-merge retro), its result, review,
  resolved commits and lesson fields as JSON, `outcome_id` once it attaches, and `retired_at` once
  a completion took a different report for the task. A partial unique index allows one open
  (unattached, unretired) report per target, and a unique index one report per outcome row.
- Schema 123 adds a nullable `merge_commit_sha` beside `merged_at` in `session_work_episodes`,
  `task_work_episode_bindings`, `historical_task_work_episode_bindings`, `work_episode_prs` and
  `work_episode_sibling_prs`. `markWorkEpisodeMerged` writes it with `COALESCE`, so a recorded sha
  is never replaced, and an episode archived to the historical table keeps it. Rows merged before
  the upgrade keep null; the Inspector's `merge_commit_sha` covers the pull requests it watched.
  The same upgrade marks every existing lesson row `recorded before approval keys`.

`src/server/outcome-ledger/` owns them: `store.ts` (the SQL), `classify.ts` (pure),
`evidence.ts`, `record.ts` (the completion write), `report.ts` (the report checks),
`receipt.ts` (the approval checks, pure), `git.ts` (the memory-commit and merge-commit reads),
`publish.ts` (publication and the sweep), `merge-signal.ts` (the merge stamp's signal),
`problems.ts` (the `receiptProblem` texts), `read.ts` and `routes.ts`.
