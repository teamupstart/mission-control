# Phase 3: Dashboard

Part of [phased-plan.md](phased-plan.md). Goal and decisions: [plan.md](plan.md).

## Outcome

With the preview on, Settings > Cost opens on cost per merged PR and lets a person filter and break it down by provider, model, effort, judge, workflow, work stream, repository, task type and PR size.

## Entry and dependencies

Phase 2 has merged. It supplies the summary tables, generation number, status read and `src/shared/cost-parts.ts`.

## Scope

In: the query contract, read worker, routes, flag, both tabs, all page sections except insight cards, the two settings, and the popover link.

Not in: insight rules, the three existing per-PR figures, the agent tool or exported telemetry. No schema change.

## What is there now

- `src/server/workflows/reader.ts` and its worker are the pattern for reads off the main thread. `package.json` has one bundle script per worker.
- `CostSettingsPanel` renders at `case "cost"` in `src/web/components/SettingsPage.tsx`. `SetupTabs.tsx` is the closest tab precedent, including jumps from Settings search.
- `/api/cost/config` already serves today's cost settings and stays as it is.
- Settings search entries live in `src/shared/settings-controls.ts`, stored values in `src/shared/app-config-entries.ts`, flags in `src/shared/feature-flag-registry.ts`.
- There is no chart library. Existing charts are inline SVG.

## Steps

1. **Query contract.** Add `src/shared/cost-query.ts`: a Zod schema for period, date basis, filters, parts and up to two dimensions, plus result types. Each dimension maps to a fixed SQL fragment on the server. Every result carries unpriced and estimated shares.
2. **Query module.** `src/server/cost-summary/query.ts` builds the overview, breakdown, reviews, PR list, reconciliation and data quality from the `cost_*` tables only. Workflow and judge names come from `cost_names`. Follow "What the per-PR columns mean" and "How cost is assigned" in `plan.md` exactly: cost is lifetime cost of PRs merged in the period, and every merged PR counts. Limit a breakdown to 200 rows plus Other. Return a missing price as missing, not zero.
3. **Worker and routes.** Add the reader and worker, its bundle script, and `GET` routes for `overview`, `breakdown`, `prs` and `status` under `/api/cost/`. Cache by query and generation. Return the standard unavailable response while the flag is off.
4. **Flag.** Register `cost-dashboard` as a preview with session access read-write.
5. **Settings.** Add a `costDashboard` config entry with `sizeBands` and `ignoredPaths`, validated so low is below medium. Declare both keys, access policy, search entries and backup behavior. Changing patterns marks every PR for reclassification. Changing limits needs no recalculation.
6. **Tabs.** Dashboard and Settings. The Settings tab holds today's panel unchanged. A search jump to an existing cost control opens the Settings tab. With the flag off, the page looks as it does today.
7. **Page.** Build the sections in the order in `plan.md`, leaving the Insights slot out until phase 4. Keep filters in the URL. Mark figures that include estimated spend, and offer a filter to hide it. A matched or shared link marks any figure it feeds that depends on the link. Estimated effort marks only figures grouped or filtered by effort, because the cost itself is exact. Name every unpriced model under Data quality. Hide the work stream dimension while its own preview is off.
8. **Charts.** One small stacked weekly bar component and one share bar, both SVG, with a table view and text labels so color is never the only signal. Check both themes and a narrow window.
9. **Popover link.** Add Open cost dashboard to the spend popover while the flag is on.

## States to design

Loading, no charges yet, no merged PRs in the period, history still filling with its progress, a filter that matches nothing, a failed read with Retry, and unknown PR size.

## Tests

- Query tests on a small known data set: headline, median, each dimension, two dimensions, Other, planning on and off, documentation-only PRs, PRs with no coding cost, unpriced rows, estimated effort and links with the filter that hides them, and a reconciliation that adds up.
- Route tests: bad input, flag off, cache reuse and refresh after a new generation.
- Settings and flag tests that the registries already require.
- `e2e/specs/cost-dashboard.spec.ts`: open the tab, read the headline, filter, break down by two dimensions, switch Planning on, open a PR, edit size limits, empty and filling states, the popover link, and the flag off. Seed through the existing daemon database fixture.
- `npm run test:e2e` for the new spec plus `cost-chip`, `cost-managed-policy` and `a11y-settings`. Then `typecheck`, `lint`, `konsistent`, `build` and `smoke`.
- Look at the page in both themes and attach screenshots to the pull request.

## Merge and exit criteria

The headline equals a hand calculation on the test data, reconciliation always adds up, reads meet the budget in `plan.md` on the phase 2 benchmark, and the flag off leaves today's page unchanged. Docs updated: `docs/ui.md`, `docs/sessions.md`, `docs/feature-flags.md`.

## Handoff

Phases 4 and 5 read through `query.ts` and `cost-query.ts` and may add functions, but must not change what an existing field means. Phase 4 fills the Insights slot between the headline and the breakdown.

## Audit record

- 2026-12-27: checked against phases 1 and 2. No new column is needed: `cost_daily` carries the workflow id, `effort_source` and link type, which give the workflow breakdown and the estimated share.
- 2026-12-27: settings use a separate `costDashboard` entry, so editing them cannot rewrite the Claude settings file.
