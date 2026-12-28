# Phase 1b - Path IDs

[Root design](plan.md) · [Dependency graph](phased-plan.md)

**Change only shared-agentic-context-mcp.** Attach mission-control for plan context and shared-agentic-context as a read-only source of real folder paths. Start once this file is on mission-control `main`.

## Outcome and boundaries

Correct the reader merged in [Phase 1](phase-1-catalog.md) ([PR #54](https://github.com/teamupstart/shared-agentic-context-mcp/pull/54)) so it accepts the IDs the content repository really has. Today its ID pattern rejects `/`, so every node except `technology`, `business-domain` and `global` fails. The reader is off in pre-prod because `CONTENT_CATALOG_ROOT` is unset, so this change affects nobody. Leave `get_guidance`, the old reader and deployed content to Phase 3.

## Implementation

1. In `app/content/catalog.py` accept IDs made of lowercase segments joined by `/`, at most 128 ASCII characters in total. Reject empty, `.` and `..` segments and a leading or trailing `/`. Apply the same rule to `parent`.
2. Check that each recorded path ends with the node's ID followed by the guidance file name, and that `parent` is the ID without its last segment. A tree root and a global have no parent. The parent must be a node in the same tree.
3. Remove `aliases` and `retired_ids` from the schema, the lookups and the errors. An index that still carries them is invalid, like any other unknown key.
4. Remove `profile_schema` from the profile inside the index. `schema_version: 2` is the only version number.
5. Add `summary` and `owner` to each node. Add an optional `standards` list of standard IDs to curated and global nodes. Reject it on scaffolds, and reject blanks and duplicates. Do not check that the standards exist. The standards-serving work owns the index's top-level `standards` section and must teach the server to read it before a release contains it.
6. Return `standards` from `get` and `get_inherited` for this format. Keep it out of catalog pages unless a consumer needs it.
7. Rewrite the fixtures with real folder paths. Rename a parent folder between the two releases. Update `docs/guidance-catalog.md`, which is the one place that lists the index fields. The content repository links to it.

## Verification and exit

Run `uv run pytest tests/content tests/test_tools.py tests/test_contract_conformance.py tests/test_observability.py`, `make lint` and `make type`. Cover every folder path in shared-agentic-context, the 128 character limit, malformed segments, a path that does not match its ID, a wrong parent and each removed key. With the renamed parent, prove the old IDs are not found in the newer release, the new ones are, and the older release still returns the old ones. Prove that the tool list and replies are unchanged when the catalog is off.

**Audit and handoff.** Phase 5 builds its index against this reader. Phase 4 reads its catalog pages. Phase 3 makes it the only reader.
