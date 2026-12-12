# Phase 2: retro outcome reporting

Part of [the FR-06 outcome ledger plan](plan.md); the index is [phased-plan.md](phased-plan.md). This file is the proposed route for one pull request to `main`. Where the repository disagrees with a step, follow the repository and record the deviation in the pull request.

## 1. Outcome

A retro tells Mission Control what happened, and the ledger settles the task's row as `lesson`, `no-lesson` or `dismissed`, with the review id. Each memory file the retro committed gets a lesson row with its path, change, content sha256 and commit, in state `committed`. The retro skill gains one last step that calls the new `report_retro_outcome` MCP tool. The daemon, not the agent, decides which row the report belongs to and what the commit changed.

## 2. Entry criteria and dependencies

- Direct dependency: Phase 1 (ledger core, endpoints and contract) has merged.
- Inherited, all as phase 1 merged them: the tables, the shared contract and its enums, the store, the classification and evidence modules, and `recordCompletionOutcome`, which both writers of `done` call.

## 3. Scope and non-goals

In scope: the `retro_outcome_reports` table, the tool and its route, the review and commit checks, writing lesson rows, settling rows before and after completion, the `complete_retro_no_change` fallback, the retro skill's last step, the post-merge intent text, docs and tests.

Not in scope: the `approval:` key, slug decision ids, the per-lesson approval check, `published`, carrying pull request and merge sha fields (phase 3); FR-05 routes; any dashboard change; automatic retros (D1).

## 4. Repository findings and inherited contracts

Read on `main` at `f486081d5`. Re-check against your base.

- **The narrow-tool precedent.** `complete_retro_no_change` is registered in `src/mcp/server.ts`, posts to `/mcp/retros/no-change` with `{ env, sessionId, cwd }` (`CompleteRetroNoChangeSchema` in `src/shared/protocol.ts`), and the route attributes the caller with `registry.findSessionByEnv` before `TaskManager.completeRetroNoChange`. Its name constant lives in `src/server/retro-tool.ts`, is listed in `MISSION_MCP_TOOLS` (`src/server/mission-mcp.ts`), and is mapped in `scripts/smoke-bundles.mjs`. `test/mission-mcp.test.ts` compares the registered tools with that list.
- **Grants.** `withOperatorInputTools` (`src/server/mission-mcp.ts`, called from `src/server/dispatcher.ts`) adds `request_input` and `request_plan_decisions` to MCP-client launches. The post-merge retro dispatch in `src/server/retro.ts` passes `missionMcp: { tools: [COMPLETE_RETRO_NO_CHANGE_TOOL] }`.
- **Reviews.** `loadReview(id)` in `src/server/db.ts` returns a `ReviewItem`, and `isHumanResolvedReview` in `src/shared/review-item.ts` is the human-authorship predicate. Plan decision answers are `PlanDecisionAnswer[]` (`decisionId`, `selected`, `other`).
- **Review ids reach the agent.** A filed form's receipt names it ("review" followed by the id), and the answer message is headed `[mission-control:answer review=...]`. Both were observed on 2026-12-09. Whether the result of a call that waited for its answer also names the id is not yet confirmed (step 9).
- **Targets.** `registry.taskForSession(sessionId, cwd)` gives the caller's task; `retroFollowupForTask(taskId)` gives a follow-up's source task and episode; `taskWorkEpisodeForSession(sessionId)` gives the caller's current episode.
- **Git.** `run` from `src/server/util/exec.ts` runs git; `src/server/standards.ts` (`gitTreeEntries`, `gitBlobPrefix`) shows bounded blob reads. The daemon only reads git; it never commits.
- **The retro skill.** `skills/retro/SKILL.md` step 3 asks with `request_plan_decisions`, step 6 commits, and the "Dismissed" and no-qualifying-proposal rules decide when nothing is written. `postMergeRetroIntent` in `src/server/retro.ts` names `complete_retro_no_change`.

## 5. Implementation steps

1. **Migration.** At the next schema number, create `retro_outcome_reports` with these columns:
   - `id`, a UUID primary key;
   - `task_id` and `episode_key`, the target (the episode id or `none`);
   - `session_id` and `reporter_task_id`, the calling session and its task (the follow-up itself, for a post-merge retro);
   - `review_id`, `result` and `commits` (JSON);
   - `lessons` (JSON): one entry per memory file change, holding every lesson column computed at report time;
   - `outcome_id`, null until the report attaches to an outcome row;
   - `reported_at`, `attached_at` and `updated_at`.

   Add a partial unique index on `(task_id, episode_key) WHERE outcome_id IS NULL`, so a target has at most one unattached report, and a unique index on `outcome_id`, so an outcome row has at most one report.
2. **Schema.** Add `RETRO_REPORT_RESULTS` (`committed`, `none-approved`, `dismissed`, `nothing-to-propose`) and `ReportRetroOutcomeSchema` (`env`, `sessionId`, `cwd`, `result`, optional `reviewId`, optional `commits` of one to three 7 to 40 character hex strings, strict) to `src/shared/outcome-ledger.ts`, in a `contract:` commit. `reviewId` is required for every result except `nothing-to-propose`, and `commits` only for `committed`.
3. **Tool.** Add `REPORT_RETRO_OUTCOME_TOOL = "report_retro_outcome"` to `src/server/retro-tool.ts`. Register it in `src/mcp/server.ts`, posting to `/mcp/retros/outcome` with the session evidence plus the bounded claims, and answering in one plain sentence. Add it to `MISSION_MCP_TOOLS` and the smoke map, and grant it in `withOperatorInputTools` and in the post-merge retro dispatch.
4. **Route.** `POST /mcp/retros/outcome` in `src/server/routes.ts`, beside the no-change route: authenticated, behind `requireFeature(OUTCOME_LEDGER_FLAG_ID)`, body through `parseBody`, caller through `findSessionByEnv`, then `src/server/outcome-ledger/report.ts`. Map results to 200 (with `replayed`), 404 (no session or task), 409 (refused, with the reason).
5. **Target.** In `report.ts`: refuse a resident. For a follow-up task, the target is `(sourceTaskId, sourceEpisodeId)`. For any other task, it is the task and its current episode, or `none`.
6. **Review check.** Load the review and require it to be the calling session's own, of kind `plan-decisions`, and to pass `isHumanResolvedReview`. Its status must be `dismissed` for `dismissed`, and an answered status for `committed` and `none-approved`.
7. **Commit check.** For `committed`, look up each sha in the calling task's worktrees (the session's own checkout first, then the task's other worktrees). It must be a commit and reachable from that worktree's `HEAD` (`merge-base --is-ancestor`). List its changes under `.agents/memory/` with `diff-tree -r --name-status -z`, handling a root commit and treating a rename as a removal plus an addition. Skip `MEMORY.md` and map `A`, `M` and `D` to `added`, `updated` and `removed`. Hash each added or updated blob with sha256, reading at most 256 KiB and refusing a larger file. Refuse a `committed` report whose commits change no memory file.
8. **Record and attach.** Store the report, with the lesson fields from step 7 in `lessons`, and apply one rule in the same transaction:
   - **Target task done, and its newest outcome row for the target has no report yet** (`retro-pending` or `clean`): attach now. Set the report's `outcome_id` and `attached_at`, write its lesson rows under that row's id, and settle the row from the report (plan 4.2 table), setting `settled_at`.
   - **Target task done, and that row already has a report:** an identical report is a no-op (`replayed: true`); a different one is a 409. A row already settled as `no-change` (step 9) also refuses with 409.
   - **Target task done, with no row for the target** (it completed while the flag was off): 409. No completion is left to attach to.
   - **Target task not done** (the usual in-session case, while the work pull request is open): keep the report unattached. An identical unattached report is a no-op; a different one is a 409, one report per completion.

   Lesson rows are written only at attachment, so every lesson row has a real `outcome_id`. Until then the lesson fields live only in the report's `lessons`, which no route serves. Each lesson row takes `state: committed`, with `approvedAt` and `committedAt` set to the report's `reported_at`, not the attachment time. In this phase a lesson row has `path`, `change`, `content_sha256`, `commit_sha`, `review_id`, `state`, `approved_at` and `committed_at`. The receipt columns (`approval`, `pr_url`, `merge_sha`, `published_at`, `published_sha256`, `receipt_problem`) stay null.
9. **Completion attaches a waiting report.** Add `report` as the first rule of the classification. Inside `recordCompletionOutcome`, so for both writers of `done`, the ledger takes the unattached report for `(task, episode_key)`, if there is one, and settles the new row from it. It then writes its lesson rows from the report's `lessons`, with no git read since everything was computed at report time, and sets the report's `outcome_id` and `attached_at`. A reopened task that completes again gets a new row with no unattached report, so it is classified from evidence and can take a new report. The earlier report and its lessons stay with the earlier row. For a follow-up task's own completion, keep skipping its row. When it completes with the no-change outcome (`RETRO_NO_CHANGE_OUTCOME`) and its source row is still `retro-pending` with no report, settle the source row as `no-lesson`/`no-change`, inside the same join.
10. **Review id check.** Confirm that the result of a `request_plan_decisions` call that waited for its answer names the review id, as receipts and answer messages already do. If it does not, add the id to that result text; this is additive.
11. **Skill and intent.** In `skills/retro/SKILL.md`, add one step after "Commit it": call `report_retro_outcome` with the result, the review id and, for a commit, its sha. Treat any refusal, including "feature disabled", as information and not as a failure. A post-merge follow-up then calls `complete_retro_no_change` for a no-change result, as today. Name the tool in `postMergeRetroIntent`. Change nothing else in the skill.
12. **Docs.** Add the report to `docs/outcome-ledger.md`. In `docs/repository-memory.md`, say that a retro reports its result to the ledger. List the tool wherever the MCP tool vocabulary is documented.

## 6. Data, API and compatibility

- **Rows written before this phase** stay as they were. A `retro-pending` row can now be settled by a report.
- **Before attachment,** a report's lessons are not visible through the API. This is deliberate: plan rule 6.4.4 says `lessons` is non-empty only when `outcome` is `lesson`.
- **Sessions launched before this phase** do not have the tool granted. A call meets a permission prompt or a refusal, and the row stays `retro-pending`.
- **Flag off:** the route answers 404 and nothing is written. The agent continues, because the skill treats the refusal as information.
- **Ungated:** the tool in the MCP list and in every MCP-client launch grant, and the skill's new step.
- **The contract only grows:** `ReportRetroOutcomeSchema` and `RETRO_REPORT_RESULTS` are new. No existing field or enum changes.

## 7. Tests and verification

- `test/outcome-ledger-report-http.test.ts`: attribution; every result before and after completion; a follow-up settling its source row; refusals (a foreign review, a Foreman-resolved review, a pending review, the wrong status, a resident, an unreachable or unknown commit, no memory change, an oversized file); replay; a 409 for a different second report; 404 with the flag off.
- `test/outcome-ledger-git.test.ts`: a fixture repository under `tempDir`, covering added, updated, removed, renamed, a root commit, `MEMORY.md` excluded, commits in an attached worktree, and the hashes.
- `test/outcome-ledger-completion.test.ts` (extend) covers:
  - a report before completion, whose lesson rows the completion writes under the new row's id;
  - a reopened task completing again, where the first row keeps its report and lessons and the second row is `retro-pending` and accepts its own report;
  - a second, different unattached report (409);
  - a done task with no row (409);
  - a follow-up completing with no change and no report.
- `test/mission-mcp.test.ts` and the bundle smoke check: the new tool in both lists.

```sh
node --test --import ./test/setup-state.mjs --import tsx test/outcome-ledger-report-http.test.ts
command npm run typecheck && command npm run lint && command npm run konsistent
command npm run build && command npm run smoke
```

No UI changes, so no new e2e spec. Leave the full suites to CI.

## 8. Merge and exit criteria

- Each report result settles the right row, before and after completion, and a follow-up settles its source row.
- A report filed before completion has its lesson rows written by the completion that attaches it, and no lesson row exists without its outcome row. A reopened task's second completion gets its own row and leaves the first row's lessons in place.
- A report with a foreign or Foreman-resolved review, an unreachable commit, or no memory change is refused.
- Replays are no-ops, and a different second report is a 409.
- A follow-up's no-change completion without a report settles its source row as `no-lesson`/`no-change`.
- CI is green and the pull request names the ungated parts.

## 9. Downstream handoff

Phase 3 may rely on: `retro_outcome_reports` with `reporter_task_id` (whose pull request carries the lessons), `lessons` and `outcome_id`; the attach rule (lesson rows written only when a report attaches, at report time after completion, or inside `recordCompletionOutcome` before it); lesson rows written in state `committed` with `review_id` and `commit_sha`, `report.ts` as the one place reports are checked, and the skill's report step. It must not change: the tool's name or input, the report results, the settle rules, or the refusal on no memory change.

## 10. Cross-phase audit

- Uses phase 1's lesson columns as declared. The receipt columns stay null here, except `state`, `approved_at` and `committed_at`.
- `approvedAt` equals `committedAt` here, because there is no per-lesson approval check yet. Phase 3 adds that check at report time and keeps these timestamps.
- The tour exclusion and the resident refusal match phase 1's classification.
- Lesson rows written by this phase have no `approval` value. Phase 3 says how they reach `published`.
- PR #2072 review: completion through the managed end route also runs `recordCompletionOutcome`, so step 9's attachment covers both writers of `done` with no extra hook.
- Plan Validation round 1 found that lesson rows keyed on an outcome row that does not exist yet when the report precedes completion. Reports now carry `id`, `lessons` and `outcome_id`, and lesson rows are written only at attachment (steps 1, 8 and 9). The `task_outcome_lessons` key from phase 1 is unchanged.
- `reporter_task_id` was added during the phase 3 audit: phase 3 finds a lesson's carrying pull request through the task that committed it, and a follow-up's target is its source task, so the target alone cannot name it.
