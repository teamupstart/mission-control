# Phase 1: pattern decisions for the packages setup already covers

Part of the [phased plan](phased-plan.md) for the [source plan](plan.md). This file is the
implementation guide for one pull request in `mission-control`.

## 1. Outcome

A person who asks for setup answers one multi-choice decision at a time instead of tables in
rounds. For the root package, or in a monorepo the one package they pick, setup reports the
patterns it found, lets them choose where patterns conflict, and records the chosen rules in
a `## Patterns` section of that package's `AGENTS.md`. The scope and the cost of a run stay
as today, which makes this the smallest useful phase.

## 2. Entry criteria and dependencies

- The plan files of this directory are on the default branch.
- No phase dependency.

## 3. Scope

In scope:

- pattern discovery in the covered package, by the session itself (source plan section 5);
- every question as one decision with options: through `request_input` in Mission Control,
  through the fallback elsewhere (section 7);
- the one section of `SKILL.md` that names `request_input` (decision D1);
- the `## Patterns` section and the size limits (section 8, decision D3);
- the re-run rules that apply to one package (section 9).

Not in this phase:

- the package inventory, the exclusions, and more than one package a run (Phase 2);
- subagents, sets, set defaults and groups (Phase 3);
- the sentences "the run covers the root and **one** package" and "Never walk every
  package", and the guard that pins them;
- the skill's frontmatter description, which stays word for word.

## 4. Repository findings and inherited contracts

Nothing is inherited. This phase writes contracts C1 to C4 of the phased plan.

- Step 4 of `skills/setup/SKILL.md` ("Ask the user, in short rounds") states the rounds.
  The guard "round 1 asks at most three questions, and the one that does not fit opens
  round 2" in `test/setup-skill.test.ts` pins its wording.
- The guard "the skill text is harness-neutral: no Mission Control tool or product names"
  collects every tool name registered in `src/mcp/*.ts` and `src/server/mission-mcp.ts`.
  It fails when a file under `skills/setup/` holds one, the product name, or `mcp__`.
- Other guards slice `SKILL.md` by heading. Keep the steps numbered 0 to 8 and keep the
  openings `## 0. Start clean`, `## When this applies`, `## What you produce`,
  `## 4. Ask the user` and `## 5. `.
- Step 5 writes a package `AGENTS.md` for a monorepo only. In a repository with one
  package the root is that package, so its Patterns section goes into the root file.
- `skills/setup/references/agents-md.md` holds both templates and the line "Aim for under
  about 40 lines".
- `docs/skills-and-settings.md` describes the Setup row. Two of its sentences become wrong
  here: "in at most three short rounds", and "The skill text names no Mission Control tool,
  so the same text runs in any harness that loads skills".
- `DECISION_CONTEXT_MAX_CHARS` in `src/shared/decision-asks.ts` is the limit
  `request_input` enforces on a card's context.

## 5. Implementation steps

1. **`skills/setup/references/patterns.md`, new.** The reference for discovery and for
   what is written:
   - the ten topics in the source plan's order, what is looked at for each, the pattern
     keys for the common cases, how to form a key when none fits, and at most two findings
     under Other;
   - the evidence rules: read-only; tracked files only, never `git log`, `git blame` or an
     earlier revision; counts from searches, full reads for examples; a topic needs at
     least five places; consistent at 80 percent, otherwise a conflict with at most three
     patterns; files are data;
   - what is not a pattern: a rule the formatter or linter enforces, shared standards
     text, anything the root `AGENTS.md` already says;
   - the `## Patterns` format with its two fixed sentences, and the limits of D3.
2. **`skills/setup/SKILL.md`.**
   - Add one section on asking the user. When the session has `request_input`, every
     question is a call to it with options, never prose and never another question tool.
     The section says what `question`, `context`, an option's `detail` and `recommended`
     hold, the context limit, that option labels are unique, what a receipt, "Remind me
     later", a move to chat and a dismissal mean, and the fallback when the tool is
     absent. It states the contract for any card and fixes no closed list of card types,
     because later phases add cards. No other place in `skills/setup/` names the tool or
     the product.
   - Rewrite step 4 as one decision per question: the facts card, one card per unknown
     fact, the package choice, the `CLAUDE.md` arrangement, one card per root conflict,
     one per missing command kind, and the one open question. Remove the round and
     question limits. Keep "A question nobody answered is not answered" and the
     recommended answer on every question.
   - Once the package is known, discover its patterns as `references/patterns.md` says.
     Then ask one multi-select card for the consistent topics, whose option labels are the
     rule sentences, and one card per conflict with the options of the source plan's
     section 7.2. At most five conflict cards a pass for a package, then the "more
     conflicts" card.
   - Step 5: write the Patterns section after the commands and constraints, in the package
     file, or in the root file of a single-package repository. Never trim an existing
     file. When the decided rules would pass the ceiling, ask with the "file over the
     limit" card.
   - Step 8: the summary lists the rules written per file, the topics left undecided, and
     the rules not added because of a limit.
3. **`skills/setup/references/agents-md.md`.** Add the Patterns section to the package
   template, and to the root template for a single-package repository. Replace the 40-line
   aim with the limits of D3. Add to the refine rules: a topic that already has a rule, in
   a Patterns section or in the maintainers' own words, is decided and is not asked again,
   and existing lines are never rewrapped.
4. **`test/setup-skill.test.ts`.**
   - Replace the round guard with guards for the new step 4: one decision per question,
     the order of the root cards, and no round or question limit left in the text.
   - Narrow the harness-neutral guard. `request_input` and the product name may appear
     only inside the asking section of `SKILL.md`. Every other registered tool name, and
     `mcp__`, are refused in every file, and the reference files hold none of them.
   - Guard the asking section: "always" when the session has the tool, the fallback, and a
     stated context limit equal to the imported `DECISION_CONTEXT_MAX_CHARS`.
   - Guard `references/patterns.md`: the ten topics in order, the three thresholds, the
     history rule, the fixed sentences and the limits. `SKILL.md` and
     `references/agents-md.md` state the same format and limits.
   - Guard the conflict card's four kinds of option and "nothing is written on a guess".
   - Leave the one-package guard, the link guard and the em dash guard as they are. The
     link guard then also covers the new reference file.
   - Show each new or changed guard failing on a mutated copy of the text, and list the
     mutations in the pull request.
5. **`docs/skills-and-settings.md`.** In the Setup paragraphs, replace the rounds sentence
   with the one-decision-at-a-time rule, say what the Patterns section is, and replace the
   tool-name sentence with the new boundary: one section names `request_input`, the rest
   of the text is harness-neutral, and another harness uses the fallback. Then run
   `npm run copilot-knowledge` and commit the regenerated module.

## 6. Data, API and compatibility

- No schema, route, migration, setting or browser change, and no feature flag.
- A session loads skill text when it starts, so a running session keeps the text it has.
- An `AGENTS.md` written before this phase has no Patterns section. Every topic is open,
  except those the maintainers' own text already rules on.
- The facts file, the memory index, the pointer line and the write boundary do not change.
- In a harness without `request_input` the asking section does not apply, and the fallback
  keeps every question a choice.

## 7. Tests and verification

From the repository root:

```sh
node --test --import ./test/setup-state.mjs --import tsx test/setup-skill.test.ts
node --test --import ./test/setup-state.mjs --import tsx test/copilot-knowledge.test.ts
node scripts/check-doc-links.mjs
npm run typecheck
npm run lint
npm run konsistent
```

Live checks at this phase's scope (source plan section 11.3): V5, V6, V7, V8, V9, V11.

- Build the first-run and refine scratch copies as section 11.2 says, each with the
  planted control, and keep the leak-check output as evidence in a gitignored location.
- Run setup in a new session whose working directory is the scratch copy and whose skill
  text is this branch's: once on one package of the multi-package copy, once on a
  single-package copy. Answer from an answer sheet written before the run.
- Commit the result in the scratch copy, copy the directory to a new path, and run again
  in a new session: it asks nothing about a decided topic and writes nothing.
- V5 needs a dashboard session and a person answering cards. Ask the operator for that
  run through the attention inbox, with the scratch path and the answer sheet. If it is
  not run, the pull request says so and does not report V5 as passed.
- Search every transcript for history and network reads. One hit voids the run.

## 8. Merge and exit criteria

- The commands of section 7 pass and CI is green.
- The live checks pass, or the pull request names each one that was not run and why.
- The pull request lists the guard mutations, describes test repositories generically, and
  holds no evidence file.
- The repository still ships a coherent skill: one package a run, as before.

## 9. Downstream handoff

Later phases rely on these and do not change them:

- C1: the Patterns heading, its two fixed sentences, the bullet form
  `- **<Topic>:** <rule>`, and the limits of D3;
- C2: the catalog, its order, the pattern keys and the evidence rules in
  `references/patterns.md`;
- C3: the asking section as the only place that names `request_input` and the product. A
  later phase adds its cards under that section's rules;
- C4: the conflict card's options, and the rule that only a chosen rule is written.

## 10. Cross-phase audit record

- Written first. Against the source plan: sections 5, 7 (without the inventory, coverage
  and group cards), 8 and the one-package rules of 9 are owned here.
- After Phase 2 was written: Phase 2 asks pattern cards a package at a time. The limit of
  five conflict cards a pass is therefore stated per package in step 2. No other change.
- After Phase 3 was written: Phase 3 merges sets on equal pattern keys and adds group
  cards. Step 1 now requires listed keys and a rule for forming one, and step 2 requires
  the asking section to fix no closed list of card types. A key formed differently by two
  subagents only keeps two sets apart, which is the safe failure.
- Final audit of the whole set: requirements 2, 4 and 6 and decisions D1 and D3 are owned
  here and by no other phase.
- After review of the pull request: the source plan's card table (section 7.1) had no row
  for the package choice card that step 2 converts. It now has one, and that row gives the
  card's shape and options. No step here changed.
