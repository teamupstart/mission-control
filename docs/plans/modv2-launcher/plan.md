# modv2 launcher

> Historical: every `/mission-dispatch` below names the command as planned. It was later removed, and `/mission-control-dispatch` is the one launcher command.

## Goal

Give the modv2 Claude Code plugin a way to start Mission Control work that a person can use
without knowing the task kinds, the After work workflows, or any command syntax beforehand.

v1 (`src/mod/flows/dispatch.ts`) reaches a task through a chain of engine dialogs: Start, Kind,
After work, Repo, Describe, Confirm. Each dialog holds at most four options, so the mod pages
options behind `More...` and appends its own Back. The description is typed under Other or
through a prompt fill that leaves a draft waiting for the next submit. modv2 replaces all of that
with one menu, one task chip, and one picker card, drawn in the `AbovePrompt` band.

## Decisions

1. **Two ways in, and v1's command as a third.**
   - The first menu, on a brand-new session only (`source: "startup"`), never on resume or
     after `/clear`.
   - The conversation, at any time: Claude calls the `start_dispatch` tool when the person asks,
     in any words, for Mission Control work. Claude never offers it unprompted.
   - Revised: v1's `/mission-dispatch` is kept as a third way in (historical: it was later removed, and `/mission-control-dispatch` is the one launcher command). It opens the same menu or chip
     at any point in the session, including a resume or after `/clear`. It adds no new free-text
     vocabulary: a kind word it recognizes opens that kind's chip, and any other text opens the
     chip for the kind the text suggests, with the text as the description. The person still
     confirms the kind, repo and After work on the chip before Enter files anything. There is
     still no `/mission-control [kind] [text]` command.
2. **Free text only ever becomes the task description.** Kind, repo, After work and when to start
   are always picked from lists the daemon supplies, whether the person or Claude chose first.
   Revised: `/mission-dispatch` with free text only suggests a kind to open the chip on; the
   chip still offers the daemon's lists, and nothing is filed until Enter.
3. **One flat first menu.** Plain verb rows, with the kind name in the description so the
   dashboard vocabulary still shows:

   | Row             | Description                         |
   | --------------- | ----------------------------------- |
   | Ship a change   | Build it and open a PR · ship       |
   | Fix a bug       | Reviewed fix, then a PR · bugfix    |
   | Make a plan     | A reviewed plan · plan              |
   | Scout it out    | Investigate and report · scout      |
   | Update the docs | Reviewed docs, then a PR · document |
   | ─────────────── |                                     |
   | Just chat       | Work here in this session           |

   The kinds and their order come from `HOME_DISPATCH_OFFERED_KINDS`. The row and description
   text live beside `TASK_KIND_INFO` in `src/shared/`, never in the mod. Just chat is the last row,
   set apart by a rule, so the highlight starts on the first task.
4. **The prompt keeps focus.** While the menu shows and the prompt is empty, each row's digit (1
   to the row count, 6 today) picks it, and arrow keys move a highlight that Enter picks. The
   first character typed means Just chat and the menu goes away.
5. **The prompt is the description field.** Picking a task row replaces the menu with a task chip
   (kind, repo, After work) whose key line says what to describe. Enter files the task. Esc on a chip picked
   from the menu goes back to the menu on that row, keeping the choices made (the hint reads
   `esc back`); on a chip opened by `/mission-dispatch {kind}` it returns to plain chat (the hint
   reads `esc cancel`). Revised: the first version returned to plain chat from every chip; the
   shipped launcher goes back to the menu where it can.
6. **No confirm step.** Enter does what the chip says. A toast confirms the result with the task
   title, the banner's count updates on its next poll, and the prompt returns to plain chat.
   Revised: the toast is text only, with no "open" link (see "Not built yet").
7. **Tab opens a picker card** listing every field with its options. The
   options are the daemon's `HomeDispatchOptionsResponse` questions, with pages that share an
   `id` flattened into one list. Revised: the picker does not filter as you type, because a
   `Select` scrolls its options but does not filter (see "Not built yet").
8. **No Check in row.** An earlier draft ended the menu with Check in, which opened the inbox.
   It was dropped as redundant: the inbox pane has its own ways in (the banner's `i Open inbox`
   toggle and `/mission-dispatch inbox`, `check` or `pane`), so the menu holds only new work and
   Just chat. Those ways belong to the inbox pane's own change. Until it lands, this build reserves
   the three words and the command says the pane is not available.
9. **Not ready means no menu.** The menu shows only if the daemon answers registration within
   about 1.5 seconds with the launcher offered. A slow or down daemon, or the flag off, gives
   plain chat. The fetch carries on, so the banner still fills in.
10. **The conversation path confirms in the conversation.** `start_dispatch` takes two calls. The
    first files nothing and answers with the kind, repository, After work (its default and the
    other choices) and when, for Claude to tell the person and ask. The second, carrying the
    first's code, files it once the person has replied, and the chip shows only the filing's
    progress. The worker receives the words and the context as separate fields (`briefText`).
    Revised after beta testing: the first version held the tool call open behind the chip until
    Enter, and Claude Code ends a `tool.run` hook past its 10-second budget, so a person who took
    longer got `no hook answered this call` and Claude fell back to `create_task`.
11. **The chip stays inline.** The person asked for the task and is at the terminal, so this is a
    direct confirmation, not a session-initiated request for an absent operator. The change
    contracts should gain a sentence saying so, so the attention inbox rule is not read as
    covering it. Not yet written: this change does not touch `change-contracts.md` (see "Not
    built yet").

## Spike findings

From `src/modv2/types/claude-code.d.ts`:

- **Digits are native.** A band `Button` with `hotkey: "1"` is pressed by a bare digit in an
  empty composer, the way a survey is answered. Every row's digit needs no key hook.
- **Band controls exist.** `Button` and `Select` render in `AbovePrompt` with a focus ring
  (ctrl+x tab, or a click). `Select` handles its own arrows and Enter once focused.
- **Arrow keys need a hook.** `ui.key` on `Prompt` can take `up`, `down` and `return`, but must
  answer within 50 ms, `$` calls included, or the key goes on. The hook needs one
  `$.prompt.read()` to confirm the box is empty. If that is too slow in practice, arrows fall
  back to the focus ring and the digits remain the fast path.
- **Alt+Enter is taken.** Claude Code binds Option+Enter (meta+return) to `chat:newline`, which
  multi-line descriptions need. **Accepted change to decision 6:** the picker card has a "When"
  field (Start now, Save to backlog), the chip shows `⏎ start now` or `⏎ save to backlog`, and
  Enter follows it.
- **The band scrolls.** A tree taller than `maxRows` scrolls with an engine-owned `n more` row,
  so the menu under the banner fits short terminals without a layout of its own.
- **Tools register as in v1.** `$.tool.register`, handled on `tool.run` for the tool's id.

## What building it found

- **The picker is a pane.** `$.ui.focus` moves the ring only inside a site that already holds the
  keys, and the band gets them only from the person (ctrl+x tab or a click). A pane opened with
  `focus: true` takes them, so Task details is a pane: seated above the prompt, or docked beside
  the conversation, next to the inbox pane (once it lands), in fullscreen.
- **The placeholder is asked once.** The engine asks `Placeholder` for a new session only, so the
  chip's key line carries the ask (`Describe the bug below · ⏎ start now`) instead.
- **A dropped submit's text comes back.** The engine restores the box after the `drop` answer, so
  the prompt is emptied when the daemon answers the filing, and only if it still holds the words.
- **`$` reaches only named functions.** The engine refuses `$` passed to a closure or a method, so
  every function the launcher hands `$` is declared by name at the top of its module.
- **Prompt keys are not raisable in engine tests.** The kit's `key` reaches a `Client` only, so the
  key rules are a pure `decideKey` in the model and are tested there; `launcherKey` is a shell.
- **Registrations share one request.** The poller and the launcher register (the inbox pane will too, once it lands), and
  concurrent calls share one in flight, so the daemon's single offer reaches the launcher.
- **No task title on the wire.** Drafts take no title, so Claude's title is shown on the card and
  in the receipt but the task keeps the daemon's own title. A `title` on `HomeDispatchDraftCreate`
  is a follow-up.
- **Not built yet:** type to filter in the picker (a `Select` scrolls its options but does not
  filter), an "open" link in the receipt (toasts are text only), and the inline-confirmation
  sentence in `docs/agent-guides/change-contracts.md` (decision 11).

## Phases

All phases land on one branch, `feat/modv2-launcher`, as one pull request, behind the flag from
phase 1.

### 1. Flag and shared vocabulary

- Add a preview flag (`modv2-launcher`) following [Feature flags](../../feature-flags.md).
- Add the menu row and description text beside `TASK_KIND_INFO`, and a pure
  `launcherMenuRows()` in `src/shared/launcher-menu.ts` built from
  `HOME_DISPATCH_OFFERED_KINDS`.
- Tests: the row order and wording, and that every offered kind has a row.

### 2. Launcher state machine

- `src/modv2/hooks/launcher-model.ts`, pure, with no engine imports: states `hidden`,
  `waiting`, `menu`, `chip`, `picker`, `filing`, and the events that move between them
  (registration answered, timeout, digit, arrow, typed character, Enter, Tab, Esc, session
  end, tool proposal).
- One predicate, `menuOwnsArrows(state, promptText)`, used by the key hook.
- Tests in `test/modv2-launcher-model.test.ts`, one per transition, including the stale-session
  and timeout cases v1 handled with its generation counter.

### 3. Menu and chip in the band

- Draw the menu and chip after the banner in the existing `AbovePrompt` hook.
- Register with `launcherDisabled: false` while the flag is on and the source is `startup`.
- On `prompt.submit` with the chip showing, create and confirm the draft in one pass through
  the existing `createDraft` and `confirmDraft` routes, then toast the result.
- The `ui.key` hook for arrows and Enter, within its 50 ms budget.
- Tests: `test/modv2-launcher-draw.test.ts` for the markup, and an engine test in
  `src/modv2/engine-tests/` for digit, arrow, type-to-dismiss and Enter.

### 4. Picker card

- `Select` per field (kind, repo, After work, and When if the spike change is accepted), with
  options from the options route, flattened by `id`. Type to filter for long repo lists was planned and is not
  built.
- Changing the kind fetches that kind's After work options and keeps the description.
- Tests for flattening and keeping answers across a kind change.

### 5. Conversation path

- Register `start_dispatch` in modv2 with v1's description, plus an optional `title`.
- The handler takes two calls, as decision 10 records. The first creates nothing and answers at
  once with a summary of the task and a confirmation code. The second, made after the person
  replied in the conversation, files the task inside the call and answers with the receipt line.
  No chip waits on Enter or Esc for a tool proposal; a stale proposal is dropped by making a new
  one.
- Keep the `dispatchIntentFor` nudge on `prompt.submit`.
- Tests that pin the tool description's promises (only when asked, the words unchanged, no
  secrets in context), as v1's tests do.

### 6. Docs and retirement

- Document the launcher for modv2 (done, in `docs/headless-mode.md`), and record what v1
  behavior modv2 deliberately drops (the dialog chain, `More...` paging, the waiting draft).
  `/mission-dispatch` is kept, not dropped (decision 1; later removed, see `docs/headless-mode.md`).
- Still to do: add the inline confirmation sentence to
  [Change contracts](../../agent-guides/change-contracts.md).

## Verification

- `npm test`, `npm run typecheck`, `npm run lint`, `npm run konsistent` for every phase.
- `scripts/test-modv2-engine.mjs` for the engine tests.
- A recorded run in a real Claude Code session for phases 3 to 5, attached to the pull request
  and never committed.
- Open question: AGENTS.md requires a Playwright spec for dashboard UI changes. This surface is
  the terminal, not the dashboard, so the engine tests above stand in for one unless the
  operator decides otherwise.

## Out of scope

- v1's pane sections (tasks, workflows, residents) beyond what the modv2 inbox pane will show.
- Changing what the daemon offers or how drafts are stored.
