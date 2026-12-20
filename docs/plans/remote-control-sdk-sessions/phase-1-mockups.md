# Phase 1: Mock-ups for every Remote Control view

Source plan: `docs/plans/remote-control-sdk-sessions/plan.md` (sections 8.2 and 9.1). Index:
`docs/plans/remote-control-sdk-sessions/phased-plan.md`.

## 1. Outcome

The operator has picked one design for every Remote Control view before any UI is built, and
the picks are committed beside the plan so Phases 3 to 6 build exactly what was chosen.

## 2. Entry criteria

None. Runs concurrently with Phase 2.

## 3. Scope

In scope: at least three mock-ups for each of the seven views in source plan 9.1:

1. The per-session Enable / Disable remote control control in the session action bar
   (`src/web/components/ActionBar.tsx`).
2. The remote-on state: link with open and copy, the `connecting` and `error` states.
3. The confirmation dialog: names the session, says anyone signed in to the operator's claude.ai
   account can open it, and names the permission mode with the table in source plan 8.2.
4. The resident profile setting "Remote Control on while running" (resident profile editor under
   `src/web/residents/`), including its save-time confirmation.
5. The "Remote" chip on the session card (D23).
6. The transcript tag "via Remote Control (Android)" on a user turn, and the inbox history line
   "Answered via Remote Control (Android)" with the prompt text.
7. The terminal-runtime **Send /remote-control** button and its "Sent: check the terminal for the
   link" status notice (D20).

Non-goals: production code, tests, any change outside the plan directory.

## 4. Findings and inherited contracts

- Follow the `mockups` skill. Draw with the product's real styles by linking the checkout's
  stylesheet from the mock-up, so the picks match the dashboard.
- Modal content inset belongs to the shell (`.modal`, `.modal-bleed`); the dialog mock-ups must
  show content clear of the border.
- The status notice in view 7 hides when clicked and has a Dismiss button (repository rule for
  status notices).
- Copy: no em dashes; "Remote Control" capitalised as a product name.

## 5. Steps

1. Write the variants under `docs/mockups/remote-control/` (git-ignored), one HTML file per
   variant, three or more per view; a `variants.html` per view may group them.
2. Present them in the conversation and ask the operator to pick one per view through
   `request_input` (one card with one decision per view, each with a recommendation). Wait for
   the answer.
3. Copy each picked mock-up to `docs/plans/remote-control-sdk-sessions/mockups/<view>.html` and
   write `docs/plans/remote-control-sdk-sessions/mockups/picks.md`: per view, the picked file,
   the rejected variants in one line each, and any change the operator asked for.
4. Leave the rejected variants in `docs/mockups/` (never committed).

## 6. Data and compatibility

None.

## 7. Verification

- `git check-ignore` confirms nothing under `docs/mockups/` is staged; the picked files under the
  plan directory open from `file://` with no network.
- `node scripts/check-doc-links.mjs` passes for `picks.md`.

## 8. Merge and exit criteria

A pull request containing only `docs/plans/remote-control-sdk-sessions/mockups/` with a pick for
all seven views, and the operator's `request_input` answer quoted in the PR body.

## 9. Downstream handoff

Phases 3 to 6 implement the picked designs from `mockups/picks.md`. A phase that must deviate
(for example a control that does not fit the action bar at narrow widths) records the deviation
and its reason in its pull request. Views 1, 2, 3, 5 and 7 go to Phase 3; view 6's transcript
tag to Phase 4 and its inbox line to Phase 5; view 4 to Phase 6.

## 10. Cross-phase audit

- Checked against Phases 3 to 6: each view has exactly one consuming phase (above).
- No contract owned here beyond the `mockups/` paths named in the index.
