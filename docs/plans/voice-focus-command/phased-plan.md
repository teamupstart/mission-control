# Focus a session by voice: phased implementation

Source plan: `docs/plans/voice-focus-command/plan.md` (managed plan
`4b12dd63-2c10-435e-9d58-e4ac59dda3c4`). Code checked at `355402a6b`. This index splits the adopted
plan into two merge units and records how they fit together. Each phase file stands on its own for
the agent that implements it.

## Incorporated decisions

The operator's review `75a8f64f` (2026-12-07) is recorded in the source plan's Adopted decisions
table, with the planner's six readings under "Readings of the review". The phases treat both as
requirements. In short:

- D1 "focus" and "focus on"; D2 any words before the verb within the first five words; D3 the exact
  verb only; D4 exact or one sound-alike focuses, a near miss or several matches asks.
- D5 gated by `voice` alone; D6 never take focus from another app, with a setting to allow it;
  D7 notices for agents that are not running, Relaunch for a stopped resident.
- D8 the command works from any editor; D9 ordinary dictation after a focus; D10 the unknown-name
  notice rule; D11 no card on success and a spoken line, on by default, with ten phrasings.
- D12 the macOS listener never rewrites the verb; D13 two phases.
- Revision 4, after pull request review and at the operator's direction (question `efe51428`):
  the dictation exception holds a phrase back only while a focus request is on its way to the
  window, the router types it back when that request is never claimed, and the live-words hold
  covers a four-word name plus a closing phrase. Phase 1 owns all of it; the cross-phase contracts
  below are unchanged.

## Findings from the investigation

The source plan's 15 findings were checked against the code before the phases were drawn. Three
more shape the phase boundaries:

1. **The dashboard owns the dictation editor.** `DictationEditor` lives inside the
   `useVoiceOpenCards` effect (`src/web/lib/voice-open-cards.ts:157-163`), which listens for the
   `voice-dictation` window event and inserts only into the field it reported. So the window that
   owns the field must both retract a preview and type a phrase back; Phase 1 adds a
   `voice-dictation-retract` event beside the existing one.
2. **The dashboard does not hold the Voice config.** Settings > Voice reads `GET /api/voice/config`
   itself. So the daemon reads "Bring Mission Control forward" and sends the result in the focus
   event's `activate` field, rather than the dashboard reading the setting.
3. **Spoken lines resolve their voice per purpose.** `VoiceStateStore`'s speech target check
   (`src/server/voice/state.ts:205-208`) gates `ask` with `askAloudPossible`. The new
   `confirmation` purpose needs its own predicate there, beside `ask`.

## Sizing and phase count

Estimated non-test implementation lines, across every layer:

| Area | Estimate |
| --- | --- |
| Shared grammar, matcher extraction, confirmation lines, types and config schema | 250 to 330 |
| Router, open-cards tracking, routes and the speech purpose | 330 to 430 |
| Dashboard handler, composer focus result, dictation retract, cards, Recently heard, Settings rows, App wiring | 330 to 430 |
| Desktop preload and main process, settings onboarding | 60 to 90 |
| macOS listener guard | 15 to 30 |
| Total | about 1,000 to 1,300 |

Assumptions: the grammar reuses the address window's counting and relay guard instead of a second
copy; the request round trip follows the inbox-action shape; no database migration.

The total is well above 200 lines, so the default would still be one phase unless a boundary
reduces risk. The operator chose two (D13), and the boundary holds up on its own:

- Phase 1 is one vertical slice. Splitting it by layer would leave a daemon command with no
  dashboard to move, or a dashboard handler nothing sends to.
- Phase 2 needs a different environment: a Mac with the release Swift listener and the downloaded
  speech models, and the operator's recordings when supplied. Its holdout must be written after
  Phase 1 fixes the rules, so it cannot run before Phase 1 merges. Combining it with Phase 1 would
  hold the whole feature behind a model-backed run that CI cannot perform.

## Phases

| Phase | File | Owns | Direct prerequisites |
| --- | --- | --- | --- |
| 1. The focus command | `phase-1-focus-command.md` | F1 to F10, F11 except the macOS listener guard, F12, F13, F15, and the text corpus for F14 | The planning pull request |
| 2. Listener guard and measurement | `phase-2-listener-guard-and-measurement.md` | The macOS listener part of F11 and the audio measurement for F14 | Phase 1 |

```mermaid
flowchart LR
  P[Planning pull request] --> A[Phase 1: the focus command]
  A --> B[Phase 2: listener guard and measurement]
```

No two phases run concurrently: Phase 2 consumes Phase 1's grammar, corpus and routing. Merge order
is Phase 1, then Phase 2.

## Cross-phase contracts

Phase 1 fixes these; Phase 2 relies on them and must not change them:

- The grammar in `src/shared/voice-commands.ts`: the verb "focus" or "focus on" within the first
  five words, at most four lead words, the address window's relay guard, a name of at most four
  words, the closing words "please", "thanks", "thank you" and "now".
- The corpus format in `test/fixtures/voice-focus-corpus.ts`: each case's text, label (command,
  ask, notice, mention, ambient, misheard verb, noise) and expected outcome, and the scoring helper.
- The Recently heard rules `focus` and `focus-unsure`, which the audio run reads to score outcomes.
- The roster the corpus uses: `PREFIX_AUDIO_ROSTER` plus Stevie and Potato.

Phase 2 owns the listener guard and the measurement section of `docs/voice.md`. It adds holdout
cases to the corpus file without changing existing cases or labels. If the measurement shows a
misheard verb spelling recurring, Phase 2 reports it; adding it as an alias is a new operator
decision (D3), not part of Phase 2.

## Final verification

When both phases have merged:

- `test/voice-focus-command.test.ts`, `test/voice-router-focus.test.ts` and the routing tests pass in
  CI, with every corpus case scored and zero wrong agents.
- `e2e/specs/voice-focus-command.spec.ts` passes in CI; its audio test skips there and its last
  recorded run is in `docs/voice.md`, "Focus command measurements".
- The signed-build manual checks in Phase 1 are recorded in its pull request.
- `docs/voice.md`, `docs/event-stream.md` and `docs/session-settings-inventory.md` describe the
  shipped behaviour.
