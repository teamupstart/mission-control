# Phase 4 - Shared Gather and setup review

[Root design](plan.md) · [Dependency graph](phased-plan.md)

**Change only mission-control.** Start after plan publication and the merge of [Phase 1](phase-1-catalog.md).

## Outcome and boundaries

Give users an evidence-backed way to review repository membership. Attach shared-agentic-context-mcp for read-only access to Phase 1 catalog fixtures. Work behind Mission Control’s preview gate. No new setup UI, live selector dependency, launch behavior change or automatic edits to user repositories. Preserve generic setup without the integration.

## Implementation

1. Extend `src/shared/shaping.ts` with a versioned evidence and decisions contract isolated from flat facts. Share one side-effect-free collector between a read-only setup entry point restricted to the attached checkout and `src/server/shaping/builtin/repository-files.ts`. Preserve existing include, summary and facts behavior. Use existing protected reads. Never execute checkout code, follow submodules or symlinks, or fall back to unrestricted traversal.
2. Implement section 4.1’s tracked root inventory, sample paths through depth three, compact role-aware component map, deeper declared workspace members and approved signals. Prioritize direct manifests. Bound enumeration to 25,000 paths or 2 MiB, inspection to 128 inputs, 64 KiB each, 1 MiB total and remaining Gather time. Give test and e2e samples at most one eighth of the structure budget. Apply the export allowlist before serialization. Fit the 16 KiB UTF-8 envelope with the root’s per-category budgets and omission counts. Filter secrets, sensitive names, contacts and absolute paths. Never forward the package to generic consumers or prompt includes.
3. Use the existing authorized MCP connection to read all catalog pages at a fixed release. In `skills/setup/SKILL.md` and `references/inspect.md` have the setup agent propose yes and no with evidence for both trees. Preview the optional reviewed description and exported data, existing decisions, changed criteria and new IDs. Support grouped review via inbox checkboxes within 50 choices and 4,000 context characters. Fall back to individual yes, no or defer. Unticked, unseen or dismissed proposals never become false. Require confirmation of exact changes.
4. Extend the setup guard in `src/shared/repo-setup.ts` for `.agents/guidance-decisions.json` only as needed. Write the root section 3 schema atomically with conflict detection, preserving dormant IDs. Reject duplicate keys, non-booleans, wrong catalogs and oversize writes before replacement. Respect 64 KiB, 1,024 IDs, 128 ASCII characters per ID and 1 KiB description. A missing map leaves IDs unassessed. Preserve flat `.agents/repo-facts.json` byte for byte during review. Do not change setup nudges, legacy routing or selection. Explain that enforcement requires the v2 dispatch integration.

5. Reconcile steps 2, 4 and 6 of `skills/setup/SKILL.md` with `skills/setup/references/inspect.md`. Keep the legacy string and list facts and their freshness check for existing consumers. The optional reviewed description lives only in `.agents/guidance-decisions.json`. Never copy it into flat facts or infer it from a legacy description key. The proposed `verified_at` key belongs to the separate facts-expiry work in `docs/plans/repo-setup-detection-and-nudge/plan.md` section 6.5. This review neither writes nor refreshes it. Preserve any existing value. Neither legacy freshness nor a timestamp can expire, seed or overwrite guidance decisions.

## Verification and exit

Run `node --test --import ./test/setup-state.mjs --import tsx test/setup-skill.test.ts test/repo-setup-migration.test.ts test/shaping-builtin-repository-files.test.ts` plus focused new cases. Assert both instructions and examples agree on file ownership. Run a description-only review with and without a pre-existing `verified_at` and conflicting legacy description. Assert byte-identical flat facts, only the reviewed description in guidance evidence and unchanged yes/no decisions even for stale facts. Verify identical setup and Gather snapshots, deep workspaces, missing Git, timeout, hostile paths and mixed roles. Exercise cancelled, conflicting and partial catalog reads without writes. Test grouped and individual flow with fake agents and focused Playwright coverage. Run typecheck, lint, konsistent, build and smoke via npm scripts. Leave full suites to CI.

**Audit and handoff.** Phase 6 owns activation and consumes the protected collector, typed parser and two independent file results. Removing preview exposure preserves both files. This work may overlap the ordered sequence of Phases 2, 3 and 5 because they leave the Phase 1 catalog interface intact.
