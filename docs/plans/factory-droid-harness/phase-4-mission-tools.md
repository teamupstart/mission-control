# Phase 4 · Scoped Mission tools and recovery

Give operator tasks the Mission tools they need on launch and recovery without granting broader access on restart.

## Entry and scope

Mission Control only. Start after the planning PR merges. There are no prior implementation dependencies. Read the [root plan](plan.md) and [phase index](phased-plan.md). Extend the existing scoped MCP integration for Document, Ship, Bugfix, Chat, Scout and Plan where supported. Keep the public eligibility gate closed and autonomy off. Exclude generic defaults, terminal use, scheduled agents and resident or system privileges.

## Existing contracts

`src/shared/harness-capabilities.ts` currently exposes three reporting calls. `src/server/mission-mcp.ts` derives kind requirements and operator tools. `src/server/sdk/supervisor.ts` builds scoped descriptors and reconstructs some preapprovals from current settings. `src/server/factory-droid/sdk.ts` rejects preapproved calls, skills and standing instructions. Static registration cannot simply be widened to the whole vocabulary.

## Implementation order

1. Add a capability-driven way to resolve a proposed task’s eligible grant set. Reuse `kindMissionMcpRequirement`, `withOperatorInputTools` and existing intent preapprovals. Preserve scoped reporting. Include workflow evidence, plan inputs, Grill and Editable intent when required. Refuse missing capabilities. Keep other agents and system-resident scopes unchanged.
2. Thread the resolved calls through `dispatcher.ts`, the supervisor and the Factory startup validator. Check the real built MCP handshake before spawning. Verify runtime source, enabled names and exact tool inventory after create and load. Keep call-level restrictions in the attributed server even where discovery reports names only. Blank the key overlay. Never edit global Droid settings.
3. Persist the minimal non-secret launch grants with the existing SDK recovery owner if they cannot be reconstructed exactly. Keep the original task, work episode, session, checkout and permission ceiling. Intersect with current authorization on restore. Defer on lost requirements or ambiguous legacy rows. If a column is required, update fresh creation and migration in `src/server/db.ts`, migrate before indexing, and test upgrades. Foreman never writes SQLite.
4. Use `src/server/factory-droid/inbox.ts` to preapprove only fully matched existing grants. Validate every action before responding. Keep edits, commands and other supported requests in Attention. Deny mixed unauthorized batches, stale replies, wrong actors, spoofed origins and late or duplicate answers. Keep questions distinct from permissions.
5. Deliver standing instructions exactly once using the shared composer. Prove task-scoped skills in the private home if supported. Reject options that cannot be honored. Exercise the full task matrix from the root with the built fake CLI, including a negative grant test for each kind. Document the supported grants and any remaining capability gaps.

## Verification

Run `npm run build` then `node --test --import ./test/setup-state.mjs --import tsx test/factory-mission-mcp.test.ts test/factory-inbox.test.ts test/mission-mcp.test.ts test/factory-sdk-driver.test.ts test/sdk-supervisor.test.ts`. Test reload with changed settings, stale or extra tools, timeout and disconnect, authenticated operator-only answers and no prompt replay. Use a separate scoped-tools browser spec for visible changes.

Use Node 24 or newer. Run `npm run typecheck`, `npm run lint`, `npm run konsistent`, `node scripts/check-doc-links.mjs` and applicable unit tests. Build before `npm run smoke` for runtime changes. Every visible change needs a Playwright spec under `e2e/`, `npm run build` and `npm run test:e2e` with fake agents. Keep tests offline. Register focused sanitized evidence outside Git.

## Merge and handoff

Merge when the launch and resume inventory and authorization ceiling agree and unsupported options fail before work begins. Hand Phase 6 the capability checks and fixture results for each task kind. No live model usage.

Target main. Run `coderabbit review --agent --committed --base origin/main` on the complete committed branch, adjusting the base only for a genuine stack. Check file coverage, verify findings and repeat affected checks after fixes. Report incomplete review. Open a reviewable scoped PR. Isolate any proven independent flake in a separate main-based PR with a failing control and repeated repaired runs. No merge or deployment is authorized.

## Cross-phase audit

Unit D extends the completed reporting integration. Keep Phase 2’s settlement API intact and use existing transport verification independent of Phase 3. Phase 6 owns the supervisor’s public task-kind eligibility and final live gate.
