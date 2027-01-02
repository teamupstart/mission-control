`feature-flags-stream.spec.ts` exercises Phase 1's real dashboard event consumer against the
isolated production daemon. A private Vite build substitutes a preview fixture registry and
adds diagnostic outputs of App's `featureFlags`, `connected` and `hasSnapshot` values plus a
consumer of the real `useFeatureFlag` hook beneath App's provider. It does not replace the
hook, routes or SSE transport. Two open windows assert both config and the resolved answer
from a seeded snapshot, live master changes and a reconnect snapshot after missing a change,
without navigation. The probe build replaces the shipped registry and adds no product controls.
`MC_E2E_FEATURE_FLAGS_DROP=snapshot` or `live` omits that handler's state update only in the
private build; `hook` forces the hook's answer to false. Each negative control must fail.
`MC_E2E_EVIDENCE=1` captures the peer window after reconnection under
`e2e/.artifacts/feature-flags-stream/`.

# Browser end-to-end tests

`specs/sdk-terminal-handoff.spec.ts` extends the terminal boundary with
`MC_E2E_RESUME_TOOLS=1`. It executes the prepared production wrapper; the resumed fake Claude
reads its MCP configuration, starts the built MCP server, and registers command output, an
ignored image and mapped coverage. It proves the same running task and old pinned workflow,
then renders the registered evidence tray. The default handoff case delays the hook until
source eviction, restarts with discovery held, exercises Sitrep recovery, and then releases
scripted terminal observations for the daemon to adopt exactly once. Handoff, adoption and
resumed-agent MCP evidence registration run through production daemon paths with fake agents.

Some test conditions are set directly in the isolated fixture's SQLite database: a newer
catalog workflow version, a transfer's `launchAt` moved back three minutes to reach recovery,
101 unresolved transfers for pagination, and an advanced task dispatch timestamp for the
End transfer ownership-conflict case. The End transfer fixture also revokes its unused
terminal lease. The daemon evaluates recovery and resolution from those conditions; the
pagination case exercises the production snapshot, page endpoint and browser controls over
seeded records without launching 101 agents.

The missing-lease cases hold discovery after SDK handoff, remove the fixture lease, and
script the terminal inventory as absent or unavailable. Sitrep exercises the Cancel refusal,
the confirmation and the lost count. The spec reads an uncommitted file after settlement
and tests a separate Cancel when absence was proven.

The focused first-page action, paged-action and reconnect cases additionally script HTTP replies and SSE
frames in the browser to model a missed notification and a replacement snapshot. They prove
page refresh, action feedback, selection cleanup and successor selection after a missed
adoption, not daemon adoption or absence proof. The reconnect successor case scripts the
durable source-lookup reply; focused HTTP tests separately exercise that production lookup.
The handoff and safe-resolution cases above retain the production daemon boundary.

`MC_E2E_RESUME_PRIVATE_MCP=1` gives refusal tests an isolated copy of the bundle. Evidence
screenshots are written to `e2e/.artifacts/sdk-terminal-handoff/` with `MC_E2E_EVIDENCE=1`.

Playwright specs that drive the real dashboard against a real daemon. This is the only
layer in the repository where a click reaches a route, a route reaches a subprocess, and the
result comes back to the DOM through a server event.

```sh
npx playwright install chromium   # one-time, per machine
npm run build                     # required: this suite drives dist/, not src/
npm run test:e2e
```

Both prerequisites are real: without the browser the run dies with `browserType.launch:
Executable doesn't exist`, and without a build the daemon has no `dist/` to serve.

The browser download is a separate step rather than a `postinstall` hook because `npm
install` is run by everyone and this suite is not - fetching ~150MB of Chromium for a
contributor who only ever runs `npm test` is a tax on the common path. CI installs it as its
own step for the same reason, and skips it on the Node version that does not run this suite.

## Factory Droid live output (offline)

`factory-dispatch.spec.ts` uses a private test bundle to stand in for the unmet release
check and a fake Droid on the documented JSON-RPC transport. It checks that the shipped
bundle still refuses Dispatch, then reopens a live reply in another page and observes
output before a terminal failure. The approval remains in Attention. No real API key or
model turn is used. Set `MC_E2E_EVIDENCE=1` to save the live and confirmed-result captures
under `e2e/.artifacts/factory-live-activity/`.

## The development dashboard

`dist/` is the default and stays the default: it is what an installed Mission Control serves.
It is not what `make start` or `make restart` serves, and on one point the two builds
genuinely differ - React's `StrictMode` double-invokes mount effects in development only. An
effect whose cleanup disarms something therefore runs that cleanup ON MOUNT there, so a hook
that never re-arms it is broken for the component's whole life, in the build the people
developing this app use and in no other.

`e2e/fixtures/dev-dashboard.ts` boots a Vite dev server in front of a spec's isolated daemon
for the few specs that need to assert that build's behavior:

```ts
const dev = await startDevDashboard(daemon);
await page.goto(`${dev.origin}/#/fleet`);
// … and `dev.stop()` in an `afterEach`, which kills the process group.
```

It aims the dev server's `/api` and `/events` proxy at the fixture daemon by setting
`MISSION_PORT`. Without that it would proxy at port 7317 - the operator's own daemon - and
dispatch test sessions into their real fleet.

Reach for it only when the development build is the subject. `e2e/specs/file-comment-typing.spec.ts`
is the case that earned it: the file-comment composer was untypable on both surfaces in every
development build, and no spec here could see it, because a `fill()` never presses a key and
the production build has no double-invoke. Everything else belongs on `dist/`.

## Host concurrency

Playwright uses at most four workers, and Mission Control permits one E2E invocation per user on
a host at a time. This is a shared limit across linked worktrees: a second full or focused run
waits before Playwright starts any browser workers, prints the PID and checkout holding the lease,
and begins when that run exits. The kernel releases the lease automatically if its process dies.
If a probe connection fails, the owner logs the socket error and continues serving waiters.
If an unrelated process owns the derived lease port, the run refuses promptly instead of waiting.

The resolved worker count is a hard ceiling. A command that asks for more than four workers is
refused; use the ordinary default or lower it for a lighter run:

```sh
npm run test:e2e -- --workers=2
npm run test:e2e -- --workers=1
```

The CI shards remain concurrent because each job runs on its own machine. The lease coordinates
processes sharing one host; it does not serialize separate runners. CI currently uses sixty
shards with a target of four minutes or less for each complete job, including setup and build. That target is measured,
not enforced with a timeout, so a slow run retains its complete failure diagnostics.

Finish the build before starting a browser run. After acquiring the host lease, global setup
copies `dist/web` once into a private temporary directory and all ordinary fixture daemons serve
that snapshot. Vite clears its output during a rebuild; serving that mutable output allowed a
page to receive an index whose JavaScript disappeared before it loaded, surfacing as a missing
Dispatch button. The snapshot protects in-flight tests from later builds and is removed at
teardown. This is build isolation, not a retry or a longer readiness timeout.

Where a run's temp files and transform cache live, and how specs create fixture directories,
is in [Test temp directories](../docs/test-temp-dirs.md).

Useful flags:

```sh
npm run test:e2e -- --headed                        # watch it run
npm run test:e2e -- --debug                         # step through with the inspector
npm run test:e2e -- -g "conversation"               # one test, matched by title
npm run test:e2e -- e2e/specs/dispatch-and-converse.spec.ts   # one spec file
npx playwright show-trace test-results/<dir>/trace.zip
```

## Stable fixture startup

The `dashboard` fixture seeds browser preferences on the daemon's health document before it
opens the application. Booting the dashboard and immediately reloading it left the first
boot's Setup and model-catalog probes running in the daemon, multiplying subprocess startup
work across four workers. `fixture-startup.spec.ts` measures one application navigation while
checking that the ordinary dashboard preferences still apply.

**Wait for readiness before the first top bar press after a page load.** The bar is drawn before
the daemon's first snapshot, when every default-on flag still reads as on. When the snapshot turns
a fixture's flag off, a title bar control leaves and the right-aligned buttons move. A press that
starts before the move and ends after it releases over a neighbour, so the browser raises no click
and the dialog never opens. A visible **Dispatch** button is not readiness. The `dashboard` fixture
already waits. A spec that loads the page itself (a raw `page`, a second tab, or a `reload()`)
calls `waitForDashboardReady` from `fixtures/dashboard-ready.ts` before it presses. It has no
deadline of its own, only the test's, like the press behind it, so a snapshot that is late on a
loaded machine does not fail the test. `expectDashboardReady` is for asserting readiness within
the expect timeout. A spec that
serves `/events` as a single closed frame never reads as live, so it waits with
`waitForSeededFlagsBeforePress` once the bar is drawn, which also has no deadline of its own.
`fixture-startup.spec.ts` holds the first snapshot to check that neither `waitForDashboardReady`,
`waitForSeededFlagsBeforePress` nor the `dashboard` fixture moves on before it.
Under its own flag seed the fixture keeps the expect timeout on the stored flags. Under a spec's
own seed it waits on the test's budget, so a snapshot later than the expect timeout still passes.

`live-duration.spec.ts` keeps the dashboard open across the daemon restart. Before clicking
**Dispatch**, it waits for the new Pi session in the Fleet rail and checks that the fixture's
stored flags have removed Inbox and Achievements from the title bar. The row proves the
dashboard received data from the restarted daemon. The toolbar checks cover the controls
whose disappearance can move Dispatch during the click after a reload.

cmux `capabilities` and Herdr `status server --json` are native CLI health reads. Their fixture
entry points answer through a small shell launcher; recorded terminal commands and Herdr's
socket server still run through the existing Node runtime. Herdr's runtime and health reply
share generated version/protocol metadata. Production probe deadlines remain unchanged.
`test/e2e-native-terminal-probes.test.ts` drives the production adapters with JavaScript
startup deliberately refused, covering ready, stopped, denied and incompatible states.

Herdr Desktop is pinned to missing paths for every daemon. A spec opts into the fakes with
`daemonEnv: { MC_E2E_HERDR_DESKTOP: "1" }`, and adds `MC_E2E_HERDR_DESKTOP_WINDOW: "closed"` to
start with the window closed. `fake-herdr-desktop.cjs` is installed as `fake-herdr-app` (the CLI
the daemon execs) and `fake-hc` (the core, started by the fixture on `$MISSION_HOME/hc.sock`). The
core owns the window, spaces and terminals; the CLI forwards its argv to it. Every app call and
core request is appended to `herdr-desktop.jsonl` in the record directory, and both refuse a
socket outside `MISSION_HOME`. `specs/herdr-desktop-backend.spec.ts` drives it on macOS.

An SDK invocation count must be attributed to the selected conversation's checkout. A model
catalog refresh also starts an SDK subprocess in the temporary directory; it is not a session
relaunch. The auth-recovery spec deliberately refreshes that catalog while recovering.
Worktree-return setup waits for the session's first turn to settle before selecting it, and
the spent-command queue spec waits for capture before measuring admission to occupied slots.

The fake pipeline provider publishes Engineer history by atomic rename. Its read-only CLI
calls do not take the writer lock, so overwriting the live JSON file could briefly erase the
history seen by dispatch. The state-lock regression pauses a write halfway through and
checks that inspection still sees the previous complete reservation. Failed browser tests
attach their daemon log before the isolated fixture home is removed.

Fixture daemons do not wait on the disk. On Linux the runner keeps its temp root, and with it
every daemon home, fixture repository and browser profile, on the memory-backed `/dev/shm`.
On a CI runner with throttled disk writes, the database and `git` syncs of four concurrent
boots once kept a whole shard of daemons from answering `/api/health` in 30 seconds. The
`daemon` fixture also switches off the 10 GiB free-space floor right after boot, because a
memory mount or a runner short of disk would otherwise put a "Disk space is running low"
banner over the layout geometry specs measure. Specs about that warning set their own floor.
See [Test temp directories](../docs/test-temp-dirs.md#the-e2e-root-lives-in-memory-on-linux).

Copilot and Achievements are on by default, and each runs background work every spec would
otherwise share: Copilot a fake model session whose task and session every `/api/tasks` and
`/api/sessions` read would see, Achievements a tracker whose ribbons and level-up dialog can land
over what a spec clicks. Voice adds call signs, changes inbox labels and adds controls even
without a listener. Each fixture daemon starts with all three switched off,
through `MISSION_FEATURE_FLAGS_SEED` (`FIXTURE_FEATURE_FLAGS_SEED` in `fixtures/daemon.ts`,
[configuration](../docs/configuration.md#configuration)). They are stored as an operator's off
is, so the Feature flags panel lists them as switched off and Enable all asks before turning them
on. A spec about one of these features switches it on. A spec about what an untouched install gets, or about the
Feature flags panel itself, sets `test.use({ shippedFlagDefaults: true })`, which seeds nothing.
A spec about the first enable's backfill seeds its history through `startOnHistory` in
`fixtures/achievements.ts`. Guided tours in Setup is not seeded: a spec that starts a tour from
the sidebar's Help & tours links calls `pinSidebarTourLinks` in `fixtures/tours.ts`.

A timed live run's window counts from process start, so a restarted fixture daemon on a loaded
runner can spend most of a short window booting. In two failing CI jobs the timed restart took
7.5 to 9.5 seconds to listen, and a 12-second window expired before the Pi session that should
hold it open had launched; the daemon drained with nothing in flight and exited. A spec that
needs a drain while work is running opens a long window with `fixtures/daemon-uptime-step.mjs`
in `NODE_OPTIONS`, waits for the work, checks the run is still `live`, and then writes a step
in milliseconds to `step-daemon-uptime` in the daemon home to move its uptime past the deadline.

The native-probe fixture test asserts the production one-second probe request separately from
its bounded child execution budget. It verifies JavaScript refusal and status classification,
including a stalled test worker, without making host scheduling part of that contract.

## Diff loading performance

`diff-performance.spec.ts` opens a real checkout with one tracked edit and 80 new files,
checks the complete file list and first/last file contents, and verifies fresh reads on tab
re-entry. To compare builds on an otherwise idle host, build the baseline, then run
`MC_DIFF_BENCHMARK=baseline npm run test:e2e -- e2e/specs/diff-performance.spec.ts --workers=1`.
Build the changed version and repeat with `MC_DIFF_BENCHMARK=result`. Each run records seven
click-to-paint samples for the first diff and complete navigation list. Result mode requires
the median to be at most half the saved baseline. This timing gate is opt-in; ordinary CI
checks behavior without a host-dependent time limit. Logs, JSON and screenshots belong in
gitignored `e2e/.artifacts/diff-performance/`. This workload emphasizes untracked-file reads;
it is not a guarantee of the same speedup for every repository or patch size.

## Evidence

Successful-path artifacts go to gitignored `e2e/.artifacts/<topic>/` because a green Playwright
run leaves nothing behind on its own: `screenshot` and `trace` are both configured
`on-failure`, so success is exactly the case with no record. Attach the generated screenshots
and transcripts to the pull request. Never commit them, including evidence produced for or
submitted to workflow personas.

Video is off. Recording it cost 16s of every CI shard whether or not anything failed, and it
showed nothing the trace does not already replay. A failure still leaves a trace and a
screenshot; open the trace with `npx playwright show-trace`.

### Desktop quit after a timed live run

`live-duration-desktop.spec.ts` starts the production Electron shell with an isolated daemon
and a scripted Pi turn waiting for an answer. The window remains open through expiry. After
the test answers the question, it verifies the scripted reply was saved, the daemon logged
its orderly shutdown, and the Electron process exited. Run under a desktop session or
`xvfb-run` on Linux. Set `MC_E2E_EVIDENCE=1` to capture the window during drain.
The same spec verifies that an invalid duration shows a startup error and leaves the
owned daemon stopped.

### Closing a source item on backlog delete

`backlog-delete-close-source.spec.ts` exercises the `backlog-delete-close-source` flag
with fake `gh` and `acli` fixtures (no real tracker traffic and no model tokens): flag-off
immediate delete, live toggle on, local-only deletion with deduplication preserved, GitHub close
with and without a reason across the Backlog editor and Sitrep, Jira live and unlisted
transitions, partial failure and unknown-outcome recovery across reload without duplicate
writes, idempotent repeat replay, and read-only or removed sources. With `MC_E2E_EVIDENCE=1`,
screenshots land in gitignored `e2e/.artifacts/backlog-delete-close-source/`.

### Accepting a desktop update during a workflow check

`update-during-workflow.spec.ts` runs on macOS with complete disposable Electron bundles.
It dispatches a fake agent, submits a workflow with a real four-minute shell check, opens
the production Check for Updates menu action, and clicks Update Now and Restart and Install
in the real renderer. The production helper downloads and extracts the local release asset,
replaces the bundle, commits the receipt, and relaunches the app through LaunchServices.
The spec checks the new running version, the interrupted attempt's reason, and the returned
check lease. Release discovery, asset transport, and Apple trust responses are fixture ports;
this does not verify Developer ID signing or notarization.

The acceptance case also leaves a real stopped utility reparented to PID 1 before the update.
It has no check lease or ancestry under the active desktop. The spec verifies its ownership
and work association in the helper's update log, and automatic cleanup
before the new build opens.

The daemon is paused briefly across `before-quit`, then resumed, to select the shutdown race
where its signal handler has not run before Electron exits. The same scheduling barrier runs
against both versions. No shutdown, migration outcome, attempt result, or lease is seeded.

The companion reopen case holds the helper at that boundary, closes its progress dialog,
opens the installed app through LaunchServices, and verifies that the transient launch exits
without an installation error or journal change. It then resumes the same helper, observes
its newly visible native progress window through CoreGraphics, and verifies completion within
the original transaction. The dialog's displayed text is checked against its production
osascript invocation; no Accessibility or Screen Recording permission is required.
After successful installation it also verifies that the reopened progress process and its
helper have exited. Nonvisual updater tests in `test/` inject an inert or recorded display
through `realApplyOperations`; they must not open native update dialogs on the operator's
desktop. The copied Electron fixture injects that port at the helper entry point so it also
applies after LaunchServices relaunch and detached recovery.

After building, run:

```sh
MC_E2E_EVIDENCE=1 npm run test:e2e -- e2e/specs/update-during-workflow.spec.ts
```

For the pre-fix comparison, prepend
`MC_E2E_UPDATE_BASELINE_REF=588d8c17c08a2ac7258fe64a0be0c2302278aa2e` to the same command.
The fixture builds that revision's affected lifecycle files in its private app copy, without
changing the checkout. Screenshots, process/receipt measurements, and logs are retained under
gitignored `e2e/.artifacts/update-during-workflow/`, with separate `baseline` and `fixed` names.
To isolate the reopen regression, also set `MC_E2E_UPDATE_BASELINE_REOPEN=1` and select
`-g 'opening the app during'`. This restores only that revision's startup gate in the fixture;
the corrected shutdown still lets the active-check update reach the reopen boundary.

`update-blocker-progress.spec.ts` separately drives `realApplyOperations.waitForBundle` with
an identity-verified process in a disposable bundle. It observes the native dialog change from
generic waiting text to the blocker's PID, executable and owning work while the wait is active,
then verifies automatic cleanup. Its legacy case invokes `runApplyUpdate` without a migration
handoff or an existing dialog, keeping the real wait, lock and outcome with fixture install
and relaunch ports. It verifies that the same blocker-specific progress appears and closes
after the wait. Setting `MC_E2E_UPDATE_PROGRESS_MUTATION=1` removes only the transaction's
progress update call in a private helper copy; that visible-dialog assertion must fail.

With `MC_E2E_EVIDENCE=1`, that spec also captures the native dialog's pixels and requires
macOS Screen Recording permission for the application hosting the test process.
`update-recovery-guidance.spec.ts` seeds a completed fixture transaction and serves an
incompatible daemon health response to the production main entry. It observes the native
recovery dialog and can capture it with the same evidence flag and permission. This covers
rendered recovery guidance; the detached-install tests separately exercise actual recovery.

### Dispatched Ghostty names

`terminal-session-name.spec.ts` selects Ghostty and submits a dispatch through the dashboard.
The task cuts a real worktree, opens a scripted terminal, passes through the real discovery
correlator and Registry, and reaches the browser through the real SSE connection. The spec
changes the terminal's reported title, makes inventory unavailable, and restarts the
daemon before checking the retained name on the Board and fresh input to the saved UUID.
It also checks that Rename is absent and an external session sharing cwd with an unverified
pane has a disabled composer. A separate browser flow continues an SDK task in Ghostty and
sends fresh input through its newly bound launch UUID.

This spec opts into `MC_E2E_TERMINAL_BOUNDARY=1`. `terminal-boundary-build.ts` builds the
production daemon entry into a private, gitignored sibling of `dist/server/index.mjs`,
replacing only process/cwd observations and terminal I/O. The fixture preserves Ghostty's
real name rules, launch-process association and capability nulls. Its spawn records the title
it was asked for but reports a different shell title; it never creates a Session or writes
the name to the Registry, task store or SSE snapshot. All other terminal adapters are made
unavailable, and discovery reads only the fixture's process table, so this spec cannot adopt
or manipulate the operator's terminals. Other specs keep the ordinary daemon bundle.

Run it after `npm run build` with
`MC_E2E_EVIDENCE=1 npm run test:e2e -- e2e/specs/terminal-session-name.spec.ts --workers=1`.
The successful Board screenshot is `e2e/.artifacts/terminal-session-name/ghostty-dispatch.png`.
The Console screenshot beside it is `ghostty-dispatch-console.png`.

### Dispatch over a large comment index

`file-comment-dispatch-performance.spec.ts` keeps its CPU assertion opt-in because a browser
performance comparison needs an otherwise idle host. The profile drives 160 comments and 80
real session updates, then compares Chromium renderer task CPU, sequential typing time, and
image-attachment time with the comment rail closed and open. Each open-rail ratio must stay
below 1.5x the closed-rail sample. Run the functional case and profile together with:

```sh
MC_E2E_EVIDENCE=1 MC_E2E_PROFILE=1 npx playwright test \
  e2e/specs/file-comment-dispatch-performance.spec.ts --project=chromium --workers=1
```

The successful screenshot is written to
`e2e/.artifacts/file-comment-dispatch-performance/dispatch-over-comments.png`. The profiler
prints one `FILE_COMMENT_DISPATCH_PROFILE` JSON record so the exact before and after values can
be retained as workflow evidence rather than restated from memory.

### A card item switched off across two Board columns

`e2e/.artifacts/board-card-customization/` is the whole-board half of the same feature:
three frames of a fleet split across **needs you** and **idle**, at the defaults, with
Branch and Permission mode unchecked, and restored. One session settles idle and the other
is asked a question over `POST /mcp/reviews` so it sorts into a second column by tone -
which is what makes the frames evidence for "every card in every column" rather than for one
card. The `review` flag stays drawn in all three, because the attention flags are not
customizable.

Regenerate both with:

```sh
mkdir -p e2e/.artifacts/board-card-customization
set -o pipefail   # or the pipe below reports tee's success, not Playwright's
env -u NO_COLOR FORCE_COLOR=0 MC_E2E_EVIDENCE=1 npx playwright test \
  --config e2e/playwright.config.ts \
  e2e/specs/board-card-customization.spec.ts \
  --workers=1 --reporter=list \
  | tee e2e/.artifacts/board-card-customization/focused-playwright-transcript.txt
```

### The ⌘-number jump keys on Board cards and Console rail rows

`e2e/.artifacts/board-card-jump-shortcut/` carries four frames of the same two-session fleet:
the keycaps numbered `⌘1` in **needs you** and `⌘2` in **idle** (which is the "across the
columns" claim, and why this spec pays for two sessions), the console view that `⌘2` opened,
the keys after the question is answered and the two cards close up into one column - the same
two cards, their keys swapped - and the board with the **Jump shortcut** item unchecked, where
no card carries a keycap.

The third frame is the one worth reading twice: it is the only picture of the claim that the
keys belong to positions rather than to sessions.

Two further frames come from a thirteen-card fleet dispatched over `POST /api/tasks`, which is
the only fleet big enough to reach the last three slots: `05` shows all twelve keycaps in board
order - `⌘1`…`⌘9`, `⌘0`, `⌘-`, `⌘=` - with a thirteenth card plainly carrying none, and `06`
shows the console `⌘=` opened on the twelfth. Those two exist because a two-card board cannot
distinguish "`⌘=` opens the twelfth card" from "`⌘=` is not ours".

Frames `07` and `08` are the Console rail's half of the same feature: the two rows carrying
`⌘1` and `⌘2` beside their state words - the same two keys the cards printed a moment earlier
in `01`, which is the "one numbering, two layouts" claim - and the conversation `⌘2` opened
from the rail. `07` is also the only picture of the placement decision: the key sits left of
the state word, and the state words line up so the keys read as a column.

Note what that pair does and does not settle. Playwright delivers a keystroke to the renderer
over the DevTools protocol rather than through the browser's own chrome - it cannot open a
browser tab with `⌘T` either - so these prove the dashboard's handling of the three chords, not
whether a given browser's window shortcuts would have claimed them first. The latter has no
page-JavaScript answer; the decision taken on it is recorded in `src/web/lib/card-shortcuts.ts`
and stated for operators in `docs/ui.md`.

Regenerate them with:

```sh
mkdir -p e2e/.artifacts/board-card-jump-shortcut
set -o pipefail   # or the pipe below reports tee's success, not Playwright's
env -u NO_COLOR FORCE_COLOR=0 MC_E2E_EVIDENCE=1 npx playwright test \
  --config e2e/playwright.config.ts \
  e2e/specs/board-card-jump-shortcut.spec.ts \
  --workers=1 --reporter=list \
  | tee e2e/.artifacts/board-card-jump-shortcut/focused-playwright-transcript.txt
```

### The folded session rail

`e2e/.artifacts/session-rail-fold/` carries seven frames; `07` is the Board's all-sessions
drill-in folded, with the back to the board now at the left of the detail head. `01` and `02` are the same Console
session with the rail open and then folded to its strip, which is the "the conversation takes
the rail's width" claim: compare the reply box's left edge between them. `03` is a folded strip
after a session started waiting on you, with the Needs you count drawn and pulsing, and `06` is
the same strip after a second one did, the count risen to 2 and pulsing again. `04` and `05` are
the Board drill-in's column rail, open and then folded. The spec also asserts what a frame cannot
show: the fold survives a reload, `[` toggles it from the keyboard but not while you type a reply,
<kbd>↑</kbd>/<kbd>↓</kbd> still switch the open session while no rail row is drawn, Escape out of
the reader hands the keyboard to the strip, and the risen count is a fresh pill rather than the
spent one, which is what makes its pulse replay.

Regenerate them with:

```sh
mkdir -p e2e/.artifacts/session-rail-fold
set -o pipefail   # or the pipe below reports tee's success, not Playwright's
env -u NO_COLOR FORCE_COLOR=0 MC_E2E_EVIDENCE=1 npx playwright test \
  --config e2e/playwright.config.ts \
  e2e/specs/session-rail-fold.spec.ts \
  --workers=1 --reporter=list \
  | tee e2e/.artifacts/session-rail-fold/focused-playwright-transcript.txt
```

### Resizing the session rail

`e2e/.artifacts/session-rail-resize/` carries frames of the Console rail and Board drill-in rail
resized wider and narrower by mouse drag. The spec drives dragging the shared `Resize session rail`
divider in Console and Board drill-in (both column rail and all-sessions rail), checks that the
detail pane changes by the opposite pixels without clipping, verifies the dragged width persists
through reload and fold/unfold, checks keyboard adjustments without switching sessions, verifies
bounds clamping on wide and narrow viewports, and confirms double-click resets to the default split.

Regenerate them with:

```sh
mkdir -p e2e/.artifacts/session-rail-resize
set -o pipefail
env -u NO_COLOR FORCE_COLOR=0 MC_E2E_EVIDENCE=1 npx playwright test \
  --config e2e/playwright.config.ts \
  e2e/specs/session-rail-resize.spec.ts \
  --workers=1 --reporter=list \
  | tee e2e/.artifacts/session-rail-resize/focused-playwright-transcript.txt
```

### The Board card panel and its preview

`e2e/.artifacts/board-card-preview/` carries the **Settings → Display → Session display**
checklist beside its live preview card, twice: once at the shipped defaults - every item
checked except the worktree, which no card drew before that feature, and the workflow
details, which a card used to draw unconditionally - and once with Goal and Model unchecked
and the worktree switched on, so the same frame shows what each checkbox actually costs and
buys. Both sections are in frame, the board card's fifteen items and the conversation
header's two, which is why the viewport is 1860px tall.
No agent is dispatched, so nothing runs but the settings page and a daemon.

`e2e/.artifacts/conversation-band-optional/` is the other half of that feature and carries
the *pane* rather than the panel: the console detail with its `PATH`/`BRANCH` band, and the
same detail with both cells switched off, where the band is gone and the header's rule sits
directly above the tab strip. It deliberately takes no picture of the panel - see above.

The viewport is deliberately taller than the panel. An element screenshot taken across a
scroll is stitched rather than photographed, and the seam reads as a missing row in a frame
meant for pixel review.

Regenerate all three with:

```sh
mkdir -p e2e/.artifacts/board-card-preview
set -o pipefail   # or the pipe below reports tee's success, not Playwright's
env -u NO_COLOR FORCE_COLOR=0 MC_E2E_EVIDENCE=1 npx playwright test \
  --config e2e/playwright.config.ts \
  e2e/specs/board-card-preview.spec.ts \
  --workers=1 --reporter=list \
  | tee e2e/.artifacts/board-card-preview/focused-playwright-transcript.txt
```

### The pipeline phase meter on a board card

`e2e/.artifacts/board-card-phase-meter/` carries the meter on real correlated cards: a
BUILDING run and a HALTED one at a normal board column width and again at a narrow one, plus
the two popovers - DECIDE mid-run, with its skipped step struck through and its current step
named, and the halted BUILD phase carrying the halt's own sentence in its footer. The pair of
cards is the point rather than a nicety: the claim this feature makes is that a halted feature
and a working one no longer look alike from across a board, and one card cannot show that.

Two real tmux panes run a `node` symlink named `claude` inside the fake engine's own
worktrees, so the cards arrive through passive discovery and real correlation rather than
through a dispatch. No agent and no model token is involved.

Regenerate the frames and transcript with:

```sh
mkdir -p e2e/.artifacts/board-card-phase-meter
set -o pipefail   # or the pipe below reports tee's success, not Playwright's
env -u NO_COLOR FORCE_COLOR=0 MC_E2E_EVIDENCE=1 npx playwright test \
  --config e2e/playwright.config.ts \
  e2e/specs/board-card-phase-meter.spec.ts \
  --workers=1 --reporter=list \
  | tee e2e/.artifacts/board-card-phase-meter/focused-playwright-transcript.txt
```

### The workflow progress meter on a board card

`e2e/.artifacts/board-card-workflow-progress/` carries the same real No-Mistakes Review card
in its single-rung fallback and its default whole-pipeline meter, each at exact 250px and 300px
Board column widths. The narrow fallback frame is also the visual proof that its long Intent
Conformance stage name keeps a gap from the status label.

The spec runs the shipped workflow through fake agents, changes the preference through
Settings > Display > Session display, reloads the Board in both states, and asserts accessible
names for all five stage segments and all six legal round pips.

Regenerate the four frames with:

```sh
env -u NO_COLOR FORCE_COLOR=0 MC_E2E_EVIDENCE=1 npx playwright test \
  --config e2e/playwright.config.ts \
  e2e/specs/board-card-workflow-progress.spec.ts \
  --workers=1 --reporter=list
```

### The workflow details preference on a board card

`e2e/.artifacts/board-card-workflow-details/` carries one real parked run's card in both
states: the shipped default, where the card is a progress reading and nothing more, and the
same card with **Workflow details** checked, where the reviewer's objection and the
**Show full workflow** control return - plus the expanded ladder that control opens, and the
Settings panel whose preview answers the checkbox without a reload.

The four frames are the argument for the feature rather than decoration: the claim is that a
card can state how far a review has got without repeating somebody else's reasoning on every
tile in a column, and one frame cannot show that. The reviewer is a Persona carrying
`E2E_FAIL_VERDICT`, so the objection is real, deterministic, and costs no model tokens.

Regenerate the frames with:

```sh
mkdir -p e2e/.artifacts/board-card-workflow-details
set -o pipefail   # or the pipe below reports tee's success, not Playwright's
env -u NO_COLOR FORCE_COLOR=0 MC_E2E_EVIDENCE=1 npx playwright test \
  --config e2e/playwright.config.ts \
  e2e/specs/board-card-workflow-details.spec.ts \
  --workers=1 --reporter=list \
  | tee e2e/.artifacts/board-card-workflow-details/focused-playwright-transcript.txt
```

### Native workflow image evidence

`e2e/.artifacts/workflow-image-evidence/` records the dashboard intake and audit surfaces for
one real built-daemon workflow run. The spec attaches a screenshot in the initial binding
preview, supplies its caption and repository scope, and proves the fake Claude and Codex
provider boundaries received and decoded the same bytes named by the manifest. It then shows
the retained thumbnail and audit metadata, submits a replacement image on an unchanged
repository snapshot, restages retained evidence for the next review, and converts another
body to a pruned fixture while preserving its digest and metadata.

Both fake providers reject a metadata-only image request. Their accepted-boundary records are
written inside the isolated Playwright state directory and compare MIME, byte count, and
sha256 digest against the exact native image input before returning a verdict.

Regenerate the optional dashboard frames with:

```sh
env -u NO_COLOR FORCE_COLOR=0 MC_E2E_EVIDENCE=1 npx playwright test \
  --config e2e/playwright.config.ts \
  e2e/specs/workflow-image-evidence.spec.ts \
  --workers=1 --reporter=list
```

### Dispatch restart recovery

`e2e/.artifacts/dispatch-restart-recovery/restart-recovery-backlog.png` shows a dispatch
interrupted before provisioning back in the Backlog, with the restart explanation and enabled
launch control visible together. The same run deliberately persists stale branch and base SHA
metadata to prove those descriptive fields do not hide an otherwise resource-free dispatch.
`git-preflight-recovery-backlog.png` drives the live half of the same boundary by making the
fixture repository's `origin` unreachable, then shows the exact fetch error and enabled launch
control on the restored Backlog card, without a `next up` marker, before the test repairs
`origin` and retries successfully.
The real command output belongs at
`e2e/.artifacts/dispatch-restart-recovery/focused-playwright-transcript.txt`.

Regenerate both with:

```sh
mkdir -p e2e/.artifacts/dispatch-restart-recovery
set -o pipefail   # or the pipe below reports tee's success, not Playwright's
env -u NO_COLOR FORCE_COLOR=0 MC_E2E_EVIDENCE=1 npx playwright test \
  --config e2e/playwright.config.ts \
  e2e/specs/dispatch-restart-recovery.spec.ts \
  --workers=1 --reporter=list \
  | tee e2e/.artifacts/dispatch-restart-recovery/focused-playwright-transcript.txt
```

### Backlog repository-trust notices

`e2e/.artifacts/backlog-trust-alert/board-surface.png`, `sitrep-surface.png`, and
`drawer-surface.png` provide one focused frame for each backlog surface. They show the derived
trust copy and inline **Manage trust** action in the existing visual notification positions;
the Board keeps manual launch, and the drawer keeps its fixed-height three-row presentation.
`board-inline-wide.png` shows all four enabled tasks with their dependency marks, while
`board-inline-narrow.png` proves the notice wraps inside a compact card.

The focused spec also proves the derived notices are not live regions, exercises the Sitrep
notification line, routes the drawer remedy to the existing Trust matrix, grants the
repository there, and observes every notice disappear on the ordinary Foreman config refresh.

Regenerate the frames with:

```sh
env -u NO_COLOR FORCE_COLOR=0 MC_E2E_EVIDENCE=1 npx playwright test \
  --config e2e/playwright.config.ts \
  e2e/specs/backlog-trust-alert.spec.ts \
  --workers=1 --reporter=list
```

### Native worktree dispatch and reuse

`e2e/.artifacts/native-worktree-dispatch/` carries the task card before cleanup and after a
released slot is reused. The spec dispatches a multi-repo task through the dashboard, proves the
daemon persisted one native lease per repository, keeps a concurrent task on a distinct slot,
cancels through the visible task action, and proves a later dispatch reuses only the returned
directories with fresh lease IDs.

Regenerate the frames and transcript with:

```sh
mkdir -p e2e/.artifacts/native-worktree-dispatch
set -o pipefail   # or the pipe below reports tee's success, not Playwright's
env -u NO_COLOR FORCE_COLOR=0 MC_E2E_EVIDENCE=1 npx playwright test \
  --config e2e/playwright.config.ts \
  e2e/specs/native-worktree-dispatch.spec.ts \
  --workers=1 --reporter=list \
  | tee e2e/.artifacts/native-worktree-dispatch/focused-playwright-transcript.txt
```

### Automatic worktree cleanup

`e2e/.artifacts/automatic-worktree-cleanup/` carries four frames of Settings > Worktrees >
Automatic cleanup against the isolated daemon:

- `00-retention-question.png`: choosing Dry run while it is unanswered asks whether Dry run and
  Off also pause task worktree retention, and saves nothing until it is answered;
- `01-dry-run.png`: a Dry run that would reclaim a clean orphaned checkout, a check residue, a
  finished check's worktree Git still registers, a dead registration and an empty pool folder. It skips an orphan holding a file no commit has,
  marked **needs you**, and a folder changed in the last ten minutes;
- `02-on.png`: the same sweep in On, with four items in the holding area, the registered check
  worktree moved there with Git, and the orphan with uncommitted work untouched;
- `03-restored.png`: after **Restore** put the orphaned checkout back whole.

The spec builds real leftovers in real Git repositories and needs no agent. Each automatic
removal re-reads process occupancy before, during and after its move, so a sweep takes tens of
seconds. Regenerate with:

```sh
mkdir -p e2e/.artifacts/automatic-worktree-cleanup
set -o pipefail
env -u NO_COLOR FORCE_COLOR=0 MC_E2E_EVIDENCE=1 npx playwright test \
  --config e2e/playwright.config.ts \
  e2e/specs/automatic-worktree-cleanup.spec.ts \
  --workers=1 --reporter=list \
  | tee e2e/.artifacts/automatic-worktree-cleanup/focused-playwright-transcript.txt
```

### Task worktree retention

`e2e/.artifacts/task-worktree-retention/` carries the two frames of the 30-day rule: a checkout
whose unpushed local commit postponed cleanup, still showing **Clean up**, and the same task
after an untouched window expired, with the cleanup control gone and its native slot back in
the pool. The spec dispatches through a real native worktree, kills the agent without an
outcome, makes a real git commit in the tree, and moves the retention ledger's own timestamps
backwards while the daemon is stopped - a fixture technique, since the duration has no
production setting and retention has no off switch.

Regenerate the frames and transcript with:

```sh
mkdir -p e2e/.artifacts/task-worktree-retention
set -o pipefail   # or the pipe below reports tee's success, not Playwright's
env -u NO_COLOR FORCE_COLOR=0 MC_E2E_EVIDENCE=1 npx playwright test \
  --config e2e/playwright.config.ts \
  e2e/specs/task-worktree-retention.spec.ts \
  --workers=1 --reporter=list \
  | tee e2e/.artifacts/task-worktree-retention/focused-playwright-transcript.txt
```

### Scout prompt context reader

`e2e/.artifacts/scout-prompt-context/` holds the five frames from the finished-scout flow:
the live card title, then the archived reader at desktop and 420px under dark and light OS
preferences. Mission Control is intentionally dark-only, so the light-preference frames prove
the existing tokenized surface remains stable. The reader frames show the same concise title,
the prompt search result, the ordered Original request and Follow-up ledger, and the report
remaining usable beside that metadata.

Regenerate them with:

```sh
env -u NO_COLOR FORCE_COLOR=0 MC_E2E_EVIDENCE=1 npx playwright test \
  --config e2e/playwright.config.ts \
  e2e/specs/scout-archive.spec.ts \
  -g 'ordered human prompt context' \
  --workers=1 --reporter=list
```

### Scout bounded prompt ledger

`e2e/.artifacts/scout-prompt-cap/` holds two frames of a three-prompt trail whose original
request runs thirty lines: the ledger open, bounded to one scrolled box with the report in
view beside it, and the ledger collapsed to its heading with the report at the top of the
pane. Together they are the whole claim - neither a long request nor a long trail sets the
height of this section, and a reader who already knows what they asked can fold it away.

Regenerate them with:

```sh
env -u NO_COLOR FORCE_COLOR=0 MC_E2E_EVIDENCE=1 npx playwright test \
  --config e2e/playwright.config.ts \
  e2e/specs/scout-archive.spec.ts \
  -g 'bounded to one scrollable ledger' \
  --workers=1 --reporter=list
```

### Scout rename

`e2e/.artifacts/scout-rename/inline-scout-rename.png` shows the selected archive's reader
heading replaced by the same focused, explicit-save inline editor sessions use. The spec
rebounds the shared rename action first, so the frame and interaction also prove Scouts is
reading the operator's configured binding rather than owning a second shortcut.

Regenerate it with:

```sh
env -u NO_COLOR FORCE_COLOR=0 MC_E2E_EVIDENCE=1 npx playwright test \
  --config e2e/playwright.config.ts \
  e2e/specs/scout-archive.spec.ts \
  -g 'renames inline' \
  --workers=1 --reporter=list
```

### Closing a scout without a report

`e2e/.artifacts/scout-close-warning/confirm-close-without-report.png` captures the first
**Complete & close** refusal after a scout omits its report. The dialog keeps the daemon's
exact report path and submission-tool guidance, presents it as an amber warning, and replaces
the ordinary primary action with the explicit red **Close without report** confirmation. The
same run proves the first click changes nothing and the second closes the task without
inventing an archive.

Regenerate it with:

```sh
env -u NO_COLOR FORCE_COLOR=0 MC_E2E_EVIDENCE=1 npx playwright test \
  --config e2e/playwright.config.ts \
  e2e/specs/scout-archive.spec.ts \
  -g 'warns first' \
  --workers=1 --reporter=list
```

### Full workflow graph canvas

`e2e/.artifacts/workflow-graph/workflow-graph-full-canvas.png` is captured
by the Library regression after it opens the built-in No-Mistakes Review workflow, switches to
Graph, and proves the React Flow viewport fills the builder canvas. The fixed 1682 by 1100
viewport makes the repaired working surface reviewer-visible at the scale where the defect was
reported.

Regenerate it with:

```sh
env -u NO_COLOR FORCE_COLOR=0 MC_E2E_EVIDENCE=1 npx playwright test \
  --config e2e/playwright.config.ts \
  e2e/specs/library.spec.ts \
  -g 'built-in workflow graph fills' \
  --workers=1 --reporter=list
```

### An HTML report opening rendered

`e2e/.artifacts/file-default-view/html-report-opens-rendered.png` is captured the moment a
session's `docs/reports/<slug>/report.html` is selected in the Files tab, with no click on the
view toggle in between: the page is rendered in the preview pane and **Preview** carries the
pressed state. The focused keyboard cases capture `preview-page-down.png`,
`preview-page-up.png`, `preview-keyboard-focus.png`, and `preview-keyboard-exit.png` alongside
it. The [UI keyboard shortcut reference](../docs/ui.md#keyboard-shortcuts) is the sole owner of
the behavior those captures exercise. The first frame is the payoff shot for the `html-report`
skill - the logged path resolves to the
report as a page, not to its markup in an editor - and the same run proves the report's own
`<script>` did not run inside the sandbox.

Regenerate them with:

```sh
env -u NO_COLOR FORCE_COLOR=0 MC_E2E_EVIDENCE=1 npx playwright test \
  --config e2e/playwright.config.ts \
  e2e/specs/file-default-view.spec.ts \
  -g 'opens rendered|u and d paginate|Preview focus returns' \
  --reporter=list
```

### Sibling links in the HTML preview

`e2e/.artifacts/preview-sibling-links/preview-sibling-link.png` is captured after
the sibling-link regression clicks `<a href="b.html">` inside the sandboxed preview of
`docs/a.html`: the sibling document is rendered in the preview pane and the file list's
selection has followed it. Before the fix this exact click left a white pane - the srcdoc
iframe navigated against the dashboard's own URL and the SPA fallback answered with a
shell the sandbox could not load.

Regenerate it with:

```sh
env -u NO_COLOR FORCE_COLOR=0 MC_E2E_EVIDENCE=1 npx playwright test \
  --config e2e/playwright.config.ts \
  e2e/specs/preview-sibling-links.spec.ts \
  -g 'opens that file in the preview' \
  --reporter=list
```

### A paused ensemble review, against a failed one

`e2e/.artifacts/ensemble-review-pause/` holds the pair that settles a question no class-name
assertion can: whether a person can tell a review that is WAITING for them from one that is over.

- `blocked-amber-pipeline.png` - a review whose infrastructure budget is spent. Amber, naming how
  many infrastructure errors it took, with the evaluator's own count untouched at `attempt 1 of 2`.
  The run is non-terminal and both candidate snapshots are still on disk.
- `failed-red-pipeline.png` - the same review on a run the operator then CANCELLED, which is the
  only thing that ends a parked one. Red, no detail, no door, run over.
- `*-page.png` - each of those in situ, because a step that reads correctly cropped can still be
  lost on the real page.

The pair is the point. These two states differ only in a colour and a line of text, and getting
them confused means an operator abandons a run whose candidates are intact and waiting - so
`toHaveClass(/is-blocked/)` describes the tree, not the thing at stake. Both frames are taken
after that test's own assertions pass, so the picture and the measurement cannot drift apart.

Regenerate them with:

```sh
env -u NO_COLOR FORCE_COLOR=0 MC_E2E_EVIDENCE=1 npx playwright test \
  --config e2e/playwright.config.ts \
  e2e/specs/ensemble-review-restart.spec.ts \
  --workers=1 --reporter=list
```

### Resolving a stuck GitHub Inspector finding

`e2e/.artifacts/inspector-resolve-findings/` holds three frames from the run that asserts an
operator can close a finding no review round is left to close - the case that held
`mergeBlock: findings` on a pull request permanently and forced a merge by hand.

- `inspector-findings-stuck.png` - the ledger row carrying `2 findings`, with the **Resolve**
  control offered in its own column.
- `inspector-findings-resolved.png` - after the click: `clean`, `2 fixed`, the control retired
  because there is nothing left to resolve, and the count strip having followed.
- `inspector-findings-narrow-fold.png` - the same row at 420px, where `.sc-table` clips rather
  than scrolls. A new column is exactly the change that silently drops a cell off that edge, so
  the run measures the button's right edge against the table's box and photographs the result.

The pair matters because the two states differ only in words and a missing control, which is
what a reader of this panel actually navigates by; and the fold frame matters because a clipped
cell still reports `visible` to an assertion.

Regenerate them with:

```sh
env -u NO_COLOR FORCE_COLOR=0 MC_E2E_EVIDENCE=1 npx playwright test \
  --config e2e/playwright.config.ts \
  e2e/specs/inspector-resolve-findings.spec.ts \
  --workers=1 --reporter=list
```

### One review with optional Foreman context

`e2e/.artifacts/foreman-note-retires-on-your-answer/`
holds frames from the run that asserts an ask remains one decision when Foreman also has a
recommendation. The driver form and MCP review each start with Foreman closed, open a bounded
context sidecar, and mark the existing option Foreman named without selecting it or offering
**Approve & send**. The after frames prove submitting through the original form retires the
disclosure and sidecar without a second dismiss action. The directory README records the
regeneration command.

### Persona import, provenance and upstream drift

`e2e/.artifacts/persona-import-provenance/` holds
three frames from the run that asserts a Markdown role imported by path records where it came
from, badges the row when that file changes, and adopts the change as a new revision. The
provenance line, the amber `upstream changed` tag and the shelf card's version of the same tag
are all things a route assertion can prove changed but only a capture shows a reader.

Attach the generated frames to the pull request; they are never committed.

### The shipped Code Design Reviewer

`e2e/.artifacts/code-design-reviewer/` holds one frame from the run that asserts the sixth
shipped review role. `01-builtin-code-design-reviewer.png` is the role open from the rail's
`Built-in` group, read-only, with its guidance rendered in Preview so the two anti-overreach
rules that keep it out of a repair-loop argument are readable rather than merely present.

Regenerate it with:

```sh
env -u NO_COLOR FORCE_COLOR=0 MC_E2E_EVIDENCE=1 npx playwright test \
  --config e2e/playwright.config.ts \
  e2e/specs/code-design-reviewer.spec.ts \
  --workers=1 --reporter=list
```

Attach the generated frame to the pull request; it is never committed.

### The shipped Slop Filter

`e2e/.artifacts/slop-filter/builtin-slop-filter.png` shows the seventh shipped review role open
from the Persona rail, read-only, with its six review categories and evidence boundary rendered in
Preview. Regenerate it with:

```sh
env -u NO_COLOR FORCE_COLOR=0 MC_E2E_EVIDENCE=1 npx playwright test \
  --config e2e/playwright.config.ts \
  e2e/specs/slop-filter.spec.ts \
  --workers=1 --reporter=list
```

Attach the generated frame to the pull request; it is never committed.

### The shipped No-Mistakes Review's stage layout

`e2e/.artifacts/no-mistakes-review-stages/` holds two frames of the built-in's current stage
order: `stage-3-code-review.png` is the parallel code-review wave, and
`stage-4-before-pull-request.png` is the evidence, documentation and Slop Filter wave immediately
ahead of the verified Pull Request action.

Stage 3 is the frame an assertion can only approximate. A stage that gained a third member is
still five stages and still passes every membership check while drawing a card that overflows
its strip, and whether three reviewers read as one wave is a layout fact. The spec asserts the
containment; the frame is what shows a reader the result.

This spec is also the one place that owns stage membership. A version that appends a stage or a
member updates it here, and nowhere else.

Regenerate them with:

```sh
env -u NO_COLOR FORCE_COLOR=0 MC_E2E_EVIDENCE=1 npx playwright test \
  --config e2e/playwright.config.ts \
  e2e/specs/no-mistakes-review-stages.spec.ts \
  --workers=1 --reporter=list
```

Attach the generated frames to the pull request; they are never committed.

### The Persona detail screen on the Rail direction

`e2e/.artifacts/persona-rail/` holds five frames from the run that asserts the rebuilt Persona
screen. `01-rail-groups.png` is the rail split into Built-in and Yours with counts;
`02-overflow-menu.png` is the `⋯` menu open, which is where the four verbs that used to sit
beside Save now live; `03-provider-chip-open.png` is the provider chip's popover holding the
control the five-field metadata block used to hold; `04-provider-overridden.png` is the chip row
after the override, where the `source` readout has stopped saying `app defaults`; and
`05-builtin-promotes-duplicate.png` is a built-in promoting **Duplicate to edit** with no Save
on the header at all.

The quiet-versus-solid chip treatment is the whole point of that row and is the one thing an
assertion can only approximate - it is a weight and a colour, and a reader has to see it.

Regenerate them with:

```sh
env -u NO_COLOR FORCE_COLOR=0 MC_E2E_EVIDENCE=1 npx playwright test \
  --config e2e/playwright.config.ts \
  e2e/specs/persona-rail.spec.ts \
  --workers=1 --reporter=list
```

Attach the generated frames to the pull request; they are never committed.

### The Action detail screen on the Rail direction

`e2e/.artifacts/action-rail/` holds eight frames from the run that asserts the rebuilt Action
screen. `01-rail-groups.png` is the rail split into Built-in and Yours, each row sub-labelled
with its contract rather than with a description that restates the title;
`02-contract-line.png` is the chip pair with the sentence they form written beneath them;
`03-completion-chip-open.png` is the completion chip's popover holding the `select` that used
to sit fourth in a row of four fields; `04-completion-changed.png` is the same screen after the
condition changed, saved and reloaded, with the contract line following it;
`05-unprovable-completion.png` is a completion this build cannot prove, kept and marked amber
with its reason beside it - the state that was previously a disabled option inside a closed
dropdown; `06-overflow-menu.png` is the `⋯` menu holding Duplicate and Archive;
`07-builtin-promotes-duplicate.png` is a built-in promoting **Duplicate to edit**, with neither
a Save nor a menu, because both would be empty gestures; and `08-capabilities-in-flight.png` is
that same unprovable action with the capabilities response held open, drawing no mark at all -
the frame `05` is the answer to.

The marked chip and the contract line are the two things an assertion can only approximate:
one is a colour and a weight, and the other is a sentence a person has to read to judge. `05`
and `08` are the pair to read together: the difference between them is one HTTP response, and
nothing else.

Regenerate them with:

```sh
env -u NO_COLOR FORCE_COLOR=0 MC_E2E_EVIDENCE=1 npx playwright test \
  --config e2e/playwright.config.ts \
  e2e/specs/action-rail.spec.ts \
  --workers=1 --reporter=list
```

### Library asset usage

`e2e/.artifacts/library-asset-usage/` holds the three states added to Persona and Action
details. `01-populated.png` shows a built-in Persona naming the draft and published
No-Mistakes Review graphs; `02-empty.png` shows the explicit answer for an unused Persona;
and `03-live.png` shows an Action while one exact workflow run is gating on it. The live test
then cancels that run and proves the mark retires through SSE without reloading the page.

Regenerate them with:

```sh
env -u NO_COLOR FORCE_COLOR=0 MC_E2E_EVIDENCE=1 npx playwright test \
  --config e2e/playwright.config.ts \
  e2e/specs/library-asset-usage.spec.ts \
  --workers=1 --reporter=list
```

Attach the generated frames to the pull request; they are never committed.

### Per-harness dispatch defaults propagating

`e2e/.artifacts/harness-defaults-propagate/`
holds two captures from the run that asserts a saved per-harness model takes effect without a
restart. `harnesses-card-saved.png` is the Claude Code card after the edit, with its own
sentence naming the flag the next launch carries (`--model claude-sonnet-5`).
`dispatch-modal-names-new-default.png` is the dispatch form reading `Default - Sonnet 5` -
the label that used to keep advertising a retired model until the modal was reopened.

Regenerate them with:

```sh
env -u NO_COLOR FORCE_COLOR=0 MC_E2E_EVIDENCE=1 npx playwright test \
  --config e2e/playwright.config.ts \
  e2e/specs/harness-defaults-propagate.spec.ts \
  --workers=1 --reporter=list
```

### Foreman PR follow-through

`e2e/.artifacts/foreman-pr-follow-through/`
contains PNG and reviewer-renderable HTML captures of the asserted built-dashboard Foreman
settings, plus the focused browser and behavior transcripts. The visual shows that automatic
No-Mistakes review is absent, Straight to PR is bounded by Workflow ownership, and CI
follow-through is a separate control whose visible copy requires an existing PR.

The directory README records the exact regeneration commands.

### Foreman dependency-planner recovery

`e2e/.artifacts/foreman-planner-health/degraded-planner.png` captures the top-bar Foreman
popover after a leased worker reports the dependency planner degraded. The frame shows the
effective Codex provider/model, the three-failure count, the bounded provider error, the next
automatic retry, and the operator's **Retry planner now** path. The spec uses a synthetic
health report and spends no model tokens.

Regenerate it with:

```sh
env -u NO_COLOR FORCE_COLOR=0 MC_E2E_EVIDENCE=1 npx playwright test \
  --config e2e/playwright.config.ts \
  e2e/specs/foreman-planner-health.spec.ts \
  --workers=1 --reporter=list
```

### An effort that applies on the next turn

`e2e/.artifacts/effort-next-turn/` holds three frames and the transcript of the run that
produced them. The frames settle the one thing an accessible name cannot: whether a person
reading a card can tell "this is your level" from "this will be your level".

- `effort-pending-mid-turn.png` - the chip while a Codex turn is running, reading
  `medium → high` with the **next turn** tag and a dashed outline, taken after the run has
  already watched three metadata refreshes go by without it reverting.
- `effort-pending-menu.png` - the same chip's menu open, where the sentence the chip has no
  room for is written out and the two options carry different sub-labels: one is set for
  the next turn, the other is what this turn is running.
- `effort-settled-next-turn.png` - the chip after the next turn actually started, back to a
  plain `high` with no tag and a solid outline.

All three matter together. The difference between the first and the last is a dashed border,
a struck-through level and the two words `next turn`, and getting them confused means an
operator believes a level took effect on work that ran without it.

`effort-next-turn/focused-playwright-transcript.txt` is that run's own output. Under
`MC_E2E_EVIDENCE` the spec narrates each milestone as its assertion lands - the live level
read off the rollout, the turn going busy, the choice, how many times the active turn
refreshed the card's metadata without the pending state moving, and the settle after the
next turn. A bare pass line proves the spec ran and says nothing about what it watched; these
lines are emitted by the run itself, so the transcript is a record of the flow rather than a
summary written afterwards.

Regenerate the frames and the transcript with:

```sh
mkdir -p e2e/.artifacts/effort-next-turn
set -o pipefail   # or the pipe below reports tee's success, not Playwright's
env -u NO_COLOR FORCE_COLOR=0 MC_E2E_EVIDENCE=1 npx playwright test \
  --config e2e/playwright.config.ts \
  e2e/specs/effort-next-turn.spec.ts \
  --workers=1 --reporter=list \
  | tee e2e/.artifacts/effort-next-turn/focused-playwright-transcript.txt
```

Attach the generated frames and transcript to the pull request; they are never committed.

### Accepted SDK stop

The focused Complete case keeps its fake SDK subprocess alive for four seconds after stop is
accepted. It verifies the Complete modal closes within 1.5 seconds, the retained session card
reads `stopping` with its Complete action unavailable, and the card later reaches `exited`.

The successful command output belongs at
`e2e/.artifacts/dispatch-and-converse/complete-stopping-transcript.txt`.
`e2e/.artifacts/dispatch-and-converse/complete-stopping-state.png` is the visual
capture from that same run and shows the session card while the SDK event stream is draining.

Regenerate both with:

```sh
env -u NO_COLOR FORCE_COLOR=0 MC_E2E_EVIDENCE=1 npx playwright test \
  --config e2e/playwright.config.ts \
  e2e/specs/dispatch-and-converse.spec.ts \
  -g 'Complete closes promptly while an accepted SDK stop drains' \
  --reporter=list
```

Actual output from the captured run:

```text
Running 1 test using 1 worker

OBSERVED Complete closed while the accepted SDK stop was still draining
CAPTURED e2e/.artifacts/dispatch-and-converse/complete-stopping-state.png
  ✓  1 [chromium] › e2e/specs/dispatch-and-converse.spec.ts:143:1 › Complete closes promptly while an accepted SDK stop drains (8.0s)

  1 passed (8.8s)
```

### Accepted workflow submission

The focused bind-and-submit case holds evidence compaction open for five seconds, observes the
`202 Accepted` response with a durable `capturing` run, follows the browser to that exact run,
and verifies the visible run header says `Capturing evidence` before compaction finishes.

The successful command output belongs at
`e2e/.artifacts/workflow-submit-accepted/workflow-submit-accepted-transcript.txt`.
`e2e/.artifacts/workflow-submit-accepted/workflow-submit-accepted.png` is the visual
capture from that same run and shows the selected run detail page in the capturing state.

Regenerate both with:

```sh
env -u NO_COLOR FORCE_COLOR=0 MC_E2E_EVIDENCE=1 npx playwright test \
  --config e2e/playwright.config.ts \
  e2e/specs/workflow-submit-accepted.spec.ts \
  --reporter=list
```

Actual output from the captured run:

```text
Running 1 test using 1 worker

OBSERVED bind-and-submit returned 202 with a durable capturing run
OBSERVED the accepted run detail page says "Capturing evidence"
CAPTURED e2e/.artifacts/workflow-submit-accepted/workflow-submit-accepted.png
  ✓  1 [chromium] › e2e/specs/workflow-submit-accepted.spec.ts:45:1 › Bind and submit opens the durable capturing run before compaction finishes (2.8s)

  1 passed (3.5s)
```

### Continue in terminal carries the permission mode

`e2e/.artifacts/resume-mode-carry/` holds the paired
red and green transcripts for `specs/continue-in-terminal-mode.spec.ts`, the two frames of
the asserted browser state (the card's mode chip beside the open "resume this conversation
in" chooser, per harness), and the real CLIs' own `--help` output for the flags the resume
argv re-asserts. The red transcript is the same spec run against a build with the fix
stashed, and its received strings are the reported bug verbatim: a spawned resume command
that ends at the conversation id, mode gone.

That spec is the reason the fixture set includes a fake `cmux` (`CMUX_BIN`, written by
`fake-agents.ts`): tmux availability is a question about a pair - its sessions open
detached and need an emulator to raise them, and CI has neither - while cmux's workspaces
draw their own window, resolve through an env override, and launch with a single
`new-workspace` call whose `--command` argument IS the command line a click asked a
terminal to run. The directory README records the regeneration commands.

### Board workflow shortcut

`e2e/.artifacts/board-workflow-shortcut/` contains
two full-Board captures from the same passing browser regression. `01-expanded.png` is taken
after the selected card receives its first <kbd>e</kbd>: the full workflow ladder is visible,
the control reads **Collapse workflow**, and the Board remains in overview mode. `02-collapsed.png`
is taken after the second <kbd>e</kbd>: the active-rung preview and **Show full workflow** return,
with session detail still closed. The same regression then clicks that compact preview and proves
it opens the exact durable run rather than session detail or an unselected Runs list.

Regenerate both frames with:

```sh
env -u NO_COLOR FORCE_COLOR=0 MC_E2E_EVIDENCE=1 npx playwright test \
  --config e2e/playwright.config.ts \
  e2e/specs/workflow-session-action-run.spec.ts \
  -g 'Board workflow controls expand in place and open the exact run' \
  --reporter=list
```

### Reviewer verdicts lists reviewers only

`e2e/.artifacts/workflow-run-reviewer-verdicts/workflow-run-reviewer-verdicts.png` is
the run page of a completed two-reviewer run, captured by the regression that arrives at it from
the session card's own `⌁ Approved` chip. Both reviewers are named with the verdict they gave, and
clicking the second reviewer's settled pipeline tile selects that reviewer in the worklist and
shows its full verdict. The three structural attempts every graph produces, the Session, the
all-pass join, and the End, remain absent: before the fix each rendered as a card reading
`… completed · attempt 1` under a heading
that promises a verdict. What those nodes did is still on the pipeline strip above, and the
stage's own join packet is still under the list.

Regenerate it with:

```sh
env -u NO_COLOR FORCE_COLOR=0 MC_E2E_EVIDENCE=1 npx playwright test \
  --config e2e/playwright.config.ts \
  e2e/specs/workflow-run-reviewer-verdicts.spec.ts \
  --reporter=list
```

### Run-scoped critical Persona feedback

The `workflow-persona-directive.png` evidence capture shows the drawer opened from a Persona
row's actions menu. The locked run and Persona scope, future-round
persistence, critical priority, byte limit, and editable instruction are all visible in the
built dashboard. The same browser regression saves the instruction, proves it changes only
that Persona in rounds 2 and 3, and checks the directive snapshots stored on both attempts.

Regenerate it with:

```sh
env -u NO_COLOR FORCE_COLOR=0 MC_E2E_EVIDENCE=1 npx playwright test \
  --config e2e/playwright.config.ts \
  e2e/specs/workflow-run-disable.spec.ts \
  -g 'critical feedback follows' \
  --workers=1 --reporter=list
```

### Ship it replacement workflow

The focused browser case opens the session's Ship it choice, verifies the visible
`Run No-Mistakes Review` control, observes its `POST` to the session workflow route, waits
for the matching durable run, opens that exact run in the dashboard, and verifies the run
reader names `No-Mistakes Review`.

The successful command output belongs at
`e2e/.artifacts/dispatch-and-converse/ship-it-review-transcript.txt`. Two runtime
captures from that same command make both visible states reviewable:

- `e2e/.artifacts/dispatch-and-converse/ship-it-review-control.png` shows the Ship it
  panel with `Run No-Mistakes Review` next to the direct shipping path.
- `e2e/.artifacts/dispatch-and-converse/ship-it-review-run.png` shows the run created by
  that click, selected in the Runs monitor with its workflow name, version, state, stages,
  evidence, model-call ledger, and timeline.

Regenerate the two PNGs with (the transcript above is this command's stdout, captured
separately - see the Line section below for the redirection that does it):

```sh
env -u NO_COLOR FORCE_COLOR=0 MC_E2E_EVIDENCE=1 npx playwright test \
  --config e2e/playwright.config.ts \
  e2e/specs/dispatch-and-converse.spec.ts \
  -g 'Ship it starts No-Mistakes Review through the workflow route' \
  --reporter=list
```

Actual output from the captured run:

```text
Running 1 test using 1 worker

OBSERVED Ship it panel exposes "Run No-Mistakes Review" beside the direct shipping path
CAPTURED e2e/.artifacts/dispatch-and-converse/ship-it-review-control.png
OBSERVED POST /api/sessions/:id/workflow-review with a requestId
OBSERVED Runs monitor selected the created No-Mistakes Review v8 run
CAPTURED e2e/.artifacts/dispatch-and-converse/ship-it-review-run.png
  ✓  1 [chromium] › e2e/specs/dispatch-and-converse.spec.ts:157:1 › Ship it starts No-Mistakes Review through the workflow route (3.7s)

  1 passed (4.2s)
```

### The run

Focused run of `specs/dispatch-and-converse.spec.ts`, verbatim:

```
$ npx playwright test --config e2e/playwright.config.ts e2e/specs/dispatch-and-converse.spec.ts --reporter=list

Running 3 tests using 3 workers

  ✓  2 [chromium] › e2e/specs/dispatch-and-converse.spec.ts:142:1 › the dispatched agent was launched headless, without the daemon's terminal identity (2.9s)
  ✓  1 [chromium] › e2e/specs/dispatch-and-converse.spec.ts:61:1 › dispatching an agent puts a live session on the fleet (3.2s)
  ✓  3 [chromium] › e2e/specs/dispatch-and-converse.spec.ts:84:1 › typing into the conversation gets a reply back from the agent (6.5s)

  3 passed (7.4s)
```

Reproduce it with that command, or `npm run test:e2e` for the whole suite. Both need a
successful `npm run build` first.

### The conversation

`e2e/.artifacts/dispatch-and-converse/conversation.png` is a capture from a green run: a
dispatched session's expanded conversation carrying the seeded dispatch turn plus the three
messages the spec types and the three mocked replies that came back, with the `Agent SDK`
runtime badge and the `Claude e2e Mock` model line the driver reported.

Regenerate it with:

```sh
MC_E2E_EVIDENCE=1 npm run test:e2e
```

It is behind that flag rather than captured on every run because the card carries a relative
timestamp and a fresh worktree uuid, so an unconditional capture would rewrite a binary on
every run for no added signal.

### Multiline text boxes grow with the draft

`e2e/.artifacts/multiline-textarea/` contains three captures showing five explicit input
lines in every multiline surface covered by the regression: the dispatch brief, the
Console reply composer, and the compact terminal-style composer. The browser assertions
also prove a sixth line uses an internal scrollbar instead of growing the surrounding pane
without a bound.

Regenerate them with:

```sh
env -u NO_COLOR FORCE_COLOR=0 MC_E2E_EVIDENCE=1 npx playwright test \
  --config e2e/playwright.config.ts \
  e2e/specs/multiline-textarea.spec.ts \
  --workers=1 --reporter=list
```

### The agent's own question

`e2e/.artifacts/driver-question-in-conversation/`
carries the two frames `specs/driver-question-in-conversation.spec.ts` takes between its own
assertions: the `AskUserQuestion` form an Agent SDK session raises, and the gold entry the
answer leaves in that session's conversation.

That spec is the reason `fake-claude.mjs` sends a `can_use_tool` control request UP the wire
on one sentinel prompt. Every other `control_request` on that pipe is the SDK asking the CLI
something; this is the CLI asking its human, and without it no browser spec can reach the
driver-request surface at all - `/select-option` and `/submit-options` refuse unless a real
request is pending, because the id they echo is held by the driver.

```sh
MC_E2E_EVIDENCE=1 npx playwright test --config e2e/playwright.config.ts \
  e2e/specs/driver-question-in-conversation.spec.ts --reporter=list
```

### Queued turn delivery

`e2e/.artifacts/queued-turn-delivery/` carries the
frames `specs/queued-turn-delivery.spec.ts` takes between its own assertions, behind the same
`MC_E2E_EVIDENCE` flag: a message queued against a working driver, and that same message
delivered as an ordinary turn and answered once the session goes idle. The second frame is the
one the fix bought - before it, the row stayed queued for the life of the session.

That spec runs on **both** embedded harnesses, and it is the reason `fake-codex.mjs` exists:
the outbox is supposed to be indifferent to which agent it is delivering to, and a pair of runs
is what makes that checkable rather than argued. Codex's fake speaks `codex app-server`
JSON-RPC over stdio and writes the rollout JSONL the conversation renders from, which is the
same two-wire shape `fake-claude.mjs` has - a control protocol the driver binds to, and a
transcript file on disk the dashboard reads separately.

```sh
MC_E2E_EVIDENCE=1 npx playwright test --config e2e/playwright.config.ts \
  e2e/specs/queued-turn-delivery.spec.ts --reporter=list
```

### The Line

`e2e/.artifacts/line-strip/` carries three artifacts, and they
answer different questions. Two of them the spec writes itself under `MC_E2E_EVIDENCE`; the
third is the run's stdout, which nothing writes to disk on its own - the command below
redirects it, and that redirection is not optional.

The two frames are the ones only a picture answers: `line-live.png` is the strip after a
task is filed, with the Backlog stage naming what autopilot would take next, and
`line-attention.png` is the same strip after that task is parked - amber border, glyph,
name, count and sentence, with the wire feeding it lit to match. "Amber when it needs the
operator" is checkable in the DOM as a class name and readable as a strip only here.

`e2e/.artifacts/line-strip/transcript.txt` is the run's own verbatim
stdout, and it exists because `2 passed` is a verdict rather than evidence: it says some
assertions held, not that the strip rendered six stages, took an SSE update with no reload,
went amber, and navigated on click. Each `OBSERVED` line is printed only after the assertion
it describes has already succeeded, so the transcript cannot narrate a step that did not
happen. The spec only *prints* those lines - it writes no transcript file, so capturing one
is the caller's job.

Regenerate all three with:

```sh
set -o pipefail   # or the pipe below reports tee's success, not Playwright's
env -u NO_COLOR FORCE_COLOR=0 MC_E2E_EVIDENCE=1 npx playwright test \
  --config e2e/playwright.config.ts \
  e2e/specs/line-strip.spec.ts \
  --workers=1 --reporter=list \
  | tee e2e/.artifacts/line-strip/transcript.txt
```

Three parts of that are load-bearing. `MC_E2E_EVIDENCE` is what turns the screenshots and the
`OBSERVED` lines on at all. `--workers=1` keeps the two tests' output from interleaving,
which is what makes the pull-request transcript readable and stable between runs. And the `tee`
is the only thing that produces `transcript.txt` - without it you regenerate two files out of
three and the third silently keeps describing an older run.

Actual output from the captured run:

```text
Running 2 tests using 1 worker

OBSERVED the strip rendered 6 stages in pipeline order: Intake -> Backlog -> Working -> Review -> Decide -> Shipped
OBSERVED a filed backlog task reached the strip over SSE, no reload: Backlog 0 -> 1, "next up: Fix pane focus stealing"
CAPTURED e2e/.artifacts/line-strip/line-live.png
OBSERVED parking that task turned Backlog amber (tone-attention), and it is the only amber stage
CAPTURED e2e/.artifacts/line-strip/line-attention.png
OBSERVED clicking the Shipped stage opened the Shipped drawer in place, without leaving #/fleet
OBSERVED the drawer's "Ship log →" escalation navigated to #/shipped
OBSERVED the strip is fleet-only: it did not follow the navigation off the fleet page
  ✓  1 [chromium] › e2e/specs/line-strip.spec.ts:85:1 › the Line renders every stage, tracks the fleet live, and its stages reach their targets (1.4s)
OBSERVED the strip renders once, outside <header class="topbar">, so the topbar and fleet body keep separate height budgets
  ✓  2 [chromium] › e2e/specs/line-strip.spec.ts:168:1 › the strip sits outside the topbar, preserving separate height budgets (992ms)

  2 passed (2.9s)
```

The click at the end of that walk is the one line in this transcript that used to read
`navigated to #/runs?status=completed`. Shipped is a drawer now: it pointed at the completed
workflow runs while nothing in the app rendered the adoption ledger its count is folded from,
which was wrong in both directions - a session ships without ever starting a run, and a
finished run ships nothing. What the transcript still evidences through it is the same claim
it always did: a stage press reaches its target, and the strip does not follow you off the
fleet when something finally navigates.

### The Line's drawers

`e2e/.artifacts/line-drawers/` carries seventeen frames and the
run's own stdout, written by `specs/line-drawers.spec.ts` under the same `MC_E2E_EVIDENCE`
flag. The frames answer what only a picture can: `review-open.png` is a live run's ladder with
the session card **below it at full size**, `board-pushed-down.png` and `board-returned.png`
are the same board with the drawer open and closed (the spec asserts the card's box is
identical in both; the pictures are what make that legible), and `intake-capped.png` is five
missions in a panel showing three.

`review-blocked.png` is the one the Review row was rebuilt for: a run whose session was
removed, named by the title its binding captured rather than by a conversation GUID, reading
`Blocked · session gone` under a red leading edge, with `Dismiss` beside `Open run`. The live
run under it carries no remedy and prints its cause at the **same indent** - the spec asserts
that alignment in pixels, and the picture is what makes it legible.
`review-grouped.png`, `review-pair-not-a-pile.png` and `review-group-expanded.png` are the
fold: two runs stopped for one reason stay two rows, three become one bar, and the caret
produces all three back.

`decide-cancel.png` is a live ensemble in the Decide drawer with its dossier action still
leading and **Cancel run…** beside it. The same browser case opens the confirmation, backs out
once, then confirms and proves the action reaches the daemon, tears down the fake member Tasks,
and removes the terminal run from the drawer over SSE without a reload.

`shipped-adopted.png` and `shipped-open.png` are the fourth drawer, which used to be a
navigation. The first is the real path - a dispatched session, the `gh pr create` hook, and
the row that lands in the adoption ledger - with **the strip's Shipped count and the drawer's
header showing the same number**, which they do because both are the same rolling seven days
over the same column. The second is a cross-repo week with a title, a branch fallback, and all
three merge states, each spelled as a **mark and a word**; `shipped-filtered.png` is the same
week with one chip pressed. That a hue is never the only carrier of merge state is checkable
in the DOM as text, and legible as a row only here.

`backlog-drawer.png`, `backlog-bands.png` and `backlog-drawer-empty.png` are the queue: the
stage press landing on a drawer rather than on the Sitrep, the three bands with their marks
and the controls each band does and does not carry, and what an emptied queue says. The two
that only a picture can settle are `backlog-planner.png` and `backlog-autopilot-on.png`.
The first is the planner open over the queue - **Foreman's own recorded reason, quoted and
attributed, above the computed facts** - and it is the frame that shows the panel hanging
*below the drawer's bottom edge*, which is the whole point of placing it `fixed`: the body it
is anchored inside is capped at three rows and scrolls, and the drawer clips. The spec
asserts that geometry in pixels; this is what makes it legible. The second is the footer with
the autopilot armed, reading `Autopilot on · 0/3 agents · nothing launches until Foreman is
live` beside the switch that wrote it.

Regenerate all eighteen with:

```sh
set -o pipefail   # or the pipe below reports tee's success, not Playwright's
env -u NO_COLOR FORCE_COLOR=0 MC_E2E_EVIDENCE=1 npx playwright test \
  --config e2e/playwright.config.ts \
  e2e/specs/line-drawers.spec.ts \
  --workers=1 --reporter=list \
  | tee e2e/.artifacts/line-drawers/transcript.txt
```

`--workers=1` keeps the twenty-two tests' output from interleaving, and the `tee` is the only
thing that produces `transcript.txt` - without it you regenerate seventeen files out of
eighteen.

### The topbar's one row

`e2e/.artifacts/topbar-one-row/` carries two frames of the
same bar, same fleet, same 1360px viewport, separated only by the commit: 113px on two rows,
and 69px on one. `specs/topbar-one-row.spec.ts` asserts the row count in the DOM as a height,
which is the honest check and is completely illegible as a title bar - these are what make it
readable, and what answer the question the after frame raises on its own ("the search is a
glyph, so what did that buy?").

The capture sits deliberately ABOVE the assertion it illustrates, so the same command run
against the previous commit produces the two-row frame instead of stopping at a red assertion
with nothing to look at. The directory README records both commands, including the pre-fix
round trip.

```sh
env -u NO_COLOR FORCE_COLOR=0 MC_E2E_EVIDENCE=1 npx playwright test \
  --config e2e/playwright.config.ts \
  e2e/specs/topbar-one-row.spec.ts \
  -g 'one row at the width' \
  --workers=1 --reporter=list
```

### The console detail's tab row, carrying the toolbar

`e2e/.artifacts/console-tabs-toolbar/` carries two frames from
`specs/console-tabs-toolbar.spec.ts`, behind the same `MC_E2E_EVIDENCE` flag. The change is a
band that stopped existing and two controls that moved into a row which already had room, so
what a picture answers is whether the row still reads as a tab strip.

`01-console-detail-tab-toolbar.png` is the console detail at the default 1280px window: three
bands - head, `PATH`/`BRANCH`, tab strip - with **Session control**, **Conversation view**, **Terminal** and
**Claude Code** at the far end of the tabs, Foreman past them, and the transcript starting
directly under the row. The worktree band that used to sit between them is gone, and the path
appears exactly once, in the row above.

`03-narrow-one-row.png` is the give-way ladder at a 1160px window, and it is the frame the
ladder exists for: one line, every tab still carrying its own word, the three toolbar controls
drawn as glyphs that still answer to a screen reader. That it is one row is checkable in the
DOM as a height; that it still reads as a toolbar is legible only here.

Regenerate both with:

```sh
env -u NO_COLOR FORCE_COLOR=0 MC_E2E_EVIDENCE=1 npx playwright test \
  --config e2e/playwright.config.ts \
  e2e/specs/console-tabs-toolbar.spec.ts \
  --workers=1 --reporter=list
```

Attach the generated frames to the pull request; they are never committed.

### The everything-palette

`e2e/.artifacts/palette/` carries three frames and the run's own
stdout, written by `specs/palette.spec.ts` under the same `MC_E2E_EVIDENCE` flag.

The frames answer what only a picture can. `palette-empty.png` is the palette before a letter
is typed - the **Do** group and nothing else, which is the claim that an unprompted palette
does not dump fifty settings rows at you. `palette-search.png` is one query reaching all three
groups at once, each row wearing its kind chip and its state line; "grouped as Jump to / Do /
Settings, each row carrying a kind chip" is checkable in the DOM as a role and a class, and
legible as a palette only here. `palette-kind-filter.png` is the same query after one
<kbd>Tab</kbd>: narrowed to a single kind, with the active filter named beside the caret.

`e2e/.artifacts/palette/transcript.txt` is the run's verbatim stdout, and
it exists because `7 passed` is a verdict rather than evidence: it says some assertions held,
not that ⌘K opened on five different pages, that a live run carried its status into the row,
or that a setting row landed on its control rather than the top of its panel.

Regenerate all four with:

```sh
set -o pipefail   # or the pipe below reports tee's success, not Playwright's
env -u NO_COLOR FORCE_COLOR=0 MC_E2E_EVIDENCE=1 npx playwright test \
  --config e2e/playwright.config.ts \
  e2e/specs/palette.spec.ts \
  --workers=1 --reporter=list \
  | tee e2e/.artifacts/palette/transcript.txt
```

`--workers=1` keeps the seven tests' output from interleaving, and the `tee` is the only thing
that produces `transcript.txt`.

### The conversation rendering picker, at its own size

`e2e/.artifacts/settings-conversation-picker/` holds the before/after pair for the
Conversation section of **Settings → Display**. `02-after.png` is captured by
`specs/settings-conversation-picker.spec.ts` on a run whose measurements passed.

The bug it closes: `ViewGlyph` drew an inline `<svg>` carrying a viewBox and neither `width`
nor `height`. That is not a small icon - a replaced element with an intrinsic ratio and no
intrinsic size takes 100% of the line and scales its height by the ratio, so each glyph drew
at the width of its row. Its rects also set no `fill`, so they painted SVG-default black
instead of the row's `currentColor` tint.

The sizes it laid out at are recorded in the spec's header comment, which is the one place
this repository states them: they are a browser's answer, and the spec is what asked. Note
that the two rows did not match each other - a glyph took the flex line minus its label, so
the longer word left a smaller picture.

The spec measures rather than matches, because used height is exactly what a markup
assertion cannot produce - `test/settings-sidebar-render.test.ts` pins the attributes across
every settings category, and this pins what the attributes were for. Reintroducing the bug
in the fixed component, by dropping the sizing from its 44x32 thumbnail, fails it with
`Received: {"height": 634, "width": 872}` against the expected `44x32`. That figure is the
reintroduction's, not the original's - a different drawing at a different ratio - and it is
quoted here only because it is this spec's literal failure output.

```sh
env -u NO_COLOR FORCE_COLOR=0 MC_E2E_EVIDENCE=1 npx playwright test \
  --config e2e/playwright.config.ts \
  e2e/specs/settings-conversation-picker.spec.ts \
  -g 'sized thumbnails' \
  --workers=1 --reporter=list
```

`01-before.png` is the same section on the pre-fix build, and no spec regenerates it: a
passing suite cannot photograph a bug it has removed. Reproduce it by reverting
`src/web/components/ConversationViewPanel.tsx`, `src/web/styles.css` and
`src/web/lib/conversation-view.ts` to the commit before the fix, rebuilding, and pointing a
capture at `[data-anchor="display/conversation-view"]`. It is kept because the fix is a
visual one, and a reviewer comparing a 749px row against a 61px row learns in one look what
two numbers in a passing assertion do not show.

`00-before-after.png` is the two stacked into one frame with their measurements, composed by
`compare.html` in the same directory - the file to attach when one image has to carry the
review. Rebuild it by serving the repository root and screenshotting that page; it reads the
two PNGs beside it, so it is only as fresh as they are.

### A Jira task source in Settings

`e2e/.artifacts/jira-task-source/` carries three frames
from `specs/settings-task-sources-jira.spec.ts`, behind the same `MC_E2E_EVIDENCE` flag. The
spec can prove a field exists, holds a value and survives a reload; it selects the UpstartClaw
query method and proves that choice survives alongside the per-source backlog-autopilot default.
The frames are what show that the Jira group tiles into the card's existing rhythm,
and that the sentence naming a missing credential lands somewhere a person will read it.

That last one is the frame two fixes were made for, and neither is visible in a DOM
assertion alone: the action note moved **below** the buttons that produce it (the card is
taller than the pane, so an answer printed at the top arrived off screen above the question),
and it now carries the **error** tone rather than the dim hint tone it shared with
"Forgotten - the next sweep will file these items again".

The spec reaches a real preflight for the empty-filter case, because that answer is returned
before any binary or socket is touched and is therefore identical on every machine. The
credential sentences are fulfilled through `page.route`: what the panel owes an operator is
that it renders the daemon's answer verbatim, and reaching a real Jira for that would put a
token and a VPN in the suite's path.

```sh
env -u NO_COLOR FORCE_COLOR=0 MC_E2E_EVIDENCE=1 npx playwright test \
  --config e2e/playwright.config.ts \
  e2e/specs/settings-task-sources-jira.spec.ts \
  --workers=1 --reporter=list
```

### Where the GitHub Inspector's brief lives

`e2e/.artifacts/inspector-brief-location/` carries
three frames from `specs/inspector-brief-location.spec.ts`, which asserts that the GitHub Inspector
panel names both places a repo may keep its brief - `personas/INSPECTOR.md` first, a root
`INSPECTOR.md` as the fallback - and that neither filename is split across lines.

`inspector-settings-lede.png` is the sentence at reading scale and
`inspector-settings-panel.png` places it where an operator meets it, above the switch that
turns the GitHub Inspector on. The third frame is the one that makes the other two mean anything.
`inspector-settings-lede-before-word-break-all.png` is the same clip with the
`word-break: break-all` that settings blurbs used to style inline code with, which breaks
between any two characters and rendered the path as `personas/INSPE` + `CTOR.md` - a filename
chopped mid-word in the one sentence whose job is telling you which file to create.

Unlike the topbar's pair, both states come from ONE run against the current commit: the spec
puts the old declaration back on the chips as an inline style, shoots, and removes it again.
A screenshot of correct text is a weak artifact on its own - a reviewer cannot tell it from
the state before the change - and a defect frame that only a reverted build can produce is one
no command regenerates. The assertions still describe what shipped, because the inline style
is gone before they are read.

```sh
env -u NO_COLOR FORCE_COLOR=0 MC_E2E_EVIDENCE=1 npx playwright test \
  --config e2e/playwright.config.ts \
  e2e/specs/inspector-brief-location.spec.ts \
  --workers=1 --reporter=list
```

### The run record, offered rather than stacked

`e2e/.artifacts/workflow-run-record-tabs/` carries four frames from
`specs/workflow-run-record-tabs.spec.ts`, and they exist because the change is a MEASUREMENT.
Below the round scrubber the four sections of one real No-Mistakes run came to 7,997px - 8.9
screens at a 900px viewport - to carry three sentences of verdict. Assertions can say the tab is
selected and the row is one row; only a picture shows that four 560px delivery cards are now
four lines, and that nine human decision bodies close down to nine.

`01-deliveries-blocking.png` is the load-bearing one: a run whose worklist is clean and whose
packets are not, opening on Deliveries with no click, the refused packet's sentence, its durable
error and its recovery buttons already on screen. An amber badge alone would leave every one of
those a click away, which is why the container resolves an initial pane at all.
`02-intent-collapsed.png` and `03-intent-decision-open.png` are the decision rows closed and one
of them open - closed being the state that matters, since the claim is that the prose costs a
reader nothing until they ask for it. `04-clean-run.png` is the ordinary run, which is most of
them: two tabs, no amber, and no `Deliveries 0` for a run that sent nothing.

Regenerate the frames with:

```sh
env -u NO_COLOR FORCE_COLOR=0 MC_E2E_EVIDENCE=1 npx playwright test \
  --config e2e/playwright.config.ts \
  e2e/specs/workflow-run-record-tabs.spec.ts \
  --workers=1 --reporter=list
```

Attach the generated frames to the pull request; they are never committed.

### The run header, decluttered

`e2e/.artifacts/workflow-run-audit/` carries three frames
from `specs/workflow-run-audit.spec.ts`, and they exist because the change is a SUBTRACTION.
`toHaveCount(0)` proves `Copy run id`, `Export run`, `Export version` and `Open version` are
unreachable; only a picture shows what the action row reads like without them, and that the `v1`
badge which absorbed `Open version` still looks like the badge it always was.

`01-header.png` is the row itself. `02-collapsed.png` and `03-opened.png` are the
`Audit and bug reports` disclosure the three of them moved into, closed and open - closed being
the state that matters, since the whole claim is that this material costs a reader nothing until
they ask for it.

The directory README records the regeneration command.

### The run header's one next move

`e2e/.artifacts/workflow-run-next-move/` carries two frames
frames from `specs/workflow-blocked-resubmit.spec.ts`, and they answer the report that started
this work: a screenshot of a blocked run offering nine controls with the reason inside a tooltip.

`01-waiting-one-primary.png` is a run with a move - one filled primary, `Copy feedback` after it,
`Cancel run` behind the divider - where five same-weight controls used to sit. `02-blocked-says-why.png`
is the same header once its session disappeared: no primary at all, and the reason as a sentence
in the identity block whose bolded first clause is the fact and whose second half names the move
that IS available. That a refusal produces prose rather than a disabled button is checkable in the
DOM as a count and a text node, and legible as a header only here.

Attach the generated frames to the pull request; they are never committed.

### A finished run, run again

`e2e/.artifacts/workflow-run-again/` carries two frames
from `specs/workflow-run-again.spec.ts`, and they exist because the state they show used to have
nothing in it: every control left on a `completed`, `cancelled` or `failed` run copied, downloaded
or navigated, so a finished review was a dead end.

`01-finished-header.png` is that header with its one primary, and with `Cancel run` correctly
absent - there is nothing left to stop, which is precisely what made the row inert.
`02-confirm.png` is the confirm it raises: one click, no typed phrase, and a body that names the
session, the workflow version and the model spend.

Attach the generated frames to the pull request; they are never committed.

### The bind chip, back after a finished run

`e2e/.artifacts/workflow-bind-chip-returns/` carries three frames from
`specs/workflow-bind-chip-returns.spec.ts`. They exist because the fix is a control *appearing*,
and the state it appears in used to be a dead end: a session whose review had completed hid the
`＋ workflow` chip forever, so the outcome chip stood there with no next move beside it.

`console-detail-approved-and-bind-chip.png` is the headline - a console detail header reading
`⌁ Approved` and `＋ workflow` side by side, the history and the next move at once.
`bind-dialog-from-finished-run.png` and
`console-detail-bind-dialog.png` are where each chip leads: the bind dialog pinned to that
session, with the bound version chosen and `Submit bound version` enabled - the resubmit the
daemon accepts while the original binding is still active.

Regenerate them with:

```sh
env -u NO_COLOR FORCE_COLOR=0 MC_E2E_EVIDENCE=1 npx playwright test \
  --config e2e/playwright.config.ts \
  e2e/specs/workflow-bind-chip-returns.spec.ts \
  --workers=1 --reporter=list
```

Attach the generated frames to the pull request; they are never committed.

### Delete, on the backlog editor's danger side

`e2e/.artifacts/backlog-task-delete/` carries four frames from
`specs/backlog-task-delete.spec.ts`. `01-editor-footer.png` is the one the change exists for:
the editor's footer reading `Delete  Save  Revert` on the left and `Cancel  Dispatch now` on
the right. That Delete is *present* is a DOM assertion; that it reads as the same control the
Sitrep row offers, wearing the same `btn btn-danger-ghost` every destructive action in this
app wears, is a question only a picture answers.

`02-card-gone.png` is the Board column after the delete, one card and a count of 1.
`03-refusal-stays-open.png` is the daemon's own refusal wording under the fields with the
form still up, which is the half that would rot silently. `04-dispatch-footer-has-none.png`
is the new-task footer, whose whole content is an absence.

The capture helper grows the viewport to 1280x1100 and puts it straight back: the dialog is
taller than the 720px default and its body is what scrolls, so an element screenshot at the
default size crops away the exact footer these frames exist to show.

Regenerate them with:

```sh
env -u NO_COLOR FORCE_COLOR=0 MC_E2E_EVIDENCE=1 npx playwright test \
  --config e2e/playwright.config.ts \
  e2e/specs/backlog-task-delete.spec.ts \
  --workers=1 --reporter=list
```

Attach the generated frames to the pull request; they are never committed.

### Dispatching a parked backlog task

`e2e/.artifacts/dispatch-backlog-autopilot/` carries the two visible states from
`specs/dispatch-backlog-autopilot.spec.ts`. `01-dispatch-toggle-off.png` shows **Backlog
details** with **Allow backlog autopilot** off and its parked-task consequence in plain text.
`02-parked-backlog-card.png` shows the task after **Add to backlog**, with its off switch and
`autopilot will skip this` consequence visible on the Board. The same run reopens the card and
proves the editor reads the disabled state back.

Regenerate them with:

```sh
env -u NO_COLOR FORCE_COLOR=0 MC_E2E_EVIDENCE=1 npx playwright test \
  --config e2e/playwright.config.ts \
  e2e/specs/dispatch-backlog-autopilot.spec.ts \
  --workers=1 --reporter=list
```

Attach the generated frames to the pull request; they are never committed.

### The retro offer appearing, and being taken

`e2e/.artifacts/retro-offer/` carries seven frames and the run's own stdout from
`specs/retro-offer.spec.ts`, behind the same `MC_E2E_EVIDENCE` flag. The change is a control
that **appears**, so the pair either side of that is the point: `01-no-offer-yet.png` is a
fresh session's action row, and `02-offer-on-the-card.png` is the same row once a human has
corrected the session and its review has come back clean - `Run retro` between Reset and
Complete, with the GitHub Inspector's `⌕ ✓` beside the pull request chip that earned it.

`03-delivered-into-the-conversation.png` is what one click does: the flash reading
`Retro sent - the session will propose memories for you to approve.` under the row, and the
instruction itself in the conversation below. `05-complete-offers-a-retro-first.png` and
`04-complete-without-a-backstop.png` are the Complete dialog's two shapes, which differ only
by whether the session earned the offer - the backstop sits on the dialog's own side of the
footer, away from Cancel and Complete & close, because it is not a third answer to the
dialog's question.

`06-post-merge-follow-up-started.png` is the click taken after the pull request merged: the
flash naming the linked follow-up task, with the source task still complete beside it.

`07-offer-earned-by-answering-a-question.png` is the same control earned the OTHER way: that
session's human typed no correction at all, they answered the agent's own `AskUserQuestion`
form in the dashboard, and the daemon read the durable human-resolved review. Its case runs
with `MISSION_RETRO_SCAN_MS=0`, so the transcript scanner cannot have supplied the answer.

That the offer is **absent** the rest of the time is checkable in the DOM as a count; that it
reads as an offer rather than as a permanently disabled control is legible only here.

Regenerate all seven with:

```sh
set -o pipefail   # or the pipe below reports tee's success, not Playwright's
env -u NO_COLOR FORCE_COLOR=0 MC_E2E_EVIDENCE=1 npx playwright test \
  --config e2e/playwright.config.ts \
  e2e/specs/retro-offer.spec.ts \
  --workers=1 --reporter=list \
  | tee e2e/.artifacts/retro-offer/transcript.txt
```

Attach the generated frames to the pull request; they are never committed.

### A backlog task filed as a GitHub issue

`e2e/.artifacts/push-task-to-github/` carries seven frames from
`specs/push-task-to-github.spec.ts`, the pair either side of the push being the ones the change
exists for. `01-task-not-yet-filed.png` is the editor with **Create GitHub issue** in the
provenance strip above the fields; `02-task-linked-to-issue.png` is the same strip after the
click, now reading `Filed upstream as mc-e2e-fixture/demo-repo#123` - the first time `Task.source` is
drawn anywhere in the dashboard, and the same rendering a swept-in task gets for free.

`03-refusal-keeps-the-button.png` and `04-unknown-outcome-withdraws-it.png` are the two
failures side by side, which is the point of capturing them: a refusal (`gh` said no, nothing
was published) keeps a live button, and an unknown outcome (`gh` never reported back, the issue
may exist) takes the button away rather than disabling it. That difference is a safety property
and it is visible only as a picture of two banners. `05-no-eligible-source.png` is the hint that
stands in for the action when no GitHub source is configured for the task's repo.

The last two are the strip's two shapes when the action IS offered, which differ by how many
sources cover the repo: `06-one-eligible-source.png` is a button on its own, because a picker
of one is a control nobody can use, and `07-two-eligible-sources.png` adds the picker naming
both - the choice matters, since two sources can sweep different labels and the issue carries
the labels of whichever files it.

The daemon in this spec runs against a faked `gh` (`MISSION_GH_BIN`), so no issue is ever
created anywhere; the fake records the argv, which is where the `--label` per swept label and
the repo the create ran in are asserted.

Regenerate them with:

```sh
env -u NO_COLOR FORCE_COLOR=0 MC_E2E_EVIDENCE=1 npx playwright test \
  --config e2e/playwright.config.ts \
  e2e/specs/push-task-to-github.spec.ts \
  --workers=1 --reporter=list
```

Attach the generated frames to the pull request; they are never committed.

### A stage carried forward, and the round it passed in

`e2e/.artifacts/workflow-carried-stage/` carries three frames from
`specs/workflow-carried-stage.spec.ts`, and they exist because the defect and the fix are both
a matter of what a stage SAYS about itself.

`01-carried-stage-run-view.png` is the continuation segment with the repair: the stage reads a
neutral `Not re-run` and carries `✓ Passed in Round 1 · evidence 1` beneath its members. Before
it, that same chip read amber `Waiting` over `Not started` rows - a stage announcing itself as
about to run, in the round that will never run it. `02-source-round-proof.png` is where one
press on that line lands, which is the whole complaint being answered: the earlier round, the
same stage, reading `All passed`. `03-board-card-carried.png` is the Board tile, whose one rung
slot went to the finished stage before the sort learned about carried ones.

That the chip is grey rather than green is checkable in the DOM as a class; that the two rounds
read as one continuous story is legible only here.

Regenerate them with:

```sh
env -u NO_COLOR FORCE_COLOR=0 MC_E2E_EVIDENCE=1 npx playwright test \
  --config e2e/playwright.config.ts \
  e2e/specs/workflow-carried-stage.spec.ts \
  --workers=1 --reporter=list
```

Attach the generated frames to the pull request; they are never committed.

### A copy that confirms, and one that admits it failed

`e2e/.artifacts/copy-confirms-and-reports/` carries three frames from
`specs/copy-confirms-and-reports.spec.ts`, and they exist because two of the states they show
could not be reached at all before: the Sitrep's copy and the Persona editor's called
`navigator.clipboard.writeText` directly, so in the packaged Electron build - where the async
Clipboard API can be permission-blocked even after a direct click - they copied nothing and
said nothing.

`01-sitrep-copied.png` and `03-persona-copied.png` are the confirmation, and the reason to look
at them is the word: `Copied`, not the `Copied ✓` both of these buttons used to read. One
confirmation label across the app is what the context menu builds on, and a decorated variant
is only visible as a picture.

`02-sitrep-copy-failed.png` is the one that had no prior state to compare against. The Sitrep's
copy fetches `/api/report.md` first and swallowed every error into an empty `catch`, so a daemon
answering 500 and a blocked clipboard were indistinguishable and both produced nothing on
screen. The frame is the band that now sits under the panel header saying which happened. A
count and a text node prove the sentence is in the DOM; only the picture shows it did not
squeeze the header row it hangs beneath.

Regenerate them with:

```sh
env -u NO_COLOR FORCE_COLOR=0 MC_E2E_EVIDENCE=1 npx playwright test \
  --config e2e/playwright.config.ts \
  e2e/specs/copy-confirms-and-reports.spec.ts \
  --workers=1 --reporter=list
```

Attach the generated frames to the pull request; they are never committed.

### A standing instruction, and the sessions it does and does not reach

`e2e/.artifacts/settings-standing-instructions/` carries frames from
`specs/settings-standing-instructions.spec.ts`. The feature writes a rule an agent will
**obey**, so the pictures are of the two claims a person has to be able to check: that the
rule is where they put it, and that the panel is honest about who gets it.

`empty.png` is the shipped state - nothing configured, and the panel saying so rather than
looking broken. `rule-saved.png` is a rule stored against one repository, with the
`appended` chip that identifies its addition to the machine-wide default.
`reach-block.png` is the one worth the most: all eight rows at once, the five harness ·
runtime pairs with the exact mechanism each uses, both deliberate exclusions, and the line
saying a running session keeps what it launched with. It is a column-aligned claim no DOM
assertion makes, and the block exists precisely because a rule that silently reaches half
the fleet is worse than none - it is trusted and wrong.

`session-chip.png` is the minimized pencil control on a live session with its **See standing
instructions.** tooltip open, and `session-chip-open.png` is the text that session actually
received. That pair is the answer to "why is the agent behaving like this": on Claude the
block rides the system prompt and never enters the transcript, so without the control there
is nothing anywhere to read.

`dispatch-note-secondary.png` is the forecast on a two-repo dispatch whose **secondary**
carries the rule and whose primary has none - the case where a note that previewed only the
primary would say nothing is coming while the launch sends the block.

No model tokens are spent: every agent binary is redirected at a fake, and the delivery is
read back from the session's launch snapshot rather than from any model output.

`additive-settings.png` shows both saved blocks and the copy explaining their order.
`additive-preview.png` and `additive-session.png` show the same default followed by the
repository addition before and after launch. `empty-repository-keeps-default.png` shows a
cleared repository entry retaining the default. The spec verifies that removing that entry
also preserves the default for the next session.

Regenerate them with:

```sh
env -u NO_COLOR FORCE_COLOR=0 MC_E2E_EVIDENCE=1 npx playwright test \
  --config e2e/playwright.config.ts \
  e2e/specs/settings-standing-instructions.spec.ts \
  --workers=1 --reporter=list
```

Attach the generated frames to the pull request; they are never committed.

### Copy local, in the notice that decides what happens to your edits

`e2e/.artifacts/file-conflict-copy-local/` carries two frames from
`specs/file-conflict-copy-local.spec.ts`. `Copy local` had no feedback of any kind - it wrote
behind a `void` and rendered nothing either way - and it sits in the conflict notice, beside
the two buttons that discard your edits or overwrite someone else's.

`01-copy-local-copied.png` is the notice with the confirmation in it, which is the whole
change: before it, a reader staking their work on the next click had no way to tell a
successful copy from a refused one. `02-copy-local-refused.png` is the refusal, and it is worth
a picture because the sentence has to sit beside its own button rather than take the slack the
notice's leading sentence does - a layout claim no DOM assertion makes.

Reaching either needs a real revision conflict, so the spec dispatches a session, loads a file
from its checkout, rewrites that file on disk underneath the open document, and types to
trigger the autosave. The 409 is deterministic rather than raced: the save carries the revision
captured at load and the daemon compares hashes.

Regenerate them with:

```sh
env -u NO_COLOR FORCE_COLOR=0 MC_E2E_EVIDENCE=1 npx playwright test \
  --config e2e/playwright.config.ts \
  e2e/specs/file-conflict-copy-local.spec.ts \
  --workers=1 --reporter=list
```

Attach the generated frames to the pull request; they are never committed.

### An external engine's pipelines, and the page that did not change

`e2e/.artifacts/runs-pipelines-tab/` carries three frames from
`specs/runs-pipelines-tab.spec.ts`, behind the same `MC_E2E_EVIDENCE` flag. The claim they
answer is that a second engine's work reads as native rather than as a bolted-on panel, and
that is a matter of weight, spacing and colour that no assertion reaches.

`01-rail-and-halt.png` is the rail: two repositories, each under its own engine daemon's
state, with the halted feature leading and its reason in the reader beside it.
`02-run-detail.png` is one feature's whole gated sequence in the workflow diagram's grammar -
the Spec and pull-request termini, five phase cards, labelled wires, the attempt a kickback
opened, and the gate verdicts underneath. `03-tier-s-and-unknown.png` is the degrading pair:
a tier-S run's skipped steps drawn dashed like disabled commands, and a step this build has
never heard of drawn in the state the engine reported rather than dropped.

Its sibling, `specs/runs-workflows-unchanged.spec.ts`, takes no pictures and is the more
important of the two. It drives a real dispatch, a real published workflow and a real review
round, switches the pipeline integration ON with two features projected underneath, and then
asserts that the Workflows tab is the page it always was - the rail's filters, the run row,
the header, the strip, the round scrubber and the Review worklist. The approved plan makes
"the existing Runs page is not modified" a requirement; this is what holds it, in the only
configuration where breaking it is possible.

Regenerate the frames with:

```sh
env -u NO_COLOR FORCE_COLOR=0 MC_E2E_EVIDENCE=1 npx playwright test \
  --config e2e/playwright.config.ts \
  e2e/specs/runs-pipelines-tab.spec.ts \
  --workers=1 --reporter=list
```

Attach the generated frames to the pull request; they are never committed.

### Acting on a pipeline

`specs/pipeline-controls.spec.ts` is the other half of that surface: the verbs. It presses
them where an operator does - the attention inbox and the run header - and then reads what the
fake `conduct-ts` was actually asked for, out of the invocation log the fixture keeps
(`readConductorInvocations`). That log is the assertion that matters, because a green flash
proves only that a predicate matched: `daemon park` takes a BARE POSITIONAL and `decide-grant`
takes exactly three flags, and the engine answers either mistake with a zero exit and a
refusal about an unrelated subcommand.

The fake WRITES the markers the real engine writes - the pidfile, `PAUSED`, `parked/<slug>`,
`grants/<slug>.json` - so the daemon chip and the run's group move because a file moved and a
projection pass read it, not because a fixture told the dashboard what to think. Both hosted
consoles land in the same cmux record `continue-in-terminal-mode.spec.ts` reads, which is
where the reseal ceremony's argv and its hold-open wrapper are visible.

One case in that file is SAMPLED rather than awaited, and the comment there says why: the
rail heals itself every four seconds, so an auto-retrying `toBeVisible` would sit through the
wrong state and pass the moment the next poll arrived. Asserting what an operator saw for that
second means reading the chip outright, over the window the stale answer would have owned. The
first draft of that test passed against the unfixed code, which is the whole argument for
running a new regression test against the bug before trusting it.

It also misbehaves on demand, in the two shapes that matter. Drop a `.daemon/REFUSE` file and
every verb answers the way the real engine answers an invocation its argv detectors rejected -
the generic sentence about the `inline` subcommand, on stdout, behind EXIT CODE 0, having done
none of the work. Drop `.daemon/HALFWAY` instead and a verb DOES its work and then says that
same wrong thing about it, which is what any verb looks like when its confirmation and its
side effect are not one atomic act. Both are the engine's documented shape rather than a
failure mode the fixture invented, and the second is the only way to see the surface re-read a
repository whose state moved without anyone being told.

**Its Engineer store is locked, because two of these processes can run at once.** A Pipeline
dispatch spawns one `conduct-ts` per task, and `conductor-loops.spec.ts` dispatches two at the
same instant on purpose - that is the exclusivity it exists to prove. Each invocation
read-modify-writes one JSON file, so without a lock the second writer erases a run the daemon
has already been told it reserved, and every later verb about that run answers `Unknown
Engineer run`. The fake takes an exclusive lock (an atomic `mkdirSync`) from its first read
until it exits, and publishes with one rename so the spec - which reads that file holding no
lock - never sees it half-written. The real engine serialises on its own store; this is the
fixture's version of that, and it is what makes the concurrent case deterministic rather than
dependent on how loaded the host is.

`e2e/.artifacts/pipeline-controls/` carries ten frames behind `MC_E2E_EVIDENCE`: the inbox
row with its verbs and the same row drained, the paused daemon chip, the grant form with
`plan` absent and explained, the reseal form, the run's cost chip, the spend popover carrying
the engine's line, a refused verb showing the command and the engine's transcript, a reseal
path refused for leaving the feature's worktree, and a shipped feature the engine could not
price reading as `unpriced` rather than as $0.00. Regenerate them with:

```sh
env -u NO_COLOR FORCE_COLOR=0 MC_E2E_EVIDENCE=1 npx playwright test \
  --config e2e/playwright.config.ts \
  e2e/specs/pipeline-controls.spec.ts \
  --workers=1 --reporter=list
```

### A task handed to a running agent

A dispatched agent can never take a handover (`TaskManager.assign`): its session is an Agent SDK
one, which `paneAcceptsPrompt` refuses, and it holds its task's worktree, which
`taskResourceOwnerForSession` refuses. `fixtures/pane-agent.ts` stands up the kind that is
accepted. `startPaneAgent` runs `fixtures/pane-agent.mjs` in a real tmux pane in the fixture
repository, under a link named `claude`. Discovery cards it as an idle terminal session, and its
first hook makes it instrumented. `paneSession` returns that session's id, `handOver` posts the
assign the board's drop posts, and `sessionIdle` waits for the session to settle between
handovers. A spec using it sets `test.use(PANE_AGENT_DAEMON)` (discovery on, outside sessions
shown) and skips with `hasTmux()`. It addresses only its own pane's session, never the fleet.

`startPaneAgent(daemon, { turns: true })` logs each submission's full text for `turns()` and
reports each turn through `UserPromptSubmit` and `Stop`. In that mode a pending multi-line paste
is drawn as Claude draws it, `[Pasted text #N +M lines]`. Seeing that placeholder leave the
composer is how `injectPrompt` verifies a submit. Without it every handover's shaping record
would read as unconfirmed.

`specs/task-shaping.spec.ts` uses it to hand two tasks in turn to one agent. It asserts that the
session header chip and "Context this session received" show exactly the section the agent
received for the second task, and nothing from the first. With `MC_E2E_EVIDENCE=1` it writes
`handover-chip.png` and `handover-viewer.png` under `e2e/.artifacts/task-shaping/`.

## Steering a workflow reviewer

`specs/workflow-run-disable.spec.ts` drives the Runs monitor's per-run disable toggle, and
its precondition is a run that FAILED review deterministically. Workflow Personas reach the
model over the same `claude -p` protocol the titler uses, and their prompt embeds the
published Persona guidance verbatim - so the fake answers any prompt carrying
`E2E_FAIL_VERDICT` (or `E2E_PASS_VERDICT`) in that guidance with a fixed, schema-valid
verdict. A spec that needs a reviewer with a known opinion plants the marker in the Persona
it creates and gets a stable `waiting_for_session` run to act on, with no mid-review races
to wait out. The spec's server-side seeding failures are surfaced through
`daemon.readLog()`, because the daemon's home - and any log file in it - is deleted on stop.

## What this layer is for

The repository already tests UI three other ways, and none of them can reach this seam:

| Layer | Asserts | Cannot see |
|---|---|---|
| `renderToStaticMarkup` (~90 files) | markup shape | whether anything works |
| `node:test` + `buildApp()` (~34 files) | route behaviour in-process | the browser |
| Electron geometry (2 files) | laid-out heights | behaviour, state, the daemon |
| **`e2e/`** | **click → route → subprocess → SSE → DOM** | native shell chrome |

**Every new UI feature and every UI change needs a spec here** - see the rule in
[AGENTS.md](../AGENTS.md). There are no exemptions: if a person using the dashboard can see
the change, assert its user-visible consequence in a browser.

For a change that is purely visual, that consequence is still assertable: the text someone
reads, the control they can reach, the element that is now present or gone, the state a
control reports. Assert what the change is *for*, not the CSS that implements it.

The other layers are additions, never substitutes. Reach for them alongside a spec when they
say something a browser cannot - `renderToStaticMarkup` to pin an exact markup shape, and the
Electron geometry tests to measure used height for overflow and clipping. Changes with no UI
surface at all (pure functions, reducers, route edge cases) are not UI changes and belong in
`test/`.

## Why it costs nothing

Nothing in `src/` talks to a model API. There is no `api.anthropic.com`, no
`ANTHROPIC_API_KEY`, and the only `BASE_URL` is the daemon's own loopback address. Every
model interaction is a spawned CLI subprocess resolved through one chain in
`src/server/harness/bin.ts`:

```
MISSION_<AGENT>_BIN ?? FLEET_<AGENT>_BIN ?? HARNESS_<AGENT>_BIN ?? <legacy> ?? "<agent>"
```

The Agent SDK runtime goes through that same chain - `claude/sdk-deps.ts` pins
`pathToClaudeCodeExecutable` to the harness's own resolution rather than the vendor
package's bundled CLI, precisely so an operator's wrapper is honoured. So pointing those
three env vars at fakes closes every route to a real model.

A dispatch uses **two** of them, which is worth knowing before adding a spec:

- `claude -p --output-format json` - the one-shot headless runner (`llm/claude-cli.ts`) used
  by the task titler, Foreman, the goal refiner and the GitHub Inspector.
- `claude --input-format stream-json …` - the Agent SDK session.

`e2e/fixtures/fake-claude.mjs` serves both. Faking only the session would still bill a real
account on every dispatch, and `dispatch-and-converse.spec.ts` asserts that both paths landed
on the fake so that regression is caught rather than invoiced.

## Isolation

`startDaemon()` redirects everything the daemon would otherwise reach for:

| Variable | Why |
|---|---|
| `MISSION_HOME` | SQLite DB, token, logs into a temp dir |
| `HOME` | Claude transcripts derive from `homedir()`; without this the fake writes into the operator's real `~/.claude` |
| `MISSION_WORKSPACE_DIRS` | repo discovery sees only the seeded fixture repo |
| `MC_E2E_USE_REPO_INDEX_DEFAULTS=1` | opt-in fixture flag that removes every supported workspace override, so Settings repository-index specs exercise the config-backed shipped defaults |
| `MC_E2E_HOME_OUTSIDE_STATE=1` | opt-in fixture flag that gives the daemon an OS `HOME` of its own, beside `MISSION_HOME` rather than equal to it, with the seeded workspace at `~/workspace` inside it. Without it the workspace sits inside the state directory, which Trusted folders refuses, so a fresh install trusts no default folder. With `MC_E2E_USE_REPO_INDEX_DEFAULTS=1` it reproduces a real fresh install, whose existing default folders are trusted silently (`trusted-folders-defaults.spec.ts`) |
| `MISSION_CLAUDE_BIN` / `CODEX` / `PI` | every agent launch hits a fake |
| `MISSION_GH_BIN` | every `gh` call hits a fake. Not about cost: `gh issue create` **publishes** to a repository other people watch, and on a machine where `gh` is signed in an unfaked binary would file a real issue on every run of the push spec. The same override covers the two write-back verbs, and it has to: `gh issue comment` posts on a thread somebody is watching and `gh issue close` moves their work, and neither is undone by deleting a row in the daemon's ledger |
| `MC_E2E_GH_WRITEBACK` | where that fake reads its scripted write-back answers from (see `writeGhWritebackScript`). Set for every daemon, so a spec only has to write the file; absent content means both verbs succeed, which is what every spec that never turns a source's write-back switches on already expects |
| `MISSION_JIRA_BIN` | every `jira` call hits a fake. The same hazard as `MISSION_GH_BIN` and a worse one: a Jira write-back **moves an issue** - `jira issue move MC-431 "Done"` transitions a ticket on somebody's board - so on a machine where the operator ran `jira init`, an unfaked binary would do that for real. `jiraBin()` is the single seam every `jira` subprocess resolves through, so this covers the sweep and both write-back verbs |
| `MISSION_POLL_MS=0` | terminal discovery is **not** scoped either - it walks every process on the machine and cards anything that looks like an agent |

That last setting matters most and is the least obvious. Without `MISSION_POLL_MS=0` a daemon
booted on a developer's laptop adopts their real running sessions: the fleet count is
non-deterministic against CI where there are none, and the dashboard's Kill and Reset
controls act on live work.

**Two specs turn discovery back on, and they are the exception that explains the rule.**
`session-interrupt-terminal.spec.ts` needs a session whose runtime is `terminal`, and there
is exactly one way one comes into being: `registry.ts:mergeDiscovered` stamps that runtime,
and only the discovery poller reaches it. No route, no dispatch and no handoff produces one.
`session-driven-by-engine.spec.ts` needs the same door for a different reason - the pipeline
correlation exists *because* an external engine's agents arrive through discovery rather than
through dispatch, so a spec that faked a session would be testing the one path the hazard
cannot reach. Those two files - and only those - set `MISSION_POLL_MS` through the `daemonEnv`
option, which merges last and therefore wins.

They pay for the hazard rather than ignoring it: neither asserts on the fleet as a whole, each
addresses its own cards by tmux session names it generated for that test, and neither touches a
control on any other card. A spec that turns discovery on and then counts sessions, or presses
Kill on "the only card", is the failure mode this note exists to prevent. Both also need real
`tmux` - the one multiplexer with no binary override, since `TMUX_BIN` declares `env: null` -
which CI installs for exactly this reason, and which both specs skip themselves over when
absent.

**A spec that turns discovery on and starts its agent by hand must also set
`outsideSessions: true`** in `test.use`. While **Show sessions started outside Mission Control**
is off, discovery shows only the sessions its admission rule keeps (see [sessions started outside
Mission Control](../docs/sessions.md#sessions-started-outside-mission-control)), and a fake binary started in a
tmux pane, a scripted terminal-boundary session, or the fake Herdr server's own agent is an
outside session. The option turns the setting on for that test's daemon before the test body
runs. A spec whose sessions all come from a dispatch, a managed resume, Continue in terminal, or
an observed pipeline worktree leaves it off, because proving those stay visible with the default
is part of what it covers. A spec that pairs one of those with a hand-started control session
sets it, because the control is an outside session: `session-driven-by-engine.spec.ts` starts a
pipeline worker and an ordinary agent in the repository root beside it. Its pipeline worker is
then visible either way, so the default-off admission of pipeline workers is covered by
`test/discovery-admission.test.ts` rather than by that spec. `external-sessions-setting.spec.ts`
covers the setting itself.

**System alerts come from a command file, not a route.** No daemon operation raises one yet, and a
route that could put words in the operator's inbox would exist on every install. A spec sets
`daemonEnv: { MISSION_TEST_SYSTEM_NOTIFICATIONS_FIXTURE: "1" }` and appends JSON lines to
`system-notifications-fixture.jsonl` in the daemon's home to register a mock source, raise, resolve
and choose what Retry answers. The daemon refuses the fixture, with a log line, unless its state
directory physically sits in the OS temp directory. See
`src/server/system-notifications/test-fixture.ts` and `specs/system-notifications.spec.ts`.

**The `daemon` fixture also seeds an off for five inbox flags** (`inbox-title-bar`,
`inbox-file-previews`, `inbox-launch-failures`, `focused-inbox` and `inbox-scout-reports`, listed as
`LEGACY_INBOX_FLAGS` in `fixtures/test.ts`), through the same `MISSION_FEATURE_FLAGS_SEED` as
Copilot and Achievements above. They ship on by default, but the suite was written while they were
previews: about sixty specs open the inbox through the `to answer` and `to read` title-bar segments
the Inbox mark replaces, or expect a checkout link in a question to open Files. Each test therefore
starts as an operator who switched them off, and a spec that turns one on says so with its own
write. A spec that owns the new inbox sets `test.use({ legacyInbox: false })`, or
`shippedFlagDefaults: true` when it also asserts that no choice is stored at all.
`inbox-default-on.spec.ts` covers that shipped default: the Inbox mark, <kbd>i</kbd>, Settings >
Inbox with its Focused Inbox controls, the five rows under Advanced, a live off, and an upgraded
install keeping reports out of the inbox. The seed is stored before the
first page loads, so it holds for the `dashboard` fixture, a raw `page` and a desktop window
alike; it applies only to a fresh database, so a spec that rewrites the stored flags replaces it.
Until the stream's first message arrives the dashboard resolves each flag from its registry stage,
so it first draws the default-on Inbox mark and then the title bar without it. The `dashboard`
fixture waits for the mark to go (`waitForSeededFlags`) before a spec runs, and a spec that
reloads the page and clicks at once calls it too: on a slow runner a click in that redraw is lost.
When the flags are retired, the pin goes and those specs move to the Inbox mark.

`startDaemon()` then verifies two things before any test runs, because the whole isolation
story is worthless if the daemon under test is not the one it thinks it is:

- **The daemon answering is the child we spawned**, checked by comparing the `pid` in
  `/api/health` against `child.pid`. The port is OS-assigned rather than fixed, but a port
  can still be taken in the window before the daemon binds - and when the squatter is itself
  a Mission Control daemon, `service: "mission-control"` matches, the fixture rewrites *that*
  daemon's harness config, and every dispatch lands in its real database. Identity is
  checkable, so it is checked.
- **The database landed under the temp home**, because `openDb`'s own isolation guard keys on
  `NODE_TEST_CONTEXT`, which the `node:test` runner sets and Playwright does not.

## Writing specs

Select controls with `getByRole`, `getByLabel`, or `getByPlaceholder` using their existing
roles, labels, and placeholders. Never add `data-testid`.

1. **Never use `{ exact: true }` on a button name.** Keyboard hints render as `<kbd>` inside
   the label and are part of the accessible name: the dispatch button is `"+Dispatch"`.
2. **Never use `getByText` for tooltip prose.** `Tooltip` portals a screen-reader `.tt-desc`
   span into `document.body` for every tooltip in the tree. It is `clip-path`-hidden but has
   a 1x1 box, so Playwright counts it visible and your locator matches two elements.
3. **Press `Escape` after filling the repo combobox.** It portals its listbox over the
   fields below and opens on focus and on every keystroke; the next `fill` otherwise lands on
   a covered control. Its handler calls `stopPropagation`, so this closes the list, not the
   modal.
4. **`expect.poll` for anything outside the DOM.** Playwright auto-waits on locators only. A
   `readdirSync` on the record directory the moment a card appears fails about one run in
   six, because the card is registered before the subprocess it launched has written
   anything.
5. **Never assert that something is absent without first making it present.** Asserting a
   variable did not leak proves nothing when the variable was never set - on CI it is `null`
   whether the code strips it or not, so the test passes through the exact regression it
   names. Seed a recognisable sentinel, then assert the sentinel did not arrive.
   `DAEMON_TERMINAL_IDENTITY` does this for the three pane variables `sdkSubprocessEnv`
   strips. The same reasoning applies to any "did not happen" assertion: arrange for it to be
   able to happen, or the test is decoration.
6. **A web-first assertion cannot see a TRANSIENT wrong state.** `expect(locator).toHaveValue()`
   and friends retry for the whole timeout, so a value that is wrong now and right in two
   seconds passes - and if a poll is what corrects it, the assertion passes over exactly the
   defect it was written for. `settings-task-sources-jira.spec.ts` needs `await
   locator.inputValue()` read once, after a barrier that says when "now" is, because the panel's
   own 4s poll heals the flash it is asserting about. Retry when you are waiting for something
   to become true; read once when the claim is that something never became false.
7. **Verify a regression test against the broken build.** Both traps above produced a green test
   on a build with the fix reverted, which is the only way to find that out. `git stash push`
   the fix, rebuild, run the case, see it red, then restore. If it cannot be made red, it is
   not pinning anything.
8. **Never open the daemon's database with `new DatabaseSync`.** Use `withDaemonDb` from
   `fixtures/daemon-db.ts`. Twelve call sites across ten specs reach the file directly. Ten of
   them **write**, seeding state nothing here can produce for real - a review round is a model
   call, an observed head is a `gh` call - and those are the ones that need a `busy_timeout`,
   which none of them had. WAL is not the whole story: it buys concurrent *readers*, but two
   writers still serialize on one write lock, and a connection with no timeout does not wait
   for it at all - SQLite returns `SQLITE_BUSY` immediately and you get `Error: database is
   locked`. That is a contention failure, so it is invisible alone and shows up only when two
   suites share a machine. The other two call sites only **read** (`dispatch-and-converse` and
   `sdk-idle-restore` poll `sdk_sessions.turn_in_progress`); a reader never blocks under WAL,
   so they were never at risk and route through the helper for the single entry point and the
   guaranteed close, not for the timeout. `test/e2e-daemon-db-access.test.ts` fails the build
   if any spec opens the file directly, because the author who does will not see it any other
   way.
9. **Hold or act on one request with `routeOnce`, not `page.route(url, handler, { times: 1 })`.**
   A route registered with `times` is removed the moment its count is spent, and Playwright
   then switches interception off for the whole page. A request the page starts while that
   happens, such as the read a stream event makes it issue while the handler is still writing
   to the daemon, can be left paused and never answered. Against a stub server, about one
   round in eight left that read pending, and `specs/route-once.spec.ts` shows `routeOnce`
   leaving none of 30. `routeOnce` in `fixtures/route-once.ts` runs the handler for the first
   match and passes the rest on. It fixed `voice-conversation.spec.ts`'s muted-speaker switch,
   where the speaker read after the 409 never completed on two main runs. The same switch-off
   also drops a stub registered while it runs: Playwright clears interception without awaiting
   it, and a `page.route` that reaches its server first is lost when the clear finishes. In
   `focused-inbox-summaries.spec.ts` the `read-batch` 503 registered right after a spent
   `times: 1` reply stub went to the daemon and really marked the group read, on PR and main
   runs alike. Register each stub in a sequence with `routeOnce`. A route that must stop
   applying after its first use can still use `times` only when nothing else is in flight and
   no route is registered right after it.
10. **Switch what a route answers with `routeSwitchable`, not `unrouteAll` and a new `route`.**
   `page.unrouteAll({ behavior: "wait" })` empties the page's route list before it waits for
   running handlers. When two matching requests are in flight, the first handler to finish has
   Playwright switch interception off, which passes the second request on to the network while
   its handler still runs. That handler's `route.fulfill` then fails with `Route is already
   handled!` and the page reads the unmodified response. A dashboard often has two reads of one
   URL open, because a stream event reads again while a reload's read is still open.
   `workflow-next-move.spec.ts` failed this way on two main runs. `routeSwitchable` in
   `fixtures/switchable-route.ts` keeps one route for the page's life and answers each request
   with the override in force when it arrived. Its `use(null)` passes later requests through
   and waits for the ones still being answered. `specs/switchable-route.spec.ts` holds two reads
   across a switch. The `unrouteAll` version failed every round of it.

Each test gets its own daemon (`fixtures/test.ts`). That costs about a second and a half and
buys independence: a spec asserting "exactly one session on the fleet" must not silently
depend on running before the spec that dispatches a second.

## Japanese playback captions

The unspaced Japanese case in `voice-answer-length.spec.ts` replays measured native
timing reports through the daemon. To refresh them on an Apple silicon Mac with
Kyoko installed, set `MISSION_VOICE_MODEL_DIR` to the installed FluidAudio revision
and run the following after building. The Node step removes the WAV padding chunk
so the recording has the speech helper's 44-byte header. The Swift test writes
both reports beside the WAV. With the variable set, Chromium checks that the
listener received that recording and that all five segments appear during playback.

```sh
mkdir -p e2e/.artifacts/voice-answer-length
export MC_E2E_JAPANESE_WAV="$PWD/e2e/.artifacts/voice-answer-length/kyoko.wav"
say -v Kyoko --file-format=WAVE --data-format=LEI16@16000 -o "$MC_E2E_JAPANESE_WAV" 'テストは成功しました'
node -e 'const fs = require("node:fs"), path = process.env.MC_E2E_JAPANESE_WAV
const source = fs.readFileSync(path), data = source.indexOf("data", 36)
if (data < 36) throw Error("Missing PCM data")
const wav = Buffer.concat([source.subarray(0, 36), source.subarray(data)])
wav.writeUInt32LE(wav.length - 8, 4)
fs.writeFileSync(path, wav)'
swift test --package-path native/voice-listener --filter ListenerTests.testPlaybackWordsUnspacedRecording
npm run test:e2e -- voice-answer-length.spec.ts -g 'unspaced Japanese'
unset MC_E2E_JAPANESE_WAV
```

## Packaged desktop probes

Use [`launchTestElectron`](../test/helpers/electron-playwright.ts) when passing an explicit
`executablePath` to Playwright for a packaged desktop spec or local probe. On macOS, Playwright
skips its usual mock Keychain setup for a supplied executable. The helper passes the mock
switch at launch so tests can exercise Electron's `safeStorage` without opening the login
Keychain. Use a disposable app profile and state home for each launch.

Also launch through `launchTestElectron` when the fixture holds a socket open, such as the voice
shell. Its `close()` quits from the event loop. Playwright's own `close()` quits through the
inspector, which V8 can run in the middle of a socket read. The teardown then destroys that socket
and Node throws `ERR_OUT_OF_RANGE` with a positive "err" value. Give a direct `evaluate` that tears
down sockets the same `setImmediate` turn.

## What this layer still cannot see

Playwright drives web contents. Native Electron shell behaviour such as drag regions,
traffic lights and vibrancy needs a native fixture or a manual check.

Run `desktop-voice-edge.spec.ts` with the Mac desktop unlocked. AppKit can find
the view under the edge microphone while the screen is locked, but the fixture
window needs focus to receive the native clicks. The spec checks mute and
unmute, then hit-tests the blank title bar below the microphone. Where macOS
permits desktop input, it also drags the title bar and checks that the window
moves. To check movement manually on a Mac without that permission, run the
focused spec and drag the green dot when it appears.

```sh
MC_E2E_MANUAL_WINDOW_DRAG=1 npm run test:e2e -- desktop-voice-edge.spec.ts
```

## Pi installation and terminal dispatch

`specs/pi-interrupt-conversation.spec.ts` covers empty and partial aborted responses in both
conversation views on the managed Pi runtime. `specs/pi-interrupt-terminal.spec.ts` runs the
pinned Pi TUI in a test-owned tmux pane against a deterministic loopback provider, interrupts
from the dashboard and directly in the pane, and checks that the conversation survives a
reload and accepts another turn. Both use no external model requests. Successful screenshots
with `MC_E2E_EVIDENCE=1` land in `e2e/.artifacts/pi-interrupt-conversation/`.

`specs/pi-interrupt-herdr.spec.ts` covers the real Pi and Herdr combination. It starts a
headless Herdr server in a disposable config root, runs the pinned Pi TUI against a local
provider, interrupts through the dashboard, reloads the conversation, and sends a follow-up through
the dashboard composer. Both a fresh Stop hook and a daemon restart are covered; each case
requires one provider request for the follow-up and an empty outbox afterward.
Opt in with `MC_E2E_REAL_HERDR_BIN=/absolute/path/to/herdr`; the case skips when that variable
is absent. With `MC_E2E_EVIDENCE=1`, the rendered proof is
`e2e/.artifacts/pi-interrupt-conversation/real-pi-herdr.png` and
`real-pi-herdr-restart.png` beside it.

`specs/pi-extension-setup.spec.ts` exercises fresh installation, owned repair, rejected
candidates and report-only warnings for foreign entries. It verifies app-owned generation
publication and repairs both dangling legacy links and damaged artifact hashes. Its terminal proof enables discovery but addresses only its own dispatched task and tmux
home. `fixtures/fake-pi-plan.mjs` retains the catalog fake, then runs the pinned Pi CLI against
a local deterministic provider for the dispatched turn. The provider records the actual model
tool list, including the planning tools; no external provider or account is used. The test maps
Pi's isolated extensions directory to the installer's isolated directory, proves automatic
symlink discovery, and tears down only that task's tmux session. Screenshots are written to
`e2e/.artifacts/pi-extension-setup/` and remain uncommitted.

`feature-flags.spec.ts` covers the shipped registry: the **Resident active hours**, **Task shaping** and **Session control requests** rows appear, and toggling Resident active hours in
one window changes a second window without a reload. `headless-mode-flag.spec.ts` covers the
`headless-mode` row, its second window and its daemon gates, and `task-shaping-flag.spec.ts` does
the same for the Task shaping row and the daemon's `/api/shaping` gate. `feature-flags-populated.spec.ts`
uses `fixtures/feature-flags-build.ts` to build the production dashboard and daemon with only
`feature-flag-registry.ts` replaced by fixture data with preview and default-on flags.
Use this build when a spec needs populated flag controls, search, palette or daemon writes.
The spec owns and cleans up its private bundles. Both flag build helpers restore `NODE_ENV`
after Vite builds, so reused workers still launch real development dashboards. `MC_E2E_EVIDENCE=1` retains panel screenshots
under `e2e/.artifacts/feature-flags/`. No product module contains a fixture switch.

### Resident active hours

`specs/residents-active-hours.spec.ts` covers resident active hours. The editor draws the
**Active hours** card under the loop card. A draft whose schedule cannot be saved, such as one
with no day chosen, keeps the card on screen with the reason shown and **Save** disabled; once a
day is chosen the reason goes away and the profile saves. Turning hours on fills the zone picker
with the browser's zone. Days, times and zone chosen in the card are saved with the profile. In the dock,
a launched resident outside its window reads as **asleep**, with the time its held wake goes out,
or the wake's own time when it is already due inside the next window. Inside its window, a
resident whose next wake falls after the window closes reads as **waiting** with the held wake's
time.
`MC_E2E_EVIDENCE=1` writes `01-active-hours-card.png`, `02-dock-asleep.png`,
`03-dock-awake-held.png` and `04-dock-asleep-due-inside.png` under
`e2e/.artifacts/residents-active-hours/`; attach them to the pull request, never commit them.

### Work stream rail hover alignment

`specs/work-stream-rail-alignment.spec.ts` verifies that hovering any visible item on the
collapsed 44px work stream rail (All streams, Default, each visible stream swatch, and the top
search trigger) opens the 228px flyout with its matching row directly aligned under the pointer
(within 1px in top and height), even when an attention pill renders, when more than 7 open
streams swap an active stream into slot 7, after clearing a prior search query on close, and
after scrolling the rail in a short `1024x420` window, and verifies that scrolling the open
flyout preserves its scroll offset across search focus and row mousedown/mouseup so scrolled
clicks are never lost. It also clicks at the collapsed swatch
coordinates without moving the mouse to prove the hovered stream is selected. With
`MC_E2E_EVIDENCE=1`, screenshots land in gitignored
`e2e/.artifacts/work-stream-rail-alignment/`.
