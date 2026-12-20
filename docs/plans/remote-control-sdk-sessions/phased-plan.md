# Remote Control for Claude SDK sessions: phased implementation

Source plan: `docs/plans/remote-control-sdk-sessions/plan.md` (managed plan
29ff14cf-c858-46a7-ad59-8ba1fc2fbe36; revision 1 approved by the operator on 2026-12-19, this
phasing is revision 2). The source plan's decisions D1 to D30 are requirements. Its P0 to P7
list is replaced by the six phases below.

## Incorporated human decisions

All of section 2 (D1 to D26) and section 12 (D27 to D30) of the source plan. The ones that
shape the split:

- D1: residents ship in the same release, so the resident phase is in this graph.
- D10: the resolve-route hardening merges before the phone can answer cards (Phase 2 before 5).
- D7, D11 to D14, D22, D28, D29: the phone inbox and approvals are one unit (Phase 5).
- D27: Copilot is excluded; Phase 6 touches profile residents only.
- The task's own requirement: Phase 0 mock-ups, at least three per view, picked by the operator
  before any UI is built. That is Phase 1 here.

## Findings that changed the source plan's split

- `e2e/fixtures/fake-claude.mjs` is the fake Claude CLI every SDK browser spec drives. It answers
  control requests by `frame.request.subtype` (`interrupt`, `set_model`, `initialize`,
  `mcp_status`, ...). Each phase that adds a CLI behaviour extends it (Phase 3: the
  `remote_control` request; Phase 4: a scripted phone prompt; Phase 5: a phone turn that calls a
  tool needing approval), so UI and e2e specs ship with the behaviour they cover instead of in a
  separate UI phase.
- The dashboard sends no machine token, and `isOperatorDashboardRequest` in
  `src/server/session-control.ts` is the existing operator line; Phase 2 uses it as-is.
- `acceptTurn` in `src/server/harness/claude/sdk.ts` stamps `uuid: clientMessageId` on
  Mission Control's own frames, so Phase 4's rule must remember those ids.
- Docs, the manual script (D24) and the checklist steps belong to the phase that introduces the
  behaviour, not to a final documentation phase.

## Sizing

Estimated non-test production code: 2,000 to 2,800 lines. Assumptions: driver, supervisor, route,
migration, wire and capability about 600; remote-turn detection, attribution, Goal and Foreman
about 400; MCP tools, the remote-inbox route, wait mode and approval grants about 550; resident
profile, launch and relaunch about 250; dashboard UI (control, states, dialog, chip, tag, inbox
line, terminal button, profile setting) about 600; the hardening about 80. That is too much for one
mid-tier task, so the work is split where a merge boundary leaves a working, testable product:

| Phase | File | Outcome | Direct prerequisites |
|---|---|---|---|
| 1 | `phase-1-mockups.md` | Operator-picked mock-ups for every view | none |
| 2 | `phase-2-resolve-route-hardening.md` | `POST /api/reviews/:id/resolve` refuses non-dashboard human answers | none |
| 3 | `phase-3-enable-for-task-sessions.md` | Enable / Disable Remote Control on a running task session, kept across restarts; terminal button | 1 |
| 4 | `phase-4-phone-turn-visibility.md` | Phone messages tagged in the transcript and treated as operator steering | 3 |
| 5 | `phase-5-phone-inbox-and-approvals.md` | Answer inbox cards and approve tools from the phone | 2, 4 |
| 6 | `phase-6-residents.md` | Resident profile setting and per-run toggle, kept across relaunches | 3 |

Why each boundary exists:

- **1 apart:** the operator must pick before UI is built; it has no code and gates 3.
- **2 apart:** a security fix with its own tests that is useful on its own and must land before
  5; folding it into 3 or 5 would hide a behaviour change to every inbox answer inside a feature
  PR.
- **3 apart from 4:** 3 is the enable lifecycle across every Query swap; 4 is frame parsing and
  attribution across Goal and Foreman. Together they pass 1,200 lines with two unrelated risk
  areas.
- **5 apart from 4:** 5 changes the approval hook, the wait mode and adds an answer route; its
  acceptance rule consumes 4's remote-turn state, which must be proven first.
- **6 apart:** resident launch and relaunch is a separate subsystem that only needs 3, so it can
  run beside 4 and 5.

## Dependency graph and concurrency

```mermaid
flowchart LR
  P1["1 Mock-ups"] --> P3["3 Enable for task sessions"]
  P3 --> P4["4 Phone-turn visibility"]
  P3 --> P6["6 Residents"]
  P2["2 Resolve-route hardening"] --> P5["5 Phone inbox and approvals"]
  P4 --> P5
```

- Concurrent groups: {1, 2}; {2, 3}; {2, 4}; {4, 6}; {5, 6}. Where concurrent phases share a
  file (2 and 3 in `src/server/routes.ts`; 4, 5 and 6 in `src/server/sdk/supervisor.ts` or
  `src/server/harness/claude/sdk.ts`), they edit different functions, so a rebase is textual.
- Merge order that always works: 1, 2, 3, 4, 6, 5. Any topological order also works.

## Cross-phase contracts (owned by the phase named)

| Contract | Value | Owner |
|---|---|---|
| Feature flag | id `remote-control`, constant `REMOTE_CONTROL_FLAG_ID`, `stage: "preview"` | 3 |
| Capability | `remoteControl` on the Claude SDK runtime in `src/shared/harness-capabilities.ts` | 3 |
| Routes | `POST /api/sessions/:id/remote-control` `{ enabled }`; `POST /api/sessions/:id/remote-control/terminal` | 3 |
| Columns | `sdk_sessions.remote_control_wanted`, `remote_control_bridge_id`, `remote_control_url`, `remote_control_changed_at` | 3 |
| Wire | `Session.remoteControl { state, url?, since?, error? }` | 3 |
| Driver API | `SdkSessionHandle.setRemoteControl(enabled, name)`; launch option `remoteControl: { wanted, bridgeId? }` | 3 |
| Events | `SdkEvent` kinds `remote_control` (3) and `remote_turn` (4) | 3, 4 |
| Remote turn | `TurnOrigin` value `"remote"` appended last; `Registry.currentRemoteTurn(sessionId)` | 4 |
| Review field | `ReviewItem.via { channel: "remote-control", sessionId, promptText, clientPlatform }` | 5 |
| MCP tools | `remote_inbox_list`, `remote_inbox_answer`; route prefix `/api/mcp/remote-inbox/` | 5 |
| Wait mode | `decideWaitMode({ ..., remote })` | 5 |
| Grants | one-time, keyed by session + tool + canonical input, 10 minutes or first use (D28) | 5 |
| Resident field | `ResidentProfileRevision.remoteControl.onWhileRunning`; settings key `residents.remoteControl.onWhileRunning` | 6 |
| Mock-ups | `docs/plans/remote-control-sdk-sessions/mockups/` and `mockups/picks.md` | 1 |
| Manual harness | `scripts/manual/remote-control-check.ts` and the checklist in `docs/sessions.md` | 3 (extended by 4, 5, 6) |

## Final verification

After the last phase merges: every checklist step in source plan 9.3 has been run with the
built app and recorded in its phase's pull request; the flag is off by default; `npm run
typecheck`, `npm run lint`, `npm run konsistent` and CI's unit and e2e suites are green on `main`.
Local runs stay focused on the files each phase touched (standing instruction).
