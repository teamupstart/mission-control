# Remote Control: picked mock-ups

The operator picked one design per view on 2026-12-19 (inbox review e40e96b0, Phase 1 of
[the phased plan](../phased-plan.md)). Phases 3 to 6 build these designs. A phase that must
deviate records the deviation and its reason in its pull request.

Each file links the dashboard's own stylesheet (`src/web/styles.css`) by a relative path, so it
opens from `file://` in this checkout with no network. The cyan Remote Control tone is declared
in each file as `--remote: #3cc3d4`. The phase that first ships it (Phase 3) declares it once
in `src/web/styles.css` and checks it against the light skins.

The operator answered every view with one of the listed variants and asked for no changes.

| View | Pick | Built in |
|---|---|---|
| 1. Enable / Disable control | [Switch in the header beside the mode](action-bar-control.html) | Phase 3 |
| 2. Remote-on state | [Band under the session header](remote-on-state.html) | Phase 3 |
| 3. Confirmation dialog | [Plain dialog with the full mode table](confirm-dialog.html) | Phase 3 |
| 4. Resident profile setting | [Checkbox in the Authority card, dialog on save](resident-setting.html) | Phase 6 |
| 5. Card signal | [Quiet mark in the card's foot line](session-card-chip.html) | Phase 3 |
| 6. Phone turn and answered card | [Its own cyan colour, like delegated turns](phone-turn-tags.html) | Phase 4 (turn), Phase 5 (answered card) |
| 7. Terminal button and notice | [Header button, result in a toast](terminal-button.html) | Phase 3 |

## 1. Enable / Disable control

Picked: [action-bar-control.html](action-bar-control.html). A labelled switch, "Remote
Control", in the session detail header beside the permission-mode chip
(`ModePicker` in `src/web/components/layouts/ConsoleDetail.tsx`); its label shortens to
"Remote" when the header is narrow. Switching it on opens the view 3 confirmation.

This moves the control out of `src/web/components/ActionBar.tsx`, where source plan 9.1 and
Phase 3 placed it. The foot's action row is unchanged.

Rejected: toggle pill first in the foot (A); Enable / Disable verb buttons in the foot (B); an
entry in a foot overflow menu (D).

## 2. Remote-on state

Picked: [remote-on-state.html](remote-on-state.html). A full-width band between the header and
the conversation: connecting with its 60-second wait, on with the time, the link, Open and Copy
link, and the error with the CLI's message verbatim and Try again. "Remote Control moved to a
new link" (D16) is a status notice in the existing action notice, with Dismiss.

Combined with the view 1 pick: the mock-up draws view 1's rejected foot pill, because each
view was drawn on its own. With the header switch picked, the foot carries no Remote Control
control, and the band is unchanged. How the switch itself looks while connecting and after an
error is not drawn on any picked page and was not part of the operator's choice. A suggestion
derived from combining the two picks: the switch reads on while connecting or on, and off with
the error tone after an error. Phase 3 settles it.

Rejected: the link inline in the foot beside the control (B); a popover from the control (C).

## 3. Confirmation dialog

Picked: [confirm-dialog.html](confirm-dialog.html). Title "Turn on Remote Control for
`<session name>`?", the account-wide reach sentence, the session's mode chip, the full table
from source plan 8.2 with the session's row marked "this session", and "It stays on across
restarts until the task ends or you turn it off." Buttons: Cancel and Turn on Remote Control.
Content is inset by the modal shell (`.modal-head`, `.modal-body`, `.modal-foot`).

Rejected: a callout for the session's mode with the table behind a disclosure (B); a facts
list with an acknowledgement checkbox (C).

## 4. Resident profile setting

Picked: [resident-setting.html](resident-setting.html). A checkbox, "Remote Control on while
running", in the Authority card after Control other sessions, with its hint. Disabled with
"Remote Control is available for Claude Code residents only." on a Codex profile. Saving with
it newly on opens a dialog in the style of `ResidentModeConfirm`; with live runs it offers
Save only and Save and restart.

Rejected: its own Remote Control card with two choices (B); a toggle in the Harness, model and
effort card with an inline confirmation (C).

## 5. Card signal

Picked: [session-card-chip.html](session-card-chip.html). A small glyph and the word "Remote"
in the tile's foot line beside the branch, in the cyan tone; "Remote…" in the attention tone
while connecting; "Remote failed" in the danger tone after an error. A tile without Remote
Control is unchanged. This is the D23 signal, drawn as a foot mark rather than a chip.

Rejected: an uppercase REMOTE chip in the title row (A); a tab riding the tile's top border (C).

## 6. Phone turn tag and answered-card line

Picked: [phone-turn-tags.html](phone-turn-tags.html). A phone turn gets its own cyan, the way a
delegated turn gets pink. In chat view: the bubble tint and byline in cyan with a tag "via
Remote Control (Android)". In terminal view (the default): a cyan node, the host
`you@claude.ai`, and the same tag. The answered card keeps its byline ("you answered") and
gains a cyan line, "Answered via Remote Control (Android)", followed by the phone prompt.

The inbox has no separate history list, so the answered-card line goes on the answered-review
card (`ReviewAnswerCard` in `src/web/components/ReviewAnswer.tsx`). The platform word comes
from the CLI's `clientPlatform`.

Rejected: the operator's blue with a tag (A); a quiet dim suffix with the prompt behind a
disclosure (C).

## 7. Terminal button and notice

Picked: [terminal-button.html](terminal-button.html). A "Send /remote-control" button in the
session header beside the mode chip, the same place as the view 1 switch on SDK sessions.
It is disabled with the tooltip "Available when the terminal is at its prompt" when the pane
is busy. The result, "Sent: check the terminal for the link.", is a toast at the bottom right
of the session. It hides on a click (not a drag that selects its text) or Dismiss, never on a
timer.

Rejected: a foot button with the result in the action notice (A); a foot button with the busy
reason inline and the result under the foot (C).
