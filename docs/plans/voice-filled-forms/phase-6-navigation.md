# Phase 6 · Settings and Achievements

Reach a visible setting by speaking its name, then add “Achievements” as the simplest example of opening a page by voice. The operator keeps full control of all setting changes.

**Entry** · teamupstart/mission-control only. Read the [product plan](plan.md) and [merge sequence](phased-plan.md). Requires the planning merge and Phase 5. Reuse Phase 5’s deliberate selection handling and the shared registry, event channel and live gates. Add Settings first and Achievements second in one navigation adapter. No settings writes, background agent requests, new controls for editing values or other destinations.

## Implementation order

1. Use the navigation-only variant of the form registry in `src/web/App.tsx`. Expose no submission actions. Open Settings on the leading local keyword and retain the suffix for destination selection. An empty suffix simply opens the panel and accepts a follow-up. Bare opening, stop and close use no model. Respect focused editors, existing commands, accessibility and per-window capture ownership.
2. Project current `settingsControls` from `src/shared/settings-controls.ts` through `src/web/lib/settings-search.ts` and the existing category visibility rules. Resolve stable IDs, human labels, categories, keywords and anchors. Do not execute palette targets. `src/web/lib/palette-index.ts` can bind toggles to both a getter and a mutation. Do not read or pass those bindings, current values, keys or hidden controls to the model.
3. Use deterministic unique matches locally. For an unresolved spoken description use the existing form choice contract with current visible candidates only. Revalidate visibility and identity on return. Bound the list with the existing search vocabulary and ask for clarification rather than silently selecting from a truncated list. Show ambiguous matches with their categories and require an explicit choice through Phase 5’s shared resolver. Automatic focus alone never selects. On no match, leave ordinary Settings navigation available.
4. Invoke `openSettingsAnchor(category, anchor)` on the chosen visible destination so repeat jumps use the existing nonce and reveal the control. Do not click, toggle or write a value. Apply the shared model tag and uncertainty feedback when appropriate. Discard delayed results after a user navigation, gate change or new target. End the fill after the jump, preserving ordinary keyboard focus behavior.
5. Register “Achievements” only while `achievementsShown` in `src/shared/achievements.ts` and the existing app guards allow it. Check again before using the existing page route in App. Do not bypass hidden navigation, inject a page segment, change tracking or create a model request. Unregistered words follow ordinary routing. A recognized navigation target cannot arm a countdown even with a forged affirmative patch.
6. Document both destinations, ambiguity handling, privacy and how to opt another target in through the same schema in `docs/voice.md`. Align `docs/skills-and-settings.md` and `docs/achievements.md`. No new setting, persisted ID, migration, external service or build entry.

## Verification

- Add `test/voice-form-navigation.test.ts`. Exercise exact and ambiguous matches, stale options, missing anchors, repeat jumps, unavailable models, live gate changes, unchanged settings, no value reads and zero submit capability. Run `node --test --import ./test/setup-state.mjs --import tsx test/voice-form-navigation.test.ts test/settings-search.test.ts test/voice-form-inbox.test.ts`.
- Add `e2e/specs/voice-form-navigation.spec.ts`. Drive Settings lookup and a repeat jump, a spoken toggle name with unchanged value, a hidden result, navigation away during a request and Achievements enabled and disabled. Assert no settings mutation request, no model call on bare keywords and no extra session message. Include the index’s cross-surface sequence with fake providers and a disabled-preview regression.

Run `npm run typecheck`, `npm run lint`, `npm run konsistent`, `npm run build`, then `npm run smoke`. Use Node 24 or newer, isolated fixtures and fake models. Leave full suites to CI.

Read `e2e/README.md` first. Exercise the built dashboard after build, with fake agent binaries and SDKs, accessible locators and `expectContentClearsBorder` for a newly opened modal. Inspect narrow and wide layouts and keyboard feedback. Run `npm run test:e2e -- e2e/specs/voice-form-navigation.spec.ts e2e/specs/achievements-page.spec.ts e2e/specs/palette.spec.ts`. Verify the documentation with `node scripts/check-doc-links.mjs`.

## Exit and handoff

Merge when both destinations work through the shared path, ambiguous choices wait, the operator sees the intended control, and no setting changes. Leave the preview default-off. Future panels require explicit registration and their own verification. Conversation mode, speaker overlays, user naming and announcements are outside this rollout.

## Cross-phase audit

Rechecked the root, index and all prior phases. This adapter uses capture from 1, optional choice resolution from 2, registration from 3, the no-action invariant from 4 and explicit selection from 5. Only 5 is a direct code prerequisite. No later cleanup or release is needed for the preview to operate.
