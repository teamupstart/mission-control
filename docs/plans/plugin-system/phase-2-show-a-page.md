# Phase 2: Show a page

**Outcome.** An approved plugin can add a page to Mission Control. The page opens from the title bar, the
command palette or a link, shows live sessions and tasks in your skin, and cannot reach the web or the
dashboard around it.

**Why now.** This is the sealed frame and the message channel that every later screen uses. A page is the
simplest thing to put in it, because it replaces nothing.

Read [plan.md](plan.md) and [phased-plan.md](phased-plan.md) first.

## 1. Before you start

- Needs: phase 1 merged.
- Phases 3, 4 and 5 all wait for this one.

## 2. Scope

**In:** serving approved files, the frame and its rules, the channel, live data, the helper script and
stylesheet, shortcuts, health checks, plugin pages, a plugin's own settings storage.

**Not in:** any change to sessions, tasks or questions (phase 4); background work (phase 4); boards,
conversation windows and conversation reading (phase 5); author tools (phase 6).

## 3. What the code showed

- The dashboard document is served with no content policy (`src/server/index.ts:1507`). Existing
  previews use `srcdoc` frames and still work under `frame-src 'self'`. The experiment confirmed it.
- `src/main/window.ts:210` handles `will-navigate` for the main frame only.
- Files must be sent with `Access-Control-Allow-Origin: null`, or module scripts do not load in a sealed frame.
- The dashboard already holds sessions, tasks, runs and questions in `MissionState`
  (`src/web/useEventStream.ts:142`). No second stream is needed.
- Keys pressed in a frame do not bubble to the dashboard's `onKey` (`src/web/App.tsx:5642`).
- The packaged app drops every `.d.ts` file (`electron-builder.yml:31`). Do not rely on one at run time.

## 4. Steps

1. **Data and messages.** `src/shared/plugin-api/v1/data.ts` and `messages.ts` as Zod schemas: the plan's
   reading table except conversations, and the message types between page and host. These are copies in
   our own words, not `Session` or `Task`.
2. **Serving.** `GET /api/plugins/:id/files/:fingerprint/*`: call `runnable`, look the path up in
   `files_json`, compare the bytes, and send the plan's content policy with `sandbox allow-scripts`.
   `GET /api/plugins/sdk/v1/*` serves the helper files. Both answer 404 with the flag off.
3. **Frame rules.** Add `frame-src 'self'` to the dashboard document. In `src/main/window.ts` add
   `will-frame-navigate`, which refuses a plugin frame going anywhere but its own files, and
   `setWebRTCIPHandlingPolicy("disable_non_proxied_udp")`.
4. **Helper files.** `src/plugin-sdk/` builds to `dist/plugin-sdk/v1/`: a script that opens the channel,
   and a stylesheet that follows the skin. Add the build script, the smoke check and the daemon path.
5. **Host.** `src/web/ui-plugins/PluginFrame.tsx` and `channel.ts`: one private `MessageChannel` per frame,
   handed over once after load. Check every message with its schema and drop the rest. Send a full copy
   first, then changes, at most four times a second.
6. **Host calls.** `src/web/ui-plugins/host-calls.ts`, one table of name, schema and handler: open a
   session, task, question or page; open a web link after a click; read, write and delete storage.
   `src/shared/ui-plugin-click.ts` holds the click rule: the first three points under "The five protected
   actions" in the plan. Web links use it now, and phase 4's preload uses the same function.
7. **Storage.** `ui_plugin_storage` and `/api/plugins/:id/storage/:key`, 1 MB per plugin, text values.
8. **Shortcuts.** The helper passes on keys that the plugin did not handle. The host sends them to the
   same dispatcher `onKey` uses. It never creates a DOM event, so none can count as a click.
9. **Health.** Show the notice after 10 seconds without a ready message, or 15 without an answer to a
   ping. Plugin frames share one process, and a stuck page keeps it busy after its frame is gone. So
   **Try again**, **Turn off** and leaving a stuck page all call `restartPluginFrames`: the desktop app
   ends that process, never the dashboard's own, and the screens still wanted load in new frames. In a
   browser tab the notice asks to close the tab and open Mission Control again.
10. **Pages.** A route for one plugin page and one for the list, the title-bar item with the plan's
    naming rule, a palette provider, and `page` in `SUPPORTED_PARTS`.
11. **Docs.** `docs/security.md` (the sealed frame and the WebRTC gap in a browser), `docs/ui.md`.

## 5. Data and compatibility

- One new table, `ui_plugin_storage` (`plugin_id`, `key`, `value`, primary key on both). Removing a plugin
  deletes its rows. Raise the schema version.
- The new title-bar item id may be saved in `compactTopbarItems`. That list holds plain text
  (`src/shared/protocol.ts:5812`), so a version without this item still reads the list.
- The frame's address contains the fingerprint, so an approved update loads fresh files by itself.

## 6. Tests

- `test/ui-plugin-files-route.test.ts`: the headers, a path not in the list, an edited file, an old
  fingerprint, a plugin that is off.
- `test/plugin-api-data.test.ts`: each mapper, and that no field outside the schema leaves the dashboard.
- `test/ui-plugin-storage.test.ts`: the 1 MB limit, separate plugins, removal.
- `test/ui-plugin-frame-electron.test.ts`: every row of the plan's **What I tested** table except the two
  that need later phases (protected clicks and background timers). For web links: no click, a click or a
  key press on the dashboard after which the frame takes focus, and a real click soon after a dashboard click.
  A stuck page, **Try again**, and that the stuck process is gone. A passed-on key cannot approve a plugin.
- `e2e/specs/plugin-page.spec.ts`: open the sample page from all three places, see a session change live,
  change the skin, use the palette shortcut from inside the frame, break the page, and turn it off while
  it is open.
- `e2e/specs/topbar-one-row.spec.ts` and `test/topbar-items.test.ts` with the new item.

Run the named files and the usual checks (index, **Checks for every phase**).

## 7. Done when

- The sample page shows live data and follows the skin in light and dark.
- Every attempt to reach the web, the dashboard or another plugin from the sample page fails.
- A page stuck in a loop leaves the dashboard usable and shows the notice, and **Try again** loads it afresh.

## 8. What later phases use

`PluginFrame`, the `host-calls.ts` table, the click rule, `restartPluginFrames`, the data schemas, the
health callback, the storage routes and the
Electron test harness.

## 9. Audit

- Phase 1's `runnable` is the only approval check here. Nothing reads the tables around it.
- The sample plugin gains only a page. Its tests use no operation from phase 4.
- The plan says a plugin that stops responding shows the built-in screen. A page has none, so it shows the
  notice alone. Phase 5 adds the built-in screens for boards and conversation windows.
