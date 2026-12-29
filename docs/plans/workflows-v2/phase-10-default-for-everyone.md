# Phase 10. Default for everyone

Builds the first step of section 15 of [the plan](plan.md). [All phases and the contracts they share](phased-plan.md).

## 1. Outcome

V2 is on without anyone turning on a preview, and every kind of task that uses Mission Control's own default uses V2. Both can still be turned off.

## 2. Before you start

**Needs:** phases 8 and 9, and your go-ahead. This task waits in the backlog until you start it.

**First, check this file.** It was written on December 29, 2026. Read it against the code, and correct it in the same pull request where it no longer fits.

**Then look at the numbers.** Put V2 next to V1 (Settings > Workflows) for the last weeks in the pull request. If V2 needed you more often than V1, or judges were skipped more often, stop and ask in the inbox before going on.

## 3. Scope

**In:** the flag's stage, the switch's default, the tours, and the docs.

**Out:** copying V1 workflows or changing anything you chose yourself (11), and removing anything (12).

## 4. What the code looks like today

- A flag goes through [three releases](../../feature-flags.md#three-pull-requests-per-flag): preview, on by default, gone. An explicit off stays off.
- Phase 8 stores the switch only when someone changes it, so its default can change here.
- Two tours show V1. The Library tour picks a finished run of No-Mistakes Review by id (`tour/tours/library.ts`, `App.tsx`). The Workflows tour (`tour/tours/workflows.ts`) walks through V1's run page, binding chip and Bind dialog on a made-up run (`tour-demo-run.ts`).

## 5. Steps

1. Change the `workflows-v2` flag to `default-on`, without `optIn`.
2. Make the switch on by default. A stored off stays off. Kinds you set yourself, recurring missions and queued tasks don't move.
3. **New workflow** starts with V2 selected.
4. Both tours, and the made-up run, use V2.
5. Update the flag table, `docs/workflows.md`, `docs/workflows-v2.md` and the getting started pages. Say how to go back: turn the switch off, or the flag.

## 6. Data

No schema change.

## 7. Tests and checks

- The flag and switch tests with nothing stored, with an explicit off for each, and with older settings.
- A new home, and one from before this change, each file a task of every kind and get V2.
- The tours' browser specs, and `workflows-v2-defaults.spec.ts` without turning the flag on first.
- Then typecheck, lint, konsistent, build and smoke.

## 8. Done when

- A new install uses V2 for every kind of task.
- Turning the switch off sends new tasks back to V1, and nothing that is running changes.

## 9. What later phases rely on

A release with V2 on by default. The flag rules need it before phase 11 can remove the flag.

## 10. Audit

- This is a small phase of its own because it must be in a release before the next two, so that problems show while there is still a way back.
