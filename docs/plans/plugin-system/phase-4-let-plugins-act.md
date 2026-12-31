# Phase 4: Let plugins act

**Outcome.** An approved plugin can message agents, manage tasks and answer questions, also in the
background. Every change shows the plugin's name, and Settings lists what it did.

**Why now.** The frame and its channel exist, so this phase adds one door from the plugin to the
handlers the dashboard already uses.

Read [plan.md](plan.md) and [phased-plan.md](phased-plan.md) first.

## 1. Before you start

- Needs: phase 2 merged.
- Can run at the same time as phases 3 and 5.

## 2. Scope

**In:** the operations in the plan's **Acting** table, the plugin's name on every change, Recent activity,
the 60-a-minute limit, safe retries, the five protected actions, the background frame.

**Not in:** merging or approving pull requests; protected actions with the background service; conversation
reading and plugin boards (phase 5).

## 3. What the code showed

- `controlRequest` (`src/server/session-control.ts:114`) turns a named action into one request to an
  existing handler inside the daemon, and a `WeakMap` carries who asked. Follow that pattern.
- More than 20 places ask whether an answer came from `human`: `src/shared/review-item.ts` and its SQL copies
  in `src/server/db.ts`, a trigger at `src/server/db.ts:6851`, workflow, resident, Goal and intent cards,
  and others. Do not add an actor to them. Store the answer as `human` with `viaPlugin` beside it.
- The answer route (`src/server/routes.ts:6545`) and the send route (`:6699`) read the attached session
  before the request body. They must read the attached plugin in the same way.
- `isOperatorDashboardRequest` (`src/server/session-control.ts:174`) needs browser headers that an
  in-daemon request lacks. It must accept a request that carries an attached plugin, and nothing else new.
- `session_delegated_turns` (`src/server/db.ts:1568`) already ties a sent message to its later turn in the
  conversation. Copy its binding rule into a separate table. In the same table, the turn would be marked
  as sent by another session (`src/server/transcript-attribution.ts:90`) and stop counting as yours.
- The composer's messages take `submitComposerMessage` in the send route (`src/server/routes.ts:6692`),
  which queues them while an agent is busy.
- Phase 2's click rule covers the cases I tested: a hidden frame sees every click, and a frame can take
  focus after a click or key press on the dashboard.
- The main window sets `backgroundThrottling: false` (`src/main/window.ts:137`), which the background
  frame relies on.

## 4. Steps

1. **Operations.** `src/shared/plugin-api/v1/operations.ts`: one entry per operation with its input and
   result schema. `src/server/ui-plugins/operations.ts` maps each to one existing request.
2. **Who asked.** Attach the plugin's id and name to the in-daemon request, as session control attaches a
   session. Never read them from a request body.
3. **The door.** `POST /api/plugins/:id/operations` takes the fingerprint, a request id, the operation and
   its input. In order: dashboard request, repeated request id, `runnable`, same fingerprint, input,
   limit, then the handler. Return the handler's own refusal unchanged.
4. **Answers.** Stored as yours with `viaPlugin`. The card and the conversation say "Answered by Acme Board".
5. **Messages.** Send through the composer's path, so a busy agent queues the message as usual. Keep
   `viaPlugin` with the queued message and with its turn, and show "Sent with Acme Board". It counts as your
   own words.
6. **Activity.** `ui_plugin_activity`: write one row before calling the handler and its result after. A
   repeated request id does nothing: it waits for a call still running and returns the first result, also
   when the plugin is now off or over the limit. For a row left without a result by an earlier daemon run,
   the answer is "outcome unknown". Keep the newest 500 per plugin.
7. **Protected actions.** A preload method, `authorizePluginClick`, applies phase 2's click rule, and refuses
   if a protected action used a click in the last five seconds, which is as long as one stays active. It
   then arms the same one-use grant each action uses today. A click and a key press both count.
8. **Background.** `src/web/ui-plugins/PluginBackground.tsx` mounts one invisible, laid-out, one-pixel
   `PluginFrame` per enabled plugin with a background page, only in the desktop app's main window. It can
   never pass the click rule. If a background page or several frames stop answering, call
   `restartPluginFrames`, load the visible screens again without any background page, and say so in
   Settings, with **Try again**. Add background work to `SUPPORTED_PARTS`.
9. **Settings.** **Recent activity** under each plugin in `PluginsPanel.tsx`: time, action, target, result.
10. **Telemetry.** Append `plugin` to `TELEMETRY_OPERATION_SURFACES`. Do not count one change twice.
11. **Docs.** `docs/security.md`, `docs/sessions.md`, `docs/event-stream.md` if a field is added.

## 5. Data and compatibility

- Two new tables. `ui_plugin_activity` (`plugin_id`, `request_id`, `operation`, `target`, `state`, `result`,
  time) is unique on plugin and request and holds no message text. `ui_plugin_messages` ties a sent message
  to its turn in the conversation. Raise the schema version.
- New columns for the plugin's id and name on questions and queued messages, and both again in
  `ui_plugin_messages`. The name is stored as it was, so it still shows after the plugin is removed.
- Pruning to 500 rows must not forget a request id that could still be retried: the host retries for at
  most one minute, and 60 a minute is far below 500.

## 6. Tests

- `test/ui-plugin-operations.test.ts`: one row per operation with the exact request it makes; refused when
  off, not approved, on an old fingerprint, from an agent, and from a page that is not the dashboard.
- `test/ui-plugin-activity.test.ts`: a repeated id while the first call runs, after it, over the limit and
  with the plugin turned off; a crash between the row and the result; pruning.
- `test/ui-plugin-attribution.test.ts`: a plan approval that releases work, a workflow, resident, Goal and
  intent card, a message that reaches an agent and still counts as yours in the conversation, the name after
  the plugin is removed, a body that claims a plugin, and that Foreman, session and home answers behave as
  before.
- `test/ui-plugin-click-electron.test.ts`: a click in the plugin's frame passes. A click or key press on
  the dashboard after which the frame takes focus, a background frame, no click, and a second use all fail.
- `test/ui-plugin-background-electron.test.ts`: timers keep running with the window hidden, and stop when
  the plugin or the preview is turned off. After a background page gets stuck, a visible plugin works again.
- `e2e/specs/plugin-actions.spec.ts`: from the sample page, send a message, answer a question and start a
  task; see the plugin's name in each place and in Recent activity; background work in the desktop
  fixture and none in a browser tab.

Run the named files and the usual checks (index, **Checks for every phase**).

## 7. Done when

- Every operation works from the sample plugin and shows its name.
- A plan approved through a plugin releases the work, exactly as a dashboard approval does.
- No protected action succeeds after a click on the dashboard, from background work or without a click.

## 8. What phase 6 uses

The operation names and schemas, the background page, and the refusal codes. Phase 6 may still change them.

## 9. Audit

- The plan refuses nothing to an approved plugin except merging, approving pull requests and approving
  plugins. None of those has an operation here.
- Phase 5 adds no operation, and this phase adds no conversation data. Both add rows to `host-calls.ts`.
- The limit and the activity list count changes only. Opening a session or saving a plugin's own settings
  is neither limited nor listed.
