# Remote Control for Claude Agent SDK sessions and residents

Planned 2026-12-19 against `main` at 056fd2761 (Mission Control 2.7.0), pinned Claude Agent SDK
0.3.346 (`package-lock.json`), Claude Code 2.1.353. This is a plan, not an implementation.

## Summary

An operator can turn on Remote Control for a running Claude Agent SDK session (a task session
or a resident) from the dashboard. The session then appears in claude.ai/code and the Claude
phone app, where the operator can steer it, and Mission Control keeps full sight of what was
typed there. Mission Control calls the SDK's undeclared `Query.enableRemoteControl(enabled,
name?, opts?)` on the session's own Query. The `claude` child uses its own login, so Mission
Control never reads a token or the keychain. Remote Control turns itself back on (same remote
session) when Mission Control starts a new Query for the session. A phone message becomes a
tagged user turn that Goal and Foreman treat as the operator's steering. From the phone, the
operator can work through inbox cards and approve tool calls through two new Mission MCP tools,
each accepted only inside a turn a phone message started. Sessions on the terminal runtime get a
button that types `/remote-control` into the terminal. Everything ships behind the preview flag
`remote-control`, default off for every session, with an explicit confirmation on each enable.

## 1. Evidence

### 1.1 The operator's test, 2026-12-19 (results-2026-12-19.md)

| Route | Result | What it means |
|---|---|---|
| Bridge library (`createCodeSession`, `fetchRemoteCredentials`, `attachBridgeSession`) with the login read from the keychain | FAILED at login: the first `Claude Code-credentials` item held only an MCP token | Superseded. Not planned around. |
| `remoteControlAtStartup: true` in `~/.claude/settings.json` | FAILED: the session replied locally and never showed in claude.ai/code | Mission Control never reads that key, and the docs scope auto-start to interactive sessions. Not planned around. |
| Continue in terminal (Shift+T), then `/remote-control` | PASSED: reachable from the phone, task stayed `running` | The no-code fallback for task sessions. Not available to residents (see 1.3). |
| `Query.enableRemoteControl(true, name)` on a bare SDK session (`rc-enable-test.ts`) | PASSED: returned `session_url` and `bridge_session_id`; Claude Duet found and steered the session; `enableRemoteControl(false)` worked | The route this plan builds on. |

### 1.2 The spike run during planning, 2026-12-19 20:51Z to 20:56Z

The operator chose to close the open questions before the plan was finished. A spike script
(`rc-spike.ts`, Appendix A) launched an SDK session shaped like Mission Control's real launch
(`settingSources: ["user","project","local"]`, the operator's own hooks, an in-process MCP
server, `canUseTool`, `disallowedTools: ["AskUserQuestion"]`, `allowDangerouslySkipPermissions`)
and the operator sent messages from the Claude Android app.

| Check | Result |
|---|---|
| Enable under Mission Control's launch shape | PASSED in about 13 s. Response: `session_url`, `connect_url`, `environment_id`, `bridge_epoch`, `bridge_session_id` (`cse_...`), `keeps_session_on_exit` |
| Phone prompt visible to the host | PASSED. Each phone message gives `command_lifecycle` frames (`queued`, `started`, `completed`) under a fresh `command_uuid`, and fires the SDK `UserPromptSubmit` hook callback with the full prompt text (no `source` field) |
| Phone prompt in the session JSONL | PASSED. The user row carries `origin: {kind: "human"}`, `turnOrigin: "human"`, `clientPlatform: "android"`, `queueSkipSlashCommands: true` and `turnAttributionKey` equal to the `command_uuid`. A host-sent prompt carries `rowSource: "local"`, `turnOrigin: "sdk"` and no `origin` |
| Frames carry the session's own `session_id` | PASSED. `system/bridge_state` (`ready`, `connected`) and `command_lifecycle` carry the same id as `system/init`, so `bind()` in `sdk.ts` would not rebind |
| Phone turn calls an MCP tool | PASSED. The phone turn listed a stub inbox and answered `card-1`; the tool handler saw the prompt text of the turn that called it |
| Reattach across a new Query | PASSED. After `close()` and `query({resume})`, `enableRemoteControl(true, name, {keepSessionOnExit: true, reattachSessionId})` returned the same `cse_` id and the next phone message reached the new process |
| Disable | PASSED. `enableRemoteControl(false)` returned; the process exited cleanly |

Not observed, and carried to the manual checklist (section 9.3):

- A tool approval in a phone-started turn: the operator's settings already allowed `echo`
  (`permissionDecision: {source: "config"}`), so `canUseTool` was never asked.
- Whether a dashboard-sent turn shows on the phone, and whether the phone shows the session as
  ended after disable. The operator answered the spike request with "done" and did not report
  these.
- A phone message sent while a turn is already running.
- Reattach after a resident relaunch, which starts a new agent session rather than resuming
  the same one.
- Whether Mission Control's own frames (which carry a `uuid` from `clientMessageId`, see
  `acceptTurn` in `src/server/harness/claude/sdk.ts`) also produce `command_lifecycle` frames.
  The spike's host message carried no `uuid` and produced none.

### 1.3 What the code says today (verified at 056fd2761)

- `query()` is started by `startClaudeQuery` (`src/server/harness/claude/sdk-deps.ts`), and the
  Query is owned by `ClaudeSdkSession` (`attach()`, `pump()`, `requireQuery()` in
  `src/server/harness/claude/sdk.ts`). The supervisor holds handles (`SdkSupervisor.handles`,
  `src/server/sdk/supervisor.ts`).
- A new Query replaces the old one in the same session on auth recovery (`recoverAuthentication`
  then `relaunch`) and on the preflight restart (`replaceUntouched`). A whole new session and
  process start on daemon restore (`restore()` then `resume()`), on `wake` after hibernation, on
  `reopenAfterExit`, and on every resident relaunch. Each loses Remote Control.
- `settingSources` is `["user","project","local"]`; the persistent options type has no
  `extraArgs`; `includePartialMessages` is false.
- `consume()` is an if-chain; unknown frames (`command_lifecycle`, `system/bridge_state`,
  `system/worker_shutting_down`) fall through after `bind()`.
- `ClaudeSdkQuery` (`src/server/harness/claude/sdk-types.ts`) already types optional vendor
  controls (`mcpServerStatus?`, `getContextUsage?`), the pattern for an undeclared method.
- `sdkAskChannel` (`src/server/ask-channel-prompt.ts`) removes `AskUserQuestion`; every decision
  goes through `request_input` (`src/mcp/server.ts`) to the inbox.
- `decideWaitMode` (`src/shared/async-input.ts`) already returns a receipt (`message`) for a
  snoozable `request_input` and for plan forms when the session can take a message; other kinds
  (`request_review` diffs and reviews) block (`call`).
- `canUseTool` (`ClaudeSdkSession.canUseTool`, `sdk.ts`) projects an approval card and holds the
  tool call open until the card is answered.
- Continue in terminal refuses every task kind whose runtime is forced to SDK
  (`taskKindTerminalHandoffRefusal`, `src/shared/task.ts`), and every resident is forced to SDK.
  The Shift+T fallback never covered residents.
- `POST /api/reviews/:id/resolve` (`src/server/routes.ts`) is guarded only by the global
  `requireLoopback` Host check. The dashboard sends no machine token; `isAgentCaller` and
  `isOperatorDashboardRequest` (`src/server/session-control.ts`) are the existing operator line.
- Nothing in `src/`, `docs/` or `e2e/` mentions `enableRemoteControl` today.

## 2. Decisions

Rounds 1 to 4 of the grill (inbox reviews 64fc6b87, 96b8cbb9, 9f2ece23, d1a8a434) and the
evidence above settle these. "Operator" is the operator's own selection; "Evidence" marks a
decision the findings settled.

| # | Question | Answer | By |
|---|---|---|---|
| D1 | Do residents ship with task sessions? | Both in the first release | Operator |
| D2 | When is Remote Control turned on for a task session? | On demand on a running session (Enable / Disable), nothing at dispatch | Operator |
| D3 | How is it controlled for residents? | A profile setting "Remote Control on while running" plus the same per-run toggle | Operator |
| D4 | A global setting? | None; the preview flag is the only gate | Operator |
| D5 | Behaviour on resume, restart, daemon restart (new Query) | Turn it back on automatically, reattaching the same remote session | Operator |
| D6 | How a phone message appears | A normal user turn tagged "via Remote Control", treated as operator steering by Goal and Foreman | Operator |
| D7 | Phone user and a waiting inbox card | A phone reply can answer cards through an MCP call, so a remote user can work through the inbox one card at a time | Operator |
| D8 | Auto or full-access permission mode | Allowed; the confirmation names the mode and what a phone user can do in it | Operator |
| D9 | Terminal runtime and SDK sessions handed to the terminal | A button types `/remote-control` into the terminal | Operator |
| D10 | The `POST /api/reviews/:id/resolve` gap | Fixed in a hardening phase before Remote Control ships | Operator |
| D11 | Which cards a session may answer | Residents: the whole inbox. Task sessions: only cards they filed | Operator |
| D12 | Proof an answer came from the phone | Accept an answer only inside a turn a phone prompt started, after that card was shown; record it as answered via Remote Control with the prompt text | Operator |
| D13 | Card kinds that stay dashboard-only | None; every kind can be answered from the phone | Operator |
| D14 | Blocking questions while Remote Control is on | Force the receipt path | Operator |
| D15 | Closing the unverified points | Run the spike before finishing the plan (done, section 1.2) | Operator |
| D16 | Reattach fails on relaunch | Start a new remote session, show the new link, post one status notice | Operator |
| D17 | Automatic off | Only when the session ends (task done, cancelled, archived; resident stopped) or the operator disables it | Operator |
| D18 | When the confirmation shows | Every manual enable, and saving a resident profile with the setting on; automatic re-enable does not ask | Operator |
| D19 | Remote session name | `<Call sign> · <task title>`; residents `<resident name> · <profile>` | Operator |
| D20 | Terminal button behaviour | Enabled only when the terminal is at its prompt; types `/remote-control`; says "Sent: check the terminal for the link"; no Disable button | Operator |
| D21 | Phone message to a sleeping or on-call resident | Runs a turn now like a dashboard message; the loop's next wake is unaffected | Operator |
| D22 | Tool approval in a phone-started turn | Decline at once, relay the request to the phone, and let the phone "yes" answer the card through the inbox tool, which grants a one-time allow for that exact tool and input; the agent retries | Operator |
| D23 | Dashboard signal for a phone message | The transcript tag plus a "Remote" chip on the session card while Remote Control is on; no toast | Operator |
| D24 | Where the verification harness lives | `scripts/manual/remote-control-check.ts`, outside CI, lint-clean, referenced by the manual checklist | Operator |
| D25 | Route for the enable call | `Query.enableRemoteControl` on the session's own Query; bridge library and settings key dropped | Evidence |
| D26 | Prompt-text source | `command_lifecycle` + SDK `UserPromptSubmit` hook callback, confirmed by the JSONL row (section 4) | Evidence |

The earlier Dec 12 plan relayed inbox decisions to the phone through the resident's
`AskUserQuestion`. Mission Control now removes `AskUserQuestion` from every Claude SDK session
(`sdkAskChannel`) and routes every decision through `request_input`. **This plan replaces that
relay** with D7, D11 to D14 and D22: the question stays an inbox card, and the phone answers it
through the MCP tools in section 6. `AskUserQuestion` stays disallowed.

## 3. Mechanism and fit

### 3.1 Typing and feature detection

- Add an optional member to `ClaudeSdkQuery` in `sdk-types.ts`, beside `mcpServerStatus?` and
  `getContextUsage?`:
  `enableRemoteControl?(enabled: boolean, name?: string, opts?: { reattachSessionId?: string;
  keepSessionOnExit?: boolean }): Promise<ClaudeSdkRemoteControlResponse>`, with
  `ClaudeSdkRemoteControlResponse = { session_url?: string; bridge_session_id?: string;
  keeps_session_on_exit?: boolean; [k: string]: unknown }`. Only these three fields are read.
  `workSecret`, `refreshWorkSecret` and `startBranch` are not used.
- Feature detection is `typeof query.enableRemoteControl === "function"` at the moment of the
  call, never a version compare. The harness capability registry
  (`src/shared/harness-capabilities.ts`) gains a `remoteControl` capability on the Claude SDK
  runtime only, so routes and UI ask the capability, never the agent name
  (`repository/agent-comparison`).
- `package.json` allows `^0.3.346`; the lockfile pins 0.3.346. A contract test
  (`test/claude-sdk-remote-control-contract.test.ts`) reads the installed vendor bundle and
  fails when `enableRemoteControl(` or the `subtype:"remote_control"` control request is gone,
  so an SDK bump that renames or drops the method fails CI instead of shipping a dead button.
  When the upstream issue anthropics/claude-agent-sdk-typescript#460 lands a declared type, the
  local member is deleted and the vendor type checks the call.
- On an SDK without the method the control is hidden (the capability probe reads the live
  handle) and the route answers 409 "This Claude Agent SDK has no Remote Control."

### 3.2 Where the call lives

- **Driver.** `ClaudeSdkSession.setRemoteControl(enabled, name)` calls the method on the current
  Query, guarded like `refreshRateLimits` against a Query swapped while the call was in flight.
  It keeps `remoteControl: { wanted: boolean; name; bridgeId?: string; url?: string }` on the
  session object, and re-issues the call after every Query swap inside the object: in `attach()`
  (covers the first launch), after `relaunch` (auth recovery) and after `replaceUntouched`
  (preflight restart). Each re-issue passes `{ keepSessionOnExit: true, reattachSessionId:
  bridgeId }`.
- **Handle.** `SdkSessionHandle` (`src/server/harness/types.ts`) gains an optional
  `setRemoteControl`, like `setPermissionMode` and `setModel`.
- **Supervisor.** `SdkSupervisor.setRemoteControl(id, enabled)` serializes per session (the
  existing `serialize`), persists only after the driver accepts, and passes the stored state
  into `spec.launch` on `resume()`, `wake` and `reopenAfterExit`, so a new session object starts
  with `wanted: true` and the stored `bridgeId`.
- **Route.** `POST /api/sessions/:id/remote-control` with body `{ enabled: boolean }` parsed
  through `parseBody`. It refuses agent callers with `sessionControlCallerRefusal`, so no agent
  (and no phone-steered agent) can turn Remote Control on or off; answers 409 unless the session
  is a live SDK session whose capability includes `remoteControl`; and answers 404 when the flag
  is off. There is no MCP tool to enable Remote Control.
- **Order of calls.** Enable is sent after the Query exists and before or after the first turn;
  the spike enabled before any turn. A resident's deferred opening (`deferResidentOpening`) does
  not delay it.

### 3.3 Persistence and wire shape

- Migration (next schema version, `addColumn` beside the upgrade path in `src/server/db.ts`):
  `sdk_sessions.remote_control_wanted INTEGER NOT NULL DEFAULT 0`,
  `remote_control_bridge_id TEXT`, `remote_control_url TEXT`, `remote_control_changed_at TEXT`.
  Setters live in `src/server/sdk/store.ts` beside `setSdkSessionPermissionMode`.
- Wire field on `Session` (`src/shared/types.ts`): `remoteControl?: { state: "off" |
  "connecting" | "on" | "error"; url?: string; since?: string; error?: string }`, with an entry
  in `SESSION_FIELD_COMPARATORS` (`src/server/registry.ts`). The bridge id stays server-side.
- `SdkEvent` (`src/server/harness/types.ts`) gains `remote_control` (state changes) and
  `remote_turn` (section 4), handled in `Registry.applyDriverEvent` and exhaustively in
  `src/web/useEventStream.ts` where they reach the browser.
- `session_url` is private: it is shown to the operator and stored, and it is never written to
  `daemon.log`, telemetry, reports, evidence or error messages. Log lines say `Remote Control on for <session id>`. A unit test asserts the logger never receives the URL.

### 3.4 Errors

| Failure | Surface |
|---|---|
| Method missing (SDK change) | Control hidden; route 409 with the sentence above |
| Enable rejects (not signed in, plan or org has Remote Control off, managed setting `disableRemoteControl`, network) | State `error` with the CLI's message verbatim, shown under the control; nothing retried automatically |
| Enable times out (60 s) | State `error`, "Remote Control did not answer in 60 seconds"; the operator can retry |
| `system/worker_shutting_down` with reason `remote_control_disabled`, or `bridge_state` leaving `connected` | State follows the frame (`off` or `connecting`); `wanted` is unchanged, so the next Query swap re-enables |
| Reattach refused on re-enable | D16: enable without `reattachSessionId`, store the new id and link, post one status notice "Remote Control moved to a new link" |
| Disable fails at session end | Logged without the URL; the session ends anyway |

The test doc listed `untrusted_device` for the bridge route. That route is dropped; the
`claude` child negotiates its own trust. If the CLI ever refuses for a device reason, the
message reaches the operator through the `error` state like any other refusal.

Account prerequisite: the operator's `claude` login must be a claude.ai subscription login with
Remote Control available (the operator's Claude Ultra account passed). An API-key login or an
organization that disabled Remote Control gets the CLI's refusal.

## 4. Telling a phone turn apart (the one rule)

Three features depend on this: the transcript tag, the inbox answer check, and decline-and-relay.
It is stated once here.

1. The driver records the `uuid` of every user frame Mission Control sends (`clientMessageId`).
2. A `command_lifecycle` frame whose `command_uuid` is **not** one Mission Control sent marks a
   remote command. `queued` registers it, `started` makes it the session's current remote turn,
   `completed` (or the turn's `result`) ends it.
3. The SDK `UserPromptSubmit` hook callback, which the driver registers in `session.hooks()`
   beside `PreToolUse` and `PostToolUse`, gives the prompt text. It fires between `started` and
   the first assistant frame of that command and is paired with the current remote command.
4. After the turn's `result`, the driver reads the JSONL row whose `turnAttributionKey` equals
   the `command_uuid` and confirms `origin.kind === "human"` and `clientPlatform`. Text from the
   row wins over the hook for the transcript and Goal if they differ.
5. The driver emits `remote_turn { commandUuid, promptId, text, clientPlatform, startedAt,
   endedAt? }` three times: at `started` (`text` null), when the hook supplies the text, and
   after the JSONL confirmation with `endedAt` set. The Registry sets `turn_in_progress` and
   `currentRemoteTurn` on the first and clears both on the one with `endedAt`. While the turn
   runs, `currentRemoteTurn` carries the hook text, and the acceptance rule (6.2) reads only that.
   A differing JSONL text is logged and never changes a decision already made.

If Mission Control's own frames also produce lifecycle frames (unverified, 1.2), rule 2 still
holds because their ids are known. If a phone message arrives while a turn is running, the CLI
queues it as a command; the plan treats its `started` state as the start of a remote turn for
gating purposes, and the manual checklist verifies this. If the hook is missing on a future CLI,
step 4 alone still tags the transcript; the inbox answer check then refuses (fails closed) until
the text is known.

The operator's own `~/.claude/settings.json` `UserPromptSubmit` hook also fires for a phone
prompt and reaches `Registry.captureHookGoalPrompt`. P3 makes the registry dedupe that capture
against `remote_turn` by `prompt_id`, so one phone prompt is captured once, with the remote
origin.

### Flow: a phone prompt

```mermaid
flowchart LR
  Phone["Phone / claude.ai/code"] -->|prompt| CLI["claude child (SDK session)"]
  CLI -->|command_lifecycle, UserPromptSubmit hook| Driver["ClaudeSdkSession"]
  CLI -->|JSONL row turnAttributionKey| Transcript["Session JSONL"]
  Driver -->|remote_turn event| Registry["Registry"]
  Registry --> Attribution["Transcript: via Remote Control"]
  Registry --> Goal["Goal capture (operator steering)"]
  Registry --> Foreman["Foreman (operator steering)"]
  Registry --> Card["Session card: Remote chip, turn in progress"]
```

## 5. Lifecycle

### 5.1 Enable, re-enable, disable

```mermaid
flowchart TD
  Op["Operator: Enable + confirm"] --> Route["POST /api/sessions/:id/remote-control"]
  Route --> Sup["SdkSupervisor.setRemoteControl (serialized, persisted)"]
  Sup --> Drv["ClaudeSdkSession.setRemoteControl"]
  Drv --> Q["Query.enableRemoteControl(true, name, keepSessionOnExit)"]
  Q --> Link["session_url + cse_ id stored; state on"]
  Swap["New Query: auth recovery, preflight restart, restore, wake, reopen, resident relaunch"] --> Re["Re-issue with reattachSessionId"]
  Re -->|same cse_| Link
  Re -->|refused| New["Enable without reattach; new link; one notice"]
  End["Session ends or operator disables"] --> Off["Query.enableRemoteControl(false); state off; wanted cleared"]
```

- **Enable** (D2, D18): the operator clicks Enable remote control, confirms (section 8.2), and
  the session shows the link once the call returns.
- **Running session, any time**: enable and disable work on an idle or busy session; the call
  is a control request and does not interrupt a turn.
- **Resume, restart, daemon restart** (D5): `wanted` and `bridgeId` are persisted, so every new
  Query re-enables with `reattachSessionId` (proven in the spike for a resumed agent session).
- **Daemon restart**: `stopAll` marks rows suspended; the remote session survives on claude.ai
  because it was created with `keepSessionOnExit`; `restore()` re-enables with reattach. While the
  daemon is down the phone shows the session disconnected.
- **Session end** (D17): a session ends when its task settles (done, cancelled, archived), the
  operator stops the resident, or the operator disables Remote Control. Only these send
  `enableRemoteControl(false)` before stopping the Query and clear `wanted` and `bridgeId`. No
  idle timeout.
- **Stops that keep the state**: daemon stop (`stopAll`), `hibernate` followed by `wake`, auth
  recovery and preflight restarts, and resident relaunch (restart on a new profile, fallback and
  primary moves). These stop the Query without the disable call and keep `wanted` and `bridgeId`,
  so the next Query reattaches. A resident relaunch reads the old run's state before ending it
  (5.2).
- **After a disable**: the spike did not test reattaching a disabled bridge session, so nothing
  relies on it. A disable clears `bridgeId`, and the next Enable creates a new link.
- **Continue in terminal** on an SDK session with Remote Control on: the handoff coordinator
  disables Remote Control before `supervisor.stop`, and the dialog says so; the terminal session
  then offers the terminal button (5.3).

### 5.2 Residents (D1, D3, D21)

- Profile: a new optional section on `ResidentProfileRevisionSchema` (`src/shared/residents.ts`),
  `remoteControl: { onWhileRunning: boolean }`, absent reads as off, so every existing revision
  keeps today's behaviour. It is a pinned profile field like `loop`.
- Saving a profile revision with it on shows the confirmation (D18). The setting is operator-only:
  declared at its owner with a stable key (`residents.remoteControl.onWhileRunning`), readable by
  `mission_settings`, writable only by the operator (protected, reason "exposes the session to
  every device signed in to the operator's claude.ai account"), and listed in
  `docs/session-settings-inventory.md`.
- Launch: after `SdkSupervisor.start` for a resident whose pinned revision has it on, the
  supervisor enables Remote Control with no confirmation (D18).
- The per-run toggle is the same control and route as task sessions. Turning it off for a run
  that the profile turns on lasts until that run ends; the next run follows the profile.
- Relaunch (restart on new profile, model fallback moves in `src/server/residents/fallback.ts`)
  starts a new run and a new agent session. Copilot is out of scope (D27). The relaunch reads
  the old run's `wanted` and `bridgeId` before ending it and ends it through a stop that keeps
  the state (5.1), never through the D17 path. The new
  run re-enables when the profile or the previous run had it on, first trying
  `reattachSessionId` of the previous run; if the CLI refuses, D16 applies (new link, one
  notice). Reattach into a new agent session is on the manual checklist.
- Wake loop and on call (D21): a phone message runs a turn now, exactly like a dashboard message;
  `ResidentLoop` timing is unaffected. A resident that is on call stays on call.
- The resident's appended system prompt gains one short section while Remote Control is on:
  phone prompts come from the operator, the two inbox tools exist, and a declined approval should
  be relayed (section 6.4).

### 5.3 Terminal runtime (D9, D20)

- Sessions on the terminal runtime, including an SDK session after Continue in terminal, show
  **Send /remote-control**. The route `POST /api/sessions/:id/remote-control/terminal` calls
  `paneAcceptsPrompt` and then `injectPrompt` in `src/server/actions.ts` (write policy stays in
  `actions.ts`), refuses when the pane is not at its prompt, and answers with "Sent: check the
  terminal for the link." Mission Control does not track terminal Remote Control state and
  offers no Disable; the operator types `/remote-control` in the terminal to stop.

## 6. Inbox and decisions from the phone

### 6.1 Tools

Two tools on the Mission MCP server (`src/mcp/server.ts`), present in every Claude SDK session
while the flag is on and refusing with a plain sentence while Remote Control is off for the
session:

- `remote_inbox_list`: pending cards in scope (D11: a resident sees the whole inbox; a task
  session sees only cards it filed), each with id, kind, title, question, options and the filing
  session's name. Listing records, per card, that it was shown in the current remote turn.
- `remote_inbox_answer { id, response?, selections?, action }`: answers one card.

Both call a new token-guarded MCP route (`/api/mcp/remote-inbox/...`, the same `authed(c)` guard
as the MCP review channel), never `POST /api/reviews/:id/resolve`.

These tools add a path; they do not replace one. `control_session` `resolve_review` and
`submit_options` stay available to any session holding **Control other sessions**, outside any
remote turn, recorded as `session:<id>` rather than as the operator, and are not subject to the
acceptance rule below (`docs/plans/resident-inbox-answers/plan.md`). Both paths settle an answer
sent as selections alone through `withAnswerText` (`src/server/review-answer-text.ts`), so the
asking agent reads the chosen options rather than "(no answer given)".

### 6.2 Acceptance rule (D12, D13)

The daemon accepts `remote_inbox_answer` only when all hold:

1. The flag is on and the calling session has Remote Control `on`.
2. The calling session's current turn is a remote turn (section 4) whose prompt text is known.
3. The card was returned by `remote_inbox_list` in a remote turn of this session, or this
   session's `canUseTool` filed it during a remote turn (6.4). Filing records it as shown to that
   turn.
4. The card is in scope (D11) and still pending.

Every card kind is answerable (D13), including plan forms and final managed-plan approvals. The
resolution is recorded with `by: "human"` and a new `via: { channel: "remote-control";
sessionId; promptText; clientPlatform }` on the review, so every existing consumer (workflow
decision verification, managed-plan approval, Foreman) treats it as the operator, and the inbox
history shows "Answered via Remote Control (Android)" with the prompt. A refused answer returns
the reason to the agent, which tells the phone user.

### 6.3 Questions never block while remote (D14)

`decideWaitMode` takes `remote: boolean`; when the session has Remote Control on and can take a
message, every kind returns a receipt (`message`), including `request_review`. A call already
blocked when Remote Control is enabled stays blocked; the phone user sees the agent waiting and
the card in `remote_inbox_list` cannot be answered until it returns (documented).

### 6.4 Tool approvals (D22)

In a remote turn, `canUseTool` does not hold the call. It files the approval card (the existing
projection), resolves the call at once with `deny` and the message "Approval requested in Mission
Control as card {id}. Tell the user what you want to run and why. If they agree, answer the card
with remote_inbox_answer, then make the same call again." Filing the card records it as shown
in the current remote turn (6.2, condition 3), so the user's answer in a later remote turn is
accepted without a list call. An approving answer (from the phone or
the dashboard) stores a **one-time grant** keyed by session, tool name and canonical JSON of the
input (sorted keys), expiring after 10 minutes or first use. The next `canUseTool` call that
matches consumes it and returns `allow` with the same input. A denying answer stores nothing.
Turns started from the dashboard keep today's held approval.

### 6.5 What the phone user sees while a card waits

The agent is free (6.3), so it says which decision it is waiting on and offers to list or answer
cards. Nothing new is drawn on the phone; Mission Control does not post to claude.ai.

## 7. Visibility and control

- **Transcript** (D6): `TurnOrigin` (`src/shared/types.ts`) gains `"remote"`, appended at the
  end. `attributeTranscript` marks the JSONL user row by `turnAttributionKey` and the dashboard
  renders "via Remote Control (Android)".
- **Goal** (D6): a remote prompt is captured as accepted operator steering through the same path
  as a dashboard prompt (`captureAcceptedPrompt`), with origin `remote`; the Goal readers in
  `src/server/goal/` treat `remote` like no origin (operator).
- **Foreman** (D6): `verifier-transcript.ts`, `queue-verify.ts` and `intent-draft.ts` treat
  `remote` as the operator, so a phone instruction is reconciled like a dashboard message.
- **Turn bookkeeping**: `remote_turn` started sets `turn_in_progress` and the card's working
  state; `result` clears it, as today's assistant-frame pickup does. A dashboard send during a
  remote turn takes the existing steer path; the durable `pending_turns` outbox is unchanged.
- **Enable and disable are recorded**: each change is persisted with `remote_control_changed_at`
  and appended to the session's activity history ("Remote Control on", "off", "moved to a new
  link"), without the URL.
- **Signal** (D23): a "Remote" chip on the session card while Remote Control is on; no toast.

## 8. Security

### 8.1 Who can reach a session

Anyone signed in to the operator's claude.ai account on any device can open and steer a
remote-enabled session. That is the whole access model. Mitigations: default off for every
session (D2, D4), an explicit confirmation on each manual enable (D18), no agent path to enable
it (3.2), automatic off at session end (D17), the link never leaves the operator's dashboard
(3.3), and the activity history records every change.

### 8.2 The confirmation (D8)

It names the session, the account-wide reach, and the permission mode with what a phone user can
do in it:

| Mode | What a phone user can do |
|---|---|
| default / acceptEdits / plan | Chat and steer; tools that need approval go through decline-and-relay (6.4) |
| auto | Everything auto mode allows without asking |
| bypassPermissions (full access) | Run any tool, including shell commands, with no approval |

### 8.3 The resolve route (D10)

`POST /api/reviews/:id/resolve` accepts an answer from any loopback caller with a loopback Host,
so any local process, including a session's shell, can answer a card. That makes D12 moot unless
it is closed first. Phase P1 hardens it:

- `by: "human"` answers require `isOperatorDashboardRequest(c)` (same-origin browser, no agent
  marker), the line the dashboard already satisfies.
- `by: "foreman"` requires the machine token (`checkToken`), which Foreman carries.
- Voice answers keep their existing native-claim checks.
- Delegated session-control answers keep working. The guard reads the computed actor
  (`sessionControlActor(c.req.raw) ?? parsed.data.by`), never the body's `by` alone. A
  `session:<id>` actor, which only `/mcp/session-control/act` sets on its own in-process request,
  is neither `human` nor `foreman` and passes unchanged. A session holding **Control other
  sessions** (a resident launched with it, or a session granted it from the menu) answers cards
  this way, and the operator chose this over a separate resident-only setting
  (`docs/plans/resident-inbox-answers/plan.md`).
- Requests that fail get 403 and a sentence; e2e and unit tests cover dashboard, voice, Foreman,
  a delegated `control_session` answer and a bare curl.

Limit, stated plainly: this is a context check, not authentication, the same operator decision
recorded for `isOperatorDashboardRequest` in `docs/workflows.md`. A local process that forges
browser headers is not stopped. Remote Control does not widen that: the phone reaches cards only
through the token-guarded remote-inbox route and its rule (6.2).

## 9. UI, flag and tests

### 9.1 Views (Phase P0 mock-ups first)

Phase P0 produces at least three mock-ups for each view below with the mockups skill, and the
operator picks one per view through `request_input` before any UI is built:

1. The per-session Enable / Disable remote control control (`ActionBar.tsx`).
2. The remote-on state with the link (open, copy) and the error state.
3. The confirmation dialog naming the permission mode (`expectContentClearsBorder`).
4. The resident profile setting "Remote Control on while running".
5. The "Remote" chip on the session card.
6. The transcript tag "via Remote Control" and the inbox history line "Answered via Remote Control".
7. The terminal-runtime Send /remote-control button and its result notice.

### 9.2 Flag

`remote-control` in `src/shared/feature-flag-registry.ts`, `stage: "preview"`, with a
`sessionSetting` sentence "Only the operator can turn Remote Control on for a session." Off: the
route 404s, the controls, chip and tag are hidden, the MCP tools refuse, `decideWaitMode` and
`canUseTool` behave as today, and a stored profile field is inert. Graduation follows
`docs/feature-flags.md` (preview, default-on, retire). No global setting (D4).

### 9.3 Tests

- **Unit (`test/`)** with a fake Query that implements `enableRemoteControl` and scripted frames:
  enable, disable, re-enable after each swap path, reattach refused, missing method, timeout,
  URL never logged, the section 4 rule (own ids ignored, unknown ids tagged, hook pairing, JSONL
  confirmation, missing hook fails closed), the 6.2 acceptance rule, one-time grants (match,
  expiry, single use, deny stores nothing), `decideWaitMode` with `remote`, the resolve-route
  hardening, the migration opening an old database, and the SDK contract test (3.1).
- **E2E (`e2e/specs/`)** with the fake SDK fixtures (no model tokens): enable with confirmation,
  link shown, disable; a scripted remote turn renders the tag and chip; an inbox card answered by
  a scripted remote turn shows "Answered via Remote Control"; the resident profile setting; the
  terminal button sends `/remote-control` only at the prompt; each new modal calls
  `expectContentClearsBorder`.
- **Manual** (real Remote Control cannot run in CI), with
  `scripts/manual/remote-control-check.ts` (D24, built from Appendix A) and then the built app:
  1. Enable on a real task session; the link opens the session on the phone.
  2. Phone "reply with pong"; the transcript shows the tag; Goal and Foreman show it as operator.
  3. Phone asks for a command that needs approval; the agent relays it; phone "yes"; the card shows "Answered via Remote Control"; the command runs once; a second identical call asks again.
  4. A task asks a `request_input`; the phone lists and answers it.
  5. Phone message while a dashboard turn runs; record what happens.
  6. Dashboard message; record whether it shows on the phone.
  7. Restart the daemon; the same phone session keeps working.
  8. Resident with the profile setting on; restart on new profile; record reattach or new link.
  9. Disable; record what the phone shows. Complete the task; the phone session ends.
  10. Terminal session: Send /remote-control at the prompt; refused while a turn runs.

## 10. Docs and migration

- `docs/sessions.md`: Remote Control section (enable, states, what the phone can do, terminal
  button, Continue in terminal interaction).
- `docs/residents.md`: the profile setting, relaunch behaviour, wake loop.
- `docs/security.md`: access model, confirmation, link handling, the resolve-route hardening and
  its limit.
- `docs/feature-flags.md` flag list, `docs/session-settings-inventory.md` row,
  `docs/database-and-migrations.md` for the new columns.
- Migration: four nullable or defaulted columns; no backfill; an old database opens unchanged.

## 11. Phases

| Phase | Scope | Depends on |
|---|---|---|
| P0 | Mock-ups: three or more per view in 9.1; operator picks through `request_input` | none |
| P1 | Resolve-route hardening (8.3) with tests | none |
| P2 | Driver, handle, supervisor, route, migration, wire field, flag, re-enable on every swap, reattach and fallback, errors, contract test (3, 5.1) | none |
| P3 | Remote-turn detection and visibility: section 4 rule, `remote_turn`, `TurnOrigin` `remote`, transcript, Goal, Foreman, turn bookkeeping (4, 7) | P2 |
| P4 | Phone inbox tools, acceptance rule, receipts while remote, decline-and-relay with one-time grants (6) | P1, P3 |
| P5 | Residents: profile section, launch enable, relaunch, system prompt section, settings key (5.2) | P2, P3 |
| P6 | UI and e2e specs: control, states, confirmation, chip, tag, profile setting, terminal button (5.3, 9.1) | P0, P2 (P3 for tag and chip, P5 for profile) |
| P7 | Docs, `scripts/manual/remote-control-check.ts`, manual checklist run and results | P2 to P6 |

UI phases need a Claude model of Opus 5.5 or higher when scheduled (standing instruction).

`phased-plan.md` beside this file turns sections 3 to 11 into six merge units; where it differs
from the P0 to P7 split above (docs, the manual script and the checklist move into the phases
that introduce the behaviour), the phased plan is the implementation order.

## 12. Decisions made at the plan review

The operator answered the plan review (inbox review 46e8c812, revision 1 approved) with:

| # | Question | Answer |
|---|---|---|
| D27 | Is the Copilot system resident in the first release? | No: profile residents only (sidekick and custom residents). `CopilotSupervisor` is not changed |
| D28 | How long does a one-time tool grant from the phone last? | 10 minutes or first use, whichever comes first |
| D29 | A question already blocking when Remote Control is turned on | Leave it blocked and document it |
| D30 | After the plan is finalized | Create a phased implementation plan (`phased-plan.md`) |

The PR #2526 review then settled three gaps without changing a decision: which stops end Remote
Control and which keep its state (5.1, 5.2); an approval card filed in a remote turn counts as
shown to that turn (6.2, 6.4); and `remote_turn` is emitted at start, on hook text and at the
end (section 4).

Because of D27, the relaunch paths in 5.2 are the profile-resident ones (restart on new profile
and the model fallback moves in `src/server/residents/fallback.ts`), not
`CopilotSupervisor.restartSystemResident`, and the profile setting is not offered for Copilot.

## Appendix A: spike script

The spike script and its full log are kept with the operator's test files, beside
`results-2026-12-19.md`:

- `~/.mission-control/residents/profiles/builtin:sidekick/state/remote-control-test/rc-spike.ts`
- `~/.mission-control/residents/profiles/builtin:sidekick/state/remote-control-test/rc-spike-2026-12-19.log`

What it does, so P7 can rebuild it as `scripts/manual/remote-control-check.ts` (D24) even if
those copies are gone: it starts `query()` with Mission Control's launch shape (section 1.2),
an async-iterable prompt queue, an in-process MCP server with stub `inbox_list` and
`inbox_answer` tools, a `canUseTool` that logs and allows, and SDK hook callbacks for
`UserPromptSubmit`, `PreToolUse` and `PostToolUse` that log their input. It calls
`enableRemoteControl(true, name, { keepSessionOnExit: true })` through a local type and a
`typeof` check, sends one local prompt, and logs every frame (type, subtype, `session_id`, and
the JSON of non-assistant frames). After each `result` it reads the new rows of the session
JSONL and logs each user row's provenance fields. After three remote turns it calls `close()`,
starts `query({ resume })` and re-enables with `reattachSessionId`, logging whether the
`cse_` id is the same; after one more remote turn it disables and exits. It reads no token or
keychain item, prints `session_url` only to its own local log, and stops itself after 50
minutes. The manual version adds: a prompt that needs approval (to exercise section 6.4), a
dashboard-style local send during a remote turn, and a `--resident-relaunch` mode that resumes
into a new agent session.
