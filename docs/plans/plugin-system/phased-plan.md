# A plugin system for Mission Control: phased implementation

Source: [plan.md](plan.md) (managed plan `982dc4cd-1d04-45f3-9eb3-4b5c876858f3`). Its decisions are
requirements here. This planning task ships no product code.

## Decisions incorporated

The full list is under "Your decisions" in [plan.md](plan.md). Your review of the first draft added three:

| Question | Answer |
| --- | --- |
| Merging pull requests from a plugin | Left out of the first release |
| Where your board lives | `jordan7265/mission-control-plugins`, with a possible move to `teamupstart` later |
| What happens next | Phase the work and schedule it |

## Phases

| Phase | File | You can then | Needs |
| --- | --- | --- | --- |
| 1. Install and approve | [phase-1-install-and-approve.md](phase-1-install-and-approve.md) | Add a plugin folder, read what it wants and approve it. Nothing runs yet | This plan merged |
| 2. Show a page | [phase-2-show-a-page.md](phase-2-show-a-page.md) | Open a plugin's page, sealed off, with live data in your skin | 1 |
| 3. Git links, updates and the background service | [phase-3-git-updates-and-service.md](phase-3-git-updates-and-service.md) | Install from a Git link, choose when to update, go back, and approve while the service runs | 2 |
| 4. Let plugins act | [phase-4-let-plugins-act.md](phase-4-let-plugins-act.md) | Let a plugin message agents, manage tasks and answer questions, also in the background | 2 |
| 5. Boards and conversation windows | [phase-5-boards-and-conversations.md](phase-5-boards-and-conversations.md) | Switch to a plugin's board or conversation window | 2 |
| 6. Author tools and your board | [phase-6-your-board.md](phase-6-your-board.md) | Use your own board every day, and make another plugin from the guide | 3, 4 and 5 |

```mermaid
flowchart LR
  P[This plan] --> P1[1. Install and approve]
  P1 --> P2[2. Show a page]
  P2 --> P3[3. Git, updates, service]
  P2 --> P4[4. Let plugins act]
  P2 --> P5[5. Boards and conversations]
  P3 --> P6[6. Your board]
  P4 --> P6
  P5 --> P6
```

Phases 3, 4 and 5 can run at the same time and merge in any order. Each phase is one pull request, except
phase 6, which has one in each repository. Mission Control's merges first there.

## Size and why six phases

Estimate: 8,000 to 10,300 lines of production code, not counting tests or docs.

| Phase | Lines | Main parts |
| --- | --- | --- |
| 1 | 1,500 to 1,900 | Manifest 250, copying 250, store 350, approval click 200, routes and event 300, Settings 350, CLI 100 |
| 2 | 1,700 to 2,100 | Serving and rules 300, helper files 300, host and channel 450, data 350, pages 300, storage and health 250 |
| 3 | 1,200 to 1,500 | Fetching and identity 450, checks and versions 350, desktop link and ticket 350, Settings and CLI 200 |
| 4 | 1,500 to 1,900 | Operations 500, names on changes 300, activity 250, protected actions 300, background 200, Settings 150 |
| 5 | 1,000 to 1,300 | Choice and pickers 250, both screens 450, conversations 300, falling back and tours 150 |
| 6 | 1,100 to 1,600 | Author tools 450, API fixes and lock 150, your board 700 |

- **Fewer phases** would make at least one pull request of more than 3,000 lines across the desktop app, the
  daemon and the dashboard. Phases 1 and 2 are already the smallest pieces that are useful alone.
- **Phase 1 is separate from 2** so that approval is reviewed before any code can load.
- **Phases 3, 4 and 5 are separate** because each needs a different kind of review: Git and signatures,
  authority, and dashboard layout. Splitting them also lets them run at the same time.
- **Phase 6 is separate** because it needs all of the others, and part of it lives in another repository.

## What the code showed

These points changed or sharpened the plan:

1. **`mctl` counts as an agent**, because it sends the machine token. It can add a plugin and nothing more.
2. **A click inside a frame and a click on the dashboard take two different checks.** Approval keeps the
   strict one, which only a click on the dashboard itself can pass. Protected actions get a new one.
3. **More than 20 places ask "was this the operator?"**, including a database trigger. So an answer or
   message from a plugin is stored as yours, with the plugin's name beside it, and none of them changes.
4. **A frame can take focus after a click or key press on the dashboard.** I tested this. The click rule
   therefore waits for a recent one to expire before it trusts the focused frame.
5. **Browsers allow about six lasting connections to one address.** So plugins can follow two conversations
   at a time.
6. **`TranscriptPanel` has no reusable reader.** Phase 5 writes a small one and leaves that panel alone.
7. **A stuck plugin stops every plugin**, even after its frame is removed. I tested this too. The desktop
   app has to end the process they share.
8. **The packaged app drops every `.d.ts` file.** `mctl plugin new` carries the types as text.
9. **The service's check of the desktop app runs only while voice is on.** Phase 3 separates the two.

## Contracts between phases

The owner defines each one. Later phases may add to it where noted, and must not change its meaning. The one
exception is phase 6, which may still fix API version 1 before it becomes final.

| Contract | Owner | Meaning |
| --- | --- | --- |
| Flag `plugins` | 1 | Off until you turn it on. Off means: every plugin route answers 404, every frame is removed, nothing is deleted |
| `readManifest`, `PLUGIN_SECTION` in `src/shared/plugin-api/v1/manifest.ts` | 1 | The only reading of `plugin.json`, used by the daemon and `mctl` |
| `SUPPORTED_PARTS`, same file | 1 | Screen kinds and background work this version can run. Phase 2 adds `page`, 4 adds background work, 5 adds `board` and `session-view` |
| Fingerprint | 1 | SHA-256 over every path and its contents, leaving out `.git` and `.DS_Store`. The only thing an approval names |
| Plugin id | 1 | 16 random hex characters, never reused. `source_key` says where it came from |
| Version status | 1 | `waiting`, `current` or `previous`, at most one of each per plugin |
| `UiPluginStore.runnable(id)` | 1 | The only answer to "approved, turned on and unchanged on disk?" |
| `UiPluginView` and the `ui_plugins` event | 1 | The list every window shows. Phase 3 adds update fields to each plugin. Phase 5 adds the chosen screens beside the list |
| Approval click for one plugin and fingerprint | 1 | 15 seconds, once. Phase 3 adds a signed ticket as a second form |
| `/api/plugins/...` | 1 | Changes come from the dashboard only. `POST /mcp/plugins` can only add |
| `PluginFrame` in `src/web/ui-plugins/` | 2 | The only way a plugin page is drawn. It reports a failure to its parent. Phase 3 adds the "Files changed" notice inside it |
| `restartPluginFrames` | 2 | Ends the process plugin frames share, never the dashboard's, and loads the wanted screens again. Desktop app only |
| Click rule in `src/shared/ui-plugin-click.ts` | 2 | Whether a real click in this visible frame is behind a request. Web links use it, and phase 4 uses it for protected actions |
| `host-calls.ts` | 2 | The table of calls a plugin can make. Phases 4 and 5 add rows |
| `data.ts`, `messages.ts` in `src/shared/plugin-api/v1/` | 2 | What a plugin sees, in our own words. Phase 5 adds conversations |
| `ui_plugin_storage` | 2 | A plugin's own settings, 1 MB, deleted with the plugin |
| `src/server/desktop-link/` | 3 | Proof that the desktop app sent something. Voice uses it too |
| `operations.ts` in `src/shared/plugin-api/v1/` | 4 | Every change a plugin can make |
| `viaPlugin: { id, name }` | 4 | The plugin behind an answer, a queued message or a conversation turn. The change itself is stored as yours. Never read from a request body |
| `ui_plugin_activity`, `ui_plugin_messages` | 4 | One row per change, which also stops repeats. Which turn a plugin's message became |
| `plugins` settings entry | 5 | The chosen board and conversation window |
| API version 1 | 6 | Final when phase 6 merges. Until then the docs call it a preview |

**Shared files.** Phases 3, 4 and 5 all edit `PluginsPanel.tsx`, `App.tsx`, `docs/security.md` or the sample
plugin, in different places. Each adds its own test and browser spec files. Whichever merges second merges
`main` first and takes the next schema version.

## Who owns each requirement

| Requirement in the plan | Phase |
| --- | --- |
| Preview switch, folder installs, approval window, turn off, remove | 1 |
| Sealed frame rules, live data, skins, shortcuts, notices, pages, the title bar, palette and links | 2 |
| Opening sessions, tasks, questions and web links; a plugin's own settings | 2 |
| Git links, identity, daily check, **Check now**, **Go back**, **Load changes**, approval with the service | 3 |
| Every row of the plan's **Acting** table, names on changes, Recent activity, limits, protected actions, background work | 4 |
| Replacing the board and conversation window, pickers, conversation reading, falling back, tours | 5 |
| `mctl plugin check` and `add` | 1, and Git links in 3 |
| `mctl plugin new` and `preview`, the author guide, your board, locking API version 1 | 6 |
| The "what's new" question | 6 only |

## Checks for every phase

- The named test files, then `npm run typecheck`, `npm run lint`, `npm run konsistent`, `npm run build` and
  `npm run smoke`. CI runs the full suites.
- A new route joins `test/route-surface-inventory.test.ts`, `test/route-surface-oracle.test.ts`,
  `test/telemetry-primary-actions.test.ts` and `docs/observability-action-manifest.md`.
- A new table or column comes with an upgrade test from a database of the version before it.
- Electron frame tests run in CI on Linux and must not skip there. Run them on a Mac too, because that is
  what ships, and put the result in the pull request.
- Every visible change has a browser spec. No `data-testid`.
- With the flag off, the dashboard and the daemon behave as they did before.
- An older Mission Control refuses a newer database, as after any schema change today. Going back means
  restoring the backup the update took. No phase promises more than that.

## Final verification

After phase 6 merges, one person who has not worked on this follows `docs/plugins.md` from start to finish:
make a board, install it from a Git link, approve it, use it for a day, update it, go back, remove it. You
use your own board for daily work. Problems become ordinary tasks, not changes to API version 1.
