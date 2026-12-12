# Session-scoped skills: phased implementation

Source plan: `docs/plans/session-scoped-skills/plan.md`, managed plan `da70bff2-ecb5-4be5-8c38-fa355e544425`, approved at revision 5. The operator approved revision 1 and selected **Create phased implementation plan** (D13). Later revisions were each approved and are part of these requirements:

- **Revision 3:** the live-session gate accepts a skill from the bundle or a global link (contract 7).
- **Revision 4:** the retiring-folder set that cleanup uses (contract 3).
- **Revision 5:** `sessionDelivery` does not read the global switch (contract 5), and Phase 5 waits for an operator answer before changing the flag stage.

Decisions D1 to D13 in the source plan are requirements here, not open questions.

## Findings from the repository that change the source plan's route

| # | Source plan said | Repository shows | Consequence |
|---|---|---|---|
| F1 | SDK Claude sessions are excluded from the reload loop and need `reloadSkills()` | `src/server/skills/reload.ts:274` already reaches SDK sessions by sending the reload command as a turn, gated on `activePaneDialog` | Phase 1 keeps the existing SDK path; `reloadSkills()` is optional, not required |
| F2 | Ten implementation phases | Foundation alone has no consumer, Codex app-server alone ships inert, docs and Settings have no value apart from the behaviour they describe | Consolidated into five vertical phases plus one deferred follow-up (see Sizing) |
| F3 | Attention-inbox notice owner unknown | Attention items are derived in shared and web code (`src/shared/alerts.ts`, `src/web/useAttentionDismissals.ts`); `ProductIssueService` (`src/server/product-issues.ts`) is the closest daemon-originated notice owner | Phase 4 picks the existing owner after reading both; it must not add a parallel inbox source |
| F4 | Bundle cleanup on removal | `session_remove` subscribers already exist (`src/server/file-comments.ts:77`, `src/server/file-comment-walkthrough-port.ts:214`) through `Registry.subscribe` | Phase 1 follows that subscriber pattern; no second eviction path |

## Sizing

Estimated non-test implementation lines: **1,600 to 2,200**. Assumptions: session bundle and predicates about 350; Claude delivery, gate and reload changes about 300; Pi about 100; Gemini overlay changes about 200; Codex app-server call about 80 and terminal `CODEX_HOME` overlay with rollout mapping and discovery about 450 to 600; Settings switch, panel and setting declaration about 250; cleanup and notice about 200; docs and flag stage about 100.

Phase count rationale:

- **Phase 1 joins the foundation to Claude** so the bundle, flag, predicates and capability slot ship with a real consumer and an end-to-end test, instead of an inert layer.
- **Phase 2 joins Pi and Gemini**: both are small launch-argument or overlay changes over Phase 1's contract, and together they stay well within one reviewable PR.
- **Phase 3 is Codex alone** because the terminal `CODEX_HOME` overlay touches rollout discovery, resume and auth linking, the riskiest change in the plan. App-server and terminal stay together so Codex declares its capability once, with both runtimes covered.
- **Phase 4 joins Settings to the global cleanup**: the switch is the restore path for the cleanup, and the panel's per-harness status only makes sense once every harness can deliver.
- **Phase 5 flips the flag to default-on** and writes the reversal narrative. It is separate because the flip should follow a preview soak of Phase 4, and it is a behaviour change, not documentation alone. A task dependency cannot express the soak, so the Phase 5 task is released when Phase 4 merges, files an attention-inbox question as its first action, and changes nothing until the operator answers that the preview ran without regressions (see its entry criteria).
- **Flag retirement is deferred, not scheduled.** D10 requires it, but it depends on a soak period after Phase 5, which a task dependency cannot express. It is recorded below to be scheduled when the soak ends.

## Phases

| Phase | File | Depends on | Effort |
|---|---|---|---|
| 1. Session skill bundle and Claude delivery | `phase-1-session-bundle-and-claude.md` | planning session | L, 3 to 4 days |
| 2. Pi and Gemini delivery | `phase-2-pi-and-gemini.md` | Phase 1 | M, 2 to 3 days |
| 3. Codex delivery | `phase-3-codex.md` | Phase 1 | XL, 4 to 5 days |
| 4. Global install switch and global link cleanup | `phase-4-settings-and-global-cleanup.md` | Phases 2 and 3 | M, 2 to 3 days |
| 5. Default-on | `phase-5-default-on.md` | Phase 4 | S, 0.5 to 1 day |
| Deferred: retire the flag | not scheduled | Phase 5 plus soak | S |

```mermaid
flowchart LR
  P1[1 Bundle + Claude] --> P2[2 Pi + Gemini]
  P1 --> P3[3 Codex]
  P2 --> P4[4 Switch + cleanup]
  P3 --> P4
  P4 --> P5[5 Default-on]
  P5 -.soak.-> R[Retire flag, deferred]
```

**Concurrency:** Phases 2 and 3 depend only on Phase 1 and may run and merge in either order. They touch different harness folders and each adds only its own `sessionSkills` declaration. **Merge order:** 1, then 2 and 3 in any order, then 4, then 5.

## Cross-phase contracts

Owned by Phase 1 and not changed later without amending this file:

1. **Flag id** `session-scoped-skills` in `src/shared/feature-flag-registry.ts`, stage `preview`.
2. **Bundle owner** `src/server/skills/session-bundle.ts`. Layout `<state>/session-skills/<session id>/<harness>/...`; Claude's subfolder is `claude/.claude/skills/mission-<id>/`. Skills are copies, written atomically per skill, with a manifest `{ generation, skills: string[] }`.
3. **Duplicate rule:** a skill is left out of a bundle while one of our `mission-` or `fleet-` links for it exists in any folder that harness reads. The capability slot declares those folders. Folders in the bundle owner's **retiring-folder set** do not count. Phase 1 provides the set (`markRetiringSkillFolders(folders)` and `clearRetiringSkillFolders(folders)`); it stays empty until Phase 4's cleanup uses it.
4. **Capability slot** `sessionSkills: SessionSkillsSpec | null` on `HarnessCapabilities`. A harness declares it only when every runtime it has can receive a bundle. Launchers read the slot and never compare agent names.
5. **Predicates** `sessionDelivery(agent)` and `globalDelivery(agent)` in `src/server/skills/`. `sessionDelivery` reads only the flag and the slot, and never the global switch. `globalDelivery` reads the flag, the slot and the switch. Phase 1 defines both, with the switch treated as false. Phase 4 supplies the real switch value to `globalDelivery` only, without changing either signature. With the switch on, both can hold; the duplicate rule keeps sessions from loading a skill twice.
6. **Lifecycle:** materialize before launch and resume; update on toggle; delete on `session_remove` through `Registry.subscribe`; sweep orphans at daemon start.
7. **Required-skill gate:** under `sessionDelivery`, `installProblem` answers from the catalog at launch. For a live session it accepts a skill that the bundle manifest holds **or** that one of our global links delivers in a folder that harness reads, using the duplicate rule's own check. It rejects only when neither source provides the skill.

Owned by Phase 4: the `globalInstall` setting in `SkillsConfig`, the reconciler's removal under the predicates, and the one-time notice marker.

## Verification across phases

Each phase runs its focused unit tests, `npm run typecheck`, `npm run lint` and `npm run konsistent`. Phases with launch or UI changes also run `npm run build`, `npm run smoke` and their `npm run test:e2e` specs on the fake agents (no model tokens). After Phase 4, one end-to-end pass with the flag on launches each harness's fake agent and asserts that nothing is written to the isolated global folders.

## Deferred follow-up: retire the flag

After Phase 5 has soaked with no regressions, remove the `session-scoped-skills` flag and its flag-off branch, following the retirement steps in `docs/feature-flags.md`. Global delivery then remains only behind `globalInstall` and the D9 fallback. Schedule this as a task when the soak ends.
