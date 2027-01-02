# Mission Control documentation

Mission Control's product reference is organized by feature below.

## Features

- [Feature Guide](https://teamupstart.github.io/mission-control/artifacts/mission-control-feature-guide.html):
  the whole product tour as one self-contained page, with screenshots from a running fleet.
  Published from `site/` - see [the site README](../site/README.md).
- [Product overview](overview.md)
- [Sessions and conversations](sessions.md)
- [Pi extension](pi-extension.md): tool bridge, lifecycle, identity, build and verification contracts.
- [Enterprise package recommendations](enterprise-packages.md) covers the per-harness JSON catalog and optional [Pi telemetry installation](pi-telemetry.md).
- [Dispatch, backlog, and task sources](dispatch-and-backlog.md)
- [Task shaping](task-shaping.md): shapers that supply context for a task, registered and dry-run through the API, behind the `task-shaping` preview.
- [Voice addressing](voice.md) covers spoken names, preview settings, routing a text capture to the operator queue, cancelling a pending message, and the in-memory Recently heard list.
- [Work units](work-units.md): one id shared by a plan task and its phase tasks.
- [Work streams](work-streams.md): named, colour-coded cross-repository groups of tasks and sessions, on by default behind the `work-streams` flag.
- [Recurring missions](recurring-missions.md)
- [Multi-agent ensembles](ensembles.md)
- [Residents](residents.md): long-running agents launched from resident profiles.
- [Copilot](copilot.md): Mission Control's built-in guide, its generated knowledge digest, its docs lookup tools and the always-on system resident that runs it, on by default behind the `copilot` flag.
- [Pipelines (external SDLC engines)](pipelines.md)
- [Archives](archives.md)
- [Attention, alerts, and away mode](attention-and-alerts.md)
- [Achievements](achievements.md): the built-in catalogue, levels, tracking and backfill, on by default behind the `achievements` flag.
- [Outcome ledger](outcome-ledger.md): one recorded learning outcome per finished task, its read-only routes and the contract headless mode reads, behind the `outcome-ledger` preview.
- [The Library and the Line](library-and-line.md)
- [Workflows, Personas, and session actions](workflows.md)
- [Workflows V2](workflows-v2.md): the new, simpler workflow engine, behind the opt-in `workflows-v2` preview.
- [Plugins](plugins.md): adding a plugin from a folder or Git link, approving its exact copy, updating it and going back, opening and writing plugin pages, and what a plugin can change and do in the background, behind the opt-in `plugins` preview.
- [Models, and per task kind dispatch defaults](models.md)
- [Foreman](foreman.md)
- [Work queues and backlog autopilot](work-queues.md)
- [Observability and telemetry](observability.md): what Mission Control can record about itself, and the local Grafana stack.
- [Primary actions and safe error telemetry](observability-actions.md): source semantics, operation coverage, privacy and recovery limits.
- [Grafana dashboards and demo](observability-dashboards.md): six provisioned views, exact cohorts, trace drill-down and isolated acceptance.
- [Analytical telemetry](telemetry-analytics.md): bounded cohorts, exact denominators, explicit gaps and coherent receiver queries.
- [Skills and settings](skills-and-settings.md)
- [Agent environment](configuration.md#agent-environment)
- [Managed repository plans](managed-plans.md)
- [Automatic settings snapshots](configuration.md#automatic-settings-snapshots)
- [Repository memory](repository-memory.md)
- [Agent setup for a repository](repo-setup.md): the deterministic setup check, Not now and Never per repository, and the contract the setup nudges build on, behind the `repo-setup` preview.
- [User interface](ui.md)
- [GitHub Inspector and shipping](inspector-and-shipping.md)
- [Worktrees and checks](worktrees-and-checks.md)
- [Storage](storage.md): disk use by category, backup and idle-cache limits, cleanup, and low-space warnings.
- [Running Mission Control at Upstart](upstart.md)
- [Configuration and commands](configuration.md)
- [Demo mode](demo-mode.md)
- [Security](security.md)

## Architecture

- [Architecture overview](architecture.md)
- [Session lifecycle](session-lifecycle.md)
- [Dispatch and runtimes](dispatch-and-runtimes.md)
- [Harnesses and terminal backends](harnesses-and-terminals.md)
- [Workflows, personas, actions, and ensembles](workflow-system.md)
- [Repository review workload foundation](repository-review-workloads.md)
- [Tasks, queues, and schedules](tasks-and-scheduling.md)
- [Database and migrations](database-and-migrations.md)
- [Event stream](event-stream.md)
- [Feature flags](feature-flags.md): flag core, live gates and the three-release lifecycle.
- [Background service](background-service.md): run the daemon and Foreman as per-user launchd jobs so headless mode works with the app closed.
- [Claude-session control](headless-mode.md): setup, diagnostics and recovery for the headless preview, the v2 mod that setup installs in place of v1, the step launcher and Claude's guarded `mctl run`.
- [mctl command line](cli.md): the reference for `mctl ls`, `mctl get`, `mctl resident create`, `mctl resident start` and `mctl resident ls`, `mctl open` (the hand-off to the dashboard), `mctl complete` and `mctl kill`, `mctl completion` (tab completion for zsh, bash and fish), how every command names options and targets, and the rules every `mctl` command follows.
- [Desktop shell and packaging](desktop-and-packaging.md)
- [Owned runtimes and integration repair](owned-runtimes.md)
- [Signed release production and verification](release-verification.md)

## Contributing and setup

- [Setup guide](setup-guide.html): install Mission Control, set this machine up from **Settings → Setup**, and keep the app current. Illustrated, for someone installing it for the first time.
- [Contributing](../CONTRIBUTING.md)
- [First-run setup](setup.md): clone to running checkout, plus the full verification suite.
- [Test suite process churn](runbooks/test-process-churn.md): measure how many processes the suite starts, and the fixture rules that keep endpoint security agents quiet.
- [Test temp directories](test-temp-dirs.md): the private temp root each test process gets, the sweep that clears crashed runs, and the cleaner for machines that already leaked fixtures.

## Support

- [Troubleshooting](troubleshooting.md)
- [Glossary](glossary.md)
- [Security policy and reporting](../SECURITY.md)

- [macOS app-name migration](app-name-migration.md): binary compatibility, the source bridge and recovery.
