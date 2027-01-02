# Plugins

A plugin adds screens to Mission Control, and can act in it for you. This is a preview behind the opt-in `plugins` flag, turned on
in **Settings > Feature flags**. Enable all and Alpha updates leave it off.

**This version runs a plugin's pages, boards, conversation windows and background work.** The full design is in the
[plugin system plan](plans/plugin-system/plan.md).

## Add and approve a plugin

1. Open **Settings > Plugins**, enter the plugin's folder or a [Git link](#git-links) and choose **Add
   plugin**. Mission Control copies the files and checks them. Nothing in them runs, and nothing is written to
   the folder.
2. Read the approval window: where the plugin came from, what it adds, any parts this version does not use,
   and for a changed version which files differ from the one you approved.
3. Choose **Approve** in the desktop app. A browser tab says "Open the desktop app to approve this plugin."

An agent can add a plugin for you with [`mctl plugin add`](cli.md#mctl-plugin). It waits in the same list. An
agent can never approve one, turn one on or remove one.

An approval names one exact copy of the files. See [Plugin approval](security.md#plugin-approval) for what that
does and does not protect you from.

| To | Do this |
| --- | --- |
| Take a newer version | For a Git plugin, **Review** when it says **Update available**. For a folder, **Load changes**. See [Updates](#updates) |
| Return to the version before | **Go back**, and **Go forward** to return. You approved both, so neither asks again |
| Stop a plugin | **Turn off**. Your approval is kept |
| Remove it | **Remove**. Mission Control's copies and your approval are deleted. The plugin's own folder is not touched |
| Fix "These files are not the ones you approved." | Add the same folder or link again. If its files are the ones you approved, that repairs the copy with no new approval |

Turning the preview off hides everything and deletes nothing.

**With the background service**, approving works the same way, with voice on or off. The app proves your click
to the service with a [signed ticket](security.md#plugin-approval). An app from before this says it is too old:
update it, or turn the service off in **Settings > Setup**. This needs macOS. A daemon that you started by
itself, as `npm run dev` does, cannot take an approval.

## Git links

A link is an `https` address, with an optional ending that chooses what to read:

| Link | Reads |
| --- | --- |
| `https://github.com/acme/boards` | The whole repository, from its default branch |
| `https://github.com/acme/boards#v2` | The branch or tag `v2`. A branch wins when both exist |
| `https://github.com/acme/boards#main:plugins/board` | The folder `plugins/board` on `main` |
| `https://github.com/acme/boards#:plugins/board` | The same folder on the default branch |
| `https://github.com/acme/boards/tree/main/plugins/board` | The same, copied from GitHub's address bar |
| `https://git.example.com/acme/boards#<40-character commit>` | Exactly that commit. It never has an update |

A GitHub link needs the [GitHub CLI](https://cli.github.com) signed in, because Mission Control identifies the
repository by GitHub's own number for it. A private repository works on github.com only. SSH links, and links
with a user name or password in them, are refused. Reading one may take up to 60 seconds and download up to
100 MB, and nothing of the repository is kept but the plugin's files.

**What counts as the same plugin** is the repository and the folder inside it. On GitHub a repository that is
renamed or transferred is still the same one and keeps its updates. A new repository at its old address is
another plugin. Anywhere else, the address decides. Adding the same place from another branch changes which
branch is followed.

## Updates

A newer version never runs before you approve it. The one you approved keeps running until then.

**From Git.** Mission Control looks once a day while plugins are on, and when you choose **Check now**. When
there is a newer version the plugin says **Update available** and lists the changed files. **Review** opens the
approval window for it. A newer version replaces one that waits. A commit that changes none of the plugin's
files offers nothing, and neither does a return to the version you run or ran before it. If a check fails, the
plugin says why and keeps running.

**From a folder.** While the plugin's page or **Settings > Plugins** is open, Mission Control looks at the folder
every three seconds. When its files differ it says "Files changed." and **Load changes** copies, approves and
loads them with one click in the desktop app. A half-finished edit says what is wrong with it and cannot be
loaded yet.

**Go back** runs the version you approved before this one. Mission Control keeps one earlier version, and reads
all of its files again before it runs.

## Open a plugin's page

An approved plugin's page opens from the title bar, from the [palette](ui.md#the-palette-k) and from its own
address, `#/plugins/<plugin>/<screen>`. With one page, the title bar shows it by its own name. With more, it
shows **Plugins**, which lists them.

A page shows your live work in your skin. It runs sealed: it cannot reach the web, the dashboard or another
plugin. See [Plugin pages](security.md#plugin-pages) for what that covers, and for what an ordinary browser tab
does not close.

A page that stops answering for 15 seconds is hidden behind **stopped responding**, and the rest of Mission
Control keeps working. In the desktop app, **Try again** ends the stuck page and loads it afresh. All plugin
pages share one process, so any other plugin page on screen loads again too. A browser tab cannot end it: turn
the plugin off, or close the tab and open Mission Control in a new one. A page that was only busy comes back by
itself.

## Use a plugin's board or conversation window

An approved plugin can offer a board, a conversation window, or both. Choose them in **Settings > Display >
Theme & layout**:

- **Layout** lists plugin boards after Board and Console. Choosing Board or Console puts the built-in
  one back.
- **Conversation window** is a second choice, which appears once a plugin that is on offers one. It is the window
  a session opens in, from Console, from Board and from a plugin's board.

The two are separate, so any board works with any conversation window. Each choice is kept on this computer and
is not part of a settings backup, because it names a plugin approved here. An agent cannot change it.

The title bar, the Line and the Residents drawer stay around a plugin's board. The search box reaches it, and so
does the open session. The work stream filter does not: a plugin's board gets every session.

A control, shortcut or link to something only the built-in conversation window has, such as Diff, Files, the work
queue, search, rename or the message box, opens that session in the built-in window until you close it.

When a chosen screen cannot be drawn, the built-in one takes its place and a notice says why:

| The notice says | What happened | What it offers |
| --- | --- | --- |
| "stopped responding" | It did not load within 10 seconds, or did not answer for 15 | **Try again** in the desktop app, and **Turn off** |
| "is turned off" | You turned the plugin off while its screen was in use | **Turn on**. Your choice is kept, and is used again once the plugin is on |
| "was removed" | You removed the plugin | Nothing. Your choice went with it |
| "cannot be shown" | Its files changed on disk, or the version you approved has no such screen | **Settings > Plugins** |

To let go of a chosen screen its plugin cannot show, use **Use the built-in board** or **Use the built-in
conversation window** under **Layout** in Settings. It no longer comes back with the plugin.

A screen that stopped is also loaded again when you turn its plugin off and on, or choose it again.

A guided tour uses the built-in screens, and yours are back when it ends.

## What a plugin can change

An approved plugin can send and interrupt messages, manage tasks and answer questions, including a plan's
approval. Each counts as your own, exactly as if you had used Mission Control, and shows the plugin's name:
**Sent with Acme Board** beside the message, **Answered by Acme Board** on the answer. The name stays after the
plugin is removed. It cannot merge or approve a pull request, and it cannot approve a plugin.

**Settings > Plugins > Recent activity**, under each plugin, lists the newest 500 changes it asked for: when, what,
on what, and what came of it. It holds no message text. Removing the plugin deletes the list.

A plugin can make 60 changes a minute. Opening a page and saving its own settings are not counted or listed.

Five actions also need a click or key press inside the plugin's own visible page, and the desktop app: changing
session control, changing session settings access, launching a resident, recording a workflow decision, and
reporting an issue. See [what a plugin can do](security.md#what-a-plugin-can-do).

## Background work

A plugin with a `background` page works in the desktop app whenever Mission Control is running, also with its
window closed. It stops when you quit, turn the plugin off or turn the preview off. A browser tab runs none, and
with more than one dashboard window open, one of them does it.

If a background page stops responding, Mission Control stops the background work of every plugin, because they
share one process and nothing says which was stuck. The page you have open loads again. A plugin board or
conversation window that had already given way to the built-in one comes back with **Try again** on its notice.
**Settings > Plugins** says that background work has stopped, with its own **Try again**.

## What a plugin folder holds

`plugin.json` is an [Agent Plugins 1.1.0](https://agent-plugins.org/specification) manifest. Its schema is
bundled with Mission Control and never fetched. Everything Mission Control uses is in one section, and every
page that section names is inside the folder of the same name:

```json
{
  "$schema": "https://agent-plugins.org/schemas/1.1.0/plugin.schema.json",
  "name": "acme-board",
  "version": "1.0.0",
  "displayName": "Acme Board",
  "extensions": {
    "io.github.teamupstart.mission-control": {
      "api": 1,
      "access": "isolated",
      "screens": [
        { "id": "stats", "kind": "page", "title": "Stats", "entry": "stats.html" }
      ],
      "background": "background.html"
    }
  }
}
```

- `kind` is `board`, `session-view` or `page`. `background` is optional.
- An unknown `api` or `access` refuses the plugin.
- An unknown screen kind or field is a note, and the rest still works. Skills, MCP servers and hooks in the
  folder are listed as "Included, not used by this version".

Only regular files are accepted: links, submodules and special files are refused. `.git` and `.DS_Store` are
left out. The limits are 2,000 files, 5 MB a file and 25 MB in all, and Mission Control holds up to 50 plugins.

A plugin from Git is held to the same rules.

`mctl plugin check <folder>` runs the same checks without a running Mission Control.

## Write a page

A board and a conversation window are written the same way as a page. `view.screen.kind` says which one this is.

Until version 1 of this API is final, a name in it may still change.

A page is an ordinary HTML file with its scripts and styles in files of their own. Scripts, `<style>` blocks and
`style` attributes written into the HTML are blocked. Load two files that Mission Control provides:

```html
<link rel="stylesheet" href="/api/plugins/sdk/v1/mission-control.css">
<script src="/api/plugins/sdk/v1/mission-control.js"></script>
<script type="module" src="stats.js"></script>
```

The script must be there: a page that does not load it never says it is ready, and is shown as stopped. The
stylesheet is optional.

```js
const { missionControl } = window;
missionControl.onChange(({ sessions }) => {
  document.querySelector("#count").textContent = sessions.length;
});
```

| `missionControl` | Does |
| --- | --- |
| `data`, `ready`, `onChange(listener)` | The live data: `sessions`, `tasks`, `workflowRuns`, `questions` and `view`. `onChange` calls at once if there is data, then after each change, at most four times a second, and returns a function that stops it |
| `open({ session })`, `open({ task })`, `open({ question })` | Opens it in Mission Control, by its `id` |
| `open({ page })`, `open({ screen })` | Opens one of Mission Control's pages (`sessions`, `library`, `workflow-runs`, `scouts`, `settings`), or another page of this plugin by its `id` |
| `followConversation(sessionId, listener)` | Calls `listener` with the session's conversation now and after every change, and returns a function that stops it. See [Conversations](#conversations) |
| `loadOlder(sessionId)` | Adds the turns before the first one of a conversation this page follows |
| `openLink(url)` | Opens an `http` or `https` address in the browser. Works only just after a click or key press in the page |
| `act(change, input)` | Makes one change. See below |
| `storage.get(key)`, `storage.set(key, text)`, `storage.delete(key)` | Up to 1 MB of the plugin's own text, kept between visits and through updates, and deleted when the plugin is removed. `localStorage` and cookies do not work in a sealed page |

A `<form>` does nothing in a sealed page, and its `submit` event never comes: save on a button's click instead.

Each of these rejects with a sentence that says why when it cannot be done. `src/shared/plugin-api/v1/data.ts`
is the exact shape of the data.

`view.search` is the text in the dashboard's search box, and `view.session` is the session that is open. In a
conversation window it is the one the window is for, and each session gets a page of its own. In a board it is
null while the board is what you see. The board stays loaded, out of sight, while a session is open over it.

### Conversations

```js
const { view } = await missionControl.ready;
missionControl.followConversation(view.session, ({ state, turns, writing, older }) => { /* draw it */ });
```

- `turns` starts with the last turns, and `older` says whether there are more before them. Each turn has an `id`,
  an `author` (`you`, `agent`, `foreman`, `workflow`, `session`, `resident`, `mission-control` or `unknown`), its
  `text` in Markdown, the `tools` it used and the time `at`.
- `writing` is the turn the agent is still writing, or null.
- `state` is `loading`, `live`, `reconnecting` or `unavailable`. `reason` says why a conversation is unavailable.
  A dropped connection is made again by itself, and the turns stay.
- **All plugins together can follow two conversations at once in one window**, because each is a connection of its
  own and a browser allows about six. A third is `unavailable`, with that as its reason. Call the function you got
  back once you are done. Closing the page ends what it followed.

### Make a change

```js
button.addEventListener("click", async () => {
  try {
    await missionControl.act("send-message", { sessionId, text: "Run the tests again" });
  } catch ({ code, message }) {
    status.textContent = message;
  }
});
```

| Change | Input | Gives |
| --- | --- | --- |
| `send-message` | `sessionId`, `text`. Waits its turn when the agent is busy | |
| `interrupt-session`, `stop-session` | `sessionId` | |
| `rename-session` | `sessionId`, `name` | |
| `create-task` | `project` (a `project.path`), `instructions`, and optionally `title`, `labels`, `agent` and `start: true`. Goes to the backlog unless started | `taskId` |
| `edit-task` | `taskId`, and any of `instructions`, `title`, `labels` | `taskId` |
| `start-task` | `taskId` | `taskId` |
| `reorder-task` | `taskId`, and one of `to: "top"` or `"bottom"`, `before` or `after` another task's id | |
| `answer-question` | `questionId`, and one of: `parts`, with `{ id, choices, other? }` for every part; `text`, for a question with no parts; `approved`, with optional `text`, for the kind `approval` | |
| `dismiss-question` | `questionId` | |
| `set-session-control` * | `sessionId`, `enabled` | |
| `set-session-settings` * | `enabled` | |
| `launch-resident` * | `resident` (its id or name), and optionally `project`, `instructions` | |
| `record-decision` * | `runId`, `decision` | |
| `report-issue` * | `type`, `title`, `details` | `url` |

\* Call it from a click or key press in the page. It can take five seconds if you have just used the rest of
Mission Control. One click makes one of these changes.

A question of the kind `menu` or `notice` is answered in Mission Control: open it with `open({ question })`. A Goal
card's confirmation also still needs Mission Control's own window.

Each change goes to the handler behind Mission Control's own button and is refused for the same reasons. A refusal
rejects with that handler's sentence and a `code`:

| `code` | Means |
| --- | --- |
| `input` | The change does not exist, or its input does not fit it |
| `refused` | Mission Control said no |
| `limit` | 60 changes in the last minute |
| `not-running` | The plugin is off, removed or changed on disk |
| `replaced` | A newer version was approved. This page is the old one |
| `click` | No click or key press in this page, or it was already used |
| `desktop` | This needs the desktop app |
| `unknown` | Nobody can say whether it happened. Look before trying again |

Call `act` once for each change. When an answer is lost, Mission Control asks again for up to a minute with the same
request id, and the change is never made twice.

**A background page** has the same `missionControl`. Its `data.view.screen` is null, and it can never use a click.
It is loaded afresh when Mission Control is, so keep what it must remember in `storage`.

**The skin** is there as `--mc-*` CSS values, such as `--mc-background`, `--mc-text` and `--mc-accent`, and as
`data-mc-scheme` (`light` or `dark`) on the root element. They follow a skin change with no reload.

**Keys** pressed in the page that it does not use go on to Mission Control, so its shortcuts work from inside a
plugin. Call `preventDefault()` on a key to keep it. A key pressed in a text field counts as typing.

The sample in `e2e/fixtures/plugins/sample/` is a complete plugin: a page that sends, answers and can make any
change, a board, a conversation window, and a background page that starts every backlog task with the label
`acme-start`.

## How it is kept

- `src/shared/plugin-api/v1/manifest.ts` is the only reading of `plugin.json`.
- `src/server/ui-plugins/files.ts` copies a folder to `$MISSION_HOME/plugins/<fingerprint>/`. The
  **fingerprint** is a SHA-256 over every path, size and content hash. The copy is made beside its final place,
  read back, and only then given its name.
- `src/server/ui-plugins/store.ts` owns the [two tables](database-and-migrations.md#plugins). A version is
  `waiting`, `current` or `previous`, with at most one of each. `runnable(id)` is the only answer to "approved,
  turned on and unchanged on disk?" The daemon reads every file of each approved copy when it starts, and later
  reads again only files whose size, times or inode changed.
- A plugin is identified by where it came from, not by its name. For a folder that is its real path.
- Windows follow the [`ui_plugins` event](event-stream.md#plugins).

## How a page runs

- `src/server/ui-plugins/serve.ts` sends approved files, each with the policy that seals it. The address names
  the fingerprint, so an approved update is another address and never a mix of two copies.
- `src/web/ui-plugins/PluginFrame.tsx` is the one place that draws a plugin's frame. It reports `loading`,
  `ready` or `stopped`, and its parent draws the notice.
- `src/shared/plugin-api/v1/messages.ts` lists every message and call. `src/web/ui-plugins/host-calls.ts` holds
  one handler for each call and does not compile without one.
- `src/shared/plugin-api/v1/operations.ts` lists every change with its input and result.
  `src/server/ui-plugins/operations.ts` maps each to one existing request, and `activity.ts` beside it records it
  first, which is what makes a retry safe.
- `src/server/ui-plugins/caller.ts` marks that request, inside the daemon, with the plugin that made it.
- `src/web/ui-plugins/PluginBackground.tsx` draws the background pages in an invisible one-pixel box.
- `src/web/ui-plugins/data.ts` is the only mapping from Mission Control's own records to the plugin's.
- `src/web/ui-plugins/chosen-screens.ts` decides which plugin screens stand in for the built-in ones, and why one
  cannot. `PluginScreens.tsx` draws them and the notices. The saved choice is the `plugins` settings entry, which
  only `store.ts` writes. `ui.layout` stays `board` or `console`, so an older version can still read it.
- `src/web/ui-plugins/conversation.ts` reads a followed conversation and holds the limit of two.
- `src/plugin-sdk/` is built into `dist/plugin-sdk/`. It holds the two files a page loads.
- `src/main/plugin-frames.ts` is what the desktop app adds.

`src/server/plugins/` is something else: Claude Code's own plugins.
