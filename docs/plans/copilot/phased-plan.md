# Copilot: phased implementation

**Source plan:** [`plan.md`](plan.md), managed plan `dff7672f-885c-4aca-8040-77297f8be3b5`. The
operator approved revision 1 and selected **Create phased implementation plan** (R5.1). This
index and the phase files are the implementation route.

## Incorporated decisions

Every row R1.1 to R5.1 in the source plan's
[Decisions recorded](plan.md#decisions-recorded) table is a requirement here. The phases below
assign each requirement to one owning phase; a requirement with parts in several phases names each
part's phase (see [Requirement ownership](#requirement-ownership)). R5.1 is met by this index itself.

One decision was made during phasing. The reviewed draft's Phase 5 (acting) and Phase 6 (fallback
wiring and the eval gate) are now one **Phase 5**. On its own, Phase 6 was a few hundred lines of
defaults plus one console chip, with no merge value. The source plan's section 8 was updated to
match.

## Findings that shaped the phases

- **Residents.** A resident is an ordinary `resident` task with an Agent SDK session, launched only
  through `ResidentManager.launch` (`src/server/residents/manager.ts`). Built-ins are reconciled
  into profile revisions at daemon start (`src/server/residents/store.ts`). Edits and archives of
  built-ins are refused. Nothing launches or relaunches a resident automatically. Copilot needs
  three things today's residents lack: a supervisor, a profile override layer and a `system`
  marker. Phase 2 owns all three.
- **Mission MCP tools by kind.** `KIND_MISSION_MCP_TOOLS` (`src/server/mission-mcp.ts`) gives every
  `resident` only `schedule_next_iteration`, `get_resident_instructions` and
  `propose_resident_instruction_changes`. Copilot's wider tool list is a per-profile requirement
  added in Phase 2. Each later phase adds the tools it introduces to that one list.
- **Achievements are invisible to agents**, and `test/achievements-agent-invisibility.test.ts`
  pins that rule. Phase 4 owns the single exception.
- **Provider exhaustion** is classified only in app-owned LLM calls and in workflows
  (`src/server/llm/provider-failure.ts`, `src/server/workflows/engine.ts`). Resident SDK sessions do
  not act on it, so Phase 0 adds that detection.
- **The docs are not packaged.** `scripts/builtin-markdown.ts` embeds exact Markdown bytes because
  `docs/` is not in the app (`electron-builder.yml`). Phase 1 follows the same pattern for the docs
  index.
- **There is no bottom drawer.** The bottom edge holds only voice surfaces (`.vi-status-line`,
  `.vi-floating`, `.voice-card-stack`). `TranscriptPanel` needs only `session` and `canSend`.
  Phase 3 builds the console on it.
- **`#` links fall through.** Markdown `#` links bypass the workspace link handler
  (`src/web/lib/workspaceLinks.ts`), and Settings sub-anchors are not in the hash. Phase 3 fixes
  both for the console.
- **The task-kind docs text has no heading** in `docs/dispatch-and-backlog.md`: it sits under
  "Attaching more than one repository". Phase 1 adds a **Task kinds** heading so recipes and the
  eval set can cite it.

## Sizing

The estimate is about **6,500 to 8,500 non-test production lines** across shared schemas, the
daemon, the generator, MCP tools and the dashboard. It assumes:

- recipes and persona text are counted as content, not code;
- the console reuses `TranscriptPanel` rather than building a renderer;
- the fallback reuses `ResidentManager.launch` rather than adding a second launch path.

**Why six phases.** One task this size is beyond what a mid-tier model can implement and verify
reliably. The boundaries below are each a working state behind a flag. Each split is justified:

- **Phase 0 (fallback)** is a general resident feature with its own flag and mock-up decision,
  and nothing in Copilot depends on it until Phase 5. Folding it into Copilot would serialize
  independent work.
- **Phase 1 (knowledge)** is a self-contained build pipeline and two tools. It runs alongside
  Phase 0, and Phase 2 needs it for the persona's digest.
- **Phase 2 (system resident)** changes resident persistence and lifecycle: overrides, the
  supervisor and visibility. Combining it with the console would put a migration and a large UI
  surface in one review.
- **Phase 3 (console)** is the largest UI slice and needs Phase 2's always-running session to have
  something to talk to.
- **Phase 4 (memory and teaching)** adds the learner record, the tip engine and the achievements
  exception. That privacy change deserves its own review, and Phase 4 needs the console to show
  tips.
- **Phase 5 (acting, fallback and eval)** widens Copilot's powers last, after the read-only
  experience works. It needs Phase 0 for the fallback.

## Phases

| Phase | File | Outcome | Direct prerequisites | Flag | Effort |
|---|---|---|---|---|---|
| 0 | [`phase-0-resident-model-fallback.md`](phase-0-resident-model-fallback.md) | Any resident can fall back to a second harness and model when its primary is unavailable or exhausted, and return later | none | `resident-model-fallback` | L |
| 1 | [`phase-1-knowledge-pack.md`](phase-1-knowledge-pack.md) | A generated, test-checked knowledge digest and an embedded docs index with two lookup tools | none | `copilot` (declared) | M |
| 2 | [`phase-2-system-resident.md`](phase-2-system-resident.md) | Copilot runs as an always-on, supervised, editable built-in resident with read-only tools | 1 | `copilot` | L |
| 3 | [`phase-3-console.md`](phase-3-console.md) | The Copilot console: dock, sizes, Shift+C, conversation, greeting, links, highlights, voice and palette entry, and the per-turn origin that refuses highlights on wake turns | 2 | `copilot` | L |
| 4 | [`phase-4-memory-and-teaching.md`](phase-4-memory-and-teaching.md) | Learner record and memory view, tip engine, daily wake, achievements access, teaching level | 3 | `copilot` | L |
| 5 | [`phase-5-acting-and-fallback.md`](phase-5-acting-and-fallback.md) | Copilot acts when asked, edits its own settings, offers Launch Sidekick, uses the fallback, and the eval gate exists | 0, 4 | `copilot` | L |

```mermaid
flowchart LR
  P0[Phase 0: resident model fallback] --> P5
  P1[Phase 1: knowledge pack] --> P2[Phase 2: system resident]
  P2 --> P3[Phase 3: console]
  P3 --> P4[Phase 4: memory and teaching]
  P4 --> P5[Phase 5: acting, fallback, eval]
```

### Concurrency and merge order

- **Group A:** Phase 0 and Phase 1 start at once. They share no API or migration, but Phase 0 edits
  docs and `FEATURE_FLAGS`, which the knowledge generator reads, so whichever merges second runs
  `npm run copilot-knowledge` after rebasing. From Phase 1 on, every phase that edits a manifest
  source (docs, flags, `ACTIONS`) regenerates in the same change, or the freshness test fails.
- **Schema version:** Phases 0, 2 and 3 each bump `CURRENT_DATABASE_SCHEMA_VERSION`. Phase 0 can
  run beside Phase 2 or 4, so whichever merges second renumbers its migration.
- **Phase 0 against Phases 2 to 4:** Phase 0 can merge before, between or after any of them, because
  they share no contract. Both Phase 0 and Phase 2 edit `src/shared/residents.ts` and the resident
  editor, so the later of the two rebases. Phase 2 stores execution overrides per field through
  a partial derived from the execution section schema, and never names `fallback`, so either merge
  order type-checks and a newly shipped fallback default reaches users who overrode other fields.
- **Phases 1 to 4** merge in order, then Phase 5 after both Phase 0 and Phase 4.

## Cross-phase contracts

These are stated once here. Each phase file refers to them by name.

1. **C1. Copilot identity.** The profile id is `builtin:copilot`; the display and reference name is
   `Copilot`; the persona file is `personas/copilot.md`. Code tests it with
   `isSystemResident(profile)` from `src/shared/residents.ts`, never by comparing the id. Phase 2
   creates these.
2. **C2. Copilot tool list.** One exported constant, `COPILOT_MISSION_MCP_TOOLS`, in
   `src/server/mission-mcp.ts`. A requirement only pre-approves tools on the launch argv, because
   the bundled server registers every tool for every session, so Phase 2 also adds a daemon gate
   that refuses any Mission MCP call from a Copilot session whose tool is not in the list.
   "Not in the list" therefore means refused, not absent. It is also the per-profile requirement
   unioned into a Copilot run's tools. Entries are tool names, except that `mission_settings` is
   listed per action (`mission_settings:find`, `mission_settings:get`, `mission_settings:set`) and
   the gate matches the call's `action` argument. Phase 2 creates the list with the Copilot-only
   lookup tools from Phase 1 plus the Read and Loop groups (`mission_settings` find and get only).
   Phases 3 to 5 append the tools of the groups they implement: `copilot_show` (3);
   `copilot_record_learning`, `copilot_get_achievements` and `spoken_reply` (4);
   `update_copilot_settings` and the Act group, including `mission_settings:set` (5). The groups
   and the Never list are those in the source plan's section 5.
3. **C3. Copilot caller check.** `copilotCaller(c)` in `src/server/copilot/caller.ts` resolves a
   signed live MCP caller and returns it only when its session is the live run of a
   `system` resident. Every `copilot_*` route and `update_copilot_settings` use it. Phase 2
   creates it.
4. **C4. Flags.** `copilot` is declared in Phase 1 in `src/shared/feature-flag-registry.ts` as a
   `preview` flag, with a protected `sessionSetting` reason: Copilot must not switch itself off.
   `resident-model-fallback` is declared in Phase 0. A phase gates its server routes with
   `requireFeature` and its UI with `useFeatureFlag`.
5. **C5. Overrides.** Table `resident_profile_overrides (profile_id TEXT PRIMARY KEY,
   overrides_json TEXT NOT NULL, revision INTEGER NOT NULL, updated_at INTEGER NOT NULL)`.
   - The value is a partial profile validated by `ResidentProfileOverridesSchema`.
   - It is merged over the shipped defaults by `applyProfileOverrides(defaults, overrides)`.
   - Only system residents accept overrides.
   - Phase 2 creates it. Phases 4 and 5 add keys to the schema; they never add a table.
6. **C6. Restart for a system resident.** `restartSystemResident(profileId, reason, options?:
   {resetState?: boolean})` on the
   supervisor completes the live run automatically and launches the latest revision. It never
   opens the Complete dialog. Phase 2 creates it. Phase 4 (Reset state) and Phase 5 (self-edit)
   call it.
7. **C7. Docs index.** `dist/copilot/docs-index.json`, with sections keyed `path#anchor`, read by
   `src/server/copilot/docs-index.ts`. The digest is `src/server/copilot/knowledge.generated.ts`,
   which exports `COPILOT_DIGEST` and `COPILOT_DIGEST_HASH`. Phase 1 creates both. The app version is
   not in the module: Phase 2's Copilot contributor adds `SERVICE_VERSION` beside the digest at
   launch.
8. **C8. Learner record.** `$RESIDENT_STATE_DIR/copilot-learner.json`, validated by
   `CopilotLearnerSchema` in `src/shared/copilot.ts`. Its only daemon writer is
   `src/server/copilot/learner.ts`, atomically. The file sits in `RESIDENT_STATE_DIR`, which the
   agent can also write, so the persona routes the agent's changes through
   `copilot_record_learning`, and every read validates (an invalid file shows **Memory needs
   repair**). Phase 4 creates it. Phase 5 adds
   `connectorGrants`.
9. **C9. Console events.** The server event `copilot_show` and the dashboard store
   `src/web/copilot/store.ts`, holding the open state, size, dock side, unread count and pending
   tip. `useEventStream.ts` handles the event exhaustively. Phase 3 creates both. Phase 4 adds the
   `copilot_tip` event.
10. **C10. Wake turns cannot act.** Phase 3 adds `resident_runs.turn_origin` (`wake` | `human`),
    `residentTurnOrigin(runId)` and the refused set `COPILOT_WAKE_REFUSED_TOOLS`, starting with
    `copilot_show`. Phase 4 appends `spoken_reply`. Phase 5 appends the Act group, including
    `mission_settings:set`, and `update_copilot_settings`. A wake turn may call only the Read and
    Loop groups, `copilot_search_docs`, `copilot_read_doc`, `copilot_get_achievements` and
    `copilot_record_learning`; every other tool goes into the refused set in the change that adds
    it to C2. Before Phase 5 the Phase 2 gate refuses every Act tool.

## Requirement ownership

| Requirement (source plan) | Phase |
|---|---|
| Model fallback option, mock-up choice, exhaustion detection, return at next wake (R1.3, R2.3 to R2.5) | 0 |
| Digest, manifest, recipes, docs index, lookup tools, freshness tests, cap (R1.4) | 1 |
| Name, system resident, auto-launch and relaunch, overrides, Reset to defaults, Copilot section, hidden from drawer and Board, no connectors by default, $10 cap, custom instructions (R1.2, R1.5, R1.11, R2.6, R2.11, R2.14, R2.15, R3.1 to R3.3) | 2 |
| Console, dock side, sizes, Shift+C, navigation persistence, first run, links, highlight, voice, palette (R4.2 to R4.5, R2.16 reference name in use) | 3 |
| Memory and learner record, tip engine, rate limits, daily wake, achievements tool, teaching level derivation (R1.6 to R1.8, R2.7 to R2.9, R2.13, R4.1) | 4 |
| Act tools without confirmation, Act refusal on wake turns, self-edit with restart, connector grants, Launch Sidekick, Sidekick boundary, fallback defaults, chip and both-unavailable state, eval gate (R1.1, R1.9, R2.1, R2.2, R2.10, R2.12, R3.4 to R3.6) | 5 |

Requirements with parts in several phases:
- **R1.3:** the fallback mechanism is Phase 0; Copilot's Sonnet 5.5 default is Phase 2; its GPT
  Terra fallback default is Phase 5.
- **R1.2:** the daily wake is Phase 4; Copilot turning its own wake off is Phase 5.
- **R2.9:** the `turn_origin` signal and the `copilot_show` wake refusal are Phase 3; the
  `spoken_reply` wake refusal is Phase 4; the Act group and `update_copilot_settings` refusals
  are Phase 5.
- **R3.2:** the Residents page section is Phase 2; the console's Settings button is Phase 3.

## Final verification

- `npm run typecheck`, `npm run lint`, `npm run konsistent` and `npm test` pass in every phase.
- `npm run build` and `npm run smoke` pass in every phase, since each adds a build or runtime
  surface and `npm run test:e2e` needs a build.
- Every phase that edits a knowledge source runs `npm run copilot-knowledge` and commits the result.
- Every phase that edits `personas/copilot.md` runs `npm run personas`.
- `npm run test:e2e` passes in every phase with UI: 0, 2, 3, 4 and 5.
- After Phase 5:
  - with only `copilot` and `resident-model-fallback` on, a fresh state home starts Copilot by
    itself;
  - Shift+C opens the console;
  - a question is answered with a doc citation through the fake agent;
  - a tip appears from a fixture event;
  - "schedule a task" creates one;
  - a fake Claude exhaustion moves Copilot to the fake Codex fallback.
- The real-model eval run is by hand, with the operator's approval for the token spend, before
  any default-on proposal.
