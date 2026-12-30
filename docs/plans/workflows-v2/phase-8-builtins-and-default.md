# Phase 8. Built-ins and the default switch

Builds section 12 of [the plan](plan.md). [All phases and the contracts they share](phased-plan.md).

## 1. Outcome

All six built-in workflows exist in V2, any V1 workflow can be copied to V2, and one switch moves your tasks over. Settings shows how V2 is doing next to V1. After this phase V2 is ready for daily use.

## 2. Before you start

**Needs:** phases 4, 6 and 7.

**Compare verdicts first.** Do the built-in Personas judge as well with V2's prompt? Take 30 V1 reviews that are still kept on this machine, judge them again with V2's prompt, and compare each judge's verdict with the one it gave. That is a few hundred model calls, so ask in the inbox before you start. Read the database without writing to it, and commit none of the data. Where the two disagree, read why. If V2 passes work that V1 rightly failed, change the rules in V2's prompt, not the Personas. Put the counts in the pull request.

## 3. Scope

**In:** the six built-ins, the test that keeps them level with V1's, Copy to V2, the default switch, V2 next to V1, and the What's new question.

**Out:** changing any Persona, changing V1's built-ins, and making V2 the default for everyone (10).

## 4. What the code looks like today

- V1's built-ins are code (`builtin-workflows.ts`), with every published version kept. Versions here on December 29: No-Mistakes Review (High Rigor) 24, General Review 4, Bug Fix Review 4, Plan Validation 4, Local Plan Validation 2, Documentation Review 3.
- `taskDefaultWorkflowId` returns your own choice for a kind of task, or `BUILTIN_KIND_WORKFLOW_DEFAULTS`. Local plans always get a fixed id. The browser runs the same function.
- Recurring missions, queued tasks and ensembles store a workflow id of their own, so a default doesn't reach them.
- `skipPassedJudges` is a good example of a workflow setting from end to end: the policy and its schema, `app-config-entries.ts`, `WorkflowSettingsPanel.tsx`, `settings-controls.ts`, `session-settings-owners.ts`, and `docs/session-settings-inventory.md`.

## 5. Steps

1. **Built-ins** (`src/server/workflows-v2/builtins.ts`). Ids `builtin-workflow-v2:<name>`, versions from `@1`, the same names, stages and judge groups as V1's current versions, without the final gate. They are listed only while the flag is on, or where one is already chosen. A round limit set on a V1 built-in (`workflow_builtin_round_limits`) counts for its V2 version until one is set there.
2. **Keep them level.** A test derives each V2 built-in from V1's newest version and compares the two. When V1 changes, it fails until the V2 one follows or the difference is added to a short list with its reason.
3. **Copy to V2.** `POST /api/workflows/:id/copy-to-v2` and a button on V1 workflows. Same name, or the next free one. It is published if the original was, sets `copied_from`, and lists what was left out: the four settings V2 doesn't have, and access to files for Personas that don't run on Claude. On a V1 built-in the button opens its V2 version.
4. **The switch.** `useV2ByDefault` on the workflow policy, shown only while `workflows-v2` is on, and without effect while that is off. It starts off. Store nothing until you change it (section 6). `taskDefaultWorkflowId` gets the built-in ids as an argument, and the daemon sends them to the browser. It covers every kind that uses Mission Control's own default, and local plans, repository setup and the **Ship it** button. Before you turn it on it lists each kind with its old and new workflow, and says that kinds you set yourself, recurring missions and queued tasks stay as they are.
5. **V2 next to V1,** in Settings > Workflows. For each engine, over the kept history: runs finished, runs that needed you, time to the pull request, rounds per run, and judges skipped or switched off. A V1 run needed you if it was ever blocked. A V2 run did if it ever opened a card.
6. **Backups.** A settings backup with the switch on, V2 workflows, and a V2 workflow chosen for a kind restores in full.
7. **Close the replay file.** The test now fails if any of the 48 causes has neither a replay nor the sentence that V2 has no such step.
8. **What's new.** Ask in the inbox: "Should this feature get a 'what's new' card?" Add an entry to `whats-new-registry.ts` only after a yes. This is the phase the plan names for that question.
9. **Final check** from the index's section 7. It uses real agents, so ask in the inbox first.
10. **Docs:** `docs/workflows-v2.md`, `docs/workflows.md`, `docs/feature-flags.md` and the settings inventory.

## 6. Data

No schema change. The switch is an optional key in the stored workflow policy, without a default in the schema, like `retention` today. A full save or a backup would write a default down as `false`, which would look like your choice, and phase 10 couldn't change it. The code that reads the key decides what missing means.

## 7. Tests and checks

- `test/workflow-v2-builtins.test.ts`: the comparison with V1, round limits, the flag off, and that each one publishes and runs to the end with fake judges.
- `test/workflow-v2-copy.test.ts`: every left-out setting, names, a workflow that was never published, and a built-in.
- `test/workflow-v2-default.test.ts`: each kind with the switch on and off, with your own choice, with the flag off, local plans, a backup restored, and nothing stored after an unrelated save.
- `test/workflow-v2-comparison.test.ts`: the numbers on a small made-up history.
- Browser specs: `workflows-v2-defaults.spec.ts` (what will move, then a new task of each kind) and `workflows-v2-copy.spec.ts`.
- Then typecheck, lint, konsistent, build and smoke.

## 8. Done when

- A new task of each kind uses V2 with the switch on, and V1 with it off.
- The built-ins test passes, and its list of differences is empty or explained.
- The 30 reviews were compared, or you chose in the inbox to skip that, and the pull request says which.
- The final check passed, or you chose in the inbox to skip it.
- You answered the What's new question.

## 9. What later phases rely on

Phase 10 changes the switch's default. Phase 11 uses Copy to V2 and `copied_from`. Phase 12 keeps `builtins.ts` as the only set.

## 10. Audit

- Phase 9 can run beside this one. Both add a button to the Library, in different files.
- The plan's list of six names said "No-Mistakes Review". The real name ends in "(High Rigor)", and the V2 one matches it.
