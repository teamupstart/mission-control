# Phase 1: Session skill bundle and Claude delivery

## Outcome

With the `session-scoped-skills` preview flag on, every Claude session Mission Control launches or resumes, on the terminal or the Agent SDK, receives the enabled skills from its own private folder. A toggle updates that folder, and the existing reload loop tells the session. Global links are left exactly as they are, so nothing is lost while other harnesses catch up.

## Entry criteria

The planning session's pull request has merged, publishing `docs/plans/session-scoped-skills/`. No phase dependencies.

## Scope

- The preview flag, the session bundle, the capability slot, the two predicates and the required-skill gate change.
- Claude terminal launch and resume, Claude SDK launch, relaunch and restore, and Claude resident runs.

**Non-goals:** Pi, Gemini and Codex (Phases 2 and 3). The global switch, reconciler changes and link removal (Phase 4). Docs beyond the Claude rows and the flag entry.

## Repository findings and inherited contracts

- Claude Code 2.1.339 loads `.claude/skills` from an `--add-dir` directory (binary help, verified). The SDK's `additionalDirectories` is the same option and is already passed at `src/server/harness/claude/sdk.ts:1854`.
- The fresh terminal launch assembles `leadingArgs` at `src/server/dispatcher.ts:1068`. Resume goes through `src/server/harness/resume.ts:154`. `multiRepoDispatch.launchArgs` (`src/shared/harness-capabilities.ts:843`) is the precedent for rendering `--add-dir` from a capability.
- SDK sessions already receive the reload command as a turn (`src/server/skills/reload.ts:274`). Keep that path (phased-plan finding F1).
- `installProblem` behind `skillInvocationForAgent` (`src/server/skills/invoke.ts:58`) checks global links.
- `session_remove` subscribers already exist (`src/server/file-comments.ts:77`).
- This phase defines every cross-phase contract listed in `phased-plan.md`.

## Implementation steps

1. Register `session-scoped-skills` (stage `preview`) in `src/shared/feature-flag-registry.ts`, with a label and description per `docs/feature-flags.md`.
2. Add `SessionSkillsSpec` and `sessionSkills: SessionSkillsSpec | null` to `HarnessCapabilities` in `src/shared/harness-capabilities.ts`. The spec names, per runtime, a delivery kind (`launch-args`, `sdk-option`, `app-server-roots`, `home-overlay`), the bundle subfolder layout, and the global folders that harness reads (for the duplicate rule). Set it to null for every harness except Claude.
3. Create `src/server/skills/session-bundle.ts`:
   - `materializeSessionBundle(session, agent)` copies each enabled catalog skill (`skillSourceDir`, `src/server/skills/catalog.ts`) into the harness subfolder as `mission-<id>/`, applies the duplicate rule, writes atomically per skill (temp sibling, then rename), and writes the manifest.
   - `updateLiveBundles(config)` applies a toggle to every live session.
   - Hold a retiring-folder set in this module, with `markRetiringSkillFolders(folders)` and `clearRetiringSkillFolders(folders)`. The duplicate rule ignores links in a retiring folder. Nothing in this phase marks a folder; Phase 4's cleanup does.
   - The bundle root sits under the state home, so a `MISSION_HOME` test daemon stays isolated.
   - Subscribe to `session_remove` through `Registry.subscribe` to delete a bundle, and sweep bundles for unknown sessions at daemon start.
4. Add `sessionDelivery(agent)` and `globalDelivery(agent)` in `src/server/skills/`. `sessionDelivery` reads the flag and the slot only; it never reads the global switch. `globalDelivery` reads the flag, the slot and the switch, which is fixed at false until Phase 4. `reconcile.ts` is unchanged in this phase.
5. Claude terminal: when `sessionDelivery("claude")` holds, materialize before spawn and add `--add-dir <bundle>/claude` through the capability, on both fresh launch and resume.
6. Claude SDK: add the bundle path to `additionalDirectories` on launch, relaunch (`sdk.ts:1895`) and restore (`src/server/sdk/supervisor.ts:1803`). Cover resident runs through the same option.
7. On toggle (`applySkillsConfig`, `src/server/skills/config.ts`), call `updateLiveBundles` before the reload generation bumps. `reloadTargets` consults the session's manifest generation for sessions under `sessionDelivery`.
8. Required-skill gate: under `sessionDelivery`, `installProblem` answers "can the catalog provide this skill" for a launch. For a live session it accepts the skill when **either** source delivers it: the session's manifest holds it, **or** the duplicate rule left it out because one of our global links for it exists in a folder that harness reads. Reuse the duplicate rule's own check for the second branch, so the gate and the bundle can never disagree. The gate rejects only when neither source provides the skill. During the preview rollout, global links still exist and bundles are often empty, so a manifest-only check would wrongly fail Plan, Pull Request and Retro gates.
9. Probe once on a real `claude` terminal that `/reload-skills` re-reads an `--add-dir` skill folder: add a throwaway skill, run the local slash command, no prompt. Record the result in the PR. If it does not, mark Claude's terminal runtime as next-launch only in the capability, and note it.

## Compatibility

With the flag off, behaviour is byte-identical: no bundle, no extra argument, the same gate. With the flag on, global links still exist, so the duplicate rule leaves a bundle empty for those skills. That is expected until Phase 4.

## Tests and verification

- Unit tests (`test/`): bundle copy and isolation from the catalog, atomic update, manifest, duplicate rule, removal on `session_remove`, startup sweep, predicates, the gate under both deliveries, and reload targets. The gate tests cover three live-session cases: the skill is in the manifest; the skill is absent from the manifest but globally linked (accepted); the skill is in neither (rejected). The duplicate-rule tests also show that a link in a retiring folder does not exclude the skill.
- `e2e/fixtures/fake-claude.mjs` records its argv. A spec turns the flag on, launches a Claude session, and asserts `--add-dir` and the bundle contents. A second case removes the global link fixture and asserts the bundle holds the skill.
- Run `npm run typecheck`, `npm run lint`, `npm run konsistent`, `npm run build`, `npm run smoke`, the new spec under `npm run test:e2e`, and the existing `skills-*` tests.

## Merge and exit criteria

All of the above pass. Flag-off behaviour is unchanged. The PR records the reload probe result.

## Downstream handoff

Phases 2 and 3 rely on the slot, the bundle API, the predicates and the duplicate rule exactly as named in `phased-plan.md`, and add only their own harness declarations. Phase 4 supplies the switch to `globalDelivery` only. Do not rename the flag id or the bundle layout.

## Cross-phase audit

- Defines every contract in `phased-plan.md`.
- Adopts finding F1 (keep the SDK reload path) in place of the source plan's `reloadSkills()` step.
- Revision 3: the live-session gate accepts a skill that the manifest holds or that a global link delivers (the duplicate rule's check). A manifest-only gate would reject skills during the preview, while global links remain and bundles leave them out. Contract 7 in `phased-plan.md` and section 6 of `plan.md` say the same. Phase 4 needs no change: it adds each skill to the bundle before removing its link, so one source always satisfies the gate.
- Revision 4: adds the retiring-folder set to the duplicate rule, so Phase 4 can copy skills into live bundles before removing their links.
- Revision 5: `sessionDelivery` never reads the global switch, so sessions keep their bundles while the switch is on (contract 5).
