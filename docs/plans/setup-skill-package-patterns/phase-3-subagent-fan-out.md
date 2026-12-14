# Phase 3: subagent fan-out, set defaults and groups

Part of the [phased plan](phased-plan.md) for the [source plan](plan.md). This file is the
implementation guide for one pull request in `mission-control`.

## 1. Outcome

Where the session can start subagents, setup covers every confirmed package in one run.
Read-only subagents, at most four at once, each read one set of packages and return one
bounded report: the patterns found, and the defaults recommended for the set. The parent
session keeps only the reports, merges similar sets into groups, asks the person one group
at a time, and writes every file itself. Its context stays bounded however large the
repository is. With this phase all six requirements of the source plan are met.

## 2. Entry criteria and dependencies

- Phase 2 is merged. No other dependency.

## 3. Scope

In scope:

- the brief every subagent gets (source plan 6.2);
- the report contract with set defaults and its bounds (6.3);
- the cap of four and the waves (6.4, decision D2);
- validation, the one retry and the spot check (6.5);
- merging sets into groups (6.6), and the parent as the only writer (6.7);
- the group defaults card, the deviation card and the per-group pacing (7.1 and 7.3).

Not in this phase:

- any change to contracts C1 to C6;
- removing the sequential mode: it stays for a session that cannot start subagents;
- a hint from git history, and hoisting shared rules to the root (source plan section 14).

## 4. Repository findings and inherited contracts

Inherited: C1 to C4 from Phase 1, C5 and C6 from Phase 2.

- `skills/setup/references/discovery.md` exists from Phase 2: the checklist for one set
  and the per-package report shape, used until now by the session itself.
- The harness-neutral guard, as Phase 1 narrowed it, still refuses every Mission Control
  tool name outside the asking section. The fan-out text therefore describes a subagent
  generically, names no harness's tool, and says to use a read-only subagent type where
  the harness offers one.
- Step 8's `git status` check is the only check on what a run changed. It has to cover
  what a subagent may have changed as well.
- Existing guards compare skill text with constants and with other files. The same style
  fits the report field names, which two files must spell alike.
- The repository's working rules ask the developer about a "what's new" card when a
  user-facing feature is finished. The registry is `src/server/whats-new-registry.ts`.

## 5. Implementation steps

1. **`skills/setup/references/discovery.md`.** Make it the fixed brief:
   - what the subagent is given: the repository root, the package paths and manifests of
     its set, and nothing from the conversation, so no user answers, no other set's
     findings and no secrets. A set may hold one package, which is how one package is
     re-run after a spot-check mismatch;
   - what it does: the Phase 2 checklist, read-only, tracked files only;
   - what it returns: one JSON object and nothing else, with the per-package reports of
     Phase 2 and the set defaults. A set default holds, for a topic the set's packages
     agree on, the recommended rule, the packages it applies to, the packages that
     deviate, and the evidence;
   - the bounds: about 1.5 KiB a package and 12 KiB a set, example locations instead of
     pasted code, at most one snippet of three lines per pattern in a conflict, never one
     with a secret or personal data;
   - it never writes a file.
2. **`skills/setup/SKILL.md`.**
   - Fan-out: one subagent per set, at most four at once, the next set starting as one
     finishes. The parent reads each subagent's final report only. While subagents run it
     asks the root questions.
   - Validation: accept a report only when it parses, covers exactly the packages of its
     set, uses catalog topics only, and every example path is a tracked file inside its
     package.
   - Spot check: before asking a conflict, open one example location of each of its
     patterns and confirm the report describes it.
   - Retry: each set gets at most one in a run, and the first of two events spends it. A
     failed subagent or an invalid report starts the whole set once more with the same
     brief. A spot-check mismatch starts one subagent with the same brief for the
     mismatched package alone, as a set of one package. That package leaves its group
     until its new report is accepted: nothing more is asked or written for it meanwhile,
     rules already chosen for it stay, and the rest of the group goes on. The new report
     replaces the package's part of the set's report, is validated in the same way, and
     its conflicts are spot-checked again before they are asked.
   - Not discovered: once a set's retry is spent, a further failure in that set leaves the
     affected packages not discovered. Nothing more is written for them, and the summary
     names them. After an invalid report that is every package the report covers. After a
     mismatch it is the mismatched package only. A retry counts toward the cap of four.
   - Merge: one table keyed by package and topic; groups start from each report's set
     defaults; two sets merge only when they share an ecosystem and have the same pattern
     key for every topic both report; a package that deviates on a topic stays in the
     group for the others and gets its own conflict card; groups are asked largest first.
   - Questions, under the asking rules of Phase 1: one group's cards together, a group
     defaults card and at most five conflict cards, then the next group. The defaults card
     names the group's packages, says an unticked rule is not recorded, and says which
     files will change.
   - Writing: the parent writes every file, a group at a time, and reads a package's
     existing `AGENTS.md` only when it is about to edit it. Step 8's check covers
     subagents: a change the run did not intend is undone.
   - Without subagents: the sequential mode of Phase 2, unchanged.
3. **`test/setup-skill.test.ts`.** Add guards for: the cap of four; the report field names
   spelled the same in `SKILL.md` and `references/discovery.md`; "subagents never write";
   one retry a set, shared by validation and the spot check; the single-package re-run
   after a mismatch; the not-discovered rule; the merge rule on equal keys; at most six
   cards a group a pass; and the sequential mode still being stated. Show each failing on
   a mutated copy.
4. **`docs/skills-and-settings.md`.** Add the fan-out, the cap and the fallback to the
   Setup paragraphs. Regenerate the knowledge module.
5. **The "what's new" question.** Ask the developer whether the feature gets a card. Only
   on a yes, add one entry to the registry in this change.

## 6. Data, API and compatibility

- No schema, route, migration, setting or browser change. The description stays as
  Phase 2 wrote it.
- A session that cannot start subagents behaves exactly as after Phase 2.
- A run now starts up to four subagents at once. The inventory card shows the number of
  sets before anything starts, which is where the person limits the cost.
- A repository partly covered by Phase 2 runs is a re-run: the coverage card's
  recommended option sends only the uncovered packages to subagents.

## 7. Tests and verification

The commands of the phased plan's section 7.

Live checks: the full acceptance run of the source plan's section 11.3, V1 to V11.

- Ask the operator through the attention inbox which real multi-package repository to use,
  and for the dashboard run that V5 needs. Keep that repository's names, paths, answer key
  and transcripts in workflow evidence only.
- Run the second, smaller acceptance run on a scratch copy of this repository, whose
  results may be quoted.
- V3: read subagent start and stop events from the transcript. V4: report the parent's
  context use with fan-out and in sequential mode on the same copy.
- V2: the parent's transcript holds no package source read beyond the spot checks.

## 8. Merge and exit criteria

- The commands pass and CI is green.
- V1 to V11 pass, or the pull request names each one that was not run and why.
- The pull request lists the guard mutations and describes test repositories generically.
- The "what's new" question was asked, and its answer is recorded in the pull request.

## 9. Downstream handoff

No later phase. C7 is final: the cap of four, subagents never write, one retry a set shared
by validation and the spot check, and merging on equal keys. The items of the source plan's
section 14 are not scheduled, and a later change that takes one up starts from its own plan.

## 10. Cross-phase audit record

- Written after Phases 1 and 2. It uses C1 to C6 unchanged.
- It needed two things from earlier phases, both now in place: listed pattern keys with a
  rule for forming one (Phase 1, step 1), and a report shape written for a reader with no
  other context (Phase 2, step 2).
- Final audit of the whole set: requirements 3 and 5 and decision D2 are owned here and by
  no other phase. Each consumer follows its prerequisite, nothing runs concurrently, and
  the state after this phase matches the source plan with no cleanup left over.
- After review of the pull request: the retry was stated for a set in validation and for a
  package in the spot check, with no shared budget. The source plan's section 6.5, step 2
  here and C7 now state one retry a set for both, the single-package re-run after a
  mismatch, and which packages end as not discovered. No decision of the review changed.
