# Phase 5: Default-on

## Outcome

Session-scoped skills become the default for every installation: the `session-scoped-skills` flag moves to `default-on`. The documentation records that this reverses the earlier global-install decision, and the superseded plans point here.

## Entry criteria

- Phase 4 has merged. The task is released at that merge, before any soak, because a task dependency cannot express a soak.
- **Soak gate.** First, before changing anything, file an attention-inbox question with `request_input`: has the preview run with the flag on, without regressions, long enough to make it the default? End the turn and wait for the answer.
  - Only an answer that the soak is complete unlocks the implementation steps.
  - Any other answer, or a dismissal, means: change nothing, report that the phase is waiting on the soak, and stop.

## Scope

- The flag's stage.
- The reversal narrative in `docs/skills-and-settings.md`, including the "Skills (every session, mixed reload behavior)" section and the "blast radius is the point" bullet.
- The capability rows in `docs/harnesses-and-terminals.md`.
- README mentions.
- Status notes in `docs/plans/custom-skills/plan.md` (Scope and Blast radius rows) and `docs/plans/default-on-optional-skills/plan.md` (product rule 6), each pointing to `docs/plans/session-scoped-skills/plan.md`.

**Non-goals:** removing the flag (the deferred follow-up), and behaviour changes beyond the default.

## Repository findings and inherited contracts

- Flag stages are defined in `src/shared/feature-flags.ts`. An explicit stored `false` override still wins over `default-on` (`resolveFeatureFlag`), so an operator who opted out stays out.
- Inherits all behaviour from Phases 1 to 4 unchanged.

## Implementation steps

1. Change the flag's stage to `default-on` in `src/shared/feature-flag-registry.ts`.
2. Rewrite the Skills documentation to describe session delivery, the switch, per-harness reload, and what was given up.
3. Add the status notes to the two superseded plans.
4. Update the `skills-default.spec.ts` copy expectations, and any test that assumed the flag was off by default.
5. Release note text for the PR: "Mission Control skills now load only in sessions Mission Control starts; turn on Also install for sessions Mission Control didn't start to restore the old behaviour."

## Tests and verification

Run `node scripts/check-doc-links.mjs`, the flag registry tests, `skills-default.spec.ts`, `typecheck`, `lint` and `konsistent`.

## Merge and exit criteria

The tests pass, and a fresh installation with no stored flag override gets session delivery and no global links.

## Downstream handoff

The deferred retirement task removes the flag and its flag-off branch after a soak. Nothing else may depend on the flag after this phase.

## Cross-phase audit

- Owns the default-on stage of D10.
- Owns the reversal record required by the source plan.
- Revision 5: the soak is enforced by the inbox question in the entry criteria, not by the task dependency alone.
- No contract changes.
