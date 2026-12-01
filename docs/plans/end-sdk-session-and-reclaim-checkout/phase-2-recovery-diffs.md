# Phase 2: Recovery diffs and operator restore

## Outcome and entry

Requires merged Phase 1 and the planning PR. In mission-control, preserve and restore unfinished work through a dated link on the original task or session history. This phase makes recovery usable with the lease held; the next phase owns destructive provider operations.

## Implementation

1. Require both Phase 1’s end obligation and its matching verified shutdown and launch-finality result before starting capture. On restart recheck the episode incarnation and checkout generation. Leave capture pending while a receipt is unresolved, proof is missing, or identity has changed. An end request alone cannot authorize a fetch, base pin, scratch write or publication. Check report-only before fetch or side effects. Add additive capture-attempt and published-item metadata near db.ts. Commit private staging root and dedicated base ref identity before creating resources. Use the checkout capture/verification patterns under src/server/archives and a private Git index; keep recovery data outside durable archives, backups and logs.

2. Verify published upstream or origin default, choose a unique proven merge base, and pin it. Capture base-to-HEAD, HEAD-to-index and index-to-working deltas including binary, modes, deletions and non-ignored new files. Isolate index, verification checkout, temporary objects and any external registrations under tracked attempt ownership. Verify replayed states and source fingerprint before publication. Crash recovery retires scratch only after writer absence and verified removal; never delete another item’s payload or pin.

3. Implement task/history recovery link and Restore to a separate checkout using the server-held base. Verify the restored commit tree, index and working state; never write to the original path or new tenant. Fail with a visible actionable hold on unverified base, corruption, storage failure or unrepresentable state. Publish expiry atomically with the verified artifact. Deny access at expiry and sweep bytes and pins, including after restart; keep restored checkouts independent.

4. Add worktrees.recoveryDiffRetentionDays to Worktrees config, shared schema, settings owner/registry and WorktreeSettingsPanel.tsx, using the task-retention access policy and validation. The default is 14 days. Dashboard and mission_settings find/get/set use the same Worktrees owner, access policy, validation, persistence and mutation effects. Edits through either entry point apply only to future recovery items. Show the exact expiry and cleanup hold next to the link.

## Verification and exit

Add focused real-Git fixtures under test/ using the documented node --test --import ./test/setup-state.mjs --import tsx loader. Verify staged content that differs from disk, pre-launch unpublished commits, binary/new/deleted files, no upstream and ambiguous base, interrupted capture including unpublished replay scratch, stale attempts, separate published items, expiry with clock/restart, and report-only zero fetches or captures. Run npm run build and npm run test:e2e with browser coverage for the link, Restore and changed retention setting. Restart with a durable end intent and a submitted but unresolved launch receipt: assert zero fetch, pin, payload and publication calls until the matching verified shutdown result exists. Verify both settings entry points reject the same invalid durations without mutation. Save a valid duration through each, read it back through the other and after restart, then compare timestamps on items created before and after each edit. Exercise configuration and registry validation, then run the repository typecheck, lint, konsistent and smoke gates.

## Handoff and audit

Phase 3 consumes a verified item bound to the exact source generation and fingerprint, or a verified empty delta. Provide a guard that holds the artifact present through provider mutation and rejects expired or changed evidence. Publish no release authorization from capture alone. The independently usable restore feature and verified failure cases justify merging before provider reset is enabled.
