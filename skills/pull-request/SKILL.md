---
name: pull-request
description: Use whenever you are preparing, opening, or reporting a pull request for a Mission Control session - once per repository you changed, when the work spans several. Write concise change bullets and verification for humans, including only significant task-specific tradeoffs or gaps, and links plus non-obvious technical context for agents.
metadata:
  mission:
    category: shipping
    enforcement: triggered
---

# Pull Request

Use this version 1 wrapper when preparing, updating or reporting a pull request. Read
[the mandatory publication contract](PUBLICATION.md) from this skill directory.

For standalone work call Mission Control `get_pull_request_writing` with `version: 1`,
`operation: draft` and the issued `repoSlot` before preparing, updating or reporting its PR. Use the returned
Markdown. A taskless managed session uses `repo-01`. If the reader confirms the shipped source,
it is the same [default writing instructions](DEFAULT.md) bundled here.

Before editing a standalone PR with personal writing instructions, read the scoped writing
instructions for that repository and draft the updated title and body from them. Prefix the
edit with the returned digest on the same command
`MISSION_PR_WRITING_DIGEST=<digest> gh pr edit <url> --title "<title>" --body-file <body-file>`.
If the edit is refused for stale instructions, refresh the skill and prepare the edit again.

For workflow publication, follow the packet's writing selection and any scoped read it requires.

If a client reports that the scoped tool or wrapper version is unavailable, refresh the
session's Mission Control tools and skill with the harness's supported reload or restart before
relying on customization. Unmanaged invocations without a Mission Control session credential
use the bundled default. A failed authorized scoped read blocks use of custom instructions.

When calling `get_pull_request_policy` under the publication contract, follow the caller's scope.
For signed standalone work, pass `writingVersion: 1` after
drafting from the scoped writing instructions. For workflow publication, pass the `repoSlot`
named in the handoff and run GitHub commands from that repository's checkout. Unmanaged
invocations use the no-argument call. If the policy reports that a refresh is needed, reload or restart
and draft from the selected instructions before attempting creation again.
