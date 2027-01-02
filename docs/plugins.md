# Plugins

A plugin adds screens to Mission Control. This is a preview behind the opt-in `plugins` flag, turned on
in **Settings > Feature flags**. Enable all and Alpha updates leave it off.

**This version runs a plugin's pages.** Boards, conversation windows and background pages are listed as not
used yet, and so is changing anything in Mission Control. The full design is in the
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
| `openLink(url)` | Opens an `http` or `https` address in the browser. Works only just after a click or key press in the page |
| `storage.get(key)`, `storage.set(key, text)`, `storage.delete(key)` | Up to 1 MB of the plugin's own text, kept between visits and through updates, and deleted when the plugin is removed. `localStorage` and cookies do not work in a sealed page |

A `<form>` does nothing in a sealed page, and its `submit` event never comes: save on a button's click instead.

Each of these rejects with a sentence that says why when it cannot be done. `src/shared/plugin-api/v1/data.ts`
is the exact shape of the data.

**The skin** is there as `--mc-*` CSS values, such as `--mc-background`, `--mc-text` and `--mc-accent`, and as
`data-mc-scheme` (`light` or `dark`) on the root element. They follow a skin change with no reload.

**Keys** pressed in the page that it does not use go on to Mission Control, so its shortcuts work from inside a
plugin. Call `preventDefault()` on a key to keep it. A key pressed in a text field counts as typing.

The sample in `e2e/fixtures/plugins/sample/` is a complete page.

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
- `src/plugin-sdk/` is built into `dist/plugin-sdk/`. It holds the two files a page loads.
- `src/main/plugin-frames.ts` is what the desktop app adds.

`src/server/plugins/` is something else: Claude Code's own plugins.
