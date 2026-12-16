# Phase 7: Default-on and docs

## 1. Outcome

Cloning from GitHub becomes the default: untouched installs get the first-run card, the Repo
field's clone row, the GitHub group and `mctl clone`; an explicit off stays off. The user guides
describe the whole first run. This is the second of the three flag pull requests
`docs/feature-flags.md` requires.

## 2. Entry criteria

Phases 5 and 6 merged (and so 1 to 4), and the preview has soaked: no open defect against phases
2 to 6.

## 3. Scope and non-goals

In scope: the stage change, tests of the default behaviour, and the docs. Not in scope: removing
the flag (phase 8), new behaviour.

## 4. Findings and inherited contracts

- Stage changes follow `docs/feature-flags.md` ("Three pull requests per flag", step 2): test the
  default behaviour without enabling the flag first.
- Docs that describe today's first run: `docs/setup.md#repositories` (the target of Setup's
  required-row link, `INDEXED_REPOSITORIES_INFO`), `docs/setup-guide.html`,
  `docs/dispatch-and-backlog.md` (the Repo field), `docs/configuration.md` (phase 2's preview
  section), `docs/headless-mode.md` (phase 6's section), and the flag's row in
  `docs/feature-flags.md`.

## 5. Implementation steps

1. Move `REPOSITORY_CLONE_FLAG_ID` to `stage: "default-on"` in
   `src/shared/feature-flag-registry.ts`.
2. Update the default-behaviour tests: the route tests and one Playwright spec from phases 3 to 5
   run without enabling the flag; keep one explicit-off case each. Phase 1's
   `e2e/specs/first-run-empty-states.spec.ts` asserts the Repo empty note and the slug note, which
   the card and the resolve row replace while the flag is on, so its note cases switch the flag off
   explicitly; its disabled-button, fleet and banner cases need no flag.
3. Docs: `docs/setup.md#repositories` explains the card, the clone folder rule and the trust box;
   `docs/setup-guide.html` matches; `docs/dispatch-and-backlog.md` describes the Repo field's
   clone row and GitHub group; `docs/configuration.md` drops "preview" and keeps the guard rails
   and the caller rule's limit; `docs/feature-flags.md` records the stage.
4. Run `scripts/check-doc-links.mjs` for the touched docs.

## 6. Data, API and compatibility

No route or stored data changes. Installs that switched the flag off keep it off.

## 7. Tests and verification

The updated route tests alone with the preload; the default-behaviour Playwright spec and
`e2e/specs/first-run-empty-states.spec.ts` alone after `npm run build`; `npm run typecheck`, `npm run lint`, `npm run konsistent`; the doc-link check.

## 8. Merge and exit criteria

A fresh fixture install with no repositories shows the card without touching flags; docs match the
behaviour; CI is green.

## 9. Downstream handoff

Phase 8 deletes the flag after a release that ships this stage. Nothing here may depend on the flag
being removable.

## 10. Cross-phase audit

- Against phases 2 to 6: only their gates' default changes; no behaviour changes.
- Against phase 1 (corrected after GitHub Inspector round 1): its code is never gated, but its
  spec's note cases assume the flag is off, which stops being the default here; step 2 pins them to
  the flag being off.
