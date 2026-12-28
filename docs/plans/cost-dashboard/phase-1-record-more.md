# Phase 1: Record more with each charge

Part of [phased-plan.md](phased-plan.md). Goal and decisions: [plan.md](plan.md).

## Outcome

Every new charge says what it was for: effort, task, conversation, PR and, for reviews, the workflow, judge, round and verdict. Background calls are recorded. Past judge runs are matched while the workflow history still exists.

## Entry and dependencies

The planning pull request has merged. No phase dependency.

## Scope

In: the recording changes, one schema bump, the missing price, past judge matching, and one Background calls line in the spend popover.

Not in: summary tables, `cost_day`, past effort, PR sizes, any dashboard page, or new exported telemetry fields.

## What is there now

- `src/shared/llm-spend.ts`: `LLM_SPEND_ROLES` is append-only. Labels are an exhaustive `Record`.
- `src/server/llm/spend.ts` carries a report to `recordSpendReport` in `src/server/spend-ledger.ts`. The Foreman worker posts the same report to `/api/usage/automation`, checked by `SpendReportSchema` in `src/shared/protocol.ts`.
- `recordAutomationUsage` in `src/server/db.ts` keys a run by role (`note_key`) and run id (`window_end_ns`) and ignores repeats.
- Judges call the runner in `src/server/workflows/engine.ts` with `role: "workflow:persona"`, or go through `repositoryReview.run`, which reports spend only for `inspector_review`.
- `src/server/harness/codex/rollout.ts` already reads effort from each turn. `commitUsageRead` does not store it.

## Steps

1. **Roles.** Append one role per `LlmJobId`, spelled `job:<id>`, with labels. Add an exhaustive `Record<LlmJobId, LlmSpendRole>`. Pass the role in `runJob`, `runJobStructured` and the ensemble evaluator in `src/server/index.ts`.
2. **Context type.** Add `LlmSpendContext` beside the roles: `taskId`, `conversationKey`, `prUrl`, `workflowId`, `workflowName`, `workflowRunId`, `round`, `attemptId`, `judgeKey`, `judgeName`, `job` and `effort`, all optional. Add it to `LlmRunOptions`, `LlmSpendReport` and, as an optional field, `SpendReportSchema`.
3. **Schema.** Bump the version from whatever `main` has. Add `usage_ledger.effort` and `effort_source` with `addColumn`. Create `spend_context` keyed by `(role, run_id)`, with a `link` column (`exact` or `matched`) and a `verdict` column. Create any index on a new column after `addColumn`.
4. **Writers.** Write context in the same transaction as the run, first write wins. Store effort from the Codex rollout turn, from the Claude session when the driver reports a turn, and from the `effort` attribute on Claude OpenTelemetry metrics when it is present. Leave it empty when unknown.
5. **Judges.** Pass judge key (`sourcePersonaId`) and name, workflow id and name, run, round and attempt from `engine.ts`. The workflow id is the workflow's own id, not its version id, so a new version stays in the same group. Report `persona_review` spend from `repository-review.ts` by generalizing `reportInspectorSpend`, once per workload. When the attempt finishes, store its verdict on the accepted call only, so passes plus fails equals finished reviews.
6. **Inspector and Foreman.** Pass the PR from `inspectorRunOptions` and its callers, and from Local Inspector. Pass conversation and task from the Foreman verify, triage, review, ship recovery and intent draft callers in `src/server/foreman/`. The worker sends them over the route and never touches SQLite.
7. **Price.** Add `gpt-6.3-astra` to `src/shared/codex-pricing.ts` under a new snapshot version, using the figures in `plan.md`. Check the pricing page again first. `priceUnpricedUsage` then reprices the old rows.
8. **Past judge runs.** In small batches after startup, match `workflow:persona` runs that have no context to `workflow_llm_calls` by finish time and provider, then by model when several fit. Write a single candidate as `matched`, with the attempt's judge and workflow (key or id, and name), round and verdict. Leave the rest without a judge. Keep a stored cursor so a restart resumes and a second pass writes nothing.
9. **Popover.** In `SpendChip.tsx`, fold `job:*` roles into one Background calls entry in the role list and tooltip.
10. **Pruning.** Delete `spend_context` rows whose ledger rows were pruned.

## Compatibility

- A report without `context`, from an older worker, is accepted and stored as not linked.
- A newer worker talking to an older daemon must not lose spend. Test that the older schema ignores the extra field.
- Recording background calls can add a second record for a Claude run that also exports telemetry. The existing duplicate rule must drop the session copy. Test it for a `job:*` role.

## Tests

- Extend `test/automation-usage.test.ts`, `automation-usage-http.test.ts`, `foreman-spend-delivery.test.ts`, `codex-usage.test.ts`, `claude-turn-usage.test.ts` and `spend-chip.test.ts`.
- New: a migration test from the previous version; judge matching with zero, one and several candidates, resume and repeat; every job id has a role.
- Extend `e2e/specs/cost-chip.spec.ts` for the Background calls line.
- Run the named files, then `npm run typecheck`, `lint`, `konsistent`, `build` and `smoke`.

## Merge and exit criteria

A new judge, Inspector, Foreman and background run each write one ledger run and one context row. Fleet totals change only by the newly recorded calls and the repriced rows. Docs updated: `docs/sessions.md`, `docs/database-and-migrations.md`, change contracts.

## Handoff

Later phases may rely on the role list, `LlmSpendContext`, `spend_context` and the two effort columns. They must not rename roles or change the key.

## Audit record

- 2026-12-27: `cost_day` moved to phase 2, its only reader. `shared` links stay out of this phase, since only phase 2 creates them.
- 2026-12-27: one role covers the three workflow context calls, with the purpose in `job`.
- 2026-12-27: added `workflowName`, so phase 2 can keep names after workflow history is deleted.
