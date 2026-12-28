# Cost dashboard

Status: revision 4, 2026-12-27. All questions are answered and recorded in [Decisions](#decisions). The build is split into five phases in [phased-plan.md](phased-plan.md).

## Summary

Settings > Cost gets a dashboard that opens on one number: **what a merged pull request costs**, how that is moving, and what it is made of. From there every figure can be filtered and broken down by provider, model, effort, judge, workflow, work stream, repository, task type and pull request size.

Three things have to change to make that possible:

1. **Record more with each charge.** Today a charge knows its provider, model and tokens. It does not know its effort, which judge ran, or which pull request a review was for. Background calls are not recorded at all.
2. **Keep small summary tables** in the existing SQLite database, updated as charges arrive. The dashboard reads those and never scans the raw records.
3. **Store each pull request's size** once, when it merges or closes.

No new database, service or chart library is needed. All dollar figures stay API-equivalent estimates, never a bill.

## Decisions

Answers given by the operator.

| Question | Answer |
| --- | --- |
| Where summaries live | Summary tables in the existing SQLite database |
| What dollars mean | API-equivalent estimate only |
| What cost per PR includes by default | Coding, reviews and Foreman, without planning. Every part can be switched on or off |
| What counts as shipped | Merged PRs. Closed PRs are shown separately as unshipped cost |
| PRs opened by planning tasks | "Yes, count every merged PR" |
| Planning cost | Split evenly across the PRs that merged under the plan |
| Lines of code | Added plus removed, leaving out lockfiles and generated files, with an editable list of ignored patterns |
| Documentation lines | Shown separately. A documentation-only PR has no cost per line |
| PR complexity | "low up to 300, medium up to 1200, high above that", editable on the dashboard |
| Task moved to another work stream | Its cost moves with it, to its current stream |
| Background calls (titles, goals, workflow context, PR draft checks) | Record them and include them in every total, as overhead and not in PR cost |
| History | Everything recoverable, with matched data marked as estimated |
| Past Inspector and Foreman spend with no single PR | Share each run across the PRs active at that moment, marked estimated |
| How long daily summaries are kept | Forever |
| Insights | Built-in rules that show the numbers behind them. First set: effort, models, judges, repair rounds, outliers |
| Placement | Settings > Cost, with today's cost settings on a second tab. The top bar spend popover links to it |
| First screen | Cost per merged PR, its trend and what makes it up, with total spend beside it as a smaller figure |
| Slicing | Shared filters, plus a table that breaks down by any two dimensions |
| Per-PR figure in the top bar, Ship log and Line | Switch all three to the dashboard's cost per merged PR over the last 7 days |
| Extras | A read-only tool so agents can ask about cost. No CSV export, budgets or alerts |
| Exported telemetry | Add judge, effort and PR size to what is already exported |
| After this plan | Create a phased implementation plan |

The operator was also told these defaults and did not object: the page opens on the last 30 days; spending charts use the day money was spent, while cost per PR uses the week the PR merged; the dashboard sits behind a preview flag, but recording starts straight away; PR size counts code and test lines only; a task with several merged PRs splits its cost evenly across them.

## What is recorded today

Measured read-only on the operator's database: 269,000 charges over four months.

| Wanted | State today | What this plan does |
| --- | --- | --- |
| Provider, model, tokens | On every charge | Use as is |
| Task and PR for coding sessions | 96% of session cost traces to a task, 86% to a PR | Use as is; show the rest as work without a PR |
| Effort | Not on the charge. The last effort used is known for 99.5% of session cost | Record it with each charge; mark past values as estimated |
| Judge | Every judge is recorded under one shared name | Record judge, workflow, run, round and verdict; match past runs by finish time |
| PR for GitHub Inspector and Foreman | Known by the caller, then thrown away | Record it |
| Background calls | Eight background job types, including the workflow context and PR draft checks, are never recorded | Record each under its own name |
| Judges that read the repository | That path reports only Inspector reviews, so judge cost is missing | Report judge cost there too |
| Lines of code | Not stored | Read once from GitHub at merge or close |
| Price for `gpt-6.3-astra` | Missing, so 13% of charges show no cost, about 6% of total value | Add it: $8 input, $0.40 cached and $40 output per million tokens, with long-context rates of $16, $0.80 and $60 above 272,000 input tokens ([OpenAI pricing](https://developers.openai.com/api/docs/pricing), read 2026-12-27). Existing charges are repriced automatically |

## What the dashboard shows

Settings > Cost has two tabs, **Dashboard** and **Settings**. The dashboard is one page, in this order:

1. **Filters.** Period (7, 30 or 90 days, all, or custom), provider, model, effort, judge, workflow, work stream, repository, task type and PR size. Switches choose which parts count toward PR cost, including Planning. Filters live in the URL, so a view can be linked.
2. **Cost per merged PR.** The average, with the median and number of merged PRs beside it, a weekly trend stacked by part, and total spend as a smaller figure.
3. **Insights.** Up to five cards. Each states a finding, shows its numbers and applies the matching filter when clicked.
4. **Breakdown.** Pick any two dimensions. Columns: cost, share, cost per merged PR, median, cost per line, tokens and runs. Click a row to filter by it.
5. **Reviews.** Workflows in total, then each judge: reviews, cost, cost per review, share that failed and cost per failed review, by model.
6. **Pull requests.** A paged list with size, lines, rounds, models and cost by part. Outliers are marked.
7. **Where the money went.** Total spend split into merged PRs, closed PRs, open PRs, planning, work without a PR, reviews not linked to a PR, overhead and pipelines. Planning always has its own line here. The lines always add up to the total.
8. **Data quality.** Share with no price, share estimated, share not linked, merged PRs with no coding cost, and how far back history goes.

Charts are small inline SVG components, matching the existing dashboard. Every chart also has a table form for keyboard and screen reader use. Empty, loading, still-filling-history and flag-off states are designed, not left blank.

### What the per-PR columns mean

- For a property of the **PR** (size, repository, work stream, task type), cost per merged PR is the group's cost divided by the group's merged PRs.
- For a property of the **charge** (provider, model, effort, judge, workflow, part), it is the group's cost divided by **all** merged PRs in view, so the rows add up to the headline. A second column shows the average across only the PRs that used it.
- Cost per line is the cost of merged PRs divided by their counted lines. Documentation-only PRs are left out of both.

## How cost is assigned

Every charge belongs to exactly one part.

| Part | Contains | In cost per merged PR |
| --- | --- | --- |
| Planning | Everything spent on a planning task, including its own judges, Foreman and reviews of its own PR | Off by default |
| Coding | Every other session, with or without a task | Yes |
| Reviews | Workflow judges, GitHub Inspector reviews and replies | Yes |
| Foreman | Triage, review, verification, ship recovery and intent drafts | Yes |
| Overhead | Background calls, Foreman backlog work and voice form fill | No, totals only |
| Pipelines | ai-conductor runs | No, totals only |

Rules:

- **A merged PR's cost is everything spent on it, whenever it was spent**, not only spend inside the chosen period.
- **Every merged PR that Mission Control follows counts.** That includes PRs opened by planning tasks (5% of merged PRs) and PRs with no recorded coding session (about 9%). Both add to the count and little or nothing to the cost, so the average is lower than for coding PRs alone. Data quality shows how many there are.
- **A task with several merged PRs** splits its cost evenly across them. This is rare: 4 of 914 tasks so far.
- **Planning** splits evenly across the merged PRs of the tasks under the plan. As more of the plan merges, each PR's share falls. Until one merges, the cost sits on the plan's own merged PR, or stays unassigned if it has none.
- **Work stream** is always the task's current stream. Tasks without one appear as No stream.
- **Repository** comes from the task or PR. Charges with neither appear as No repository.
- **Size** uses counted code and test lines. On the last 400 merged PRs, the chosen limits give 120 low, 108 medium, 146 high and 26 documentation-only.

## Storage

| Option | Finding | Verdict |
| --- | --- | --- |
| Query the raw records live | 0.2 to 0.4 s per query today, 0.7 to 1.4 s at eight times the data | Too slow, and it blocks the daemon |
| **Summary tables in the current database** | About 1 ms today. With full judge and workflow detail: 16 ms for 90 days, 81 ms for a year, 255 ms for three years | **Chosen** |
| A second SQLite file | Same speed, but cannot update in the same transaction, and needs its own backup and migration | No gain |
| DuckDB | 2 to 6 ms on raw records, but adds a 66 MB native module and a second copy of the data | Not needed at this size |
| Prometheus and Grafana | Already optional here, but forbids per-PR and per-task labels | Cannot answer the main question |
| ccusage, ccgauge | Read local agent logs. No link to PRs, judges or tasks | Cannot answer the main question |
| Provider cost reports | Anthropic's needs an organization admin key and leaves out individual accounts | Does not cover this use |

**Corrections.** The first round of questions estimated 8,000 summary rows a year. That left out judge detail. The real figure is about 140,000 a year. Revision 3 gave the size after three years as 43 MB, which left out the workflow, run and task ids. With them it is about 140 MB. The timings above include both.

## Data model

All changes are additive. New columns and tables ship with a schema version bump and migration tests from the current version.

| Table | Holds |
| --- | --- |
| `usage_ledger` (existing) | New columns: `effort`, `effort_source` (recorded or estimated), and `cost_day`, the charge's local calendar day, stored so that a later time zone change cannot move it |
| `spend_context` | One row per headless run, keyed by role and run id: task, conversation, PR, workflow id and name, run, round, judge key and name, verdict, job, and how it was linked (exact or matched) |
| `spend_shares` | For past runs only: the conversations or PRs one run is shared across, and each share |
| `cost_daily` | The summary. One row per day, source, task or PR, part, provider, model, effort, effort source, workflow, workflow run, judge, round and link type, with cost, unpriced count, runs, tokens, and pass and fail counts |
| `cost_names` | The latest display name of each workflow and judge. Survives deletion of workflow history |
| `cost_tasks` | Title, type, repository, plan and work stream for each task. Survives task deletion |
| `cost_links` | Which conversations and PRs belong to which task. Survives task deletion |
| `cost_prs` | Repository, number, title, state, merge or close time, per-file line counts, and counted code, documentation and ignored lines |
| `cost_allocations` | Which share of a task's cost, or a plan's cost, belongs to which PR |
| `cost_dirty` | Which days, tasks and PRs need recalculating |

Moving a task to another stream, renaming it or merging its PR changes one of the small tables, never the daily rows. Per-file line counts are kept so that editing the ignored patterns or size limits takes effect without asking GitHub again.

**The dashboard needs only the `cost_*` tables.** Every filter, name and estimated mark is stored there, so all of them keep working after the raw records (180 days) and the workflow history (30 days by default) are deleted.

One shared map assigns every spend role to a part. It is exhaustive by type, so a new role cannot be added without choosing one.

## Keeping summaries current

```mermaid
flowchart LR
  A[Sessions, judges, Foreman, Inspector, background calls] -->|charge with task, judge, effort and PR| B[(usage_ledger and spend_context)]
  B -->|marks the day as changed| R[Refresher in the daemon]
  R -->|recalculates that day| C[(cost_daily, cost_names)]
  G[GitHub, once per merged or closed PR] -->|per-file line counts| D[(cost_prs, cost_tasks, cost_allocations)]
  C --> W[Read-only worker thread]
  D --> W
  W --> U[Dashboard]
  W --> M[cost_report agent tool]
```

- **Mark, then recalculate.** A small database trigger marks a source and day as changed. About two seconds later the refresher recalculates that day from the raw rows and replaces it in one transaction. Repeats, corrections and repricing are therefore safe.
- **No double counting.** The refresher applies the same rule the fleet total uses today to skip a session record that duplicates a reported headless run.
- **Small batches.** Each batch aims for under 10 ms and yields to the daemon between batches.
- **Old records.** Raw records are still deleted after 180 days. Before deleting a day, the daemon finishes any pending work for it and seals it. Sealed days are never recalculated or removed, so deleting raw records cannot lower a total.
- **One writer.** Only the daemon writes. The Foreman worker keeps reporting over its existing route.

## New recording

- Spend reports gain an optional context block: task, conversation, PR, workflow, workflow run, round, attempt, judge and job. It is additive, so a Foreman worker from an older or newer build still reports. A report without it is stored as not linked.
- Every background job type maps to its own spend role through an exhaustive map. New roles are appended to the existing list, never reordered.
- Coding charges store the effort in force when the turn ran, from the Codex rollout or the Claude session.
- Workflow judges store their verdict against the run when it lands.
- When the existing PR check first sees a PR merged or closed, one follow-up request reads its files and line counts, following pages past 100 files. It reuses the existing GitHub client and retry timing. There is no second poller.

Totals rise slightly once background calls are recorded. The top bar popover groups them as one Background calls line.

## History

History fills in the background after the update, in steps that resume after a restart. The dashboard shows progress and stays usable.

1. Match past judge runs to stored review calls by finish time and provider. 74% match exactly one call. The rest use the model to break ties, and any still unclear stay under an Unknown judge.
2. Fill `cost_day` and the last known effort on past charges. Effort is marked estimated.
3. Fetch sizes for about 980 past PRs in small batches.
4. Share past GitHub Inspector and Foreman spend, about 14% of recorded cost, evenly and mark it estimated. An Inspector run is shared across the PRs being reviewed at that moment, which exist for 97% of runs. A Foreman run is shared across the sessions charged in the five minutes before it, which exist for 99% of runs, and reaches a PR through each session's task. The rest stays not linked. Averages stay fair, but a single past PR's review cost is approximate.

Matching runs first, because workflow history is pruned over time (30 days by default). Insights that compare models, effort or judges use only exact links or a single match, never shared spend.

## Reading and speed

- Reads run in a read-only worker thread, following `src/server/workflows/reader.ts`: one queue, closed when idle.
- Routes under `/api/cost/` serve the overview, breakdown, PR list, insights and status. One Zod schema defines the period, filters, parts and up to two dimensions. Dimensions come from a fixed list, so no request text reaches the SQL.
- A breakdown returns at most 200 rows, then an Other row that keeps the total right.
- Results are cached until the refresher next changes a table. The page refetches when filters change and once a minute while visible.
- **Budget:** 50 ms at the 95th percentile for 90 days, and 300 ms for three years of history (427,000 rows). A committed benchmark script measures both.

## Insights

Each rule needs a minimum amount of data, shows the counts it used, and says a difference is a pattern and not proof of cause. A rule without enough data shows nothing.

| Insight | Rule | Minimum data |
| --- | --- | --- |
| Effort | Same model and size band, median cost at least 25% higher at the higher effort | 10 merged PRs at each effort |
| Models | Cheapest main coding model per merged PR in each size band | 10 merged PRs for each of two models |
| Judges | Cost per failed review, and judges that fail under 5% of reviews | 50 finished reviews |
| Repair rounds | Average cost added by the second and later rounds | 10 PRs with more than one round |
| Outliers | PRs costing more than three times the median for their size | 20 merged PRs in the band |

A PR's main coding model is the one with the largest share of its coding cost, so PRs with no coding cost are not used by the effort and model rules. Judge cards say that a low failure rate can also mean the work was good.

## Agent tool

A read-only MCP tool, `cost_report`, takes the same period, filters and dimensions as the breakdown and returns grouped totals. PR rows carry the PR link. It never returns prompts, conversation text or session ids. Output has a size limit, and the tool answers "unavailable" while the preview flag is off.

## Exported telemetry

Existing metrics keep their names and meaning. Additions:

- `mission.usage.recorded` moves to a new version with `judge` and `effort`. Custom judges export as `custom`, never by name.
- New metrics: usage cost by model and effort, review cost by judge and model, and merged PR cost by size band.
- A new event is sent once per merged or closed PR, after its cost settles, with size band, outcome and cost by part. Repository, PR link and title are not sent.

All labels come from fixed lists, so the existing series limits hold.

## Settings and flag

- Preview flag `cost-dashboard`. It gates the tabs, the read routes, the agent tool and the switch of the three existing per-PR figures. Recording, summaries and history are not gated.
- With the flag on, the top bar popover, Ship log and Line show cost per merged PR over the last 7 days. The daemon keeps that value in memory, so the frequent cost poll runs no extra query. With it off, they keep today's figure.
- Two new searchable settings: `costDashboard.sizeBands` (300 and 1,200) and `costDashboard.ignoredPaths`. The default ignored list covers lockfiles, snapshots, minified files, `*.generated.*`, `dist`, `build` and `vendor`.

## Delivery order

| Phase | Delivers | Needs |
| --- | --- | --- |
| 1. Record more | Context, effort, background roles, the missing price, and matching of past judge runs | Nothing. Ship first, since unrecorded detail is lost for good |
| 2. Summaries | Tables, refresher, PR sizes, remaining history, sealing before deletion, benchmark | 1 |
| 3. Dashboard | Read worker, routes, both tabs, filters, breakdown, reviews, PR list, settings, flag | 2 |
| 4. Insights and figures | Five insight rules and the switch of the three existing figures | 3 |
| 5. Agent tool and export | `cost_report`, new telemetry fields and metrics | 3 |

Phase 4 asks the developer whether the feature gets a What's new card. Each phase updates the docs for what it changes.

## How we will know it works

- **Totals match.** For any period, the lines in Where the money went add up to the ledger total, and shares of one task never exceed 100%. Tested with overlapping, repriced, late and duplicate records.
- **Deleting raw records and workflow history changes nothing.** Totals, workflow and judge breakdowns with their names, and estimated marks are the same before and after.
- **Changes flow through.** Moving a task's stream, merging a second PR, deleting a task and editing size limits each update the right figures.
- **Old and new builds mix.** A spend report without context is accepted. Databases at the previous schema version upgrade and reopen.
- **Insight rules** are tested at, below and above each minimum.
- **Speed** meets the budget on the three-year benchmark, and refresher batches stay under 10 ms on average.
- **In the browser.** Playwright specs cover opening the tab, filtering, breaking down by two dimensions, switching Planning on, opening a PR, editing size limits, the empty and filling states, and the three switched figures with the flag on and off. Specs use fixtures and spend no model tokens.

## Risks

| Risk | Response |
| --- | --- |
| Shared past review spend reads as exact | An Estimated mark on every affected figure, and a filter to hide it |
| Averages skewed by a few huge PRs, or by PRs with no coding cost | Median and counts shown beside every average |
| Extra work on each recorded charge | One small insert per charge, measured in the benchmark |
| Price table falls behind new models again | Data quality names each unpriced model and its share of charges |
| Per-PR figure jumps when the flag turns on | The label changes to "per merged PR, 7 days", with a one-line explanation |

## Out of scope

Real subscription billing, CSV export, budgets, alerts, week-over-week insights, and cost across several computers.
