# One implementation phase for browser coverage

[Source plan](plan.md) · [Phase 1 guide](phase-1-browser-coverage.md) · [Comparison register](audit.md) · [Inventory and CI results](inventory.md)

**Reduce independent Playwright cases and keep every distinct behavior covered.** The operator approved the audit, selected phased implementation, prioritized fewer cases over CI time, required preservation across layers and limited merges to one coherent journey. Schedule the test work on Codex with GPT-6.2 Sol and high effort. This planning bundle changes no tests.

## Delivery and dependencies

| Merge order | Owner and repository | Direct prerequisite | Outcome |
|---|---|---|---|
| Publication | This planning session in mission-control | No implementation prerequisite | Publish the root plan, both appendices, this index and the phase guide on the default branch. |
| 1 | [Preserve coverage with fewer browser cases](phase-1-browser-coverage.md) in mission-control | Merge of the planning session's pull request | One reviewable implementation pull request with tested replacements, retained journeys, a count comparison and recorded exceptions. |

The graph has one edge from publication to Phase 1. There are no other repositories, earlier implementation phases or parallel groups. Schedule one backlog task after confirming the five Markdown paths in the pushed planning commit. Give it the current session as its only direct merge dependency. It stays blocked through plan approval, workflow handoff and review until the plan merges. HTML stays in the managed revision.

**Sizing.** The estimate is **zero gross production lines** at both ends of the range, from the two subsets through full expansion. All proposed work is in test cases, test fixtures and related documentation. It assumes existing application interfaces, test isolation and CI topology. The phased-plan rule for at most 200 non-test lines calls for exactly one task. The test effort is substantial. Separate feature-sized commits inside that task let a reviewer reverse one move together with its replacement. No production change is justified solely to enable a proposed cut.

## What the phase owns

| Work in order | What has to be true to proceed | Maximum named cuts or modeled opportunity |
|---|---|---|
| A1–A2 | Match setup, assertions and optional captures. | 2 confirmed behavioral subsets |
| B1–B8 | Reach each missing checkpoint under its original conditions in one journey. | 9 conditional |
| C1–C6 | Exercise the actual routes, persistence, process or log effects at the new layer. | 11 conditional |
| D1–D6 | Prove the complete input matrix and preserve representative browser actions and distinct UI states. | 33 conditional |
| E1–E6 | Recreate filesystem timing, real Git, workflow delivery or listener behavior and keep the visible boundary. | 20 conditional |
| F1–F4 | Classify the sample, validate the next draw and expand only on new proof. | 345 projected after excluding F2.21 |

The [audit](audit.md) and [inventory](inventory.md) fix the starting population at commit `ec551ed535`. A–E identify 147 registrations, including 72 intended survivors. Resolving every named candidate would leave 4,071 cases. The additional 345 are a projection over the remaining 3,829 executed cases. The estimated **3,726** is a sensitivity calculation. Review each proposed change independently and report the achieved count, including any shortfall.

## Findings that affect implementation

- The fixture starts a separate daemon per test. A fresh browser context and independent seed are part of coverage for cold starts, focus, recovery and races. Reusing a daemon to make a number smaller changes the experiment.
- The existing product-issue HTTP tests already exercise several refusal statuses. Extend only missing conditions. Telemetry admission tests alone cannot check the byte limit enforced by the route.
- The environment settings write decision and the checkout preview failure state live inside React. Keep D3 or D5 rows when schema checks or static markup cannot exercise the relevant transition. D1 has a stronger starting point in existing parser and rendering tests.
- F2.21 has distinct server and listener states behind similar UI. The phase keeps it. This finding supersedes its provisional candidacy in the initial draw. The original sample and measured baseline remain intact.

## Compatibility and exit audit

Phase 1 owns the complete root plan, including the two subset proofs, near misses, all conditional packages, reliability follow-up, timing analysis, maintenance guidance and rollback decisions. The implementation inherits AGENTS.md, e2e/README.md and the existing test preload, daemon, capture and fake-agent contracts. No wire, schema, migration, release or CI change is planned. The phase consumes no unpublished code.

Verify discovery before and after, run focused controls and browser checks, confirm evidence-mode captures and compare equivalent CI observations. Report case count, summed work and elapsed time separately. Keep unproven cases. The sole phase exits with an operable suite, no unresolved coverage debt assigned to a later phase and no newly required application behavior. The graph is acyclic and complete. The phase and the source agree on the decision to preserve distinct behaviors even when a projected saving falls away.
