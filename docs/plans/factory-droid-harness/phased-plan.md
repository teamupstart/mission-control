# Factory Droid implementation graph

[Approved goal](plan.md) · Mission Control only · Six implementation pull requests, with a provider conditional on proof. The operator approved the root and chose phased implementation. Every task waits for the planning session’s PR to merge. None of these tasks authorizes a merge or deployment.

## Merge order

| Phase and guide | Direct code prerequisites | Gross production lines | Reason for its own review |
| --- | --- | --- | --- |
| [1 · Setup](phase-1-setup.md) | None | 60–130 | Fixes remote onboarding independently. Moving a family gate without preserving the row gates can expose private checks. |
| [2 · Transcript](phase-2-transcript.md) | None | 90–190 | A reproducible data-loss defect needs fault injection and an independently reversible persistence fix. |
| [3 · Mac compatibility](phase-3-mac-compatibility.md) | None | 220–450 | Version drift, local exposure and packaging probes require native evidence before changing eligibility. |
| [4 · Mission tools](phase-4-mission-tools.md) | None | 400–750 | Restore must bind the same privileges as launch. Review that security property separately from opening Dispatch. |
| [5 · Background investigation](phase-5-background.md) | 3 | 80–180 plus 350–650 only on proof | A different runner registry and stricter no-tool contract can fail independently of interactive work. |
| [6 · Operator Dispatch](phase-6-dispatch.md) | 1, 2, 3, 4 | 500–900 | The picker, server decision, rollback and qualification must agree in one releasable vertical change. |

Phases 1 through 4 can start together. Phase 3 feeds 5 directly. Phases 1, 2, 3 and 4 feed 6 directly. Phases 5 and 6 can finish in either order. No task depends on the numerical order alone. Prefer a fresh main base after each merge. A genuine early-review stack is an exception and must be retargeted and checked against main. Do not bypass a merge edge to start it.

## Sizing and reconciliation

Estimate **1,350–2,600 non-test lines** added or materially changed, or **1,700–3,250** with the optional runner. This counts production probes, shared contracts, driver, server and dashboard changes. It excludes tests and prose. It assumes reuse of the current RPC adapter, supervisor, model and inbox owners. A new daemon service, alternate transport, terminal runtime and account store are outside the estimate.

Root units A, B, C and D map to 1, 2, 3 and 4. E maps to 6. F and any proven G live in 5. The scheduler can wait for a merge but cannot infer a positive tool-isolation result from it. Put the conditional implementation inside the same review unit as the investigation and wait for 3’s compatibility contract. This deliberately delays the start of F relative to the earliest possible probe, preserves the C plus positive F requirement for G and prevents an unconditional provider task. A negative or inconclusive result ships the reproducible check and documented limitation alone.

## Ownership and audit

| Owner | Contract inherited by consumers |
| --- | --- |
| 1 | Stable Setup IDs, optional Agent CLIs rows and local presence checks only. 6 owns the final launch copy and flag description. |
| 2 | Retry-safe transcript and single terminal outcome. Keep the public transcript interface stable. 4 touches launch and approvals, never settlement. |
| 3 | Local compatibility, active binary monitoring and fail-closed teardown, separate from release authorization. 5 and 6 consume these without inheriting an automatic login. |
| 4 | Task-derived grants, pinned CLI origin and action proof, inbox and exact-scope recovery below public Dispatch. Defer on any lost grant. 6 can ask what a proposed launch supports. |
| 5 | Independent tool-free verdict, background settings and runner only on positive proof. No widening of interactive trust. |
| 6 | Operator eligibility, model lookup, supported task matrix, flag-off behavior, documentation and both live runs. Owns the single final feature announcement decision. |

The current code pins the Setup flag to a family, clears failed writes in a finally block, hardcodes a false release check, limits tools to three calls, and uses a Document-only supervisor guard. Merely toggling the predicate would also make general catalog refresh eligible to authenticate. These findings determine the ownership boundaries. Shared files have distinct edit regions, especially driver startup versus completion. Keep tests in separate focused files where possible. Reconcile concurrent hunks against refreshed main and rerun affected contracts before merge. No phase needs an unmerged successor to stay operable.

The single default-off flag, warning before credential use, configured key for two trusted Mac runs, SDK-only scope, operator-started priority, reasonable isolation effort, accepted same-user risk, scoped approvals and independent background verdict are binding. The local access exception supersedes only the absolute isolation condition in [issue #2393](https://github.com/teamupstart/mission-control/issues/2393). A leak into Mission output or untrusted startup remains a failure.

## Final verification

Each owner runs its guide’s checks and CodeRabbit CLI on the actual diff. Separate confirmed flakes onto their own main-based PRs with an original failure, root cause and repeated repaired control. Keep CI and browser suites offline. Phase 6 verifies public Dispatch, active drift handling and both Mac runs with send counts and observed cancellation. If either run fails or lacks proof, both paths stay closed. After both pass, release verified task kinds independently. Phase 5 reports independently. Each PR carries its own focused results and sanitized proof. No evidence files enter Git.
