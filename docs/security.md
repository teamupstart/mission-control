# Security

The daemon binds to loopback only, and every data endpoint (`/api/*`, `/events`)
additionally requires a loopback `Host` header so a web page you visit can't reach
it via DNS-rebinding - a defense that matters now that dispatch can launch agents
(effectively RCE) and reads leak task prompts, repo paths, and transcripts. Hook,
statusLine, OTLP metrics (`/v1/metrics`), pipeline events (`/ingest/conductor`) and MCP
ingress are authenticated with a
per-machine token in `~/.mission-control/token` so other local processes can't spoof
session, task, or cost-estimate state. Pipeline ingest carries a second gate on top of the
token, because its producer is a plugin running inside another program: a pushed event
naming a repository the operator has not switched on in Settings is counted and dropped
rather than stored, so the push path cannot start observing a checkout that consent did not
already cover. Within a consented repository it may only address runs that exist: a pushed
`slug` is checked against the worktrees the engine is actually driving, because the event
ledger is bounded by retiring rows with the runs a pass enumerates, and rows filed under a
slug no pass can produce are rows nothing would retire. See
[Pipelines](pipelines.md#the-route). Cost datapoints arrive carrying `user.email`,
`user.account_uuid`, `user.account_id` and `organization.id`; the ingest reads four
attributes and discards the rest before anything is written, so none of it reaches the
database. Session and task
actions (send / rename / focus / kill, dispatch / cancel / complete) are localhost-only.

Managed Pi project trust uses this same local control boundary. The shared answer flow
refuses trust answers attributed to Foreman; its `by` field records the cooperating caller,
not an authenticated human identity. It does not isolate trust from other code running as
the operator's OS user, which can also modify Pi's own trust store directly. Pi remains the
sole owner of that store.

Two subsystems act outside this machine, and both are off until you separately arm them
and name the repositories they may act in: the [GitHub Inspector](inspector-and-shipping.md#inspector-automated-pr-review),
which comments on pull requests under your GitHub account, and
[YOLO mode](inspector-and-shipping.md#shipping-yolo-mode), which merges them. Their allowlists are deliberately
separate - trusting an automated reviewer to comment in a repo is not the same act as
letting it push to that repo's base branch.

A configured [task source](dispatch-and-backlog.md#task-sources-pulling-work-into-the-backlog)
may also **write to its own upstream**, and it is off on the same terms. Its three
[write-back](dispatch-and-backlog.md#writing-back-to-the-source) switches ship off per
source, are re-read at delivery as well as when the work is observed, and reach only the
items that source itself swept. Nothing about writing relaxes a rule that governs reading:
the same credential the sweep uses does the write, no new token or host is introduced, and
every egress guard the read path applies applies here unchanged.

## Voice routing

Voice is available by default. Ambiguous speech stays local for manual selection until you
explicitly turn on **Voice addressing** or choose [Allow model routing](voice.md#the-model-step).
This applies to both key providers and the signed-in routing job, including after an upgrade.
Each model asked receives the spoken sentence
as text. To resolve an unclear name, it receives the candidate names and compares their sound.
Task titles and resident descriptions stay out of the request. To distinguish a split from a
mention, it receives the first and later names and the location of the later name in the
sentence when available. For a spoken answer to a card, it receives the card question, the
offered option labels and any option details. Session transcripts and files stay out of these
requests. Audio stays with the listener.

- **A decision model** (OpenAI Decisions or Jev) receives it over HTTPS when one is in use.
  After opt-in, **Automatic** can use `OPENAI_API_KEY` or `TYPESAFE_API_KEY` from the
  daemon's environment if neither key was saved in Settings. Settings names the provider in
  use and says what is sent to it, so a key picked up from the environment is not hidden. Choose
  **Off** there to stop it; nothing is sent to either provider while it is Off, whatever keys
  exist. A provider chosen by name is only ever sent its own key. The daemon rejects HTTP
  redirects from the provider or its configured gateway. A gateway must use HTTPS unless its
  address is loopback, where plain HTTP is allowed for a local stand-in. Gateway URLs may include
  a path prefix. Query strings and fragments are rejected.
- **The `voice-routing` job** can use signed-in Codex with tools disabled after opt-in,
  including when there is no key, **Decision model** is **Off**, or the key provider fails.
  Turn **Voice addressing** off in **Feature flags > Advanced** to stop both paths and Voice.

[Conversation routing](voice.md#conversation-routing) needs a separate, machine-local
opt-in in **Settings > Voice > Listening**. Sessions and settings restores cannot
grant it. After a heard guest alert, a plausible switch can share the current words
and anonymous choices in alert order. The request excludes review content, roster
metadata, prior dialogue and audio. A name spoken in the utterance is part of that
text. Provider errors can fall back to eligible signed-in Codex within the same
deadline. Decision model Off disables this lookup including fallback. The Always-on
pause check has separate consent and usage. Turning conversation routing off cancels
the lookup, discards held words and returns to the original session if available.
A submitted answer follows the existing review history policy.

### Automatic Inbox summaries

When [Focused Inbox](attention-and-alerts.md#focused-inbox) (`focused-inbox`) is enabled,
`ui.inbox.automaticSummaries` defaults on with an explicit operator-only opt-out in **Settings >
Inbox** and at first exposure in the Inbox. It is separate from spoken routing consent and
private announcement wording:

- **Strict original-provider pinning.** At Reply verification, each harness capability verifies
  that the session is a daemon-managed embedded (`sdk`) Claude, Codex, or Gemini session launched
  directly from the daemon environment (with no conflicting saved agent-environment overrides for
  that provider's auth, config directory, or endpoint), checks the turn's generation metadata, and
  hashes the provider and account/endpoint scope into an opaque digest (`provider_provenance`);
  raw credentials, API keys, and endpoint URLs are never persisted or sent to the browser. Before
  running `inbox-summary`, the daemon rechecks that every eligible Reply shares the exact same
  verified provider and live daemon digest, that no conflicting saved agent-environment override
  was added, and that the provider's active transport proves an isolated, tool-free, non-persistent
  call (Claude SDK/print with `persistSession: false` / `--no-session-persistence`, Codex `exec`
  with `--ephemeral` and `history.persistence="none"`, or Gemini Gen AI SDK). Terminal sessions
  (whose shell environment the daemon cannot inspect), Pi sessions (which use Pi's own auth store),
  Factory Droid sessions, mixed/proxied routes, and non-isolated transports stay on the local
  preview without cross-provider fallback.
- **Activation boundary and bounded input.** A durable activation epoch prevents pre-activation,
  legacy, or pre-opt-out Replies from being sent retroactively on enable, restart, restore, or
  unmute. Only sanitized written Reply bodies and temporary source ordinals (2 to 12 complete
  Replies, up to 24 KiB combined) are sent; transcripts, Reports, attachments, questions, forms,
  audio, request markers, validated `<spoken>` blocks, and locally detected secrets stay out.
- **Extractive validation and ephemeral storage.** Before caching or publishing, the daemon checks
  every returned paragraph verbatim against the live snapshot and requires all distinct updates
  and corrections intact. Summaries live only in bounded daemon memory (at most 100 groups, 4 KiB
  each), never in SQLite, backups, persistent browser storage, or diagnostics. Diagnostics record
  only counts, safe reason codes, runner ids, and latency. Opting out aborts in-flight jobs and
  clears derived text immediately, though text already sent to a provider cannot be recalled.

### Saved voice decision keys

The daemon stores keys saved in Voice settings in `<state home>/voice/decision-key.json`.
The file has mode `0600` and its directory has mode `0700`. The keys stay outside SQLite
and are excluded from both database and settings backups. The daemon never logs a key or
returns it in a response, including when it rejects a key. It discards provider error bodies.
Removing a saved key deletes that provider's entry from the file. If the existing file cannot
be read or parsed, saving and removing keys both fail and preserve its contents.

## Public product issue reporting

Product reports are public GitHub issues. The user can request a draft directly or launch the
built-in Bug Fix Inspector to request drafts for confirmed defects throughout that run, including
scheduled passes. The tool shows each daemon-derived draft in an `input` review and calls the
mutation route only after a human selects **Submit public issue** for that draft.
Dismissed, orphaned, moved-to-chat, free-form, malformed, and non-human review answers publish
nothing.

The dashboard's [Feedback form](ui.md#report-product-feedback) publishes from one **Report
publicly** press or Cmd+Enter / Ctrl+Enter. The context-isolated Electron preload captures the
trusted input event through a capability claimed once as the authorization module loads and
retained only in that module's closure, outside the React hot-refresh boundary. The dialog requires a
trusted native input event before it uses the capability with the current preview's request id and
draft identity. Synthetic clicks and key events, implicit form submits,
and page scripts without that capability cannot arm a report. The shell accepts the request only
from the main
dashboard web contents, with the preload requiring a trusted click or non-repeating,
non-composing Cmd+Enter / Ctrl+Enter still in dispatch.
A held press remains valid even if Chromium's transient user activation expires before release;
synthetic clicks and calls after dispatch ends remain refused. It shows no
second dialog. The daemon then asks
the shell to consume that exact request id and draft identity over the private utility-process
port. An authorization is short-lived and single-use, so another loopback process can preview and
call the confirmation route but cannot produce the private reply that mints a grant.

The daemon keeps preview and mutation separate internally. Previewing never returns a publish
token. After the shell authorizes the Report action, the daemon mints a grant pinned to one report
opening and exact derived content, valid for two minutes, and single-use. Re-deriving target,
labels, source, environment and body at submission prevents a configuration change between
preview and publication from sending content the form did not show. The request id and submission
claim prevent double-clicks and replays from creating duplicate issues.

**Dashboard reporting outside the desktop shell publishes nothing.** A standalone browser or adopted daemon
has no private utility-process channel, so preflight reports that the report must be opened in the
desktop app. It never falls back to an HTTP value that another local process could reproduce.

The agent path is separate and token-guarded, and requires an active session. `report_product_issue` previews through MCP and waits for a human-submitted `input`
review before it publishes. There is no MCP path that publishes without that review. The preview
does not mint a dashboard grant. An agent that has searched a repository for duplicates can pass
`expectedTarget`. A mismatch with the daemon's preview stops the report before the approval request.

Screenshots use daemon-issued upload locators, never caller-supplied filesystem paths. The daemon
resolves every locator again immediately before publication, refuses symlinks and paths outside
its upload store, re-sniffs the bytes, and enforces five-image, 10 MB per-image, and 25 MB aggregate
limits before constructing one repeated `--attach <absolute path>` pair per image. The shipped
adapter accepts PNG, JPEG, GIF, and WebP only, even though GitHub CLI also supports video and SVG.

The daemon owns the destination, the fixed type and triage labels, and the dashboard or agent
source label. Requests cannot supply routing metadata. The destination defaults to
`teamupstart/mission-control`; the optional environment override accepts only one exact
`owner/name` value and cannot be changed per report. The issue body contains only reporter-authored
details plus an allowlisted Mission Control version, OS family, architecture, browser or Electron
client value, and a versioned marker. Mission Control does not collect logs, paths, session text,
tokens, account data, or other process environment for a report.

Issue creation uses the installed `gh` binary and its existing authentication. Mission Control
stores no GitHub token and sends the body on standard input instead of the process argument list.
Screenshot publication requires stable GitHub CLI 2.99.0 or newer. Older versions keep text-only
reports available and cannot receive attachment arguments. A non-zero CLI result without an issue
URL is safe to retry after correction for a text-only report. Released GitHub CLI 2.99 was verified
to return non-zero after a partial upload while printing the created issue URL on stdout and the
upload error on stderr. Mission Control accepts that URL only when its issue path matches the fixed
target repository, reports the issue as created with a warning, and never invites a duplicate
retry. A timeout, signal, attachment failure without a matching target issue URL, or success
response without that URL is reported as unknown and blocks another submission for that opening.

Reporting a product issue creates no repository, labels, schedule, or task source. Those remain
operator setup steps. The upstream attachment monitor remains enabled until this implementation's
pull request has merged; only a later checker may then archive its history.

[Archives](archives.md) are local files under `~/.mission-control/archives`, and
Mission Control never sends one anywhere. Three properties keep them from becoming a way in.
A bundle copied into the library is untrusted input: its manifest is validated for version,
generated identity, path containment, size limits, and digests before a row is written, and
nothing in it may authorize a path - the daemon generates every path it opens from an archive
key it decoded itself, and re-verifies containment on every read. An archived report may not
execute or fetch: a non-executing HTML parser - run with scripting disabled, so `<noscript>`
content is checked as the markup a JavaScript-off browser would act on - refuses scripts,
event handlers, forms, frames, embeds, meta refresh, SVG animation that could rewrite a
checked attribute, protocol-relative URLs, every URL scheme in every slot the browser fetches
on its own (including `ping` and everything inside stylesheets), and any relative link that
leaves the report directory. It also refuses anything that would re-root relative resolution -
`<base>` and `xml:base` - because a contained-looking reference under a moved base is a
request the containment check cannot see. What it does allow is an `http(s)` link a person
CLICKS, because that is the boundary the rest of this paragraph is drawn on: opening an
archive somebody sent you must not make a request, and a link makes none until you follow it,
in your own browser, to an address it shows you.
Artifact bodies are served as attachments with `nosniff` and a `default-src 'none'; sandbox`
policy rather than rendered on the daemon's origin, streamed from the handle the containment
check opened rather than reopened by name. And a
producer label in a foreign manifest is a descriptive claim, never an authenticated identity;
there is no signing and no trust badge.

What that does not cover is the content itself. Mission Control does not encrypt the scout
library, an archive can hold whatever the investigation touched, and a synchronised folder
takes its contents wherever it goes. Deletion is explicit and local.
## MCP task reads

The read-only backlog MCP tools `list_tasks` and `get_task` use the same daemon-token
boundary as task creation and editing. They read saved task configuration and durable pull
request references, including completed tasks. They do not expose session transcripts or
private session state and do not require the session-control grant below.

The `cost_report` tool (`POST /mcp/cost/report`) needs the daemon token and no session identity, and
it changes nothing. Any session can read cost for every repository, with links to pull requests. It
never returns titles, conversation text, or the ids of tasks and sessions.

Task cancellation (`cancel_task`, `POST /mcp/tasks/cancel`) uses the same daemon-token boundary
as task creation, dispatch and deletion, without a **Control other sessions** grant. See
[task cancellation](tasks-and-scheduling.md) for cleanup and assigned-session behavior.

## Delegated session control

The per-session **Control other sessions** grant is opt-in and held by the Registry for the
current daemon run. Its identity includes the process, native conversation id, working
directory, work episode and task. Exactly four things create a grant. Three are trusted clicks in
the desktop dashboard: the session's own control menu, **Accept** on the session's own
ask for control (see [Session control requests](#session-control-requests)), and the **Launch**
click for a resident profile whose pinned revision turns **Control other sessions** on (see
[Resident launch grants](#resident-launch-grants)). The fourth is the operator's explicit
`mctl resident start --control-sessions` for such a profile, which needs the machine token and
the headless-mode preview (see [Resident launch grants](#resident-launch-grants)). Dispatch
defaults, a launch from any other surface and session-control tools cannot create one; a tool can
only ask. Resetting or
replacing that identity revokes it.

Copilot, the built-in guide, never holds a session-control grant. Its supervisor launches it,
never a desktop click, and its profile turns **Control other sessions** off. The daemon refuses
every session-control tool from Copilot's session with `copilot_tool_not_allowed`, including
`request_session_control`, so it cannot even ask. Copilot can still act on tasks, schedules and
settings when you ask, but never on a daily wake. See [Acting for you](copilot.md#acting-for-you).
On Claude Code its harness's own tools are removed, except tool search (`ToolSearch`), which only
loads the definitions of its connector tools on demand and is refused on a daily wake. On its Codex fallback they stay, inside a
read-only sandbox with no network and no approvals, which the launch checks before Copilot's first
turn. A shell there can read the machine token but cannot reach the daemon with it. Codex's tools
that reach outside a sandbox by design, such as the browser, computer use, apps, plugins and web
search, start switched off and are checked off before the thread opens; one that starts anyway
stops the session. See [Model fallback](copilot.md#model-fallback).

Copilot's read-only environment tool (`copilot_get_daemon_environment`, `POST /mcp/copilot/environment`)
exposes only a closed, Zod-validated allowlist of daemon-host facts and never iterates
`process.env`, spawns subprocesses, or reads secret files such as `FACTORY_API_KEY`, `token`, or
`voice/decision-key.json`. Access is limited to Copilot's own restricted MCP server on operator
turns, and when invoked its allowlisted answer enters Copilot's conversation context sent to its
configured model provider (Anthropic or OpenAI). See
[Reading the daemon environment](copilot.md#reading-the-daemon-environment) for the schema,
allowlist, gating, and telemetry exclusion contract.

The delegated session-control MCP read/action endpoints require both the machine token and the existing signed
Registry session credential. A public session id, working directory, task credential, or
machine token alone cannot select a controller. The daemon checks the current grant and
live credential binding on every request, then translates a closed set of typed operations
into the same handlers the dashboard uses. It verifies review ownership before resolution,
retains item ownership and revision guards, and stamps the controller's identity itself.
Delegated review and prompt attribution is attached to the exact in-process request after
verification, never accepted from HTTP headers or a `by: "session:..."` body. Direct answer
routes retain their human/Foreman grammar. A delegated answer that sends a form's selections
without response text has that text written by the daemon, in the same wording the dashboard
sends, so the asking agent reads the options that were chosen rather than "(no answer given)".
Text the controller wrote is delivered as written. Delegated single-option selections require the
request id returned by the target read, so an identical option on a replacement prompt does
not accept a stale answer. Message routes likewise reject a caller-supplied `origin: "session"`;
only the verified internal request receives the delegated message label.
The delegated `complete` action resolves the task from the target's live session, never from a
caller-supplied id, and calls the dashboard's task completion and session stop routes in that
order. It carries the completion confirmations only when the controller sets them explicitly.
Changing the grant requires a trusted click on the desktop dashboard's session-control menu. A private
preload capability arms the exact session id, desired setting and one-use request id in the
Electron shell. The daemon consumes that authorization over its private utility-process
channel and rechecks the conversation identity before applying it. Authorizations expire
after 15 seconds and cannot be replayed. Headerless local HTTP, forged browser headers,
the shared machine token and signed agent credentials cannot create a grant.

The standalone browser dashboard cannot change this setting. A desktop app that adopted
an independently launched daemon also refuses changes, because it has no private channel
to that daemon. Stop the standalone daemon and reopen the app to use the menu.

Direct workflow decisions use the same private desktop channel. A trusted **Record decision**
click authorizes the exact run, request ID, and decision text once, for 15 seconds. A local API
request without that authorization cannot add an operator decision. A daemon without that channel
reports `workflowDecisionChannel: false` on `GET /api/health` so the dashboard can say so before
Submit. The field only changes what the dashboard says and asks. It never marks anything verified:
the daemon confirms every request itself.

The two routes refuse differently without the channel. An inbox answer
(`POST /api/reviews/:id/resolve`) that names a request ID is refused with 409
`workflow_decision_channel_unavailable`, and the dashboard offers to send it to the session without
recording a decision. **Record decision** (`POST /api/workflow-runs/:id/record-decision`) cannot
obtain its authorization, so it answers 403 and says to record the decision from the desktop app
using its own daemon.

### Session control requests

`request_session_control` lets a session ask for its own grant. Asking and accepting are separate authorities:

- **The ask.** `POST /mcp/session-control/requests` requires the machine token and the signed
  Registry session credential, so the asker is always the verified caller and never a body id.
  It records one pending ask per session, bound to the same identity the grant binds, and draws
  it in the attention inbox. It grants nothing, and a long-poll route answers only the session that
  asked.
- **Why it is not a review.** A review settles through `POST /api/reviews/:id/resolve`, which the
  dashboard, Foreman and a session holding the grant (`control_session` `resolve_review`) all use,
  and whose `human` check is a context check rather than authentication
  ([Inbox card answers](#inbox-card-answers)). An ask settled there would let
  one agent grant itself or another agent authority, so an ask has no review, no review id and
  no action in `control_session`.
- **The accept.** The card's **Accept** arms the private trusted click exactly as the menu does,
  for that session and `enabled: true`, and sends the existing grant with the ask's id as
  `controlRequestId`. The grant route refuses an ask the session no longer holds before it
  consumes the click, and checks it again after, so a stale card cannot grant a conversation
  that never asked. Every refusal above applies unchanged. The ask settles `granted` only by
  observing the grant, whichever surface applied it.
- **The decline.** Declining only removes an ask, so like a revoke it needs no click, but it
  still refuses tool, agent-credential and agent-actor callers.

An ask expires when its conversation changes, its session ends or the daemon restarts. The limit stated below applies to it unchanged.

### Resident launch grants

A resident profile's **Control other sessions** setting is off by default and grants nothing on
its own. It lets the operator's **Launch** or **Restart on new profile** click in the desktop
app give a resident run the grant above. Restart authorizes the replacement launch, never
copies the old run's grant.

`mctl resident start <profile> --control-sessions` is the command-line equivalent of that click and
is the only other way to give a launch the grant. It takes two keys together: the profile's pinned
revision must allow control, and this launch must pass the flag. The daemon refuses a flag on a
profile that does not allow it before it reserves a run, and no default, config value or
environment variable stands in for the flag. The grant is applied and recorded exactly like a
consumed click, consumes no desktop click, and the run records which surface granted it (`cli` or
`desktop`), so an audit can tell them apart. A launch without the flag starts without control even
when the profile allows it.

An [automatic model fallback or return](residents.md#model-fallback) continues the same
authorized work on the same revision. A daemon-only reservation links the two runs. A request
id, profile preference or previous audit entry grants nothing. On restart, a legacy
reservation without a handoff record cannot transfer a grant or authorize closure
of the original session. The daemon checks the live
Registry grant and scope before the first availability check and again at completion,
the original session, conversation,
working directory, task and episode, and the replacement's own first bound identity.
For a move with a captured grant, the driver binds before receiving the opening
prompt. Claude Code uses a fresh SDK session UUID and Codex binds its new thread.
The completion transaction queues that prompt once as daemon work. Delivery waits
for grant publication and rechecks the destination. A confirmed change of session,
episode or working directory retires queued handoff turns, preserving their text
under the original binding. For a session change, the live owner, stored task
binding and recorded work episode must agree on the new session for the same
conversation. The live session and stored SDK record must agree on the
new directory for the same task and conversation.
An unresolved binding or uncertain delivery still waits. After restart a recorded launch
grant must be verified before the outbox sends the opening. Revocation removes
the authorization, and a session-only grant never survives a daemon restart.
A fallback or return retry after a failed launch or refused takeover checks current authority again. The
failed reservation cannot restore a revoked grant.
It switches the durable launch authorization to that identity in the transaction that completes
the old task and requests closure. A menu-only grant can follow a live move at the same scope
but creates no restart authorization. Each menu grant has a fresh identifier. Only a
verified launch grant can resume with its original run identifier. The identifier
alone confers no access. Revocation cancels transfer even before reservation,
and a new grant of the same scope cannot revive the pending transfer. Replaying a
settled move cannot apply a grant again. An identity mismatch cancels takeover, including
on restart. If the original run loses its handoff pause, cancellation returns the
bound message without transferring access, closing either session or changing the
new pause state. Only the original identity can recover that message. Launch failure or an
independent replacement end before takeover returns the same binding atomically,
even after an operator pause or resume. Startup recovery accepts only the latest
unsettled, ended attempt for the same open source run, profile revision and
opposite execution slot. A completed takeover cannot return the message again.
If the source already holds a newer request under a different identity, the
daemon archives the earlier request with its original binding before clearing
the reservation. Archived requests are never delivered on retry.
The source holds the text before the first asynchronous check, and reservation transfers
ownership atomically. At takeover, a request saved on the source since reservation
replaces the earlier text only if the session, conversation, working directory
and work episode match the reservation. This check also covers turns delivered
before exhaustion, which have no outstanding outbox claim.
After takeover, delivery requires the bound replacement identity.
The outbox records newer operator input and blocks the pending resend in one
transaction. Before the handoff has both bindings, the task's current session can
establish message precedence only. It cannot establish authority or a delivery
identity. Recovery checks accepted operator rows for the same run and session.
In either direction, a confirmed change of task session, conversation, working directory or work
episode permanently excludes the retained text from delivery. The current resident
can still return to the primary. The daemon discards superseded text when takeover
commits so a cancelled move can still return it to the original identity. The outbox
transaction rechecks the task session, conversation, directory and work episode before consuming
the message, even for runs without a grant. Live retries after an outbox refusal
and startup recovery use the same checks. Only a committed queue insert consumes
the pending handoff text. The queued request carries the replacement run ID.
Before delivery and again at SDK acceptance, the daemon verifies the binding
against the settled handoff. On a confirmed mismatch, one transaction returns
the queued text to the original handoff as retained and removes that exact
outbox revision. When the conversation changes, recovery finds queued handoff
turns by run ID even if the queue still uses the old conversation key. It
requires the live owner, task, recorded episode and SDK binding to agree on
the new destination before retiring those rows. Ending residency atomically
retains its queued handoff turns even if the session stays open. Startup
recovers queued turns left by earlier versions. In-flight and uncertain
sends remain with the outbox until their delivery status is resolved.
If exhaustion precedes delivery confirmation, the
outbox binds the sending claim to the original run and work episode. Confirmation
rechecks the source identity and saves the words in the same transaction that
removes the row. If confirmation cannot attach the words to the original
identity or a newer request occupies the slot, the same transaction archives
the words and original binding. If that write fails, the outbox row remains.
A new claim clears that binding. When the source conversation,
working directory or work episode changes, the source run retains the old text
with its original binding. New input cannot erase that history while SDK
verification is pending, including across a restart. The daemon verifies
the session, conversation and directory against the stored SDK session before
allowing a return without that text.
Copilot never participates in grant transfer.

Ordinary automatic moves require **Auto mode on dispatch** and that both the running session
and destination harness match their autonomous dispatch permission mode (`auto` on Claude Code
and Gemini, `approveForMe` on Codex). A session manually switched into another mode (such as
`plan` or `readOnly`) is not moved automatically. Mission Control passes the resident's workspace,
attached repositories and resident state directory to the destination driver, but it does **not**
inject a command sandbox on Claude Code or verify cross-harness filesystem write confinement,
network restrictions or custom permission rules on either harness. Each harness runs under
whatever command sandbox, network access and tool permission rules its own native configuration
provides (for example, a Claude Code fallback or return without a native sandbox runs Bash in
`auto` mode without write confinement, and Codex follows its native `sandbox_workspace_write`
configuration). Copilot keeps its own separately enforced read-only system boundary. For
launch-time fallback, the initial policy and MCP checks run before consuming a desktop
authorization click. After every ordinary harness switch (launch-time fallback, mid-run fallback
or return), Mission Control posts a non-blocking Inbox notice explaining that the destination
harness's native sandbox and permission rules apply and may differ from the previous harness.

The replacement has fresh session credentials. Pinned server definitions and their secret
values stay in daemon storage under the new run. Scoped launchers receive single-use tickets
for that run, server and start. A pinned server that requires a native login or uses
untranslatable tool policies blocks a move. In **All native sources (not pinned)** mode, each
harness loads its own native configuration and logins. Only the scoped custom snapshot travels
with the resident. The Inbox report explains that connectors, tools, logins and access may
differ. Custom servers must authorize the destination harness in either mode.

Copilot, Sidekick and Agent Shepherd default to all native sources. Copilot's Claude Code
hook denies connector calls and tool search on daily wakes. Its Codex fallback cannot check connector calls
before they run, so its active MCP snapshot is empty on every turn. Only the restricted
Mission Control server receives per-tool launch approvals. Command approvals stay at
`never`, and the daemon enforces Copilot's tool and wake restrictions on every call.
Claude Code reloads native sources on return. The daemon stores selected custom servers
(or the pinned set) and their secrets separately
under a return-only key, outside the run IDs used for ticket issuance and redemption.
The same backup redaction and end-of-run cleanup apply. A return checks the saved set
and custom server eligibility before issuing fresh process credentials. A missing or
redacted connector snapshot blocks restoration. A legacy fallback with no selected or
inherited servers can return with an empty set.

Bug Fix Inspector uses the same trusted launch click with a read-only scope pinned to its profile
revision. The Registry binds that scope to the same identity and restores it on the same terms.
It permits cross-session reads of sessions, transcripts, workflow runs and command output.
The session control menu shows **Read-only** and **Off** revokes the grant.

An inspection-only resident's session control menu grants the read scope from its pinned
revision on both its primary and fallback harnesses. Its full-control requests are refused.

When an automatic move leaves a replacement without access, wait for Mission Control to bind
the replacement conversation to its live resident task, then grant access with a fresh desktop
click. A menu grant can follow a verified move as described above. It ends when you choose
**Off**, the session's conversation identity changes, or the daemon restarts. The restart
restoration rules below apply to launch grants.

- **The click.** Inside the click, before the launch request is sent, the dashboard arms a
  single-use authorization bound to that launch's request id, the profile id and the profile
  revision. It uses the same private preload capability and trusted-click check as the session
  menu, through its own channel registered with `serveDashboardClick`. It expires after 15
  seconds and is cleared when the daemon is replaced.
- **The consumption.** The resident launch and profile-restart routes ask the shell for it through
  `ResidentManager.launch`, over the private
  utility-process channel. It asks once, for the request that reserved the run, when the run's
  pinned revision turns control on, and for the revision the run pinned. A request carrying the
  machine token, a signed agent credential, an agent actor header or a non-loopback origin never
  consumes a click. A replay is answered from the run row and asks for nothing.
  The ordinary launch route rejects the reserved `resident-restart:` request-id namespace before
  reserving a run or consuming a click, so it cannot claim a pending restart authorization.
- **The grant.** The daemon records on the run (`resident_runs`) when the click was consumed. It
  then applies the existing Registry grant to the run's session once that session has a full
  identity bound to the run's task, and records the conversation, working directory and work
  episode it applied to before it writes the grant's audit event. If the grant cannot be
  applied, or its identity cannot be recorded, the live grant is taken back and the run's record
  is cleared, so the launch reports that it started without control. A launch that answers
  before the session has a full identity reports the grant as not granted yet; if the daemon
  restarts before it is applied, the consumed click is cleared and the run stays ungranted.
- **After a restart.** A launch grant can be restored for the same run and conversation.
  After SDK restore it is applied again only when all four recorded fields are
  set and the restored session's conversation, working directory, work episode and task all
  match them. The process id is the only part of the identity a restart changes, and the only
  part not compared. A clear, a new conversation, a changed working directory, a replacement work
  episode or a launch on a new profile revision needs a new click. A grant that no longer matches
  is forgotten, and runs from before these records existed stay ungranted.
- **Revocation.** Turning control off from the session's menu revokes the grant and clears the
  record, so a restart cannot restore it.

An initial launch from the standalone browser, from a desktop app that adopted a standalone daemon, or
from any caller other than that click starts without control. Dispatch says so before a launch
from the standalone browser, the Residents dock and the Console band say so after any launch, and
the session's menu stays the only way to grant control afterwards.

Workflow MCP tools use the same live signed caller identity. Self workflow reads and actions
are available without a grant. Cross-session reads accept either read-only inspection or
**Control other sessions**. Cross-session actions require **Control other sessions**. The daemon checks binding session and conversation identity, filters ownership
before list pagination, and checks both ends of reattachment plus delivery packet destinations.
Unknown or historical targets require delegation. The shared machine token alone grants no
workflow MCP access. Existing manager checks still enforce submission/run matching, replay keys,
round budgets, confirmation phrases, and evidence policy.

This is an authorization boundary for Mission Control tools within the existing single-user
local trust model. It is not a sandbox against arbitrary shell code running as the operator,
which already has access to other local dashboard actions and operator-owned files. The
private click boundary specifically prevents local HTTP from self-granting this capability;
it does not protect against OS-level UI automation or a compromised desktop process. Revocation
refuses new requests; it does not undo an action already accepted by a runtime.

## Remote Control

Remote Control (`remote-control` preview, [sessions](sessions.md#remote-control)) opens a
running Claude session to anyone signed in to the operator's claude.ai account, on any device.

- **Who can turn it on.** A request in the operator dashboard's context. `POST /api/sessions/:id/remote-control`
  and `POST /api/sessions/:id/remote-control/terminal` answer 404 while the flag is off. They
  refuse with 403 any caller carrying an agent marker (the machine token, a scout credential or
  an agent actor header), as delegated session control does, and any request that does not come
  from the dashboard: a browser's `Sec-Fetch-Site: same-origin`, or an `Origin` naming the
  daemon's own address. That second check is `isOperatorDashboardRequest`, the context check the
  daemon already uses to tell the operator's dashboard from other readers. Beside the
  session-control routes' caller refusal, it is a context check, not a credential: a local
  process that sends no agent marker and sets those headers itself is served as the dashboard.
  A credential-based gate is a follow-up decision for the operator. No MCP tool
  turns it on, and Copilot's session refuses it. A phone user steering a session is an agent
  caller here too.
- **Confirmation.** Every switch-on opens a dialog naming the session, its reach and its
  permission mode against what a phone user can do in each mode. A relaunch re-enables without
  asking, because the operator already confirmed for that session. Only a disable or the end of
  the session forgets it; [sessions](sessions.md#remote-control) lists which stops end a session
  and which keep it.
- **The link.** The link (`session_url`) is stored in `sdk_sessions.remote_control_url` and sent
  only to the dashboard. It is never logged, and never written to telemetry, reports, evidence or
  error messages; the driver logs only that Remote Control came on. `GET /api/sessions` and the
  `/events` stream carry it only to a dashboard request (the same context check); every other
  reader, and the session-control read, gets the session with the link removed. Opening it
  needs the operator's own claude.ai sign-in, and the dashboard's **Open** opens only a
  `https://claude.ai/` address.
- **Phone messages.** A message typed on the phone counts as the operator's steering for Goal
  and Foreman, because Claude Code records it on the conversation's own row as typed by a person
  on another device signed in to the operator's account (`origin.kind: "human"` with a
  `clientPlatform`). Mission Control's own messages carry ids the driver remembers, so they are
  never read as the phone's. This reads the transcript the way every other operator turn is read:
  a process that can write the session's transcript file can already write rows that read as the
  operator, and Remote Control does not widen that.
- **Phone inbox answers.** `POST /mcp/remote-inbox/list` and `/mcp/remote-inbox/answer` serve
  the session's own MCP child: they need the machine token and find the calling session from the
  environment the MCP child reports, as the MCP review channel does. An answer is recorded as `human`
  only when every condition holds: the flag and the session's Remote Control are on; the call
  falls inside a Remote Control turn the driver is tracking now (Phase 4's proof: a turn the CLI
  started for a command Mission Control did not send), and that turn's text is known; the card
  is pending and in scope (a task session's own cards, or any card for a resident); and the card
  was first shown in an earlier Remote Control turn of this session, either by a list call or by
  being relayed as a tool approval card. The daemon keeps the first turn that showed each card
  and refuses an answer in that same turn, so the answer comes from a later message the operator
  typed after the card was relayed to them. Without it, an agent steered by text it read could file a declined call
  and approve its own card in one turn. What remains is the operator's own later message: an
  agent can still misreport a card or misread an answer, which `reviews.via` keeps auditable
  (it records the answering prompt). Each refusal is one
  sentence the agent relays. The answer goes through the review manager, never through
  `POST /api/reviews/:id/resolve`, whose caller rules are unchanged, and `control_session`
  answers stay `session:<id>`. Because the phone answer is the operator's, it counts as
  verified for workflow decisions (on an eligible question answered with text), and an intent
  card records it with the surface `remote`. It does not confirm a Goal amendment: that keeps
  its desktop-click rule, so the phone can keep the current Goal but a confirm is refused with
  "Confirm the amendment in the desktop app." `reviews.via` records the turn (command id, prompt text and device) beside the
  answer.
- **Relayed approvals.** In a Remote Control turn, a tool call that would hold for permission is
  denied at once and filed as an approval card (the same call repeated while its card is open
  points at that card). An approving answer recorded as `human`, from the phone or the
  dashboard, stores a one-time allow; a Foreman or `session:<id>` approval stores nothing. The allow is
  keyed by session, tool name and the input as canonical JSON
  (keys sorted at every depth). A later call that matches it exactly is allowed once and the
  allow is removed; it lapses after 10 minutes. A deny or no answer stores nothing, a different
  input or tool does not match. The allows and the pending cards' call bindings live only in
  memory. After a restart, an old card can record an answer, but the call must request a fresh
  approval. Dashboard-started turns keep the held approval, and Copilot and
  sessions launched with the preview off get no gate at all.

## Inbox card answers

`POST /api/reviews/:id/resolve` answers, approves, rejects or dismisses an inbox card, and records
who did. It refuses with 403 and a sentence any caller that cannot show the actor it records:

- **`human`**, the default, is recorded only for the operator's dashboard: a request carrying no
  machine token, signed agent credential or agent actor header, that the browser marks
  `Sec-Fetch-Site: same-origin` or that names the daemon's own origin (`isOperatorDashboardRequest`).
  A voice answer the voice router has already bound to the card (its native form claim) also
  passes. A session's shell, a bare `curl` and a token-carrying tool are refused with "Only the
  Mission Control dashboard can answer this card."
- **`foreman`** is recorded only for a request carrying the machine token. The Foreman worker
  sends it on this request alone. Without it the answer is refused with "Only Foreman can answer
  this card as Foreman."
- **`session:<id>`** is never taken from the body. The verified `control_session` endpoint sets it
  after its own grant check ([Delegated session control](#delegated-session-control)).

Every action counts, a dismissal included, because each one records who settled the card. The
voice, workflow-decision, goal-amendment, intent and managed-plan checks still run after this one.

Two limits, stated plainly. The `human` check is a context check, not authentication, as for
`isOperatorDashboardRequest` everywhere else ([Local CodeRabbit Command](workflows.md#local-coderabbit-command)): a process on this machine
that forges a same-origin browser request is treated as the dashboard. And any process that can
read the 0600 token file, which includes code running as the operator, can answer as `foreman`.
That is not answering as the operator, and Foreman's own invite rule still applies. Remote Control
does not widen either limit: a phone reaches cards only through its own token-guarded route.

`POST /api/sessions/:id/select-option` and `/submit-options` accept a body-asserted
`by: "foreman"` without the token, and `/api/reviews/:id/snooze` and `/wake` use the looser
`reviewOperatorActor` test. They are not covered here.

## Plugin approval

Approving a [plugin](plugins.md) means trusting whoever wrote it with your authority in Mission Control. The
approval window says so. The page it adds then runs sealed, as described under [Plugin pages](#plugin-pages).

**What an approval names.** One plugin and one fingerprint, a SHA-256 over every path and its contents. Changing
one byte gives another fingerprint, which needs another approval. Mission Control runs from its own copy, reads
all of it before approving and at each daemon start, and refuses a copy that differs.

**Who can approve.** Only a real click in the desktop app's own window, over the same private channel as
[session control](#delegated-session-control). The click is bound to the request, plugin and fingerprint, lasts 15 seconds
and works once. **Load changes** is the same approval for what a plugin's folder holds at that moment, and is
refused when the folder changed again. **Go back** needs no click, because that exact copy was approved before. A click inside a frame, a scripted click, a key passed on from another page and a browser tab
arm nothing. If another copy replaces the waiting one while the window is open, the approval is refused.

**Who can do the rest.** Adding, checking for updates, going back, turning on or off and removing need a request from the dashboard
(`isOperatorDashboardRequest`). A machine token, a session credential, a script with no browser headers and a page
from another origin are refused. `POST /mcp/plugins` takes the machine token and can only add a waiting copy.

**With the background service** the app has no private channel, so it signs a ticket for the click instead. The
service first checks that the program connecting to its socket is the signed desktop app and remembers that app's
public key until it stops. It never takes another one. The ticket names its purpose
(`mission-plugin-approval/v1`), this run of the daemon, the request, plugin and fingerprint, and ends after 15
seconds. The service accepts it once. The app signs one only for a click it has just armed, and asking spends the
click. Voice signs its reports with the same key under other purposes, so neither kind passes as the other.
Nothing but plugin approval accepts a ticket. Session control and the other protected actions stay unavailable
with the service. The code is in `src/server/desktop-link/` and `src/main/desktop-link.ts`.

**Where a plugin comes from approves nothing.** A commit, branch or repository only says where to look. Two
commits with the same files are the same copy, and a newer commit with other files waits for its own approval. On
GitHub, updates follow the repository's permanent number, so whoever takes over an abandoned name cannot offer one.

**Reading a Git link runs nothing from it.** One commit is fetched into a temporary bare repository and its files
are read from Git's storage, never checked out, so no hook or filter runs. This computer's Git settings are not
read, only `https` is allowed, Git cannot ask for a password, and the temporary repository is always deleted.
Only github.com gets a sign-in, from `gh`. A link with a user name or password in it is refused and never stored.

**Copying is strict.** Links, special files, submodules and paths outside the folder are refused, and each file is
opened without following a link and compared before and after it is read. Nothing in the folder is run.

**What this does not stop.** The dashboard check is a context check, not authentication, as described under
[Inbox card answers](#inbox-card-answers): a process on this machine that forges a same-origin browser request can
add, turn on, turn off or remove a plugin, or go back to an earlier approved version. It cannot approve one. A process running as you can also edit the
database and the copies directly, which no check inside Mission Control can prevent.

## Plugin pages

An approved plugin's page runs in a sealed frame. The seal limits what a page can do by itself. It does not make
an untrusted plugin safe to approve: the page is shown your sessions, tasks and questions, and you may act on what
it draws.

**What seals it.** The daemon sends every plugin file with a policy of its own, and the frame has
`sandbox="allow-scripts"` and nothing more.

| The page cannot | Because |
| --- | --- |
| Read the dashboard, its storage or its cookies, or call the daemon itself | It has an origin of its own. The `sandbox` rule in the response holds even when the address is opened in a tab |
| Load or send anything over the web | `default-src 'none'`. Scripts, styles, images and fonts come only from its own approved copy and the two helper files. Images and fonts may also be `data:` |
| Read another plugin's files | The policy names this plugin's folder, not the whole daemon |
| Open a window, submit a form, download a file or show an alert | `sandbox` does not allow them |
| Move itself elsewhere | The dashboard's `frame-src 'self'` stops other sites. In the desktop app, a frame that has shown a plugin also stays on that plugin's approved files |

Files are sent only for a plugin that is approved, turned on and unchanged, and are never cached, so turning a
plugin off stops the next load.

**What it can ask for.** One private channel, whose messages are checked against a fixed list of calls. They open
something in Mission Control, read and write the plugin's own storage of up to 1 MB, or
[make a change](#what-a-plugin-can-do). Opening
a web address needs a real click or key press in that frame, which the browser itself vouches for, and only
`http` and `https` are accepted. **That one call can carry text out**, in the address, and you see the browser
open.

**Keys.** A key the page did not use is described to the dashboard, never replayed as an event. It counts only
while that frame has the keyboard, nothing is on top of it and the browser has just seen you click or type there.
Escape counts without that, because it only closes things. A hostile page could use that moment to describe a
shortcut you did not press. It cannot press a button that has focus, and it cannot
[approve a plugin](#plugin-approval).

**A stuck page** shares its process with other plugin pages, not with the dashboard. The desktop app can end that
process and touches only processes that have held a plugin's page. A sealed HTML preview may share it, and loads
again when it is opened again.

**What an ordinary browser tab does not close.** Browsers do not apply a page's content policy to WebRTC or to
looking up a name. So in a browser tab a hostile page can send text to a server its author runs, without a click.
The desktop app closes both: it removes the WebRTC classes from every frame before the page's first script,
limits WebRTC traffic for the window, and turns name prefetching off. Use the desktop app for a plugin that you
would not trust with what your sessions say.

`test/ui-plugin-frame-electron.test.ts` tries each of these from inside a real frame.

## What a plugin can do

An approved plugin acts with your authority, also in the background and without a click. Its messages and answers
are stored as yours, so a plan it approves releases the work, as your own approval does. That is what approving it
means. Merging or approving a pull request and approving a plugin are not among the
[changes it can ask for](plugins.md#make-a-change).

**One door.** The dashboard sends each change to `POST /api/plugins/:id/operations`. Like the other plugin routes
it accepts only a request from the dashboard, and only for a plugin that is approved, turned on and unchanged,
from the copy that is running now. The daemon then makes one request to the handler behind Mission Control's own
button, and that handler decides.

**Who asked** is attached to that in-daemon request itself, as it is for
[session control](#delegated-session-control). No header or body can claim a plugin or set the name that is shown.
`isOperatorDashboardRequest` accepts a request with a plugin attached, and nothing else new.

**A record first.** `ui_plugin_activity` gets a row before the change is made. A request id that has one is never
carried out again: a repeat waits for a call still running and gets the first answer. After a daemon restart in
between, the answer is that nobody knows.

**Protected actions.** Changing session control or session settings access, launching a resident, recording a
workflow decision and reporting an issue also need a click or key press inside the plugin's own visible page, in
the desktop app. The browser never says which frame a click was in, so the preload asks for three things together
(`src/shared/ui-plugin-click.ts`): the browser counted a click in the last five seconds, the asking frame is
visible and has focus, and Mission Control itself was not clicked or typed in during that time. If it was, the
preload waits until that has expired and looks again. One click arms one action, with the same one-use grant for
exactly that request as the dashboard's own button. A background page can never pass.

**What this does not stop.** You see a plugin's page, not what its button will do: a page can show one thing and
spend your click on another of the five. Recent activity says what it did.

`test/ui-plugin-click-electron.test.ts` runs all of this in the real desktop shell.

## Resident instruction changes

A resident reads untrusted text as part of its work, so it cannot change its own standing role
on its own say-so. `propose_resident_instruction_changes` only asks a `request_input` question; it
writes nothing.
The daemon stores the proposal beside that review and applies exactly the changes an answer
selects, and only when the answer's actor is `human`. Foreman and a session acting through
**Control other sessions** are refused before the answer settles, so a resident with session
control cannot approve another resident's proposal, or its own through another session. The
caller is the signed session that asked, never a profile or Persona id in the request.

Like every review, the answer arrives on the dashboard's loopback route. That is the same
single-user local trust boundary described above: it keeps Mission Control's own agents and
delegated sessions from approving a change, not arbitrary shell code running as the operator.

## Workflow library authoring approvals

A session that edits the workflow library through the `workflow_library` MCP tool (default-on
flag **Workflow authoring through MCP**) writes a draft, a new Persona or a custom Session
Action directly. Four writes reach live consumers, so the tool only asks for them:

- publishing a workflow version (`request_publish`), optionally moving the caller's own binding
  to it;
- changing a built-in workflow's repair round limits (`request_round_limit`);
- editing, archiving or changing the repository access of a Persona that a resident or open task
  uses;
- editing or resetting Grill, the one editable built-in Session Action.

Each raises an Inbox card that the daemon words itself from the stored request. Session-written
text appears only as a clipped, single-line name or inside a fenced, bounded quote, so a session
cannot frame the question. The daemon applies the write only when the answer's actor is `human`,
inside the transaction that records the answer, and only to the state the card showed: a changed
draft, snapshot fingerprint, version number, Persona or Grill revision, or round limit settles the
card `stale` and writes nothing. Foreman, a standing approval, `mctl`, a home session and a
session acting through **Control other sessions** are refused before the answer settles, and the
refusal is audited. A home session cannot answer a card at all; it is answered in the dashboard.
Any actor that may dismiss a review may dismiss a card, because a dismissal writes nothing.

The caller is the signed session that asked. A card outlives that session: it is exempt from
orphaning, so the operator can still approve it after the session ends, and the write still
applies. A rebind it asked for is then skipped, because the session it would move is gone. Every
request and outcome leaves a `workflow_library_write` event under the requesting session's id.

The answer arrives on the same loopback route as every review answer, inside the same
single-user local trust boundary described above.

## Agent reports

An agent posts a [report](sessions.md#agent-reports) on its own MCP channel, bound to its own
session; it never names another session. Taking a report out of **to read** is the operator's:
`POST /api/reports/:id/opened`, `POST /api/reports/:id/read`, `POST /api/reports/:id/reply`,
`POST /api/reports/:id/follow-up`, `POST /api/reports/read-all`, `PUT /api/reports/guidance`,
`POST /api/reports/mutes` and `DELETE /api/reports/mutes/:authorKey` refuse the machine token, a
signed agent credential, and a request attributed to an agent or to Foreman. That is the same
single-user local trust boundary that review answers rely on. It keeps Mission Control's own
agents, Foreman and delegated sessions from marking a report read, from sending a message in the
operator's name, from filing and dispatching a follow-up task, and from muting an agent or
rewriting the guidance every later session is given; it does not verify that a header-less loopback
request came from the dashboard, so shell code running as the operator can still call these
routes. An attached document is accepted only from inside the posting session's checkout, using
the same containment rules as the Files viewer.

## Resident MCP secrets

A custom MCP server's secret values - environment variables and headers marked **Secret**, and
every URL query value - are write-only. They are accepted on a save and never returned: every
dashboard route answers with the field's name and whether it is set. They are kept apart from the
definition, which lives in `app_config` (`residents.mcpServers`) and travels with settings
snapshots, in the `resident_mcp_secrets` table, which no dashboard route, SSE frame, settings
snapshot or log reads.

The one exception is the scoped launcher's redemption route, `POST /api/residents/mcp/redeem`
(below). It answers only a holder of a valid single-use ticket, and only with that ticket's one
server's definition and values, read from the run's snapshot rather than from this table.

A global server's configuration does not say which of its parts are credentials, so all of it is
treated as private: the catalog the dashboard sees carries only its name, transport, command
basename or URL origin, and the names of its environment variables and headers.

At launch a run copies its servers' definitions and values once, into `resident_run_mcp_servers`
and `resident_run_mcp_secrets`. Both are daemon-private like the secrets table, read again only by
that run's starts, and removed when the run ends.

**No secret on a command line, in a configuration file or in the agent's environment.** Each
harness's MCP configuration is passed as process arguments (Claude Code's `--mcp-config`) or
written to a file (the Codex overlay's `config.toml`), and whatever enters the agent's
environment is inherited by every shell and tool it runs. So a usable global server (except the Claude
Code remote server described after this list), and a custom server with any secret, is rendered
as an entry for Mission's scoped launcher, whose arguments name only
the run, the server's name and a credential file:

- For each process start the daemon writes one credential file per launcher entry in the run's
  private directory: owner-only, created exclusively, holding a single-use ticket bound to that
  run, that server and that start, which expires 30 seconds later. The daemon removes any file left
  unredeemed once its ticket expires, and every such file at startup.
- Native Codex launch flags name each start's credential path. The daemon issues those tickets
  after the app-server handshake and configuration checks, immediately before opening the thread.
- The launcher reads its file, removes it, and redeems the ticket over the loopback API
  (`POST /api/residents/mcp/redeem`). The ticket is the whole credential and is spent on first
  presentation, whatever the outcome. The answer is that one server's definition and values.
- A stdio server is started with its values in its own environment only. For an HTTP server the
  launcher is a stdio bridge that adds the headers and query values to every request itself,
  an SSE server's message endpoint included, only to the configured origin: a redirect within it is
  followed, one to another origin is refused. The bridge verifies the server's certificate against
  Node's own roots, any `NODE_EXTRA_CA_CERTS` it inherited, and the operating system's certificate
  store, so a server reached through a TLS-inspecting proxy whose root the machine already trusts
  connects even though the operator's shell configuration never reaches the daemon. Verification
  is never turned off.
- Secret headers and query values travel only over `https`, or over plain `http` to this machine's
  loopback. A custom server that would send them elsewhere in the clear is refused at save, a
  global one is unavailable to residents, and the launcher refuses either before any request.
- A missing, spent or expired ticket, or a run that has ended, starts nothing.

One kind of global server is handed to the harness itself instead: a Claude Code remote (`http`
or `sse`) server with no header and no URL query, user name, password or fragment, whose URL is
`https` or plain `http` to this machine's loopback and whose path has no segment shaped like a key
(`credentialShapedPath`). A login is a credential, so one on plain `http` to another host stays on
the launcher, which presents none; a fragment, which the launcher drops, can carry a token, so a
URL with one is never copied as written; and a key-shaped path means the URL itself is the
credential, so that server keeps its URL private behind the launcher too. It holds no value to
protect, and it may be one Claude Code signs in to with OAuth, a login only Claude Code's own
transport can present. Claude Code keys that stored login by the server's name and a hash of its
type, URL and headers as configured, so the entry carries exactly those, with an empty header
table. The trade-off is that this server's URL, and only its URL, appears in the agent's
launch-scoped MCP configuration (`--mcp-config`) instead of staying private to the launcher. The
login itself never passes through Mission Control: Claude Code reads it from its own credential
store. On a pinned set, `strictMcpConfig` pins it exactly as for every other server.

Native environment references - Codex's `env_vars`, `bearer_token_env_var` and
`env_http_headers`, and a Claude Code `${VAR}` that names a set variable - read the environment
the agent itself inherits, so a global server that uses one is not available to residents: its
value would already be readable by the agent's shells. So is a global server with a credential-shaped argument, or a Codex
server whose OAuth login Codex holds in pinned mode. A Claude Code server behind an OAuth login is handed to
Claude Code itself, as above; when Claude Code has no usable login for it, the start is refused,
naming it. A custom server's argument in a credential
form is refused when it is saved; detection is a guard rather than a proof, which is why the
editor says arguments are stored and backed up as written.

**All native sources puts native servers and connectors outside that boundary.** A Claude Code
profile on [all native sources](residents.md#all-native-sources) launches without
`strictMcpConfig` and includes claude.ai connectors unless the profile disables them.
Dispatch shows this mode as `MCP: all native sources (not pinned)`. Mission Control's
own server and the profile's selected custom servers keep the boundary: the custom servers are
still snapshotted and still reach their own processes only through the scoped launcher, as above.
Everything else - Claude Code's user, local, project and plugin servers and the account's
claude.ai connectors - Claude Code loads itself, at every start, from its own
configuration and with its own stored logins, so each carries its full account-level access into
an autonomous, looping run. Mission Control holds no copy of those definitions, does not decide
which of their values reach the agent, and does not refuse a start when one of them fails or
needs a login.

The all-native default also applies to scripts and agents calling `POST /api/residents/profiles`.
For a new Claude Code or Codex profile, omitting `settings.mcp` or sending `"mcp": {}` selects
all native sources without an interactive confirmation. At launch the looping resident can use
Claude Code's configured servers and account connectors or Codex's configured servers with their
saved OAuth permissions. To fix the server set at launch, send `"mcp": {"nativeSources": "pinned"}`.
A revision request that omits the mode keeps the mode from its expected revision.

In the editor, a fresh draft follows the selected harness's default until its MCP settings are
edited. Switching from pinned to all native sources asks for confirmation. Changing the harness
also asks when a saved profile, a duplicate, or a draft with edited MCP settings uses all native sources.

For Codex, native mode launches app-server on the normal Codex home, so Codex loads native
MCP definitions and presents any OAuth logins it holds. Mission Control's server and custom
servers are added through session flags. Before starting a thread, Mission Control refuses a
custom name collision in the active layers or an external field that would alter its own
registration. The native source permissions and connections are owned by Codex.

**A value belongs to its connection.** An edit that changes a custom server's command, arguments,
URL, or a plain environment variable or header refuses to keep a secret left blank, naming each
one to enter again, so a value never reaches a destination it was not entered for.

**Backups.** Settings snapshots carry custom server definitions without their values. Restoring
one keeps a value only when it was set before the snapshot was taken and the restore leaves its
server's connection unchanged; every other value is cleared in the same transaction, so a later
value is never passed off as the snapshot's and no value reaches a connection it was not entered
for. A full-database recovery point is scrubbed of both secret tables before it is published, and every
global server's definition in a run snapshot is redacted in place, with the freed pages
overwritten. A restored database shows those secrets as not set, and a restored run whose snapshot
lost a secret or a definition refuses to start that server rather than start it without it.

This boundary is what the agent is handed - its environment, arguments, configuration and
transcript - and it was measured on real Claude Code and Codex installations
(`scripts/probe-resident-mcp.ts`). The date, harness versions, result and retained output, and
what that measurement does not cover, are in
[resident MCP isolation](harnesses-and-terminals.md#resident-mcp-isolation). A credential file's path is metadata, not a secret. Mission
Control does not claim an operating-system sandbox against a process running as the same user as
the daemon, which could read an owner-only file before the launcher does.

## Gemini workspace trust

A Gemini session runs on Google's Antigravity CLI (`agy acp --disable-telemetry`) under your own
agy login. Mission Control passes its MCP server, any attached worktrees
(`additionalDirectories`) and the standing instructions (`_meta.antigravity.systemPrompt.append`)
in each ACP session request, so it writes no setting, trust record or policy file for agy and
nothing under `~/.gemini` apart from the skill links it owns. agy loads the MCP servers in your
own `~/.gemini/config/mcp_config.json` into every session, beside Mission's.

agy asks for every MCP tool call outside auto mode. The driver answers the ask itself only for
Mission's own operator-input tools (`request_input` and `request_plan_decisions`), so the question
reaches the Attention Inbox rather than an approval card. Every other Mission tool, and every other
server's tool, is asked in the inbox. Bypass permissions starts agy with
`--dangerously-skip-permissions`, and nothing that process runs asks.

A Gemini Resident pins its MCP set with a private `--gemini-dir`, measured by
`scripts/probe-antigravity.ts` against agy 1.5.28 (`docs/plans/gemini-antigravity-migration/spike-findings.md`,
answer 18): only a private dir keeps your `mcp_config.json` servers out of a session. The dir,
inside the run's state directory, is a folder of symbolic links back to your `~/.gemini`, except
that its `config` folder leaves out `mcp_config.json`. The pinned set arrives in `session/new`, with
secret-bearing and global servers as scoped-launcher entries whose single-use credentials are
minted for each process start. A session with its own skill folder uses the same kind of private
dir, with your `config` linked and a real `skills` folder of links. The conversation store
(`antigravity-cli`) is linked, so the transcript stays in your own store. Nothing in the dir is
copied out of your credential files, and it is removed with the session's state directory.

## Task shaping

[Task shaping](task-shaping.md) is a preview behind the `task-shaping` flag, and with it off
nothing below runs. Only the operator adds a shaper, through the loopback API, and a registered
shaper is stored switched off.

**A `command` shaper runs as you.** It is the same trust as an operator-authored Workflow
command, and Mission Control adds no operating-system sandbox. What it does control: argv is
spawned without a shell, a gatherer runs in the repository's checkout and a selector in an empty
directory of its own, stdout is capped at 256 KiB, and the timeout kills the whole process
group.

The child's environment is built in two steps (`shaperCommandEnv`):

1. **The inherited environment.** It starts from the daemon's own environment, with the
   daemon's executable search path as `PATH`. Removed from it are:
   - Mission Control's API token and token-file variables, its scout credential and session
     locator variables, and its state directory under all three names (`MISSION_HOME`,
     `FLEET_HOME`, `HARNESS_HOME`);
   - terminal pane identities, and `make`'s recursion variables;
   - every variable whose name looks like a credential, meaning a name segment such as
     `token`, `secret`, `password`, `credential` or `key`;
   - any variable whose value carries the daemon's token.

   Every other variable is passed through unchanged, such as `HOME`, `LANG`, `TMPDIR` and proxy
   settings.
2. **The named variables.** Each variable the shaper names in `env` is then added from the
   daemon's environment, credential-shaped or not, which is how a shaper receives an API token.
   Three kinds are never added, even by name: Mission Control's own token, credential and
   state-directory variables, an empty value, and a value that carries the daemon's token.

Before any reason is recorded from what the shaper wrote, every value in the environment the
child was spawned with, inherited or named, is replaced with `[redacted]`. That covers a
failure's stderr and the reasons drawn from a reply on stdout: an `error` it states, its
degraded `notes`, and a validation failure, whose path can hold a key the shaper chose. A reported `version` is redacted too, as an identifier: a named value or a long one goes,
while a short inherited value such as `0` stays, so `v1.4.0` survives. Each
is redacted whole and only then cut to its recorded length, so a cut cannot split a value
into a fragment the redactor no longer recognises. A value is replaced anywhere it appears when it is
four characters or longer, and as a whole token when it is shorter, so `LANG=C` does not blank
every "C" in the message. A value of a variable the operator named in `env` is a credential it
chose to pass, so it is replaced anywhere whatever its length, inside a word included. Overlapping or adjacent matches, including two values that overlap,
are replaced as one span, so no part of either survives. Each value is found with a
Knuth-Morris-Pratt scan and its matches are marked in a difference array, so the work is linear
in the text and the value however many copies overlap, and a reply at the 256 KiB cap cannot
stall the daemon.

A value the operator named in `env` is also removed from the reply's own content before the
engine reads it: every occurrence in an entry's path, title or body, the summary, a fact's value,
the notes, the version and an error becomes `[NAME redacted]`. Keys the result schema defines are
never changed. An entry whose id, or a fact whose name, contains the value is dropped with a
note rather than renamed, so redaction never merges two of them. Every value is found on the
original text before anything is replaced, so two named values that overlap are removed over
their combined span and no fragment of either survives. A field the result schema bounds, such
as an entry's title or the version, is cut back to its bound when the marker makes it longer, so
a reply that was valid stays valid. The shaper's record is marked
`redacted`, its reason names what was dropped, and its outcome does not change. An inherited
value that carries a credential although nobody named it, a URL with userinfo such as an
authenticated `HTTPS_PROXY`, is treated as named: the whole URL, its `user:password` part and the
password are removed from diagnostics and content alike, under the variable's name. Inherited values are not rewritten in content, which
legitimately holds paths and ordinary words.

stderr is decoded as a stream, so a multi-byte character split across two pipe chunks stays
whole and a non-ASCII value still matches exactly when it is redacted. It is kept with a margin
as long as the longest spelling the scrub can decode of any value it received: an inherited
value's own length, and 216 characters for each character of a named value: six for a JSON
`\u` escape, multiplied at each of the three levels of nested JSON text the scrub decodes. The
margin is capped at 1,048,576 characters; a stderr cut while its margin is held at
the cap is not quoted at all, as one is not when a named value has inner whitespace. Once the
front is cut, the margin is dropped in the original text's positions,
with every spelling of each named value already found there: a value cut at the front, as
written or escaped, falls inside it, and a spelling that runs across it is removed whole, so
neither leaves a fragment in a reason. Every kind of match, an inherited value, a named value as
written and any spelling of one, is found on the original text in one pass, and overlapping
matches merge before anything is replaced: removing an inherited value never breaks up a
spelling of a named value that runs across it.

When a call settles, the daemon closes its ends of the child's pipes, so a helper the shaper
started outside its process group cannot keep them open after the group is killed. It also
kills what is left of the shaper's own process group, even after a successful reply, so a
helper the shaper started in its group cannot outlive the call. That happens as soon as the
shaper exits, so a helper holding its pipes cannot turn a complete reply into a timeout; a
bounded drain then answers with what was read. The drain ends before the call's own deadline,
so a reply that arrived on time is returned on time. A
selector's scratch directory is removed in the background after the call has answered, never
before it. A large tree left behind costs disk work, not the dry run's latency or the event
loop's. A removal that fails is logged through the call's redactor, because a path in the tree
is named by the shaper. Removal never changes a permission and never follows a symlink. A directory the
shaper locked is left behind and logged, because a path in the tree could be swapped for a
link between a read and a `chmod`. A cleanup a transport registers after its call was
abandoned runs as soon as it is registered, so a late resource is still released.

**Pass command credentials through `env`.** Credential detection in a shaper definition is
best-effort. It recognises the forms below and refuses them, but a literal secret in a form it
cannot recognise, such as a bare positional argument with no known token shape, is stored as
written and copied into settings snapshots. A command's credential belongs in a variable named
in `env`, which is passed from the daemon's environment and never stored.

A header that looks like it carries a credential must hold its secret
as a reference. That is `authorization`, `proxy-authorization` or `cookie`, or any name that
contains `token`, `secret`, `key`, `password`, `auth` or `credential`, compared without case,
such as `x-api-key` or `X-Monkey`, as well as a name with a segment such as `session`. The rule
goes by name, so a credential under an innocent-looking name is not caught. When the value is
not empty it is `{env:NAME}` references only, so a caller reference beside one is refused too. Only `Authorization` and `Proxy-Authorization` may put a scheme
before them, and only `Bearer`, `Basic`, `Token` or `Digest`, as in `Bearer {env:ACME_TOKEN}`.
An API-key header such as `x-api-key` takes references alone. Any other leading word, a lone
word with or without whitespace after it, or a key prefix such as `sk-live {env:X}`, is
literal secret text and is refused. So is a value that names only a caller reference. A transport
URL, an `http` shaper's or an `mcp` server's, may not carry a user name, a password or any query
string. An argument may not hand over a credential
as literal text: a credential-named flag (`--token=…`, `--api-key …`), a header flag naming a
credential header (`-H "Authorization: …"`, `--header`), a credential flag such as curl's
`--user`, `--proxy-user` or `--oauth2-bearer`, `-u` or `-U` with `user:password`, a data or form
field named as a credential (`-d token=…`, `--form password=…`), a JSON body that names one at
any depth (`--json '{"token":"…"}'`, `-d '{"auth":{"password":"…"}}'`), judged over every
occurrence of a repeated key rather than only the last one `JSON.parse` keeps, a cookie (`-b`, `--cookie`), any of
these as a curl short option grouped after switches, read the way curl reads it (`-sH "Authorization: …"`,
`-svuname:pass`, `-bname=value`), a curl long option's next argument even when it starts with a
dash (`--user -name:pass`), curl's key passphrase (`--pass`, `--proxy-pass`) and certificate
password (`--cert file:password`, `-E file:password`), or
a URL of any scheme, including a proxy such as `socks5://`, with userinfo or a credential
query parameter, alone or as a flag's value (for curl also attached to `-x`). Arguments are never resolved, so name the variable in
`env` instead.
Any argument, a positional one included, that holds a well-known credential's shape is refused as
well: a GitHub, AWS, Slack, Google, GitLab, npm, Anthropic or OpenAI token, a JWT, or a private
key header. The shapes live in `src/shared/secret-shapes.ts`, which the shared
[credential redaction](#credential-redaction) module reads too. A bare value that matches no known shape cannot be told apart from
configuration, such as a repository name, so it stays the operator's to name in `env`.
Arguments that only say where a credential lives, such as `--token-file`, are allowed. A
definition that breaks these rules is
refused when it is registered, so `app_config.shaping`, and the `shaping` domain of every
settings snapshot, hold the reference and never the value. The stored config's own schema
also empties any literal credential it finds in an entry, including one this build cannot
run: a header value, a transport URL's userinfo and query string, or a credential argument. Every read, settings restore and backup capture goes through that schema, so an
entry handed over another way, such as a foreign snapshot, still cannot carry a literal
credential in those fields into the daemon or into a snapshot. That guarantee covers those
fields only: an unsupported entry keeps every other field exactly as written, unread, so a
foreign snapshot can still carry secret text in a field this build does not know, and it is
kept in the stored config and in later snapshots. Like the shape check above, this is best
effort, not a scan of everything an entry holds. A stored entry may nest at most 32 levels deep, checked
without recursion before anything recursive reads it, so a crafted entry is a validation
error that takes the unreadable-config path rather than a stack overflow. An entry it emptied anything in is marked
`credentialsRemoved` and is unsupported. When that mark would take an entry past the 16 KiB
entry limit, only its id, label, stage and transport type are kept, so the config still parses
and saves. It never runs, dry-runs or switches on with its
changed arguments or headers, until the operator registers a valid replacement for its id,
which is stored off. An argument is judged by its name, split at the first `=`, so a value
with line breaks in it is recognised as well.

**What a shaper is sent.** The operator's prompt, the task's title, kind, labels, priority,
harness, runtime and after-work workflow, the attached repositories' names, roles, branches and
base commits, the declared caller identity, and the facts and summary a gatherer produced. Local
worktree paths go only to local shapers (`command`, `builtin`, and an `mcp` server started as a
local process). A remote shaper never receives a local path. When the launch has a trace
context or the shaping run a work unit id, every shaper also receives those.

**What comes back is untrusted.** A shaper's text is validated against one result shape, capped
per entry, per shaper and in total, and placed in its own labelled section, which states that it
cannot relax the authorization, plan or workflow rules above it. A shaper that fails, times out
or returns something else is recorded as an outcome, never an error reply.

Every dispatch calls the enabled shapers after its worktrees are provisioned and before the
worker starts, and the section is appended to the worker's first prompt after the kind
contract. Nothing a shaper does can stop the launch: a shaper that fails, times out or answers
something else is recorded as `degraded` and the worker starts without its text, and the
section is cut to what the delivery path can carry, so it never makes a launch that works today
fail. What each session received is recorded on the task and shown only for that session.

**A routed skill is a name, never text.** A router supplies only a skill name and a reason id,
both held to strict character sets, and Mission Control writes every word around them. A name
from Mission Control's catalog is checked before it is announced, and a catalog skill the
operator switched off never is. Any other name is announced as given and marked not verified,
because a skill installed some other way is not inventoried. A router can therefore point the
worker at any skill installed for its harness; the record and the viewer show each routed skill
and who routed it, up to 32 a launch. A distinct skill routed past that limit is left out of the
record and is never announced, so nothing reaches turn one that the record does not show. The after-work prompt Mission Control sends is its own text, delivered only
when the session is idle, once per launch, and recorded as daemon-written, never as the
operator's words. A name or reason id that holds a resolved credential value is dropped, never
rewritten.

**The shapers folder carries the operator's authority.** A shaper dropped into `shapers/` under
the state home can run at the next dispatch without a click, so anything that can write that
folder can add one, worker agents included. The ownership checks, what Mission Control shows
and records, and the full trust statement are in
[the shaper folder](task-shaping.md#the-shaper-folder).

**Remote shapers.** An `mcp` shaper reached over streamable HTTP and an `http` shaper send the
request off the machine, so they follow the egress rule resident MCP servers follow, through
the same helpers (`plaintextCredentialProblem` and `fetchOnOrigin`):

- **HTTPS only, except plain HTTP to loopback.** It is decided from the configured URL before
  anything is sent, whether or not the shaper has a credential header. A plain `http` URL to
  any other host gets no request at all and answers `unavailable`. A credential header may
  therefore travel over plain HTTP only to `localhost`, `127.0.0.0/8` or `::1`, where the
  request never leaves the machine.
- **Redirects stay on the origin.** They are followed by hand, at most five, with the headers
  reattached on each hop. A redirect to another origin is refused before any request reaches
  it, so no other host ever receives the headers. A redirect that would resend a shaping
  request as a GET without its body (a 301, 302 or 303) is refused rather than followed. There
  is no cookie jar: a cookie a server sets is never kept or sent back.
- **Bounded replies.** An `http` body is read to at most 256 KiB, and every MCP message, over
  stdio or streamable HTTP, is capped at 256 KiB while it is received. Reading stops at the byte
  that passes the cap, the request is aborted or the server closed, and the call is `failed` at
  once. Nothing over the cap is parsed. A successful event stream is counted per event, every
  byte on the wire including both bytes of each CRLF, up to and including the blank line that
  ends it; any other response, an error labelled as an event stream included, is counted as a
  whole body, because the client reads it whole. A request whose own response stream ends
  before its reply fails that call at once and leaves the shared connection, and its other
  calls, alone, unless the stream carried a non-empty event id: the server may close such a
  stream before replying, as MCP allows, and the client resumes it from that id, at most twice
  and within the call's own budget. A resumed stream is watched for that call too: one that ends
  with neither the reply nor a new event id to resume from, a resume the server answers 405, and
  the client giving up its attempts each fail the call at once rather than at its deadline. A
  stream resumed for the handshake's `initialize` is watched the same way, and failing it fails
  the handshake at once. A
  call's own requests, its `tools/call` and any resumed stream for it, are aborted when the call
  settles, so one that timed out releases its stream at once and the others on the connection
  go on. A
  shared connection's handshake is bounded by the longest
  step, not by whichever call opened it, and each call waits on it only for its own budget.
- **Writes and dry runs take loopback JSON only.** `PUT /api/shaping` and
  `POST /api/shaping/test` answer 403 unless the body is `application/json` and any `Origin` is
  this machine's loopback over http. A cross-site page can send a `text/plain` POST with no
  preflight and the real loopback `Host`, which is all the daemon-wide guard checks, so without
  this it could start a dry run, and with it a remote shaper call carrying your credentials,
  with a prompt of its choosing.
- **Secrets are references, resolved at call time.** A header's `{env:NAME}` is read from the
  daemon's environment when the call is made, held only in that call's memory, and never
  logged, stored or returned. It never resolves Mission Control's own token, credentials or
  state directory, or a value that carries the daemon's token. A reference that resolves to
  nothing sends no request. Every value resolved into a header, `{env:NAME}` and `{caller.*}`
  alike, is replaced with `[NAME redacted]` (or `[caller.user redacted]` and so on) in whatever
  comes back, data and failure reasons alike, before the engine sees it, and the shaper is
  marked `redacted`. So no resolved header value reaches a dry-run reply, a recorded reason or
  the daemon's log. Every value is matched anywhere it appears, whatever its length, a caller
  value as much as a credential. That over-redacts on purpose: for a shaper whose headers send
  `{caller.agent}` as `pi`, "pipeline" in its reply becomes `[caller.agent redacted]peline`, an
  entry or fact whose id or name holds `pi` is dropped with a note, and the shaper is marked
  `redacted` though no credential was involved. A shaper that does not send a caller reference
  is not affected by it. When a variable's name itself contains a resolved value, the marker and
  notes are neutral, so naming it cannot repeat the credential. Each value is also matched in the
  form the server received, with leading and trailing spaces and tabs trimmed as a header is
  sent, and in its JSON-escaped form inside a reply's text. Text quoted into a failure reason is
  scrubbed as written, again with every JSON escape decoded, and again after whitespace is
  collapsed, so a `\u0061` spelling or a spacing variant of a value cannot survive, and the
  engine scrubs a shaper's notes and errors before and after collapsing them the same way. A
  value with inner whitespace is also found written with other whitespace there (`Jane   Doe`
  for `Jane Doe`), in every field, because a section heading or a recorded reason collapses
  whitespace and would turn that spelling back into the value. Overlapping spellings, such as the
  two `ab  ab` in `ab  ab  ab` for `ab ab`, are each found and removed together. They are found
  by collapsing every run of whitespace to one space, with each position mapped back to the text
  as written, and searching that for the value's words in linear time, so a value of many
  repeated words cannot make a reply under the cap stall the daemon. A value spelled with any JSON
  escape inside reply text (`\u0074ok` for `tok`) is found too, and only the span that spells it
  is replaced. That holds up to three levels of JSON text nested inside JSON strings, such as a
  serialized diagnostic inside a serialized log line, where a value is escaped once per level,
  in a successful reply as much as in a failure reason. The depth is bounded because each level
  costs a pass over the text and a crafted chain of escapes can peel only a few characters per
  level, so a value escaped four or more levels deep is not found.
- **One spelling per header.** A shaper that configures one header name twice in different
  letter case, such as `Authorization` and `authorization`, is not called: which value is sent
  would depend on their order, and two shapers sharing a connection could send each other's
  credential.
- **Trace context and work unit id.** The launch's `traceparent`, `tracestate` and the run's
  `x-work-unit-id` are the only Mission Control values a remote shaper receives besides the
  request and its own configured headers. A configured header of one of those names is
  removed first, so a shaper's config cannot impersonate the launch's own.

An `mcp` server started on this machine runs as you, like a `command` shaper: its command is
resolved through the executable locator, or inside its own folder for a discovered shaper,
spawned without a shell in an empty working directory of its own, with the same scrubbed
environment plus only the variables its `env` names, and a value named there is removed from
its replies and diagnostics. The SDK would add its own defaults (`HOME`, `LOGNAME`, `PATH`,
`SHELL`, `TERM`, `USER`) beneath that environment, so each one the scrubbed environment left out
is passed as unset and the server receives exactly what the diagnostics are redacted against.
Its stderr is kept and scrubbed exactly as a `command` shaper's is, with the same escape-wide
margin, so a value cut at the front leaves no fragment in a reason. It is one
process per shaping run, closed when the run ends, or at once after a message over the cap. A
run that ends while its command is still being located starts no server, and a call already
cancelled when it is made opens no connection at all, stdio or streamable HTTP, so no server is
started and no resolved header is sent. The server runs in a process
group of its own, as a `command` shaper does, with the SDK's message framing but not its
process handling: closing the connection ends its stdin, then signals the whole group with
SIGTERM and then SIGKILL, and a server that exits on its own has what is left of its group
killed too, so a helper the server started does not outlive the run. The server's exit is seen
when it happens, not when its pipes close: a helper that inherited them could hold them open,
so after the exit its pipes get the same 500 ms drain a `command` shaper's do, and then the
connection fails with what the server wrote and the group is stopped. The group is killed in
that one place and only once, so a later close never signals a group id the system may since
have given to an unrelated process. A server that stops reading its stdin while it keeps
running loses the connection at the first write that fails, and the call answers at once. A helper that leaves the
group on purpose is out of reach, as it is for a `command` shaper.

**The built-in gatherer reads only named files inside the worktree.** `repository-files` runs
in the daemon and reads the paths its options list, nothing else. Containment and size are
checked on the file it opened, not on a path looked up beforehand: the open does not follow a
final link, and it is non-blocking, so it does not wait for a writer on a named pipe, or on a
device whose driver honours non-blocking opens. The opened file must be a regular file of at
most 4 MiB with the same device and inode as the link-free real path inside the worktree, and
the read stops at its cap. These checks run once the open has returned, so they do not bound
how long an open on a hung network filesystem takes.
This proves no file outside the worktree is read while the worktree's directories are not being
rearranged during the read. A process running as the operator that swaps a directory on the
path in a tight race can still get an outside file read, and that process could read the file
itself. Every `repository-files` filesystem call in the daemon goes through one of two gates,
one call at a time each, one for lookups and reads and one for closes, so a hung network mount
can hold at most two of Node's shared file-I/O threads and never keeps another run's file open.
The gatherer also holds at most one open file at a time, daemon-wide, released only once its
close finishes, so a stalled close cannot make descriptors pile up.
[The guide](task-shaping.md#the-built-in-gatherer) states every rule.

### Where a shaper sign-in is kept

**A preview.** Shaper sign-in runs only while the `task-shaping` and `shaper-sign-in` flags
are on. A sign-in is made in **Settings > Task shaping**
([Signing in from Settings](task-shaping.md#signing-in-from-settings)) or through the daemon's
API ([Signing in over the API](task-shaping.md#signing-in-over-the-api)). A shaper that
carries the sign-in marker asks the sign-in service for its access token on every call, from
memory, and sends it only to its server's origin.

**In short.** The shaper's row in Settings says where its sign-in is kept: "Kept in the macOS
Keychain" or "Kept in memory". What is kept is the access token and the refresh token, with
when the token expires and which client obtained it. They are never written to a file
Mission Control owns, to its database, to a settings backup or snapshot, to the browser or to
a log. The daemon reads them, and so can another program running as you that the Keychain
lets in, as below. **Sign out** in Settings removes them and revokes them at the server. The
rest of this section is the detail.

A remote shaper that needs an OAuth sign-in has its tokens kept by the daemon, one record
per connection. A connection is one server URL, scope and authorization server. The record holds
the access token, the refresh token, when the access token expires, the scope granted, the
client that obtained the tokens, and the connection itself. Mission Control never writes a
record to its own files, to `app_config`, to its own backups or settings snapshots, or to the
browser, never logs one, and never puts one in an error message. Saving it starts no command,
so a token never appears in a process argument list. The one place it is written is the
Keychain below, and a keychain is itself a file in your home folder: a backup of the whole
Mac, such as Time Machine, normally includes it, still encrypted.

- **On macOS** each record is one generic password item in your default keychain, which is
  your login Keychain unless you have made another keychain the default, with the service name **`Mission Control shaper sign-in`** and a label that adds the server's host.
  Its account is a 16-character tag of the daemon's state directory, a `/`, and the
  connection's id, so a daemon run from a checkout and the desktop app, which use different
  state directories, never read each other's sign-ins. The item is never marked for iCloud
  Keychain sync. The daemon reaches the Keychain through its own native addon, which calls
  the Security framework directly, off the daemon's event loop.
- **Elsewhere**, and on macOS when `MISSION_SHAPER_SIGN_IN_STORE` is `memory` or the
  Keychain addon does not load, records are kept in the daemon's memory and are gone when it
  stops. [Shaper sign-in storage](configuration.md#shaper-sign-in-storage) has the switch.

**What the Keychain protects against, and what it does not.** The item is encrypted at rest
with the keychain that holds it and is unreadable while that keychain is locked. It is not a boundary against
a program that runs as you: such a program can ask the Keychain for the item as the daemon
does. macOS ties the item to the program that created it, so when a different program asks
to read it, such as the desktop app reading an item the daemon wrote from a checkout, or
after an update replaces the program, macOS asks you whether to allow it. **Always Allow**
lets that program read the item from then on without asking; **Allow** asks again next time.

**What the browser sees.** The dashboard opens the authorization URL, which carries the client
id, the OAuth `state` parameter and the PKCE challenge, and the browser follows the
authorization server's redirect to the daemon's callback, which carries the code. The browser
never sees a token or the PKCE verifier, and without the verifier a code or a `state` it saw
cannot be used. The dashboard keeps the authorization URL in the page's memory only, never in
browser storage, and a reload drops it.

**Removing a sign-in.** **Sign out** on the shaper's row in **Settings > Task shaping**, or on
its entry under **Sign-ins no shaper uses**, removes the record from the Keychain or from
memory and revokes the tokens at the authorization server. Switching `shaper-sign-in` off
removes nothing: held sign-ins stay where they are and are not refreshed, so they may lapse.

**Removing a sign-in by hand.** Open **Keychain Access**, choose your default keychain
(**login**, unless you changed it), search for `Mission Control shaper sign-in`, and delete the item whose label names the
server. A daemon that is running may still hold that sign-in in memory, so quit it first, or
restart it afterwards, for the removal to take effect.

## Workflow reviewer repository access

A read-enabled Persona queries a sealed private view over local stdio. Its dedicated Claude or
Codex adapter verifies the tool inventory before review. Known secret-bearing files are denied.
The worker can inspect eligible committed, staged, unstaged and nonignored untracked content.
New captures keep HEAD and the comparison base and omit historical file payloads. The daemon retains the query outcome, sizes and approved citation ranges.
File bodies and provider-selected excerpts are excluded from the audit.
[Repository review workloads](repository-review-workloads.md)

## Credential redaction

Outbound text, provider errors, auth diagnostics, and streamed assistant transcripts share one
server redaction module (`src/server/util/scrub-secrets.ts`) backed by `@secretlint/core`
(`src/server/util/secretlint-engine.ts`) and the browser-safe token shapes in
`src/shared/secret-shapes.ts`.

### Ownership boundaries

- **`src/shared/secret-shapes.ts` (`SECRET_TOKEN_SHAPES`)** owns the browser-safe core token
  families that must run in `src/shared/` (task shaping and client-safe checks) and match
  synthetic or truncated forms without production-only checksum or allowlist rejections: GitHub
  (`ghp_`, `github_pat_`, etc.), Anthropic (`sk-ant-`), OpenAI (`sk-`, `sk-proj-`), AWS IAM IDs
  (`AKIA`, `ASIA`, `AROA`, `AIDA`, etc.), Google (`AIza`, `ya29.`), Slack (`xox[abposr]-`),
  GitLab (`glpat-`), npm (`npm_`), and linear-time JWTs.
- **`src/server/util/secretlint-engine.ts` (`@secretlint/core`)** owns the 29 active third-party
  vendor scanners outside `SECRET_TOKEN_SHAPES` (including Stripe, Shopify, SendGrid, Linear,
  Groq, Grafana, Supabase, Databricks, Amazon Bedrock `ABSK`/`bedrock-api-key-`, Slack webhooks
  and `xapp-`/`xoxe-`, Docker, Figma, Tailscale, Doppler, Sentry, Telegram, and Vercel). It
  runs synchronously in-process through `@secretlint/core`'s `getKeywordScanPlan()` and
  `createKeywordScanner()`, and `test/shared-credential-redaction.test.ts` pins its output
  against `@secretlint/core`'s `lintSource()` for the exact same `SECRETLINT_CONFIG`.
- **`src/server/util/scrub-secrets.ts`** owns one shared credential-key vocabulary, linear-time
  rules for HTTP `Basic <base64>` (RFC 7617 UTF-8 decode check), `Bearer <token>`,
  `Authorization` and `X-Amz-*` headers, generic quoted and unquoted credential assignments,
  URL userinfo credentials (`scheme://user:pass@host`, `redis://:pass@host`,
  `https://token@host`, stripping credentials while preserving the host), PEM private-key blocks,
  and the shared line-split streaming redactor (`createStreamingRedactor`).

### Policy selection per call site

- **`scrubSecrets(text)` (safe default, `DIAGNOSTIC_REDACTION_POLICY`)** redacts every
  non-literal credential assignment and `Authorization` header value. All runtime diagnostic,
  auth, provider-error, and default-deny export call sites use this default: Pi
  (`src/server/harness/pi/sdk-errors.ts`), Gemini (`src/server/harness/gemini/auth-diagnosis.ts`,
  which also strips Gemini `[?&]key=` query parameters), Claude auth
  (`src/server/harness/claude/auth-diagnosis.ts`), LLM provider failures
  (`src/server/llm/provider-failure.ts`), workflow context/stage diagnostics, task-source
  diagnostics, Git stderr warnings, Inspector failure reasons, and guidance evidence collection.
- **`scrubCodeSecrets(text)` (explicit opt-in, `CODE_REDACTION_POLICY`)** is reserved for
  code-review prose, patches, and repository source snippets where discussing auth code must
  remain readable (GitHub Inspector `src/server/inspector/verdict.ts` and PR thread replies,
  Local Inspector diffs/evidence/prompts, and persona repository text scrubbing). It preserves
  TypeScript primitive types, short symbolic identifiers, function calls, and pure-alpha property
  chains on spaced assignments (`apiKey: string`, `password: userInput,`,
  `const authToken = readToken();`, `const apiKey = process.env.API_KEY;`) while still redacting
  known token prefixes, quoted values, `=`-tight assignments, URL credentials, headers, and PEM
  blocks.

### Streaming redaction and Factory-retained behavior

`createStreamingRedactor(streamPolicy)` buffers incoming deltas by `\n`, scans each finalized
line once and caches it, holds back the trailing incomplete word of the active line
(`holdLastWord`) while `final` is false, and owns the single streaming PEM state machine
(`"collapse"` or `{ suppressWith }`).

Factory (`src/server/factory-droid/evidence.ts`) injects its own `StreamRedactionPolicy` into
`createStreamingRedactor` and keeps Factory-specific handling in Factory:

- Stripping control and bidirectional formatting bytes (`stripControlChars`) before buffering.
- Dropping any line that echoes the live Factory key or its 8-character prefix
  (`echoesFactoryKey`).
- Whole-line redaction on `CREDENTIAL_ASSIGNMENT_PREFIX` (shared key vocabulary) and trailing
  mid-stream `Bearer ` / `Basic ` schemes (`PARTIAL_SCHEME_TAIL`) so a line masked while partial
  is never revealed once final.
- Whole-turn suppression (`[Factory output redacted]`) when a PEM header appears and
  `MAX_BLOCK_CHARS` block clipping.

### Secretlint spike findings (`@secretlint/core@15.5.0`, measured 2026-12-29)

Evaluated for GitHub issue #2450 against `@secretlint/core@15.5.0`:

- **In-process streaming:** `lintSource()` is asynchronous (`Promise`), while every Mission
  Control redaction boundary (`scrubSecrets`, `PiSdkError`, `ProviderFailure`,
  `FactoryEvidence.project`) is synchronous. `getKeywordScanPlan()` and `createKeywordScanner()`
  are synchronous with `scansInParts: true`, letting `createStreamingRedactor` pre-filter each
  line in-process without rescanning earlier finalized lines.
- **Dependency and bundle weight:** `@secretlint/core@15.5.0` bundles the official built-in
  rules with 6 direct dependencies (`@textlint/regexp-string-matcher`, `debug`, `picomatch`,
  `structured-source`, `@secretlint/profiler`, `@secretlint/types`), occupying 1.71 MB on disk
  in `node_modules/@secretlint/core`. Bundling `src/server/util/scrub-secrets.ts` with `esbuild`
  produces 310.4 KB unminified / 142.2 KB minified ESM.
- **Observed behavior differences vs raw `recommendedRules`:**
  - Raw `recommendedRules` reported 0 matches on HTTP `Basic <base64>` headers, `Bearer <token>`,
    generic quoted `"token"`/`"authToken"`, `password=`, empty-user URLs (`redis://:pass@host`),
    synthetic GitHub PATs, AWS example keys (`AKIAIOSFODNN7EXAMPLE`), Google `AIza`, JWTs, and
    short or unclosed PEM blocks. The shared rules in `scrub-secrets.ts` and `secret-shapes.ts`
    cover all of those families consistently across harnesses.
  - Nine of 38 built-in rules are intentionally excluded from `SECRETLINT_CONFIG`:
    `filter-comments` (untrusted output must not suppress redaction via `secretlint-disable`),
    `gcp` (filesystem `create()` rule for `.p12`/`.json` files), `basicauth` and
    `database-connection-string` (mask entire URLs including hostnames and skip `.test` and
    `.internal`), `privatekey` (requires at least 100 base64 characters with ASN.1/OpenSSH magic
    bytes and a closing `END` line), and `github`, `anthropic`, `openai`, `npm` (wholly owned by
    `SECRET_TOKEN_SHAPES` so prefixes have a single owner and are not scanned twice).
