# Phase 1: Install and approve

**Outcome.** With the **Plugins** preview on, you can add a plugin folder in **Settings > Plugins**, read
what it wants, and approve it with a click in the desktop app. Nothing in the plugin runs yet.

**Why first.** Everything later rests on one question: "is this exact copy approved and turned on?"
This phase builds that answer and its storage before any plugin code can load.

Read [plan.md](plan.md) and [phased-plan.md](phased-plan.md) first. Shared names are defined there.

## 1. Before you start

- Needs: the planning pull request merged. No other phase.
- Merges into `main` on its own.

## 2. Scope

**In:** the flag, `plugin.json` reading, folder installs, the copy store, two tables, the live event,
the approval click with the app's own daemon, turn off, turn on, remove, **Settings > Plugins**,
`mctl plugin check` and `mctl plugin add` for folders.

**Not in:** loading any plugin file in the dashboard (phase 2); Git links, update notices, **Go back**,
**Load changes** and approval with the background service (phase 3).

## 3. What the code showed

- `src/server/plugins/` already means Claude Code's plugins, so this code goes in `src/server/ui-plugins/`.
- `authorizeControlClick` (`src/preload/index.ts:40`) accepts only a click still being handled in the
  dashboard's own document. A click inside a frame, or a passed-on key, cannot satisfy it. Keep that.
- `askShell` (`src/server/session-control-authorization.ts`) is the daemon side. With no parent port,
  as in the background service, it refuses. This phase shows why; phase 3 fixes it.
- `mctl` sends the machine token, so the daemon treats it as an agent. It needs its own `/mcp/plugins`
  route, which can add but never approve.
- Task shaping is the closest pattern for routes, a flag-gated event and a snapshot:
  `src/server/shaping/routes.ts`, `emitShapingConfig` in `src/server/registry.ts`.

## 4. Steps

1. **Flag.** Add `plugins` to `src/shared/feature-flag-registry.ts`: preview, `optIn: true`, and a
   `sessionSetting` reason that keeps agents from turning it on. Add it to `docs/feature-flags.md`.
2. **Manifest.** `src/shared/plugin-api/v1/manifest.ts`: the schema, `PLUGIN_SECTION`, `SUPPORTED_PARTS`
   (empty in this phase) and `readManifest`. An unknown `api` or `access` is a problem. An unknown screen
   kind, unknown top-level field, skill, MCP server or hook is a note. Bundle the Agent Plugins 1.1.0
   schema and never fetch it.
3. **Files.** `src/server/ui-plugins/files.ts`: walk the folder without following links, leave out `.git`
   and `.DS_Store`, refuse anything but regular files, apply the limits, and compute the fingerprint. Copy
   into a temporary folder, check the copy's own fingerprint, then rename it to `plugins/<fingerprint>/`
   in the state home. If a damaged copy is already there, replace it.
4. **Store.** `src/server/ui-plugins/store.ts`: add, approve, turn on or off, remove, list, `runnable`.
   `runnable` checks every file when the daemon starts, and later reads again only a file whose size, time
   or inode changed.
   Adding the same folder again makes a new waiting version. Approving it moves the running version to
   `previous`. Copies that no version names are deleted.
5. **Approval.** Add `UiPluginApproval` (`requestId`, `pluginId`, `fingerprint`) beside the other click
   types in `src/shared/session-control-authorization.ts`, then the preload method, the main-process
   channel and the daemon check. The approve route compares the fingerprint with the waiting version.
6. **Routes.** `src/server/ui-plugins/routes.ts`, behind `requireFeature`: list, add, approve, turn on or
   off, remove. Changes need `isOperatorDashboardRequest`. `POST /mcp/plugins` adds only.
7. **Event.** `ui_plugins`, in the snapshot and in `src/web/useEventStream.ts`. Turning the flag off sends
   an empty list.
8. **Settings.** A **Plugins** category shown only with the flag, in `src/web/components/PluginsPanel.tsx`:
   the list, **Add plugin**, the approval window with the plan's exact words, notes, problems, and "Open the
   desktop app to approve this plugin." in a browser. With the background service, say that approving is
   not available with it yet.
9. **CLI.** `src/cli/commands/plugin.ts` with `check` and `add`. `check` calls the same functions as the
   daemon and needs no running Mission Control.
10. **Docs.** `docs/security.md` (what approval means), `docs/cli.md`, `docs/database-and-migrations.md`,
    `docs/event-stream.md`, `docs/session-settings-inventory.md`.

## 5. Data and compatibility

- `ui_plugins`: `id` (16 random hex characters, never reused), `source_key` (unique), `source_json`,
  `enabled`, times. `ui_plugin_versions`: `plugin_id`, `fingerprint`, `status` (`waiting`, `current` or
  `previous`), `manifest_json`, `files_json`, times. At most one row per plugin and status.
- Raise `CURRENT_DATABASE_SCHEMA_VERSION`.
- For a folder, `source_key` is `folder:` plus the real path. Phase 3 adds the other forms.
- Limits: 50 plugins, and the plan's 2,000 files, 5 MB a file and 25 MB in all.
- Files written: only under `plugins/` in the state home. Nothing is written to the plugin's folder.
- A plugin approved on one computer is not approved on another: these tables are not in settings backups.

## 6. Tests

- `test/ui-plugin-manifest.test.ts`: valid, unknown fields, unknown kind, unknown `api` and `access`.
- `test/ui-plugin-files.test.ts`: links, limits, a path outside the folder, a file that changes during the
  copy, the same fingerprint with and without `.git`, repair of a damaged copy.
- `test/ui-plugin-store.test.ts`: approve, a new version while one runs, wrong fingerprint, edited copy,
  removal, and an upgrade of an existing database.
- `test/ui-plugin-routes.test.ts`: every change refused for an agent, for a request without the dashboard's
  headers, and with the flag off. Approval refused without a click, with a used click and after 15 seconds.
- `test/desktop-preload-electron.test.ts`: approval needs a real click in the dashboard.
- `test/mctl-plugin.test.ts`, plus the route, telemetry, settings and event contract tests listed in the index.
- `e2e/specs/plugins-settings.spec.ts` with `e2e/fixtures/plugins/sample/`: add, read the window, approve,
  turn off, turn on, remove; the browser-only message; `expectContentClearsBorder` for the window.

Run the named files, `npm run typecheck`, `npm run lint`, `npm run konsistent`, `npm run build` and
`npm run smoke`. CI runs the full suites.

## 7. Done when

- A plugin folder can be added, approved, turned off and removed, and an agent can do none of these but add.
- With the flag off, the routes answer 404 and Settings shows nothing new.
- Changing one byte of an approved copy makes `runnable` refuse it.

## 8. What later phases use

`readManifest`, `SUPPORTED_PARTS`, `UiPluginView`, `UiPluginStore.runnable`, the `ui_plugins` event, the
approval click, `PluginsPanel.tsx` and the sample plugin. Their meanings are in the index.

## 9. Audit

- Matches the plan: approval names one fingerprint, lasts 15 seconds and works once.
- The approval window lists screens and background work as "not used by this version" until their
  phase adds them to `SUPPORTED_PARTS`. Its warning already covers background work, so a plugin approved
  now needs no second approval when a later phase starts using them.
- Nothing here loads plugin code, so this phase makes no claim about the sealed frame.
