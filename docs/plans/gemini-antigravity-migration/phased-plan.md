# Gemini on Antigravity: phased implementation plan

Source plan: `docs/plans/gemini-antigravity-migration/plan.md` (decisions D1 to D19 in its section 3; revision 3 folds the former Phase 4 into Phase 3, see finding 7). Each phase file next to this index is the proposed route for one pull request. The goal and the recorded decisions are the requirements.

## Incorporated decisions

| Decision | Adopted | Owning phase |
| --- | --- | --- |
| D1, D10 one Gemini agent, hard flip to `agy acp` | The engine changes in one PR, with no switch back | 3 |
| D2, D3 four sign-in methods, terminal login, diagnosis | Gemini CLI diagnosis fix in 1; agy diagnosis in 3 | 1, 3 |
| D4 per-session config, no writes to `~/.gemini` or agy config | `mcpServers` and system-prompt append per session | 3 |
| D5, D12 ACP only; shipped terminal runtime removed | Removed in 3; agy terminal runtime is optional Phase 7, unscheduled | 3 |
| D6 offline `agy -p` + keep `@google/genai` | `headless` id now runs agy | 6 |
| D7 spike may send tiny prompts | Spike records frames | 2 |
| D8 `--disable-telemetry` | Every agy spawn, sessions and offline. `agy -p` rejects the flag (`spike-findings.md` answer 24), so Phase 6 chooses its route | 3, 6 |
| D11 old Gemini CLI sessions left as-is | No handling | 3 |
| D13 hooks replaced by the ACP event stream | `hooks.ts` deleted | 3 |
| D14 usage: ACP, else agy transcript; quota from `agy usage --json` | Tokens in 3 (no regression); quota in 5 | 3, 5 |
| D15 `auto` mode with `autoReview` marker | | 3 |
| D16 minimum agy version | Value recorded by 2, enforced by 3 and 6 | 2, 3, 6 |
| D17 managed skills linked into agy's user skills directory | Directory measured in 2 | 2, 3 |
| D18 Phases 1 and 2 are separate PRs | | 1, 2 |

## Findings that change the route

1. **The approved separate "delete Gemini CLI paths" phase is folded into the phases that replace each path.** With the hard flip (D10), the Gemini CLI session code is dead once Phase 3 merges. The phased-plan rules keep cleanup with the behaviour it belongs to. The root plan's revision 2 records this.
2. **The `gemini` executable has three users:** the session driver (Phase 3), the model catalog (`model-catalog.ts`, which runs `gemini --list-models`) and the offline `headless` runner (`src/server/llm/gemini.ts`). So the model catalog moves to agy in Phase 3, because session model ids must match agy. The executable id is retired by whichever of Phases 3 and 6 merges second, once its last user is gone. It is retired, never removed (`docs/agent-guides/change-contracts.md`, "Persisted ID tuples are append-only").
3. **Transcript and usage come from Gemini CLI chat files, not the ACP stream** (`src/server/harness/gemini/sdk.ts:53,86,562`). So Phase 3 owns a new history source: agy's transcript file if the spike shows it is readable and stable, otherwise a Mission Control record of the ACP stream. Phase 3 also writes per-turn tokens from that source, and Phase 5 builds on those rows.
4. **The `gemini-home-memory` standing-instruction mechanism is a persisted id** (`src/shared/standing-instructions.ts:98`). Phase 3 appends a new id for system-prompt append and keeps the old one.
5. **`harnesses.sessionRuntime.gemini` defaults to `terminal`** (`src/server/harnesses.ts:39`). Phase 3 changes the default to `sdk` and coerces a saved `terminal` value at read time.
6. **Managed skills resolve through `skillsDirFor`** (`src/server/skills/reconcile.ts:66`), using `homeDir`, `homeVariable` and `isolatedDirName` from the harness capability entry. Phase 3 points these at agy's user skills directory, which Phase 2 measures.
7. **No phase may leave a flag-on Gemini session worse than before it merged** (Foreman review of revision 2). With the hard flip (D10), Phase 3 removes the Gemini CLI session path, the home overlay and the chat-file usage reader. If Mission MCP, Resident servers, managed skills and token usage waited for later PRs, sessions would lose them in between. Revision 3 therefore moves the former Phase 4 (MCP, Residents, Ensembles, skills) and per-turn token usage into Phase 3. Phase 5 keeps only additive work: quota display, the quota-only rule for Google logins, and effort. Phase numbers 5 and 6 are kept, so scheduled tasks and links stay valid; there is no Phase 4. The file `phase-4-mcp-residents-ensembles-skills.md` remains only as a pointer to Phase 3.

## Sizing

Estimated non-test production lines added or materially changed: **1,400 to 2,100** in Phases 1, 3, 5 and 6, plus 200 to 350 lines of probe script and fixtures in Phase 2, plus about 1,500 lines deleted. Assumptions: `AppServerClient`, the permission bridge and the session state machine in `sdk.ts` carry over, and no registry or schema redesign is needed.

| Phase | Estimate | Why it is a separate merge unit |
| --- | --- | --- |
| 1 Diagnosis and agy detection | 150-250 | Operator decision D18: it fixes today's misleading message without waiting for the agy login. |
| 2 Spike, frames, fake fixture | 200-350 (script + fixture) | Operator decision D18, and it needs the operator's login. Every later phase depends on its recorded frames. |
| 3 Engine flip at parity | 900-1,300 (+ deletions) | The smallest slice that gives working agy sessions without losing any capability a flag-on session has today (finding 7). Much of it reuses shipped code: the ACP client, permission bridge, `resident-mcp.ts` conversion and `skillsDirFor`. |
| 5 Quota, pricing, effort | 150-250 | Additive only; quota and rate-limit surfaces and effort relaunch deserve focused review and do not block sessions. |
| 6 Offline `agy -p` | 200-300 | A separate axis (the LLM runner); it can start once 1 and 2 merge. |

## Phase table

| Phase | File | Direct prerequisites | State after merge |
| --- | --- | --- | --- |
| 1 | `phase-1-diagnosis-and-agy-detection.md` | planning merge | The refusal is explained correctly; Setup shows agy and its sign-in state. |
| 2 | `phase-2-agy-spike-and-fixtures.md` | planning merge (operator signed in to agy) | Recorded agy frames, `fake-agy.mjs`, findings note and minimum version. No product behaviour changes. |
| 3 | `phase-3-engine-flip-to-agy-acp.md` | 1, 2 | Gemini sessions run on agy with Mission MCP, Resident servers, skills, standing instructions and token usage. The Gemini CLI session paths are deleted. |
| 5 | `phase-5-usage-quota-effort.md` | 3 | Quota shows, Google-login turns are quota-only, and effort applies. |
| 6 | `phase-6-offline-agy-headless.md` | 1, 2 | Offline jobs run on `agy -p`. The `gemini` executable is retired if Phase 3 has already merged; otherwise Phase 3 retires it. |

```mermaid
flowchart LR
  P1[1 Diagnosis + agy detection] --> P3[3 Engine flip]
  P2[2 Spike + fixtures] --> P3
  P3 --> P5[5 Quota, pricing, effort]
  P1 --> P6[6 Offline agy -p]
  P2 --> P6
```

## Concurrency and merge order

- Phases 1 and 2 run concurrently and share no file. Phase 1's Setup spec uses a spec-local stub, `e2e/fixtures/fake-agy-status.mjs`, passed as `MISSION_AGY_BIN`; Phase 2 alone owns `e2e/fixtures/fake-agy.mjs` and its entry in `e2e/fixtures/fake-agents.ts`. Phase 3, which depends on both, moves the Setup spec onto the full fake and deletes the stub. Phase 2 starts only when the operator is signed in to agy.
- Phase 6 runs concurrently with 3 and 5 once 1 and 2 merge. It touches only `src/server/llm/`, the executable catalog entry and the fixture's headless mode. If it merges before 3, it still leaves the `fake-gemini.mjs` `--acp` mode for 3 to delete. If it merges after 3, it deletes the remaining file.
- Phase 5 runs after 3. There is no Phase 4 (finding 7).

## Cross-phase contracts

- **Fixture contract (2 → all):** `test/fixtures/antigravity/acp/probe-<version>.jsonl` and `e2e/fixtures/fake-agy.mjs`, with prompt-keyed scripts `AGY_ASK`, `SLOWLY` and `AGY_MCP` (the renamed shipped `GEMINI_*` scripts). Phase 2 owns the fake and its `fake-agents.ts` entry; Phase 1 never edits that registry. Later phases extend the fake and never rename these scripts.
- **Findings note (2 → 3, 5, 6):** `docs/plans/gemini-antigravity-migration/spike-findings.md`. It records the minimum version, transcript location and format, usage field, sign-in method signal (consumed by Phase 5), skills directory, MCP exclusion options, authenticate requirements and the `agy -p` envelope.
- **Executable (1 → 3, 6):** executable id `agy`, override `MISSION_AGY_BIN`.
- **Diagnosis kinds (1 → 3):** `GeminiFailureKind` gains `unsupported-account` and `interactive-prompt` in 1, and `signed-out`, `not-installed` and `too-old` in 3. Kind names are never renamed.
- **History source and ledger rows (3 → 5):** Phase 3 exports one transcript locator for agy sessions and writes per-turn token rows; Phase 5 prices or marks them quota-only without changing their shape.

## Final verification

After all phases: `npm run typecheck`, `npm run lint`, `npm run konsistent`, `npm test`, `npm run build`, `npm run smoke` and `npm run test:e2e`, then the operator's manual live checklist in the source plan, section 10.
