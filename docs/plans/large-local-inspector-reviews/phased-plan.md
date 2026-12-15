# Large Local Inspector reviews in three phases

[Approved design](plan.md) · Mission Control · Local Inspector only

**One serial review at a time.** When a safe single request is impossible, split the change, let the configured model review the parts and their interactions, and automatically revisit missing evidence. Only a complete aggregate decision can pass. A recoverable exception keeps the merge hold.

## Adopted decisions

- Keep the configured provider and require no push or PR for review. Approved content may reach that provider. No automatic fallback to GitHub or another model.
- Accept documented type-specific checks tied to the actual bytes and their consumers. Unexplained omissions prevent a pass.
- Prioritize hands-off completion. Limit each workload and all retry paths while allowing aggregate time and cost to scale with admitted work.
- Use Option A with automatic recovery. Keep it simple with the existing scheduler, repository workloads, store, artifact service and run detail. No parallel workers per review, independent service, new checkout, general dependency database or cross-submission reuse.
- Keep GitHub Inspector unchanged. The operator selected phased implementation and dependency-linked scheduling.

## Sequence and sizing

| Merge order | Deliverable | Estimated non-test lines | Direct phase prerequisite |
|---|---|---:|---|
| 1 | [Verified inventory and bounded review inputs](phase-1-review-inventory.md) | 450 to 800 | None |
| 2 | [Serial review, evidence and synthesis](phase-2-serial-review.md) | 750 to 1,400 | Phase 1 |
| 3 | [Hands-off recovery and opt-in rollout](phase-3-automatic-recovery.md) | 550 to 1,000 | Phase 2 |

**Total estimate of 1,750 to 3,200 production lines**, including materially changed code and excluding tests, docs and generated output. This refines the earlier rough estimate after tracing the provider wire contract, retry accounting and UI. It assumes the current capture limits, an existing artifact claim and one optional preview policy. No general static analysis platform or expansion of the storage ceiling is included.

The planning PR must merge before any phase can start. Each phase also depends directly on this planning session. The implementation chain is **1 → 2 → 3**. No phase tasks run in parallel. Select Claude Opus 5.5 or higher for Phase 3, which includes UI work. Each produces one independently tested PR in this repository. Use a merge dependency for the preceding phase. No stack or speculative dispatch.

Phase 1 isolates hostile input, streaming and coverage correctness from model behavior. Phase 2 must prove the paid-call and publication invariants before automatic retries can amplify errors. Phase 3 joins unattended recovery to its operator-visible policy, exceptions and rollout. Combining the first two makes it hard to distinguish missing inputs from a bad verdict. Combining the last two makes restart and accounting failures hard to isolate. A separate UI or test-only phase would postpone a release requirement without reducing that risk.

## Repository findings and contracts

- The installed refusal and six retained Phase 5 trees are documented in the source. Recheck **Fix recurring workflow evidence capture failures** before touching shared code. Its working diff owns compact retry and capture recovery. Consume the merged interface as available. Do not wait on it for independent inventory work, duplicate its renderer, or modify its checkout. If still in flight, isolate the new path behind an adapter and align at integration.
- The current comparison can buffer an entire name list just to check emptiness. Repository MCP diff pages represent replacement hunks. Neither the capped workflow evidence nor the prompt's path list is authoritative. Use independent raw tree inventory plus exact ranges. Treat an incompatible sealed base as incomplete.
- SQLite already permits only one running repository workload per attempt. Retain that index. Reuse child call IDs, query audits and the durable provider-return witness. One logical Command reservation must survive multiple workloads, waits and restart. No model can mark the parent complete.
- Today's Inspector response cannot express a gap. Add a local-only result contract and preserve ordinary Persona, Inspector and GitHub schemas. A new review stays pending through synthesis, artifact retention and final coverage reconciliation. Never emit a child pass to the workflow.
- The legacy restart path may issue a new attempt. Resume the same fenced logical operation without charging another execution. Unfinished reviews cannot become terminal failures that release Shipping. Live authorization, preview and repository grants remain mandatory.
- The preview is introduced only when automatic recovery and progress are ready. Phase 1 supplies executable input planning. Phase 2 exercises full reviews through the existing test injection path. Neither exposes incomplete behavior to operators. Phase 3 enables the integrated path by explicit opt-in with visible time and cost implications.

## Acceptance across phases

Use the synthetic Phase 5 shape from the root plan. Include a compact-fit case and force the identical shape through multiple partitions with a lower per-call budget. Include an irreducibly oversized deletion and a defect involving a removed helper and a surviving caller. Require exact path and range coverage, evidence at both ends of identified interactions, no partial pass, no duplicate charge and no unbounded retry. The example of three reviews and one synthesis is illustrative. Validate actual calls and spending against the chosen packing and follow-ups.

Use fixture providers, isolated state and fake GitHub. No real model traffic, operator artifacts or worktree maintenance. Follow each phase's focused verification commands and the repository gates. Measure peak resource use, latency, retries and defect recall before promotion. Keep old runs and historical receipts readable. Rollback disables new admission and holds incomplete work safely.

## Cross-phase audit

| Producer | Consumer | Reconciled invariant |
|---|---|---|
| 1 | 2 and 3 | Versioned plan identity, raw-path classification, range ownership and typed failures are independent of provider replies. |
| 2 | 3 | Accepted receipts, gaps, deadlines, attempts, generation and spending persist. Only the final aggregate produces the normal Command outcome. |
| 3 | Existing workflow | One explicit preview, existing permission checks, bounded wakeups and progress in run detail. No change to PR Inspector or worktree lifecycle. |

The phase files carry implementation guidance. If the repository has moved, preserve the approved outcome and document the reasoning for deviations in the implementation PR.
