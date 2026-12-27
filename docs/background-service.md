# Background service

By default the packaged app owns the daemon and Foreman as utility processes: closing the window keeps them (the tray app stays resident), but **Quit**, an update, a crash, logout or reboot ends them, and if the app was never opened nothing runs. The background service is an opt-in that runs both as per-user macOS LaunchAgents, so headless mode (the `mctl` CLI, the mod, schedules, Foreman) keeps working with the app closed or never opened.

Nothing registers a service by itself. The headless-mode flag never installs one.

Removal is complete only when both LaunchAgent files are gone and launchd confirms both jobs are absent. If either check fails, Settings shows **Unverified** and the app waits before taking over. Manual removal is recorded before the daemon acknowledges it. The removal worker saves any late failure in the same state directory, even when the daemon has exited. Run `mctl service status` to see which check failed. Once launchd is available, choose **Retry removal** without changing Headless mode or run `mctl service uninstall`.

## What is installed

Two jobs in `~/Library/LaunchAgents`, each running the app's own binary as Node (`ELECTRON_RUN_AS_NODE=1`):

| Label | Runs |
|---|---|
| `com.mission-control.daemon` | `dist/server/index.mjs` |
| `com.mission-control.foreman` | `dist/server/foreman-worker.mjs` |

Both start at login, restart after a crash (throttled to one start every 10 seconds) and stop with `SIGTERM`, so the daemon and Foreman get their normal graceful shutdown (30 seconds). `KeepAlive` is conditional on the app binary existing, so deleting the app ends the jobs instead of leaving a crash loop. Logs are `daemon.log` and `foreman.log` in the state folder. Uninstalling removes the plists and leaves state, token and logs. A job that will not stop keeps its plist and is reported, so a retry still finds it; restart and the updater's resume report launchctl refusals the same way. The jobs load into the per-user `gui/` launchd domain, which macOS creates only after a graphical login, so a first install on a Mac that has never had one (for example one reached only over SSH) is refused with a message saying to log in once at the console or over Screen Sharing and run it again. Installing again keeps the port and state home the installed jobs already run on for anything the shell does not name, so a re-install from a fresh terminal does not move the service to the defaults. `mctl service install` and `mctl setup --service` always print the disclosure, with or without `--yes`. A rollback keeps the plist of any job that will not stop. A failed install boots out what it loaded and restores the plists it replaced, so it leaves nothing registered. The state home is always written as `MISSION_HOME`, including when it came from an older variable name.

## Commands

```sh
mctl service install --yes [--replace-legacy]   # prints what will run; nothing is installed without --yes
mctl service status                              # exit 0 loaded and healthy, 3 not installed, 1 otherwise
mctl service restart
mctl service uninstall
mctl setup --service --yes                       # fresh CLI-only machine: install and start, then run setup
```

`mctl service` works from the packaged app's `mctl` only. A source checkout is refused.

The same controls are in **Settings > Setup > Background service**. Enable **Headless mode** in Settings > Feature flags first. Installing always needs confirmation. Turning off the service alone leaves terminal dispatch enabled. Turning off Headless mode, including with `mctl setup --off`, removes both owned jobs. Check `mctl service status` if the app does not reconnect.

## Consent

Installing says, and the person agrees to, this: the daemon and Foreman start at every login with no window open; Foreman and schedules can start agents and spend model tokens unattended according to the autopilot and schedule settings already chosen; where the logs are; how to remove it. The service itself changes no Foreman or schedule setting. macOS adds its own background item notice.

## How the app behaves with a service

- **Attach.** Before loading or restarting a registered job, the desktop checks the daemon's Headless mode flag. When it is on, the desktop attaches to the service, leaves healthy jobs running and can load missing jobs. **Quit** only closes the app. When it is off, the desktop removes the owned jobs and waits for a verified handoff. If the daemon is unreachable, the desktop reads the saved Headless mode setting from the registered state directory using a read-only database connection. A readable older database with no feature-flags row uses the default, Headless mode off. An unreadable database or invalid setting cannot authorize activation. Restart recovery waits for both job PIDs to change and for the new daemon to answer health checks. A daemon or Foreman started by the service ends itself (through the normal `SIGTERM` path) within about 15 seconds of its app binary disappearing, so moving the app to the Trash does not leave unattended jobs running; `KeepAlive` then stops launchd starting them again. The app reads the port and state home from the installed plist when its own environment names none, so a service installed with a custom `MISSION_PORT` is still found when the app is opened from Finder. If the service never answers, a dialog offers **Restart service**, **Turn off service and run in the app** or **Keep waiting**; it acts through launchd directly because the Settings controls need the daemon that is down. Turning it off removes the plist and the app then starts its own daemon and Foreman.
- **Installing while open.** The app watches both installation and removal throughout its lifetime. Installation registers Foreman first and the daemon last. If startup takes longer than the initial wait, Settings keeps checking and clears the notice when the service becomes healthy. After both jobs load, the app drains its own processes and attaches. The state lock prevents two daemon writers and the Foreman lease selects a single active worker.
- **Removing the service.** Settings accepts the request before launchd finishes. If the answering daemon is itself a service, a detached helper survives its shutdown. It checks Foreman first, then the daemon, and removes each owned plist only after launchd confirms the job is gone. A failure keeps the remaining registration for retry. At cold startup the desktop checks both launchd labels even if the daemon plist is missing. A denied check delays app ownership until verification succeeds. A legacy daemon plist is preserved, and any separately owned Foreman job is still removed. The app waits for the jobs and old endpoint to disappear, starts a fresh daemon and Foreman, and checks daemon health. Closing the app during a handoff never asks it to start replacements.
- **Dispatch.** Shutdown closes admission before tearing down the SDK. Tracked operations have a bounded window to settle. Work eligible for backlog returns there. A manual launch that cannot queue stays visible for retry after reconnect. Check the task before submitting it again.
- **Restart.** Settings and `mctl service restart` signal running jobs with SIGTERM so the daemon can drain. KeepAlive starts replacements. The CLI requires a live daemon to confirm Headless mode is enabled before loading or signaling either job. If the daemon is unreachable, open Mission Control to recover or run `mctl service uninstall`. Settings remembers both original PIDs across the daemon restart. Settings and the CLI wait for two replacement processes and a health reply naming the replacement daemon. A timeout leaves the restart unconfirmed. If verification fails, check daemon.log and foreman.log, retry, or turn off the service to use the desktop processes.
- **Without a service** nothing changes: the app adopts a compatible running daemon and owns the processes it started.
- **Two start-at-login switches.** The tray's **Start at login** opens the app window. The service starts the daemon and Foreman with no window. They are independent.
- **Voice.** While the app is open, a [private desktop connection](voice.md#listening-from-the-desktop-app) supplies the service with the public verifier for push-to-talk and speech. The private key remains with Electron. Product-issue Report and session-control authorization still require a utility-process parent port.

## Updates and rollback

The service's two jobs run the app's own runtime from inside the bundle, and launchd keeps them alive, so neither the wait for the bundle to empty nor the wait for the daemon port can succeed while they run. Every way an update is installed therefore stops the service first and starts it again from whichever app is installed afterwards. That covers the in-place, rename and relocation installs, whether run by the detached update helper, by the command-line installer (`scripts/install-binary.mjs`) or by startup recovery, and the older direct-swap path.

The install transaction (`scripts/install-migration.mjs`) does this in a fixed order, and records it in its journal as a `service` record (`state` and the `jobs` it stopped):

1. After the app exits, and before any wait for the bundle or the daemon port, it stops the service (Foreman, then the daemon) and durably records which jobs it stopped. This is the only step that asks launchd what is installed. A job that will not stop fails the attempt, and the message names it and says to turn the service off, retry the update and turn it back on.
2. Once the new build is in place, and before the new app launches, the recorded jobs start from it, so the app attaches to a running service. The jobs follow the app: a plist that names another app's binary is rewritten for the new one, keeping the port and state home it already had. A new app with no matching binary leaves the configuration untouched. The service is recorded as restarted from the new build before launchd is asked, so a crash in between cannot leave a service running that nothing knows about.
3. **The new app's startup check accepts that one daemon on the port, and only that one.** Readiness and recovery's port wait accept a daemon only when the journal records a restart from the new build, the pid answering `/api/health` is the pid launchd runs for the daemon job, and that process runs from inside the new app. Any other daemon on the port is still refused.
4. If anything fails after the restart (for example the new app never confirms readiness), the recorded jobs are stopped again before the rollback waits on the bundle, the previous app is restored, and the service starts from the restored app before the previous app reopens. A bundle that never empties still gets its service back before the previous app reopens. A restore or a recovery stops only what its own attempt recorded and never asks launchd what is installed; with no service installed nothing is restarted and launchd is not asked.
5. Crash recovery: an attempt that did not commit stops the recorded jobs, restores the previous app and starts them from it. A committed attempt leaves a running service alone, loads only a job that is missing, and never restarts a healthy service.

A journal whose `service` record names a job that is not one of the service's two labels, or an invalid state, is refused.

The command-line installer asks the person to quit the app, stops the service, then waits for the bundle. It lets go of its probe of the state lock before either app's service starts, so a restarted daemon can take the lock.

The update's launch preflight does not count the service's own two jobs (our labels, carrying the ownership marker) as a launch conflict; any other launchd job that starts the app still refuses the update.

**Self-healing.** If the service ends up stopped after any update outcome (a commit, a rollback, or a crash between stopping and recording), it is running again as soon as the installed app opens: the shell attaches, loads any job that is registered and not loaded, and, when the app the jobs name no longer exists (the app was renamed or moved), points them at the app that opened first, keeping their port and state home. An app never takes a service over from another app that still exists.

**When something still holds the bundle.** A bundle wait held by the service names it: "the background service daemon" or "the background service Foreman worker running under launchd", with the advice to turn the service off, retry the update and turn it back on. The service's processes are identified by the ownership marker in their environment. That environment is read only to test for that one marker and is never stored, logged or shown. Any other script on the bundled runtime whose parent is launchd is described as "whose parent is launchd", never as "whose parent already exited", which stays for workflow checks and app helpers. The waiting message carries no scheduler state, and the progress dialog redraws at most once every two seconds, always ending on the latest text. A person's request to show progress is never delayed.

Service steps never fail an update after the swap: one that cannot restart is logged and the app, or `mctl service restart`, recovers it. Database migrations remain the hard limit on rollback, as in [database and migrations](database-and-migrations.md); nothing here makes rollback after a migration safer.

**Which builds have this.** Each installed build installs the next one with its own updater, so this takes effect only for an update performed by a build that already contains it. A service turned on by an earlier build needs no reinstall: its installed configuration is reused, keeping its port and state home. A user on an affected alpha build with the service on does one thing, once: turn the service off, update, and turn it back on.

## The preview flag

Headless mode (`headless-mode`) controls terminal dispatch, service installation and restart. The old `background-service` override is retired. The existing Headless mode choice wins even when the switches disagreed. A daemon started by the packaged app or launchd reconciles owned jobs on startup and when the flag turns off. The app never infers consent to install from a flag. Status and removal remain available while disabled.

Settings, the desktop and the CLI check the state directory and port of both jobs before restarting. The CLI also checks that the daemon answering for the flag has the PID reported by launchd. On platforms without launchd, `mctl setup --off` changes the setting without attempting macOS service cleanup. If they differ, check the shell overrides before retrying. Both CLI install commands require `--yes` and enable Headless mode through the daemon. A lock covers registration and the flag write so startup cannot race a fresh CLI install. If that first write fails, the CLI tries to remove the new jobs and reports any remaining cleanup. Before acknowledging a disable, the daemon records pending removal in the state directory. A replacement daemon resumes that work even if Headless mode is back on. Only verified removal clears the request. When the service removes itself, the detached worker holds the service lock through the final launchd checks and plist deletion, even after the daemon exits. Use the consent dialog or an explicit CLI install again.

## Cohorts

| You are | What happens |
|---|---|
| Electron app only | Nothing changes until you opt in under Settings > Setup. |
| Headless flag on, v2 mod installed | Flag, mod and keybindings are untouched. The Foreman background service row reads Not installed; install it from Settings > Setup or `mctl service install --yes`. |
| Fresh CLI-only (app on disk, never opened) | `mctl setup --service --yes` installs and starts the service, so the daemon runs with no window ever opened. |
| `npm run install-service` user | The legacy job (`com.mission-control.daemon` from a clone, no Foreman) is detected and shown as **Legacy job**. Installing refuses until you pass `--replace-legacy`; then it is booted out and replaced. Run `mctl service install --yes --replace-legacy` in a terminal: a legacy daemon was not started by the packaged app, so Settings cannot say which app to register and its Install button is disabled. Replacing from Settings works only when the app itself started the daemon that is answering. Older `com.fleet-control.daemon` and `com.ai-harness.daemon` plists are replaced only when they are recognisably this product's own earlier job (they run `start-service.mjs` or the server entry) and `--replace-legacy` is given. Any other plist at those labels, and any plist at our labels that Mission Control did not write, refuses the install and is never booted out, replaced or removed. |

## Doctor

`mctl doctor` and the sub-menu row (check id `foreman-launch-agent`) report **loaded and healthy** only when both jobs are loaded in launchd and the daemon answers `/api/health`. Installed-but-unloaded, a gone app, a legacy job, a job that is loaded but has no process (**Not running**) and a daemon that does not answer each warn with the fix. Health counts only when `/api/health` names the pid launchd reports for the daemon job (an answer without a matching pid does not count), so the app's own daemon on the same port does not make the service look healthy. Reading the service never needs the flag.

## Testing

`MISSION_LAUNCHCTL_BIN` replaces the `launchctl` binary. The unit tests (`test/background-service.test.ts`) and the browser spec (`e2e/specs/background-service.spec.ts`) use a fake so nothing touches the real launchd. By default no test can reach it: the unit-test preload and the Playwright config point it at `/usr/bin/false`, and `realLaunchctl` refuses inside a test worker that names no fake, so a test that runs the update helper with its real operations cannot stop a developer's live service. A spec that scripts launchd names its own fake and keeps working. The install transaction's handling is pinned in `test/service-install-transaction.test.ts` and `e2e/specs/update-background-service.spec.ts`.
