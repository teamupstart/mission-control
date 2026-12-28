# Models (the app's own model work, and what each task kind dispatches on)

The page starts with **[Task kinds](#task-kinds)**, where you say which harness, model and effort
a dispatched task of each kind runs on. These are the controls people most often customize: what
does my plan launch with, and should a scout use something different from a ship?

Mission Control also does a good deal of model work of its own - naming an untitled
[dispatch](dispatch-and-backlog.md#dispatch-an-agent), reconciling prompts with the [Goal](sessions.md#goal) on a card, narrating the
[away digest](attention-and-alerts.md#away-mode), compacting Workflow evidence, evaluating Ensemble submissions, judging a
stuck session, and reviewing a pull request. None of it is the agent in a card, and none of it
should have to be: **Settings → Models** is where you say which provider does that work and which
model each call uses.

Every app-owned model choice with a fixed place in this app is on that one page, in three groups -
the [background jobs](#the-background-jobs), [Foreman's four roles](#foremans-four-roles), and
[the GitHub Inspector's review](#the-github-inspectors-review). One screen answers *what is this
app spending on its own work, and on whose account?* A [Persona's](workflows.md) model and an
Ensemble judge's are the deliberate exception, for the reason [below](#what-is-not-here).

The two groups sit on one page because the question a person arrives with is "which model runs my
planning" - being told that the app's own titling calls live here while a `plan` task's model lives
somewhere else answers a question nobody asked. Task kinds lead; the app-owned calls follow.

Two separate choices, deliberately.

**The provider** answers *how* a model is called, not which one. The first two choices are the
local `claude` CLI (the default) and `codex exec`. Claude's app-owned calls use one fresh Agent SDK
query by default, with the one-shot `claude -p` transport retained as the
[`MISSION_CLAUDE_TRANSPORT=print`](configuration.md) escape hatch. Codex's app-owned calls have the same
seam: `codex exec` by default, with [`MISSION_CODEX_TRANSPORT=sdk`](configuration.md) selecting `@openai/codex-sdk` over the
same binary - a choice about how a reply is decoded, not about how it is fetched, so it changes
nothing about latency. Either way there is no API key anywhere in this
path - each bills through whatever its own CLI is logged in as. It is entirely
independent of which harness a card runs, which is the point - you can review a Codex session with
Claude, or run the cheap jobs on the account that has quota left.

A third provider, **Gemini**, is offered while the default-on `gemini-integration` [feature flag](feature-flags.md)
is on. Its one-shot calls have two transports, chosen under **Gemini transport** on this page or with
[`MISSION_GEMINI_TRANSPORT`](configuration.md): `headless` (the default) runs the prompt through the
Antigravity CLI (`agy`) on the operator's own Google sign-in, as a one-shot `agy acp --disable-telemetry`
session in a private, throwaway agy directory, with no MCP server and every tool call agy asks about
refused (agy's `default` mode reads its empty working directory without asking, and asks before a read
or listing outside it, measured on agy 1.5.29); `sdk` calls `@google/genai` with `GEMINI_API_KEY` or Vertex AI settings from Mission Control's
environment, and is the one that validates structured replies against their schema and accepts image
evidence. `headless` needs agy 1.5.28 or newer and refuses an older one with the `agy update` remedy. A
`headless` call agy refuses for its sign-in or account counts as an authentication failure, and agy's
"Individual quota reached" reply counts as exhausted quota; neither is retried as a transient error.
A job model id agy does not offer (such as a Gemini CLI id like `gemini-2.5-flash`) runs on agy's
default model for the account. Mission Control never prompts for, stores, logs, or backs up Google credentials.

The GitHub Inspector on Gemini reviews only the supplied diff. The [Local Inspector](inspector-and-shipping.md#local-inspector-preview)
uses the same model setting with read-only repository tools on either transport. Settings shows
sign-in and model fallback notices below the Inspector row. Disabling Gemini keeps the saved choice
and blocks local review until you restore the flag or change providers. Repository-reading Personas
still require Claude Code or Codex.

**Factory Droid is not a background-job provider.** A tool-free boundary has not been established,
so it is not offered in Settings > Models and no job launches it. An EC2-SSM host probe of Droid CLI
1.35.0 ran with a fresh private HOME and empty non-repository working directory on Ubuntu 22.04
x86_64, using `--require-folder-trust`. The CLI reported that the untrusted folder's own hooks, MCP
servers, skills, droids, and AGENTS.md were not loaded, but model-specific tool discovery still
reported `ToolSearch`, `Script`, and `Execute` as allowed; the CLI also rejects an empty
`--only-tools` list. No tool invocation was attempted, so the probe does not establish a zero-tool
effective set or prove invocation refusal, nor does it test credential inheritance for tool or MCP
children. Do not register or enable this provider until pinned real-CLI validation establishes those
properties and the relevant project-configuration boundary. See [Factory Droid readiness](feature-flags.md#factory-droid-readiness-preview) and issue #2398.

Every app-owned row starts on *Inherit*. Any job can leave that and choose for itself, so naming a
task can run on Claude while compacting Workflow context runs on Codex. A job's own choice wins;
when it has none, it runs on the app-wide **Default provider** at the top of **Background jobs**,
which Foreman's roles and the GitHub Inspector's review inherit too. Left on *Default*, that
falls through to [`MISSION_LLM_RUNNER`](configuration.md) and then the shipped default; a provider
chosen there outranks the environment variable, and the control says when the environment is
what is in force.

That is literal, not a figure of speech: choosing a model on an *Inherit* row **records the
provider it belongs to** in the same write, so the row stops following the app-wide default from
that moment. Recording it then rather than inferring it later is what makes the rule hold even
when the effective provider moves with no configuration write at all - which is exactly what
`MISSION_LLM_RUNNER` changing between daemon restarts does. Clearing a model back to *Inherit*
records nothing, and a provider you set yourself is never rewritten by a model choice.

The other half of the rule is what a row's own Provider select does: because it is a statement
about exactly that row, changing it sends that row's model back to *Inherit* unless the new
provider offers the same id, and the row says what it reset.

Codex deep and balanced calls inherit the highest-versioned visible Sol in the signed-in
account's model catalog. When discovery fails or the catalog offers no visible Sol, they
use the highest-versioned Sol in the built-in catalog. Saved models and environment
overrides retain precedence. Cheap jobs use `gpt-6-luna`.
Claude's deep, balanced, and cheap fallbacks use Opus 5.5, Sonnet 5, and Haiku 5.5. Gemini's use
`gemini-2.5-pro`, `gemini-2.5-flash`, and `gemini-2.5-flash-lite`. Saved
model choices remain pinned to the exact id the operator selected.

Claude Code 2.1.354 and later support `claude-opus-5-6` and `claude-sonnet-5-6` for tasks and
residents. Both default to a 1 million token context window and support `low`, `medium`, `high`,
`xhigh`, and `max` effort, with `medium` as the provider default. Mission Control uses the
installed Claude Code's resolution of the `opus` and `sonnet` aliases when it discovers the
catalog. [Claude Code model configuration](https://code.claude.com/docs/en/model-config)

Whatever route a provider and a model arrive by - a saved config, an environment variable, an
upgrade, a hand-edited blob - a job never spawns on a pair its provider cannot honour. A model id
positively known to belong to the *other* provider is replaced with this provider's own cheap
default and the row says which id was dropped. An id in no catalog is a new or custom model and
passes through untouched, because model ids are free text.

## Reasoning effort for background work

In **Settings > Models**, background jobs, Foreman roles, and GitHub Inspector reviews have a
**Reasoning effort** setting. Voice routing always runs with thinking off. **Provider default** lets the selected provider and model choose.
An override takes effect on the next evaluation. Foreman picks up changes when it next reads
its settings at the start of a worker pass. Retries within one evaluation keep the effort from
the first attempt.

The available levels follow the effective provider and model. If either changes and the new
combination cannot use a saved level, the row shows the unsupported level and the call uses
**Provider default**. The saved choice applies again if the combination later supports it.
Calls already in progress keep the effort they started with.

Foreman's Review effort also applies to its ship-recovery reviewer. GitHub Inspector uses one
setting for full reviews and follow-up replies, with one difference from the other rows: until
you choose, a full review runs at `xhigh` and the row shows `xhigh`, while replies use the
provider's default. A level you choose applies to both. Choosing **Provider default** is a
choice too, and turns the `xhigh` review default off. A judging Persona's pinned effort takes precedence
over the Ensemble evaluation setting. Workflow Persona and reviewer-node settings continue to
control Workflow reviews.

## The background jobs

**The model** is per job:

| Job | Default | Env | What it does |
|---|---|---|---|
| Task title | `claude-haiku-5-5` | `MISSION_TASK_TITLE_MODEL` | Names a dispatched task whose Title was left blank, for the card and the branch |
| Goal | `claude-haiku-5-5` | `MISSION_GOAL_MODEL` | Reconciles instructions with the objective, derives the card sentence and tactical focus, and summarizes [proposed intent changes](sessions.md#intent-cards) |
| Away digest | `claude-haiku-5-5` | `MISSION_AWAY_DIGEST_MODEL` | Narrates what the fleet did while you were away, over the deterministic rollup |
| Workflow context | `claude-haiku-5-5` | `MISSION_WORKFLOW_CONTEXT_MODEL` | Compacts Preview evidence, canonically reconciles authored criterion ids, and suggests proof classes without replacing the preserved goal, human decisions, author declarations, or deterministic readiness rules |
| Ensemble evaluation | `claude-haiku-5-5` | `MISSION_ENSEMBLE_COMPARISON_MODEL` | Ranks Best-of-N candidates, mines a Consensus run's divergences, or scores one Panel-vote ballot per judge, all tool-less. A judging Persona's own model wins over this |
| Voice routing | Latest Haiku (`claude-haiku-5-5`), latest Luna (`gpt-6-luna`), or latest Hydrogen (`gemini-4-hydrogen`) per provider | `MISSION_VOICE_ROUTING_MODEL` | Settles a spoken sentence the names alone could not: who was meant, or a split across two agents. Behind the `voice` preview; see below |
| Inbox summaries | `claude-haiku-5-5` (or provider cheap default) | `MISSION_INBOX_SUMMARY_MODEL` | Combines 2 to 12 eligible unread Replies per verified conversation using its verified original provider only. Behind the `focused-inbox` flag, on by default; see below |

The configurable models resolve the same way [Foreman's four](foreman.md#which-model-foreman-runs-as) and the
[GitHub Inspector's one](inspector-and-shipping.md#the-review-model) do: **your setting, then the environment variable, then the
shipped default**. Clearing a field means "fall back", never "run with no model" - an unset
`--model` inherits whatever the CLI happens to default to, which is the priciest tier available
and is not recorded anywhere. The panel prints which of the three won, because an environment
variable set in the daemon's shell outranks the box and would otherwise be invisible from the
browser. Each field is a select backed by the same browser model catalog as dispatch. Codex and Pi
discover their rows from the installation and account Mission Control will actually launch. Claude
also discovers its models through a no-turn SDK handshake, resolving family aliases to stable model
ids and leaving account defaults and modes out of the picker. Shipped Claude choices remain visible
with a note when the account does not report them. A value saved by another version or through configuration
remains selected as **not currently reported** instead of being dropped, so catalog loading or
failure cannot rewrite the configured model.

**Voice routing** is the one job whose provider follows its subject rather than this panel: a
sentence to Claude sessions runs on Claude, one to Codex sessions on Codex, and only a mixed or
other set of agents takes the job's own provider. Its model is configurable in **Settings > Models**
(or via `MISSION_VOICE_ROUTING_MODEL`), defaulting per provider to the latest Haiku (`claude-haiku-5-5`),
latest GPT Luna (`gpt-6-luna`), or latest Gemini Hydrogen (`gemini-4-hydrogen`), with thinking fixed off
and one attempt inside the shared five-second budget. The Claude rung ships off after its retest missed
that budget. Codex runs its configured or default Luna model, including for mixed candidates when Codex
is the selected background provider.
See [Voice addressing](voice.md#the-model-step). A decision model with a key, when one
is in use, answers before this job is asked.

**Inbox summaries** (`inbox-summary`, behind `focused-inbox`) never inherits the app-wide
provider default and offers no cross-provider override in **Settings > Models** (`PUT /api/llm/config`
refuses per-job provider overrides for it). Every invocation runs strictly on a daemon-managed
embedded (`sdk`) Claude, Codex, or Gemini session's verified original provider and daemon
account/endpoint scope (when no conflicting saved agent-environment auth or endpoint override is
configured), with one isolated tool-free attempt (no connectors, no MCP servers, no hooks, no
session persistence, 20-second timeout). Model and reasoning effort overrides apply within that
verified provider; terminal sessions, Pi sessions (which use Pi's own auth store), Factory Droid
sessions, unverified or mixed groups, and transports that cannot guarantee isolation (for example
Codex SDK or Gemini headless `agy`) stay on the deterministic **Local preview** without rerouting.

The title, goal, digest, and Workflow-context jobs are best-effort calls with a deterministic
fallback, so a missing or logged-out provider degrades their output rather than failing a
dispatch. An Ensemble evaluation is different: a provider failure or invalid reply fails its
durable, bounded attempt, and the engine never invents a recommendation or a question set.

Workflow-context compaction receives only the raw/refined goal and genuine human decision content.
Repository state, transcript evidence, evidence metadata, prior Persona feedback, automated
deliveries, and author coverage stay out of stable criterion extraction. A second source-only call
receives the extracted canonical criteria plus bounded author claim ids and text, and semantically
reconciles those claims without changing the stable result. It receives the claims that are matched by their own prose:
those citing no criterion, and those carried from an earlier submission whose cited id no longer
resolves. A repair that cites the ids the preflight packet published therefore maps
deterministically and makes no call, and a citation this submission's author wrote that resolved
to nothing is refused by name rather than handed back to inference. Its schema and failure boundary are
independent: an invalid reconciliation leaves the stable extraction intact and yields fail-closed
claim mappings. The daemon stores those packet-specific mappings outside the stable canonical
criterion records, deterministically remaps replacement ids by stable normalized criterion text,
and applies the fixed proof-role matrix. Same-intent evidence-preflight children reuse their
parent's stable criteria and reconcile replacement claims deterministically without either model
call. A failed stable extraction records readiness as unavailable when coverage exists, but never
blocks Phase 1 execution.

## Foreman's four roles

[Foreman](foreman.md) makes four distinct model calls, and they are on this page rather than in
Foreman's own panel. Review and Verify read a transcript, a diff and a policy and judge them;
Triage is the cheap router that keeps most sessions away from Review at all; Backlog reads the task
list once per change and orders it by what depends on what. Their cost profiles genuinely differ,
which is why each row carries its own provider as well as its own model - the deep pair can run on
one account while the cheap pair runs on another.

Foreman's grid leads with an **All roles** row. That is Foreman's group-level provider, and it is
what *Inherit* means on the four rows beneath it - one more rung than a background job has:

    a role's own provider  →  Foreman's All roles  →  app-wide default  →  MISSION_LLM_RUNNER  →  shipped default

Everything else is the same rule, deliberately: pinning a model pins its provider, changing a
row's own provider sends that row's model back to *Inherit* unless the new provider offers the same
id, and a pair no provider can honour is replaced at resolution with the row saying which id was
dropped. Changing **All roles** re-resolves only the roles still inheriting; a role that already
carries a model keeps the provider it was saved under.

A provider is recorded only by a write that reaches that pair - saving the row's model, or moving
**All roles**. Changing an unrelated Foreman setting leaves an inheriting row inheriting, so a row
that has never chosen a provider is never quietly given one. The two cases also record different
answers, on purpose: saving a model records the provider that **model** belongs to, because the
operator just chose it, while an **All roles** move records the provider the row was **running
on**. A row carrying a model saved by an older build has no recorded provider, and a group move is
not evidence about it - so it keeps the account it was already being spent on rather than being
carried somewhere it has never run.

That last sentence describes a **fix**, not only a rule. Before this, Foreman's panel cleared all
four model boxes whenever its provider select moved, which kept the pair valid as long as Foreman
had a provider of its own - but an unset one inherited the app-wide value, and changes to that
value did not pass through Foreman's clearing path. An installation with role models
saved and no Foreman provider set was therefore stranded on a mismatched pair by an app-wide
change. It is not stranded now: saving a model on a role **records the provider it belongs to in
the same write**, so the pair the operator chose is still the pair in force after the default moves,
and the role's own provider is what the row goes on showing. A model no catalog claims - a custom
or newly released id - records the provider it was chosen under instead, which is the same answer
from the only evidence there is.

The models Foreman launches a backlog *task* with are a different question - they choose what a
launched agent runs as rather than what Foreman itself spends - and stay under
**Settings → Foreman → Launches**.

## The GitHub Inspector's review

The [GitHub Inspector's](inspector-and-shipping.md#the-review-model) single review model is here
too, as a one-row grid with the same vocabulary. Whether it posts anything is Dry run versus Live,
which stays under **Settings → GitHub Inspector** with the rest of its posture.

**Leaving its provider unset now means what it says.** It used to resolve to a literal `claude`,
which made the Inspector the one subsystem in the app that ignored the app-wide default and
[`MISSION_LLM_RUNNER`](configuration.md) - an operator who had pinned everything to one provider
got a Claude review anyway, with nothing on screen saying so. An unset Inspector provider now
follows the same ladder as everything else on the page. **If you were relying on that fallback,
this upgrade changes which provider the Inspector spawns**; set its provider explicitly to keep
Claude.

**Saving its model pins its provider too**, exactly as a Foreman role's does. Choosing a Claude
review model while the provider is inherited records Claude in the same write, so a later app-wide
move to Codex cannot carry the row away from the model it was given. And if a pair no writer could
reach does turn up - a blob from an older build, a hand edit, `MISSION_LLM_RUNNER` moving between
restarts - resolution refuses it rather than spawning it, substituting a model from the same
**deep** tier and naming the dropped id on the row. A pull-request review is the only call this app
makes that writes where other people read; it is not the one to let run on a pair that cannot
exist, or to quietly downgrade to a cheap model.

## Task kinds

A dispatched **plan** can run on a different harness and model from a **ship**, chosen once here
instead of overridden by hand on every dispatch. One row per kind Mission Control launches, each
with an **Agent**, a **Model** and an **Effort**, and each of the three inheriting by default -
so an untouched installation dispatches exactly as it did before this existed.

**The three do not inherit from the same place**, and the panel's top row says which is which.
An inheriting Model or Effort falls through to that harness's default on *Settings → Harnesses*.
An inheriting **Agent** falls through to Claude, which is built in and has no setting anywhere:
there is no app-wide "default agent" to fall through to, and a harness card cannot supply one
because the question is which card to use. A row's own Agent cell is the only way to change it.

**`pipeline` has no row.** Conductor owns its downstream agent, model and effort, so a control
here could never reach the process it appears to describe. The row set is derived from the kind
registry rather than listed, so a kind added later appears (or stays out) by declaring how it
launches.

**The three are not read at the same time, and the panel says so.** A task's `model` and `effort`
are stored as *overrides* - unset means "ask at launch" - so changing a kind's model reaches a task
already waiting in the backlog. A task's `agent` is not nullable: a task must be created holding
one, so the kind's agent is read **once, when the task is filed**, and from then on the row carries
an ordinary pin. Change a kind's agent and it reaches the next task filed; the backlog stays as it
stands. This is the one asymmetry worth knowing about the feature, and it is a property of the
schema rather than a choice.

**A model belongs to one harness.** A model id is agent-namespaced - `claude-opus-4-8` is not
something Codex can run - so a row that inherits its agent cannot pin a model at all, and its Model
cell is disabled with the reason on it. For the same reason a kind's model applies only when the
task's agent *matches* the agent that row names; a task pinned to another harness falls through to
that harness's own default (*Settings → Harnesses*) rather than being handed an id it will reject.
Changing a row's Agent sends its Model back to *Inherit* unless the new harness offers the same id
- the same rule the dispatch form has always followed.

**Every effort tier is checked, including a task's own pin.** A stored effort was chosen against
some harness at some earlier moment, and neither need still be true when the task launches - a
task filed with an inherited agent had no harness to be checked against at all. A level the
target cannot offer therefore falls to the tier below it rather than being passed on the strength
of having been chosen once. A creator that names an unsupported level is refused at the door
instead, so a recurring mission set to a level its kind's harness lacks fails its run visibly
rather than filing work that launches wrong.

**An effort is portable, and checked rather than matched.** The levels are one shared vocabulary,
so `high` chosen for planning means something on any harness, and a row may set an effort while
inheriting its agent. What narrows it is a capability check at launch: the level has to be one the
target harness offers *for the model this launch resolved*. Codex drops `max` on every model but
its newest two, so a `max` set for `plan` reaches a Codex launch on one of those and falls back to
the per-harness default on the others, rather than passing a flag the CLI rejects.

**Where the kind sits in the ladder** is written out under
[Which model wins](dispatch-and-backlog.md#default-model) - below Foreman's launch-only backlog
model, above the per-harness default.

The dispatch form still overrides any of this for one task, and it names the row when the row is
what applies: the Model option reads *"Default for plan - …"* rather than a bare *"Default"* that
would be pointing at the wrong tier. Choosing a Kind moves the form's Agent select to that kind's
harness - and never over a harness you picked by hand.

A task filed with no agent named at all - an agent's own `create_task`, for instance - takes the
kind's agent rather than a hardcoded Claude.

**The durable creators inherit too.** A **Recurring Mission** and a **task source** each carry
their own Agent, and both now offer *Inherit* alongside the harnesses. Left on *Inherit*, every
task they file takes the kind's agent **as each run fires** - so repointing a kind moves work
that was scheduled months earlier, without editing the mission. Naming a harness there is a pin
and still wins, and a mission or source saved before this existed keeps the harness it names, so
nothing already scheduled moves on upgrade. The same two rules as a kind row apply: an inheriting
template cannot pin a model (a model id belongs to one harness), and it may set an effort, drawn
from the levels every harness offers, because the harness it will get is not known until the run.

Claude's **advisor** is not a task-kind setting. It is chosen on **Settings → Harnesses** per
launch model, and by default sessions inherit Claude Code's own `advisorModel` setting. See
[Advisor](dispatch-and-backlog.md#advisor).

## What is not here

A [Persona's](workflows.md) model, and an Ensemble judge's, stay on the Persona. There is one per
row and no fixed number of them, so they are a field on a definition rather than an app setting
with a place on a settings page - which is the same reason they were never moved.

A workflow may override the Persona's pair for one reviewer node, and that lives on the
workflow node for the same reason: there is one per occurrence. It wins over the Persona, the
app-wide provider and `MISSION_WORKFLOW_PERSONA_MODEL` when the attempt resolves. See
[per-node provider and model](workflows.md#per-node-provider-and-model).

## Voice form conversations

Voice form filling has an internal provider service for one open form. Each conversation
has a unique instance and generation. The dashboard integration owns the draft and checks
the returned instance, turn, snapshot and field versions before applying changes. It can
acknowledge the current patch or supersede it. The service only suggests field edits,
uncertain fields and submit intent. The dashboard owns any action.

A Decision API is eligible when every new phrase matches an explicit fixed choice, multi-choice
add or remove, or intent clause. The batch offers unchanged and unsure answers. Free-entry or
unrecognized phrases use a signed-in subscription runner. Voice's **Automatic** preference checks
saved OpenAI Decisions, saved Jev, then environment OpenAI and environment Jev credentials, once
per provider. A named preference checks only that Decision API. **Off** goes straight to
subscription runners. The service rechecks configuration and availability on each turn.

| Transport | Form qualification |
| --- | --- |
| Claude print | A Claude Code auth-status probe must confirm a first-party claude.ai sign-in. The private invocation excludes API keys and alternate-provider variables, passes an empty tool list and settings-source list, disables hooks, skills, browser integration and account connectors, and uses strict empty MCP configuration. It requests JSON Schema output, disables session persistence and kills its process group on abort. |
| Claude Agent SDK | The same sign-in probe selects the same executable with a sanitized environment. The SDK supplies an empty tools and settings-source list, inline denials, strict MCP and a JSON Schema result channel. Persistence is disabled. The adapter owns the CLI child group and stops it on cancellation. |
| Codex exec | A login-status probe must confirm a ChatGPT sign-in. The probe and turn use the same configured CLI credential store. The runner requests Luna through the built-in OpenAI provider with API keys and endpoint overrides removed. It uses an ephemeral turn, ignores the rest of the user configuration and rules, disables shell, web search, skills, apps, plugins, hooks and MCP, and pins the chosen model to a copy of its bundled profile with tool declarations removed. Builds without the bundled profile are skipped. The runner validates JSON locally because the form patch omits unchanged keys and Codex's strict output schema requires every declared property. |
| Codex SDK | Unavailable for forms. Its current transport starts persistent exec turns and exposes no ephemeral option. |
| Gemini headless and GenAI SDK | Unavailable for forms. Antigravity can deny permission requests but still offers tools that run without asking. The GenAI SDK requires an API or Vertex credential. |

Qualified subscription transports use fresh ephemeral invocations. Native resume would require a
persisted session on these paths. On every turn, the runner receives one bounded replay of the
corrected form transcript, the current eligible values and schema, and the current fixed choice
lists. A superseded response and its intent are discarded. Each replacement receives the same
corrected context, with each speech segment sent once per attempt. A valid uncertain answer
ends fallback. Results include the provider and model that supplied the accepted patch.

Authentication failures pause that provider for the current credential generation until the
service verifies a sign-out and subsequent sign-in or detects credential rotation. Rate and
quota failures pause it until the reported retry time or 15 minutes if none is available.
The service keeps health in process memory under opaque credential identities. Each turn
gets up to 22 seconds, with up to 2 seconds per Decision API and 8 seconds per subscription
attempt including preparation. The conversation stops explicitly at 10 minutes, 32 speech
segments, 64 turn requests or 48 KiB of serialized context. An expired conversation or
exhausted provider chain leaves the draft available for manual completion.

Only the registered form's eligible field projection and its speech enter a provider
request. Field values and option labels are treated as data. Opening a form only warms
local executable lookup. Mission Control keeps form content and provider error bodies out of
its logs, telemetry and durable state. Usage reporting records model and token accounting
through the existing ledger. Providers process the content they receive under the
operator's existing account. The phase has no dashboard entry point.
