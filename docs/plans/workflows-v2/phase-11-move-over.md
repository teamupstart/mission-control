# Phase 11. Move everyone over

Builds step 2 of section 15 of [the plan](plan.md). [All phases and the contracts they share](phased-plan.md).

## 1. Outcome

Every V1 workflow has a V2 copy, everything that named a V1 workflow names the copy, and no new V1 run starts. Runs already going finish on V1, and V1's pages stay readable.

## 2. Before you start

**Needs:** phase 10 in a release, and your go-ahead. This task waits in the backlog until you start it.

**First, check this file** against the code, as in phase 10. Look above all for new places that store a workflow id.

## 3. Scope

**In:** copying, moving stored ids, closing V1's front doors, removing the V2 flag and the default switch, and a report of what moved.

**Out:** deleting anything (12), and moving a V1 run that is going onto V2.

## 4. What the code looks like today

- Phase 8's Copy to V2 already makes the copy, sets `copied_from` and lists what it left out.
- A workflow id is stored in: the default for each kind of task, recurring missions, tasks that haven't started, ensembles (a version id), Claude Code dispatch's slugs and drafts, and bindings.
- V1 runs start through `launchBlock` and `bind`, and in a session that is already bound, through a submission or Foreman's claim.
- With V1 closed, an off flag or switch would leave tasks without any workflow that can start.

## 5. Steps

1. **Copy at the first start after the update** (`src/server/workflow-engines/move-over.ts`). Every V1 workflow you made, archived ones as archived copies. If you already copied one, use the newest copy. Each workflow is its own transaction, so one failure doesn't stop the others and is tried again at the next start.
2. **Move the stored ids** in the places above to the copy, or to the V2 built-in. A session bound to V1 that hasn't had a run yet is bound to the copy, and gets its instructions with the first reminder. One whose run is over is left alone. Round limits you set on V1's built-ins are copied to V2's, except where V2's has one.
3. **Close V1's doors.** Launching or binding an old id, for example from a script, uses its copy, or says that copying it failed. Submitting to V1 without an open run answers "This workflow moved to V2" with a link. Foreman's claim there hears `manual_trigger`, so you get one Ship it? card, or `already_claimed` if a finished run has its pull request. Restoring an older settings backup runs the same move. Making or copying a V1 workflow is gone from the Library.
4. **Remove the flag and the switch.** Delete `workflows-v2`, add its id to `RETIRED_FEATURE_FLAG_IDS`, and drop `useV2ByDefault`. There is no V1 left to go back to, so an off that someone set earlier no longer counts. The release notes say so.
5. **Keep V1 readable.** V1 workflows are listed as read only with a link to their copy, and V1's run pages work as before.
6. **Report.** Settings > Workflows lists what was copied, what moved, which settings were left out, and anything that failed. It also shows how many V1 runs are still kept and the date the last one expires. That date tells you when phase 12 can start.
7. **Docs:** `docs/workflows.md` becomes the page for old runs, and `docs/workflows-v2.md` the main one.

## 6. Data

No schema change. V1's rows aren't touched. The report is stored with the settings. Going back to the release before this one works, unless another change to the database came with it: that release knows V2, and what already uses V2 keeps working there.

## 7. Tests and checks

- `test/workflow-move-over.test.ts` on a database with every place that stores an id, archived workflows, an existing copy, a failing copy, and open V1 runs. Running it twice changes nothing. An install that had the flag or the switch off gets V2 too. Each closed door, a session whose V1 run is over, and an older backup.
- A V1 run that was open before the update finishes on V1.
- Browser spec `workflows-v2-move-over.spec.ts`: the report, a mission that now uses the copy, and an old V1 run that still opens.
- Then typecheck, lint, konsistent, build and smoke.

## 8. Done when

- No stored setting, mission, unstarted task or ensemble names a V1 workflow, or the report says which one does and why.
- No V1 run can start, and the open ones finish.
- A copy of this machine's database moves over, and its report shows nothing that failed.

## 9. What later phases rely on

Phase 12 deletes V1 once the report shows no open V1 run and none still kept.

## 10. Audit

- The plan listed copying and "stop starting V1 runs" as two steps. They are one phase, because ids that point to V1 can't launch once its door is closed.
