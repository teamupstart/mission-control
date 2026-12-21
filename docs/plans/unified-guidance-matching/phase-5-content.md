# Phase 5 - Guidance authoring and migration

[Root design](plan.md) · [Dependency graph](phased-plan.md)

**Change only shared-agentic-context.** Attach mission-control for plan context only. Use shared-agentic-context-mcp as read-only compatibility context. Start after plan publication and the merge of [Phase 3](phase-3-selection.md).

## Outcome and boundaries

Give technology and business guidance authors one clear contract for repository eligibility and optional task relevance. Validate the release against the merged Phase 3 server. This change prepares a breaking content release. Do not publish a tag, modify release automation or deploy the MCP.

## Implementation

1. In `content-profile.json` and `scripts/content_profile.py` replace the split between facts and engine selection for the new format. Keep tree and folder hierarchy for navigation. Use profile-defined field names across `scripts/frontmatter.py`, `validate.py` and `check-nodes.py`. Enforce root section 2’s unique permanent IDs, explicit parent references, required standalone `repository_criteria`, optional `task_criteria` and independent thresholds. Reserve exact `always` for task rules. Reject ambiguous keys, blanks, obsolete fields, invalid thresholds, broken references, cycles, aliases that shadow IDs and retired ID reuse.
2. Align `scripts/build_index.py` with the Phase 1 schema and Phase 3 fixture. Include stable IDs, actual relative paths, body digests, parent IDs, aliases and release metadata. Maintain identity history independently of paths. Check moving a directory preserves the ID and predicates. Structural scaffolds cannot gate eligible descendants. Exclude deprecated and scaffold bodies, retain draft and reviewed guidance, and preserve unconditional globals.
3. Review each `guidance.md` individually. Convert technology folder signals to explicit sentences. Describe business membership without relying on flat facts. Preserve existing unconditional intent. Add a task condition only for a deliberate narrower rule. Keep prose instructions separate from match fields. Document examples, identity retirement, thresholds and navigation in the contributor guide and context and fetch contracts.
4. Replace brittle exact counts in `tests/test_build.py` with structural checks and add-and-move fixtures. Build a local versioned archive and feed it to the Phase 2 verifier and Phase 3 test server with fake scoring. Check matched rules and old aliases. Reconcile producer differences before merge without silently editing the consumer.

## Verification and exit

Run `python3 -m unittest discover -s tests -v`, `python3 scripts/validate.py .` and `python3 -I scripts/check-nodes.py .`. For a fresh temporary output directory in `$OUT` run `python3 scripts/build_index.py --repo . --version v99.0.0 --out "$OUT/tree"` and `python3 scripts/package_release.py --dir "$OUT/tree" --out "$OUT/content-v99.0.0.tar.gz"`. Use this version only locally. Test malformed fields, deliberate reparenting, absent conditions, moved aliases, new nodes without registry edits and equivalent guidance in each tree.

**Audit and handoff.** Use the repository’s `[breaking]` PR marker. Coordinate the merge window with release owners because automatic publication stops pending the manual major release in `docs/releasing.md`. Confirm capable server deployment before any actual major release. Retain the previous verified image and release for rollback. Phase 6 can build this merged content locally before publication. Phase 4 relies on stable catalog semantics only.
