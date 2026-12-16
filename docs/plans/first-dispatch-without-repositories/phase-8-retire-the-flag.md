# Phase 8: Retire the flag

## 1. Outcome

Cloning from GitHub is permanent: the `repository-clone` flag and its off paths are deleted, so
the code has one behaviour. The third flag pull request of `docs/feature-flags.md`.

## 2. Entry criteria

Phase 7 merged and shipped in a release (`docs/feature-flags.md`: "Do not skip the default-on
release"). **Not scheduled:** a task would start the moment phase 7 merges; schedule this phase by
hand after that release.

## 3. Scope and non-goals

In scope: delete the definition, append the id to `RETIRED_FEATURE_FLAG_IDS`, remove every gate and
off path typecheck then identifies, and remove off-state tests and flag documentation. Not in
scope: behaviour changes.

## 4. Findings and inherited contracts

- Retirement follows `docs/feature-flags.md` ("Three pull requests per flag", step 3). Removing a
  flag deletes its gates; an unknown id is never resolved as on.
- Gated surfaces: phase 2's routes and `requireFeature`; phases 3 to 5's dashboard checks; phase 6's
  preview message; phase 1's flag-off notes, which become dead once the card and the clone row are
  unconditional.

## 5. Implementation steps

1. Delete the `repository-clone` entry and append `"repository-clone"` to
   `RETIRED_FEATURE_FLAG_IDS` in `src/shared/feature-flag-registry.ts`.
2. Run `npm run typecheck`; remove each gate it reports and the off paths behind them, including
   phase 1's Repo empty note and slug note where phases 3 and 4 now always replace them.
3. Remove off-state tests, including the flag-off note cases phase 7 pinned in
   `e2e/specs/first-run-empty-states.spec.ts`; keep every behaviour test.
4. Remove the flag's row from `docs/feature-flags.md` and the word "preview" from the guides.

## 6. Data, API and compatibility

Stored choices for the flag disappear on the next flag write, as for every retired flag. No route
or data changes.

## 7. Tests and verification

`npm run typecheck`, `npm run lint`, `npm run konsistent`, `npm run build`, `npm run smoke`, the
touched test files alone with the preload, and the phase 3 to 5 specs alone. CI runs the suites.

## 8. Merge and exit criteria

No reference to the flag id remains outside `RETIRED_FEATURE_FLAG_IDS`; CI is green.

## 9. Downstream handoff

None. Later changes treat cloning as permanent behaviour.

## 10. Cross-phase audit

- Against phase 1: its notes are removed only where an unconditional surface now covers the same
  state; the disabled-button reasons and the banner deep link stay.
- Against phase 7: requires its release, and removes the flag-off note cases phase 7 pinned in phase
  1's spec.
