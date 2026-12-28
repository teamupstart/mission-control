# Phase 4: Insights and existing figures

Part of [phased-plan.md](phased-plan.md). Goal and decisions: [plan.md](plan.md).

## Outcome

The dashboard points out what is worth looking at, with the numbers behind it. The top bar popover, Ship log and Line show the same cost per merged PR as the dashboard.

## Entry and dependencies

Phase 3 has merged. Independent of phase 5; either may merge first.

## Scope

In: five insight rules, their cards, and the switch of three existing figures behind the `cost-dashboard` flag.

Not in: week-over-week insights, budgets, alerts, the agent tool or exported telemetry. No schema change.

## What is there now

- Phase 3 left a slot for insights between the headline and the breakdown.
- `costPerPrToday` in `src/shared/cost.ts` divides today's spend by PRs adopted today. It is used in `src/web/components/SpendChip.tsx`, `src/web/components/ShipLogPage.tsx` and `src/server/line-summary.ts`.
- The cost state is polled every four seconds, so it must not trigger a query.

## Steps

1. **Rules.** Add `src/server/cost-summary/insights.ts` with one pure function per rule in the Insights table of `plan.md`. Each takes query results and returns a finding, its counts, the figures compared and a filter to apply, or nothing.
2. **Data used.** Effort, model and judge rules use only `exact` and `matched` links, never `shared`. The effort rule accepts recorded and estimated effort, and says when some is estimated. PRs with no coding cost are left out of the effort and model rules. Repair rounds and outliers mark the card as estimated when shared spend is included.
3. **Period.** Insights use the page's filters, but never fewer than 90 days, and say so on the card.
4. **Route and cards.** Add `GET /api/cost/insights` through the read worker. Show up to five cards, largest dollar effect first. Say it is a pattern and not proof of cause. Clicking a card applies its filter. With no findings, show one line saying there is not enough data yet.
5. **Seven-day figure.** After a refresh, and at most once a minute, the daemon computes cost per merged PR for the last 7 days through the phase 3 query module, using the default parts, and keeps it in memory. Add it as a nullable field on the fleet cost state.
6. **Switch.** Add one shared function that chooses the figure and label for all three surfaces. Flag on: the 7-day value, labeled "per merged PR, 7 days". Flag off: today's value and label. Show nothing when no PR merged or the value is unknown. Never fall back from one definition to the other without changing the label.
7. **What's new.** Ask the developer once whether this feature gets a What's new card. Only if they say yes, add one entry to `src/server/whats-new-registry.ts` tied to the flag.

## Tests

- Each rule at, below and above its minimum and its threshold, with ties, missing prices, shared spend and PRs with no coding cost.
- The shared figure function: flag on and off, no merged PRs, unknown value.
- The poll reads the stored value and runs no query.
- Extend `test/spend-chip.test.ts` and the Line summary and Ship log tests.
- Playwright: a card appears and applies its filter; no findings; all three surfaces equal the dashboard's 7-day headline with the flag on and keep today's wording with it off. Extend `ship-log`, `line-strip` and `cost-chip` specs.
- Then `typecheck`, `lint`, `konsistent`, `build` and `smoke`. Look at the cards in both themes and attach screenshots to the pull request.

## Merge and exit criteria

No card appears below its minimum. The three figures equal the dashboard. Docs updated: `docs/ui.md`, `docs/sessions.md`, `docs/feature-flags.md`.

## Handoff

When the flag is later retired, `costPerPrToday` and the old wording go with it. Phase 5 does not depend on anything here.

## Audit record

- 2026-12-27: checked against phases 1 to 3. The 7-day figure uses the phase 3 query module, so it cannot drift from the page.
- 2026-12-27: named as the phase that asks about the What's new card, because phases 4 and 5 can merge in either order.
