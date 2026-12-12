# Phase 4: Make lease-owned slot state the default

Source: `docs/plans/lease-owned-slot-state/plan.md` (approved revision 2). Index:
`docs/plans/lease-owned-slot-state/phased-plan.md`.

## Outcome

Every Mission Control install uses lease-owned slot state without opting in. An operator who
explicitly turned the flag off keeps it off.

## Entry criteria

- Phases 2 and 3 have merged. Phase 1 is a transitive prerequisite.
- The preview has been used on the operator's own machine. The task is scheduled disabled for
  this reason and is enabled when the operator is ready.

## Scope and non-goals

- In scope: changing the flag's stage, default-state tests, and docs.
- Out of scope: removing any gate or flag-off branch, which is Phase 5.

## Repository findings

`docs/feature-flags.md` requires a separate pull request for each stage, and the default-on
stage may not be skipped. The stage lives on the definition in
`src/shared/feature-flag-registry.ts`. Stored explicit choices in app config `featureFlags`
survive a stage change.

## Implementation steps

1. Change `LEASE_OWNED_SLOT_STATE_FLAG_ID`'s definition to `stage: "default-on"`.
2. Update tests that rely on previews being off by default, so they set the flag explicitly. The
   test suite defaults previews off, but default-on flags on.
3. Add a test that a fresh state home returns slots under the new model without enabling
   anything, and that an explicit off choice keeps the sweep path.
4. Update the shipped-flags row in `docs/feature-flags.md` and move the lease-owned section of
   `docs/worktrees-and-checks.md` out of "preview".

## Tests and verification

- Run `test/feature-flags.test.ts`, the worktree and check tests touched by Phases 1 to 3, and
  `e2e/specs/feature-flags.spec.ts`.
- Run `npm run typecheck`, `npm run lint`, `npm run konsistent`, `npm run build` and
  `npm run test:e2e`.

## Merge and exit criteria

- With the default state, acceptance criteria 1 to 7 of the source plan hold.

## Downstream handoff

Phase 5 retires the flag after this stage has shipped.

## Cross-phase audit record

- Checked against Phases 1 to 3: none of them hard-code the preview stage, and all read the flag
  live.
