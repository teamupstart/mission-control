# Phase 1 · Verified inventory and bounded review inputs

[Design](plan.md) · [Implementation sequence](phased-plan.md)

**Outcome.** Local Inspector can deterministically plan a review that accounts for every submitted path and changed range, including very large deletions, while bounding memory and input size. The planner returns complete input units or explicit reasons it cannot do so. It cannot grant a pass.

## Entry and boundaries

The planning PR is merged. No earlier implementation phase is required. Read the root decisions and current `AGENTS.md`. Compare the final capture-task changes to the current branch. The other task owns capture consistency, recovery and the zero-context retry. Keep the compact behavior if present. Use a separate review planner behind the existing comparison boundary if the retry has not landed.

This phase ships the internal planning operation and its real Git and artifact validation. No new operator control, provider call, automatic retry, database migration, GitHub change or worktree lifecycle operation. Preserve the existing production path until the complete feature is enabled in Phase 3.

## Approach

1. **Pin the subject.** Trace `src/server/workflows/context.ts`, `engine.ts` and `review-comparison.ts`. Reuse the frozen comparison, verified stacked-base precedence, full object IDs and publication tree. Confirm the active artifact can prove the exact old and new sides. A submitted HEAD, a synthetic publication commit and the raw worktree layer may differ. Verify the publication projection and normalized bytes. If proof is absent, return a typed incompatibility. Never read a mutable checkout as a substitute.
2. **Enumerate independently.** Put bounded local review planning beside `local-inspector.ts`. Use the isolated Git and artifact mechanisms in `repository-artifact/` and `persona-workload/`. Support a streaming mode for local comparison so the 64 KiB emptiness check and 4 MiB listing buffer cannot reject a valid large inventory first. Preserve existing signatures and behavior for other callers. Parse raw NUL records incrementally, check exit status and stderr, and reconcile with both tree walks. Enforce pinned IDs, no renames, no external diff or textconv, no hooks, network or implicit config. Bound time, bytes, entries and malformed input even before the first complete record.
3. **Keep the full inventory.** Identify entries by raw path bytes, old/new modes, status and object IDs. Split renames and track both sides. Handle file-directory swaps, mode-only and type changes, literal symlinks, gitlinks and no-newline markers. Apply `src/shared/repository-policy.ts` before rendering. A denied, ambiguous or invalid path remains an opaque obligation. Never expose a protected name or body. Respect current artifact limits. A failed or partial enumeration cannot report an empty change.
4. **Plan exact work.** Stream permitted patch sections and reconcile edits against source and destination blobs. Reuse the existing renderer for safe one-pass cases and any landed compact retry, checking ordered changed bytes and line coordinates. Use bounded replacement windows for pathological hunks. Pack related files deterministically, split at hunks then lines or safe byte boundaries. Preserve side and offsets for very long lines, old-only files and redactions. Assign each core interval once. Context can overlap. Verify the reconstructed edit stream against the pinned blobs before release. Do not trust text headers embedded inside content or a truncated path list.
5. **Bound the final request.** Reuse `src/server/inspector/review-core.ts` and `prompt.ts`. Keep the current cap for fitting single reviews. For multiple calls begin at the lower of that cap and 400,000 patch bytes. Account separately for UTF-8 bytes, UTF-16 workload framing, estimated or counted model tokens and tool, reasoning and reply headroom. Accept a caller-supplied trusted capacity or conservative fallback. Reserve the actual rendered non-patch material, including prior findings, and revalidate after rendering. Unknown fit, unsplittable input and policy denial have distinct outcomes. Bound disk, buffering, split depth and minimum progress.
6. **Record check requirements.** Distinguish directly reviewable text, metadata and special-check obligations. Bind any trusted binary, generated, vendor or LFS result to both object identities, policy and consumer scope. Use the root plan's disposition table. Do not run submitted tools. Permit safe text fallback when trustworthy proof is unavailable. Require proof or mark the obligation unresolved. Emit contracts for removed symbols, callers, registrations, schema pairs, tests and group membership using local evidence. Defer semantic judgment to Phase 2.

## Handoff and compatibility

Return a versioned, paged inventory and deterministic unit iterator with a stable root digest, opaque identifiers, old/new ranges, content digests, related obligations, sizing and typed refusal details. Emit enough metadata for Phase 2 to reproduce any unit from pinned data without storing a second repository. Use shared browser-safe schemas only for data crossing a process boundary. Keep byte and provider estimates separate. A plan alone is never coverage evidence. No legacy wire shape or persisted ID changes.

## Verification and merge bar

Add focused planner tests with `tempDir`, real fixture Git objects and synthetic artifacts. Assert 67 paths including 25 deletions, all 627 additions and 10,937 removed lines, a generated line over 128 KB and the nonignored untracked file. Vary compact context and verify identical changed streams. Exercise 400,000 and 1,000,000 bytes at minus one, equal and plus one. Include multibyte boundaries, invalid text, forged headers, split secrets, collisions, mode changes, giant path lists, tag-like paths, stale base, binary-only and quota failures. Property-test reordered work and missing, duplicate or overlapping core ranges. Measure bounded peak memory while scaling input. Use fixtures only.

```sh
node --test --import ./test/setup-state.mjs --import tsx test/workflow-local-inspector.test.ts test/local-inspector-diff-cap-engine.test.ts test/inspector-diff-cap-env.test.ts test/workflow-repository-artifact-git.test.ts
npm run typecheck
npm run lint
npm run konsistent
npm run build
npm run smoke
```

Run the new planner specs with the same preload. Verify the current single-review acceptance and refusal behavior is unchanged with the new path inactive. Update the technical contract in `docs/repository-review-workloads.md`. Merge only when every admitted input is reproducible and every deliberate gap is explicit.

**Cross-phase audit.** Phase 2 owns durable records and model evidence. Phase 3 owns preview activation, automatic retries and progress. Neither may infer completion from the planner or relax Phase 1 path policy. No parallel migration or second diff-size setting is needed.
