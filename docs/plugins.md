# Plugins

A plugin adds screens to Mission Control. This is a preview behind the opt-in `plugins` flag, turned on
in **Settings > Feature flags**. Enable all and Alpha updates leave it off.

**This version can add and approve plugins. It cannot run them yet.** Loading a plugin's pages comes in a
later release, and a plugin you approve now needs no second approval then. The full design is in the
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

`src/server/plugins/` is something else: Claude Code's own plugins.
