# Phase 7. Screens

Builds section 9 of [the plan](plan.md), without the parts phases 8 and 9 own. [All phases and the contracts they share](phased-plan.md).

## 1. Outcome

With the flag on you can make, edit, pick and follow V2 workflows in the dashboard, next to your V1 ones and clearly labeled. With it off, nothing looks different unless something already uses V2.

## 2. Before you start

**Needs:** phase 3. Phases 4, 5 and 6 can be built at the same time.

**Nothing to settle first.**

## 3. Scope

**In:** labels and a filter in the Library, the builder, every workflow picker, the Runs list, the full V2 run page, the session and Board views of a V2 run, and the engine in the `workflow_library` tool.

**Out:** Export and Import (9), Copy to V2, the default switch and V2 next to V1 (8). The Commands and steps sections of the run page come from phases 4 and 5, each in its own file.

## 4. What the code looks like today

- The rule for which workflows a picker offers is written out six times: `DispatchModal.tsx`, `TaskSettingsPanel.tsx`, `ScheduleEditor.tsx`, `BacklogBulkEditModal.tsx`, `WorkflowBindingDialog.tsx` and `EnsembleDispatch.tsx`.
- Most pickers are native, so an option can only hold text.
- Everything in `pipeline-bits.tsx` takes plain props. `RunPipeline` doesn't fetch, but expects a V1 version and V1's words for a result.
- The Runs list joins stored rows with live ones, and drops a stored row that isn't live. So finished V2 runs must be in the Registry, which phase 2 does.
- `src/web/workflows/WorkflowRuns.tsx` already picks the page by run id, and `WorkflowLadder` and `WorkflowRunCard` already show a V2 run's label and link.

## 5. Steps

1. **Send V2 workflows to the dashboard.** The Registry stops leaving them out. V1 and V2 labels appear once the flag is on or you have a V2 workflow of your own.
2. **One picker rule** (`src/web/workflows/pickable.ts`), used by all six pickers. It offers V2 workflows by `workflowDisplayName` while the flag is on and `doors.ts` says that kind of task can use them. With the flag off, a V2 workflow shows only where it is already chosen. Phase 6 does the server's copy.
3. **Library.** Label, a filter (All, V1, V2), and **New workflow** asks which engine while the flag is on. With the flag off, V2 workflows you made stay listed.
4. **Builder.** The same Pipeline and Graph views. For a V2 workflow, `WorkflowProperties.tsx` and the member editors leave out Final gate with After findings and Missing PR, Evidence preflight, Repair resumption, and Allow skipping a member after an error. A Command slot set to Block shows a line if it is Local Inspector or CodeRabbit, which V2 never blocks on.
5. **Bind dialog.** For a V2 workflow: start, delivery, rounds, and **Submit now**. None of V1's evidence or objective steps.
6. **Runs list.** Both engines in one list, with the label and the same filter.
7. **Run page.** Phase 2 set it up as a list of sections. Add the rest:
   - the stages, drawn with `pipeline-bits.tsx`, with each judge's result, its limit, and whether it is on;
   - a round picker with that round's diff, all findings, the evidence with its images (phase 2's files route), the messages, the notes and the timeline;
   - **Give more rounds** (1 to 40, with a note), **Switch a judge off**, **Critical feedback** with `PersonaDirectiveEditor`, **Review again**, and **Download run**, which saves the run's details as JSON.

   Buttons are drawn from `actions` only, so one never shows when it can't work.
8. **Session and Board.** The ladder, the workflow tab and the Board peek draw V2's stages from the same details, with V2's words.
9. **`workflow_library`.** Lists and reads show the engine. Creating and editing accept it, and a V1-only setting on a V2 draft is refused in one sentence that names it.
10. **Docs:** `docs/ui.md`, `docs/library-and-line.md` and `docs/workflows-v2.md`.

## 6. Data

No schema change and no new run routes. The page uses the run's details, files and action routes from phases 2 to 5.

## 7. Tests and checks

- `test/workflow-pickable.test.ts`: flag on and off, archived, unpublished, and a chosen V2 workflow with the flag off.
- `test/workflow-v2-run-page.test.tsx`: the page in every state, with the longest and the emptiest details.
- The three `mcp-workflow-library-*.test.ts` files get the engine cases.
- Browser specs, each with the flag on and off:
  - `workflows-v2-library.spec.ts`: make, edit, filter and publish, and the settings that must be missing.
  - `workflows-v2-pickers.spec.ts`: all six pickers and the Bind dialog.
  - `workflows-v2-run-page.spec.ts`: every button, the round picker, following a run live, and the same run on the session card, the Board and in the counts.
- A new modal calls `expectContentClearsBorder`. `runs-workflows-unchanged.spec.ts` and the workflow accessibility spec stay green.
- Check the run page, the Library and the builder by eye in light and dark, and at a narrow width.
- Then typecheck, lint, konsistent, build and smoke.

## 8. Done when

- You can make a V2 workflow, bind it, and follow it to the end without the API.
- Every row of the plan's section 9 that isn't phase 8's or 9's has a browser spec with the flag on and off.
- V1's Runs spec passes unedited.

## 9. What later phases rely on

`pickable.ts`, the labels and filter, the Library's row of buttons (8 adds Copy to V2, 9 adds Export and Import), and the run page's sections.

## 10. Audit

- The plan called the session card and Board unchanged. They load V1's details for any run, so phase 2 gives a V2 run a label and link there, and this phase draws its stages.
- "Give more rounds" takes any number up to 40 here. The inbox card can only offer fixed amounts.
