# Phase 3: Engine flip at parity, Gemini sessions run on `agy acp`

Source: `docs/plans/gemini-antigravity-migration/plan.md` (sections 5 to 8), `phased-plan.md`, `spike-findings.md`. Decisions: D1, D4, D8, D10 to D17.

## Outcome
With the preview flag on, dispatching a Gemini session starts `agy acp --disable-telemetry` under the operator's own agy login. The session streams text and tool calls, sends approvals to the Attention Inbox, honours default, accept-edits, plan and auto modes (auto-approved calls are marked when agy sends `autoReview`, which agy 1.5.28 never did: `spike-findings.md` answer 6), and can be interrupted, resumed, forked and closed. The Gemini CLI session paths are gone (hard flip, no switch back).

**No-regression floor.** Because the flip is hard (D10), this PR also carries every capability a flag-on Gemini session has today, so nothing is lost between merges. That means Mission MCP tools, Resident MCP servers, managed skills, standing instructions, per-turn token usage in `usage_ledger` and Ensemble participation. Revision 3 of the plan folded the former Phase 4 (MCP, Residents, Ensembles, skills) and the token-usage part of Phase 5 into this phase for that reason.

## Entry criteria
Phases 1 and 2 are merged.

## Spike findings that change this route
Phase 2 measured agy 1.5.28 (`spike-findings.md`, "Route changes for later phases"). The steps below already reflect it: usage counts that do not overlap and may be missing (answers 14 and 15), the model reset after load or resume (answer 10), the skills directory that does not move (answer 20), no `autoReview` marker in practice (answer 6), the quota refusal sent as reply text (answer 15), and Resident isolation only through a private `--gemini-dir` (answer 18).

## Scope, in execution order
1. **Spawn** (`sdk-deps.ts`): resolve executable `agy`, spawn `agy acp --disable-telemetry` in its own process group, and drop `GEMINI_CLI_HOME` and the home overlay. Version gate: below the minimum in `spike-findings.md`, refuse with the `agy update` remedy (D16). If Phase 6 already added the version-gate helper, reuse it; otherwise create it here and Phase 6 reuses it.
2. **Launch** (`acp-launch.ts`): replace the Gemini CLI trust env, `--skip-trust`, the `--policy` TOML and `--include-directories` with `additionalDirectories` on `session/new`, plus agy's mode and permission flags. Bypass maps to `--dangerously-skip-permissions` only when the existing bypass setting allows it.
3. **Protocol** (`acp-protocol.ts`): add `sessionCapabilities` (resume, fork, close, list), `_meta.antigravity` (`systemPrompt.append`, `autoReview`, `tier`) and the auth methods. Keep the existing ACP v1 types. Add `cachedWriteTokens` to `AcpPromptUsage`, make `usage` optional on every stop reason, and document that agy's counts do not overlap: `inputTokens` excludes cached tokens, unlike Gemini CLI's (`spike-findings.md` answer 14).
4. **Driver** (`sdk.ts`): keep the state machine, queueing, permission bridge, cancel and `AppServerClient`. Use resume or load as the findings show. Add fork and close. Map modes per D15 and surface `autoReview` on tool calls in the transcript. Do not call `authenticate` for OAuth methods; call it for `gemini-api-key` or `agent-platform` only if the findings require it.
5. **Diagnosis** (`auth-diagnosis.ts`): add `signed-out` ("Run `agy acp --login` in a terminal"), `not-installed` and `too-old`. Reuse Phase 1's `unsupported-account` for agy tier refusals and Phase 1's `interactive-prompt` for agy's interactive login prompt. Give API-key and Vertex remedies that name agy's setting without writing it (D4).
6. **Instructions**: deliver standing instructions through `_meta.antigravity.systemPrompt.append`. Append a new id to `STANDING_INSTRUCTIONS_MECHANISMS` (`src/shared/standing-instructions.ts`) and keep `gemini-home-memory` (append-only).
7. **Mission MCP and Residents (D4)**: pass the Mission Control MCP server and any Resident servers in `session/new` `mcpServers`, reusing the ACP server conversion in `resident-mcp.ts`, and drop the `--allowed-mcp-server-names` pinning. For Resident isolation, use the exclusion route in `spike-findings.md`. If agy offers none, show a clear notice on Resident Gemini sessions that the operator's own agy MCP servers are also loaded, and document it. Never edit the operator's agy MCP config. Remove the Setup `gemini mcp add` integration (`mcp` with `cli: "gemini"` in the capability entry, and its `.gemini/settings.json` migration entry). Leave an existing `mission-control` entry in `~/.gemini/settings.json` untouched and document that it can be removed.
8. **Skills (D17)**: agy's user skills directory is `~/.gemini/skills` (`spike-findings.md` answer 20), the directory the Gemini skills spec (`homeDir`, `homeVariable`, `isolatedDirName`, consumed by `skillsDirFor` in `src/server/skills/reconcile.ts:66`) already points at, and agy lists the links there today. Keep the spec and the owned links where they are: the flip needs no one-time unlink and relink. Ordinary reconcile is unchanged: it still removes owned links for skills no longer enabled and never touches entries it does not own.
9. **Transcript**: live view from `session/update`. History from agy's transcript file through a format-guarded reader, or, if the findings say it is unusable, a Mission Control record of the stream. Export one locator for agy sessions. Delete the chat-file reader in `transcript.ts`.
10. **Token usage (D14)**: record per-turn tokens in `usage_ledger` from `PromptResponse.usage`, which agy sends on model turns (`spike-findings.md` answer 14). Treat the counts as non-overlapping, and record no row for a turn without `usage`, such as a quota refusal. Keep the ledger writer and note-key conventions (`docs/agent-guides/change-contracts.md`, "Ledger tables"). Keep today's pricing behaviour unchanged here; Phase 5 adds the quota-only rule for Google logins. Delete the chat-file usage reading in `usage.ts`.
11. **Model catalog** (`model-catalog.ts`): list models from agy (ACP or `agy models`, per the findings) so session model ids match agy. `session/set_model`.
12. **Runtime and Ensembles**: Gemini becomes SDK-only. `harnesses.sessionRuntime.gemini` defaults to `sdk` (`src/server/harnesses.ts:39`), and a saved `terminal` is coerced at read time. The capability entry (`src/shared/harness-capabilities.ts`, gemini block) drops terminal support and is labelled "Gemini (Antigravity)". Confirm Gemini still appears as an Ensemble participant with the flag on, and fix any gate that assumed the terminal runtime.
13. **Delete**: `launch.ts`, `hooks.ts` (D13), `home-overlay.ts`, `settings-path.ts`, terminal-only parts of `detect.ts`, `control.ts` and `tui.ts`, the `--acp` mode of `e2e/fixtures/fake-gemini.mjs`, `scripts/probe-gemini-harness.ts` and the tests that covered only these. Move Phase 1's Setup spec onto Phase 2's `fake-agy.mjs` and delete the Phase 1 stub `e2e/fixtures/fake-agy-status.mjs`. Also the daemon's private overlay directories under the Mission state home, cleaned at startup. If Phase 6 has already merged, also retire the `gemini` executable (the id stays in `EXECUTABLE_IDS`, append-only) and delete the rest of `fake-gemini.mjs`. Otherwise keep both for Phase 6, whose `headless` runner still uses them.

## Non-goals
Quota display, the priced-or-quota rule and effort (Phase 5). The offline runner (Phase 6). Any handling of old Gemini CLI sessions (D11). Writing any agy config file other than owned skill links (D4, D17).

## Tests and verification
- Unit: the driver replays `probe-<version>.jsonl` (permission round-trip, modes, `autoReview` marker, cancel, load or resume, fork, close); version gate; diagnosis kinds; runtime coercion; retained ids; the `mcpServers` builder; reconcile keeping owned skill links in `~/.gemini/skills` and leaving foreign ones; the Resident notice; token extraction into the ledger.
- E2E on `fake-agy`: update `gemini-sdk-session.spec.ts`, `gemini-flag-and-dispatch.spec.ts`, `gemini-mcp-and-multi-repo.spec.ts` and `residents-gemini.spec.ts`. Cover dispatch, streamed reply, Inbox approval (`AGY_ASK`), interrupt (`SLOWLY`), resume after a daemon restart, plan and auto modes with the marker, the model picker, the signed-out remedy, `request_input` through Mission MCP (`AGY_MCP`), a Resident session, the skills panel and a usage row for a Gemini turn.
- `npm run typecheck`, `npm run lint`, `npm run konsistent`, focused tests, `npm run build`, `npm run smoke`, the touched e2e specs.
- Operator live checklist items 1 to 10 and 11 (model only), in the PR.

## Merge and exit criteria
Gemini sessions run on agy end to end on the fake and live, with Mission MCP, Resident servers, skills, standing instructions and token usage working as they did on the Gemini CLI. No code path spawns `gemini --acp`. Flag-off behaviour is unchanged.

## Downstream handoff
Phase 5 relies on the transcript locator, the ledger rows this phase writes and the capability entry shape. Keep the new standing-instruction id and the `mcpServers` builder.

## Cross-phase audit
- Phase 1 kinds are extended, not renamed. Revision 5: `interactive-prompt` belongs to Phase 1, which uses it first.
- The model catalog moved here from the source plan's revision 1 Phase 5 (phased-plan finding 2).
- Deletions moved here from the source plan's revision 1 Phase 7 (finding 1).
- Revision 3: the former Phase 4 and the token-usage part of Phase 5 moved here so that no capability is lost between merges (finding 7).
- Revision 4: Phase 3 consolidates the Phase 1 Setup stub into Phase 2's full fake, because it is the first phase that depends on both.
- Shared with Phase 6, whichever lands second: retiring the `gemini` executable, deleting the remainder of `fake-gemini.mjs`, and reusing the version-gate helper.
