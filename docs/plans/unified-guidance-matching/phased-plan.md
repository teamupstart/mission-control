# One matching rule for task guidance - implementation sequence

[Approved root design](plan.md) · Six merge units in three repositories

**Decision.** Revision 6 approved the root design and selected phased implementation. This bundle adds the sequence and phase instructions. Its approval is separate. The root remains authoritative for the detailed limits, examples and human choices.

## Merge order

| Phase | Change owner | Direct phase merges required | Estimated production lines |
| --- | --- | --- | --- |
| [Phase 1 · Catalog compatibility](phase-1-catalog.md) | shared-agentic-context-mcp | None | 450 to 700 |
| [Phase 2 · Verified release builds](phase-2-release.md) | shared-agentic-context-mcp | 1 | 350 to 600 |
| [Phase 3 · Bounded guidance matching](phase-3-selection.md) | shared-agentic-context-mcp | 2 | 850 to 1350 |
| [Phase 4 · Shared Gather and setup review](phase-4-setup.md) | mission-control | 1 | 900 to 1400 |
| [Phase 5 · Guidance authoring and migration](phase-5-content.md) | shared-agentic-context | 3 | 450 to 750 |
| [Phase 6 · Cached dispatch and delivery](phase-6-dispatch.md) | mission-control | 4 and 5 | 1150 to 1800 |

Every task also depends directly on publication of this planning session by merge. Phase 1 unlocks two paths. Phases 2, 3 and 5 run in order. Phase 4 can run alongside any of them using the catalog fixture from Phase 1. Phase 6 joins 4 and 5. Numbers alone do not create dependencies. All plan paths live in mission-control. Other checkouts are read-only unless the phase names them as the change owner. Each task produces one reviewable change in its owner.

## Why six phases

Estimate **4,150 to 6,600** added or materially changed production lines, excluding tests, guidance prose and generated data. This assumes reuse of the MCP store, gateway, setup channel, shaper and existing UI. The major uncertainties are safe evidence extraction, transport limits and interrupted assessment. The ranges express scope, not a work quota.

1. Freeze the dual reader and catalog before changing which release ships. Otherwise a build failure and an index regression would be hard to isolate.
2. Verify release selection independently while the existing release still works. Mixing build credentials and rollout failure modes with model scheduling would make rollback harder.
3. Deliver the working selector against verified fixtures before a breaking content change can reach a client. Scheduling, probability attribution and bounded continuation must agree in one server change.
4. Give setup a usable, read-only evidence preview and review flow independent of model availability. This isolates repository writes from the launch path.
5. Move authors to the new format only with a compatible reader and selector. Keeping migration in the content repository preserves its separate major-release procedure.
6. Integrate reuse, prompt allocation and disclosure together. Splitting these would permit warm and cold launches to disagree on eligibility, warnings or routed IDs.

## Contract ownership and audit

| Owner | Establishes | Consumers |
| --- | --- | --- |
| 1 | Schema, stable identities, aliases, version negotiation and pinned catalog pages | 2 through 5 |
| 2 | Verified build, default, legacy catalog and all live 72-hour pins | 3, 5 and 6 |
| 3 | Independent thresholds, one probability per repository miss, task scoring, coverage and bounded replies | 5 and 6 |
| 4 | Reviewed choices and description, the retired flat-facts setup step and its documentation, and sanitized evidence | 6 |
| 5 | Authored criteria, identity history and release fixtures for both trees | 6 |
| 6 | User-local 72-hour cache, backoff, repository labels, delivery limits and rollback | Operators |

The current server reads one index schema and gates children. The content builder derives parents from paths. Phase 5 replaces that derivation with explicit links. The current client folds metadata into a legacy request and intersects results. Keep both legacy paths available. Use explicit capabilities for the new paths. The approved design supersedes the earlier folder matching and process-only cache assumptions only for this integration. Setup choices win over inferences. No server invalidation, no extra sufficiency check and no cached task verdict. Keep direct file inclusion independent.

## Release and proof

Merge order does not authorize deployment. The content workflow refuses automatic breaking releases. Before a major tag, verify the dual reader, build, selector, retained pins and legacy release in the target environment. Coordinate the release window to avoid holding later content publishes. After the manual major release the next new MCP build picks it up automatically. Keep preview off until capabilities are verified. No phase authorizes release credentials, settings changes on GitHub or production operations.

Use the same two-tree fixture throughout. Phase 3 records cold, partial and contention behavior. Phase 6 checks actual client traffic, steady use, rollback and delivery across multiple repositories. Separate stub, CI and live evidence. Jordan decided on 2026-12-21 that performance measurement does not gate shipping this feature and will be addressed later (root section 4.3). Phase 3 still records its synthetic numbers, without a pass bar, and no phase waits on them. Record observed limits for the operator without inferring an SLA or enabling unproven batching.

**Audit result.** The setup path consumes only the versioned catalog and root evidence contract. It neither edits the server nor depends on the selector. The server uses fixtures before Phase 5 supplies real content. Neither parallel path writes the other’s fixtures. No task can start on an unpublished plan. This index and each phase are proposed implementation guidance subject to verification against the assigned checkout.
