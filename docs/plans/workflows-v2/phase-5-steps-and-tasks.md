# Phase 5. Steps, pull requests and tasks

Builds sections 3.8 and 3.9 of [the plan](plan.md), and the parts of 3.2 and 10.3 that tasks need. [All phases and the contracts they share](phased-plan.md).

## 1. Outcome

A task can use a V2 workflow. It is bound when the task starts, told how to submit, reviewed, and asked for its pull request. The run finishes when that pull request is open, in every repository the task changed.

## 2. Before you start

**Needs:** phase 3. Phases 4 and 7 can be built at the same time.

**Nothing to settle first.** Everything this phase calls exists today.

## 3. Scope

**In:** the three kinds of step, a **Gather evidence** step, **Skip this step**, the `no_pull_request` card, binding at dispatch, the launch text, pull request writing, and how a run ends.

**Out:** local plans, ensembles, moving a session to a terminal and putting it to sleep (6), the V2 screens (7), and the built-in workflows (8).

## 4. What the code looks like today

- V1 binds a dispatched task in `bindDispatchedTaskWorkflow`, always as automatic, even when the workflow says Manual. It logs a failure and tries again on the next event. It also refuses to launch while Foreman is off, which V2 doesn't need.
- `renderSessionAction` is built for V1's runs and one repository per message. For a pull request step it adds the writing policy, the CI follow-up and the stacked-branch instruction.
- `requiredSkillCommand` fails when skills are off or the session is older than the skill. V1 then stops.
- `queryPr` returns an open pull request, else a merged one, else a closed one. So an old one on a reused branch can match. With an `episode` it only looks at a time window. It answers `"error"` when `gh` is missing or GitHub can't be reached. Its types aren't exported.
- The pull request skill calls `get_pull_request_writing`, and reports a blocker if that is refused. The reply's schema is strict, so a session that is already running would reject a new field.
- The built-in Pull Request step says it is about one repository, and mentions "this run's final gate".

## 5. Steps

1. **Bind at dispatch** (`bindings.ts`). Listen to `task_upsert`, `session_upsert`, `session_remove`, `session_transfers` and, at start-up, `onSessionsObserved`. One automatic binding per task, for all its repositories. If it fails, try again on the next event. When a run's first round starts, call `afterWorkSkills.prompt`, as V1 does.
2. **Allow tasks.** `launchBlock` now accepts them, in Dispatch, the backlog, `create_task`, recurring missions and task sources. It still refuses an unpublished or archived workflow, and Live delivery that isn't allowed for the repository, as V1 does. A task that already names a V2 workflow launches even when the flag is off. Local plans and ensembles keep refusing until phase 6.
3. **Launch text** (`instructions.ts`). What each judge looks for, how to attach evidence, call `submit_work` and end the turn, and don't open the pull request until asked. Write a row of kind `instructions` when the task is bound, so the reminder doesn't repeat it. Make each of today's texts ask the router which one applies: `workflowEvidenceContractAppendix`, `planWorkflowEvidenceAppendix`, `documentTaskAppendix`, `SHIP_COMPLETION_HANDOFF`, `executionAuthorizationContract` and `resumeContext`. Launch (`dispatcher.ts`, `mission-mcp.ts`) and the check on a running session (`tasks.ts`) ask for `submit_work` instead of V1's tool for a V2 task, whatever the flag says. The `html-plans` and `phased-plan` skills name both tools and say to use the one the launch text names.
4. **Send a step** (`members/step.ts`). V2 has its own short text around the step's own words, and a pull request step keeps the three instructions named above. One message covers every changed repository, with its slot, branch and base. If the required skill can't be used, send the words without it and add a note. With preview delivery the text is on the run page.
5. **Know when it is done.**

   | Kind | Done when |
   |---|---|
   | The session's turn finishes | A turn began after the message and has ended, or the session submitted |
   | A new commit | A changed repository's head is newer than the message |
   | The pull request is open | The turn has ended, and every changed repository has one |

   A pull request step is sent even if one is already open, because the last repairs may not be pushed yet. When the session goes quiet without finishing the step, it gets a reminder, at most twice. Then the step is skipped with a note. Where quiet can't be seen, the step ends when its commit or a new pull request is there, when the session submits, or with **Skip this step**. If more judges follow, V2 takes a new copy in the same round, and they get what the session attached during the step.
6. **Find the pull request** (`pull-requests.ts`). Use the branch the checkout is on now. An open one counts. A merged one counts if it was merged after this run started, or its head is the checkout's. A closed one doesn't count. A checkout without a GitHub repository is skipped at once with a note, because `queryPr` answers `"error"` for it every time. On any other `"error"`, ask `gitHubQuota.pause` first: if GitHub has paused this computer's requests, wait for the time it gives without using up a try. Otherwise use phase 3's retry list, then finish with the note "pull request not confirmed". If no repository has anything to publish, skip the step. If one was opened outside the session, read it with `fetchPr` and adopt it with `adoptVerifiedPr` so Inspector reviews it, and carry on if that fails.
7. **Pull request writing** (V2's `WorkflowPullRequestPort`, in place of phase 2's stand-in). Never refuse a session V2 owns, whatever its run is doing. Put the judges' results, open findings and skipped judges in the existing `publicationRequirements` field, and the evidence in `evidence`.
8. **Finish.** The run finishes when the pull request is open, or with its last stage if there is none or more follow. Foreman's `completedWorkflowPrFor`, which since December 29 keeps it from judging later work on V1, also accepts a finished V2 run, for every repository it covers. Note commits that came after the last copy, commits that weren't pushed and files left uncommitted. If the task's last open pull request is merged during the run, before the judges have passed the work, finish as Not reviewed and say why. One that was merged before the run started doesn't count.
9. **`no_pull_request`.** The run finishes, and the card stays until you answer or a pull request appears. **Ask the session again** sends the step once more and doesn't reopen the run.
10. **Tasks.** A task isn't completed while its run is open, and ending a task stops its run. Both already follow from the run list and phase 2, so test them here with real tasks.
11. **Built-in steps.** Add `actions/gather-evidence.md`, which ends with the session's turn and is offered only for V2 workflows. Reword `actions/pull-request.md` for one or more repositories and without the final gate, so it suits both engines. Published V1 workflows keep their own copy of the text.
12. **Open the door.** Publishing accepts steps.
13. **Run page:** the step, its reminders, **Skip this step** (the `skip-step` route), and pull requests with their state.
14. **Docs:** `docs/workflows-v2.md`, `docs/dispatch-and-backlog.md` and `docs/inspector-and-shipping.md`.

## 6. Data

No schema change. Uses `prs_json` on runs, `task_id` on bindings, and the message kinds `instructions`, `step` and `step_reminder`. `Task.workflowId` stays one string.

## 7. Tests and checks

- `test/workflow-v2-dispatch.test.ts`: binding on each event, a failed bind that works on the next one, a launch with Foreman off, with the flag off, and with Live delivery not allowed.
- `test/workflow-v2-steps.test.ts`: every row of both tables here and in the plan's section 3.8, a missing skill, preview delivery, a session whose quiet can't be seen, and a second copy in the same round with evidence gathered in the step.
- `test/workflow-v2-pull-requests.test.ts`: open, merged, closed, an old one on the same branch, renamed branch, GitHub down, no GitHub repository, GitHub's limit used up, nothing to publish, two repositories with only one open, an early merge, **Review again** after a merge, a later turn after the run finished, and pull request writing in every run state.
- `test/workflow-v2-launch-text.test.ts`: a V2 task's prompt never names `submit_workflow_evidence`, and a V1 task's prompt is unchanged.
- The shared port tests now cover launch checks on both engines.
- Add this phase's causes to the replay file, and pull request steps to the random test.
- Browser spec `workflows-v2-task.spec.ts`: a task goes from dispatch to an open pull request for one repository and for two, and the `no_pull_request` card.
- Then typecheck, lint, konsistent, build and smoke.

## 8. Done when

- That browser spec passes.
- A real task here goes from dispatch to an open pull request on V2 without a click.
- Every row in the plan's section 3.8 has a test.
- V1's dispatch, launch text and pull request tests pass unedited, except where the built-in step's wording is quoted.

## 9. What later phases rely on

Binding at dispatch, `launchBlock`, the router-aware launch text, `pull-requests.ts`, and how a run ends. Phase 6 opens the last closed doors on top of these.

## 10. Audit

- The plan said a step ends when the pull request is open. With one already open, that would have skipped pushing the last repairs, so the step is sent anyway and its turn must end first.
- V1 ignores Manual for dispatched tasks. V2 does the same, and Manual applies to sessions you bind by hand.
- Phase 4 works beside this one and shares only `members/`, the run page and the replay file.
