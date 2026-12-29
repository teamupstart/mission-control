# Desktop shell and packaging

Mission Control can run as a local daemon during development or as a macOS Electron app.
The [Electron main process](../src/main/index.ts) starts the daemon and Foreman worker, then embeds the dashboard;
the [preload entrypoint](../src/preload/index.ts) keeps the renderer boundary explicit.

The build creates separate bundles for the web dashboard, daemon, Foreman worker, Electron main
and preload processes, MCP server, and hook bridges. The commands are defined in
[`package.json`](../package.json). [`electron-builder.yml`](../electron-builder.yml) packages
the built files and a small set of source assets that external tools read at runtime.

The package intentionally leaves `asar` disabled. Hook and MCP satellite scripts are launched
by an external Node process, and skills are read through filesystem links, so both require
plain files on disk. The Electron shell supervises the daemon and the HTTP-only Foreman worker;
it does not become a second state owner. Foreman never opens SQLite, and its daemon lease keeps
an independently started worker safe as a standby.

Pi's SDK registers the public `@earendil-works/pi-ai/lazy-oauth` loaders before creating a
runtime. This keeps OAuth providers inside the daemon bundle rather than resolving missing
provider files beside `index.mjs`. The coding-agent and pi-ai versions are pinned together
so they share one loader registry. Bundle smoke derives OpenAI Codex and Anthropic request
auth using synthetic credentials with networking disabled.

## Startup while SDK sessions restore

The shell immediately shows **Starting Mission Control** from a local page that does not
depend on the daemon. It checks for a compatible daemon before loading the dashboard. After
60 seconds, **Still starting Mission Control** explains the delay and offers **Retry now**.
Readiness checks continue once a second, including after this message, so a late daemon opens
the dashboard automatically. Retry starts a fresh wait; it does not launch a second daemon.
A failed dashboard navigation, including a completed HTTP error response, returns to a visible
reconnecting screen. Navigation itself also has a 60-second bound in case the daemon disappears
after its health response.
Local startup-page navigation uses the same bound and cancellation signal. If a local page
fails to load, the shell retries it too, including the first page before the window is visible.

Window startup owns this recovery loop. Successful dashboard loading, window destruction and
application quit stop it, so it cannot reload an active conversation. The native menu and
updater initialize independently of readiness, and update questions allow 65 seconds for a
dashboard host. Development checks the Vite origin instead of requiring its own health route.

The packaged window loads the ordinary daemon-served dashboard as soon as the daemon owns its
resolved state home, has opened the database, and has bound HTTP. Persisted SDK conversations may
still be restoring serially at that point. The Board renders each readable live persisted row as a
provisional **Restoring** card, then replaces it with the real Registry session under the same
stable id when the driver is adopted.

Those provisional cards are display-only. They cannot be selected, messaged, dragged, assigned,
bound to a workflow, or counted as live work. `/api/health` likewise reports that the daemon and
authenticated API are reachable, not that all SDK drivers are ready. Terminal discovery and the
first startup reconciliation remain gated behind completion of the full SDK restore pass.

## Managed install and the receipt

### Binary installation and manual recovery

The standard [Bash installer](../scripts/install.sh) downloads canonical, immutable stable or
exact-SHA alpha assets. Native macOS tools verify the size, SHA-256, product identity,
arm64 executable, pinned Developer ID team and notarization before any downloaded code runs.
It mounts the DMG read-only, checks its root entries against the shared DMG layout contract and its links, copies the complete app to a private
directory, verifies it again and unmounts the image. Only then does its embedded Electron Node
engine run [`install-binary.mjs`](../scripts/install-binary.mjs). No host Node, npm, npx, Git,
Python, jq or compiler participates. Native `gh` owns authentication and redirects. Missing
or incomplete assets fail with a retry/recovery message; there is no source fallback.

Without `--ref`, the installer selects a release by readiness, never by GitHub's newest record.
A release exists before its Signed distribution run uploads the ready manifest, and that run can
fail, so stable selection inventories every release and installs the highest `vX.Y.Z` that
carries an uploaded manifest, as the desktop updater does. When no stable release is ready, the
plain command installs the newest alpha and says so; `--channel stable` refuses instead. The app
keeps alpha updates off unless they are enabled, so it offers the first ready stable release.
`--channel alpha` installs `main`'s head when its alpha is ready. A merged commit has no alpha
until its run publishes, so otherwise the installer walks the head's own history and installs
the newest ancestor with a ready alpha, naming the unpublished head and how far behind it is.
An alpha outside that history is never substituted. `--ref vX.Y.Z` and `--ref FULL_SHA` pin
exact bytes and never substitute another release; an unpublished pin is named with its
recovery. Only transport failures point at `gh` authentication. Fresh
installs default to the personal Applications directory. `--scope system` selects a fresh
system install; `--apps-dir DIR` requires an existing writable custom directory. A rerun
without destination flags keeps the exact receipt destination and scope. State follows
`MISSION_HOME` and its existing aliases. Malformed, newer or foreign receipts stop the installer.
Source-only flags explain how to use the explicit source command instead.

Quit the old app before replacement. The installer waits for its exact bundle's processes to
exit, refuses unsafe launch registrations, and probes the daemon's native state lock before
writing. It never signals an unrelated process or opens SQLite. Schema-1 receipts naming either
a clone or a retained compiled installer migrate through the existing in-place journal,
readiness, receipt commit and recovery boundary. Old source support is retained. A running old
GUI does not need a new handshake: only the newly installed target acknowledges readiness.
On interruption, rerunning uses the existing journal for recovery before another attempt.

This phase deliberately keeps legacy replacement at the existing destination. A request to
move an existing managed installation is refused with in-place recovery guidance; the existing
app relocation flow retains ownership of consent, login items and integration-path repair.
No integration path changes during an in-place replacement or enrollment, so JSONC, disabled
registrations, custom runtimes, login preferences and retained sessions remain untouched.

First installs reuse the direct staged installer and atomic receipt writer. With no prior app
to restore, receipt publication commits the install before the first verified GUI launch.
Launch failures retain the app and receipt for forward recovery. Existing-install transactions
retain their stronger pre-commit readiness and exact prior-receipt guarantees. A receipt-write
failure on a first install can leave an unreceipted verified app; `--enroll` can finish that
installation after verifying the exact published bytes again.

A signed DMG can be downloaded manually from the canonical GitHub Release and copied to your
personal Applications directory, `/Applications`, or a persistent custom folder. Open the
copied app, then choose **Enroll this copied app** in the footer of **Settings → Setup**.
Enrollment uses native `gh` to fetch and compare that exact publication, then writes a schema-2
binary receipt under the shared writer lock. It refuses a different managed destination or
modified copied bytes. The displayed destination makes system enrollment explicit. Launching
from a mounted DMG or App Translocation instead offers **Install Mission Control** before any
daemon starts; it never enrolls or updates the temporary copy. Developer/ad-hoc DMGs remain
unmanaged and use the source installer.

Binary receipts and canonical legacy source receipts use automatic binary updates. After enrolling
a copied app, reopen it to enable the updater. The signed installer remains the manual recovery
route. Phase 5 still owns the broader integration runtime change and universal Setup warning. Shell failures retain private material and print its path;
GUI-started enrollment records details in `$MISSION_HOME/binary-install.log`.

`install.sh` is generated from `install-bootstrap.sh` and the shipped publisher policy by
`npm run build:installer`. Edit that template/policy and regenerate; never change the generated
trust constants by hand. Packaging and the helper inventory include the complete installer
import closure.

**Qualification:** implementation proceeded with explicit operator approval before Phase 2's
signed publication. No ready canonical manifest or controlled signed macOS installation was
available. Fixture and browser checks do not establish minimum-macOS native-tool compatibility,
Gatekeeper, first launch, successful signed replacement or signed system/custom installation.
These remain release gates in [release verification](release-verification.md).

### Explicit source installation

`make install` and the [explicit source installer](../scripts/install-source.sh) both use
[`scripts/install-app.mjs`](../scripts/install-app.mjs) for managed installation;
`make app` and `make install-app` remain the developer path that packages the current
worktree. The difference that matters is not the build - it is who owns the source tree the app
was built from, and whether an install left a record of itself.

By default, `make install` builds in a clone **only the updater touches**, at `app-src` inside the state
directory (`~/.mission-control/app-src`). A developer's own worktree is never fetched, checked
out, or rebuilt by the install or by the updater. Forced checkout is confined to installer-owned
source directories. The managed clone is a full checkout with its own
`node_modules` and `release/` output, so budget roughly 1-2 GB of disk for it. It is disposable:
deleting it costs the next install a fresh clone and nothing else.

The source Bash entry point forwards destination options to the shared installer. A fresh install
defaults to `~/Applications`; a rerun preserves the location in an existing receipt. Moving
to another destination requires an explicit `--scope` or `--apps-dir` option.

It also passes `--temporary-source`: its bootstrap checkout and build clone are
temporary and removed on exit, including ordinary failure and interruption. It never deletes
an existing `app-src` cache or the caller's checkout. Before installing the app, esbuild bundles
the installer and its imported dependencies into one self-contained module under `installers/`
in the state directory, alongside its validated origin. The compiler comes from the build
clone's installed dependencies; no separate dependency manifest is maintained. The receipt's
`sourceClone` names that small directory, keeping the entry point
expected by already-released updaters available without retaining a Git repository,
`node_modules`, or packaged build output. A later update invokes it normally and recreates
`app-src`; that update's receipt then names the managed cache. `--temporary-source` cannot
be combined with `--stage-only` or `--from-staged`, which require durable build output.

A successful direct reinstall removes the previous retained installer only after committing
the new receipt, while holding the receipt-writer lock. Cleanup requires its ownership marker
and a direct directory under this state home's `installers/`; arbitrary sources, symlinks,
unmarked directories, and the currently referenced installer are preserved. Automatic update
helpers retain their previous installer because rollback can restore its receipt.

### Where the app is installed

A fresh managed install puts the app in **`~/Applications/Agent Mission Control.app`**, the signed-in
account's own Applications folder, and creates that folder if the Mac has never had one. That
destination needs no administrator password at any point.

| What you run | Destination | Recorded `installScope` |
| --- | --- | --- |
| Bash installer, no managed receipt or destination options | `~/Applications` | `user` |
| Bash installer, receipt already present, no destination options | wherever the receipt says | whatever the receipt says, unchanged |
| Bash installer with `--scope user` | `~/Applications` | `user` |
| Bash installer with `--scope system` | `/Applications` | `system` |
| Bash installer with `--apps-dir <dir>` | `<dir>`, which must already exist | `custom`, or preserved when it is the receipt's own directory |
| `make install`, no managed receipt yet | `~/Applications` | `user` |
| `make install`, receipt already present | wherever the receipt says | whatever the receipt says, unchanged |
| `make install ARGS="--scope user"` | `~/Applications` | `user` |
| `make install ARGS="--scope system"` | `/Applications` | `system` |
| `make install ARGS="--apps-dir <dir>"` | `<dir>`, which must already exist | `custom`, or preserved when it is the receipt's own directory |

`installScope` is an optional receipt field, added under schema 1. **Its absence means legacy,
not a preference for the system folder.** That distinction is load-bearing: every update helper
ever shipped forwards the receipt's own directory to the installer as `--apps-dir`, so reading
that argument as system consent would quietly convert every pre-existing install into a
deliberate one. `--scope system` and the migration confirmation's **Keep system installation** action record system consent.

The personal default and the administrator boundary are two different things and now live in two
different modules. [`install-destination.mjs`](../scripts/install-destination.mjs) resolves and
validates the destination; `SYSTEM_APPS_DIR` in
[`app-bundle-swap.mjs`](../scripts/app-bundle-swap.mjs) stays pinned to the exact
`/Applications/Mission Control.app` an administrator prompt may write to, so widening the default
cannot widen the privilege boundary. A personal or custom destination that cannot be written is
an actionable error - it never elevates, and it never silently falls back to `/Applications`.

Only the canonical personal folder is created automatically. A `--apps-dir` destination must
already exist, because `cp -R app dir` creates `dir` AS the bundle when it is missing, which
would turn a typo into an app named after the typo. A personal folder that is a file, is owned by
another account, is unwritable, or resolves through a symlink to somewhere outside this home -
`/Applications` above all - stops the install with the reason. Neither `--dry-run` nor
`--stage-only` creates a directory or writes a receipt.

Run `make install` as the signed-in account, never with `sudo`. Checkout, dependency installation,
packaging, and the receipt all stay unprivileged. For an install in `/Applications` that the
account cannot write, macOS asks for administrator authorization only when the complete, verified
bundle is ready for its atomic swap. The detached updater uses the same narrow prompt for
installation and rollback.

The clone is also self-repairing after a historical privileged install. If `sudo make install`
left nested directories that the signed-in account cannot rewrite, the installer first creates a
complete fresh clone, atomically moves the unusable clone aside, and continues from the fresh one.
It removes the old clone when permissions allow. Otherwise it prints the preserved sibling path
for one-time administrator cleanup instead of letting `git checkout` fail halfway through an
automatic update. The broad privileged command is the legacy failure mode, not the remediation.

Two trust rules hold on the install path, not only in the updater:

- The clone is pinned to the canonical repository, exported once as `CANONICAL_REPO` from
  [`src/shared/install-receipt-schema.mjs`](../src/shared/install-receipt-schema.mjs). Only the
  *transport* comes from the caller's `origin`, so an SSH clone stays SSH and an HTTPS clone
  stays HTTPS. A checkout whose `origin` is a fork is refused, with `--from-origin` as the
  explicit way past it; such an install records its real repository in the receipt.
- Managed installs created before the move from `mancej-cyc/ai-harness` remain eligible for one
  migration. The next update normalizes the receipt to `teamupstart/mission-control` and rewrites
  the updater-owned clone's `origin` to the new canonical URL before fetching. No other historical
  or fork slug is accepted by that compatibility path.
- Every remote is compared as **host and repository**, never repository alone - the caller's
  `origin` and the existing clone's `origin` alike. `https://elsewhere.example/owner/name.git`
  carries the right owner and name, and the clone it names is about to be fetched and force
  checked out, so a slug-only comparison would trust whatever that host served. Only
  `github.com` is accepted, on either transport, because the releases being compared against are
  GitHub releases.
- Every release query passes the repository explicitly. Left implicit, the GitHub CLI infers it
  from whichever checkout it runs in, so the documented command run inside a fork would install
  fork-controlled code under the same tag name.
- A release lookup that **fails** is not an empty release list. "This repository has published no
  stable release yet" falls back to the default branch tip; "GitHub could not be asked" stops the
  install, because otherwise a transient outage silently installs unreleased code under someone
  who asked for a release. `--ref` skips the lookup entirely, so an explicit-ref install does not
  depend on GitHub being reachable.

The install ends by writing a **receipt** to `install-receipt.json` in the state directory:

```json
{
  "schema": 1,
  "repo": "teamupstart/mission-control",
  "releaseTag": "v0.1.0",
  "installedVersion": "0.1.0",
  "installedCommit": "0123456789abcdef0123456789abcdef01234567",
  "sourceClone": "/Users/you/.mission-control/app-src",
  "appPath": "/Users/you/Applications/Agent Mission Control.app",
  "installScope": "user",
  "installedAt": "2026-08-18T00:00:00.000Z"
}
```

The receipt is the packaged app's only evidence that it is updater-managed. It is split across
two modules on the I/O boundary:
[`install-receipt-schema.mjs`](../src/shared/install-receipt-schema.mjs) is browser-safe and
holds the shape, the trusted slug, and validation;
[`install-receipt.mjs`](../src/shared/install-receipt.mjs) resolves the path and does the
atomic temp-file-then-rename write.

Three contracts hold for readers:

- **Absent, malformed, or newer means `null`.** A missing receipt is the normal state of an
  install made outside the managed path - including every install made before it existed - and
  reads as "not updater-managed" rather than as an error. A receipt whose `schema` is higher
  than the reader knows is declined rather than partially believed.
- **`schema` is append-only.** Add optional fields under the same number, or increment it and
  keep accepting every earlier number.
- **`installedVersion` equals the packaged app's version.** The install verifies the packaged
  bundle's `CFBundleShortVersionString` against the source tree's `package.json` before it
  replaces the installed app, so a build that did not come from the checked-out ref fails while
  the previous app is still in place.
- **`installScope` is optional, and absent means legacy.** A reader may not treat a missing
  scope as an explicit choice of any destination.

### Binary contract and receipt compatibility

The browser-safe [`binary-distribution.mjs`](../src/shared/binary-distribution.mjs) owns the
versioned manifest and signed build metadata shapes, with declarations beside it. It bounds
canonical repository, stable tag or exact alpha SHA, product/version/platform identity, helper
protocol range and immutable asset inventory. Archive hashes stay in the external manifest;
signed metadata never embeds its containing archive's digest.

Shape validation does not authenticate a publisher. A binary staged operation requires matching
signed metadata and a trusted caller-supplied Developer ID team and notarization policy. That
policy cannot come from the downloaded manifest. The [signed distribution producer](release-verification.md)
owns signing, notarization, immutable ZIP/DMG publication and manifest-last readiness. Its
trust policy pins the operator-approved Apple team `S2FPCQK39Z`. Credential provisioning
and real signed qualification remain required before that producer can advertise a release.

Receipt schema 1 remains the legacy source form, including retained compiled installers and
absent legacy scope. New readers also accept schema-2 `source` and `binary` forms. Binary receipts
carry immutable manifest and asset provenance and no invented `sourceClone`; unsupported future
schemas fail closed. Source writers continue writing schema 1. Identity, destination, relocation
and source-support cleanup readers accept the union. This does not enable binary release discovery
in the current source updater.

### The running app checks that it is the app in the receipt

The receipt names an absolute `appPath`, and until personal installs existed nothing compared it
to the bundle the running process came out of. One Mac can now hold two Mission Controls - a
retained shared copy and a personal one - so the packaged app classifies itself at startup
through [`install-identity.ts`](../src/main/install-identity.ts):

- **managed**: the running bundle is the one the receipt describes. Commit equality when the
  receipt carries `installedCommit`, version equality when it does not, so legacy receipts stay
  valid. Everything proceeds as before.
- **unmanaged**: no usable receipt, which is what the updater already reported.
- **mismatched**: a receipt describing some other bundle, or a different build at the receipt's
  own path. The app runs, and the updater explains the mismatch in the **Settings → Setup**
  footer.
- **redirect**: the one validated exception. The exact `/Applications/Mission Control.app`, whose
  trusted receipt names this account's own `~/Applications/Mission Control.app` and matches that
  bundle's identity, opens it and exits. This happens before the single-instance lock is taken,
  so the app being opened does not lose the lock to the copy handing over to it, and `open`
  reveals an already-running instance rather than starting a second daemon. A failed hand-over is
  not fatal: the old copy keeps running with the updater off.

The updater asks the same question again before it hands a bundle to the detached helper, since
another install can rewrite the receipt while the app sits with an update prepared.

New managed builds also embed the full Git SHA as `missionCommit` in the packaged app's
`package.json`, using electron-builder's extra metadata before signing. The installer checks
that the checkout has not moved during the build and that the packaged identity matches,
then records it as the optional `installedCommit` receipt field. Older receipts remain valid.
The running app reads its own embedded identity rather than the updater clone's current HEAD.

The swap itself keeps the installed app until the new one is fully on disk. The new bundle is
copied to a hidden sibling of the destination first; only then is the existing app renamed aside
and the new one renamed into place, both renames within one directory and therefore atomic. A
failed copy leaves the installed app untouched, and a failed final rename puts the previous app
back. A user whose disk filled mid-install ends up with the app they already had, not with
none. `make install-app` uses the same transaction, so a developer install cannot destroy a
working app either. On an account that cannot write `/Applications`, this transaction is the only
command run with administrator authorization, and it is restricted to that exact product bundle.
The updater source clone and state files remain owned by the signed-in account.

## The disk image is an unmanaged artifact

`make app` produces `release/Mission Control-<version>-arm64.dmg`. Its contents are stated in
[`electron-builder.yml`](../electron-builder.yml) rather than defaulted: the application and a
checked-in offline Read Me ([`build/dmg/readme.txt`](../build/dmg/readme.txt), which mounts as `Read Me.txt`), and no
`/Applications` alias. electron-builder's default layout supplies that alias, and it is wrong
here twice over - it points every recipient at the destination that needs an administrator
password, and a disk image is opened on somebody else's Mac, where no fixed link can name their
own Applications folder and nothing expands a literal `~`.

The published DMG's root also carries the window background (`.background.tiff`), volume icon
and `.DS_Store` electron-builder writes for that layout. The standalone installer refuses any
other root entry, and its allow-list is rendered from `DMG_ROOT_EXTRAS` in
[`binary-distribution.mjs`](../src/shared/binary-distribution.mjs), the same list producer
qualification enforces on the mounted image. Changing the `dmg:` layout therefore means
updating that list, or the Signed distribution job refuses the image before publication.

Dragging the app out of a disk image records no receipt, so that copy never updates itself. The
Read Me says so, names both destinations in words, and gives `make install` as the way to get
managed updates.

## Updates from the installed app

Accepting an update requests orderly shutdown of the owned Foreman and daemon before the
shell exits. Running workflow checks are interrupted with a shutdown reason; their process
groups are reaped and their leases settle through the usual workflow cleanup. Checks still
waiting to start cannot release their command after shutdown begins. A check's private owner
pipe also tears down its group if the daemon dies before orderly cleanup can run; durable
startup recovery reconciles the remaining lease record.

An embedded agent session's own children are stopped the same way, once the sessions themselves are.
The daemon ends an agent by closing its input, which reaches only the agent. Whatever the agent
started - a Bash-tool shell in its own session, `next dev` or `storybook` started with `&`, a `jest`
run, a `git push` held in a pre-push hook, a headless browser - is reparented to launchd and used to
run on after Quit, holding its ports, and holding the quit app's LaunchServices row (see below).
After the sessions are stopped and marked suspended, `SdkSupervisor.stopAll` starts
`reapSessionLeftovers` (`src/server/sdk/session-leftovers.ts`) on every checkout an embedded session
ran in since the daemon started, extra checkouts of a multi-repository task included, and shutdown
awaits it beside the drains that follow, before it closes the database. A process is stopped only
when all of the following hold:

- The kernel puts it in this app's coalition. `proc_pidinfo` reports each pid's coalition (the
  native addon's `processCoalition`), for Apple's own binaries as for any other; `lsappinfo list`
  only says which coalition is Mission Control's. Its member list is not consulted, because it
  names at most the first 80 members of a live app, and on a long-running app the newest
  processes are the ones missing. The row must be Mission Control's own bundle, running this
  daemon's executable, with the daemon's coalition id. A daemon started from a terminal belongs to the
  terminal's coalition and is never swept; neither is one that runs under launchd as the
  [background service](background-service.md).
- It is no longer attached to the app. Anything still beneath the app's main process, the daemon's
  own `git` work included, is left to the daemon's teardown, and an orphan and what runs beneath it
  are swept. What a round saw attached or protected stays spared: a hook beneath the daemon's own `git push`
  is not swept later because that `git push` finished first, and the pane agent a multiplexer's server
  left behind when it exited meanwhile is not swept either, while a pid handed to another process does
  not inherit the exclusion. Which agents are still stuck is settled before the process table is read,
  so a stuck agent that exits while the table is read leaves its tools orphaned in it (swept), and one
  that exits just after still has them counted as its own. The exception is an agent that did not finish stopping within the drain: it and
  everything beneath it are in scope, since nothing else will end them once the daemon is gone.
- It is not something the app means to outlive Quit: a terminal multiplexer's server (tmux, Herdr,
  WezTerm, cmux) and everything beneath it, so agents in panes keep running as documented; the
  update helper, recognized by what it runs (the runtime copy
  `<state>/update-runtimes/attempt-<nonce>/Runtime.app/Contents/MacOS/Mission Control` as the executable,
  or a script runtime whose first argument is `scripts/apply-update.mjs`) and what it started; the
  service starter (a script runtime running `scripts/start-service.mjs`) and what it started; and the
  app's own bundle, judged by the executable at the start of the command line, so a tool that merely
  names a path inside it is not protected. The helper and the starter are recognized by what the process
  LAUNCHED, read from the kernel's own argument list rather than guessed from the flattened command
  line, in which a space can be part of a path or the end of an argument. Every path is one argument
  whatever it holds (a state home under `QA - Builds`, a checkout under `Work Trees`), and a watcher given
  `repo/scripts/start-service.mjs` or `./scripts/apply-update.mjs` is a watcher. A command that names
  one of those files and whose arguments cannot be read is unverified and is spared. They are
  recognized by what they run and never by where they work: the update helper inherits its spawner's
  directory and the service starter runs from a source checkout, which can be a session's. A tool that
  merely names one of those files in its arguments (a watcher, a linter, `tail -f` of the helper's log)
  is an agent's tool and is swept. The app's own processes are protected themselves, but not what runs
  beneath the daemon, which is where an agent that did not finish stopping is. Another `.app` in the
  coalition, such as a headed Playwright browser, was started by an agent's tool and is swept.
- Its working directory, read with `lsof`, is inside a checkout an embedded session ran in. A
  process that reports none is unverified. A checkout that is, or contains, the home directory or
  the state directory is not a checkout.

The process table, the coalition and each working directory must have been read completely, and an
incomplete read signals nothing; a daemon that belongs to an app and could not sweep says why in its
log (`[sdk] did not stop what session agents left running: ...`). Every observation about a process is
bound to the process itself. The process at that pid must still have the
start time and the command line the process table recorded, and its coalition is read between the two
kernel birth reads that bracket that check, so the membership, the start, the command and the identity
that authorizes the signal are about one process. A pid handed to another process since the snapshot
(in the same second as the old one, running the same command in the same checkout, too) never inherits
the row's command, parentage, coalition or eligibility.
The birth is read again after the working-directory read and checked once more before each signal,
so a pid handed on at any later point is never signalled. An agent named stuck carries the identity it had when the drain gave up on it, and is
treated as stuck only while it is still that process. It is SIGTERM, then SIGKILL after a full 1.5 seconds
measured from the moment that process's own SIGTERM was delivered, so time spent signalling the
processes before it is not taken from its grace period. Only a process whose whole grace period fits in
the budget is escalated; one asked too close to the end is left as SIGTERM left it rather than killed
early. The budget is also checked while processes are inspected, which on a loaded Mac is the slow part,
and nothing is signalled once it has run out: the budget is checked at every signal, right
before it is sent and after the identity read that can itself take seconds, so a batch that crosses
the deadline stops mid-way and a wake that resumes after it sends no SIGKILL. Rounds repeat, up to four, because stopping a parent
orphans its children and agents leave helpers as they stop. Every read counts
against one ten-second budget, which a loaded Mac needs (a load average near 50 was measured), and a
read that outlasts it is abandoned. A sweep that stopped
something logs `[sdk] stopped N processes that session agents left running`, adding the reason when a
later look failed and the sweep gave up there (the figure it logs is what is still running of everything it
found), and it never fails the shutdown. Closing a single session does not run it: what that session's agent started keeps running
until the daemon stops. It cannot see a previous daemon's leftovers (a crash), a process that changed
directory out of every checkout, or anything on a platform without coalitions. One narrow window is
accepted rather than closed: whether a process is an orphan comes from the process table's parent pid,
which is not read again, so a pid reused before the identity read by a daemon-owned process that runs
the same command, started in the same second, in the same coalition and checkout, is not told apart by
its parentage. Closing it means a new parent-pid read in the process-inspection contract, and a rule that
rejected every parent change would also reject the legitimate orphans the sweep exists for. It runs where an app
owns the daemon.

The detached helper displays a macOS progress dialog while waiting for the old app and its
background processes. If a bundle process remains, the dialog names its PID, executable,
parent and owning work. **Hide** keeps progress hidden across message changes without cancelling the update. Once a blocker exits, transaction progress replaces its stale wait message. Reopening an in-place
update while its helper is alive leaves the update alone and exits promptly; the helper opens
the completed app. A dead helper still follows interrupted-update recovery. Rollback outcomes
retain the original blocking reason, alongside confirmation that the previous app and receipt
were preserved.

A managed app checks the canonical repository's stable GitHub Releases through the already
authenticated `gh` CLI. When a newer version is available, the dashboard shows a full-width banner
with the version, a shortened plain-text release summary, and **Update Now** and **Later** controls.
**Later** hides automatic reminders for that exact version for 48 hours, including across
scheduled checks, window reloads, and app restarts. A different release or alpha commit can
still appear. Explicit **Check for Updates** commands show a snoozed version immediately
without clearing its deadline; choosing **Later** again starts a new 48-hour period.
The snoozes are saved beside the alpha setting in `update-preferences.json`.
The banner is part of the
Electron-only preload capability: the plain browser dashboard has no update bridge, renders no
update banner, and starts no update check.

Stable discovery selects the newest complete eligible release within a bounded canonical
inventory. An older complete release is offered only when it is still newer than the installed
version. A newer release is still publishing when it has no ready manifest yet or its assets are
still uploading; an older complete offer then names it in its notes. If a newer release is still
publishing and every complete release is at or below the installed version, the check reports up
to date and names the release still being built and signed: in Settings, and in the notice an
explicit **Check for Updates** opens. It is not an error, and the existing schedule (about six
hours for stable updates, five minutes for alpha) offers the release once its binary is
published. A newer release that is published and complete but cannot update this installation,
such as one for the historical app layout, is not treated as in progress: automatic checks stay
quiet, and an explicit check shows it with **Update Now** disabled and **Check again**.
A ready manifest must name both published ZIP and DMG assets with the expected IDs,
names and byte counts. A release object alone is not readiness. The offer pins the manifest
digest, channel, tag, full commit and asset identity. Stable and exact-SHA alpha offers require
the Agent Mission Control.app layout. Historical Mission Control.app manifests remain readable
for existing receipts and recovery, but cannot become actionable update offers.
On a manual check, an unsupported app layout, or missing assets for an alpha installation
without source metadata, leave **Update Now** disabled with **Check again**; retry refreshes
discovery. Automatic stable and alpha checks do not show
an update offer until a usable binary is available. No desktop path probes host Node/npm, creates a
source checkout, or falls back to compilation. Canonical schema-1 source receipts and schema-2
binary receipts both use this path. Forks and source development retain explicit source commands.

**Update Now** keeps the app open. A worker launched by the installed app's embedded Electron
runtime downloads the ZIP through native authenticated `gh`, with a 15-minute transport limit,
an exact byte limit and SHA-256 verification. Credentials and redirected URLs never enter the
renderer or a second HTTP client. The download bar reports measured bytes; archive and publisher
verification report their stage without an invented percentage. The worker has a 20-minute
preparation limit. **Cancel** stays in *cancelling* until the owned worker and its subprocess group
settle and partial staging is removed. Neither cancellation nor verification failure changes the
installed app or its receipt.

The bounded ZIP reader checks the entire namespace before writing files. It rejects traversal,
absolute paths, conflicting names and Unicode/case aliases, non-directory ancestors, escaping or
cyclic symlinks, encrypted/special entries, excessive entry counts and size bombs. It streams
files with CRC and expanded-size checks, preserves executable modes, and creates internal
framework links last. AppleDouble entries from the publisher's ZIP are validated and discarded;
they are never executed. The app's signed files and embedded code signatures remain subject to
Developer ID and notarization checks. Free-space checks reserve the downloaded archive and its
validated expanded size, then the shared transaction budgets measured replacement/recovery copies.

After extraction, the worker verifies the pinned Developer ID team, notarization, bundle ID,
arm64 executable, minimum macOS, signed build metadata and helper/receipt protocol. It produces
the existing staged install descriptor, including a full content digest. **Restart and Install**
is offered only after this succeeds. **Later** keeps an intact prepared candidate for reuse in the
current app session, including when that exact remote asset has expired. A changed channel or a
new accepted target retires unused staging. Startup and later preparation reclaim abandoned
downloads only with dead process identities and no outstanding handoff/recovery obligation.
For handed-off candidates, cleanup requires the matching terminal transaction, committed receipt
for success or prior receipt after restoration, and the exact helper's completion marker and death.
Startup briefly retries a helper that is still exiting. Missing, changed or uncertain records retain the ZIP and expanded candidate;
cleanup does not remove the outcome notice or recovery copies and never requires another update.

Choose **Check for Updates…** from the app menu or tray for the same offer and restart question.
The shell reveals the existing themed dashboard modal. A manual check during preparation reports
the current stage and measured download progress. The notice follows cancellation and completion
without turning its acknowledgement into installation consent. Progress is pushed through the existing
preload subscription to both notice and banner; no polling or second update store is added. Stable checks
retain the startup delay, six-hour cadence and long-sleep check. Missing `gh` or authentication
surfaces during background checks; transient network and rate-limit failures remain quiet.

At handoff the current installation is read atomically, the accepted bundle is revalidated, and
the existing independent helper must acknowledge ownership before the app requests shutdown.
Legacy system-to-personal relocation, **Keep system installation**, explicit scope, daemon
ownership and durable recovery remain with the shared transaction below. Before commitment,
failure restores the prior app and exact receipt. After commitment, recovery proceeds forward
without guessing database compatibility. The next startup displays the durable outcome and repair
guidance. Missing assets, unsupported protocols or OS versions never select a source fallback.

### Alpha updates

Enable **Alpha updates** at the top of **Settings → Setup** to follow signed binaries for unreleased commits
on `main`. The setting defaults off, persists across restarts and upgrades, and starts an
immediate background check when changed. Alpha then checks every five minutes with up to
30 seconds of jitter, including a check after waking if that interval has elapsed. Checks
recommend an upgrade when the main SHA differs from the running app's embedded SHA, even when
the version number is unchanged. Multiple commits between checks produce one offer for the
latest tip. An older installation without source metadata is offered the latest main build
once to establish its identity.

**Check for updates** in the Setup footer and **Check for Updates…** in the menu or tray query the
selected channel immediately. An alpha offer names the commit, shows its message, and includes
news and notes for a newer stable release when available. Every alpha upgrade installs the
selected main commit. A release-news lookup failure does not block a main update, while a
main lookup failure never substitutes a stable release. After installing the current tip,
checking again reports that it is up to date.

The offer pins a full SHA from the canonical repository's `commits/main` endpoint. The exact `alpha-<full SHA>` publication must be complete.
Every merge to main starts a signed build, and the publisher retires the previous alpha only after
its replacement is verified. While main's tip is still building (it has no release yet, no ready
manifest, or assets still uploading), the check therefore looks for the
newest complete `alpha-<full SHA>` that strictly follows the installed commit and strictly precedes
the tip on main, and offers it; its notes say which build is still being signed. When no complete
build is newer than the installation, the check reports up to date and names the build in
progress instead of an error. That answer is given only after the installed commit is verified
on main behind the tip. An installation without source metadata, an installed commit the
canonical repository cannot place on main, and a tip published complete for an app layout this
installation cannot take all keep the blocked offer with **Check again**. Preparation and installation carry
the offered SHA even if main advances while downloading. The
staged bundle and installed app must match it. The detached helper also compares source
identity during rollback, so two alpha builds with the same version remain distinguishable.

Turn alpha off to resume stable-release recommendations. This clears the old offer and checks
releases again; it does not reinstall or downgrade the running app. A newer numeric stable
version is required for the next stable offer. During a check, download, or pending installation,
the toggle is unavailable; finish, cancel, or defer the current update first.

The setting is owned by Electron in `update-preferences.json` beside the receipt and update log.
It uses the existing desktop IPC update channel and does not require SQLite or a daemon route.
The plain browser dashboard and older desktop bridges have no alpha setting.

### Where the work happens, and why it splits

Explicit source preparation remains in [`scripts/install-app.mjs`](../scripts/install-app.mjs),
including `--stage-only --progress`. It requires host Node, npm and source build tools. The desktop
controller does not call it. [`update-binary-worker.ts`](../src/main/update-binary-worker.ts) owns
binary preparation in the installed runtime; the Bash bootstrap independently consumes a verified
DMG. Both reuse the shared staged transaction.

[`scripts/install-staged-app.mjs`](../scripts/install-staged-app.mjs) owns prepared-bundle
validation, destination policy, copying through the existing swap primitive, and receipt
publication for direct installs. Both the source installer and detached apply use it. An accepted
descriptor pins the receipt, bundle revision, full content digest and measured size. The final
copy is checked before publication on the ordinary swap path and again before launch. Hashing
includes modes, file bytes and internal framework symlinks; escaping links and oversized
inventories are refused. This also closes the old cross-filesystem isolation fallback's copy
race without consuming a developer's build output.

Because that digest includes each entry's permission bits, every bundle copy in the install,
update and migration paths preserves modes (`cp -pR`, from the shared `BUNDLE_COPY_ARGUMENTS` in
[`scripts/app-bundle-swap.mjs`](../scripts/app-bundle-swap.mjs)) regardless of the caller's umask.
The signed installer's embedded runtime runs under `umask 077` so its private attempt material
stays private, and a copy that let that umask reach the copied entries could never match the
bundle it came from. The same rule makes a recovery backup restorable: it is put back at the
modes the installed app actually had, not at the installer's private ones.

A direct reinstall restores its retained app if post-swap verification or receipt publication
fails, preserving the prior receipt bytes. Once the receipt commits, it reclaims that retained
app; a cleanup failure reports the remaining path without undoing the committed installation.

After restart acceptance, the app copies its **complete current app bundle**, including
frameworks, to a private attempt directory under `update-runtimes/` in the state home. It copies
the helper's full module inventory beside that runtime. The detached executable is the copy's
Electron with `ELECTRON_RUN_AS_NODE=1`, never a Node selected from PATH. A verified candidate can
supply the runtime to future bootstrap callers. Runtime, candidate, destination and recovery
backup are separate. Disk checks account for the runtime copy, old-app backup, new staging copy
and a possible rollback copy on each filesystem, without assuming copy-on-write.
If snapshot preparation fails before spawn, the lock holder removes the incomplete attempt it
created so the same transaction can retry. It never removes a pre-existing attempt this way.
The app marks itself as quitting before the quit request, so the hide-on-close guard closes
normally. The helper checks competing launchers and waits for all bundle executables to exit
before replacement, using the [launch safeguards below](#update-relaunch-safeguards).

Every quit, including the one an update requests, holds the app open while the daemon and
Foreman drain, bounded by the shared 30-second quit deadline. The app sends a private shutdown
message first. A failed send or utility timeout requests forced termination and waits for exit;
if the overall deadline is reached, Electron reaps the remaining utilities. Workflow checks
start draining before slower session shutdown. The detached helper then handles any verified
survivors before replacing the bundle.

The daemon's last shutdown step closes its HTTP server. Requests that never end on their own -
the dashboard's `/events` stream, transcript streams, and MCP review long-polls - are ended at
once: a stream finishes its body, and a long-poll answers as its timeout would, so the agent
polls the next daemon. Any other request gets a five-second grace, and only one still open after
that is cut. Without this, an open dashboard held every quit until the utility deadline
force-killed the daemon. `daemon.log` records `shutdown finished in <ms>` after the database
close and lock release, on every orderly exit.

If a bundle wait times out, its diagnostic names the verified owner or falls back to a bounded
summary of the executable and check-supervisor marker. The helper never prints command lines
or uses that fallback description as authority to signal a process. Rollback outcomes use the
shared diagnostic redaction policy.

Other migration kinds retain the startup notification and bounded fallback window when their
helper is alive. In-place updates use the existing helper's progress dialog, as described below,
so the transient app launch does not hold the old bundle open while displaying a notice.

The helper must acquire the existing receipt/update lock and acknowledge its nonce and process
identity before the app requests quit. Parent and target waits are bounded and use PID plus
start/command identity. GUI launches clear `ELECTRON_RUN_AS_NODE` and preserve the exact state
home. Every helper snapshot captures verified process ownership before quit, including legacy
updates without a migration handoff. The legacy helper loads the runtime ownership record only
after checking its parent and attempt directory, before acknowledging startup or waiting.
The helper reads existing check leases through a read-only SQLite connection to identify
blockers by check, attempt, run and session. It never runs database migrations, writes workflow
state, releases leases, or starts a second daemon. The accepted desktop also supplies its
descendant identities and Electron service names, revalidating the desktop identity after the
process-table read. SDK recovery lifetimes retain a start-time and command digest captured by
the owning supervisor, identifying session processes even after reparenting and including the
session and task in diagnostics. Older records lacking that digest do not authorize signals.
Orphaned native Electron services
are recognized only for the same user's exact bundle helper executable, native service type,
and app profile; merely running an arbitrary command from the bundle is insufficient.
After a short drain, the helper terminates
verified remaining owners, escalating stubborn processes without asking the user to kill them.
Unverified processes are never signalled. If a process still prevents replacement, its ownership
diagnostic is preserved in both the outcome and log. A failure before replacement reopens the
untouched previous app without repeating the failed process wait during rollback.
An incomplete process-table snapshot fails inspection; parsed rows alone cannot prove that the
old bundle is clear when another process row is malformed.

The shared bundle wait also opens blocker-specific progress for legacy updates without a
migration handoff, and closes that wait's dialog on completion or failure. Transaction updates
keep their existing progress dialog through the installation.

Opening the app during an in-place update requests progress from the same helper, including
after Hide, then promptly exits the transient launch. This request does not change the journal,
start another helper, or reset a deadline. The helper opens the completed app automatically.

Targets advertising `missionInstallTransaction` protocol 1 use the existing migration journal
and startup gate for in-place installation. Journal protocol 2 adds this mode; protocol-1
relocation journals and their append-only stages remain readable. Validation rejects a protocol
and transaction kind that disagree. The old receipt's exact bytes
and the installed bundle's identity are pinned at acceptance and checked again under the lock.
The target acknowledges its nonce, process, commit, bundle and state home before a daemon,
SQLite, session restore or agents start. Only then does the helper commit the receipt.

The new build's pre-migration database backup is part of the transaction: the helper runs it after
the old daemon exits and before it replaces the bundle, with no deadline, and any failure restores
the previous app. The updater also checks for enough space before the app quits. See
[the backup an update takes](database-and-migrations.md#the-backup-an-update-takes).

Before commitment, failure stops the exact target process and restores the prior bundle while
leaving the old receipt bytes intact. A restored in-place journal is archived with its backup
before relaunch, allowing an older app that understands only protocol 1 to start. After
commitment, recovery proceeds forward; it never guesses that an older app can read migrated
state. Unreadable receipts, changed destinations, failed outcome writes and unsuccessful recovery
retain material for inspection. A later launch recovering an interrupted in-place transaction
also uses an independent bundled helper before the launching app exits. That launch cannot open a
window, because it must leave the bundle before the helper can restore it, so it shows the startup
notice "Mission Control is restoring the previous version after an interrupted update. It will
reopen on its own." instead of quitting with no sign.

In an in-place update, every check that can refuse the new build's launch runs
before the journal records `target-launching`: `lsregister`, the LaunchServices wait and the
launchd sweep. A refusal leaves
`target-staged` with nothing spawned. `target-launching` is published immediately before `open`,
so an attempt interrupted there, or an `open` that fails, can have started the target without its
launch record. At either stage, with the new build in place and no target process recorded,
recovery never takes "did not launch" on trust. It first claims the launch record for itself, so a
target that `open` delivers afterwards refuses to start. It then reads the kernel's argv for every
process running the bundle's main executable and every `/usr/bin/open` process, looking for
`--mission-migration <nonce>`. Every read of a pid is tied to the process the snapshot saw. The
snapshot records each process's start time; the identity read before its argv must name that
start, the one read after must match it, and an owner read comes with that identity. A pid that
changed owners at any point, such as an `open` that delivered the target and exited, vouches for
nothing, and recovery looks again; a nonce is never paired with another process's identity, so a
reused pid is never signalled. An `open` whose arguments the kernel withholds is set aside only
when `ps` shows, in the same read that confirms its identity, that another account owns it;
otherwise recovery waits for it to exit. A target that
carries the nonce is stopped by that identity, and an `open` still delivering one is waited out.
One look is not proof: an `open` can deliver the target and exit between the process snapshot and
its argv read, and hand its pid to a process started within the same second, which is all the start
time `ps` prints can distinguish. Only an `open` started before the helper died carries the nonce,
and it exits only after its target exists, so a target delivered before one look ended is in the
next look's snapshot. Recovery therefore looks again until two looks in a row find nothing of the
attempt and nothing in flight, within the transaction's wait deadline, and only then does the
rollback go ahead. A
bundle process whose arguments cannot be read refuses recovery without signalling anything.

In an in-place update, both writers of the launch record, the target recording
itself and recovery claiming it, publish it whole and exclusively. The record is written to a private sibling and hard-linked into place,
which fails when another owner published first, so an interrupted writer never leaves a partial
record. The restore, the next in-place attempt and the installer's cleanup of a finished in-place
journal remove any sibling a killed writer left; every other transaction removes only its one
record, and reads it as it always did. A record that names another attempt,
or cannot be parsed, is obsolete: a late startup of an earlier attempt that published after the
next update cleared the path and died before its journal check, or an older build killed while it
wrote. It cannot vouch for this attempt, so either writer of this attempt clears it once before
publishing its own, and the scan still finds whatever process wrote it. Only the attempt the
journal names clears anything, and that is checked at the removal itself: to a startup of an
attempt that a rollback retired, even one that passed its journal check before the retirement,
the next attempt's record reads as obsolete, so that startup refuses instead of removing it. And a clearing
removes only the exact record it read. It renames the record aside and links back whatever else it
took, so a record another writer of this attempt published a moment earlier is never removed. A
record that is withdrawn while it is being read, or between a failed publish and that read, counts
as absent, and the writer publishes again; a path that keeps changing hands is not published.
Recovery scans only behind a confirmed claim, its own or one an earlier recovery of this attempt
left, because the claim is what refuses a late startup. When its claim cannot be published, the
path held by another attempt's record or changing hands, recovery restores nothing. A target that published its
record reads the journal again: if a rollback archived it meanwhile, or finished it, the target
withdraws its record and refuses to start. The rollback archives the journal before it removes
its claim, so a launch that resumes after that cannot register.

After a verified in-place restore the helper reopens the previous app. The bundle's own app executable,
registered as a Foreground app and running, counts as reopened whoever opened it and whenever it
appears, including while the relaunch checks run: recovery runs in the helper, never inside the
app it relaunches. A helper or tool inside the bundle does not count. Any relaunch step can fail
because the restored app is starting at that moment: the first LaunchServices lookup or
`lsregister` fails while it registers, the launch-conflict sweep sees its main process before it is
listed and refuses it as unregistered, or `open` reports a failure as the person's own open wins.
A failed step is forgiven when the app has registered by then, and otherwise its own error stands. A reopen that fails leaves the rollback's outcome
in place, adds why the app did not reopen and asks the operator to open Mission Control. It is not
reported as a failed recovery. In-place recovery advice names only the one app: quit Mission
Control and open it again. A protocol-1 relocation and an app-name migration keep their original
recovery, relaunch and advice: a reopen that fails fails the recovery, and the advice still points
to the retained system app.

Snapshots stay on disk while their executable is mapped. A later update lock holder may remove
only a positively identified dead helper's completed snapshot with no pending journal obligation.
Unknown ownership and unfinished attempts are retained. A matching completed in-place journal
and committed receipt also permit reclamation of its verified recovery copy, after archiving
the journal. The journal records the swap's actual retained sibling and directory revision;
the same cleanup reclaims that exact sibling only when its revision and previous-app digest
still match. Older journals without this record remain readable and do not authorize guessing
which sibling to remove. Failed recovery material and old source support are not deleted by this cleanup.

Older source targets without the new transaction reader retain the compatible apply/rollback
behavior, but a staged handoff still uses the copied runtime and shared staged installer. The
handoff carries the accepted content digest, which the helper checks before installing even if
the candidate's root revision and package identity have not changed. Older handoffs without this
field remain readable. An old
source installer without staging support retains its explicit source-build fallback and host
prerequisites. Binary descriptors never take this fallback. Binary bootstrap and enrollment call this
shared transaction layer; they do not add another bundle-swap or receipt implementation.

The legacy source fallback also preserves its backup if a live process prevents safe rollback.
It retains the failed attempt in `failed-update/`; if retention cannot be written, its temporary
backup is kept instead. A subsequent legacy attempt clears the previous retained failure.

The result is stored in the versioned `update-outcome.json` marker. On the next launch, the
update modal and dashboard banner report a safe success or failure summary; a failure is
therefore visible without opening the local log. **Retry** runs a fresh check, while **Dismiss**
acknowledges that result in the updater. Dismissing either the outcome dialog or its dashboard
banner retires the result from both disk and live state, so background checks, dashboard reloads,
and app restarts do not show it again. If the saved marker has been replaced or cannot be
cleared, dismissal leaves the notice visible and preserves the replacement. Comparison and
removal hold the existing helper/receipt lock, excluding helper writes and in-process recovery
for the entire retirement operation; a busy lock leaves the notice available to retry. A later update
attempt can still report its own result.
Success and failure outcomes are retired only after an actual operator answer. Renderer delivery is logged but never clears an outcome:
if the renderer hangs afterward, the notice returns on relaunch. Outcomes remain on disk across
renderer loss or a missing dashboard host. A newly launched
app waits asynchronously for its live helper to finish before interpreting the pending outcome,
including retries and rollback that take longer than 90 seconds. The dashboard stays usable
while this wait continues. Persistent lock-inspection errors are logged and the saved outcome
is read instead of silently abandoning it. Diagnostic output
from the build remains in the rotating
`update.log` in the state directory, with credentials, absolute paths, and remote URLs redacted
by [`src/main/update-log.ts`](../src/main/update-log.ts) - including every line the staged build
produced, because an `npm` or `electron-builder` failure is only ever diagnosable in its own
words. That build's output is the one update channel whose text this app did not write, so it is
redacted where it arrives as well as where it is written; the rule is idempotent, and neither
place is allowed to be the only one applying it.

Remote URLs are part of that rule, not an afterthought: a registry line is where a private host
and an embedded credential turn up (`npm warn registry https://user:secret@registry.internal/`),
and a path rule anchored on a preceding space or quote never fires on the `//` after a scheme's
colon. Both spellings of a git remote go the same way, `scheme://host/path` and
`git@host:path`, and whole URLs are replaced rather than just their credentials - which
registry a build reached is the fact worth hiding, exactly as which directory it built in
already was. `scripts/apply-update.mjs` carries a deliberate copy of the rule set, because the
detached helper is copied out of the bundle with the dependencies in
`scripts/update-helper-files.mjs`; `test/update-log.test.ts` pins the two to identical output so the copy cannot
drift.

This updates only the packaged application and its updater-owned clone. A separately installed
daemon LaunchAgent still runs from the repository path recorded in its plist and is not changed by
an application update.

## Update relaunch safeguards

The app checks launch ownership before handing off an update. The detached helper checks again
under the existing helper lock before waiting for shutdown and immediately before installing.
`scripts/mac-app-lifecycle.mjs` owns the same read-only macOS inspection for both processes:

- Read every job in `gui/<uid>` from one `launchctl dumpstate`, which prints each job exactly as
  `launchctl print` does and answers in well under a second where printing hundreds of jobs one
  at a time took tens of seconds on a loaded Mac. The dump is used only when all of it is
  accounted for: every unindented line is a launchd section header or a closing brace, no
  header repeats, every service appears in the unbroken run directly after its own domain, every
  domain that states a service count holds exactly that many, and the GUI domain's jobs are
  exactly the labels it lists. A header-shaped line printed by a job argument's embedded newline
  therefore interrupts the run and is refused, except after the run's last job, where a forged
  domain header reads like the next domain. That one job is always read with its own
  `launchctl print` instead of from the dump. Otherwise inspection falls back to enumerating
  `launchctl list` and running `launchctl print` for each job.
  Inspect each job's program and argument block, including shell wrappers that execute this bundle's
  `Contents/MacOS` binary. Resolve symlinked executable paths, including quoted or escaped paths
  inside shell commands, even for dormant jobs with no PID. Inspection never executes shell code.
  Executable positions are inspected, so an app path passed as ordinary data to a fixed executable
  does not block an update. Follow `nice` past its optional priority argument and `arch` past
  its architecture and environment options to the utility they execute. The utility's ordinary
  data arguments are not treated as executables.
  Also inspect `open` jobs that launch this bundle through LaunchServices, including bundle
  paths, symlinks, file URLs, and `-a` or `-b` application selectors. Arguments after `--args`,
  environment and I/O options, Finder-only `-R` reveals, and file operands sent to another
  explicitly selected application do not count as launches of this bundle.
  The launchd `program` selects the executable when present; its first
  argument is only the process's display name. For a shell's `-c`, inspection accepts a single
  printed source line. Additional lines are refused because `launchctl print` does not distinguish
  multiline source from later positional arguments. This can conservatively block a benign shell
  job with positional arguments; inspection never assumes those lines are inert data.
  Shells that instead execute a script file or read commands from stdin are refused because their
  execution source is outside the inspected job. Inspection does not read or execute those scripts.
  A shell executable that depends on variable or command expansion, starts another shell, or uses
  the shell's `eval`, `.` or `source` builtins is conservatively treated as a conflict because this
  inspection cannot establish its target. This includes `command` and `builtin` wrappers.
  The same refusal applies to `env -S` (`--split-string`), which interprets a command string
  using its own splitting and expansion rules, including attached or clustered short options.
  Variables used only as arguments to a fixed executable do not trigger that rule. Environment
  values stay private.
  Command substitutions (`$(...)` and backticks) are refused even in arguments, assignments, or
  redirects because the shell executes them before the outer command. Single-quoted or escaped
  substitution text remains literal data, as does non-shell launchd argv.
  Do not copy job environments or command lines into logs.
- Exempt the runningboard-owned job only when its PID is registered for this exact bundle as a
  Foreground application. A label that merely resembles an application job is not sufficient.
- Compare main executables with `lsappinfo list`. Electron helpers need not have their own
  Foreground registration. Any unregistered main instance blocks the update.
- A main executable running as plain Node is not an instance. The MCP server and hooks that
  Mission Control registers in `~/.claude.json` and `~/.claude/settings.json` run
  `Contents/MacOS/Mission Control` with `ELECTRON_RUN_AS_NODE=1`, so a `claude` or `codex`
  started in a terminal holds such a process. Only unregistered main processes are examined. Each
  one's argv and environment are read from the kernel's own record (`KERN_PROCARGS2`) by the
  `processArguments` export of the state-lock addon every app already ships. Per process that
  costs two in-process `sysctl` calls (`KERN_ARGMAX` to size the buffer, then `KERN_PROCARGS2`),
  plus a `kill(pid, 0)` only when the second call fails, and no child process. `ps -E` reads the
  same record but joins its entries with unescaped spaces, so there a value such as
  `NOTE=x ELECTRON_RUN_AS_NODE=1` is indistinguishable from the flag. The addon keeps every entry separate. A process is in Node
  mode only when its first `ELECTRON_RUN_AS_NODE` entry is non-empty, matching how Electron itself
  reads it with `getenv`. An argument naming the flag or a satellite script is not evidence, and
  neither is another variable whose value contains it. A process LaunchServices lists in any role
  stays an instance. A process whose record cannot be read is not treated as Node. The
  environment is tested for that flag and discarded, never logged.

A conflict names the job and the exact, quoted `launchctl bootout 'gui/<uid>/<label>'` command.
Mission Control never removes the job itself. Inspection errors fail closed. A packaged start
without its own registration logs the same diagnostic to `daemon.log`, displays it on the local
startup page and offers it through the existing update error modal once the dashboard is ready.
This is diagnostic only: detecting an unmanaged start does not kill it. Parent PID 1 alone is not
evidence, since ordinary LaunchServices launches also have launchd as their parent.

After the parent exits, the helper waits up to two minutes for **all** processes whose executable
is beneath the bundle, including orphan helpers and utility processes. There is one exception: a
Node-mode process that Mission Control does not own and whose first argument is one of this
bundle's operator satellites. These are the scripts Mission Control registers in an operator's own
agent configuration, listed once as `OPERATOR_SATELLITES` in `src/shared/owned-runtime.mjs`:
`dist/mcp/server.mjs`, `dist/satellites/hook.mjs` and `dist/satellites/harness-statusline.mjs`.
The integration installer resolves its paths from that list, and the daemon's MCP server path is
tested against it. Such an MCP server
can live as long as the operator's terminal session, and the updater has no authority to signal
it. It also does not need to stop. Every swap renames bundles and never writes into one, so the
process keeps the files it has open. Each satellite is a single bundle that imports only Node
builtins, loads nothing beside itself and never opens the state database.
`test/operator-satellites.test.ts` rebuilds each one from its `package.json` command and checks
that. It also fails when the build emits a satellite the list neither includes nor names as
daemon-launched, such as `dist/satellites/codex-hook.mjs`, which only dispatched sessions run. An
operator satellite's next launch runs the new build. The opt-in
[background service](background-service.md) is the exception to waiting: its daemon and Foreman
worker run from inside the bundle and launchd keeps them alive, so the install transaction stops
them after the app exits and before any bundle or port wait, records the jobs it stopped in its
journal, starts them from the new build once the update has committed, and starts them from the
restored app after a rollback or a crash recovery. The new app's readiness check accepts the one
daemon on the port that the journal, launchd and the process location all name as the service
restarted from the new build. A holder that is the service is named as such, with the advice to
turn it off, retry and turn it back on. Any other
Node-mode script, including an orphaned workflow check, is still waited on. A timeout names it as
a script on Mission Control's bundled Node and names the program that started it, never as the
app itself. Retry cleanup likewise neither refuses over nor signals a Node-mode main process.
After replacement it runs
`lsregister -f` using macOS's LaunchServices utility and waits up to 25 seconds until `lsappinfo list` shows
no registration of the bundle whose process is still running from it. A row whose pid has exited, now runs
another program or is a zombie is stale and does not count. Every launch waits this one way: an in-place
update, the binary installer's first launch and its rollback reopen, a protocol-1 relocation and an app-name
migration. The installer's rollback reopen also takes the in-place restore's path, which accepts an app
someone opened meanwhile, so the installer and the updater recover the same way.

macOS keeps a quit app's Foreground row, with its exited pid and the mark `(exited-with-subordinates)`, for
as long as any process in the app's coalition lives. A coalition is the set of processes an app started: a
process never leaves it, not when its parent exits and launchd adopts it, and not when it calls `setsid()`.
The Dock offers "Stop running in background" for such a row. Mission Control's agent sessions start dev
servers, test runs, `git` hooks and browsers that are exactly such processes, and until the shutdown
sweep described under [Updates from the installed app](#updates-from-the-installed-app) they outlived every Quit (26 did on 2026-12-21, and held the row for the update attempt that captured them).
`open` starts a fresh instance while the row remains, and LaunchServices then replaces the row with the new
pid and a new coalition. A throwaway app on macOS 27.3 showed both halves. A dead row therefore cannot make
`open` re-activate anything, and it cannot fake a launch: `verifyAppLaunch` and the migration's readiness
check both require the new pid to be registered as a Foreground app. What the original wait refused was
that row, and it stalled the installer and every recovery for 25 seconds before failing them; the one case it
covered and this does not is a live row whose process runs from a path outside the bundle (a bundle moved while it
ran, say). That row is ignored like a stale one: neither the wait nor the launch-conflict sweep
(`assertSafeAppLaunch`, which looks only for main processes beneath the bundle) counts it, so `open` starts the app
and the post-launch verification decides. A timeout names the pid that
is still running. When the wait's last probe is cut short by the little that remains of
its deadline, the wait reports what still held rather than that probe's time limit. Only a command handed less
than a second, and killed for running past it, gives way like this. A probe runs `lsappinfo` and
then `ps` on what `lsappinfo` left, so the budget that counts is the one the command that ran out
was given. A command that had a fair budget and still ran out hung, which says nothing about what
an earlier probe saw, so it is reported as a time limit, and any other inspection failure is
reported as itself, however close to the deadline. The helper then rechecks
launch conflicts and calls `open` on the exact bundle. It never directly executes the application
binary or requests a new instance with `open -n`.

An `open` exit status does not establish success. For up to 25 seconds per attempt, the helper
requires all of the following: the exact bundle and `com.mission-control.app` appear as a Foreground
application in LaunchServices; that PID is running rather than stopped, stuck in uninterruptible
launch, or a zombie; and Electron has written an acknowledgment bound to this attempt's nonce,
bundle, PID and process start identity after its main loop ran JavaScript in a loaded renderer.
The local startup page can acknowledge this even while the daemon is recovering. This proves launch
responsiveness, not that every SDK session or workflow has recovered.

An `open` failure or an unverified launch gets one retry, after stopping only a process carrying this attempt's nonce
and rechecking its executable and process identity before any signal. All bundle processes must
exit and old registrations must clear again. An unrelated process blocks retry and automatic
rollback; no stale PID or process-group number authorizes a signal. A second unverified launch
records a sanitized failure and follows the same guarded bundle/receipt rollback path. Success
is written only after verification. Backup retention, atomic bundle replacement and the helper
lock remain the owners of recovery. The personal-install migration path also uses LaunchServices
and checks registration alongside its existing nonce-bound pre-commit readiness acknowledgment.

`daemon.log` receives timestamped main-process entries for renderer `unresponsive` and
`render-process-gone` events, update dialog sends, renderer delivery, and actual answers. Dialog
entries carry kind and ID, not release notes or raw diagnostic payloads. Logging applies the
existing credential/path redaction and cannot prevent startup or an answer. No outcome notice is
auto-closed or suppressed as a relaunch remedy.

The replay policy requires an actual operator answer for both success and failure, including a
verified success already delivered to the renderer. Neither launch verification nor delivery
retires the saved outcome. The notice returns after a restart if the renderer hangs before the
operator can answer it.

These barriers prevent the observed competing-launcher update sequence and refuse to claim success
when the OS cannot launch the app. They cannot repair a system-wide LaunchServices fault, prevent an
administrator from introducing a new launcher after inspection, or guarantee that an already
launched app never becomes unresponsive. See [launch conflict recovery](troubleshooting.md#mission-control-is-not-open-anymore-or-an-update-relaunch-fails).

### Evidence behind this change

The October 13, 2026 incident had a successful bundle install and a separate unmanaged respawn job.
The exact event that first wedged LaunchServices remains unproven; concurrent launchers around
bundle replacement are a hypothesis, not an established macOS defect. Current host inspection
confirmed that normal Dock applications use Submitted launchd jobs owned by runningboard, so job
type alone cannot identify the fault. In the incident daemon log, `listening` precedes
`recovery_complete`. The latter is the workflow manager's recovery milestone, not renderer or
HTTP readiness. Current startup serves HTTP before background SDK restore completes. The roughly
100-second recovery interval and database size therefore do not establish the cause of the frozen
modal. No operator database was copied, mutated or benchmarked for this change.

The browser regression in `e2e/specs/update-relaunch.spec.ts` also runs against the exact
`e00afcc` helper for before/after evidence. It scripts the incident's competing launchd job,
unregistered window owner and stopped LaunchServices copy at the helper's injected OS boundary;
the helper, outcome file, main controller, presenter and browser modal remain real. The old
helper replaces the bundle and publishes success under those conditions; the guarded helper
refuses before replacement and displays the remediation. This is a deterministic reproduction
of the helper's unsafe sequence, not a claim to reproduce or explain macOS's system-wide wedge.

## Release identity

Release Please owns the version, the generated `CHANGELOG.md`, the `vX.Y.Z` tag, and the GitHub
Release. Configuration is [`release-please-config.json`](../release-please-config.json) with
[`.release-please-manifest.json`](../.release-please-manifest.json) bootstrapped at the `0.1.0`
already in `package.json`; [`.github/workflows/release.yml`](../.github/workflows/release.yml)
keeps a single release pull request current on the default branch. Merging that pull request is
the release: the tag and the GitHub Release follow from the next run. Never hand-edit
`CHANGELOG.md`.

The action authenticates with a short-lived installation token minted for the
`mission-control-release` GitHub App on every run. `RELEASE_PLEASE_APP_CLIENT_ID` is a repository
Actions variable and `RELEASE_PLEASE_APP_PRIVATE_KEY` is a repository Actions secret. The App is
installed only on this repository with contents, issues, and pull-request write access. The
organization policy prevents the default `GITHUB_TOKEN` from opening pull requests, so replacing
the configured App token with the default token makes the Release workflow fail on every push to
`main`.

Release Please does not fail when it cannot parse a commit subject. It omits that commit and can
exit successfully after considering zero commits, without opening or updating the standing release
pull request. [`pull-request-title.yml`](../.github/workflows/pull-request-title.yml) checks every
pull request title when it is opened, edited, synchronized, or reopened. The Release workflow
independently rechecks each first-parent commit added to `main` before it mints the App token. Both
gates use [`scripts/assert-release-commit.mjs`](../scripts/assert-release-commit.mjs), whose
accepted shape is `type(optional-scope)!: description`. Use `fix:` for a patch and `feat:` for a
feature; other lowercase Conventional Commit types are parseable but may not create a release on
their own.
The title workflow runs on `pull_request` and executes the validator checked out from the base SHA,
so a pull request cannot change the script that judges its title. It does not use
`pull_request_target`, which GitHub restricts by default on public repositories: a restricted run
ends in `startup_failure` with no jobs. The cost is that the workflow file now comes from the pull
request's merge commit, so a pull request can edit the workflow to skip the check. The job holds no
secrets and only `contents: read`, and the Release workflow still rechecks every subject added to
`main`. The check is not a required status check.

The first release was pinned to `v1.0.0` through the package's `release-as` setting. That one-time
pin was removed once `v1.0.0` published, so releases now resume normal version calculation from the
conventional-commit history. Leaving it in place is not a cosmetic oversight:
`release-as` forces the same version on every subsequent run, so with the manifest already at
`1.0.0` release-please proposes `1.0.0` again and no later release can be cut at all.

One equality is load-bearing and therefore enforced rather than assumed: the tag, `package.json`,
and both version fields in `package-lock.json` must name the same version.
[`scripts/assert-release-version.mjs`](../scripts/assert-release-version.mjs) proves it, and runs
both in the release workflow and in `ci.yml`'s `package` job, where it blocks a mismatched tag
from producing a dmg. A release the updater can compare against is exactly a release whose tag
equals the version the app reports. The accepted release-tag grammar is exactly a stable,
`v`-prefixed three-part version such as `v1.2.3`; bare versions, prereleases, and build metadata
are rejected because the install and update queries deliberately exclude prereleases.

Explicit source installations select stable releases from a filtered list:

```sh
gh release list --repo <owner/name> --exclude-drafts --exclude-pre-releases   --order desc --limit 1 --json tagName
```

The binary installer and desktop updater additionally require a complete ready manifest and both
published assets. The desktop consumer bounds release and asset pagination, excludes drafts and
prereleases from stable selection, and checks the accepted tag against the manifest commit.

Tags created by the release workflow are pushed with the short-lived App installation token, so
they start a new `ci.yml` run. That run executes the same Linux checks as a `main` push, plus a
`gates` step that fails when the tag and package versions disagree. It builds no dmg. `ci.yml`'s
`package` job builds an unsigned developer dmg and uploads it as an Actions artifact, but only
when run manually through `workflow_dispatch`, on the same pinned macOS image as the signing
producer. It never runs on a push: a job that ran only for tags once kept two stable releases
from being signed (see [release verification](release-verification.md#tag-ci-cancelled-by-a-retired-runner-2026-11-06-utc)).

The separate [signed distribution producer](release-verification.md) consumes successful
canonical push CI, publishes a signed/notarized ZIP and DMG under an immutable identity,
and uploads the ready manifest last. It also owns exact-SHA alpha prereleases. This path
pins the approved Apple team and remains gated on credential provisioning and real
signing/publication qualification. The desktop consumer uses only complete published identities;
publication never authorizes installation without the operator's update and restart decisions.

The historical [source release runbook](runbooks/release-verification.md) records clone-and-build
timings and failure signatures. The current [binary release verification](release-verification.md)
requires real signed old/new apps, detached replacement and recovery with host runtimes absent or
trapped. Browser and simulated publisher fixtures cannot qualify that signed journey.

See [Configuration and commands](configuration.md) for operating the app. Packaging and
build-surface rules are authoritative in the [Electron and build surfaces contract](agent-guides/change-contracts.md#electron-and-build-surfaces)
and [process-boundary guide](agent-guides/architecture.md#process-boundaries).


## Moving an existing system installation

Automatic relocation is enabled for eligible legacy managed system installations. A fresh
personal install defaults to `~/Applications/Agent Mission Control.app`.
The binary naming transition preserves the existing directory and scope; it takes precedence
over offering a new relocation. This section also describes recovery of existing protocol-1
relocation records. See [app-name migration](app-name-migration.md) for the current binary route.

An eligible legacy managed `/Applications` installation shows both locations before restart.
**Install and restart** accepts the update and move;
**Later**, Escape, and the backdrop change no installation policy. **Keep system installation**
records explicit system scope and continues in place. A failure to save that choice stops the
update. Explicit system/custom installations, untrusted receipts, unsupported target builds,
and an occupied personal destination do not relocate.

Older running helpers and builds with relocation disabled install enabled code in place first,
even when skipping a release.
The subsequent accepted update can move. The transition update may still need the existing
system-folder authorization; relocation and later personal updates need no elevation.
The same account's state home, database, tasks and sessions remain in place. The system app is
retained for other accounts and already-running agents; it is never deleted or replaced with a
home-directory symlink. Replace an old Dock shortcut with the personal app after completion.

### Recovery and existing integrations

Before the receipt commits, the target checks its packaged modules and native lock addon without
starting a daemon or agents. A failure stops the verified attempt-owned process, removes only
its owned target, and reopens the unchanged system app. Reopen the system app after an interrupted
pre-commit attempt to run recovery. Invalid records stop startup with a recovery message.
Launch intent is durable before spawning, and the target records its own process identity
before readiness checks. If neither process record is available after an interruption,
recovery preserves both bundles and refuses to relaunch the system app. Close the personal
app and reopen the system app after its launch record appears; if it never appears, inspect
the interrupted installation manually. A failed recovery records the original failure and
the recovery failure together when the state directory remains writable. This relocation
safeguard is unchanged by the [in-place recovery](#where-the-work-happens-and-why-it-splits)
scan, which applies only to in-place updates.

Receipt commitment is the recovery boundary. After that, open or reinstall the personal app;
Mission Control will not automatically start an older system runtime against potentially upgraded
state. A receipt renamed just before helper failure is recognized and completed forward. Stop an
old standalone daemon if the personal app reports that it still owns the runtime port.

**Personal installation committed; integrations need repair** means the bundle and receipt
are already at the personal location. **Retry integration repair** rechecks every surface,
including prior successes, and repairs unresolved owned entries without moving the app again. Only inventoried Mission-owned hook/MCP paths change. JSONC
comments, unrelated hooks, custom runtimes, environment settings, disabled registrations and
other MCP options are preserved. Custom configuration syntax and concurrent edits are left for
manual attention. Each edited file retains its original inode in a private sibling directory
named `<config>.mission-migration-<attempt nonce>`. Publication never replaces a file created
concurrently, and retries detect late edits to those originals. If a conflict is reported,
merge the preserved edit into the active configuration before removing that recovery directory
and retrying. After verifying the migration, those private recovery directories can be removed.
A custom CLI configuration home blocks automatic inventory so the CLI cannot
read one file while migration changes another. MCP paths are read back through the configured
harness adapter.
MCP inventory stores file identity and owned bundle path locations, with no credentials or
credential-derived hashes. Configuration adapters reread credentials from their existing owner
and preserve them there. Only the packaged MCP entry point and app executable count as owned
MCP paths; other arguments and environment values remain untouched. A file changed before its first repair requires manual reconciliation;
later retries verify the owned destination paths without overwriting custom values. Skills stay
with the daemon's existing enabled/disabled configuration and reconciler; resolve reported
conflicts in **Settings > Skills**. Login startup preserves its prior on/off setting and is
reported as pending when the platform cannot verify it. On macOS a nonce-bound cleanup launch
of the verified retained app removes its own login registration and exits before normal startup;
the personal app then restores the saved preference. It does not use Windows-only path/status
fields to claim macOS verification. Existing external sessions keep using
the retained satellites until new sessions are started.

### Transaction ownership and release verification

`scripts/install-migration.mjs` owns the versioned, private `install-migration.json` journal.
The detached helper holds `update-helper.lock.d` for preparation and the receipt commit.
The target writes a separate nonce/PID/start-identity acknowledgment and waits. Startup recovery
and post-start integration repair take the same lock after the helper releases it. Managed
installers share that lock, including unchanged legacy helper invocations. Successful repair
clears the private integration inventory; the next ordinary install retires the completed journal.

The receipt-deferred path uses the existing bundle-swap primitive in a private sibling directory,
then publishes its verified Contents into an exclusively reserved target. It does not add a
public installer flag. All detached dependencies are listed in
`scripts/update-helper-files.mjs`, copied with their relative layout, and checked by bundle smoke.

Packaged builds carry `missionInstallMigration.automatic: true` in `electron-builder.yml`.
Eligibility reads that flag from the installed source app and requires a supported migration
protocol in both source and target. Alpha mode selects the target commit; it does not override
the source's migration capability. Explicit system/custom scope continues to opt out.

The [Phase 2 packaged macOS exercise](plans/user-scoped-install/phase-2-automatic-update-migration.md#required-packaged-macos-exercise)
remains the regression checklist for legacy bootstrap, personal launch, login on/off across
restart, old Dock launch, pre-/post-commit interruption, integration retry, and later personal
update/rollback. A successful normal migration establishes only the paths actually exercised;
fixture and browser results do not establish the remaining operating-system behavior.

## Installed app name

New ZIP and DMG packages contain Agent Mission Control.app. The executable, bundle identifier
and state home retain their existing identities. See [app-name migration](app-name-migration.md)
for the source-update bridge, legacy/bootstrap compatibility, same-folder transaction and recovery.

## Owned integration runtimes

Electron's embedded Node runs shipped Mission hooks, MCP, statusline wrappers, Pi installation
checks and resume guards. **Settings > Setup > Runtime** reports the serving daemon rather than
inferring ownership from the connected window. External Node is an optional source/tool check.
See the [consumer inventory, repair behavior and R2 checklist](owned-runtimes.md).

## Native tray

The native tray subscribes to counts on `/events?report_counts=1` even when Voice is off.
The stream sends current counts on connect and sends updates when they change. While it is
unavailable, the tray reads `/api/report/counts` at 30-second intervals and keeps its last
reading if the daemon is unreachable. The stream and the endpoint use the same in-memory
counting logic as the full report. When an older daemon lacks both counts transports, the
tray displays **Session counts unavailable · Update daemon** and checks the health endpoint
for counts support before reconnecting.

### Inbox figure in the tray and the dock

With the `inbox-title-bar` [flag](feature-flags.md#shipped-flags) on (the default), the daemon computes the
Inbox figures with the same fold the dashboard uses (`src/server/inbox-figures.ts`) and adds them
to the counts as `inbox`: `asks`, `blocking`, `stillWorking`, `unreadReports`, `held`, and the
Board's whole-fleet `needYou` and `working` column counts. The counts stream recomputes them when
any fold input changes, including a stall, a snooze the daemon's sweep clears and a question it
wakes, so the tray stays current with no dashboard window open. A daemon that understands the
field advertises the `inbox-figures` capability on `/api/health`.

While `inbox` is present, the tray title and the macOS dock badge show `asks`, the number of asks
owed, in full: `100` stays `100`, where the title-bar mark shows `99+`. Both are empty at 0. The
tooltip and the menu's summary row read "6 to answer · 3 need you · 5 working". If the daemon could
not read its own Inbox dismissals or snoozes, `held` is true, the figure is the held fold's (session
control requests only), and the tooltip begins **Inbox held**. A dashboard that cannot read them
does not make the daemon held, so the two can differ until the dashboard's read succeeds.

With the flag off, or with an older daemon that sends no `inbox`, the tray keeps its session
counts and its need-you title, and the dock shows no badge. The dock badge is also cleared when
counts become unavailable and when the app quits.

## Desktop voice

On macOS, Electron main follows the daemon's voice events across dashboard minimize, hide and
reload. With the voice preview enabled, it reports the microphone permission and tray capability
every five seconds. A verified FluidAudio model, permission to use the microphone and the
packaged helper let the shell start one listener. A crash retries with increasing delays up to
five seconds. Switching voice off, losing the model or quitting stops the owned process. On
quit the shell waits for the listener before draining the daemon.

The shell identifies each speech-capable launch to the daemon. If a stop goes
unconfirmed for five seconds, it terminates that helper, escalates to SIGKILL after
two seconds if needed, and waits for the OS exit and daemon acknowledgement before
replacing it. The helper also exits when its supervisor pipe closes.
The pinned desktop endpoint forwards the speech stop, launch reports and per-job audio
and event routes. The development FluidAudio launcher uses the same supervision when
its launch service provides a credential. [Credential provisioning](storage.md#voice-supervisor-credentials)

The native tray retains the need-you count. While voice is on, left click toggles manual mute
in Always-on mode. In Push-to-talk, left click opens the dashboard. Right click opens
the menu with voice status and Recently Heard. For unread [held replies](voice.md#holding-spoken-replies-during-a-call-preview),
the title adds “N held” during the call or “N to play” afterward. **Held Replies** in the
menu opens the same popover as **Recently Heard**.

If the item is missing, check that the desktop app is running. A browser tab alone creates
no menu bar item. On a crowded menu bar, macOS can place the entire button offscreen while
the app keeps holding replies. Freeing space in the menu bar can bring it back without
restarting the app. The same queue is available under **Settings > Voice > Recently heard**
in the desktop app or a browser connected to its daemon.

The shell reports
`floating-windows` on macOS. The dashboard renders its existing card into a same-origin
window on the reserved pill or popover route. Its card clock and action handlers stay live
through minimize. The shell positions the pill on the pointer display and the popover under
the tray icon. Switching voice
off restores the standard image and click behavior. See [Voice addressing](voice.md).
