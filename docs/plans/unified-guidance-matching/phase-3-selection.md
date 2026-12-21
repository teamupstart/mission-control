# Phase 3 - Bounded guidance matching

[Root design](plan.md) · [Dependency graph](phased-plan.md)

**Change only shared-agentic-context-mcp.** Attach mission-control for plan context only. Start after plan publication and the merge of [Phase 2](phase-2-release.md).

## Outcome and boundaries

Serve independent guidance matches for either tree with bounded work and recoverable partial responses. Use the verified release defaults and legacy isolation from Phase 2. Root sections 2, 4 and 5 govern wire limits, examples and failure behavior. Keep setup, disk persistence, content edits and prompt assembly out of this change.

## Implementation

1. Add an explicitly negotiated v2 tool alongside `app/tools/guidance_tool.py`. Keep FastMCP validation, identity, audit and error translation at the boundary. In `app/guidance/types.py` validate repository scope, catalog, release, strict decisions, evidence envelope, current task and continuation separately from the old request. Use the exact bounds in root section 4.1. Test the configured transport’s full serialized request including the 16 KiB package, largest legal map, task and folded metadata.
2. Replace ancestor waves and path matching only for v2 in `selector.py` and `engine.py`. Include globals. An explicit false excludes, true bypasses repository scoring and absence uses valid resumable results or one new probability. In `prompt.py` give each repository question identical delimited evidence with only the trusted criterion changed. No task, decision map or extra sufficiency question. Apply inclusive independent cutoffs, default 0.85. Omission or `always` bypasses task scoring. For other qualified nodes ask a fresh task question with current task and repository context.
3. Preserve `bifrost.py` single-question attribution by default. Keep the shared engine concurrency limit across requests and routing, bounded connections and fair incremental admission. Coalesce only identical repository work with cancellation isolation. Respect the earliest deadline including queue time and assembly reserve. Preserve deterministic and completed results in `degraded.py`. Never convert missing output to a negative. Restrict process reuse in `cache.py` by scope, inputs, model, criterion, threshold and release. Preserve assessment age and honor client expiry.
4. Define an interoperable response fixture. Return version, digest, stable ordinal mapping, task metadata, completed positives and negatives with assessment times, outstanding ranges, cursor, body digests, selected bodies and bounded diagnostics. Validate resume claims against release and repository scope. Keep inferred results distinct from reviewed choices. Reject replay across scopes, duplicate ordinals and ambiguous versions. Include a terminal coverage marker independently of body omissions. Reserve warning and continuation space within 32 KiB serialized and 32 entries. Keep the 16 KiB individual entry ceiling, lower operator settings and separate search and router limits. Never treat unreturned bodies as negative results.
5. Document the capability, errors, wire fixtures and release-unavailable behavior. Expose v2 only on compatible releases. Leave live batching disabled unless every gateway feasibility, attribution, quality and measured benefit check in section 4.3 passes.

## Verification and exit

Run `uv run pytest tests/test_guidance_{engine,cache,concurrency,degraded,bifrost,prompt_model}.py tests/test_tools.py tests/test_route_skills.py`, `make lint` and `make type`. Exercise a running MCP and local gateway stub. Test both trees, rejected parents, 0.849 and 0.85, custom thresholds, malformed output, deadline before admission and cancellation. Check exact root call counts, fair progress and queue cleanup with 300 and 1,000 nodes. Simulate ten cold repositories and routing pressure. Measure queue time, input bytes, throughput, coverage and latency. Label synthetic results. No accepted overload target or live measurement is implied.

**Audit and handoff.** Phase 5 validates its generated index against this selector. Phase 6 consumes these fixtures for coverage, retry and bodies without inferring completeness from the delivery count. Phase 4 does not require the selector. Disable the new tool on rollback while preserving the catalog and original tools.
