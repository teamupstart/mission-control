# Phase 2 - Verified release builds

[Root design](plan.md) · [Dependency graph](phased-plan.md)

**Change only shared-agentic-context-mcp.** Attach mission-control for plan context only. Start after plan publication and the merge of [Phase 1](phase-1-catalog.md).

## Outcome and boundaries

Make a new MCP image consume the latest verified stable release without a server pin change. Root section 6 and Phase 1 define supported releases. Keep the running deployment intact on failure. No changes to content authoring, model behavior, GitHub workflows, settings or secrets.

## Implementation

1. Trace `Jenkinsfile` branch-build staging, `Dockerfile`, `.dockerignore` and `tests/test_baked_content.py`. The image currently copies the checkout and the test pins digests. Add a build-time resolver using the existing trusted repository and approved read-only runner identity. Verify access in the intended runner. If unavailable, report the missing access and stop cutover. Never persist credentials in layers, output or fixture data.
2. Enumerate all published releases and select the highest stable numeric semantic version once. Ignore drafts and prereleases. Bind the tag, asset identities and published digests before fetching `index.json` and the corresponding content tarball. Enforce bounded downloads and safe extraction into isolated staging. Reject absolute or escaping names, links, duplicate paths, oversized expansion, missing or conflicting assets, unsupported schema, unequal embedded index, wrong tag and body digest mismatch. Fail closed without downgrade.
3. Validate the staged tree with the Phase 1 reader before image publication. Include release and digest in cache inputs and provenance. Retain the verified compatible release for original tools, deduplicating identical assets. Make the latest verified release the new default where supported. Expose both identities. Remove the stale `CONTENT_DEFAULT_VERSION` in `helm/environment/staging-1/staging-1-values.yml`. Preserve unrelated explicit settings. Keep local development and fixture builds reproducible without network access.
4. Replace hardcoded new-release pins with verifier fixtures and an assertion on the actual packaged tree. Document a failed-build drill and rollback to a previously verified image. A process restart must never reach out for newer content.

## Verification and exit

Run `uv run pytest tests/test_baked_content.py tests/test_package_release.py tests/test_deploy_config.py tests/content`, `make lint` and `make type`. Exercise two successive fixture versions, a higher prerelease, asset mutation, request failure, malicious archives and unsupported versions. Prove failure cannot replace the last good artifact. Smoke the built server with `list_versions`, catalog listing and legacy fetch. Record runner verification separately from fixtures. Jenkins branch-build evidence cannot be inferred from a PR check.

**Audit and handoff.** Phase 3 can rely on validated version selection and the retained legacy catalog. The default may still be v1. Never enable a v2 selector against that release. Phase 4 can progress independently because it consumes only Phase 1 pages. Publishing real content remains separate.
