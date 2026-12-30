# Phase 4. Commands and Local Inspector

Builds section 3.4 of [the plan](plan.md), and the Local Inspector part of 3.5. [All phases and the contracts they share](phased-plan.md).

## 1. Outcome

V2 workflows can run tests, lint, typecheck, builds, documentation checks, CodeRabbit and Local Inspector. A failure goes back to the session with the judges' findings. None of them can leave a run stuck: each gives a result, is skipped with a note, or opens one card if you set its slot to Block.

## 2. Before you start

**Needs:** phase 3, for its retry list. Phases 5 and 7 can be built at the same time.

**Try one thing first:** does CodeRabbit review a temporary checkout? This machine doesn't have its tool. If you can't try it either, test with a fake tool and say in the pull request that it hasn't run for real. When it can't run it is skipped, so nothing gets stuck.

## 3. Scope

**In:** three files under `members/`, process records, the runs allowed, Command results in the judges' prompt, the `command_cant_run` card, two of the tools agents use, and publishing V2 workflows that contain Commands.

**Out:** V1's Command code, which stays as it is, and the Library's Commands page, which both engines share. No worktree is leased and nothing is installed.

## 4. What the code looks like today

- `runCheck` (`checks.ts`) settles everything that comes before the start: no command set, repository not trusted, runs used up. It starts the Command through `deps.execute`, which V2 supplies. For the `coderabbit` and `inspector` slots it goes straight to V1's own code, so V2 handles those two itself.
- `runSupervisedCheck` runs in any folder, cleans the environment, and records the process through a small interface, `CheckProcessRegistry`.
- A timed-out Command comes back as `infrastructure` with `commandTimeoutMs` and without its output. A missing tool comes back as `unavailable`.
- CodeRabbit's slot always stores Block for "can't run", with nothing on screen to change it.
- Local Inspector's instructions tell it to read files through V1's repository tool and to wrap its reply for it.
- V1 runs each Command in a checkout of its own. V2 uses the session's, so two at once could overwrite each other's build output.

## 5. Steps

1. **Processes** (`processes.ts`). Implement `CheckProcessRegistry` on `workflow2_results.process_json`. At the start, `createCheckGroupRecovery` ends whatever a stopped daemon left running, and the Command starts again. If it can't confirm that the old process is gone, it tries for two minutes, adds a note, and starts it anyway.
2. **Run a Command** (`members/command.ts`): `runCheck` with V2's own `execute`, built on `runSupervisedCheck`, through the shared `checkScheduler`. `runCheck` still gets the main repository, because trust and per-repository Commands are matched on it. Only `execute` uses the session's checkout: `repoRootOf` of its directory, or the attached checkout, plus the Command's `workingSubpath`. Commands of one run take turns.

   | It returns | Outcome |
   |---|---|
   | Passed | `passed` |
   | Failed | `failed`, with the end of the output |
   | Timed out | `failed`, with the output so far, kept through `capture` |
   | Killed, or couldn't start for another reason | Once more, then `failed` |
   | No command set for the slot | `skipped` with a note, even on Block |
   | Commands are off, or a missing tool or trust, on a slot set to Skip | `skipped` with a note |
   | Runs used up, on a slot set to Skip | `skipped`. Judges get the earlier result |
   | One of the last two on a slot set to Block | `ask` with `command_cant_run` |
   | V2 stopped it, because the run was stopped or the daemon is closing | No outcome. After a restart it starts again |

3. **Runs allowed.** Count V2's own rows for that slot in this run. A restart, or a Command that never started, doesn't use one. **Try again** on the card allows one more.
4. **Several repositories.** One after another in each changed repository, results in `parts_json`. Together they use one allowed run, and the Command fails if any of them does.
5. **Output.** Keep the last 64 KB as a file (`output_ref`). Findings and judges get the last 4,000 characters, and the run page shows the file.
6. **Judges see the results.** `prompt.ts` lists every Command of the round, with "not run again since round N" where that is so.
7. **CodeRabbit** (`members/coderabbit.ts`). Check the round's copy out with `NativeWorktreeGit.add` into V2's own folder, not `CHECK_WORKTREES_DIR`, where Settings would list it as a leftover. There, read its settings with `captureCodeRabbitConfig`, look for the tool with `probeCodeRabbit`, run `codeRabbitReviewArgv`, and read the result with `CodeRabbitResultParser`. Then remove the checkout. Anything that keeps it from giving a result, a timeout included, is a skip with a note, whatever its slot says.
8. **Local Inspector** (`members/local-inspector.ts`). One `runStructured` call through `reviewScheduler`, with phase 3's retries and a judge's cost links.
   - Split `buildLocalReviewPrompt` so the brief, the rules and the severity text are shared. V2 replaces only the lines about V1's repository tool and the reply wrapper. V1's prompt must not change by a character.
   - The repository's own brief (`BRIEF_PATHS`) is read from the copy. On Claude it can open files in the checkout, like a Persona with access.
   - `liveInspectorExecution` picks the model, and `planLocalReview` decides what is serious enough to send back. Open findings carry over between rounds.
   - It is skipped with a note when its flag, Inspector or Local review is off, the repository isn't trusted, its runs are used up, or no provider answers. Block doesn't apply.
   - `members_json` says it may not open a card. So it switches itself off at the judge limit, also in a workflow set to Pause, and when no rounds are left.
9. **Open the door.** Publishing accepts Commands. `read_workflow_command_output` reads V2's `output_ref`, and `configure_workflow_command` accepts a V2 run.
10. **Run page.** Command, exit code, time taken and output, and the card.
11. **Docs:** `docs/workflows-v2.md`, and the Commands part of `docs/workflows.md`, where the two engines differ.

## 6. Data

No schema change. Uses `process_json`, `parts_json`, `exit_code` and `output_ref` from phase 2. Command lines, limits and overrides stay in V1's `workflow_commands` tables.

## 7. Tests and checks

- `test/workflow-v2-commands.test.ts`: every row of the table above, one and two repositories, the runs allowed, the card's three choices, and both tools on a V2 run.
- `test/workflow-v2-command-recovery.test.ts` with real processes: stop the daemon mid-Command, find no process left, and see it run again without using an allowed run.
- `test/workflow-v2-coderabbit.test.ts` with a fake tool: findings, a missing tool, a checkout that can't be made, and no folder left behind.
- `test/workflow-v2-local-inspector.test.ts`: each reason to skip, severity, carried findings, its limit, and that V1's prompt is unchanged.
- Add the Command and Local Inspector causes to the replay file.
- Browser spec `workflows-v2-commands.spec.ts`: a failing Command goes back with its output, and the card works.
- V1's Command tests pass unedited. Then typecheck, lint, konsistent, build and smoke.

## 8. Done when

- Every row in the plan's section 3.4 has a test.
- A daemon stopped mid-Command leaves no process behind.
- A workflow with tests and lint (two runs allowed each), Local Inspector and a judge runs through fail, repair and pass here.

## 9. What later phases rely on

Commands and Local Inspector as members, their results in run details, and `output_ref` for the full output. Phase 8 builds the built-in workflows on them.

## 10. Audit

- `decide` isn't edited here. Phase 2 reads each member's limit, and what happens at it, from `members_json`, which is how Local Inspector gets its own.
- The plan said CodeRabbit follows its slot's Skip or Block. It has no such choice today, so it is always skipped.
- The two Command tools came here from phase 6, which may merge before this phase.
- Phase 5 works beside this one. Both add a file to `members/`, a section to the run page and rows to the replay file, and nothing else in common.
