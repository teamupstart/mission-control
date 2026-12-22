# Phase 1 · Droid checks under Agent CLIs

Let remote operators find both optional Droid checks alongside other Agent CLIs and fix a missing key without exposing it.

## Entry and scope

Mission Control only. Start after the planning PR merges. There are no prior implementation dependencies. Read the [root plan](plan.md) and [phase index](phased-plan.md). Own [key guidance](https://github.com/teamupstart/mission-control/issues/2624) and [grouping](https://github.com/teamupstart/mission-control/issues/2626). Keep Dispatch closed. No settings, authenticated probes or new key store.

## Existing contracts

In `src/shared/setup-catalog.ts` both rows inherit the `factory-droid` family flag. Moving only their family would expose them when disabled. `src/server/setup/index.ts` already uses the executable resolver and private file reader. `SETUP_FAMILY_IDS` and dependency IDs are append-only.

## Implementation order

1. Start with `e2e/specs/setup-factory-droid.spec.ts`. Replace the old rail expectation with both rows under Agent CLIs, live switch behavior and no empty duplicate category. Preserve the unsupported-host Dispatch refusal.
2. Keep the existing family ID reserved and suppress its empty navigation entry. Set the existing `factory-droid-preview` flag on each moved optional dependency. Use display ordering only. Check Setup reading stamps, visible family selection, counts and persisted links to the old family.
3. Explain the daemon host and owner, `MISSION_DROID_BIN`, normal `~/.mission-control/FACTORY_API_KEY` or the root of `MISSION_HOME`, regular non-symlink mode 0600, private provisioning and Re-check. Never request the key in chat, settings or a command. Keep evidence to executable source and presence. A readable file proves neither authentication nor launch eligibility.
4. Update Setup and readiness guidance in `docs/feature-flags.md`. Keep the existing local probe semantics. Verify the dashboard refreshes on flag changes without executing Droid. No schema migration.

## Verification

Run `node --test --import ./test/setup-state.mjs --import tsx test/setup-catalog.test.ts test/setup-probes.test.ts test/setup-sign-ins.test.ts`. Assert missing, insecure, valid and symlink files, zero key reads while disabled, no enable-all opt-in, no double counts, and no CLI or network calls. Exercise the Setup family rail and Re-check in Playwright.

Use Node 24 or newer. Run `npm run typecheck`, `npm run lint`, `npm run konsistent`, `node scripts/check-doc-links.mjs` and applicable unit tests. Build before `npm run smoke` for runtime changes. Every visible change needs a Playwright spec under `e2e/`, `npm run build` and `npm run test:e2e` with fake agents. Keep tests offline. Register focused sanitized evidence outside Git.

## Merge and handoff

Merge when both optional rows obey the flag during an open panel and guidance is actionable on a remote Mac. Phase 6 can update availability wording without moving checks again.

Target main. Run `coderabbit review --agent --committed --base origin/main` on the complete committed branch, adjusting the base only for a genuine stack. Check file coverage, verify findings and repeat affected checks after fixes. Report incomplete review. Open a reviewable scoped PR. Isolate any proven independent flake in a separate main-based PR with a failing control and repeated repaired runs. No merge or deployment is authorized.

## Cross-phase audit

Unit A owns Setup only. Phases 2 through 4 consume no changed Setup interfaces. Phase 6 preserves the row gates and takes over the final launch guidance.
