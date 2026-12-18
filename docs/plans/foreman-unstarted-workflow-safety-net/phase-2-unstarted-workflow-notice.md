# Phase 2: Unstarted-workflow notice (inbox row, bind chip, one-click submit)

Part of [phased-plan.md](phased-plan.md). Source: [plan.md](plan.md), sections 5.1 (R2), 5.2,
5.4, 6 and 7.

## 1. Outcome

Behind the preview flag `foreman-workflow-auto-submit`, every bound session whose
`foreman_complete` workflow has not started after a completed work cycle (causes 1-6) shows:

- an inbox **Stuck** row that names the workflow and the cause in plain words;
- **Submit now**, which runs the existing bound-version submit, or, for cause 4, **Accept
  intent and start workflow**, which accepts the current intent and then submits;
- the same state on the console bind chip and in its dialog;
- one away alert per episode, only while the operator is marked away.

Nothing is automatic yet. Every row is in notice mode, because this phase passes the
classifier `autoSubmitEnabled: false` for every session (step 4). Phase 3 replaces that constant.

## 2. Entry criteria and dependencies

Phase 1 has merged. This phase relies on `AutomaticWrapupInput.automaticBinding` and on the
narrowed "no recent signal" skip.

## 3. Scope and non-goals

In scope:
- The classifier.
- The persisted record.
- The appended outcome and recovery-reason values.
- `submitUnstartedWorkflow` (operator origin).
- The submit-now and accept-and-start routes.
- R2 `bindingPending`.
- The flag.
- The stall kind and its facts.
- The StuckCard row.
- The bind chip and dialog.
- The away alert copy.
- Docs.
- The Playwright manual cases.

Non-goals, all owned by Phase 3:
- the Foreman continuation;
- arming and the countdown;
- the Hold action;
- the `autoSubmitUnstartedWorkflows` setting;
- the worker's due-time claim.

Do not change Manual bindings (cause 7), empty-diff (`empty`) outcomes, or local-storage plan
tasks.

## 4. Repository findings and inherited contracts

- **Retire path.** The artifact-only retire happens in the worker diff check
  (`worker.ts:2596-2613`) via `consumePromptedCycle`, recording outcome `retired`.
- **Append-only lists.** `PROMPTED_COMPLETION_OUTCOMES` (`src/shared/types.ts` ~1917) and
  `PROMPTED_RECOVERY_REASONS` (~1972) are append-only persisted ids.
- **Manual submit.** `manager.enqueueSubmit(bindingId, {requestId, evidence})`
  (`manager.ts:2806`):
  - is idempotent by `requestId` (evidence group `manual:<noteKey>:<requestId>`, around
    `2884-2907`);
  - refuses `run_active` (`2972-2981`) and `intent_proposal_open` (~`2912`).
- **Stall pipeline.**
  - `detectStall` (`src/shared/stall.ts:393-489`) feeds `src/server/away/watcher.ts:251-254`.
  - `IDLE_STALL_KINDS` (`stall.ts:66`) decides between Idle → Stalled and the inbox.
  - The inbox Stuck rows render in `src/web/components/StuckCard.tsx`, with messages in
    `src/shared/inbox.ts:175-190`.
- **Chip.** The bind chip's stall text is `workflowCompletionStall` /
  `workflowCompletionStallReason` in `src/web/lib/held.ts:205-235`. The dialog is
  `src/web/workflows/WorkflowBindingDialog.tsx`, which already has **Accept objective as is**
  and **Submit bound version**.
- **Flags.** Flags are in `src/shared/feature-flag-registry.ts`. Follow
  `docs/feature-flags.md`.
- **Migrations.** Use `addColumn` beside the existing `foreman_queues` additions
  (`db.ts:6089-6130`).
- **Evidence groups.** A Foreman claim uses evidence group `foreman:...` and validates a
  registered continuation packet (`manager.ts:5291-5307`). The manual path stages uploads only.
  This is open risk 3, verified in step 6.

## 5. Implementation steps

1. **Append ids.**
   - Append `operator_submitted`, then `auto_submitted`, to `PROMPTED_COMPLETION_OUTCOMES`.
     This phase records only `operator_submitted`. `auto_submitted` is reserved for Phase 3's
     Foreman-origin submit, so the two origins are never counted together.
   - Append `workflow_unstarted` to `PROMPTED_RECOVERY_REASONS`.
   - Update any exhaustive switches.
2. **Record column.**
   - Add `addColumn(d, "foreman_queues", "workflow_auto_submit", "TEXT")` in the migration
     path.
   - Give it a Zod schema in `src/shared/` with these fields: `bindingId`,
     `workflowVersionId`, `episodeKey`, `generation`, `cause`, `armedAt|null`, `dueAt|null`,
     `heldAt|null`, `state: "armed"|"submitting"|"submitted"|"held"|"refused"`, `runId|null`,
     `refusal|null` (bounded).
   - Parse leniently on read. Treat a bad row as null.
3. **R2.**
   - When the diff-only-artifacts retire happens on a session whose binding is an active
     `foreman_complete` binding, record the decision with `bindingPending: true`. Use the same
     publication-context read Phase 1 added, here for any task kind.
   - Persist it with the existing decision record.
   - With the flag off, keep today's silent retire, but still store the field.
4. **Classifier.** Add `src/shared/workflow-unstarted.ts` (browser-safe, no `node:` imports).
   It exports `workflowUnstarted(input)` exactly as the source plan section 5.2 defines it:
   - the conjunct list;
   - the cause mapping table;
   - the `stale_signal` test: neither a fresh hook nor a confirmed passive state
     (`!instrumented && !stateConfirmed`), matching Phase 1's residual skip;
   - mode forcing to `notice` for:
     - causes 4 and 5;
     - a task-less session;
     - a resident task;
     - Foreman not enabled or not Live;
     - an untrusted repository;
     - an uninvited session;
     - `autoSubmitEnabled: false`.

   The classifier takes `autoSubmitEnabled` as an input. **In this phase every caller passes
   the constant `false`**, so every cause, including 1, 2, 3 and 6 on a Live, trusted, invited,
   task-owned session, classifies as `notice`. Without it those causes would classify as `auto`
   with `dueAt: null` and never be armed, because nothing arms the record until Phase 3. As a
   second guard, the projection draws any unarmed `auto` result as a notice row (step 5). In
   this phase `dueAt` is always null. Phase 3 replaces the constant with flag **and** setting,
   and adds arming.
5. **Daemon projection.**
   - In the daemon, compute the classifier from live state: the registry session, the queue
     row, the binding, `workflowRunIsOpen`, and the Foreman config and allowlist via
     `foremanMayActLive`.
   - Emit it as stall facts for a new `StallKind` `"workflow-unstarted"`, checked in
     `detectStall` **before** `unfinished-work` and not added to `IDLE_STALL_KINDS`.
   - Facts: `bindingId`, `workflowName`, `workflowVersion`, `cause`, `mode`, `dueAt`,
     `heldAt`, `refusal`.
   - The fingerprint is keyed on `episodeKey` and `cause`.
   - A notice row, or an `auto` result with no armed record, appears after
     `stallUnfinishedMinutes` and is drawn as a notice (**Submit now**, no countdown).
6. **`submitUnstartedWorkflow(sessionId, expected, origin)`.** Put it in the daemon, in the
   module that owns the queue row writes.
   - Recompute the classification and compare `bindingId`, `workflowVersionId`, `episodeKey`
     and `generation`.
   - In one transaction, compare-and-set the **record**, as the source plan section 5.2
     step 2 defines it.
     - The compare is the stored record's `episodeKey`, `generation` and `state` against
       what the recompute read; an absent record matches.
     - The set is `submitting`. The operator origin may move a record from absent, `armed`,
       `held` or `refused`; `submitting` and `submitted` lose.
     - This transition, not the generation consume, decides every race.
   - In the same transaction, settle the generation's completion decision with outcome
     `operator_submitted`:
     - **An unconsumed generation** (causes 3, 4, 5, unknown) is consumed with it.
     - **An already-consumed generation** (`retired` for causes 1 and 2, `held` for cause 6)
       stays consumed. Record a second completion decision for the same generation with
       `previousOutcome` set to the earlier outcome. Never rewrite the earlier entry.
   - Call `enqueueSubmit` with requestId `unstarted:<bindingId>:<episodeKey>:<generation>`.
   - Record `submitted` with the run id, or `refused` with the reason.
   - **Evidence acceptance check (open risk 3):** a run started this way must carry the
     session's registered workflow evidence exactly as a Foreman claim does. If
     `enqueueSubmit` does not pick it up, pass the registered locators into the submission
     the way the claim path does. Do not add a second evidence path.
7. **Routes.** Parse request bodies through `src/server/http-body.ts`.
   - `POST /api/sessions/:id/workflow-unstarted/submit` takes `{expected}` and calls the
     function with `origin: "operator"`.
   - `POST /api/sessions/:id/workflow-unstarted/accept-and-start` runs the existing
     accept-goal operation, then the same submit, as one request. On a refused submit it
     reports both results.
   - Both return the record.
8. **Inbox row (StuckCard).**
   - Copy names the workflow and cause in plain words, for example "Its diff holds only plan
     files" or "Your 'do not open a PR' instruction is holding it".
   - **Submit now** is shown for all causes except 4. Cause 4 shows **Accept intent and start
     workflow**, with a confirm line quoting the objective that will be frozen.
   - A refusal shows its reason, with a link to the intent card for `intent_proposal_open`.
   - Keep the existing per-stall Dismiss. The row is not a click-to-dismiss status notice,
     because it holds a control (AGENTS.md status-notice rule).
   - When the Foreman worker is not running, show "Foreman is not running; submit manually".
9. **Bind chip and dialog.** Extend `workflowCompletionStall` and
   `workflowCompletionStallReason` with the new causes, read from the same facts. The dialog
   notice gains the combined accept-and-start action beside **Accept objective as is**.
10. **Away alert.** Add copy for the new kind to the existing stall alert path
    (`AlertScope.stalls`). The episode fingerprint sends one alert per episode.
11. **Flag and docs.**
    - Register `foreman-workflow-auto-submit` at the `preview` stage, with label, description
      and keywords.
    - Gate the projection and both routes on it.
    - Update `docs/workflows.md` and `docs/foreman.md`.
    - Update `docs/feature-flags.md` if it lists flags.

## 6. Data, API and compatibility

- The column is nullable. Old databases open and gain it.
- The new ids are appended, never reordered.
- The routes return 404 or 409 with a reason when the flag is off or the expectation is
  stale.
- There is no change to `/api/workflow-bindings/:id/submit`.

## 7. Tests and verification

Run each file with `node --test --import ./test/setup-state.mjs --import tsx <file>`.

- New `test/workflow-unstarted.test.ts`:
  - a table over every conjunct, every cause, and every mode-forcing input;
  - a Live, trusted, invited, task-owned session with cause 1, 2, 3 or 6 classifies as
    `notice` when `autoSubmitEnabled` is false;
  - an `instrumented: false, stateConfirmed: true` unconsumed generation maps to
    `unknown_skip`, not `stale_signal`.
- New `test/workflow-unstarted-http.test.ts` (pattern: `test/ship-recovery-http.test.ts`):
  - the record compare-and-set's winner and loser, on an unconsumed generation and on an
    already-retired one (cause 1);
  - **Submit now** on a retired generation succeeds, keeps the `retired` entry, and adds an
    `operator_submitted` decision with `previousOutcome: "retired"`;
  - no operator path ever records `auto_submitted`;
  - an idempotent replay;
  - each refusal (`run_active`, `intent_proposal_open`, inactive binding, version changed);
  - accept-and-start freezes the accepted objective;
  - the evidence acceptance check.
- `test/stall.test.ts` and `test/stalled-section.test.ts`: the new kind precedes
  `unfinished-work`, is not an idle stall, and keeps a stable fingerprint.
- `test/workflow-completion-stall.test.ts`: the chip text for each cause.
- A migration test: an existing database gains the column.
- `test/prompted-wrapup-worker-e2e.test.ts`: an artifact-only bound ship retire records
  `bindingPending`.
- New Playwright spec `e2e/specs/workflow-unstarted-inbox.spec.ts`. Read `e2e/README.md`
  first. Use fake agents only, and select by role and label, never by test id. Cases:
  - with Foreman Live and the repository trusted, so notice mode cannot come from a dry-run
    fixture, a bound artifact-only completion shows the Stuck row naming the workflow and cause;
    **Submit now** starts a run and the row clears;
  - cause 4 shows **Accept intent and start workflow**, and the run's Intent tab shows the
    accepted objective;
  - the bind chip shows the same cause.
- Then run `npm run typecheck`, `npm run lint`, `npm run konsistent`, `npm run build`, and
  `npm run test:e2e -- e2e/specs/workflow-unstarted-inbox.spec.ts`.

## 8. Merge and exit criteria

- With the flag on, every cause 1-6 fixture shows exactly one Stuck row and chip state, and
  one click starts exactly one run.
- With the flag off, behaviour matches Phase 1.
- CI is green. Evidence screenshots are attached to the pull request, not committed.

## 9. Downstream handoff

Phase 3 may rely on:
- the record schema and its states;
- `submitUnstartedWorkflow` and its requestId format;
- the classifier signature;
- the stall kind, facts and fingerprint;
- the StuckCard row structure.

Phase 3 adds the `foreman` origin, `dueAt` and `armed`/`held` writes. It replaces the
constant `autoSubmitEnabled: false` with flag **and** setting. It must not change cause
names, the outcome ids or the requestId format.

## 10. Cross-phase audit

- Checked against Phase 1. It consumes `automaticBinding` only for legacy `human_ended`
  rows. The `stale_signal` cause applies only after Phase 1's narrowed skip.
- The Hold route and the setting moved to Phase 3. The source plan's phase list placed them
  with the routes, but neither has meaning without auto-submit.
