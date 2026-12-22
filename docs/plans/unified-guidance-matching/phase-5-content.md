# Phase 5 - Guidance authoring and migration

[Root design](plan.md) · [Dependency graph](phased-plan.md)

**Change only shared-agentic-context.** Attach mission-control for plan context only. Use shared-agentic-context-mcp as read-only context for the reader and `docs/guidance-catalog.md`. Start after the merge of [Phase 1b](phase-1b-path-ids.md).

This phase runs before Phase 3. The server cannot switch to content that does not exist yet.

## Outcome and boundaries

Give technology and business guidance authors one clear contract for repository eligibility and optional task relevance, with no IDs to write. Replace the current format in place. This change prepares the breaking content release v1.0.0. Do not publish the tag or deploy the MCP. Do not change release automation, with one exception: remove the `check-nodes.py` step from `.github/workflows/release.yml`, and from `checks.yml` if it exists. Keep the `content/` folder. The standards work renames it to `guidance/` later, which changes no ID.

## Implementation

1. **Profile and validation.** Raise `profile_schema` in `content-profile.json` from 1 to 2. Add the matching keys, scaffold rules and one maximum depth per tree. Remove tree selection, levels and facts. Update `scripts/content_profile.py`, `scripts/frontmatter.py` and `scripts/validate.py`. Enforce root section 2: reject typed `id`, `kind`, `tree`, `level` and `parent`, unknown keys, blanks, near misses of `always`, invalid thresholds and a missing `repository_criteria` on a curated tree node. Allow `standards` on curated and global nodes. Enforce every ID rule the server's reader enforces, so nothing passes here and then fails a server build: lowercase folder segments, 128 ASCII characters in total, and no blank or duplicate `standards` entries. The rules in the server's `docs/guidance-catalog.md` are the authority. Do not check that a standard exists, because the standards work owns that check.
2. **Retire `scripts/check-nodes.py`.** Delete it with its tests and its mentions in `CONTRIBUTING.md`, `README.md`, `docs/context-format.md` and `docs/releasing.md`. Two rules in `validate.py` cover the checks only it had. A README accepts only `title`, `summary` and `owner`. Every folder in a tree is a node.
3. **Index.** Make `scripts/build_index.py` write only the format in the server's `docs/guidance-catalog.md`. Derive ID, kind, tree and parent from the path. Take title, summary and owner from the README. Scaffolds cannot gate eligible descendants. Exclude deprecated and scaffold bodies, retain draft and reviewed guidance, and preserve unconditional globals.
4. **Content.** Rewrite all 53 nodes with a script, then review the output. Move the sentence of the 45 scaffolds that describe a repository to `repository_criteria`. Write `business-domain`, `business-domain/cross-cutting` and `global` by hand. Review the five curated nodes one at a time: write an explicit repository sentence, preserve unconditional intent, keep the `guidance.md` summary, and add a task condition only for a deliberate narrower rule.
5. **Documents.** Update the contributor guide, README and `docs/context-format.md` with examples of a new node, a narrower rule and a rename. State that a rename resets saved choices. Remove the claims that a match brings its ancestors' guidance and that a parent gates its children. Point `docs/fetch-contract.md` at the server's field list instead of repeating it. Update `docs/decisions.md` as below, and say in each entry that it changed on 2026-12-22.
6. **Tests.** Replace exact counts in `tests/test_build.py` with structural checks and fixtures that add a node and rename a folder. Build a local versioned archive and load it with the Phase 1b reader. Reconcile producer differences before merge without silently editing the consumer.

| `docs/decisions.md` entry | New decision |
| --- | --- |
| 1. Two trees | A repository receives the nodes that match it in either tree. A match does not bring its ancestors along. |
| 2. Scaffold up front | Every node starts as a folder with a README and a scaffold `guidance.md`, which holds a status and, where known, its repository sentence. Scaffolds are never served. |
| 4. Repos that span several things | Each node is judged on its own: whether the repository fits, then whether the task fits if the author set a task condition. |
| 5. Repo facts | Setup records a yes or no per node in `.agents/guidance-decisions.json`. Nodes without an answer are judged at launch and cached on the user's machine for up to 72 hours. Nothing inferred is written to the repository. Existing `.agents/repo-facts.json` files are still used for skill routing. |
| 8. Node layout and engine | Both trees use the same matching. Folder names no longer select technology nodes. Authors can set thresholds per node, default 0.85. |
| 9. One content folder | A node's ID is its folder path inside the content folder. The build works it out, and nobody writes it. A renamed folder is a new node. |

## Verification and exit

Run `python3 -m unittest discover -s tests -v` and `python3 scripts/validate.py .`. For a fresh temporary output directory in `$OUT` run `python3 scripts/build_index.py --repo . --version v99.0.0 --out "$OUT/tree"` and `python3 scripts/package_release.py --dir "$OUT/tree" --out "$OUT/content-v99.0.0.tar.gz"`. Use this version only locally. Run the same valid and invalid folder names and `standards` lists through `validate.py` and the Phase 1b reader, and prove both give the same answer. Test malformed fields, typed IDs, a renamed parent folder and its children, absent conditions, new nodes without registry edits and equivalent guidance in each tree. Compare the set of IDs before and after the rewrite and prove it did not change.

**Before merge.** Deepak agrees to the content format and the Phase 3 tool changes, and Nigel confirms the marker. After the tag, no new content reaches pre-prod until Phase 3 ships.

**Release.** Use the repository's `[breaking]` PR marker. Automatic publication then stops until a person pushes the `v1.0.0` tag, as `docs/releasing.md` describes, so push it right after the merge. Pre-prod is unaffected because its image holds its own copy of v0.6.0. Land this before domain teams start curating, planned for the week of 2027-01-19. Convert any later arrivals with the same script.

**Audit and handoff.** Phase 3 packs v1.0.0. The standards work builds on these scripts as `[minor]` releases and adds the `standards` section to the profile without another `profile_schema` bump.
