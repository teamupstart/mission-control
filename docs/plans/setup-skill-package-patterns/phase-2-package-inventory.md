# Phase 2: the package inventory, and every package in a run

Part of the [phased plan](phased-plan.md) for the [source plan](plan.md). This file is the
implementation guide for one pull request in `mission-control`.

## 1. Outcome

Setup finds every code package in the repository, shows the person what it will cover and
what it leaves out, and records pattern decisions for each confirmed package. Imported,
vendored and generated code is skipped. The session still does the discovery itself, eight
packages a run, and a later run takes the next eight. This is also the lasting behaviour in
a harness that cannot start subagents.

## 2. Entry criteria and dependencies

- Phase 1 is merged. No other dependency.

## 3. Scope

In scope:

- what a code package is, and the detection order (source plan 4.1 and 4.2);
- the exclusions E1 to E10 with their certainty (4.3);
- the inventory card, and where its answers are read back from (4.4 and 4.5);
- sets of at most eight packages, one set a run (6.1 and 6.8);
- the coverage card, the cheap default re-run and the opt-in recheck (9);
- the skill's description, which is the text of its row in Settings.

Not in this phase:

- subagents, the report's set defaults, validation and retry, groups and group cards
  (Phase 3);
- any change to the Patterns format, the catalog, the asking section or the conflict card
  (C1 to C4).

## 4. Repository findings and inherited contracts

Inherited from Phase 1: C1 to C4. Pattern cards and the Patterns section are used as they
are, once per covered package.

- Step 3 of `SKILL.md` holds "the run covers the root and **one** package, and the user
  chooses which one" and "Never walk every package". The guard "the skill leaves its
  changes in the working tree and covers one package at most" pins both, together with the
  no-commit rules, which stay.
- Step 1 says `git ls-files` keeps vendored files out. A tracked vendored directory is
  listed by it, so the exclusions have to name it.
- The frontmatter description says "for one chosen package". Guards pin the description:
  it names `AGENTS.md`, `.agents/repo-facts.json` and `.agents/memory`, it keeps the "Use
  only when" sentence and both "Not for" sentences word for word, and no other sentence
  gives a missing file as the reason to run. The frontmatter must also read the same
  through a YAML parser and the catalog's own reader, so the description holds no `: ` and
  no ` #`.
- The Settings skill row renders the description (`src/web/components/SkillsPanel.tsx`).
  `e2e/specs/skills-default.spec.ts` checks the Setup row by its checkbox only.
- `skills/setup/references/inspect.md` has the section "Shape: one package or a monorepo"
  with the workspace signals and the two wrapper cases.
- The "What you produce" tree calls `<package>/AGENTS.md` "the one package the user
  chose", and step 8 checks changed paths against that tree.

## 5. Implementation steps

1. **`skills/setup/references/inspect.md`.** Turn the shape section into detection:
   - declared members first: the workspace and build signals already listed, plus Swift
     package manifests and solution or project files, honouring each declaration's own
     exclude list. Then any other tracked manifest whose directory holds tracked source;
   - the record kept for each candidate: path, ecosystem, manifest, how it was found,
     tracked source file count, and whether it has an `AGENTS.md`;
   - the exclusions E1 to E10 as a table, each with its evidence and its certainty, firm
     or borderline. The evidence includes gitlink entries of `git ls-files -s`,
     `.gitmodules`, `git check-attr linguist-vendored linguist-generated`, path segments,
     vendoring metadata and generated markers;
   - a tracked file belongs to the deepest package that contains it, and generated or
     vendored files inside an included package are left out of pattern counts;
   - the wrapper cases stay one package.
2. **`skills/setup/references/discovery.md`, new.** The checklist for discovering one set,
   pointing at `references/patterns.md` for the catalog and the evidence rules, and the
   report shape for each package: path; one sentence of purpose; its own commands with
   file and line; the existing `AGENTS.md` with its length and the topics it decides; the
   findings (topic, status, up to three patterns with key, summary, share, where and up to
   two example locations, the recommended pattern and its reason, whether the code
   contradicts a recorded rule); anything a file told agents to do; and what was not read.
   About 1.5 KiB a package. Phase 3 hands this file to subagents, so write it for a reader
   that has nothing else.
3. **`skills/setup/SKILL.md`.**
   - Frontmatter description: the skill covers the root and each code package the user
     confirms. Keep every pinned sentence.
   - "What you produce": a package file for each covered package.
   - Steps 1 and 3: build the inventory from `git ls-files` and root-level reads, opening
     manifests and declarations only. Cut the confirmed packages into sets: sorted by
     path, same ecosystem and parent directory together, at most eight packages and about
     400 tracked source files a set. Cover one set a run.
   - Questions, under the asking rules of Phase 1. Before any discovery, the inventory
     card, which replaces Phase 1's package choice card: packages by top-level directory
     with counts, the firm exclusions with reasons, the number of sets, and one option per
     borderline directory, or per parent directory when they do not fit one card. On a
     re-run, the coverage card: new and uncovered
     packages only (recommended), recheck every package, or stop. Pattern cards are asked
     a package at a time: the next package's cards follow when these are answered or
     dismissed.
   - Writing: each covered package as Phase 1 writes one. Borderline directories the user
     confirmed as imported are named in one constraint line of the root `AGENTS.md`. No
     state file.
   - Re-run: a run is a re-run when any `AGENTS.md` in the inventory holds a Patterns
     heading, found by search. With nothing new and no recheck it reads no package source,
     asks nothing more and writes nothing. A recheck turns a recorded rule that holds in
     under half of the places counted into a conflict card.
   - Step 8: the summary names the packages covered, the packages left for the next run,
     and the directories excluded.
   - Remove "one package" and "Never walk every package".
4. **`test/setup-skill.test.ts`.** Keep the no-commit assertions and replace the
   one-package ones. Add guards for: each of E1 to E10 with its certainty; the inventory
   card coming before discovery; no state file; one set a run of at most eight packages;
   the coverage card's three options; the opt-in recheck and its under-half rule; and the
   report fields of `references/discovery.md`. Update the description guards to the new
   wording. Show each guard failing on a mutated copy.
5. **`e2e/specs/skills-default.spec.ts`.** Assert that the Setup row shows the new
   description text, selected by role and text, with no test id.
6. **`docs/skills-and-settings.md`.** Replace the one-package sentence with the inventory,
   the exclusions and the one-set-a-run rule. Regenerate the knowledge module.

## 6. Data, API and compatibility

- No schema, route, migration or setting change. The one browser-visible change is the
  description text in the Settings row.
- A repository set up with Phase 1 has one package with a Patterns section. The next run
  is a re-run, and its recommended coverage option takes the packages without one.
- The description decides when a harness offers the skill. Its trigger sentences are
  unchanged, so the skill is offered for the same requests as before.
- A large repository now takes several runs to finish. The inventory card says how many
  sets there are before any discovery starts.

## 7. Tests and verification

The commands of the phased plan's section 7, and for the Settings row:

```sh
npm run build
npm run test:e2e
```

Live checks at this phase's scope (source plan section 11.3): V1, V7, V9 and V10.

- Use a multi-package scratch copy with the planted vendored directory and the planted
  package, and write the answer key before the run: expected packages, expected exclusions
  and the answers to give.
- A scratch copy of this repository qualifies, and its results may be quoted: it has a
  main package, native add-ons with their own build files, and Swift packages. For a
  private repository, ask the operator through the attention inbox which one to use, and
  keep its names out of the pull request.
- V10: run in a session with neither `request_input` nor subagents. It asks numbered
  choices, covers one set and lists the rest.
- V9: a default re-run, and a recheck with no drift, each leave `git status --porcelain`
  empty.

## 8. Merge and exit criteria

- The commands pass, the browser spec passes, and CI is green.
- The live checks pass, or the pull request names each one that was not run and why.
- The pull request lists the guard mutations and describes test repositories generically.
- The skill is coherent without Phase 3: it covers a repository of any size, a set a run.

## 9. Downstream handoff

Phase 3 relies on these and does not change them:

- C5: the definition of a code package, the exclusions and their certainty, and the root
  constraint line as the record of directories confirmed as imported;
- C6: the sets, the checklist and the per-package report shape in
  `references/discovery.md`. Phase 3 adds set defaults beside it;
- the sequential mode itself, which stays for a session that cannot start subagents.

## 10. Cross-phase audit record

- Written after Phase 1. It uses C1 to C4 unchanged. It asked Phase 1 to state the limit
  of five conflict cards a pass per package, which Phase 1 now does.
- After Phase 3 was written: Phase 3 hands `references/discovery.md` to subagents. Step 2
  therefore calls the per-package notes a report, names every field, and is written for a
  reader with no other context. The sequential mode is listed in the handoff so Phase 3
  keeps it.
- Final audit of the whole set: requirement 1 is owned here and by no other phase. The
  coverage card and the recheck are owned here, and Phase 3 only changes who discovers.
- After review of the pull request: step 3 now says that the inventory card replaces
  Phase 1's package choice card, to match the new row of the source plan's card table.
