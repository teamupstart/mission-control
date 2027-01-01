# Phase 5: Boards and conversation windows

**Outcome.** You can choose a plugin's board, a plugin's conversation window, or both, in
**Settings > Display > Layout**. If one breaks, the built-in screen returns with a notice.

**Why now.** This is the part you asked for most. It needs the frame from phase 2 and nothing from the
phases beside it.

Read [plan.md](plan.md) and [phased-plan.md](phased-plan.md) first.

## 1. Before you start

- Needs: phase 2 merged.
- Can run at the same time as phases 3 and 4.

## 2. Scope

**In:** the `board` and `session-view` screens, both pickers, reading conversations, falling back to the
built-in screens, tours.

**Not in:** sending a message or any other change (phase 4 owns the operations, and phase 6 joins the two);
replacing single cards; a whole-UI plugin.

## 3. What the code showed

- `src/web/App.tsx:7475` picks Board or Console from `layout`. Both draw `ConsoleDetail`, at
  `BoardView.tsx:1116` and `ConsoleView.tsx:492`, so those two places cover every conversation window.
- With "all sessions" on in the Board sidebar, the open session is drawn by `ConsoleView` inside the board.
- `ui.layout` must stay `board` or `console`. A value that a version does not know makes it fail to
  read every display setting (`src/server/ui-config.ts:272`).
- Conversation streaming is an effect inside `src/web/components/TranscriptPanel.tsx`, near line 1090, with
  voice details mixed in. It is not a hook that can be reused.
- Each open conversation is one lasting connection, and browsers allow about six to one address. The
  dashboard already uses one for events and one for its own conversation panel.
- Guided tours call `setLayout("board")` in several places in `App.tsx` (from line 2896).

## 4. Steps

1. **Choice.** A `plugins` entry in `src/shared/app-config-entries.ts`: `board` and `sessionView`, each
   empty or a plugin id and screen id. Leave it out of backups, with the plan's reason. `PUT
   /api/plugins/screens` changes it, from the dashboard only. Send it with the `ui_plugins` event.
2. **Pickers.** In `src/web/components/LayoutPanel.tsx`, add plugin boards beside Board and Console, and a
   second row for the conversation window. Choosing a plugin board also sets `ui.layout` to `board`.
   Choosing Board or Console clears the plugin board. Rows appear only when an enabled plugin offers one.
3. **Board.** Draw `PluginFrame` where the board's columns are, only while `ui.layout` is `board`. If
   something other than the picker sets Console, Console shows and the saved plugin board waits. Keep the
   title bar, the Line, the residents drawer and the session detail. Pass the search text and the open
   session. Draw it even when there are no sessions, because the plugin draws its own empty screen.
4. **Opening a session.** `openSession` from a plugin board opens the conversation window you chose. A board
   that draws its own conversation does not call it.
5. **Conversation window.** Draw `PluginFrame` in place of `ConsoleDetail` in both places, one frame for each
   open session, with the way back to the board still working. Closing it ends the frame.
6. **Conversations.** `PluginConversation` in the data schemas, plus three host calls: follow one, stop,
   and load older turns. `src/web/ui-plugins/conversation.ts` is a small reader of the existing stream
   route. Leave `TranscriptPanel` alone. At most two can be followed at a time across all plugins. A
   third is refused with a reason.
7. **Falling back.** On a load failure, a stopped plugin, a removed plugin or an edited copy, draw the
   built-in screen and the plan's notice. Turning a plugin off keeps the choice, so turning it on again
   brings it back. Removing it clears the choice.
8. **Keyboard.** Escape closes a plugin conversation window. Board arrow keys belong to the plugin board
   while it has focus. Shortcuts the plugin did not use still work.
9. **Tours.** Use the built-in board during a tour, without changing the saved choice.
10. Add both kinds to `SUPPORTED_PARTS`. **Docs:** `docs/ui.md`, `docs/session-settings-inventory.md`.

## 5. Data and compatibility

- One new settings entry and no new table.
- A saved choice that names a missing plugin or screen means the built-in one, never an error.
- The choice is protected from agents, because it decides whose code is on screen.

## 6. Tests

- `test/ui-plugin-screens.test.ts`: the choice, unknown ids, removal, turn off and on, agents refused, and
  backup and restore leaving it untouched.
- `test/plugin-conversation.test.ts`: the first copy, new turns, older pages, a reconnect, a cleared
  conversation, the limit of two, and that following ends when the frame goes away.
- `test/ui-config-store.test.ts`: `ui.layout` never takes another value, and Console wins over a saved
  plugin board.
- `e2e/specs/plugin-board.spec.ts`: choose the sample board, open a session in the built-in window, then in
  the plugin window; use the plugin window from Console and from the "all sessions" sidebar; break each
  and see the built-in screen and notice; press Escape; run a tour and get the plugin board back.
- The existing board, console and layout specs with no plugin chosen.

Run the named files and the usual checks (index, **Checks for every phase**).

## 7. Done when

- Each of the four combinations of built-in and plugin screens works.
- With no plugin chosen, Board and Console behave exactly as before.
- No plugin failure leaves an empty main area.

## 8. What phase 6 uses

Both screen kinds, `openSession`, the conversation calls and the limit of two.

## 9. Audit

- The sample plugin's new screens only read. Their tests need nothing from phase 4.
- Phase 3 adds fields to `UiPluginView`. This phase adds the choice beside the list, so the two do not
  touch the same field.
- The limit of two is a rule of API version 1. Phase 6 raises it only if your board shows it is too low.
