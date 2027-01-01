# Plugins

A plugin adds screens to Mission Control. This is a preview behind the opt-in `plugins` flag, turned on
in **Settings > Feature flags**. Enable all and Alpha updates leave it off.

**This version runs a plugin's pages, boards and conversation windows.** Background pages are listed as not
used yet, and a plugin cannot send a message or change anything else in Mission Control yet. The full design is in the
[plugin system plan](plans/plugin-system/plan.md).

## Add and approve a plugin

1. Open **Settings > Plugins**, enter the plugin's folder and choose **Add plugin**. Mission Control copies
   the files and checks them. Nothing in the folder runs, and nothing is written to it.
2. Read the approval window: where the plugin came from, what it adds, and any parts this version does not
   use.
3. Choose **Approve** in the desktop app. A browser tab says "Open the desktop app to approve this plugin."

An agent can add a plugin for you with [`mctl plugin add`](cli.md#mctl-plugin). It waits in the same list. An
agent can never approve one, turn one on or remove one.

An approval names one exact copy of the files. See [Plugin approval](security.md#plugin-approval) for what that
does and does not protect you from.

| To | Do this |
| --- | --- |
| Offer a changed version | Add the same folder again. The new copy waits, and the approved one stays until you approve the new one |
| Stop a plugin | **Turn off**. Your approval is kept |
| Remove it | **Remove**. Mission Control's copies and your approval are deleted. The plugin's own folder is not touched |
| Fix "These files are not the ones you approved." | Add the same folder again. If its files are the ones you approved, that repairs the copy with no new approval |

Turning the preview off hides everything and deletes nothing.

**With the background service**, approving is not available yet, because the desktop app has no private
channel to it. Turn the service off in **Settings > Setup**, then approve the plugin.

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

A plugin's conversation window only reads in this version. A control, shortcut or link to something only the
built-in window has, such as Diff, Files, the work queue, search, rename or the message box, opens that session in
the built-in window until you close it.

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

**The skin** is there as `--mc-*` CSS values, such as `--mc-background`, `--mc-text` and `--mc-accent`, and as
`data-mc-scheme` (`light` or `dark`) on the root element. They follow a skin change with no reload.

**Keys** pressed in the page that it does not use go on to Mission Control, so its shortcuts work from inside a
plugin. Call `preventDefault()` on a key to keep it. A key pressed in a text field counts as typing.

The sample in `e2e/fixtures/plugins/sample/` has a complete page, board and conversation window.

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
- `src/web/ui-plugins/data.ts` is the only mapping from Mission Control's own records to the plugin's.
- `src/web/ui-plugins/chosen-screens.ts` decides which plugin screens stand in for the built-in ones, and why one
  cannot. `PluginScreens.tsx` draws them and the notices. The saved choice is the `plugins` settings entry, which
  only `store.ts` writes. `ui.layout` stays `board` or `console`, so an older version can still read it.
- `src/web/ui-plugins/conversation.ts` reads a followed conversation and holds the limit of two.
- `src/plugin-sdk/` is built into `dist/plugin-sdk/`. It holds the two files a page loads.
- `src/main/plugin-frames.ts` is what the desktop app adds.

`src/server/plugins/` is something else: Claude Code's own plugins.
