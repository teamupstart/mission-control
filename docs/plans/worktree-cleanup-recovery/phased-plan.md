# Worktree cleanup implementation sequence

[Source and investigation](plan.md) · Mission Control only · Five pull requests with a working preview and focused tests in each. The operator approved revision 1 and requested scheduling. Revision 2 recorded that choice and the subsequent session availability check. Review the full bundle together.

## Release order

Planning merge → Stable cases → Safe cleanup → Force removal → Record recovery → Bounded retries

| Group | Phase and outcome | Direct phase prerequisite | Production lines |
| --- | --- | --- | --- |
| A | [1 · Stable cases](phase-1-stable-cases.md) keeps dismissals across sweeps and supports reopening | None | 650 to 950 |
| B | [2 · Safe cleanup](phase-2-safe-cleanup.md) separates safe returns from destructive loss and records results | 1 | 900 to 1,350 |
| C | [3 · Force removal](phase-3-force-removal.md) confirms the entire selected set once and isolates unsafe targets | 2 | 900 to 1,400 |
| D | [4 · Record recovery](phase-4-record-recovery.md) resolves absent slots and preserves missing archive obligations | 3 | 650 to 1,050 |
| E | [5 · Bounded retries](phase-5-bounded-retries.md) coordinates owners, pauses and failure prompts | 4 | 450 to 750 |

**Every task also depends directly on the planning session.** Its merge publishes the instructions. Only the preceding phase is an additional prerequisite. No parallel groups. All phases include dashboard work and require Claude Opus 5.5 or higher. Use the same repository throughout. The planning turn never merges.

**Sizing.** Estimated 3,550 to 5,500 gross production lines across shared schemas, daemon, persistence and dashboard, excluding tests and prose. Assumes existing Git, reservation, holding, archive and preview helpers remain usable. The core risk is irreversible action across six owners while leases and UI state change.

- Phase 1 proves the reported failure and repairs dismissal without exposing a new file operation. Combining it with 2 would couple the projection migration to the receipt migration and obscure whether a case disappeared through deletion or dismissal.
- Phase 2 establishes identity protection before enabling ordinary deletion or pool reset. Each operation needs its own deterministic replacement tests and remains unavailable on unproven configurations. Phase 3 needs its operation identity, history and selection contract before enabling intentional loss. Phase 3 extends and independently tests that mechanism for force removal of the checkout and registration on macOS and Linux. Only proven combinations of owner, platform and filesystem may offer force. Reviewing both together would obscure the distinction between routine and destructive authority.
- Phase 4 consumes the confirmed action flow and owner-specific guards in 3, but needs separate proof that repair deletes no files and cannot fabricate archive success. It changes the same owner dispatch, history and table, precluding parallel landing.
- Phase 5 needs the archive suspension and repair outcomes from 4 as well as the force review pause. Introducing timers before those states exist could replay a destructive or unrecoverable request. Its separate fake-clock and crash tests isolate that risk.

## Findings and adopted contracts

The operator chose loss of everything inside each reviewed checkout, one separate destructive button for all selected targets, partial completion with individual results, material-change dismissal, a first-failure force prompt and limited ordinary retries. No branch, remote or main-checkout removal. No force replay, including on restart. The defaults of two retries and two-minute review tokens are design choices in the source.

| Sole owner | Interface downstream phases consume | Discrepancy resolved |
| --- | --- | --- |
| 1 | Stable case and generation, typed presence and blocker, semantic occurrence, revisioned projection, live preview gate and per-case dismissal | The existing aggregate occurrence varies with membership. Task and slot IDs alone cannot identify immutable resources. |
| 2 | Separate deletion and reset proofs, frozen per-position target set, prepare and execute protocol, durable request receipts, typed target effects, shared admission and history | Current task reclaim can stop an agent and widen to siblings. A result in component state cannot survive card removal. |
| 3 | Replacement-race proof, confirmed destructive action, loss preview, review pause lifecycle and six provider-specific force policies | Existing direct removers already use force or purge. Reusing them unchanged would silently authorize loss. |
| 4 | Metadata repair, recovery staging, durable unavailable-source hold and explicit evidence-based resumption | A missing path can still have an archive or lease obligation. Capture startup and retention are separate callers. |
| 5 | Persistent retry budget, timing and cancellation integrated with the admission owner, release checks | Retention backoff is independent of Inbox clicks. A sweep reading an error must never count as a new attempt. |

Keep the original compact table, active lock, Q&A and common Inbox/desktop count. The source’s supersession applies only inside the new preview. Preserve old clients and data outside it. Do not add another worker, authoritative inventory, desktop alert channel or cleanup scheduler. Each phase advertises a capability only when usable, defaults the preview off and protects active or uncertain work across flag changes.

## Audit and verification

Read the source, this index and the linked phase before implementation. The numbered sequence reflects direct consumption of earlier contracts. Each phase owns its user flow, migration, negative tests, focused Playwright proof, docs and rollback. Every later phase reruns affected predecessor cases. The final cross-phase test replays the two missing checkouts, dismissal, a real temporary dirty selection, one changed lease, one transient failure and a restart. Expect one stable ask when needed, individual durable results, no mutation outside the frozen selection and no automatic force attempt. CI owns full suites. Use only isolated fixtures, never a live operator worktree.
