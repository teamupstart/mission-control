# Phase 4: Promote the unstarted-workflow safety net to default-on

Part of [phased-plan.md](phased-plan.md). Source: [plan.md](plan.md), sections 4 (rollout
decision) and 6.

## 1. Outcome

The `foreman-workflow-auto-submit` flag moves from `preview` to `default-on`. Every operator
then gets the notice, the countdown and auto-submit, with the `autoSubmitUnstartedWorkflows`
setting on and **Hold** available.

## 2. Entry criteria and dependencies

- Phase 3 has merged.
- A soak period has passed. The operator decides its length when releasing this task.
- During the soak, no double-run or wrong-run reports were tied to auto-submit. Check this in
  `foreman.log` using the Foreman-origin lines only: `auto_submitted` decisions and `refused`
  lines with origin `foreman`. Operator clicks record `operator_submitted` and are not part of
  this check.
- If the soak shows a defect, fix it in its own pull request first.

## 3. Scope and non-goals

In scope:
- the flag stage in `src/shared/feature-flag-registry.ts`;
- the docs that describe it as preview;
- any default-state test or spec that asserts the flag's stage.

Non-goals:
- Retiring the flag (a later stage under `docs/feature-flags.md`).
- Changing the setting default.
- Any behaviour change.

## 4. Repository findings and inherited contracts

- `docs/feature-flags.md` defines the preview → default-on → retirement stages and their test
  expectations.
- The setting key `foreman-auto-submit-unstarted-workflows` and its default `true` come from
  Phase 3. Do not change them.

## 5. Implementation steps

1. Set `stage: "default-on"` for `foreman-workflow-auto-submit`.
2. Update `docs/foreman.md`, `docs/workflows.md` and the flag list so the net is no longer
   described as a preview.
3. Update tests that pin flag stages or fresh-install defaults, for example
   `e2e/specs/fresh-install-defaults.spec.ts`, if it lists preview flags.
4. Ask the developer "Should this feature get a 'what's new' card?" (AGENTS.md). Only on yes,
   add one entry to `src/server/whats-new-registry.ts` with a new id, the shipping version,
   the flag id, a title and a one- or two-sentence body.

## 6. Tests and verification

- The flag registry unit tests.
- Any defaults spec touched, run by name.
- `npm run typecheck`, `npm run lint`, `npm run konsistent`, `npm run build`.
- `e2e/specs/workflow-unstarted-inbox.spec.ts` with the flag left at its default (no
  explicit enable).

## 7. Merge and exit criteria

- On a fresh install, a bound artifact-only completion shows the row and auto-submits after
  the grace, with no flag toggling.
- CI is green.

## 8. Downstream handoff

This is the last phase of this plan. A future retirement removes the flag gate and leaves the
setting as the only switch.

## 9. Cross-phase audit

- Checked against Phases 1-3. It changes only the flag stage and documentation.
- Every source requirement is owned by Phases 1-3, as listed in `phased-plan.md`.
