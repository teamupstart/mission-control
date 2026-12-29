# Phase 5 · Tool-free background jobs investigation

Establish whether Factory can run a background job with no callable tools. Deliver a reproducible answer even if the safe outcome is continued unavailability.

## Entry and scope

Mission Control only. Start after the planning PR merges. Wait for the merge of Phase 3. Read the [root plan](plan.md) and [phase index](phased-plan.md). Own [issue #2398](https://github.com/teamupstart/mission-control/issues/2398) independently of operator Dispatch. Inherit Phase 3’s pinned compatibility checks. No configured key, paid Factory prompts, inherited repositories, interactive grant exception or background fallback to a managed session.

## Existing contracts

`src/shared/llm.ts` declares runner IDs and availability. `src/server/llm/index.ts` owns runner implementations. The current list contains Claude, Codex and Gemini. Prior probes found model-specific tools. A denied command, absent UI or an empty discovery screen alone is insufficient.

## Implementation order

1. Create a bounded local probe using the actual pinned executable, private empty homes, a fresh non-repository cwd, a synthetic loopback model and harmless fixtures. Make a positive control prove the tool detectors and attempted calls work. Include inherited home and project configuration negative controls. No connections to a live provider.
2. Verify effective inventory and attempted invocation for built-ins, tool discovery, script helpers, subagents, MCP, hooks, plugins and skills for every supported model route. Check startup, cancellation and cleanup. Mark unsupported observations unknown. A simulated model that cannot establish real model-specific behavior leaves proof incomplete.
3. On any callable surface, uncertainty or need for further paid tests, keep all registries unchanged. Ship the reusable probe, tests and sanitized findings in `docs/models.md`. Identify the precise barrier and how to retest. This completes the phase.
4. Only on positive proof for a bounded supported set, implement the optional one-shot runner within this phase. Append a stable runner ID, update exhaustive projections, shared availability and provider settings with the existing explicit preview plus deliberate provider selection. Require the verified CLI and model on each use. Keep existing defaults and stored selections compatible. Reject unsupported scopes, changed inventory and stale choices.
5. For that conditional path, enforce per-call private context, deadline, cancellation, descendant cleanup, typed safe failures and caller-validated structured output. Feed the existing spend ledger with measured usage and unknown cost where unavailable. Never turn on jobs by enabling readiness. Cover settings, snapshots and startup with fixtures. No general authenticated catalog polling.

## Verification

Run `node --test --import ./test/setup-state.mjs --import tsx test/llm-runner-contract.test.ts test/factory-sdk-connection.test.ts` and the new positive and negative probe tests. Record the exact local probe command, CLI fingerprint and bounded result. If the provider qualifies, add runner contract, settings, spend, cancellation and Playwright tests for off, enabled, selection and revocation.

Use Node 24 or newer. Run `npm run typecheck`, `npm run lint`, `npm run konsistent`, `node scripts/check-doc-links.mjs` and applicable unit tests. Build before `npm run smoke` for runtime changes. Every visible change needs a Playwright spec under `e2e/`, `npm run build` and `npm run test:e2e` with fake agents. Keep tests offline. Register focused sanitized evidence outside Git.

## Merge and handoff

Merge the measured conclusion. A negative result must leave no selectable provider. A positive result requires every conditional check. This outcome never holds up Phase 6.

Target main. Run `coderabbit review --agent --committed --base origin/main` on the complete committed branch, adjusting the base only for a genuine stack. Check file coverage, verify findings and repeat affected checks after fixes. Report incomplete review. Open a reviewable scoped PR. Isolate any proven independent flake in a separate main-based PR with a failing control and repeated repaired runs. No merge or deployment is authorized.

## Cross-phase audit

Root F and conditional G share a task because merge alone cannot signify positive proof. Only Phase 3 is a prerequisite. Do not change Phase 6’s Dispatch release predicate or require its live budget. Keep background documentation in the runner section.
