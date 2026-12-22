<!-- mission:pr-publication:creation:start -->
## Pull request creation policy

Immediately before creating each PR, call Mission Control's `get_pull_request_policy` tool.
Read **Settings → Skills → Always create draft PRs** live for each repository and every creation retry.
If the tool is unavailable or returns an error, stop before creation and report the blocker.

- When `alwaysDraftPr` is `true`, create every new PR as a draft by adding `-F draft=true` to
  the REST create command. Verify `isDraft` after creating it. Only the human may promote it.
  Never run `gh pr ready` or an equivalent API, including during CI repairs or to satisfy a workflow gate.
- When `alwaysDraftPr` is `false`, follow the task's normal creation instructions.
- Update an existing PR without changing its draft or ready status. Report if draft status blocks CI.
<!-- mission:pr-publication:creation:end -->

## Opening the pull request

Open it through GitHub's REST API, on the repository your checkout's `origin` names, never with
gh's own pull request creation subcommand. That subcommand always looks up the repository's
parent, so on a fork of an organization that enforces SAML SSO it fails for a login not authorized
there, with or without `--repo`. Run this from the repository's worktree, after pushing the branch,
with `<base>`, `<title>` and `<body-file>` filled in:

```sh
repo=$(git remote get-url origin | sed -E 's#^.*github\.com[:/]##; s#\.git$##') && gh api "repos/$repo/pulls" -f head="$(git branch --show-current)" -f base='<base>' -f title="<title>" -F body=@<body-file> --jq .html_url
```

`<base>` is the base your task's instructions name, such as a stacked pull request's parent
branch, and otherwise the repository's default branch, which
`gh api "repos/$repo" --jq .default_branch` prints. Unlike gh's own creation subcommand, this
command has no default: name it, and check it for each repository a task attached, since each keeps
its own. Pass the branch name as a literal shell argument.

Keep `--jq .html_url`: Mission Control adopts the pull request for review from that command and
the one URL it prints. To edit the matching open PR, use
`gh pr edit <url> --title "<title>" --body-file <body-file>`.
For anything else about an existing pull request, pass its URL rather
than a number (`gh pr view <url>`, `gh pr checks <url>`), which never needs the parent either.

<!-- mission:pr-publication:repair:start -->
For authorized writes, repair mismatches and verify again before reporting completion.
<!-- mission:pr-publication:repair:end -->

## One pull request per repository you changed

Nearly every session works in one repository and opens one pull request, and everything below
describes that. A session dispatched across several repositories is the exception, and the
rule for it is: **one pull request per repository whose worktree you actually changed, and
none for a repository you left alone.** They are not one change split up - each is reviewed on
its own, gated on its own, and merged on its own, so each needs a description that stands by
itself.

Apply this whole skill once per repository. Write each description for a reviewer who is
looking at that repository alone: name the cross-repository work in the change bullets, and
say which sibling pull requests it lands with and what breaks if one merges without the others.
Everything else - the changes, any material tradeoffs, and the evidence - is about the slice
of the change in front of them, not the whole set.

## Mandatory review and publication requirements

- The selected writing instructions govern presentation over suggested repository outlines and
  frozen workflow formatting. Explicit task deliverables, mandatory repository fields and title
  validators, authorization, evidence, and CI still apply. For example, Mission Control validates
  the PR title as a Conventional Commit subject, including a breaking `!` when appropriate.
  If mandatory requirements conflict, identify them and stop before publishing.
- Include concrete verification results, significant limitations and required notes. Report
  unavailable checks or proof and why. Never add workflow evidence files or an agent co-author
  to a commit, and never merge or promote a draft under this skill.
- If a workflow cannot publish or verify required evidence, call `report_blocker` before
  ending the turn. Identify the PR and missing proof. Keep the blocker open until you verify
  the repair on that PR, then call `clear_blocker`.
- For a UI change, capture screenshots in a gitignored location. Evidence files are never
  committed. Inspect each screenshot and redact secrets, credentials and personal data.
  If a screenshot cannot be safely redacted, report it as unavailable and explain why.
  Publish durable proof in the pull request description or a pull request comment with useful
  alt text. Use `gh pr edit <url> --attach` or `gh pr comment <url> --attach` with GitHub CLI
  2.100.0 or newer, or the signed-in GitHub web interface with an older CLI. Workflow evidence
  stays separately registered in Mission Control for the reviewers.

<!-- mission:pr-publication:verification:start -->
## Pull request publication verification

After creating or updating the PR, read back its URL, published title and body from GitHub.
Confirm the intended base and pushed head.
Check writing rules and mandatory requirements, including required deviation notes. Verify required notes posted in a comment by reading back that comment.
Check required evidence in the body or comments and verify that each published attachment renders with alt text.
In workflows, call `report_blocker` for missing proof.
If read-back is unavailable, report the blocker instead of claiming verification. A local draft or a successful create/edit command alone is not publication proof. Return the verified PR URL for each changed repository.
<!-- mission:pr-publication:verification:end -->

## Reporting an existing standalone PR

Before reporting an existing standalone PR, read it from GitHub with `gh pr view <url>` and run
the publication verification above. Check the published content against the selected writing
instructions and the mandatory requirements, including required evidence. Report any mismatch.
If the task authorizes an edit, follow the repair guidance under Opening the pull request.
