# Phase 3: the Copilot console

Part of [Copilot](plan.md), indexed in [phased-plan.md](phased-plan.md).

## 1. Outcome

With `copilot` on, you get the always-available console.

**Opening and sizing:**
- **Shift+C** or the bottom tab opens it.
- It docks at the bottom (Peek, Half at 40%, Tall at 85%) or at the left, depending on a setting.
- It remembers its size, side and open state, and stays open as you move between pages.

**What it shows:**
- Copilot's conversation, using the existing transcript view.
- A static first-run greeting.

**Copilot's tools in the console:**
- Its answers can link to screens.
- They can highlight registered elements or start a tour.

**Other ways to reach it:**
- Voice "focus Copilot" opens it.
- The palette gains **Ask Copilot**.

Requirements: R4.2 to R4.5, and the R2.16 reference name in use.

## 2. Entry criteria

Phase 2 is merged: Copilot runs as a system resident and is hidden from the other resident surfaces.

## 3. Scope and non-goals

**In scope:**
- console shell and states;
- persistence;
- the shortcut;
- the tab with its badge and unread count;
- the embedded transcript;
- the first-run greeting;
- the `#/` link handling;
- `copilot_show` and the settings anchor route;
- the per-turn origin and the wake refusal of `copilot_show` (C10);
- voice focus;
- the palette row;
- narrow layouts;
- coexistence with other surfaces;
- accessibility;
- docs.

**Not in scope:**
- **Phase 4:**
  - the tip card;
  - the teaching-level chip;
  - **What Copilot knows about you** and Quiet mode in the menu.
- **Phase 5:**
  - the Launch Sidekick footer;
  - the fallback chip state.

The tab badge is built here, but only the unread count drives it in this phase.

## 4. Repository findings and inherited contracts

- **Transcript.** `TranscriptPanel` (`src/web/components/TranscriptPanel.tsx`) needs `session` and
  `canSend`. Add a compact chrome prop that hides the titlebar and the action bar.
- **Links.** `src/web/lib/workspaceLinks.ts` returns early on `#` links (line 70). The click
  handler is in `src/web/components/Markdown.tsx`.
- **Settings anchors.** `openSettingsAnchor(category, anchor)` (`src/web/App.tsx`) is not
  reachable from the hash.
- **Tours.** `TourTargetRegistry` (`src/web/tour/target-registry.ts`), `useTourTargetRef`
  (`src/web/tour/target-context.tsx`) and `GuidedTourController.tsx` provide targets and tours.
- **Voice.** `voice_focus_session` is handled in `src/web/useEventStream.ts` through `runVoiceFocus`
  (`src/web/lib/voice-focus.ts`). Spoken answers (`spoken_reply`) are Phase 4's, added together
  with the wake refusal, so a wake can never speak.
- **Shortcuts and palette.** Keyboard actions live in `src/shared/keyboard-settings.ts`, where
  Shift+C is free. Palette kinds are `PALETTE_KINDS` (`src/web/lib/palette-index.ts`), which is
  **append-only**.
- **UI config.** `UiConfigSchema` and `UI_CONFIG_DEFAULTS` live in `src/shared/protocol.ts`, and
  the store in `src/server/ui-config.ts`.
- Inherited: C1, C2, C3 and C4.

## 5. Implementation steps

1. **Store and event (C9).**
   - `src/web/copilot/store.ts` holds `open`, `size` (`peek` | `half` | `tall`), `dock` (`bottom` |
     `left`), `leftWidth`, `unread` and `pendingTip` (null until Phase 4).
   - Add `copilot: {dock, size, open, leftWidth}` to `UiConfigSchema` with defaults (`bottom`,
     `half`, `false`, 380), and persist it through the existing UI config route.
   - Add the server event `copilot_show` to the `ServerEvent` union, handled exhaustively in
     `useEventStream.ts`.
2. **Shell.**
   - `src/web/copilot/CopilotConsole.tsx` is mounted once in the app shell, outside route content,
     so navigation never unmounts it.
   - It is a `region` labelled "Copilot".
   - It contains a header (grab handle as `separator` with arrow keys in 5% steps, title, model
     chip, spend chip, size buttons, menu with Settings and Restart, close) and a body with the
     embedded compact `TranscriptPanel` for Copilot's live session.
   - Find Copilot's session through the resident runs the dashboard already receives, filtered by
     `isSystemResident`.
   - **When no run is live:** the body shows the supervisor's state ("Starting", "Restarting", or
     the Phase 2 stop report with a **Try again** button).
   - **Layering:** z 35. The CSS keeps the voice status line, voice cards and toasts above it, and
     moves the floating voice button as described in the source plan's coexistence table.
3. **Tab and shortcut.**
   - The tab sits on the bottom edge, with the unread count of replies that arrived while the
     console was closed.
   - Add a `copilotConsole` action bound to Shift+C to `ACTIONS`. It is rebindable and listed in
     `docs/ui.md`.
   - Opening focuses the composer. Esc closes the console and restores focus.
4. **First run.**
   - When Copilot's transcript has no turns, the body shows the static greeting, the one-line
     privacy note, and three starter chips that send their text.
   - No model call happens until a chip or message is sent.
5. **Links.**
   - In the console's Markdown, `#/route` links navigate in-app and keep the console open.
   - Add `#/settings/<category>?anchor=<id>` to the hash router and route it through
     `openSettingsAnchor`.
   - Other renderers keep today's behaviour.
6. **`copilot_show`.**
   - Add the tool to `COPILOT_MISSION_MCP_TOOLS` (C2, append) and a `copilot_show` route, gated
     by `copilotCaller` (C3) and the flag. Input: `{route?, target?, tour?}`, validated against
     the registered target ids and tour ids exported for the server from `src/shared/`.
   - The daemon publishes `copilot_show`. The dashboard navigates, then highlights the registered
     target with an `mc-tour`-style popover, or starts the tour.
   - An unknown or unmounted target shows "couldn't find that on this screen", and the tool
     returns that result to Copilot.
7. **Turn origin and the wake refusal (C10).**
   - Add `resident_runs.turn_origin TEXT` (`wake` | `human`) through `addColumn` in a migration,
     and bump `CURRENT_DATABASE_SCHEMA_VERSION`.
   - **Per-turn semantics.** The column holds the origin of the turn the run is in now, not of
     the run: a run is one long conversation in which wake and human turns interleave.
     `claimResidentWake` sets `wake` when it claims a wake. The loop claims a wake only when the
     session is idle with no pending turns (`loop.ts`), so a wake never overwrites a human turn
     in progress. `humanResidentTurn`, called when a human message is delivered
     (`onTurnDelivered`, and the pending-turn paths in `loop.ts`), sets `human`.
   - **A human message delivered during a wake turn** sets `human` for the rest of that turn.
     From then on the operator is present and has spoken, so later tool calls are treated as a
     human turn. A tool call reads the origin at call time through `residentTurnOrigin(runId)`.
   - A null origin reads as `human` for other residents and as `wake` for a system resident, so
     the refusal fails closed.
   - Add `COPILOT_WAKE_REFUSED_TOOLS = ["copilot_show"]`, in the same change that adds
     `copilot_show` to C2. The Copilot gate refuses those tools on a wake turn with the typed
     refusal `copilot_wake_cannot_act` ("record a suggestion with copilot_record_learning"), so
     a wake can never navigate or highlight the user's dashboard.
   - **What a wake turn may call** (stated once here, and every later phase keeps it): the Read
     group, the Loop group, `copilot_search_docs`, `copilot_read_doc`, and, from Phase 4,
     `copilot_get_achievements` and `copilot_record_learning`. Every other tool a phase adds to C2
     goes into `COPILOT_WAKE_REFUSED_TOOLS` in the same change.
8. **Voice.**
   - In `runVoiceFocus`, a focus, switch or swap to a resident whose profile `isSystemResident`
     opens the console instead of the session detail.
   - Voice messages to Copilot already reach it through the roster.
9. **Palette.** Append a palette kind `copilot-ask` that offers "Ask Copilot: <query>". Choosing
   it opens the console and sends the query.
10. **Narrow windows and the left dock.**
   - The left dock is resizable from 300 to 600px.
   - Below 900px it falls back to the bottom.
   - Below 760px the console is a full-width sheet with Peek and Tall only, and the chips move into
     the menu.
11. **Docs.** `docs/copilot.md` (console, shortcut, voice, links), `docs/ui.md` and
    `docs/voice.md`. Run `npm run copilot-knowledge`, since these docs and `ACTIONS` are
    manifest sources.

## 6. Data and compatibility

- **UI config.** The new key has defaults, so older configs parse.
- **Event union.** The new event is handled exhaustively. Older dashboards never receive it,
  because the flag gates the tool.
- **Palette kinds.** Append only.
- **Migration.** The new column `resident_runs.turn_origin`, through `addColumn`, with a bump of
  `CURRENT_DATABASE_SCHEMA_VERSION`. Old rows are null, which fails closed for system residents.

## 7. Tests and verification

**Unit (`test/`):**
- store reducers;
- the UI config schema default;
- the hash route for settings anchors;
- `copilot_show` validation (unknown target refused, wrong caller refused);
- turn origin from each path, and `copilot_show` refused on a wake turn and allowed on a human
  turn;
- interleaving: wake turn, then human turn, then wake turn on one run, each classified correctly;
  a human message delivered mid-wake switches later calls to `human`; a wake is never claimed
  while a human turn is pending or running;
- the voice focus branch;
- the palette provider row;
- static markup of the greeting.

**Electron geometry:**
- the bottom dock above the voice status line;
- the left dock beside the Residents drawer;
- no overlap with toasts or voice cards.

**End to end (fake Claude SDK):**
- `copilot-console.spec.ts`:
  - Shift+C opens a region named "Copilot";
  - a question is sent through the composer and the fake reply renders;
  - the size buttons change the height and survive a reload;
  - the left dock, and the narrow-window fallback to the bottom;
  - navigation keeps the console open;
  - Esc closes it and restores focus.
- `copilot-first-run.spec.ts`: the greeting and privacy line show, and a starter chip sends a
  message that the fake Claude SDK answers.
- `copilot-links-highlight.spec.ts`:
  - a `#/settings/voice` link in a reply navigates and keeps the console open;
  - a fake turn calls `copilot_show` for the Settings voice anchor, and the page navigates and
    highlights;
  - an unknown target shows the visible failure line.
- `copilot-voice.spec.ts`:
  - a "Copilot, ..." voice fixture delivers the message to the console;
  - a voice focus fixture opens the console;
  - the palette's Ask Copilot opens it with the query sent.

Attach runtime screenshots to the PR. Run the full command set from the index.

## 8. Merge and exit criteria

The phase is done when:
- every spec passes;
- geometry tests pass on macOS;
- with the flag off, no tab, shortcut or palette row exists.

## 9. Downstream handoff

Later phases rely on:
- C9 (Phase 4 adds the `copilot_tip` event and fills `pendingTip`);
- C10: `turn_origin`, `residentTurnOrigin` and `COPILOT_WAKE_REFUSED_TOOLS`, which later phases
  only append to;
- the header slots for the teaching-level chip (Phase 4) and the fallback chip state (Phase 5);
- the footer slot (Phase 5);
- the menu, which later phases extend.

## 10. Cross-phase audit

- **Audit fixes.** Spec names follow the source plan's test plan; the stop control is **Try
  again**. `spoken_reply` moved to Phase 4 so that it is never allowed before the wake refusal
  exists. This phase appends only `copilot_show` to C2.
- **Inspector review on PR #2165.** A daily wake could call `copilot_show` and navigate the
  user's dashboard unasked. The turn origin and `COPILOT_WAKE_REFUSED_TOOLS` therefore moved here
  from Phase 4, so `copilot_show` is refused on wake turns from the change that adds it. Step 7
  states which tools a wake may call.
- **Phase 0.** The model chip reads the run's `execution_slot` when present and shows the plain
  model otherwise, so this phase merges whether or not Phase 0 has.
