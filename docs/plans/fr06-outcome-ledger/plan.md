# FR-06 outcome ledger and receipt

| | |
|---|---|
| What this plan delivers | The design, the FR-05 contract and the phase outline for FR-06 steps 1 and 2: a persisted outcome for every task completion in Mission Control, read-only endpoints for outcomes and lessons, and an approval receipt that follows each lesson to its merge. One pull request per phase, to `main`. |
| Why now | Jordan decided on 2026-11-30 that FR-05 v2 ships everything in Q4, including the outcome and lesson endpoints. Those endpoints read this ledger, so it has to exist first. Q4 ends on 2026-12-31. |
| Sources | Commonroom, workspace Meta Harness: "FR-06 Learning loop" version 6 (owner Jordan), "FR-03 Retro skill" version 4, and "FR-05 Headless Mode" version 24 (owner Ife), sections 2.3, 7.2, 8.1 and 12.2. Repository: `skills/retro/SKILL.md`, `docs/repository-memory.md`, and the plans `docs/plans/retro-repo-memory`, `docs/plans/retro-follow-up-pr` and `docs/plans/retro-human-interactions`. |
| Base | `main` at `f486081d5`, database schema 120 (`CURRENT_DATABASE_SCHEMA_VERSION` in `src/server/db.ts`). No outcome ledger, `task_outcomes` table or outcome route exists. |
| Reused, not redesigned | The retro skill, the `.agents/memory` and `MEMORY.md` convention, the retro offer and its predicate, the post-merge follow-up, and `complete_retro_no_change`. This plan adds one step to the retro skill (report what happened) and one front matter key (`approval:`). |
| Not done here | No code. The phase files beside this plan carry the implementation detail, and each phase is its own task. |
| Revision | 2. Records the decisions submitted on 2026-12-09 in review `56467e10-e1de-4f1c-bb45-41b12201b098`: each of the six took the recommended option, and the phased implementation follow-up was chosen (section 9). Revision 1 was approved as filed. Revision 3 adds the phase files and `phased-plan.md`, and three findings from phasing: tour demo tasks get no row (4.2), the report records which task made it (4.1), and a report that commits a lesson the human did not approve is refused (4.4). Revision 4 answers the first Plan Validation review: it states how a report filed before completion reaches the row completion writes, and how a reopened task's second completion keeps the two apart (4.1, 4.2, 4.3). Revision 5 fixes only the HTML pages. Revision 6 applies three PR review findings the operator approved on 2026-12-09. The managed end route is a second writer of `done` and shares the ledger write (2, 4.2). Approval means the `add` option or a free-text rewrite (4.4). Worthiness reuses `retroSummary()` (4.2). |

## 1. The answer in brief

- **One row per task completion.** While the `outcome-ledger` preview flag is on, a task that reaches `done` gets one `task_outcomes` row, written in the same transaction as the completion. A clean run is recorded as `no-lesson` straight away, with no model turn. A run a human steered, or one whose Inspector findings were resolved, is recorded as waiting for its retro (`outcome: null`, reason `retro-pending`) until the retro reports.
- **The retro reports what happened.** The retro skill gains one last step: it calls a new, narrow Mission Control MCP tool, `report_retro_outcome`, with the review id and, for committed lessons, the commit. The daemon checks the review and reads the commit itself. It writes one `task_outcome_lessons` row per memory file the commit changed, with its path and content sha256, and settles the outcome as `lesson`, `no-lesson` or `dismissed`.
- **The receipt follows each lesson to its merge.** The retro writes `approval: <review id>` into each lesson's front matter. Each lesson then moves through `approved`, `committed` and `published`, driven by the pull request and merge tracking Mission Control already has. A lesson on a pull request that never merges stays unpublished.
- **FR-05 reads it through a fixed contract.** Mission Control owns the ledger, the shared schemas in `src/shared/outcome-ledger.ts`, two loopback read routes (`GET /api/outcomes`, `GET /api/lessons`) and an in-process read module. Ife's side wraps the read module in `/dispatch/` routes under the FR-05 home-session rules. Section 6 is the contract.
- **Three phases.** Phase 1 (about a week) lands the ledger, the completion rows, the endpoints and the contract, so FR-05 can build against real data. Phase 2 lands retro reporting and lesson rows. Phase 3 lands the receipt. Secret and PII scanning and the two-user proof are later phases (section 7.4).

## 2. What exists today

Read on `main` at `f486081d5`, not assumed.

| Area | What is there | Where |
|---|---|---|
| Retro offer | Offered when the session is retro-worthy and the Inspector is clean. Worthiness is `corrections` (a human turn beyond the brief, or a human-resolved review) or `findings` (resolved Inspector findings). The server only proposes; a person clicks. | `src/server/retro-worthiness.ts`, `Registry.retroSummaryFor` in `src/server/registry.ts`, `docs/repository-memory.md` |
| Worthiness storage | The transcript half is an in-memory flag (`Registry.retroCorrections`), lost on restart and reconstructed only for live sessions. The review half is durable (`hasHumanResolvedReview`). The findings half is durable (`inspector_comments`, through `loadInspectorInspection`). | `src/server/registry.ts`, `src/server/db.ts` |
| Retro delivery | `POST /api/sessions/:id/retro` types the retro packet into a live session, creates or reuses a post-merge follow-up task (`retro_followups`), or files a backlog retro task for a dead session. | `src/server/retro.ts` |
| Retro result | The skill asks with `request_plan_decisions` (one decision per memory), commits approved memories under `.agents/memory/`, and pushes. Mission Control is not told what happened, except that a post-merge follow-up with no approved change calls `complete_retro_no_change`. | `skills/retro/SKILL.md`, `TaskManager.completeRetroNoChange` |
| Completion | Two places write `done`. `TaskManager.finishCompletion`, which every `runCompletion` ends in, accepts a `joinCompletion` hook that runs inside the completion's transaction. `endManagedEpisodeInTransaction`, reached from the managed end route (`TaskManager.completeManagedEpisode` through `endManagedEpisode`), writes `done` inside its own transaction without `finishCompletion`. | `src/server/tasks.ts`, `src/server/managed-episodes.ts` |
| Pull request tracking | Work episodes and their pull requests (`task_work_episode_bindings`, its historical table, `work_episode_prs`), the merge stamp (`markWorkEpisodeMerged`, `merged_at`), and the observed head (`pr_head_sha`). The session poller asks `gh` for `state` and `mergedAt` but not the merge commit. The Inspector stores `merge_commit_sha` for pull requests it watches. | `src/server/db.ts`, `src/server/pr.ts`, `inspector_prs` |
| FR-05 | Every `/dispatch/*` route needs `x-harness-token`, is gated by `headless-mode`, and follows the home-session rules (7.2). The mod may not call `/api` routes. FR-05 v2 (12.2) names an endpoint to read the ledger and an endpoint for any harness to report a finish, with shapes "not designed yet". | FR-05 spec v24, `src/server/home-dispatch/routes.ts` |

## 3. Requirements

| # | Requirement | Source |
|---|---|---|
| R1 | One persisted row per task completion: task, session, outcome (`lesson`, `no-lesson` or `dismissed`), review id, lesson path, content sha256, commit, pull request, merge sha, published-at. | Brief; FR-06 design 3 |
| R2 | A clean run records `no-lesson` without a model turn. A steered run, or one with resolved findings, gets the retro. | Brief; FR-06 step 1 and open question 3 |
| R3 | A migration in `src/server/db.ts`, safe on a fresh and an upgraded database. | Brief; AGENTS.md |
| R4 | Read-only endpoints for outcomes and lessons that FR-05 can expose, with a contract section Ife's side can build against. | Brief; FR-05 12.2 |
| R5 | An `approval:` key in the lesson front matter, and ledger states `approved`, `committed`, `published`, driven by the existing pull request and merge tracking. | Brief; FR-06 step 2 |
| R6 | Reuse the retro skill, the memory convention and the retro-repo-memory plan; do not redesign them. | Brief |
| R7 | The first phase merges in about a week. | Brief |
| R8 | New behavior lands behind a preview flag, with the ungated parts named. | AGENTS.md, `docs/feature-flags.md` |

## 4. Design

### 4.1 The rows

One migration in phase 1 creates three tables. Phase 2 adds one table, and phase 3 adds a nullable `merge_commit_sha` column beside `merged_at` in the pull request tracking tables. Each phase owns its own migration, at the next schema number when it merges.

R1's per-lesson fields (path, content sha256, commit, pull request, merge sha, published-at) live on lesson rows, because one retro can commit up to three memories. The outcome row keeps the one review id and the task's own pull request.

**`task_outcomes`** (phase 1), one row per completion:

| Column | Meaning |
|---|---|
| `id` | Ledger row id, a UUID |
| `task_id`, `completed_at` | The task and the `completedAt` its completion wrote. `UNIQUE (task_id, completed_at)`, so a reopened task that completes again gets a second row and a replayed completion gets none. |
| `episode_id`, `session_id` | The work episode bound at completion (`taskWorkEpisodeForTask`) and the completion's session. Either may be null, for example for a task marked done from the backlog. |
| `repo_root`, `task_title`, `task_kind`, `origin_surface` | Snapshots taken at completion, so a deleted task still reads. `origin_surface` is `home-session`, `mctl` or null, from `tasks.origin_surface`. |
| `outcome` | `lesson`, `no-lesson`, `dismissed`, or null while the retro is pending |
| `reason` | `clean`, `retro-pending`, `nothing-to-propose`, `none-approved`, `dismissed`, `committed` or `no-change` (table 4.2) |
| `retro_reasons` | JSON array of `corrections` and `findings`: why the run was retro-worthy. Empty for a clean run. |
| `review_id`, `retro_task_id` | The retro's `request_plan_decisions` review, and the post-merge follow-up task when there is one |
| `work_pr_url`, `work_merged_at`, `work_merge_sha` | The task's own pull request as completion saw it (`primaryRepoPrForTask`), with the merge sha when known |
| `recorded_at`, `settled_at`, `updated_at` | When the row was written, when its outcome stopped being null, and its last change |

**`task_outcome_lessons`** (created in phase 1, written from phase 2), one row per memory file a retro changed. Primary key `(outcome_id, repo_root, path)`. A row is written only when its report attaches to an outcome row (4.2), so `outcome_id` always names an existing `task_outcomes` row.

| Column | Meaning |
|---|---|
| `path` | Repository-relative, under `.agents/memory/`. `MEMORY.md` itself is never a lesson. |
| `change` | `added`, `updated` (for example `times-confirmed` raised) or `removed` (a deletion or a promotion) |
| `content_sha256` | sha256 of the file's bytes at `commit_sha`, computed by the daemon. Null for `removed`. |
| `commit_sha`, `review_id` | The commit that changed the file and the review that approved it |
| `state` | `approved`, `committed` or `published` (section 4.4) |
| `approval` | The front matter `approval:` value read at `commit_sha` (phase 3) |
| `pr_url`, `merge_sha`, `published_at`, `published_sha256` | The pull request that carried the commit, its merge commit, when it merged, and the file's sha256 at the merge (phase 3) |
| `receipt_problem` | Why a receipt check failed, or null (phase 3) |
| `approved_at`, `committed_at`, `recorded_at`, `updated_at` | Timestamps |

**`session_retro_corrections`** (phase 1): `session_id` primary key, `observed_at`. Written when the registry records the transcript half of worthiness (`recordRetroCorrections`), so a completion after a restart or after the session has gone still sees it. The other two halves are already durable. Rows older than 180 days are deleted by the ledger's startup sweep. The `retro-human-interactions` plan said nothing about worthiness is persisted; this is the one deliberate change to that, because the ledger classifies at completion and a completion often happens after its session has gone.

**`retro_outcome_reports`** (phase 2): one row per retro report. It holds the target `(task_id, episode_key)`, where `episode_key` is the episode id or `none`, and the task that made the report (`reporter_task_id`, whose pull request carries the lessons). It also holds the result, the review id, the commits and the lesson fields computed at report time (`lessons`, JSON). `outcome_id` stays null until the report attaches to an outcome row. A target has at most one unattached report, and an outcome row at most one report. This is how a report filed before completion (the usual case, when lessons ride the open work pull request) reaches the row that completion writes (4.2).

### 4.2 When a row is written, and what it says

Both writers of `done` call one shared ledger write, inside the transaction that writes `done`. `finishCompletion` calls it through `CompletionInput.joinCompletion`. `endManagedEpisodeInTransaction` calls it directly after its task write. Each runs the write's after-commit step once its transaction commits. A completion that both writers touch in one transaction gets one row, because of the unique key. The write runs in a SAVEPOINT: a ledger failure is logged and rolled back on its own and never blocks or rolls back the completion. Its evidence reads are synchronous database reads, with no git and no network.

Which completions get a row:

- Every `done` transition, including a merge, an operator's Mark done, an MCP `complete` and an inferred completion. A future FR-05 "report a finish" route that completes a task through `TaskManager` therefore writes a row with no ledger change.
- Not resident tasks (their retro changes standing instructions, not repository memory).
- Not tour demo tasks (`isTourDemoTask`), which achievements already exclude.
- Not a post-merge retro follow-up task (`retro_followups.retro_task_id`). Its report settles the source task's row instead (phase 2).
- Not cancelled or failed tasks. FR-06's requirement is worded "at task completion", and the brief says "per task completion".

The evidence is the same per-session evidence the dashboard offer uses. It is combined by the same pure function, `retroSummary()` in `src/server/retro-worthiness.ts`, so the ledger and the offer cannot disagree about why a run is worth a retro. The ledger adds only its own exclusions and the report rule on top:

- `corrections`: a `session_retro_corrections` row, the live registry flag, or `hasHumanResolvedReview(session)`.
- `findings`: resolved findings on the completing episode's pull requests (primary and secondary), through `loadInspectorInspection`.

| At completion | `outcome` | `reason` | Model turn |
|---|---|---|---|
| A retro report exists for this task and episode (phase 2) | From the report | From the report | None at completion |
| No evidence | `no-lesson` | `clean` | None |
| Evidence, no report yet | null | `retro-pending` | Only when a person runs the retro (D1) |

What a report says, and how it settles the row (phase 2):

| Report `result` | Review check | `outcome` | `reason` |
|---|---|---|---|
| `committed` | Human-resolved, answered | `lesson` | `committed` |
| `none-approved` | Human-resolved, answered | `no-lesson` | `none-approved` |
| `dismissed` | Human-resolved, dismissed | `dismissed` | `dismissed` |
| `nothing-to-propose` | No review | `no-lesson` | `nothing-to-propose` |
| A follow-up called `complete_retro_no_change` with no report | No review | `no-lesson` | `no-change` |

A report attaches to exactly one completion row, and lesson rows are written only when it attaches, so every lesson row has a real `outcome_id`:

- **Filed while the task is still running** (the usual case, while the work pull request is open), the report waits unattached, holding the lesson fields it computed. The next completion attaches it inside the shared completion write, whichever writer of `done` runs it, settles the new row from it and writes its lesson rows, with no git read.
- **Filed after completion,** it attaches at once to the newest row for its task and episode when that row is `retro-pending` or `clean`; a real retro result is stronger evidence than the classification.
- **It never replaces another report:** an identical report is a no-op and a different one is refused with 409, whether the first is attached or still waiting. A done task with no row for the target (it completed while the flag was off), or whose newest row was already settled as `no-change`, refuses the report too.
- **Reopen, then complete again:** the new completion writes a new row. The earlier report stays attached to the earlier row with its lessons, so the new row is classified from evidence and can take a report of its own.

Until a report attaches, its lessons are visible through no route.

Completions before the upgrade (or while the flag is off) have no row, and nothing is backfilled: historical retro results cannot be reconstructed honestly. The endpoints return only completions recorded after the flag was on.

### 4.3 How the retro reports (phase 2)

A new MCP tool, `report_retro_outcome`, in the same narrow style as `complete_retro_no_change`. It accepts no task id. The daemon attributes the caller's session (`findSessionByEnv`), then:

1. **Picks the target row.** A post-merge follow-up targets its source task and episode through `retro_followups`. Any other session targets its own task and current work episode. A resident is refused.
2. **Checks the review.** It belongs to the calling session, is a `plan-decisions` review, and is human-resolved (`isHumanResolvedReview`). Its status must match the result (dismissed for `dismissed`, answered for `committed` and `none-approved`).
3. **Reads the commits itself.** For `committed`, each named sha (one to three) must exist in one of the task's worktrees and be reachable from that worktree's `HEAD`. The daemon lists the commit's changes under `.agents/memory/` (excluding `MEMORY.md`) and hashes each file's bytes at that commit. A `committed` report whose commits change no memory file is refused. The agent never supplies paths or hashes.
4. **Records and attaches.** It stores the report with its lesson fields, then attaches it as 4.2 says: at once when completion has already written the row, otherwise in the shared completion write. At attachment the row is settled and the lesson rows are written (`state: committed`).

The skill's change is one step at the end, after the commit or the no-change decision: call `report_retro_outcome`, and treat a refusal (including "feature disabled") as non-fatal, since the commit and the pull request are unaffected. The post-merge follow-up still calls `complete_retro_no_change` afterwards for a no-change result. The tool is granted wherever `request_plan_decisions` is granted, because any session can be given a retro. Sessions launched before phase 2 lack the grant, so the agent sees a permission prompt or a refusal, and the row stays `retro-pending`.

### 4.4 The receipt (phase 3)

The retro writes `approval: <review id>` into each lesson's front matter, and uses each memory's slug as its decision id, so a file can be matched to the human's choice for it. A lesson's states are cumulative, and each has its own timestamp:

| State | Reached when | Driven by |
|---|---|---|
| `approved` | The report's review is human-resolved and its answer for this lesson's decision chose to commit it (the `add` option or a free-text rewrite) | The review row |
| `committed` | The commit is verified (4.3) and, for `added` and `updated`, the file's `approval:` at that commit equals the review id | The report and git |
| `published` | The pull request carrying the commit has merged and the file's sha256 at the merge sha is recorded. A difference from `content_sha256` is recorded as `receipt_problem: content changed after approval`. | `markWorkEpisodeMerged` and the merge sha |

- **Publication means merge** (D2, answering FR-06 open question 1). A lesson on a pull request that closes unmerged stays `committed` and never `published`.
- **The carrying pull request** is the source task's work pull request for an in-session retro, and the follow-up task's own pull request for a post-merge retro. Both are found through the existing episode bindings.
- **Only `add` or a free-text rewrite approves.** Every memory decision, including deletions and promotions, uses the option ids `add` and `skip`, labelled for what each does. If the commit changes a lesson whose decision the human answered any other way, the whole report is refused and nothing is written.
- **`published` is reached only from `committed`.** A lesson held at `approved` by a receipt problem stays there after its merge, with the problem recorded.
- **The merge sha.** Phase 3 adds `mergeCommit` to the `gh` fields `src/server/pr.ts` already requests, and stores it beside `merged_at` in the tables `markWorkEpisodeMerged` stamps. The Inspector's `merge_commit_sha` is the fallback. Without a merge sha a lesson is not marked `published`. The file at the merge sha is read after the existing origin fetch.
- **Lessons recorded before phase 3** keep `state: committed` with `approval: null` and still reach `published` at their merge; their `receipt_problem` says `recorded before approval keys`.

### 4.5 The flow

```mermaid
flowchart LR
  TM[TaskManager completion] -->|same transaction| L[(Outcome ledger)]
  RS[Retro skill in a session] -->|report_retro_outcome| RR[Daemon report route]
  RR -->|verifies review and commits| L
  PT[Pull request and merge tracking] -->|merge, merge sha| L
  L --> API[GET /api/outcomes, /api/lessons]
  L --> RM[Read module]
  RM --> FR5[FR-05 /dispatch routes, Ife's side]
```

### 4.6 The preview flag, and what is not gated

A new preview flag, `outcome-ledger` (D4), gates the completion write, the `session_retro_corrections` write, the report route and both read routes. With it off, those routes answer 404 `{ error: "This feature is disabled.", feature: "outcome-ledger" }` through `requireFeature`, and completion behaves as today. Not gated, and named here so no phase claims otherwise:

- The migrations, which create empty tables and, in phase 3, nullable `merge_commit_sha` columns.
- In phase 2, the `report_retro_outcome` tool in the MCP server's list and in the launch grant, and the retro skill's new last step.
- In phase 3, the `approval:` key, slug decision ids and `add`/`skip` option ids the skill writes, the `mergeCommit` field the pull request poller asks `gh` for, and storing it beside `merged_at`.

## 5. Ownership

| Part | Owner |
|---|---|
| Tables, migrations, completion write, report route, receipt, `/api/outcomes` and `/api/lessons`, `src/shared/outcome-ledger.ts`, `src/server/outcome-ledger/` | This plan (Mission Control) |
| `/dispatch/` routes that expose outcomes and lessons, the home-session rules on them, the pane, `mctl`, and the FR-05 "report a finish" route | FR-05 v2 (Ife) |
| The promotion lane into the shared context repository | Jordan, separately |

## 6. Contract for FR-05

This section is what Ife's side builds against. Phase 1 lands every schema in it, so later phases fill declared fields and never change a shape.

### 6.1 Shapes

Zod schemas in `src/shared/outcome-ledger.ts` (browser safe, no `node:` imports), with these TypeScript types:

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
  completedAt: number;            // epoch ms
  outcome: TaskOutcomeValue | null; // null while the retro is pending
  reason: OutcomeReason;
  retroReasons: RetroReason[];    // [] for a clean run
  reviewId: string | null;
  retroTaskId: string | null;
  workPr: { url: string; mergedAt: number | null; mergeSha: string | null } | null;
  lessons: LessonRecord[];        // [] until phase 2, and for every non-lesson outcome
  recordedAt: number;
  settledAt: number | null;
  updatedAt: number;
}

interface LessonRecord {
  outcomeId: string;
  taskId: string;
  repoRoot: string;
  path: string;                   // ".agents/memory/<slug>.md"
  change: LessonChange;
  contentSha256: string | null;   // null for "removed"
  commit: string;
  reviewId: string;
  state: LessonState;
  approval: string | null;        // null before phase 3
  prUrl: string | null;           // null until the carrying pull request is known (phase 3)
  mergeSha: string | null;
  publishedAt: number | null;
  publishedSha256: string | null;
  receiptProblem: string | null;
  approvedAt: number | null;
  committedAt: number | null;
  updatedAt: number;
}
```

### 6.2 Routes

Loopback only, like every `/api` route, and gated by `outcome-ledger`. Queries are parsed with the shared schemas; an invalid query is 400 with the schema's message.

| Route | Answer |
|---|---|
| `GET /api/outcomes?repo=&task=&outcome=&pending=&origin=&updatedAfter=&cursor=&limit=` | `{ outcomes: TaskOutcome[], nextCursor: string \| null }` |
| `GET /api/outcomes/:id` | `{ outcome: TaskOutcome }`, or 404 `{ error: "no such outcome" }` |
| `GET /api/lessons?repo=&task=&state=&updatedAfter=&cursor=&limit=` | `{ lessons: LessonRecord[], nextCursor: string \| null }` |

Filters: `repo` is a repository root and matches `repoRoot` exactly; `outcome` is one of `TASK_OUTCOMES`; `pending=true` returns only rows whose outcome is null; `origin` is `home-session`, `mctl` or `dashboard` (null origin); `updatedAfter` is epoch ms and compares `updatedAt` strictly. Order is newest `completedAt` first (newest `updatedAt` for lessons), ties broken by id. `limit` defaults to 50, at most 200. `cursor` is opaque and valid only with the same filters.

### 6.3 The read module

FR-05's `/dispatch/` handlers call these in process. They never call `/api`, because the mod may not (FR-05 7.10):

```ts
// src/server/outcome-ledger/read.ts
listTaskOutcomes(query: TaskOutcomeQuery): { outcomes: TaskOutcome[]; nextCursor: string | null };
getTaskOutcome(id: string): TaskOutcome | null;
listLessons(query: LessonQuery): { lessons: LessonRecord[]; nextCursor: string | null };
outcomeLedgerEnabled(): boolean;
```

The `/api` routes are thin wrappers over the same functions, so both surfaces answer identically.

### 6.4 Rules a reader can rely on

1. A row exists only for a completion recorded while `outcome-ledger` was on. Older completions have none.
2. `outcome` is null exactly when `reason` is `retro-pending`. It can move from null to a value, or from `no-lesson`/`clean` to a retro result, once. A settled retro result never changes.
3. A lesson's `state` only moves forward. `published` implies `publishedAt`, `mergeSha` and `prUrl` are set.
4. `lessons` is non-empty only when `outcome` is `lesson`.
5. No body text: a lesson row never carries the memory's text. A reader that wants it reads the file at `commit` or `mergeSha`.
6. After phase 1 merges, changes to `src/shared/outcome-ledger.ts` are additive: a new optional field or a new schema, in its own `contract:` commit, matching FR-05's rule 8.1.3. Enum values are fixed in phase 1.
7. There is no push event. Poll with `updatedAfter`; one indexed query per poll.

### 6.5 What FR-05 does on its side

- Wrap the read module in `/dispatch/` routes, behind `headless-mode` and `x-harness-token`, and answer 404 while `outcomeLedgerEnabled()` is false.
- Apply the home-session rules (7.2) by filtering: a home session passes its own `repoRoot`; `mctl` passes the repository it names and `origin` for home-dispatched tasks.
- The "report a finish" route needs no ledger call: completing the task through `TaskManager` writes the row.

### 6.6 Example, fake values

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

## 7. Phases

One pull request per phase, to `main`, branched from `main`. A later phase waits for its parent to merge.

| Phase | Delivers | Size | Target merge | Merges after |
|---|---|---|---|---|
| 1. Ledger core, endpoints and contract | Flag, migration (`task_outcomes`, `task_outcome_lessons`, `session_retro_corrections`), completion write with `clean` and `retro-pending`, read module, `/api/outcomes` and `/api/lessons`, `src/shared/outcome-ledger.ts`, `docs/outcome-ledger.md` with section 6 | About a week | 2026-12-16 | Nothing |
| 2. Retro reporting | `retro_outcome_reports`, `report_retro_outcome` (tool, route, schema, grant), lesson rows, settling from a report or from `complete_retro_no_change`, the retro skill's last step | About half a week | 2026-12-19 | Phase 1 |
| 3. Receipt | `approval:` in front matter, slug decision ids and `add`/`skip` option ids, lesson states, merge sha capture, publication at merge | About half a week | 2026-12-23 | Phase 2 |

### 7.1 Phase 1: ledger core, endpoints and contract

Goal: real `no-lesson` and `retro-pending` rows readable through the final contract, so FR-05 can build now.

- Register `outcome-ledger` in `src/shared/feature-flag-registry.ts` as a preview flag, off by default.
- Add the migration at the next schema number and its upgrade test (fresh and upgraded databases).
- Add `src/server/outcome-ledger/` (store, a classification that reuses `retroSummary()`, read module). Call its one completion write from both writers of `done`, in a SAVEPOINT: `finishCompletion` through `joinCompletion`, and `endManagedEpisodeInTransaction` after its task write. While the flag is on, a completion that today takes the plain `registry.upsertTask` branch (no episode, no worktree, no join) takes the joined transaction branch instead; a test asserts the published task and its events are unchanged. Flag off sets no join.
- Persist the transcript half of worthiness in `Registry.recordRetroCorrections`, while the flag is on.
- Add the two read routes and `src/shared/outcome-ledger.ts` with every schema in section 6.
- Write `docs/outcome-ledger.md` (behavior and the full contract) and link it from `docs/README.md`, `docs/repository-memory.md` and `docs/feature-flags.md`.

Exit: a clean fake run's completion writes `no-lesson`/`clean`; a run with a human-resolved review, a transcript correction (including after a simulated restart) or resolved findings writes `retro-pending` with its reasons; residents and follow-up tasks write nothing; a ledger failure leaves the completion `done`; flag off writes nothing and the routes answer 404; the routes answer the contract shapes with filters and paging.

### 7.2 Phase 2: retro reporting

Goal: retros settle rows as `lesson`, `no-lesson` or `dismissed`, with lesson rows.

- Add `retro_outcome_reports` and the `report_retro_outcome` tool: `src/mcp/server.ts`, `/mcp/retros/outcome`, the shared schema, `MISSION_MCP_TOOLS`, the grant beside `request_plan_decisions`, the post-merge dispatch grant and the bundle smoke check.
- Verify reviews and commits as in 4.3, with git reads in the worktree and no writes.
- Settle rows as in 4.2, including `complete_retro_no_change` with no report.
- Confirm that every `request_plan_decisions` result and answer message gives the agent the review id; add it where one does not.
- Add the last step to `skills/retro/SKILL.md` and name the tool in the post-merge intent in `src/server/retro.ts`.

Exit: each report result settles the right row before and after completion; a report filed before completion has its lesson rows written by the completion that attaches it; a reopened task's second completion gets its own row and leaves the first row's lessons in place; a follow-up settles its source row; a report with a foreign or Foreman-resolved review, an unreachable commit, or no memory change is refused; replays are no-ops; a different second report is 409.

### 7.3 Phase 3: receipt

Goal: every lesson carries an approval receipt and a publication state.

- Add `approval: <review id>` to the front matter in `skills/retro/SKILL.md` step 4. Make each memory's decision id its slug, and give every memory decision the option ids `add` and `skip`.
- Set `approved` and `committed` at report time with the checks in 4.4.
- Capture the merge commit in `src/server/pr.ts` and store it beside `merged_at`, with its migration.
- On a carrying pull request's merge, read each lesson at the merge sha and set `published`.

Exit: an approved, committed and merged fake lesson reaches `published` with matching hashes; a closed-unmerged pull request leaves it `committed`; a missing or wrong `approval:` key leaves it `approved` with a `receipt_problem`; a pre-phase-3 lesson reaches `published` with `recorded before approval keys`.

### 7.4 Later phases, listed and not detailed

- **Secret and PII gate** (FR-06 step 4): scan proposed lesson text before it is shown and again before commit, and suggest CODEOWNERS for `.agents/memory/`.
- **Two-user proof** (FR-06 step 5): an E2E spec with two isolated state homes, one bare origin and fake agents, where user A's approved and merged lesson reaches user B's worktree, standards bundle and ledger as `published`.

## 8. Out of scope

- The promotion lane into the shared context repository (FR-06 step 6). Jordan is building it separately.
- Lesson triggers, selection and budget (`when`, `paths`, `skills`, FR-06 step 3), the rest of the FR-01 front matter, and post-shaping stage 4 (step 7).
- FR-05's `/dispatch/` routes, pane and `mctl` surfaces, and its "report a finish" route.
- An automatic after-work retro (FR-03's "Mission Control re-prompts"), which belongs to FR-04 routing (D1).
- Forwarding the ledger to a shared audit stream (FR-06 open question 2: the Mission Control ledger now, forwarding later).
- A dashboard view of the ledger, backfill of earlier completions, and cancelled or failed task ends.
- FR-06 step 1's bootstrap fix (a separate `CLAUDE.md` importing `AGENTS.md`), left out by D6.

## 9. Decisions

Already decided, and not reopened here:

- FR-05 v2 ships in Q4 with the outcome and lesson endpoints, which read this ledger (Jordan, 2026-11-30).
- A clean run records `no-lesson` without a model turn (the brief; it answers FR-06 open question 3).
- The promotion lane is separate work (Jordan). Secret and PII scanning and the two-user proof are later phases (the brief).
- FR-06 design G, including the lesson front matter and the ledger fields (Jordan, 2026-11-19).

Adopted on 2026-12-09 in review `56467e10-e1de-4f1c-bb45-41b12201b098`. Each took the recommended option, and the alternatives offered are not carried forward:

| Id | Question | Adopted |
|---|---|---|
| D1 | What "a steered run gets the retro" means | Keep today's offer: a person clicks Run retro, and the row waits as `retro-pending`. Nothing starts a retro automatically, so no model turn is spent that nobody asked for, and the retro-repo-memory guardrail stands. |
| D2 | What counts as published | The carrying pull request merged (FR-06's proposed answer). |
| D3 | Where the endpoints live | `/api` read routes plus an in-process read module that FR-05 wraps in `/dispatch/`. FR-05 keeps ownership of its own routes and files (its rule 8.1.2). |
| D4 | Feature flag | One `outcome-ledger` preview flag that gates writes and reads, so flag-off is today's behavior except for the parts named in 4.6. |
| D5 | Phase split | Three phases, so the first merges in about a week. |
| D6 | FR-06 step 1's bootstrap fix | Leave it out of this plan; the brief does not ask for it. |
| D7 | What happens after approval | Create the phased implementation plan: phase files beside this plan, one task per phase. |

## 10. Risks

| Risk | Mitigation |
|---|---|
| A ledger bug blocks task completion | SAVEPOINT inside the completion transaction; a failure is logged and rolled back alone. A test injects a failure and asserts `done`. |
| Classification misses a correction made before the upgrade in a session that has already gone | Accepted and documented. Such a completion reads `clean`. After the upgrade the signal is durable. |
| Agents skip the report step | The row stays `retro-pending`, which is honest. No lesson row is ever inferred from a pull request diff. |
| Squash merges hide the lesson commit | Publication reads the file at the merge sha instead of checking ancestry. |
| FR-05 builds before phase 1 merges | Section 6 is the contract; phase 1 lands it unchanged and FR-05 changes only additively after. |
| Q4 deadline | Phase 1 alone unblocks FR-05. Phases 2 and 3 are each about half a week. |

## 11. Verification

Each phase adds focused `test/` coverage (migration upgrade, classification, routes, MCP vocabulary and schema agreement, git reads against a fixture repository) using `tempDir` and the preload, with fake agents and no model tokens. The phases add no dashboard UI beyond the flag's Settings row, which phase 1 covers with one Playwright spec that turns the flag on, completes a fake task and reads the row through `/api/outcomes`. Each pull request runs typecheck, lint, konsistent, build and smoke, and relies on CI for the full unit and E2E suites.
