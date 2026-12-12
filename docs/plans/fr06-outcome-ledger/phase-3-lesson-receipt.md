# Phase 3: lesson receipt

Part of [the FR-06 outcome ledger plan](plan.md); the index is [phased-plan.md](phased-plan.md). This file is the proposed route for one pull request to `main`. Where the repository disagrees with a step, follow the repository and record the deviation in the pull request.

## 1. Outcome

Every lesson carries a receipt. The retro writes `approval: <review id>` into each lesson's front matter and uses each memory's slug as its decision id. At report time the ledger checks the human approved that lesson and that the committed file names the approving review. When the pull request carrying the commit merges, the ledger reads the file at the merge commit and marks the lesson `published`. A lesson on a pull request that never merges stays `committed` (D2).

## 2. Entry criteria and dependencies

- Direct dependency: Phase 2 (retro outcome reporting) has merged.
- Inherited: phase 1's tables and contract, including every receipt column on `task_outcome_lessons`. From phase 2: `retro_outcome_reports` with `reporter_task_id`, `lessons` and `outcome_id`; `report.ts`; and the attach rule, under which lesson rows (state `committed`) are written only when a report attaches to an outcome row.

## 3. Scope and non-goals

In scope: the two retro skill edits, the per-lesson approval and approval-key checks, capturing the merge commit sha in pull request tracking, finding each lesson's carrying pull request, publication at merge with a restart-safe sweep, docs and tests.

Not in scope: the rest of the FR-01 front matter (`id`, `kind`, `when`, `paths`, `skills` and the others, FR-06 step 3); secret and PII scanning (a later phase); the two-user proof (a later phase); FR-05 routes; any dashboard change.

## 4. Repository findings and inherited contracts

Read on `main` at `f486081d5`. Re-check against your base.

- **The merge stamp.** `markWorkEpisodeMerged(sessionId, episodeId, prUrl, now)` in `src/server/db.ts` stamps `merged_at` in `session_work_episodes`, `task_work_episode_bindings`, `historical_task_work_episode_bindings`, `work_episode_prs` and `work_episode_sibling_prs`, in one transaction. `src/server/registry.ts` calls it from four places.
- **The poller.** `src/server/pr.ts` asks `gh` for `url,number,state,statusCheckRollup,createdAt,mergedAt,headRefOid` (list) and `state,mergedAt` (view), and parses them into `PrStateMatch` values. It does not ask for `mergeCommit`. The Inspector asks for `mergeCommit{ oid }` and stores it in `inspector_prs.merge_commit_sha`, but only for pull requests it watches.
- **Reading at a commit.** `fetchOrigin(root)` in `src/server/git/remote-default.ts` fetches the origin. `src/server/standards.ts` reads bounded blobs with `git cat-file`.
- **Answers.** `PlanDecisionAnswer` is `{ decisionId, selected, other }`. The retro's options are `add` and `skip`, with `allowOther`. The skill also tells it to label deletions and promotions "for what they actually do", which leaves their option ids unpinned. So a refusal such as "keep" could arrive under an id other than `skip`.
- **Front matter.** Memory files use flat `key: value` lines between two `---` lines (`skills/retro/SKILL.md` step 4).

## 5. Implementation steps

1. **Skill.** In `skills/retro/SKILL.md` step 3, give each memory's decision the memory's slug as its `id`. Give every memory decision, including deletions and promotions, exactly the option ids `add` (make this change) and `skip` (do not), with labels that say what each does. In step 4, add `approval: <review id>` to the front matter template, as the id of the review that approved the file. For a confirmation that raises `times-confirmed`, the new review id replaces the old one. Change nothing else.
2. **Approval check at report time.** In `report.ts`, for each lesson, find the answer whose `decisionId` is the lesson's slug (the file name without `.md`).
   - Approval is an answer that selected `add`, or that gave non-empty free text (a rewrite).
   - Any other answer refuses the whole report with 409 naming the path: `skip`, or any option id other than `add`. The human did not approve that change, so nothing from the report is written. This holds for a deletion or a promotion as much as for an addition.
   - No matching decision (a session that loaded the skill before step 1) records the lesson with `receipt_problem: no decision for this lesson`.
3. **Approval key check.** For `added` and `updated` lessons, parse the front matter at the commit and record its `approval` value. The results of steps 2 and 3 (`approval`, `state` and `receipt_problem`) are computed at report time and stored in the report's `lessons`. Phase 2's attach rule copies them onto the lesson rows when the report attaches. The lesson reaches `committed` only when the value equals the report's review id. Otherwise it stays `approved` and `receipt_problem` records `missing approval key` or `approval key names another review`. A `removed` lesson needs only the commit check. A problem from step 2 also holds the lesson at `approved`.
4. **Carrying pull request.** A lesson's carrying pull request is the one opened by the report's `reporter_task_id` work episode in the lesson's repository: the binding's `pr_url` for the task's primary repository, or the `work_episode_prs` row for an attached one. Set `pr_url` on the lesson row when the row is written at attachment, if the pull request already exists, otherwise when it merges. At attachment, a lesson row has every phase 2 column plus `approval` and `receipt_problem`, and `pr_url` when the pull request exists. `merge_sha`, `published_at` and `published_sha256` stay null until publication.
5. **Merge sha capture.** Add a nullable `merge_commit_sha` column, at the next schema number, to each table `markWorkEpisodeMerged` stamps. Add `mergeCommit` to both `gh` field lists in `src/server/pr.ts`, and parse `mergeCommit.oid` into the match as `mergeCommitSha`, null when absent. Pass it through the four registry call sites as an optional last argument to `markWorkEpisodeMerged`, and write it with `COALESCE` beside `merged_at`. The ledger falls back to the Inspector's `merge_commit_sha`.
6. **Publication.** After `markWorkEpisodeMerged` returns true, the registry tells the ledger which pull request merged. The ledger queues an evaluation off the merge path, so the merge write never waits for git. For each `committed`, unpublished lesson that pull request carries:
   - with no merge sha known yet, leave the lesson for the sweep;
   - otherwise run `fetchOrigin` on the lesson's repository root and read the file at the merge sha, at most 256 KiB;
   - for `added` and `updated`, set `published`, `merge_sha`, `published_at` (the pull request's `merged_at`), `published_sha256` and `pr_url`, and record `content changed after approval` when the hash differs from `content_sha256`;
   - for `removed`, publish when the path is absent at the merge sha, and record `file still present at merge` when it is not.

   Reading the file, not checking ancestry, is what makes squash and rebase merges work.

   A report that is still unattached has no lesson rows, so a merge seen first leaves nothing to publish. This is the in-session case, where the merge-driven completion attaches the report just after the merge stamp. The after-commit step of `recordCompletionOutcome` therefore queues one evaluation, whichever writer of `done` ran it, for the lessons it has just attached whose carrying pull request has already merged, and step 7's sweep covers any evaluation that was lost.
7. **Restart-safe sweep.** At daemon start and then every 10 minutes (an unref timer), while the flag is on, evaluate up to 50 `committed`, unpublished lessons whose carrying pull request's binding has `merged_at`. A lesson whose merge sha is still unknown after 7 days records `merge commit unknown` and stops being swept. A pull request closed unmerged leaves its lessons `committed`.
8. **Rows from before this phase.** Lessons recorded by phase 2 have `approval: null` and `state: committed`. They still reach `published` by steps 6 and 7, with `receipt_problem: recorded before approval keys`.
9. **Docs.** In `docs/outcome-ledger.md`, describe the receipt: the states, what each check reads, the problems, and the meaning of publication. In `docs/repository-memory.md`, describe the `approval:` key and the slug decision ids. Note in the FR-05 contract section that `state`, `approval`, `prUrl`, `mergeSha`, `publishedAt` and `publishedSha256` are now filled.

## 6. Data, API and compatibility

- **Schema:** nullable `merge_commit_sha` columns only. Existing merged rows keep null and the Inspector fallback covers what it watched.
- **Contract:** no shape changes; phase 1 declared every field this phase fills. `state` gains its last value in use (`published`).
- **States only move forward:** whether a lesson is `approved` or `committed` is decided at report time and copied at attachment. A row never moves from `approved` to `committed` later, and `published` happens only from `committed`.
- **Ungated:** the skill's `approval:` key, slug decision ids and `add`/`skip` option ids, the `mergeCommit` field the poller asks for, and storing it beside `merged_at`. Publication, the sweep and the report checks run only while the flag is on.

## 7. Tests and verification

- `test/pr-merge-commit.test.ts`: `src/server/pr.ts` parses `mergeCommit.oid`, including when it is absent, and the merge stamp writes it with `COALESCE`.
- `test/outcome-ledger-receipt.test.ts`, with a fixture origin and clone under `tempDir`, covers:
  - approved, committed and merged by a merge commit, by a squash and by a rebase, reaching `published` with matching hashes;
  - content edited after approval;
  - a removed lesson;
  - a lesson answered `skip` refusing its report, and a deletion answered with an option id other than `add` refusing its report;
  - no matching decision;
  - a missing key and a wrong key;
  - a pull request closed unmerged staying `committed`;
  - a restart: a fresh ledger's sweep publishes a lesson whose merge was recorded before it started;
  - a merge sha unknown for 7 days;
  - a phase 2 row reaching `published` with `recorded before approval keys`;
  - a follow-up's lessons published by the follow-up's own pull request.
- `test/outcome-ledger-http.test.ts` (extend): a published lesson's body parses with the shared schema.

```sh
node --test --import ./test/setup-state.mjs --import tsx test/outcome-ledger-receipt.test.ts
command npm run typecheck && command npm run lint && command npm run konsistent
command npm run build && command npm run smoke
```

No UI changes, so no new e2e spec. Leave the full suites to CI.

## 8. Merge and exit criteria

- An approved, committed and merged fake lesson reaches `published` with matching hashes.
- A pull request closed unmerged leaves its lesson `committed`.
- A missing or wrong `approval:` key leaves the lesson `approved` with a `receipt_problem`. A lesson answered with anything but `add` or a free-text rewrite refuses its report.
- A lesson recorded before this phase reaches `published` with `recorded before approval keys`.
- Publication survives a daemon restart.
- CI is green and the pull request names the ungated parts.

## 9. Downstream handoff

The later secret and PII gate and the two-user proof may rely on these:

- the lesson states and their checks;
- `published` meaning the file was read at the merge sha;
- `merge_commit_sha` in pull request tracking;
- the skill's approval key, slug decision ids and `add`/`skip` option ids.

They must not weaken a check or reuse a `receipt_problem` text for a different meaning.

## 10. Cross-phase audit

- Uses only columns phase 1 declared on `task_outcome_lessons`, and adds no shape to `src/shared/outcome-ledger.ts`.
- Relies on phase 2's `reporter_task_id`, added to phase 2 during this audit.
- PR #2072 review, applied in revision 6 by the operator's decision. Approval used to mean any answer except `skip`. It now means only `add` or a free-text rewrite, with option ids pinned for every decision kind (steps 1 and 2). The after-commit evaluation runs for both writers of `done`, through `recordCompletionOutcome` (step 6).
- Plan Validation round 1: lesson rows appear only when phase 2 attaches a report. So the report-time checks store their results in the report's `lessons`, `pr_url` is set at attachment or at merge, and lessons attached after their merge are published from the after-commit step of `recordCompletionOutcome` or by the sweep.
- The phase 2 rule that refuses a report with no memory change is kept. This phase adds one more refusal at the same place: a lesson the human did not approve.
- Lessons that phase 2 wrote as `committed` with no key are not demoted. That keeps the rule that states only move forward.
