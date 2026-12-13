# Phase 7: Retire the flag

## 1. Outcome

Trusted folders become unconditional: the `trusted-folders` flag and every gate and off path it
guards are removed, per the third pull request in `docs/feature-flags.md`.

## 2. Entry criteria

Phase 6 merged **and** a release has shipped with the flag at `default-on`, so operators had a
release in which they could turn it off. This phase is deliberately not scheduled with the others;
the operator schedules it once that release has soaked.

## 3. Scope and non-goals

In scope: the flag definition, its gates, off-state tests and flag-specific documentation.
Not in scope: behavior changes. Flag-off rendering of the dispatch door is the one off path whose
removal changes what an operator sees, and that is intended.

## 4. Findings and inherited contracts

- Retirement procedure: delete the definition, append the id to `RETIRED_FEATURE_FLAG_IDS`, run
  typecheck, remove each gate and off path it reports (`docs/feature-flags.md`).
- Gates added by phases 2 to 6: `requireFeature(TRUSTED_FOLDERS_FLAG_ID)` on the folder,
  repository and offer routes; `useFeatureFlag("trusted-folders")` in TrustPanel, the Workflows
  settings hint, the dispatch form, the Setup offer card; the search control's `featureFlag`; the
  seeding call.
- Specs pinned to the flag-off path in phase 6 step 6: `dispatch-live-delivery-trust-link`.

## 5. Implementation steps

1. Remove the `FEATURE_FLAGS` entry and `TRUSTED_FOLDERS_FLAG_ID`; append `"trusted-folders"` to
   `RETIRED_FEATURE_FLAG_IDS`.
2. Fix every typecheck error by deleting the gate and keeping the on path.
3. Delete off-state tests (flag-off 404s, the flag-off case in `trust-folders`) and keep the
   on-state tests. Delete `dispatch-live-delivery-trust-link`,
   which phase 6 pinned off: with the flag gone the card always replaces the **Grant it in Trust**
   door for `workflow-repo-trust`, and `dispatch-trust-card` covers that path.
4. Remove flag wording from `docs/configuration.md` and the other guides phase 6 updated.

## 6. Data, API and compatibility

Stored flag choices for this id disappear on the next flag write. No data migration.

## 7. Tests and verification

`npm run typecheck`, `npm run lint`, `npm run konsistent`, the unit files phases 2 to 6 added (run
alone with the preload), `npm run build`, and the trusted-folder, dispatch-trust-card and defaults
specs.

## 8. Merge and exit criteria

No reference to the flag id remains outside `RETIRED_FEATURE_FLAG_IDS`; CI green.

## 9. Downstream handoff

None. After this phase the feature is permanent.

## 10. Cross-phase audit

- Against phases 2 to 6: the gate inventory in section 4 lists every gate they add; each phase
  routes its gate through the one flag id, so typecheck finds them.
