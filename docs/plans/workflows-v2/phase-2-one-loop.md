# Phase 2. One loop, end to end

Builds the core of [the plan](plan.md): sections 3.1 to 3.3, 3.5 to 3.7 and 3.9. [All phases and the contracts they share](phased-plan.md).

## 1. Outcome

With the `workflows-v2` flag on, you can create a V2 workflow made of judges through the API and bind it to a running session. The session calls `submit_work`, judges review a copy, their findings go back as one message, and the next submission is reviewed. The run ends as passed, or asks you on one of two inbox cards.

This is the smallest slice that proves the design. Everything later adds to it.

## 2. Before you start

**Needs:** phase 1.

**Settle two questions first.** The design changes if the answer is no.

| Question | How | If no |
|---|---|---|
| Is a copy fast enough? | Time `captureWorktreeTree` with `objectStorage: "repository"` here, with 0 and with 200 changed files. Aim for under 5 seconds | Copy only changed files on top of the last commit |
| Can a Claude judge open files in a session's checkout, and in a second repository? | One real call each. Checkouts are under `~/.mission-control`, which `INSPECTOR_DENY_PATHS` blocks, so V2 needs its own list. A second folder needs a small change to `LlmToolGrant` and Claude's runners | It opens files in the task's main repository only, or not at all, and the run says so |

## 3. Scope

**In:** the flag, the closed lists, seven tables, `decide`, the engine, `submit_work`, copies, evidence, judges, findings, limits, two cards, Review again, V2's side of the port, a small run page, and the lint rule that keeps the engines apart.

| Not in this phase | Until then | Phase |
|---|---|---:|
| Submitting for a quiet session, reminders | Only the session or you can submit, and the page says so | 3 |
| Skipping a judge that can't run, and its card | It is tried again every 10 minutes, and the page says so. Nothing passes unreviewed | 3 |
| Going on when a copy can't be taken | It is tried again every 10 seconds, and the page says so | 3 |
| Sending a message again when it may not have arrived | The page shows the message and says so. The next submission works as usual | 3 |
| Commands, steps, pull requests, tasks given a V2 workflow | Publish or launch refuses in one sentence | 4, 5 |
| Continue in terminal and sleep for a V2 session | Refused in one sentence | 6 |
| V2 workflows in the dashboard's lists | They exist through the API only | 7 |

## 4. What the code looks like today

- V1's judge call, prompt and evidence store are tied to V1's rows, so V2 writes its own. The pieces listed in the steps below don't need V1's rows.
- Some useful helpers sit inside big V1 files. Move each to its own file first, unchanged, and let both engines import it: `resolveWorkflowNodeExecution` and `resolvePersonaExecution` (`personas.ts`), `boundedWorkflowTranscript` and `readWorkflowIntentSnapshot` (`context.ts`), `inspectCheckoutImage` and `writeImmutableCopy` (`images.ts`).
- `captureWorktreeTree` deletes its Git objects when it returns, unless it is called with `objectStorage: "repository"`.
- Who typed a message is remembered in memory only (`injections.ts`), so after a restart one of ours could become the task's request.
- `WorkflowLadder` and `WorkflowRunCard` load V1's run details for any run they are given.

## 5. Steps

1. **Flag.** Add `workflows-v2` to `src/shared/feature-flag-registry.ts` with `optIn: true`, its row in `docs/feature-flags.md`, and off and on tests. `npm run copilot-knowledge` is almost at its size limit, so shorten something else in the digest.
2. **Shared types** in `src/shared/workflow-v2/`: `lists.ts`, `details.ts`, `requests.ts`, `cards.ts`, `summary.ts`, `label.ts`, `doors.ts`, and `walk.ts`, a pure function that reads a workflow's graph and says what is due, done and failed. The run page uses `walk.ts` too. Waiting times go in `times.ts` in the server folder.
3. **Tables** (section 6), and V2's rows in the two views.
4. **Definitions.** `CreateWorkflowSchema` accepts `engine`. Creating a V2 workflow needs the flag. Publishing one refuses Commands and steps. The Registry leaves V2 workflows out of the dashboard's lists, but publishes V2 runs and bindings.
5. **`decide.ts`,** pure: stored facts and the time in, a list of actions out. When a stage has all its results, it checks in this order: nothing failed, so go on; a judge objected again after its limit, so switch it off or open `judge_limit`; only switched-off judges objected, so go on; no repair rounds left, so open `rounds_used_up`; otherwise send the findings. Each member's limit, what happens at it, and whether it may open a card come from the run's `members_json`. One that may not (Local Inspector) is switched off instead when no rounds are left. `decide` covers every `MemberOutcome` now, and also a new copy after a step and pull requests merged early, all with fake members, so phases 4 and 5 don't edit it.
6. **`engine.ts`.** Handles events one at a time per run, plus a five-second sweep. Each action is written to the database before it is carried out. It listens for the same Registry events as V1's `start()`. After a restart, a judge that was running is asked again and a message that was being sent becomes "unsure".
7. **Copies** (`copy.ts`). One per repository, made into a commit with `commit-tree` and kept under a ref even when nothing changed. The base is `mergeBaseWithSource`. For a stacked task it is `resolveStackDiffBase`, which asks GitHub and can throw: then use the last known parent branch, then `main`, with a note. Without any base, the whole copy counts as new, with a note. `materializeSnapshotDiff` gives the diff and the complete file list.
8. **`submit_work`.** The tool in `src/mcp/`, and `POST /mcp/submit-work`. With the flag on, or when its task names a V2 workflow, a session gets it already approved at launch, next to `withOperatorInputTools`. Leave it out of Copilot's tools.

   | When it is called | What happens |
   |---|---|
   | Automatic start, no run yet, or the run is Working | A round starts |
   | Manual start, first submission | It is kept until you start the review |
   | Judging or Asking | The evidence joins the next round |
   | Step | The evidence joins this round, for the judges after the step |
   | The last run is over | The evidence is kept for **Review again** |
   | No V2 workflow here | The reply names the right tool, if there is one |

   If findings are waiting to be typed, the reply carries them instead.
9. **Evidence** (`evidence.ts`). Copied into V2's own folder when attached. `inspectCheckoutTextArtifact` does the safety checks, and `approvedPath` keeps secrets out. Two differences from V1: files don't have to be ignored by Git, and long text is shortened. The helper needs an option for that, because it refuses anything over 64 KB. `writeImmutableCopy` is for images only. Add the folder to `storage-health.ts`.
10. **Judges** (`members/judge.ts`, `prompt.ts`). The prompt follows the plan's section 3.5. The call is `runStructured` through the shared `reviewScheduler`. The runner's `run` inside it takes the stop signal, a `role`, a `callId`, and a `spendContext` with the task, conversation, workflow, run, round and judge. `setSpendVerdict` then records the verdict by `callId`, so V2's judges show in the cost dashboard. V2's own verdict schema accepts V1's JSON, and a fail without listed changes uses its summary. `skipPassedJudges` is the **Judge passes** setting. A judge that was skipped, or is set to Recheck after repairs, is always due again.
11. **Findings** (`messages.ts`). Wait for `settledIdle` and nothing open with you, then `reserveInjection`, type, and `confirmReservedInjection`. Refused means try again. Give V2 its own `DeliveryLedger` in `registerDeliveryLedgers` (`delivery-ledgers.ts`), and a check of its message table next to `claimReviewDeliveryEcho` in the Registry, so none of its messages ever becomes the request, even after a restart. With preview delivery nothing is typed, and the run page shows the text to copy. A message that would be too long is shortened, and `get_workflow_run` returns the full text for a V2 run.
12. **Cards** (`cards.ts`). One `input` review with one decision whose id is `workflow-v2`, saved together with the run's state. `isWorkflowRunCard` goes everywhere `isWorkflowAuthoringCard` is asked today, except `async-input.ts`. It also keeps the card out of Foreman's questions, the text typed into the session, the inbox's Dismiss, the session's own quiet check, and the request that judges read. Only you can answer, which `resolve-review.ts` enforces. "More rounds" is two choices, 5 or 15, and a note you add goes with the next findings.
13. **The port** (`port.ts`), all of it. What isn't built yet answers in one sentence, except `pullRequests`, which answers as for a session without a workflow. `bind` refuses a session V1 owns. V2 owns a session from binding until a run finishes, and during any later run (the plan's section 6). In that time Foreman stops before its model check in `decidePromptedWrapup`, and skips only the wrap-up in `decideQueueTick`, which also sends the messages you queued. An older Foreman that still claims hears `already_claimed` with the run's id, or the binding's before the first round, and its turn is used up with `consumePromptedGeneration`. A task that names a V2 workflow nobody bound hears `manual_trigger`, or `no_binding` if you unbound it on purpose. `mergeGate` says pending from the moment an automatic binding exists, and spent after a stopped run. CodeRabbit follow-ups and stacking prompts already wait for any open run in the Registry's list.
14. **Routes** (`routes.ts` in the V2 folder): the tool's route, run details, files, `start`, and the run actions `submit`, `stop`, `rounds`, `members` and `feedback` from the plan's section 11. Phase 7 draws the buttons for the last three. Add the file to the three lists that check route files (`request-collection-bounds`, `route-surface-inventory`, `telemetry-primary-actions`).
15. **Summary.** Working and Step are reported as `waiting_for_action`, Judging as `running`, Asking as `blocked` with `attention`, Finished as `completed`, Stopped as `cancelled`. A new optional `label` carries V2's own words, and the session chip prints it. `workflowInboxRows` skips V2, because the card is already in the inbox.
16. **Run page** (`src/web/workflows-v2/RunPage.tsx`): the state in one sentence, stages with results, findings, Submit now, Stop and Review again. It is a list of sections, one file each, so later phases add theirs without editing it. `WorkflowRuns.tsx` picks the page by the run id. `WorkflowLadder` and `WorkflowRunCard` show the label and a link for a V2 run instead of loading V1's details.
17. **`library.ts` and the lint rule** `repository/workflow-engine-boundary`: in `src/server/`, V2 imports V1's folder only through `library.ts`, and V1 never imports V2.
18. **Clean up on a timer:** copies and evidence with raw evidence retention, runs with run history.
19. **Docs:** `docs/workflows-v2.md`, and the guides it touches.

## 6. Data

Every table also has an id and times. Columns for later phases are created now.

| Table | Columns |
|---|---|
| `workflow2_bindings` | `workflow_version_id, task_id, note_key, session_id, session_agent, session_name, session_cwd, trigger_mode, delivery_mode, max_repair_rounds, judge_limit_rounds, judge_limit_then, state, pending_submission_json, reminded_at, turn_failure, turn_failure_at, continue_tries, next_at, session_left_at` |
| `workflow2_runs` | `binding_id, workflow_version_id, state, result, round, extra_rounds, members_json, accepted_at, card_review_id, card_kind, wait_kind, next_at, outage_json, prs_json, notes_json, ended_reason` |
| `workflow2_rounds` | `run_id, round, started_by, summary, request_text, request_version, messages_json, copies_json, outcome` |
| `workflow2_results` | `run_id, round, node_id, kind, state, outcome, note, summary, findings_json, tries, next_at, first_failed_at, error, runner, model, output_ref, exit_code, process_json, parts_json, reused_round` |
| `workflow2_evidence` | `binding_id, run_id, round, item_key, kind, caption, repo_slot, path, sha256, bytes, mime, exit_code, replaced_by, dropped_reason` |
| `workflow2_messages` | `binding_id, run_id, round, node_id, kind, text, session_id, state, fingerprint, tries, next_at, anchor_json` |
| `workflow2_events` | `binding_id, run_id, kind, text, data_json` |

- Unique indexes: one open run per binding, one active binding per task, and one per conversation.
- One binding covers every repository of its task, so the two views return an empty `repo_root` for V2.
- `copies_json` is a list, because a step can lead to a second copy in the same round.
- With the flag off, creating a V2 workflow and binding one by hand are refused. Existing bindings and runs carry on.

## 7. Tests and checks

- `test/workflow-v2-lists.test.ts` holds the closed lists. `test/workflow-v2-decide.test.ts` covers every state, limit and card with fake members.
- `test/workflow-v2-engine.test.ts`: a loop with a fake judge, the cost of each call, a restart at each write, submitting in every state of the table in step 8, and a stacked task whose parent branch can't be read. Also: merging `main`, amending and editing during a round change nothing judges get, **Judge passes** on and off, a changed request that counts from the next round, preview delivery, and none of V2's messages becoming the request after a restart.
- `test/workflow-v2-evidence.test.ts`: every limit, a secret file, a deleted file, a replaced item. None of them refuses the submission.
- `test/workflow-v2-upgrade.test.ts`: a database from before this phase, with V1 runs, gets the tables and both views.
- The shared port tests from phase 1 now run on V2 as well, except launching (phase 5) and moving (6).
- Browser specs: `workflows-v2-loop.spec.ts` (fail, repair, pass), `workflows-v2-cards.spec.ts` (every choice on both cards), and the flag off. `runs-workflows-unchanged.spec.ts` stays green. The fake Claude learns to call `submit_work`.
- Then typecheck, lint, konsistent, build and smoke.

## 8. Done when

- A real session goes through fail, repair and pass here with the flag on, and you can follow it on the run page.
- Both cards work with every choice, and survive a restart and the end of the session.
- V1's tests and its Runs spec pass unchanged.
- The answers to the two questions in section 2 are in the pull request.

## 9. What later phases rely on

The lists, `StageMember`, `decide`, run details, all tables and columns, `messages.ts`, `cards.ts`, `library.ts`, the `label` field, and the rule that every action is written before it is carried out. Phases 3 to 9 add files and rules next to these.

## 10. Audit

- Binding a running session by hand works even when it has a task, because every browser fixture starts from one. Giving a task a V2 workflow waits for phase 5.
- When a task ends, its run stops. When only the session goes away, the run and its card stay as they are until you act: moving to the task's next session and the 24-hour limit are phase 3. Keeping a task open during a run is phase 5.
