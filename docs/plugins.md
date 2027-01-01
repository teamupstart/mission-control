# Plugins

A plugin adds screens to Mission Control. This is a preview behind the opt-in `plugins` flag, turned on
in **Settings > Feature flags**. Enable all and Alpha updates leave it off.

**This version runs a plugin's pages.** Boards, conversation windows and background pages are listed as not
used yet, and so is changing anything in Mission Control. The full design is in the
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
