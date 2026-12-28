# Phase 1 - Catalog compatibility

[Root design](plan.md) · [Dependency graph](phased-plan.md)

> **Merged on 2026-12-22** as [PR #54](https://github.com/teamupstart/shared-agentic-context-mcp/pull/54). This file records what that change set out to do. [Phase 1b](phase-1b-path-ids.md) replaces its permanent IDs, aliases, retired IDs, moved-node fixture and embedded `profile_schema`. [Phase 3](phase-3-selection.md) deletes the old reader that this phase kept. Where this file disagrees with the root design, the root design wins.

**Change only shared-agentic-context-mcp.** Attach mission-control for plan context only. Start after plan publication with no earlier phase.

## Outcome and boundaries

Let a new client browse every eligible rule on one immutable release while existing callers keep their original content. Read the repository’s MCP delivery plan and the approved root sections 2, 3 and 6. Work against fixtures. Leave release automation, model execution and client changes to later phases.

## Implementation

1. In `app/content/index.py` the current schema check rejects other versions and the legacy engine includes scaffolds for parent gating. Add a separate validated v2 reader in the existing index and profile modules. Keep v1 query behavior intact. Use the profile to identify trees and node kinds. Resolve a body only through the validated recorded relative path and digest.
2. Codify the producer fixture in `tests/fixtures/` with one global, both node trees, an independently eligible child of an excluded parent, explicit parent IDs, aliases, draft and reviewed entries, a moved node and two releases. Model the root’s field types, defaults and reserved word. Reject duplicate or reused IDs, alias collisions, unknown schemas, cycles, escaping paths and broken body references. Preserve lookup aliases for navigation only.
3. Extend `app/content/store.py` and `app/tools/content_tools.py` to expose available release identities and a paginated read-only catalog. Bind pages to catalog, release, index digest and deterministic order. Include display names, stable IDs, grouping, both criteria and thresholds. Return a clear error for an invalid cursor or unavailable version. These pages enumerate eligible nodes regardless of search limits. Never expose excluded content through the new tool.
4. Register through `app/mcp.py` using the existing authorization and audit path. Advertise catalog capability separately from selector availability. Document the schema and fixture examples for producers and consumers. Preserve old tool names, lookup, search, inherited navigation and skill behavior. Reject incompatible versions instead of silently changing semantics.

## Verification and exit

Run `uv run pytest tests/content tests/test_tools.py tests/test_contract_conformance.py tests/test_observability.py`, adding focused v2 cases to those suites. Run `make lint` and `make type`. Exercise a running local server with the existing subprocess harness. Fetch 300 eligible nodes across pages and prove exactly-once enumeration, no cross-release continuation, no model requests, compatible v1 results and audited denials. Roll back by disabling v2 exposure without changing v1 assets.

**Audit and handoff.** Phase 2 inherits release identity and the dual reader. Phase 4 needs only this catalog fixture, even before real content exists. Phases 3 and 5 must preserve the same ID, path and threshold semantics. Publish the tests and contract with the reader. Do not advertise matching support yet.
