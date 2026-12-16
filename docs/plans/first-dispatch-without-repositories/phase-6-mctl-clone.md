# Phase 6: `mctl clone`

## 1. Outcome

A headless or Linux user with no checkout can run `mctl clone owner/name` in a terminal and get a
cloned, indexed repository, with visible progress, Ctrl-C to cancel, and a trust prompt on a TTY.
`mctl setup` offers the same when nothing is indexed, and the headless "the task needs a repo"
refusal says how to get one. This is option E, behind the `repository-clone` flag.

## 2. Entry criteria

Phase 2 merged. Independent of phases 3 to 5: this phase touches only `src/cli/`,
`src/server/home-dispatch/drafts.ts` and `docs/headless-mode.md`.

## 3. Scope and non-goals

In scope: the `clone` command, a repositories step in `mctl setup`, the drafts refusal sentence,
docs. Not in scope: the v2 mod's files (Ife's; the launcher's repository step is unchanged), a
credential agents cannot read (the security task owns it), granting more than `mctl trust` grants.

## 4. Findings and inherited contracts

- `mctl` sends `x-harness-token` and `x-harness-surface: cli` on every call
  (`src/cli/daemon-call.ts:64`). Under phase 2's caller rule such a request may clone with
  `trust: "none"` only (DP1).
- `mctl trust` grants through `grantWorkflowTrust` (`src/cli/trust.ts`), which calls
  `POST /api/workflows/trust` and grants Workflows only. DP1 routes `--trust` through it, so the
  security task fixes both together.
- Commands are listed in `COMMANDS` (`src/cli/commands/index.ts:27`); setup steps in
  `SETUP_STEPS` (`src/cli/setup-steps/index.ts:19`).
- The headless refusal is `"the task needs a repo"` (`src/server/home-dispatch/drafts.ts:439`).
- From phase 2: the resolve, start, jobs and cancel routes, `RepoCloneConfigView` (the saved
  folder or the suggestion), `RepoCloneJob`, error codes.

## 5. Implementation steps

1. **Command** `src/cli/commands/clone.ts`, added to `COMMANDS`:
   `mctl clone <owner/name | url> [--into <folder>] [--trust] [--json]`.
   - Resolve, then print the summary (visibility, size, default branch, owner membership).
   - Folder: `--into`, else the saved folder, else the suggestion, printed as
     `Clone folder: <path> (saved | suggested). Change it with --into or in Settings > Setup >
     Repositories > Clone folder.` The CLI never saves the setting (phase 2's caller rule), so a
     headless first clone uses the suggestion or `--into` and leaves the setting unsaved until the
     dashboard confirms it.
   - Start with `trust: "none"`; render progress from the jobs route on one line; Ctrl-C calls the
     cancel route and waits for the job to settle. Exit non-zero on failure, with the error code's
     sentence (`gh auth login --web` for `gh-auth`, the authorize URL for SSO).
   - `onDisk` or a same-repository collision prints the path and exits 0 without cloning; an
     `other` collision prints the alternative and requires `--into`.
   - Trust: with `--trust`, or on a TTY after `Trust <path> for Workflows? Foreman and GitHub
     Inspector grants are made in Settings > Trust. [y/N]`, call `grantWorkflowTrust`. Without a TTY
     and without `--trust`, no prompt and no trust.
   - With the flag off, print that cloning is a preview and where to turn it on.
2. **Setup step** `src/cli/setup-steps/repositories.ts`, added to `SETUP_STEPS` after `trust`:
   report the index; when it holds no repository and a TTY is attached, offer
   `Clone one now? Enter owner/name, or press Enter to skip:` and run step 1's flow.
3. **Refusal.** In `drafts.ts`, when the index holds no repository, the refusal reads `the task
   needs a repo: clone one with "mctl clone owner/name", or start Claude Code in a checkout`; it
   is unchanged otherwise.
4. **Docs.** A `mctl clone` section in `docs/headless-mode.md`: the folder rule, the trust prompt
   and its Workflows-only scope, the flag, and that `--trust` follows whatever the security task
   decides for `mctl trust`.

## 6. Data, API and compatibility

No route or stored data changes. `--json` prints the final `RepoCloneJob`. Existing `mctl`
commands are unchanged.

## 7. Tests and verification

- `test/mctl-clone.test.ts` with an injected fetch and TTY: folder precedence, `onDisk` and
  collision exits, progress and cancel, `--trust` and the prompt calling `grantWorkflowTrust`, no
  prompt without a TTY, flag-off message, `--json`.
- A setup-step test beside the existing ones for the empty-index offer and the skip.
- A drafts test for the refusal sentence with and without repositories.
- Each file alone with the preload; `npm run typecheck`, `npm run lint`, `npm run konsistent`,
  `npm run build`, `npm run smoke`.

## 8. Merge and exit criteria

`mctl clone` clones without trust, grants Workflows only when asked, cleans up on Ctrl-C, and the
tests pass; CI is green.

## 9. Downstream handoff

When the security task delivers an operator credential, `mctl clone` should send it, which lets it
save the folder and ask the clone route for the full trust set; that change belongs to the
security task's phases, not here.

## 10. Cross-phase audit

- Against phase 2: depends only on its routes and the caller rule; adds nothing to the daemon
  beyond the refusal sentence.
- Against phases 3 to 5: no shared files; the copy for error codes is mirrored in the CLI's own
  wording because the CLI does not bundle web modules.
- Against DP1: Jordan chose "CLI callers clone without trust" (review `aca028fd`), which this phase
  implements. Had he chosen "wait for the operator credential", this phase would not have been
  scheduled; "call like the dashboard" was rejected.
