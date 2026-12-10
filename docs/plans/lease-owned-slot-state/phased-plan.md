# Phased implementation: pooled slots that own nothing between leases

- **Source plan:** `docs/plans/lease-owned-slot-state/plan.md`. Managed plan
  `fb707bdd-7acd-4bb4-b78f-c860a495e2f0`; revision 2 was approved 2026-12-10.
- **Follow-up choice:** create the phased implementation plan (submitted 2026-12-10).

## Incorporated decisions

- **Top rule: nothing waits for a person.** A slot that cannot be proved is rebuilt
  automatically. The only hold is a task slot whose completion archive could not be captured.
- **A slot owns only its prepared layer.** Every other ignored entry is deleted at return, for
  every owner, as whole top-level entries.
- **Dependencies stay in the slot**, trusted by the claim fingerprint and self-healing.
- **Checks use pooled warm slots**, with cleanup and rebuilds in the background.
- **Evidence comes only from registration.** Env files are detected in the main checkout and
  copied per lease with no configuration.
- **A proved check run's result stands.** A hand-back failure becomes a pool finding.
- **Rollout:** a preview flag, then default-on, then retirement of the per-file sweep, the Go
  scan and its allowlists.

## What the investigation changed

Each item below is a deliberate decision recorded against the source plan.

1. **Ordinals are never reused.** `reserveNew` allocates past a high-water mark. A rebuilt slot is
   replaced by a new slot at the next ordinal, not "at the same ordinal" as the source plan said.
   Capacity is freed when the row is deleted. (Phase 2.)
2. **Quarantined slots currently count toward the pool limit.** Making an archive-held slot not
   count requires changing that count. Phase 2 excludes all quarantined rows. Quarantined slots
   are by then either moments from rebuild or archive-held.
3. **Deleting ignored files is a new step.** Both reset paths run `git clean` without `-x`, so
   ignored files have never been deleted by reset. Phase 1 adds `deleteLeaseOutput` rather than
   changing clean flags.
4. **`ignoredSweepMode()` is shared with disposable checkouts.** The new flag gates only the
   native-slot paths. Disposable Git-provider checkouts keep their current sweep. (Phase 1,
   Phase 5.)
5. **A check's pinned HEAD is verified only at grant today.** Phase 2 adds a post-command proof,
   because "the run is proved" requires it.
6. **No "archive not captured" signal exists.** Phase 2 reuses `destroyTerminalQuarantines`'
   proof and records refusals in a new `held_reason` column.
7. **A bare repository has no main working checkout.** Phase 3 copies no env files for it.
8. **The repository's flag contract needs one pull request per stage.** Default-on and
   retirement are therefore their own phases.

## Sizing

Estimated non-test implementation lines added or materially changed: **1,300 to 2,000**. Phase 5
also removes about **2,600** lines. The estimate assumes:
- the new return path reuses the existing legacy reset branch;
- rebuilds reuse `removeSlotWithPolicy`, and replacements reuse ordinary acquisition;
- the UI work is limited to a button, a status line and a note.

| Phase | Estimate | Why it is its own phase |
| --- | --- | --- |
| 1 | 600-900 | The foundation: the flag, the layer record and the new return path form one vertical slice. Splitting the record from its consumer would leave a dead surface. |
| 2 | 450-700 | Rebuilds, capacity and check results change lifecycle rules in the allocator and the workflow engine. Combined with Phase 1, the pull request would exceed what one review can hold, and Phase 1 is safe on its own because failures still quarantine as today. |
| 3 | 120-200 | It copies secrets into slots, a separate security surface. It is independent of Phase 2 and can run concurrently. |
| 4 | under 50 | Required by `docs/feature-flags.md`: default-on is its own pull request and cannot be skipped. It also needs a soak period on the preview. |
| 5 | about 100 added, about 2,600 removed | Retirement is its own pull request by the same contract, and only after default-on has shipped. |

## Phases

| # | File | Direct prerequisites | May run concurrently with |
| --- | --- | --- | --- |
| 1 | `phase-1-lease-owned-return.md` | Planning PR | none |
| 2 | `phase-2-self-healing-slots.md` | Phase 1 | Phase 3 |
| 3 | `phase-3-automatic-env-files.md` | Phase 1 | Phase 2 |
| 4 | `phase-4-default-on.md` | Phases 2 and 3 | none |
| 5 | `phase-5-retire-per-file-sweep.md` | Phase 4 | none |

```mermaid
flowchart LR
  P0[Planning PR] --> P1[1 Lease-owned return]
  P1 --> P2[2 Self-healing slots and proved check results]
  P1 --> P3[3 Automatic env files]
  P2 --> P4[4 Default-on]
  P3 --> P4
  P4 --> P5[5 Retire per-file sweep]
```

**Merge order:** 1, then 2 and 3 in either order, then 4, then 5. Phases 4 and 5 are scheduled
disabled: the operator enables Phase 4 after using the preview, and Phase 5 after default-on has
shipped.

## Cross-phase contracts

| Contract | Owner | Consumers |
| --- | --- | --- |
| `LEASE_OWNED_SLOT_STATE_FLAG_ID = "lease-owned-slot-state"`, read live with `featureEnabled` | 1 | 2, 3, 4, 5 |
| `prepared_layer` column and `WorktreeSlotRow.preparedLayer` | 1 | 2, 5 |
| Layer = surviving previous layer ∪ (after − before) ∪ preserved paths. Order per lease: delete lease output, heal the layer, copy env files, `before`, setup and claim, `after` | 1 | 3 |
| `src/server/worktrees/lease-output.ts`: `listIgnoredTopLevel`, `deleteLeaseOutput` (descends only along layer paths nested in a collapsed entry) | 1 | 2, 3, 5 |
| Rebuildable-slot rule, `held_reason`, quarantined rows excluded from capacity | 2 | 4, 5 |
| A proved check run is never withheld; `handBack` on the result | 2 | 4, 5 |
| `src/server/worktrees/lease-env.ts`: `provisionEnvFiles`, called after `deleteLeaseOutput` and the layer heal, and before the `before` listing | 3 | 4, 5 |

## Requirement ownership

| Source-plan requirement | Phase |
| --- | --- |
| Prepared layer, whole-entry deletion for every owner, no per-file walk | 1 |
| Layer self-healing and Rebuild layer | 1 |
| Rebuild slots with unprovable state, only the archive hold remains, pool notice | 2 |
| Proved check result stands | 2 |
| Automatic env files with no configuration | 3 |
| Preview flag | 1 |
| Default-on | 4 |
| Retire the sweep, the Go scan and the allowlists | 5 |

## Final verification

Each phase runs its own focused tests, typecheck, lint, konsistent, build and the e2e specs it
touches. After Phase 4, the source plan's seven acceptance criteria are checked with the default
flag state. After Phase 5, the full suite passes with no flag involved.

## Audit

- All five phase files were checked against each other after drafting.
- Every source requirement and submitted choice has exactly one owning phase.
- Phases 2 and 3 share only Phase 1's contracts, so they merge in either order.
- One reconciliation was made: Phase 1 no longer forces `ignoredSweepMode()` off.
- Review round 1 on PR #2112 made three changes:
  - Phase 1 keeps preserved paths nested inside a collapsed ignored entry.
  - Phase 1 heals the layer before the `before` listing, so a reinstall is recorded.
  - Phase 5 removes the web flag gate and the e2e flag toggles.
