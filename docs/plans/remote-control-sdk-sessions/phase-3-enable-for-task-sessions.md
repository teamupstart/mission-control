# Phase 3: Enable Remote Control on a running task session

Source plan: `docs/plans/remote-control-sdk-sessions/plan.md` (sections 3, 5.1, 5.3, 8.1, 8.2,
9.2; decisions D2, D4, D5, D8, D9, D16 to D20, D25). Index:
`docs/plans/remote-control-sdk-sessions/phased-plan.md`. Mock-ups:
`docs/plans/remote-control-sdk-sessions/mockups/picks.md` (views 1, 2, 3, 5, 7).

## 1. Outcome

Behind the preview flag `remote-control`, the operator enables Remote Control on a running
Claude SDK task session, confirms, sees the claude.ai link, and can disable it. It turns itself
back on with the same remote session after every new Query, and off when the session ends.
Terminal-runtime sessions get a Send /remote-control button.

## 2. Entry criteria

Phase 1 merged (picked designs). Independent of Phase 2.

## 3. Scope

In scope: flag, capability, driver, handle, supervisor, routes, migration, wire field, events
`remote_control`, errors, URL privacy, SDK contract test, the dashboard control, states, dialog
and chip, the Continue in terminal interaction, the terminal button, fake CLI support, e2e specs,
docs, and the first version of `scripts/manual/remote-control-check.ts`.

Non-goals: telling phone turns apart (Phase 4), inbox tools and approvals (Phase 5), residents
(Phase 6; the route and driver must work for any SDK session, but the profile setting is not
built here).

## 4. Findings

- Query typing: `ClaudeSdkQuery` in `src/server/harness/claude/sdk-types.ts` already has optional
  vendor members (`mcpServerStatus?`, `getContextUsage?`).
- Query swaps inside `ClaudeSdkSession` (`src/server/harness/claude/sdk.ts`): `attach()`,
  `relaunch` via `configureRelaunch` (auth recovery), `replaceUntouched` (preflight restart).
  New session objects: `SdkSupervisor.resume()`, `wake`, `reopenAfterExit` in
  `src/server/sdk/supervisor.ts` call `spec.launch` with `resume`.
- Live controls to copy: `setPermissionMode`/`setModel` on `SdkSessionHandle`
  (`src/server/harness/types.ts`), supervisor wrappers that `serialize` and persist after the
  driver accepts, and routes `POST /api/sessions/:id/mode` and `/model` in `src/server/routes.ts`.
- Persistence: `sdk_sessions` in `src/server/db.ts` (migrations via `addColumn`), setters in
  `src/server/sdk/store.ts`. Wire: `Session` in `src/shared/types.ts`; every field needs an entry
  in `SESSION_FIELD_COMPARATORS` (`src/server/registry.ts`).
- Terminal writes: `paneAcceptsPrompt` and `injectPrompt` in `src/server/actions.ts`.
- Continue in terminal: `src/server/session-transfers/coordinator.ts` stops the SDK session with
  `supervisor.stop`.
- Fake CLI: `e2e/fixtures/fake-claude.mjs` answers control requests by subtype.
- Spike response shape: `session_url`, `bridge_session_id` (`cse_...`), `keeps_session_on_exit`,
  plus `connect_url`, `environment_id`, `bridge_epoch` (ignored).

## 5. Steps

1. Flag `REMOTE_CONTROL_FLAG_ID = "remote-control"` in `src/shared/feature-flag-registry.ts`,
   preview, with `sessionSetting` "Only the operator can turn Remote Control on for a session."
2. Capability `remoteControl` for the Claude SDK runtime in `src/shared/harness-capabilities.ts`;
   no agent-name comparisons outside `src/server/harness/`.
3. Types: optional `enableRemoteControl?` and `ClaudeSdkRemoteControlResponse` in
   `sdk-types.ts` (source plan 3.1).
4. Driver: `ClaudeSdkSession.setRemoteControl(enabled, name)`, state `{ wanted, name, bridgeId,
   url }`, 60 s timeout, swap guard like `refreshRateLimits`; re-issue after `attach()`,
   `relaunch`, `replaceUntouched` with `{ keepSessionOnExit: true, reattachSessionId }`; on refusal
   of a reattach, enable without it and emit one notice (D16). Map `system/bridge_state` and
   `system/worker_shutting_down` (`remote_control_disabled`) to states in `consume()`. Emit
   `SdkEvent` `remote_control`.
5. Handle and supervisor: optional `setRemoteControl` on `SdkSessionHandle`;
   `SdkSupervisor.setRemoteControl` serialized and persisted; pass `remoteControl: { wanted,
   bridgeId }` into `spec.launch` from `resume()`, `wake`, `reopenAfterExit`. On session end only (task settled, cancelled or archived; operator stops
   the resident; operator disables) call `setRemoteControl(false)` before stop and clear `wanted`
   and `bridgeId` (D17). `stopAll`, `hibernate`, auth and preflight restarts and resident
   relaunch stop without the disable call and keep both (source plan 5.1). Expose that
   keep-state stop for Phase 6. Never rely on reattaching a disabled bridge session.
6. Migration: the four `sdk_sessions` columns (source plan 3.3), next schema version, beside the
   upgrade path; store setters.
7. Wire and registry: `Session.remoteControl`, comparator entry, `Registry.applyDriverEvent`
   handling, exhaustive handling in `src/web/useEventStream.ts` if a new server event reaches
   the browser. Never log the URL (source plan 3.3).
8. Routes: `POST /api/sessions/:id/remote-control` (parseBody, `sessionControlCallerRefusal`,
   404 flag off, 409 not a live SDK session with the capability or method missing, 409 for the Copilot system resident's session (D27)) and
   `POST /api/sessions/:id/remote-control/terminal` (`paneAcceptsPrompt` then `injectPrompt`
   with `/remote-control`, refusal when not at the prompt).
9. Session name sent to the CLI: `<call sign> · <task title>` (D19), truncated to a sane length.
10. Continue in terminal: disable Remote Control before `supervisor.stop` in the coordinator, and
    say so in the handoff dialog.
11. Dashboard: control, link with open and copy, states, confirmation dialog naming the mode
    (source plan 8.2 table), "Remote" chip, terminal button with its dismissible status notice,
    per `mockups/picks.md`.
12. Fake CLI: answer `remote_control` with `{ session_url, bridge_session_id, keeps_session_on_exit }`
    (a fixed fake URL), honour `enabled: false`, and let a spec make it refuse a reattach.
13. Manual harness: `scripts/manual/remote-control-check.ts` from the spike (source plan
    Appendix A), lint-clean, not run by CI, with checklist steps 1, 7, 9 and 10 of source plan
    9.3 written into `docs/sessions.md`.
14. Docs: `docs/sessions.md` (Remote Control section), `docs/security.md` (access model,
    confirmation, link handling), `docs/feature-flags.md`, `docs/database-and-migrations.md`.

## 6. Data and compatibility

Four defaulted or nullable columns; an old database opens unchanged. Flag off: route 404, UI
hidden, no driver call. `package.json` allows `^0.3.346`; the contract test pins the behaviour.

## 7. Tests and verification

- Unit with a fake Query: enable, disable, re-enable after each swap path, reattach refused
  (new link and one notice), method missing, timeout, URL never reaches the logger, routes
  (flag off, agent caller refused, not live), the migration opening an old database.
- `test/claude-sdk-remote-control-contract.test.ts`: the installed vendor `sdk.mjs` still has
  `enableRemoteControl(` and the `remote_control` control subtype.
- E2E (`e2e/specs/remote-control-session.spec.ts`): enable with confirmation, link shown,
  disable; chip on the card; terminal button sends `/remote-control` only at the prompt; the
  dialog calls `expectContentClearsBorder` from `e2e/fixtures/modal-inset.ts`.
- Focused runs only: the new unit files and the new spec after `npm run build`; typecheck, lint,
  konsistent. Run the manual checklist steps above with the built app and record results in the
  PR.

## 8. Merge and exit criteria

All above pass; the operator can enable and disable Remote Control on a real task session and
reach it from the phone; the flag defaults off.

## 9. Downstream handoff

Phases 4 to 6 rely on: the flag id and capability; `SdkSessionHandle.setRemoteControl`; the
launch option `remoteControl`; `Session.remoteControl` and its states; the four columns; the
`remote_control` event; the manual harness and checklist section in `docs/sessions.md`. They
must not change the route shapes or add a second enable path (no MCP tool enables Remote
Control).

## 10. Cross-phase audit

- Phase 4 adds `remote_turn` beside `remote_control` in the same `SdkEvent` union and the
  `UserPromptSubmit` hook in `session.hooks()`; nothing here registers that hook.
- Phase 6 calls the same supervisor method at resident launch; the launch option here must accept
  a `bridgeId` from a previous run.
- D27: the route refuses Copilot here, so Phase 6 needs no second check.
- Phase 2 edits the resolve route in `src/server/routes.ts`; no overlap with the new routes.
- PR #2526 review: session end (D17) is limited to settle, operator stop and operator disable;
  every other stop keeps `wanted` and `bridgeId`, so Phase 6's relaunch can reattach.
