# Managed session completion: implementation phases

## Source and decisions

The authoritative source is plan.md in this directory. The operator authorized scheduling after discussing timing. Cover managed SDK and terminal episodes, keep Kill for external taskless terminals, preserve recoverability across crashes, hold dependent work until its evidence qualifies, and retain future recovery diffs for a configurable period defaulting to 14 days. No historical orphan sweep.

## Sizing and sequence

Estimate 1,700 to 3,300 gross non-test lines across all layers, assuming reuse of Registry eviction, the durable task/PR binding model, terminal launch receipts, archive verification patterns and the repository-serialized cleanup queue. Phase 1 is roughly 700 to 1,350 lines, Phase 2 is 550 to 1,050, and Phase 3 is 450 to 900. Provider-specific exclusion may require a larger follow-up on unsupported filesystems; the required fallback is a visible hold. These ranges exclude fixture and documentation work.

## Direct merge dependencies

Planning PR → Phase 1 → Phase 2 → Phase 3. Each implementation task also depends directly on this planning session. No implementation phases run concurrently. All work is in mission-control. Production enrollment of checkout-owning episodes stays closed until Phase 3 proves a real supported configuration. Phase 1 and Phase 2 may use isolated test enrollment; episodes without owned checkouts remain independently eligible. Phase 2 consumes a real persisted end obligation plus same-generation verified shutdown and reconciled launch finality and history identity. Phase 3 consumes its verified recovery artifact. Splitting those boundaries lets reviewers test identity and replay independently before permitting destruction.

## Ownership and verification

Phase 1 owns the operator controls, enrollment, crash/launch arbitration, delivery settlement and post-eviction PR attribution. Phase 2 owns recovery capture, restoration, expiry, setting and scratch cleanup. Phase 3 owns provider claims, release accounting, native and disposable write exclusion, interrupted removal, and end-to-end tenant reuse. Each phase owns its migrations, flag behavior, documentation and focused tests. Phase 2 owns restore attempts through verified handoff, and defines the post-shutdown reader interface. Phase 3 supplies both the native and disposable Git detached-volume readers before production admission and rechecks authority separately for mutation. Phase 3 owns the admission probe for the dedicated-volume, guest-isolated Linux native pool. Its positive restore and reassignment demonstration is a release prerequisite. Final proof combines a reopened dependency, an independent restore and a safely reused or explicitly held checkout. The root’s Rollout and proof section is the full acceptance matrix.

## Audit

Intermediate releases remain operable: Phase 1 holds owned generations; Phase 2 can return verified recovery data while the lease stays held; Phase 3 authorizes return only after fresh guards succeed. No phase depends on a later schema. All UI-bearing phases use Claude Opus 5.5. Both recovery stages use configured/enforce as permitting modes; Phase 2 proves capture/publication with the isolated reader, and Phase 3 proves real return and capture-to-mutation mode switching. Report-only may record diagnostics but cannot publish availability or settle a pending return obligation, even if read-only inspection proves Git already reached the final target. Preserve any previously committed availability and release receipts; defer outstanding accounting. On transition to configured or enforce, recheck mode and identity under the serialization boundary and finish verified accounting without another Git mutation. Availability publication and its generation-specific release receipt commit together; subsequent tenants cannot overwrite that receipt before the original obligation settles. The shared fields are episode incarnation, end intent, repository and generation, capture identity, expiry and per-provider outcome. The single registry eviction path and daemon database ownership apply throughout.
