# Phase 3: Engine flip, Gemini sessions run on `agy acp`

Source: `docs/plans/gemini-antigravity-migration/plan.md` (sections 5 to 8), `phased-plan.md`, `spike-findings.md`. Decisions: D1, D4, D8, D10 to D13, D15, D16.

## Outcome
With the preview flag on, dispatching a Gemini session starts `agy acp --disable-telemetry` under the operator's own agy login. The session streams text and tool calls, sends approvals to the Attention Inbox, honours default, accept-edits, plan and auto modes (auto-approved calls are marked), and can be interrupted, resumed, forked and closed. The Gemini CLI session paths are gone (hard flip, no switch back).

## Entry criteria
Phases 1 and 2 are merged.

## Scope, in execution order
1. **Spawn** (`sdk-deps.ts`): resolve executable `agy`, spawn `agy acp --disable-telemetry` in its own process group, and drop `GEMINI_CLI_HOME` and the home overlay. Version gate: below the minimum in `spike-findings.md`, refuse with the `agy update` remedy (D16). If Phase 6 already added the version-gate helper, reuse it; otherwise create it here and Phase 6 reuses it.
2. **Launch** (`acp-launch.ts`): replace the Gemini CLI trust env, `--skip-trust`, the `--policy` TOML and `--include-directories` with `additionalDirectories` on `session/new`, plus agy's mode and permission flags. Bypass maps to `--dangerously-skip-permissions` only when the existing bypass setting allows it.
3. **Protocol** (`acp-protocol.ts`): add `sessionCapabilities` (resume, fork, close, list), `_meta.antigravity` (`systemPrompt.append`, `autoReview`, `tier`) and the auth methods. Keep the existing ACP v1 types.
4. **Driver** (`sdk.ts`): keep the state machine, queueing, permission bridge, cancel and `AppServerClient`. Use resume or load as the findings show. Add fork and close. Map modes per D15 and surface `autoReview` on tool calls in the transcript. Do not call `authenticate` for OAuth methods; call it for `gemini-api-key` or `agent-platform` only if the findings require it.
5. **Diagnosis** (`auth-diagnosis.ts`): add `signed-out` ("Run `agy acp --login` in a terminal"), `not-installed`, `too-old` and `interactive-prompt`, and reuse `unsupported-account` for agy tier refusals. Give API-key and Vertex remedies that name agy's setting without writing it (D4).
6. **Instructions**: deliver standing instructions through `_meta.antigravity.systemPrompt.append`. Append a new id to `STANDING_INSTRUCTIONS_MECHANISMS` (`src/shared/standing-instructions.ts`) and keep `gemini-home-memory` (append-only).
7. **Transcript**: live view from `session/update`. History from agy's transcript file through a format-guarded reader, or, if the findings say it is unusable, a Mission Control record of the stream. Export one locator that Phase 5 reads usage through. Delete the chat-file reader in `transcript.ts`.
8. **Model catalog** (`model-catalog.ts`): list models from agy (ACP or `agy models`, per the findings) so session model ids match agy. `session/set_model`.
9. **Runtime**: Gemini becomes SDK-only. `harnesses.sessionRuntime.gemini` defaults to `sdk` (`src/server/harnesses.ts:39`), and a saved `terminal` is coerced at read time. The capability entry (`src/shared/harness-capabilities.ts`, gemini block) drops terminal support and is labelled "Gemini (Antigravity)".
10. **Delete**: `launch.ts`, `hooks.ts` (D13), `home-overlay.ts`, `settings-path.ts`, terminal-only parts of `detect.ts`, `control.ts` and `tui.ts`, the `--acp` mode of `e2e/fixtures/fake-gemini.mjs`, `scripts/probe-gemini-harness.ts` and the tests that covered only these. Also the daemon's private overlay directories under the Mission state home, cleaned at startup. If Phase 6 has already merged, also retire the `gemini` executable (the id stays in `EXECUTABLE_IDS`, append-only) and delete the rest of `fake-gemini.mjs`. Otherwise keep both for Phase 6, whose `headless` runner still uses them.

## Non-goals
Mission MCP, Residents and skills (Phase 4). Usage and effort (Phase 5). The offline runner (Phase 6). Any handling of old Gemini CLI sessions (D11).

## Tests and verification
- Unit: the driver replays `probe-<version>.jsonl` (permission round-trip, modes, `autoReview` marker, cancel, load or resume, fork, close); version gate; diagnosis kinds; runtime coercion; retained ids.
- E2E on `fake-agy`: update `gemini-sdk-session.spec.ts` and `gemini-flag-and-dispatch.spec.ts` for dispatch, streamed reply, Inbox approval (`AGY_ASK`), interrupt (`SLOWLY`), resume after a daemon restart, plan and auto modes with the marker, the model picker, and the signed-out remedy.
- `npm run typecheck`, `npm run lint`, `npm run konsistent`, focused tests, `npm run build`, `npm run smoke`, the touched e2e specs.
- Operator live checklist items 1 to 6 and 11 (model only), in the PR.

## Merge and exit criteria
Gemini sessions run on agy end to end on the fake and live. No code path spawns `gemini --acp`. Flag-off behaviour is unchanged.

## Downstream handoff
Phases 4 and 5 rely on: the per-session `session/new` builder (they add `mcpServers` there), the transcript locator, the mode mapping and the capability entry shape. Keep the new standing-instruction id.

## Cross-phase audit
- Phase 1 kinds are extended, not renamed.
- The model catalog moved here from the source plan's Phase 5 (phased-plan finding 2).
- Deletions moved here from the source plan's revision 1 Phase 7 (finding 1).
- Shared with Phase 6, whichever lands second: retiring the `gemini` executable, deleting the remainder of `fake-gemini.mjs`, and reusing the version-gate helper.
