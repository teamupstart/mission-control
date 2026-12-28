# Phase 2 - Verified release builds

[Root design](plan.md) · [Dependency graph](phased-plan.md)

**Change only shared-agentic-context-mcp.** Attach mission-control for plan context only. Start after the merge of [Phase 3](phase-3-selection.md).

This phase runs after Phase 3. Before it, a build that picks the highest stable release would pick v1.0.0 and fail to read it, which would block every image build.

## Outcome and boundaries

Make a new MCP image consume the latest verified stable release without a server pin change. Root section 6 defines supported releases. There is one index format, so no old catalog is carried. Keep the running deployment intact on failure. No changes to content authoring, model behavior, GitHub workflows, settings or secrets.

## Implementation

1. Trace `Jenkinsfile` branch-build staging, `Dockerfile`, `.dockerignore` and `tests/test_baked_content.py`. The image currently copies the checkout and the test pins digests. Phase 3 packed v1.0.0 that way by hand. Add a build-time resolver using the existing trusted repository and approved read-only runner identity. Verify access in the intended runner. If unavailable, report the missing access and stop cutover. Never persist credentials in layers, output or fixture data.
2. Enumerate all published releases and select the highest stable numeric semantic version once. Ignore drafts and prereleases. Bind the tag, asset identities and published digests before fetching `index.json` and the corresponding content tarball. Enforce bounded downloads and safe extraction into isolated staging. Reject absolute or escaping names, links, duplicate paths, oversized expansion, missing or conflicting assets, unsupported schema, unequal embedded index, wrong tag and body digest mismatch. Fail closed without downgrade.
3. Validate the staged tree with the server's reader before image publication. Include release and digest in cache inputs and provenance. Make the latest verified release the default. Expose the default and retained identities separately. Remove the `CONTENT_DEFAULT_VERSION` pin in `helm/environment/staging-1/staging-1-values.yml`. Preserve unrelated explicit settings. Keep local development and fixture builds reproducible without network access.
4. Carry forward every release that can still have a live client snapshot. Use trusted deployment history for each target environment to record each release, index digest and when its last issuer drained. The release Phase 3 packed counts as an issuer. Include active defaults and retain each displaced release for at least 72 hours after the last instance stops issuing new snapshots on it, regardless of publication date or intervening deployments. Pinned reads never restart this window. Reinstating a default reopens issuance. If drain time is unknown, keep the release. Releases before v1.0.0 cannot be read and are never retained.
5. Reverify and embed the full required set of indexes and bodies from trusted artifacts, deduplicated by digest. Include the set in build provenance and layer keys. Serialize cutovers per environment and recheck coverage against the latest deployment history before activating an image. Block cutover on stale or missing history, a missing required artifact or exceeded storage bounds. Keep serving the previous image. Stage new instances with the full set, drain old instances before enabling new default issuance, and test every serving replica against retained pins. Before a rollback that cannot serve existing pins, switch the guidance integration off and follow the root rollback procedure.
6. Replace hardcoded new-release pins with verifier fixtures and an assertion on the actual packaged tree. Document a failed-build drill and rollback to a previously verified image. A process restart must never reach out for newer content.

## Verification and exit

Run `uv run pytest tests/test_baked_content.py tests/test_package_release.py tests/test_deploy_config.py tests/content`, `make lint` and `make type`. Exercise two successive fixture versions, a higher prerelease, asset mutation, request failure, malicious archives and unsupported versions. Prove failure cannot replace the last good artifact. With a fake clock start a snapshot on weeks-old A just before B replaces it. Deploy C before A expires. Verify `list_versions` and the A, B and C catalog pages and body fetches. Check A remains available through hour 71 even during overlapping builds. Allow pruning only after the full 72 hours since final drain. Exercise rollback, an unknown drain time and a missing retained body. Record runner verification separately from fixtures. Jenkins branch-build evidence cannot be inferred from a PR check.

**Audit and handoff.** Phase 6 relies on the verified default and the retained releases when it resumes a snapshot. A content release that adds an index key the server does not know fails the build, so the server change ships first.
