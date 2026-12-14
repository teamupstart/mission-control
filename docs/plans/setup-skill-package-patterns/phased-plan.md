# Setup skill package patterns: phased implementation plan

- Source plan: [plan.md](plan.md), with the review decisions of its section 13 adopted
- Phases: three, merged in order
- Repository: `mission-control` only. Every phase lands here and opens one pull request.

## 1. Decisions carried in from the review

| Decision | Adopted | Owned by |
|---|---|---|
| D1 | The rule "in Mission Control, always ask with `request_input`" lives in the skill, in one bounded section | Phase 1 |
| D2 | Four discovery subagents run at once | Phase 3 |
| D3 | A package `AGENTS.md` follows the size limits of the source plan's section 8 | Phase 1 |
| D4 | A phased implementation plan follows the plan | this index |

## 2. What the repository showed

Checked against the code the source plan was written from. Paths are relative to the
repository root.

| Finding | Consequence |
|---|---|
| `test/setup-skill.test.ts` holds 14 guards. The guard "the skill text is harness-neutral: no Mission Control tool or product names" collects every tool name registered in `src/mcp/*.ts` and `src/server/mission-mcp.ts` and fails when a file under `skills/setup/` holds one, the product name or `mcp__` | Phase 1 narrows it: `request_input` and the product name are allowed in one section of `SKILL.md`. Every other tool name, and `mcp__`, stay refused in every file |
| The guard "round 1 asks at most three questions, and the one that does not fit opens round 2" pins the wording of step 4 | Phase 1 replaces it with guards for the new question rule |
| The guard "the skill leaves its changes in the working tree and covers one package at most" pins the no-commit rules and the one-package rules in one test | Phase 2 keeps the no-commit assertions and replaces the one-package ones |
| `docs/skills-and-settings.md` says of the Setup row: "in at most three short rounds", "the one package the person chooses, and never walks every package", and "The skill text names no Mission Control tool, so the same text runs in any harness that loads skills". The source plan named the paragraph, not the last sentence | Phase 1 rewrites the rounds sentence and the tool-name sentence. Phase 2 rewrites the package sentence. Phase 3 adds the fan-out |
| `test/copilot-knowledge.test.ts` compares the committed Copilot knowledge module with its generator's output | Every phase edits the guide, so every phase runs `npm run copilot-knowledge` and commits the result |
| The Settings skill row renders the skill's description (`src/web/components/SkillsPanel.tsx`). `e2e/specs/skills-default.spec.ts` checks the Setup row by its checkbox only | Phase 2 changes the description, which is visible copy, and adds a browser assertion on the row's text. Phases 1 and 3 leave the description alone |
| Step 1 of `SKILL.md` says `git ls-files` keeps vendored files out. A tracked vendored directory is listed by it | Phase 2's exclusions close the gap |
| Guards slice `SKILL.md` by heading: `## 0. Start clean`, `## When this applies`, `## What you produce`, `## 4. Ask the user`, `## 5. ` | Every phase keeps the steps numbered 0 to 8 and puts new detail in reference files |
| Five other bundled skills already name Mission Control tools | D1 adds no new kind of dependency |
| `DECISION_CONTEXT_MAX_CHARS` in `src/shared/decision-asks.ts` is the limit on a card's context | Phase 1's guard imports it, so the limit the skill states cannot drift |

## 3. Size and phase count

Estimated non-test lines added or materially changed. All of it is instruction text and
guide prose. The regenerated knowledge module is generator output and is not counted.

| Phase | Estimate | Where |
|---|---|---|
| 1 | 220 to 280 | `SKILL.md` steps 4, 5 and 8 and a new asking section; new `references/patterns.md`; `references/agents-md.md`; the guide |
| 2 | 230 to 290 | `SKILL.md` frontmatter and steps 1, 3, 5 and 8; `references/inspect.md`; new `references/discovery.md`; the guide |
| 3 | 160 to 220 | `SKILL.md` fan-out, merge and pacing; `references/discovery.md`; the guide |
| Total | 610 to 790 | |

Assumptions: the reference files carry the detail, and each phase adds 80 to 120 lines of
guards, which are not counted.

The total is above 200 lines, where the default is still one phase. Three are kept:

- The task asked for phases that each merge independently, with the smallest useful one
  first, and the review approved the three phases of the source plan's section 12.
- The change is instruction text for a model. Guards pin wording, and only a live run shows
  behaviour. One combined change would have to pass all eleven live checks at once, and a
  failed check could not be traced to the decision loop, the inventory or the fan-out.
- Phase 1 is not folded into Phase 2 because it keeps today's scope and cost of a run. The
  decision loop, the conflict card and the file format are proven on one package before a
  run can touch every package.
- Phase 2 is not folded into Phase 3 because its one-set-a-run mode is the lasting
  behaviour for a harness without subagents. It has to pass alone before fan-out sits on
  top of it, and fan-out adds its own failures: invalid reports, retries and wrong merges.

## 4. Phases

| # | Phase file | Delivers | Direct prerequisite |
|---|---|---|---|
| 1 | [phase-1-pattern-decisions.md](phase-1-pattern-decisions.md) | Pattern discovery, multi-choice cards and the `## Patterns` section, for the root and the one package setup covers today | this plan on the default branch |
| 2 | [phase-2-package-inventory.md](phase-2-package-inventory.md) | The code package inventory with its exclusions, and every confirmed package covered, one set a run | Phase 1 |
| 3 | [phase-3-subagent-fan-out.md](phase-3-subagent-fan-out.md) | Discovery by read-only subagents, set defaults, groups, and every package in one run | Phase 2 |

Dependency graph: Phase 1, then Phase 2, then Phase 3. Merge order is the phase order.

Nothing runs concurrently. All three phases edit `skills/setup/SKILL.md`,
`test/setup-skill.test.ts`, the Setup paragraphs of the guide and the regenerated knowledge
module, and each phase consumes the contracts of the one before it.

## 5. Requirement ownership

| Source plan requirement | Phase |
|---|---|
| 1. Every code package | 2 |
| 2. A decision per package, recorded in that package's `AGENTS.md` | 1 |
| 3. Subagents do the discovery | 3 |
| 4. Multi-choice questions in Mission Control | 1 |
| 5. Defaults for sets, written by the parent | 3 |
| 6. Conflicting patterns are the user's call | 1 |

Source plan sections: 5, 7 (without the inventory, coverage and group cards), 8 and the
one-package rules of 9 belong to Phase 1. Sections 4, 6.1 and 6.8, the inventory and
coverage cards and the re-run rules of 9 belong to Phase 2. Sections 6.2 to 6.7 and the
group cards of 7 belong to Phase 3. Section 11 is split by the live checks each phase names.

## 6. Cross-phase contracts

The phase that owns a contract writes it, and a later phase does not change it. A later
phase that finds one wrong fixes it in its own pull request and says so there.

| # | Contract | Owner | Used by |
|---|---|---|---|
| C1 | The `## Patterns` section: its heading, its two fixed sentences, one bullet per topic that starts with the bold topic label, and the limits of D3 | 1 | 2, 3 |
| C2 | The topic catalog, its order, the pattern keys and the evidence rules, in `references/patterns.md` | 1 | 2, 3 |
| C3 | One section of `SKILL.md` on asking the user. It alone names `request_input` and the product, and states the card contract and the fallback. Later phases add cards under it and name the tool nowhere else | 1 | 2, 3 |
| C4 | The conflict card's options, and the rule that only a rule the user chose is written | 1 | 2, 3 |
| C5 | What a code package is, the exclusions E1 to E10 with their certainty, and where an inventory answer is read back from | 2 | 3 |
| C6 | Sets of at most eight packages, the discovery checklist and the per-package report shape, in `references/discovery.md` | 2 | 3 |
| C7 | At most four subagents at once, subagents never write, one retry a set shared by validation and the spot check, and the rule for merging sets into groups | 3 | none |

## 7. Verification across the phases

Every phase runs these from the repository root, and its phase file adds what it alone needs:

```sh
node --test --import ./test/setup-state.mjs --import tsx test/setup-skill.test.ts
node --test --import ./test/setup-state.mjs --import tsx test/copilot-knowledge.test.ts
node scripts/check-doc-links.mjs
npm run typecheck
npm run lint
npm run konsistent
```

Each phase also performs the live checks its file names, on a scratch copy built and
leak-checked as the source plan's section 11.2 states. A live check needs a model session,
so it is run by hand and reported in the pull request. It is not a browser spec and spends
no tokens in CI. A check that could not be run is named as not run, never as passed.

The final state is reached when Phase 3's acceptance run shows V1 to V11.

## 8. Not scheduled

- No feature flag: a shipped skill is switched by its own row in Settings.
- The "what's new" question is asked once, by Phase 3, when the feature is complete.
- The items of the source plan's section 14 stay out of every phase.
