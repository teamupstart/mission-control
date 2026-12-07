# Headless keyboard shortcuts

## Goal

Give the modv2 Claude Code plugin keyboard shortcuts that do what the dashboard's do: open and
close the inbox pane, bring up the dispatch launcher, and jump straight to a running session or a
resident's chat. On the dashboard ⌘1 opens the first running session and ⌥1 the first resident.

## Constraints found in the engine

- **⌘ never reaches a mod.** The `ui.key` hook is never raised for a Cmd key or a chord, and macOS
  terminals keep ⌘1 to ⌘9 for their own tabs. The dashboard's keys cannot be copied as they are.
- **A Button `hotkey` fires only while the mod's pane or band holds the focus.** It cannot be the
  way in from the prompt.
- **Claude Code's own keybindings can run a slash command** (`"ctrl+x 1": "command:<name>"`). They
  pass no arguments, so each slot is its own command.
- **A mod cannot ship default keybindings.** Only `~/.claude/keybindings.json` (or
  `$CLAUDE_CONFIG_DIR/keybindings.json`) holds them.
- **Claude Code runs a `command:` binding only from the `Chat` context**, and warns about one in any
  other. A `Chat` binding still runs in a full pane while the keyboard is off a text field, so every
  chord is bound in `Chat` alone. An earlier build bound them in `Global` and `Pane`; `mctl setup`
  moves those entries into `Chat`.
- **No chord runs while a text field holds the keyboard**, a pane's composer included. A jump puts
  the keyboard in the composer so typing reaches that session, and Esc or Shift+Tab frees the chords
  again; the sheet says so.
- **Only unshifted punctuation is documented as a chord key** (`ctrl+x =`, `ctrl+x -`), so the
  cheat sheet is `ctrl+x /`, not `ctrl+x ?`.

## Decisions

1. **A `ctrl+x` leader.** It works in every terminal with no terminal setting, the person can
   rebind it, and it sits beside the engine's own `ctrl+x tab`.

   | Chord              | Command                                  | Does                                     |
   | ------------------ | ---------------------------------------- | ---------------------------------------- |
   | `ctrl+x i`         | `mission-key-inbox`                      | Open, close, or back to the list         |
   | `ctrl+x d`         | `mission-key-dispatch`                   | Open the launcher; again closes the menu |
   | `ctrl+x 1` to `9`  | `mission-session-1` to `mission-session-9`   | Open running session N               |
   | `ctrl+x r 1` to `9`| `mission-resident-1` to `mission-resident-9` | Open resident chat N                 |
   | `ctrl+x ]`         | `mission-next`                           | Next session (or resident)               |
   | `ctrl+x [`         | `mission-previous`                       | Previous session (or resident)           |
   | `ctrl+x /`         | `mission-keys`                           | Show or hide the shortcut sheet          |

   The table lives once, in `src/shared/headless-shortcuts.ts`. The mod registers its commands from
   it, `mctl setup` writes the bindings from it, and the cheat sheet lists it.
2. **Stable launch order.** Session numbers follow launch order, oldest first
   (`startedAt`, the task's dispatch time, a new optional field on the inbox item). A session keeps
   its number while it needs you. Numbers move only when an earlier session ends. The Running tab is
   drawn in the same order while the flag is on, so the list and the keys agree. Residents keep the
   daemon's order, oldest launch first, as the dashboard drawer numbers them; a resident that needs
   you keeps its number too.
3. **Opening means following, with the keyboard in its composer.** A jump opens the pane if it is
   hidden, follows the session full width, and focuses it. Esc hands the keys back to the prompt and
   the pane returns to its dock, still showing that chat. A jump to another session keeps the first
   one's draft. A card pressed in the pane keeps today's Esc, which goes back to the list.
4. **Cycling stays within one kind.** `ctrl+x ]` and `[` step through sessions while a session is
   followed and through residents while a resident is, wrapping at either end, and reach past nine.
   With nothing followed they open the first (or last) session.
5. **Reopening the pane shows the list**, as it does today. **`ctrl+x i` steps back first:** while
   the pane shows a conversation or the sheet, it goes back to the list with the keyboard there; on
   the list it closes the pane. The banner's toggle stays a plain open and close.
6. **Keycaps and a cheat sheet.** Each numbered card shows its chord, dim, after its title
   (`⌃x 2`). `ctrl+x /` shows every shortcut in the pane. Both read the chords the person actually
   bound, from their keybindings file; a shortcut not bound says so and names `mctl setup`.
7. **`mctl setup` binds them.** A `keys` step after `mod` adds the chords that are missing and
   never replaces one the person bound to something else; it reports such a chord as skipped.
   A second run says the chords are already bound. `mctl setup --off` removes exactly the entries
   whose action is one of these commands. `--mod v1` skips the step. `mctl doctor` reports a
   `keys` check (a warning, never a failure) when any chord is unbound.
8. **A preview flag, `modv2-keys`**, which `mctl setup` turns on with the launcher. The daemon reports
   it in the registration answer (`keyboardShortcuts`). While it is off the commands say so and the
   pane draws no keycaps and keeps its old order.

## Risks to check live

- That a plugin-registered command fires from a `command:` binding: the docs show only built-in
  commands.
- That a `Chat`-context chord fires while the pane holds the keys. Checked on 2.1.337: it does,
  except while a text field holds them.
- That `[` and `]` parse as chord keys. Run Claude Code with `--debug`, which logs unknown keys.

## Verification

- `test/headless-shortcuts.test.ts`: the registry, the chord lookup and keycap text.
- `test/cli-keybindings.test.ts`: merging into and removing from a keybindings file.
- `test/cli-keybindings.test.ts` also runs the `keys` step: its messages, `--off`, `--mod v1` and
  the doctor check.
- `test/modv2-shortcuts.test.ts` and `test/modv2-inbox-controller.test.ts`: numbering, cycling,
  the step back, keycaps and the sheet.
- `src/modv2/engine-tests/shortcuts.test.ts`: a jump, `]`, the step back, the sheet and the flag off, in the engine.
