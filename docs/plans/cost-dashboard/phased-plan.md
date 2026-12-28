# Cost dashboard: phased implementation

Source: [plan.md](plan.md), which holds the approved goal and every operator decision. Five phases, one pull request each, all in this repository.

## Phases

| Phase | Outcome | Needs | Estimate, without tests |
| --- | --- | --- | --- |
| [1. Record more with each charge](phase-1-record-more.md) | Every new charge carries its effort, judge, task and PR; background calls are recorded | None | 1,000 to 1,300 lines |
| [2. Summary tables](phase-2-summary-tables.md) | Cost by day, task and PR is stored, current and kept forever | 1 | 1,500 to 1,800 |
| [3. Dashboard](phase-3-dashboard.md) | Settings > Cost shows and slices it | 2 | 2,100 to 2,500 |
| [4. Insights and figures](phase-4-insights-and-figures.md) | Five insight cards; top bar, Ship log and Line use the new figure | 3 | 600 to 700 |
| [5. Agent tool and export](phase-5-agent-tool-and-export.md) | Agents can ask about cost; telemetry carries judge, effort and PR size | 3 | 500 to 600 |

```mermaid
flowchart LR
  P1[1. Record more] --> P2[2. Summary tables] --> P3[3. Dashboard]
  P3 --> P4[4. Insights and figures]
  P3 --> P5[5. Agent tool and export]
```

Phases 4 and 5 can run at the same time and merge in either order. Every phase also waits for this planning pull request to merge.

## Why five

The whole feature is about 5,700 to 6,900 lines without tests, too much for one reviewable change.

- **1 is separate from 2** because detail that is not recorded is lost for good, and past judge runs can be matched only while workflow history lasts. It should not wait for the summary tables.
- **2 is separate from 3** because its risk is correct totals under migration, repricing and deletion. That needs its own review, without a large interface change beside it.
- **3 is one phase** because routes without a page, or a page without routes, would leave a dead surface.
- **4 is separate from 3** because it changes three existing surfaces and adds judgement rules, on top of what is already the largest phase.
- **5 is separate from 4** because it changes an exported telemetry contract that outside dashboards rely on. The two share no files of substance.

## What the code showed

- Spend reaches the ledger through five writers in `src/server/db.ts`. Headless runs are keyed by role in `note_key` and by run id in `window_end_ns`, so `spend_context` can use the same pair as its key.
- A Claude telemetry row can be updated later with a newer time, so a charge can move to another day. `cost_day` has to follow it.
- Deleting a task deletes its conversation and PR links. The summary tables therefore keep their own copy.
- Retention deletes `workflow_runs`, the only link from a run to its workflow. The summary tables therefore store the workflow itself, and its name.
- `runJob` and `runJobStructured` in `src/server/llm/jobs.ts` pass no role. The ensemble evaluator in `src/server/index.ts` calls the runner directly with the `ensemble-comparison` job's settings, so it needs the role too.
- The three workflow context calls all run as the `workflow-context` job. One role covers them, with the purpose kept in the context block.
- `reportInspectorSpend` in `src/server/workflows/repository-review.ts` runs only for `inspector_review`, so judges that read the repository are not recorded today.
- `src/server/fleet-usage-totals.ts` already keeps trigger-based totals for the top bar. They stay as they are. The new tables answer different questions, and a test holds the two totals equal.
- Saving the existing `cost` settings can edit `~/.claude/settings.json`. The two new settings therefore use their own `costDashboard` entry.

## Contracts between phases

1. **Only phases 1 and 2 change the database schema.** Phase 2 creates `cost_prs.exported_at` for phase 5.
2. **Phase 1 owns** the spend roles, `LlmSpendContext`, `spend_context`, and `usage_ledger.effort` and `effort_source`. Link types are `exact` and `matched`; phase 2 adds `shared`.
3. **Phase 2 owns** `src/shared/cost-parts.ts` (parts, size bands, path rules and their defaults), every `cost_*` table, `spend_shares`, `cost_day`, and the refresher in `src/server/cost-summary/`.
4. **Phase 3 owns** `src/shared/cost-query.ts`, the read worker, the `/api/cost/` read routes, the `cost-dashboard` flag and the `costDashboard` settings. Phases 4 and 5 read through its query module and write no SQL of their own against the summary tables, except phase 5's `exported_at` mark.
5. **The `cost_*` tables are enough on their own.** Phases 3 to 5 never read `usage_ledger`, `spend_context` or workflow tables, because those are pruned.
6. **Phase 4 asks** the developer about a What's new card. No other phase does.
7. Dollar figures are always called API-equivalent estimates. Missing prices are shown as missing, never as zero.

## Who owns each requirement

| Requirement | Phase |
| --- | --- |
| Effort, judge, workflow, round, verdict, task and PR on each new charge | 1 |
| Background calls recorded; missing price added; past judge runs matched | 1 |
| Parts, allocation, planning split, work stream moves, PR lines and size | 2 |
| Past effort, past PR sizes, shared Inspector and Foreman spend | 2 |
| Kept forever, no double counting, benchmark | 2 |
| Workflow and judge names, and estimated marks, that outlast the raw records | 2 |
| First screen, filters, breakdown, reviews, PR list, reconciliation, data quality | 3 |
| Provider, model, effort, judge, workflow, stream, size and cost-per-line views | 3 |
| Editable size limits and ignored patterns; preview flag; popover link | 3 |
| Insights; the three switched figures | 4 |
| `cost_report`; exported judge, effort and PR size | 5 |

## Final check

When 4 and 5 have both merged, one person or agent opens the dashboard on a real database copy and confirms: total spend equals the top bar's total for the same day; Where the money went adds up; one recent PR's cost matches its session, review and Foreman charges; and the three switched figures equal the dashboard's 7-day value.

## Cross-phase audit

Checked after writing each phase and again over the full set, 2026-12-27.

- `exported_at` moved from phase 5 to phase 2, so that phases 4 and 5 can merge in either order without competing migrations.
- Phase 5 depends on phase 3, not phase 2 as first drafted, because the tool reuses its query module.
- Path and size defaults moved to phase 2, which classifies lines. Phase 3 only makes them editable.
- Reviews of a planning task's own PR follow the planning rule, not the rule for a charge with its own PR. Phase 2 states the order.
- `cost_links` was added so that deleting a task cannot unlink its cost.
- Revision 4, after GitHub Inspector's review: `cost_daily` gained the workflow and `effort_source`, and `cost_names` was added. Every dashboard filter was then traced to a stored `cost_*` column.
- Every source requirement above has exactly one owner.
