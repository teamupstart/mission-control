# Phase 3: Git links, updates and the background service

**Outcome.** You can install a plugin from a Git link, see when a newer version exists, choose when to
take it, and go back. Approving also works when Mission Control runs as a background service.

**Why together.** All three change how a version gets approved or replaced, in the same store, routes and
panel. Separate phases would edit the same few files one after another.

Read [plan.md](plan.md) and [phased-plan.md](phased-plan.md) first.

## 1. Before you start

- Needs: phase 2 merged. The "Files changed" notice goes inside `PluginFrame`, so every screen kind gets it,
  including those that phase 5 adds.
- Can run at the same time as phases 4 and 5.

## 2. Scope

**In:** `https` Git links with an optional branch, tag, commit and subfolder; GitHub identity by repository
number; daily and manual checks; changed-file lists; **Go back**; **Load changes** for folders; signed
approval tickets for the background service.

**Not in:** SSH links, automatic updates, a marketplace list, protected actions with the service.

## 3. What the code showed

- No helper fetches one exact commit. Parts to build from: `gitTreeEntries` and `gitBlobPrefix` in
  `src/server/util/git-tree.ts`, `SAFE_GIT_CONFIG` in `src/server/recovery/git.ts:41`,
  `isolatedGitEnvironment` in `src/server/git/worktree-tree.ts:26`, `runGh` in
  `src/server/repo-clone/gh.ts:37`.
- `serveServiceVerifier` (`src/server/voice/service-verifier.ts:26`) checks that the program connecting to
  the service is the signed desktop app and remembers its public key. It is macOS only, and its address
  is published only while voice is on.
- The app's private key comes from `shellVoiceSigner` (`src/main/voice-signing.ts:11`), sealed on disk. Its
  signatures start with a purpose line, so one kind cannot be used as another. Keep that rule.
- `docs/background-service.md`, "Service-mode gaps", describes today's limit and must be updated.

## 4. Steps

1. **Fetch.** `src/server/ui-plugins/git-source.ts`: resolve the link to one commit, fetch it into a
   temporary bare repository with hooks, filters, prompts, submodules and other protocols off, and read
   files from Git's storage into phase 1's copy step. Set a time limit and a download limit. Always
   delete the temporary repository. Use the `gh` sign-in for github.com only.
2. **Identity.** For GitHub, ask for the repository's number and store `github:<number>:<subfolder>` as
   `source_key`. If the number cannot be read, refuse and say so. For other hosts use the address and subfolder.
   Later checks look the repository up by number, so a transfer is followed and a new repository at the
   old address is not.
3. **Checks.** `src/server/ui-plugins/updates.ts`: once a day per Git plugin, and on **Check now**, only
   while the preview is on. A link to an exact commit is never checked. A new commit with the same fingerprint, or with the
   fingerprint of the running or previous version, offers nothing. A failed check shows its reason and
   changes nothing else.
4. **Versions.** Add the changed-file list, commit and last check to `UiPluginView`. A newer waiting version
   replaces an older one. **Go back** swaps the running and previous versions, after `files_json` is
   checked against the copy again.
5. **Folders.** While a plugin's screen or **Settings > Plugins** is open, the dashboard asks every three
   seconds whether the folder changed. Compare names, sizes and times first, and read files only when one
   differs. **Load changes** copies, approves and reloads with one desktop click for the new fingerprint.
6. **Desktop link.** Move the socket check and key memory from `src/server/voice/` to
   `src/server/desktop-link/`, with its address published while voice or Plugins is on. Voice keeps its
   behavior and its environment names.
7. **Ticket.** With the service, the approval click returns a signed ticket. It starts with the purpose
   `mission-plugin-approval/v1` and names the daemon run, request, plugin, fingerprint and a 15-second
   expiry. The approve route accepts a click or a ticket, each once.
8. **Settings and CLI.** The panel's update rows and buttons, Git links in **Add plugin** and in
   `mctl plugin add`. Show the owner, repository, subfolder and commit in the approval window.
9. **Docs.** `docs/background-service.md`, `docs/security.md`, `docs/cli.md`.

## 5. Data and compatibility

- New columns through `addColumn`: on `ui_plugins`, `last_checked_at` and `check_error`; on
  `ui_plugin_versions`, `commit_oid` and `changed_json`. Existing folder plugins keep their `source_key`.
  Raise the schema version.
- Files written: the address file for the desktop link in the state home, readable only by its owner.
- An older app with this daemon sends no ticket and gets phase 1's explanation. A newer app with an older
  daemon gets the same refusal as before.
- Store only the address, never a sign-in, and refuse a link with a user name or password in it.

## 6. Tests

- `test/ui-plugin-git-source.test.ts` with local bare repositories behind a test-only transport: a branch,
  tag, commit, subfolder, link, submodule, filter and hook that would write a file if run, a too-large
  file, a time-out, and a server that refuses to serve a commit directly.
- `test/ui-plugin-identity.test.ts` with a fake `gh`: rename, transfer, a new repository at the old
  address, no sign-in, and two subfolders of one repository on GitHub and on another host.
- `test/ui-plugin-updates.test.ts`: once a day with a fake clock, same files under a new commit, go back
  and forward, an update while one waits, a removed branch.
- `test/desktop-link.test.ts`: another program, a wrong purpose, plugin, fingerprint or run, a used ticket,
  an expired ticket. Existing voice tests pass unchanged.
- `test/ui-plugin-service-electron.test.ts`: a real click approves against a separately started daemon.
  Follow the service cases in `test/voice-shell-electron.test.ts`. The check of the desktop app exists on
  macOS only and CI is Linux, so run this on a Mac and put the result in the pull request.
- `e2e/specs/plugin-updates.spec.ts`: install from a link, see an update, read the file list, approve, go
  back; edit a folder plugin and load the change.

Run the named files, the voice files that import moved code, and the usual checks (index, **Checks for
every phase**).

## 7. Done when

- An update never runs before you approve it, and **Go back** needs no new approval.
- A plugin whose repository was transferred on GitHub still updates.
- Approval works with the background service on and voice turned off.

## 8. What phase 6 uses

Git links with subfolders, for installing your board from `jordan7265/mission-control-plugins`.

## 9. Audit

- "Approved" still means one fingerprint. A commit, branch or repository number never stands in for it.
- The ticket covers plugin approval only. The five protected actions do not accept it.
- Folder plugins have **Load changes** and no daily check. Git plugins have the daily check and no **Load
  changes**. Both have **Go back**.
