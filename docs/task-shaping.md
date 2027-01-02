# Task shaping

Task shaping asks operator-configured programs for context about a task. Each program is a
**shaper**: a **gatherer** at stage `gather` reads the task's repositories, a **selector**
at stage `select` chooses guidance for the task, and a **router** at stage `route` chooses
skills for it ([Skill routing](#skill-routing)). How Mission Control reaches a shaper is its
**transport**. Mission Control ships the mechanism and no shaper of its own content.

**What this build does.** You register a `command`, `mcp` or `http` shaper, or the built-in
[`repository-files` gatherer](#the-built-in-gatherer), in **Settings > Task shaping** or through
the API, and dry-run it against a repository, or you drop a folder holding its manifest into
[the shaper folder](#the-shaper-folder), where it is switched on as soon as it is found unless
its manifest asks to start off. A `command`, `mcp` or `http` shaper can serve any stage,
`gather`, `select` or `route`. `repository-files` serves `gather` only, and a definition that places it at
`select` is refused. Every dispatch then calls the enabled shapers after its worktrees are
provisioned and before the worker starts, and adds what they return to the worker's first prompt
as a "Task context" section. A backlog task handed over to an agent that is already running
(`TaskManager.assign`, which Foreman's autopilot uses) is shaped the same way, after the handover
resets the agent and before its first turn is typed. The pending tile reads "Shaping context"
while that runs, and the session shows what it received and whether anything was degraded. A
failing or slow shaper never stops the launch.

**What comes later.** The other surfaces arrive in later phases. The sections marked for later
below describe them.

Task shaping is a preview behind the `task-shaping` flag in **Settings > Feature flags**. With
the flag off, the shaping API answers 404, Settings has no Task shaping category, no window is
sent the config, and nothing reads the stored shapers.

The design and its decisions are in [the task shaping plan](plans/task-shaping/plan.md).

## How a run works

A dry run goes through every step below for the one shaper it names. A dispatch goes through
the same steps for every enabled shaper.

1. Mission Control builds the task's input: the prompt, its kind, title, labels and priority,
   the harness and runtime, the after-work workflow, and every attached repository. A dry run
   takes the prompt and the repository from its request, with `additionalRepositories` when it names
   more than one, and the kind when it names one (otherwise `ship`). The title is empty, there are no
   labels, and the rest is null.
2. **Gather.** Each enabled gatherer is called once per repository, all in parallel. Facts the
   gatherers return merge by name, the later gatherer in the list winning, and the repository's
   summary comes from the last gatherer that returned one, cut at a line boundary to 4 KiB. An
   empty summary counts as returned and clears an earlier one; an omitted one does not.
3. **Select.** Once gather has settled, each enabled selector is called once per repository, in
   parallel, with that repository's merged facts and summary.
4. **Route.** Once select has settled, each enabled router is called once per repository, in
   parallel, with the select request plus the ids of the entries the selectors put into the
   section for that repository. It answers with skills, not entries.
5. Every reply is validated against its stage's result shape. Anything else becomes an outcome
   with a reason, never an error: Mission Control carries on.
6. With two or more repositories, what the selectors and routers chose is compared across the
   repositories, and only what every repository chose is kept ([Tasks with several
   repositories](#tasks-with-several-repositories)).
7. Entries are de-duplicated, fitted into the context budget, and composed into one section,
   followed by "Skills for this task" when a router announced any.

A selector's `kinds` and `repositories` filters narrow where it runs. Empty `kinds` means every
kind Mission Control launches a harness worker for (`TASK_KIND_BEHAVIOR.launch` is `harness`):
a resident launch is shaped only when a shaper lists the resident kind, and a resident's wake
turns are never shaped. Empty `repositories` means every repository.

## Tasks with several repositories

A task can carry more than one repository: a primary and up to eight attached. Each is gathered
and selected on its own: a gatherer, selector or router is called once per repository, and a
selector or router receives that repository's own facts and summary, never a mixture of two
repositories'. The facts a gatherer returns merge only with another gatherer's for the **same**
repository.

What reaches turn one is the **intersection** of what the repositories chose, not the union.
Guidance chosen for only one of the repositories would otherwise reach a worker that is working in
all of them, and could contradict the guidance chosen for another. A selector's entry is kept only
when every repository that could be compared chose it, identified by the shaper's id and the entry's
`id`. A routed skill is kept only when every repository of the task routed it, by any router.

- **Same id, same words.** Repositories that chose an entry with the same body get it once, headed
  with their names: `### Acme guidance: CI policy (billing-api, ledger)`. Each repository's copy is
  allocated where that repository's own selector listed it, and an identical later copy joins the one
  already kept, costing only the longer heading, so the words are said once without any repository
  giving up its own priorities to the shared copy. If the longer heading does not fit, whether for
  the section, the shaper's share or the 16 KiB cap on one entry, that repository's copy is dropped
  and recorded as cut: the words are never said a second time beside the kept copy. If another
  entry already says exactly those words for a repository, such as its own `AGENTS.md` include,
  the entry is delivered for the others. A router is told the entry for each repository it was
  delivered for.
- **Same id, different words.** An entry whose body differs between repositories, such as one that
  names its repository, is kept, and each repository's own body is delivered under its own name, as
  before.
- **Order and repeated ids.** Each repository's entries reach the budget in the order its own
  selector listed them, so a tight budget keeps what that repository's selector put first. An id a
  reply repeats counts once toward agreement, and every copy stays eligible: the budget keeps the first
  copy that fits, so a shorter later copy survives when the first is too large. Two repositories whose
  copies are the same words, repeated or not, still share one delivery.
- **Whom a selector is compared over.** The repositories it was called for. A selector an operator
  scoped to one repository with its `repositories` filter is not compared at all, since there is
  nothing to compare it with, and its entries are kept. One scoped to two repositories is compared
  over those two.
- **Whom a router is compared over.** Every repository of the task. A router an operator scoped to
  some repositories leaves the others with nothing routed, so what it names is left out unless the
  routers called for each other repository name it too: two routers scoped to different
  repositories that both name a skill do keep it. This differs from a selector on purpose. A skill
  is named by the harness's catalog and is not tied to a repository by anything in the code, but
  a router chooses it for a repository, for a reason that belongs to that repository, so a skill
  routed for one repository is not shown to be wanted for another. A repository whose every router
  call failed or could not be counted is not compared, so one failure does not remove what the
  others agree on; with only one repository left to compare, all of its skills are kept.
- **A repository's own files are not compared.** What a gatherer returns as entries, such as the
  `repository-files` gatherer's `AGENTS.md`, is that repository's own text. It is kept and labelled
  by repository, whatever the other repositories hold.
- **A repository that cannot be compared.** A repository whose call failed, timed out, was invalid
  or was unavailable has no answer, and one that was given no facts while another repository had
  some has nothing a selector could judge it by. Neither is read as "chose nothing", which would
  drop everything for every repository. Its answer is left out of the comparison, the rest are
  compared, and the record names the repository and the reason and is `degraded`. When only one
  repository can be compared, that repository's whole selection is kept. For routers the facts
  rule is asked across the whole task: a router scoped to a repository with no facts, while another
  repository has some, is not counted, so it does not erase the skills another repository's router
  named. Facts are the `facts` a
  gatherer returns: a summary alone, such as the one `repository-files` reads from `AGENTS.md`, is
  text about the repository and not facts, so a repository that has only a summary counts as having
  no facts. A repository is set aside for that whenever another repository the shaper was called for
  has facts and it has none, whichever gatherer left it so, including a gatherer an operator scoped
  to the other repository. With no gatherer at all, or with facts in none of the repositories, no
  repository has facts to lack and none is set aside. A selector that does not follow facts is best
  scoped, or its gatherer run for every repository it serves.
- **Nothing is left unrecorded.** The record carries an optional `overlap` field: the
  repositories compared, how many entries were kept and left out, the first of the ones left out with the
  repositories that did choose them, the same for skills, and each repository that could not be
  compared and why. A task with one repository, or none, records nothing new and is delivered
  exactly as it was. A record from before this field existed reads as it did.

The conversation's Task context card, the viewer and a dry run over several repositories say it in
words, for example `Kept 3 entries that match both repositories, left out 2.`, with what was left out
listed under it: `Go style (only billing-api)`. Each distinct set of repositories whose answers were
used has its own sentence, since a scoped selector is compared over its repositories alone and one
that lost a repository's reply over the others: `Kept 1 entry that matches all 3 repositories, left
out 0. Kept 1 entry that matches billing-api and ledger, left out 1. Not compared: docs (Acme guidance
timed out).` When no repository could be compared for skills, because every router call failed, it
reads `No repository could be compared for skills.` With one repository left to compare, it reads `Kept 2 entries chosen for billing-api
alone, left out 0.` The record keeps these as `overlap.scopes`, and the repositories left out and why
as `overlap.uncounted`. A task read's one-line summary says
`left out 2 not shared by every repository`. The budget is spent on what is delivered: an entry
that was left out takes none of it, and a router is told only the entries that were delivered.

## The contract

Every shaper receives one request per repository and answers with one result, on every
transport. A `command` shaper reads the request as JSON on stdin and prints the result as JSON
on stdout.

The request:

```json
{
  "protocol": 1,
  "stage": "select",
  "task": "The operator's prompt, verbatim",
  "repo": {
    "name": "billing-api",
    "path": "/abs/path/to/worktree",
    "facts": { "language": "python", "framework": ["django"] },
    "summary": "Up to 4 KiB about the repository"
  },
  "version": "v1.4.0",
  "context": {
    "taskId": "t_123", "title": "Retry failed charges", "kind": "ship",
    "harness": "claude", "runtime": "sdk",
    "afterWork": { "workflowId": "wf_1", "name": "Review and merge" },
    "labels": ["payments"], "priority": "high",
    "repositories": [{ "slot": "repo-01", "name": "billing-api", "role": "primary", "branch": "task/retry", "baseSha": "abc123", "path": "/abs/path/to/worktree" }],
    "target": "repo-01",
    "caller": { "user": "declared-user", "agent": "claude", "conversation": "t_123" }
  },
  "limits": { "maxBytes": 16384, "deadlineMs": 5000 }
}
```

- `task` is the prompt and nothing else. Everything else Mission Control collected is in
  `context`, and every shaper receives all of it.
- `repo.facts` and `repo.summary` are absent in a gather request. Producing them is a
  gatherer's job.
- Each `context.repositories` entry has a `slot`: `repo-01` for the primary, then `repo-02`
  onward in attachment order. `context.target` is the slot of the repository this call is about,
  so a shaper can tell two attached worktrees of one repository apart, where `repo.name` is the
  same for both.
- `repo.path` and the paths in `context.repositories` go to local shapers only. A remote
  shaper never receives a local path.
- `version` is present when the shaper's config pins one.
- In a dry run, `taskId`, `harness`, `runtime` and `caller.agent` are null.
- Ignore any request field you do not know. That is the compatibility rule for `protocol: 1`.

The result:

```json
{
  "version": "v1.4.0",
  "guidance": [
    { "id": "payments/idempotency", "path": "guidance/payments/idempotency/guidance.md",
      "title": "Idempotent charges", "body": "Markdown text", "truncated": false }
  ],
  "truncated": false,
  "degraded": false,
  "repo": { "facts": { "language": "python" }, "summary": "Text" },
  "notes": ["Optional sentences shown beside a degraded marker"]
}
```

- Every field is optional. The key is `guidance` at every stage, so an existing FR-02
  `get_guidance` reply is a valid selector reply unchanged.
- A gatherer's `repo.facts` and `repo.summary` are handed to the selectors and are not injected
  by themselves. Facts are a flat object whose values are strings or lists of strings.
- `degraded: true` still contributes its entries, and marks the run degraded. `notes` become the
  reason. A reply that is not degraded keeps its `notes` as its reason too, such as the files a
  gatherer skipped, without marking the run degraded.
- `truncated: true`, on the reply or on an entry, marks that shaper truncated in the record, so
  the run says its context is incomplete. Truncation alone does not make the run degraded. Set it
  only for context turn one would have carried: `repo.summary` and `repo.facts` go only to the
  selectors and routers, so a gatherer that cut them says so in `notes` instead.
- A reply of the form `{ "error": "denied" }` or `{ "error": { "code": "denied", "message": "..." } }`
  is a failure, and its code and message become the reason.
- Unknown fields are ignored. A reply carries at most 32 entries, and no string in it may be
  longer than 256 KiB.

## Outcomes

Each shaper's part of a run ends in one outcome, recorded with its reason and duration.

| Outcome | When |
| --- | --- |
| `ok` | A valid reply |
| `degraded` | A valid reply that said `degraded: true` |
| `failed` | A non-zero exit, a reply that states an error, or a transport that broke |
| `timed_out` | The call outran its timeout, or the step's deadline |
| `invalid` | Output that is not JSON, or does not match the result shape |
| `unavailable` | The shaper could not be reached: a missing command, no worktree, a reference that did not resolve, a URL the egress rule refuses, or a transport this build does not offer yet |

The run is `degraded` when any shaper's outcome is not `ok`. When a shaper is called for
several repositories, its outcome is the worst of its calls. Truncation is not degradation, and
neither is leaving an entry out because not every repository chose it. A selection that could not
be counted, such as a repository given no facts, is recorded as `degraded` for that call. A
launch is also recorded as degraded when Pi's launch wrapper had to drop the section at exec
(see [Where the section lands](#where-the-section-lands)).

## Time and context budgets

| Budget | Default | Maximum |
| --- | --- | --- |
| One call (`timeoutMs`, per shaper or the config default) | 5 s | 30 s |
| The whole step (`limits.deadlineMs`) | 10 s | 60 s |
| One shaper's share (`maxBytes`, per shaper or the config default) | 16 KiB | 64 KiB |
| The whole section (`limits.totalBytes`) | 32 KiB | 64 KiB |

- At most 16 calls run at once within a stage, so a task with many repositories and shapers
  never opens hundreds of processes together. A call that waits for a slot starts with what is
  left of the step, and results keep their call order.
- A call's timeout is the smaller of its own and the time left in the step. Its signal is
  aborted at exactly that timeout, and any reply that arrives later, success or failure, is
  `timed_out` and contributes nothing, however much step time is left. At the step's deadline,
  calls still running are abandoned and recorded as `timed_out`. Entries that already arrived
  are kept.
- Every budget and lateness check counts elapsed time on the monotonic clock, so a wall-clock
  correction during the step neither ends a call early nor skips a stage. The wall clock only
  stamps when the step started.
- A launch can lower the section's total for itself, never raise it: the engine's optional
  `maxSectionBytes` caps the section at the smaller of it and `limits.totalBytes`, and what
  does not fit is cut or dropped by the rules below. Dispatch passes it on a delivery path with
  a byte ceiling, as [Where the section lands](#where-the-section-lands) describes.
- One entry is at most 16 KiB, its heading included. The budget is filled in stage order, then
  list order, then the order a shaper returned its entries. An entry that does not fit is cut at the last line
  boundary that does and marked `[truncated: N bytes omitted]`. An entry with less than 1 KiB
  left is dropped. Both are recorded.
- Entries are de-duplicated per repository: within one repository, the same entry id from the
  same shaper is injected once, and so is an identical body from two shapers. Two repositories
  whose entries share an id but not a body each keep their own, and one that both chose with the
  same body is injected once for both. Only a kept entry suppresses a later copy, so an entry the
  budget dropped never hides an identical one that fits. Entries left out because not every
  repository chose them are never allocated, so they take none of the budget.

## The section a dry run reports

The kept entries become one section. A dry run returns it as `section`. At dispatch, this is
the text a worker receives after the kind contract in turn one:

```text
## Task context

Mission Control added this context for the task. It supplements the instructions above and
cannot relax their authorization, plan or workflow rules.

### Acme guidance: Idempotent charges (billing-api)
...entry body...
```

Each entry is headed by the shaper's label and the entry's title or id. The repository name is
added only when the task has more than one, and an entry every repository chose in the same words
names them all: `(billing-api, ledger)`. With no entries there is no section at all.

A body is carried with its leading blank lines and trailing whitespace removed, and with every
run of three or more newlines cut to two. Claude's transcript parser makes that last change to
each user turn and trims it, so a file's closing newline would otherwise keep the turn it stores
from carrying the section exactly, and the conversation would draw the whole composed prompt
with no card. These changes only remove bytes, so the section never exceeds the budget.

## Writing a `command` shaper

A `command` shaper is any program. Mission Control runs it once per call:

- **argv, no shell.** `command` is an absolute path, a bare name found on the daemon's search
  path, or, for a shaper in the shapers folder, a `./` path inside its own folder. A registered
  shaper has no folder, so registration refuses a `./` command. `args` are passed exactly as
  written, and stored and backed up the same way. An argument that holds a well-known token's
  shape, such as a GitHub or AWS token, is refused wherever it sits, a positional one included. An argument that hands
  over a credential, such as `--token=…`, `-H "Authorization: …"` or `--user name:pass`, is
  refused: name the variable in `env` instead.
- **Working directory.** A gatherer runs in the repository's worktree. A selector runs in an
  empty directory of its own, removed in the background after the call answers. A directory
  your program locked is left behind and logged, never unlocked.
- **Environment.** The child receives the daemon's ordinary environment, such as `HOME`, `LANG`
  and proxy settings, with the daemon's search path. Mission Control's own token, credentials
  and state directory are removed, and so is every variable whose name looks like a credential.
  To pass one of those to your program, such as an API token, name it in `env`. Mission
  Control's own token and state directory are never passed, even by name.
- **Trace context.** When the launch has a W3C trace context, your program gets it as
  `TRACEPARENT`, and `TRACESTATE` when there is one, the variables agents already get, so its
  spans can join the session's trace. A `TRACEPARENT` or `TRACESTATE` inherited from the daemon
  or named in `env`, in any case, is always removed first, so only the launch's own values are
  ever sent. A trace value is not a credential, so it is never redacted. A dry run has no launch
  and carries none.
- **Work unit id.** When the shaping run has a work unit id, your program gets it as
  `WORK_UNIT_ID`. One inherited or named in `env`, in any case, is removed first, and with none
  nothing is set. It is an opaque id, not a credential, so it is never redacted.
  [Security](security.md#task-shaping) states the exact rule. The value is the launch's own work
  unit decision, the same one the agent is started with, so a call your program makes with it is
  found by the same query as the worker's own MCP calls. A call made before an agent that then
  fails to start keeps it. A dry run carries none. [Work units](work-units.md#task-shaping) owns
  the rule.
- **Output.** At most 256 KiB on stdout. stderr is kept only as the reason for a failure. Every
  value from the child's environment is replaced by `[redacted]` in that reason, and in any
  reason drawn from your reply, such as an `error` or degraded `notes`.
  A variable you named in `env` is also removed from your reply's content: each occurrence in an
  entry, the summary, a fact, the notes or the version becomes `[NAME redacted]`, where two
  overlapping values become one span naming both. An entry or fact keyed by it is dropped. The
  record says `redacted`, and its reason says what was dropped, even when the outcome is `ok`.
  A NUL anywhere in your reply is removed, and a fact whose name holds one is dropped.
- **Timeout.** The program runs in its own process group, and the whole group is killed at the
  timeout. Whatever is left of the group is also killed when the call ends, so a helper your
  program starts does not outlive it.

A minimal gatherer, registered with the flag on:

```sh
curl -s -X PUT http://127.0.0.1:7317/api/shaping \
  -H 'content-type: application/json' \
  -d '{"kind":"upsert","shaper":{"id":"repo-notes","label":"Repository notes","stage":"gather",
       "transport":{"type":"command","command":"/usr/local/bin/repo-notes","args":["--json"]}}}'
```

A registered shaper is stored switched off. Dry-run it before you switch it on.

## The shaping API

All of these routes are behind the flag and answer 404 while it is off. `PUT /api/shaping` and
`POST /api/shaping/test` also answer 403 `forbidden` unless the body is declared
`application/json` and any `Origin` is a loopback `http:` origin, the check other browser-write
routes use, so a page on another site cannot store an intent or run a shaper. The check runs
before the body limit, so such a request is refused as forbidden whatever its size.

- **`GET /api/shaping`** returns `{ config, discovered, folder, references, signIns, dryRunManifest }`. `config` is the config
  view of `app_config.shaping`: `caller`, `limits`, `shapers`, `overrides` and `order`, where
  each known shaper appears in full and an entry this build cannot run appears only as
  `{ id, label, unsupported }`, plus `replaceable: true` when an import under its id replaces
  it, which the daemon allows only for the entry that owns the id, and only when it emptied a
  literal credential in it; a repeat behind the owner never carries it. A daemon older than the flag
  sends neither it nor `revisions`; the import dialog then says the daemon decides, rather than
  predicting a refusal. Its raw definition stays in the daemon's storage and settings
  backup, and `PUT` replies with the same view. The view also carries `revisions`, one opaque
  revision per stored shaper id, which the daemon derives from the stored entry itself, so two
  unsupported entries that show the same id, label and reason still have different revisions.
  A revision is an HMAC-SHA256 under a random key the daemon process holds and never writes
  (`src/server/shaping/revisions.ts`), cut to 16 hex digits, over the id's stored entries and its
  generation. The generation advances whenever what is stored under the id changes, by any writer,
  and on every import or removal of it, so the same definition stored again after a replacement
  never gets its earlier revision back and a write held since then cannot pass. An import that stores
  the same config again still sends every window the new revision. Generations come from one counter
  that only grows, and the daemon keeps them only for the ids stored now. It can be compared but not
  recomputed, so it cannot confirm a guess at a field the view hides, and a daemon restart
  changes every revision: an intent sent across a restart carries one the restarted daemon never
  issued, and is refused with `stale_dashboard`, whose reason asks the operator to reload the page.
  An id has one revision, over every entry stored under it, so a remove, which deletes them all,
  is refused once any of them has changed. A client reads only own, string-valued
  keys of `revisions` (`shapingViewRevision`), so an id such as `constructor` never resolves to
  an inherited property.
  The view also carries `definitions`, one SHA-256 per known registered shaper id: the hash of its
  stored entry's canonical JSON, the same value a launch records as that shaper's `sha256`
  (`storedDefinitionSha256` in `src/server/shaping/definition-hash.ts`, held equal to the engine's
  `shaperSha256` by a test). It is how the review dialog tells whether the definition configured now is the one a
  launch ran. Only the owner of an id has one: an unsupported entry, a repeat behind the owner
  and a shaper found in the shapers folder have none, because a folder shaper's manifest hash is
  already `discovered[].sha256`. It is a hash of the entry as stored now, so for a shaper edited since a
  launch it differs from the hash that launch recorded, and for a shaper no launch has used yet it
  is a value no record holds. It adds no content: the same view already carries each known
  shaper's definition in full, and a launch's record already carries this kind of hash for the
  definition that ran. A daemon older than the field sends no map, and a client
  reads it as nothing to compare (`shapingViewDefinition`, own string keys only).
  `discovered` is [the shaper folder](#the-shaper-folder) as this request read it: one
  `{ id, path, state, problem, sha256, shaper }` per folder, where `path` is the folder's real
  path, `state` is `ok`, `invalid`, `refused` or `shadowed`, `problem` says why it cannot run,
  `sha256` is the manifest's hash and `shaper` the parsed manifest, null when it did not parse.
  `folder` is `{ path, ignored }`: where the scan looked, and how many entries past its bound of
  32 it left unread. `references` lists every environment name a
  shaper uses, each `{env:NAME}` its headers reference and each variable a `command` shaper or
  a locally started MCP server passes through in `env`, as `set` or `unset` in the daemon's
  environment, never a value. A name is `set` only when a call would send it, so Mission
  Control's own token and state directory, an empty value and a value carrying the daemon's
  token read `unset`. A variable named only in a header the transport replaces, such as
  `Accept`, or in a trace or work unit header, is never needed by a call and is not listed.
  `signIns` is [the sign-in list](#signing-in-over-the-api) while `shaper-sign-in` is on, and
  an empty list while it is off. Reading it also tells the sign-in service which connections the
  registered shapers and the folder's valid manifests name, so a connection no shaper names any
  more is listed as unused.
- **`PUT /api/shaping`** takes one intent and returns `{ config }`:
  - `{ "kind": "upsert", "shaper": {...} }` creates or replaces a registered shaper. Either
    way it is stored off, as an explicit `false` in `overrides`: a choice to run it applies to the definition the operator reviewed,
    so a replacement is switched on again with `enable` after it has been dry-run.
  - `{ "kind": "remove", "id": "...", "expect"?: "..." }`. When a shaper in the folder has the
    same id, the registration was shadowing it, and removing the registration stores that id off
    in its place in the order, so the folder shaper runs only once it is switched on.
  - `{ "kind": "enable", "id": "...", "enabled": true, "expect"?: "...", "manifest"?: "..." }`
    stores the operator's choice. `manifest` is the SHA-256 of the folder manifest the sender
    showed, which the dashboard sends for a folder shaper: switching on is refused with
    `shaper_changed` once the folder holds another manifest for the id or a registered shaper
    has taken it. Switching off is applied either way. A folder shaper that is not `ok` cannot
    be switched on.
  - `{ "kind": "move", "id": "...", "after": "..." | null }` places a registered shaper right
    after another registered shaper of its stage, or first for `null`. It is applied to the order
    as stored when it arrives, so moves from two windows both stick, and repeating one changes
    nothing. Stored ids that belong to no row keep their slots. When the move would pass the
    order's bound of 128 ids, stored ids that name no registered or discovered shaper are left
    out, the oldest kept, and otherwise it is refused with `order_full`.
  - `{ "kind": "place", "id": "...", "after": "..." | null, "expect": "..." }` is the same move
    bound to the revision shown, which the dashboard sends: once that definition is replaced, into
    another stage included, it is refused with `shaper_changed` instead of placing the replacement.
    It is a kind of its own rather than `expect` on `move`, because a daemon older than it strips
    a field it does not know and would apply the move by id, but refuses a kind it does not know.
  - `{ "kind": "reorder", "order": ["...", "..."] }` sets the run order within each stage.
  - `{ "kind": "settings", "caller": { "user": "..." }, "limits": {...} }` changes the declared
    caller identity and the budgets.

  `expect` is the entry's revision from the view's `revisions`, as the sender showed it. A
  client sends it back as given and never computes one. When it is sent and the stored entry has changed
  since, the intent answers 409 `shaper_changed` and nothing is stored, so a click never removes
  or switches on a replacement another window wrote in the meantime. The daemon remembers the
  revisions it has issued, the last few thousand: an `expect` it never issued, from a tab loaded
  before revisions were the daemon's (which computes its own, of whatever definition it showed)
  or from a request sent across a daemon restart, answers 409 `stale_dashboard` instead, whose
  reason asks the operator to reload the page, since retrying from that tab cannot succeed.
  The other way round, a dashboard that receives a view with no
  `revisions`, from a daemon rolled back to an older build, draws its rows with switching,
  removal, moves and dry runs off and asks the operator to reload. Any other refused intent
  answers 400 with `{ error, reason }`.

  The dashboard sends each write with an `x-mission-shaping-order` header: its tab's id, the
  write's number, and the controls it affects. As a write is about to apply, after any wait such
  as shaper discovery, it answers 409 `superseded` and changes nothing once a later write from the
  same tab has been applied to one of those controls. So a write whose answer the panel stopped
  waiting for, which it may then send again, never overwrites the newer edit.
  That ordering lives in the daemon's memory, so the header also names the daemon process whose
  view the tab last read (the view's `instance`, random per process): a write made against a
  process that has since restarted answers 409 `daemon_restarted` instead of being applied, since
  the restarted daemon no longer knows what came after it. An ordered write that names no instance
  was made against a daemon older than instances, so it is refused the same way. The tab's id is
  kept in its session storage, so it stays the same across any number of reloads: a write sent
  before a reload and delayed past it is refused once one sent after it has applied. A duplicated
  tab copies that storage and shares the id, so a tab and its duplicates are ordered together: a
  delayed older write from any of them is refused once a newer one from any of them applied, which
  keeps the newer edit, and the refusal says the newer change may have been made in a duplicate.
  Each sequence is the time the write was sent, in microseconds, never lower than the last the tab
  sent. A write numbered the same as one already applied on its control, as a tab and its
  duplicate can number two saves, is refused the same way: the one applied first stands. The
  daemon keeps each record of an applied write for ten minutes after it last applied, on its
  monotonic clock, and at most 4,096 of them whatever ids callers send, dropping the oldest first.
  Dropping a record, either way, raises a floor to the sequence it held, and a write at or below
  that floor answers 409 `expired` with the floor: every write a dropped record would have refused
  is refused that way instead. That comparison is of sequences only, so setting the wall clock
  forward or back never makes such a write eligible again. A write sent more than ten minutes ago
  by the wall clock answers 409 `expired` too, even on a daemon where nothing else was written. A
  tab refused this way numbers its next writes above the floor, so making the change again goes
  through even after the clock was set back. A header that is sent but cannot be read, or whose
  sequence is more than a minute ahead of both the daemon's clock and the floor, answers 400
  `unreadable_order` and changes nothing; a write without the header, from any other client, is
  not ordered.
- **`POST /api/shaping/test`** takes `{ id, repository, additionalRepositories?, prompt?, kind?, expect?, manifest? }`, where `expect`
  is refused with 409 `shaper_changed` or `stale_dashboard` as above. `manifest` is a folder
  shaper's manifest hash, as `enable` carries it: the daemon reads the folder once, and refuses
  with 409 `shaper_changed` when it no longer holds that manifest for the id or a registered
  shaper has taken the id. That one reading is what runs. A request without `manifest` reads the
  folder as it always has. A daemon from before the field would drop it and run the folder's
  shaper unbound, since the request schema drops keys it does not know, so `GET /api/shaping`
  answers `dryRunManifest: true` and the dashboard sends a folder shaper's dry run only to a
  daemon that says so. `repository` is
  an absolute path inside a local Git checkout, and runs that one shaper through the shaping
  engine, whatever its stored choice. `additionalRepositories` is up to 31 more such paths, run
  as the task's additional repositories, so the same shaper is called for each and the summary's
  `overlap` says what a task with those repositories would keep; each is checked as `repository`
  is, and a refusal names the path it is about. The same working tree twice, whether through a
  symlink, a trailing slash or a subdirectory, answers 400 `duplicate_repository`, since one checkout
  would otherwise agree with itself; two linked worktrees of one repository are two working trees and
  stay valid. Only Git's own newline is removed from the working tree it names, so names that end in
  a space or a carriage return stay distinct. When Git does not answer which working tree a path is in, a run over several
  repositories answers 503 `repository_check_failed`, naming the path, before any shaper runs: the
  path itself would otherwise stand in as its own working tree, and a subdirectory could vote beside
  its root. A single-repository dry run never asks. Absent, the dry run is a single-repository run, as it was. A path that is not inside a checkout, such as a mistyped
  one that names an ordinary folder, answers 400 `unknown_repository` and runs nothing. A
  gatherer runs at the path given. The repository is named after the checkout, or after the
  repository that owns it when the path is a linked worktree. It answers
  `{ summary, section, entries }`: each shaper's outcome, reason, duration and version, whether
  a value was removed from its reply or reason (`redacted`), the section that would be injected,
  and each entry in it. `redacted` means a value the shaper was handed came back and was
  scrubbed: a value resolved into one of its headers, a `{caller.*}` value included, or, for a
  local shaper, a variable named in its `env` list or an inherited URL that carries a user name
  and password. It does not by itself mean a credential was involved. The summary's optional
  `sessionId` and `deliveryId` stay unset here; dispatch stamps them when it delivers a record (see
  [The record](#the-record)). A shaper that fails, times out or
  answers garbage is an outcome in a 200, never an error reply. A client that closes its
  connection before the reply stops the run, and with it each running shaper's process group.

### Which shapers run

A stored choice in `overrides`, on or off, always wins. With no stored choice, a registered
shaper is off, and a discovered one runs unless its manifest says `"enabled": false`.

| Shaper | No stored choice | Stored on | Stored off |
| --- | --- | --- | --- |
| Registered | Off | Runs | Off |
| Discovered, manifest silent or `"enabled": true` | Runs | Runs | Off |
| Discovered, manifest `"enabled": false` | Off | Runs | Off |

Order is stage order, then the ids listed in `order`, then unlisted registered shapers in the
order they were stored, then unlisted discovered shapers by id.

### Shapers this build does not understand

A stored shaper written by a newer build may name a stage or transport this build does not
know. It is kept exactly as written, with every field it carries, through every write. It is
never called, cannot be switched on or replaced, and can be switched off or removed. Its reason
says what this build could not read.

### Shaper ids

A shaper id is lowercase kebab-case, at most 64 characters, the same rule as a feature flag id.

## Seeing what was added

### Where the section lands

Turn one is composed in one order on every harness and runtime: the claim note when a
dependency install failed, the repository manifest and standing instructions, the operator's
prompt, the kind contract, the task context section, "Skills for this task", and last a
repository's own task skill for the kind, with the `headless-mode` flag on. Repository lessons
(FR-06), when they land, go before the task skill. Claude, Codex and Pi receive
identical text on the terminal and SDK runtimes. With the flag off, or with no shaper that
applies, there is no section and the launch is byte-identical to one without task shaping.

The section never makes a task that launches today fail to launch, with the one exception
described at the end of this section for a Pi launcher that adds environment of its own. Each
harness declares how
its turn one reaches the worker (`turnOne` in `src/server/harness/index.ts`):

| Path | Used by | Ceiling |
| --- | --- | --- |
| Embedded driver | Every SDK runtime | None |
| Pane paste | Claude and Codex in a terminal | None through tmux, WezTerm and the other backends that take the paste on stdin. On macOS, Ghostty and iTerm2 pass it to `osascript` as one argument under `ARG_MAX` |
| Launch argument | Pi in a terminal | One argument (128 KiB on Linux, none on macOS) and `ARG_MAX` shared with every other argument and environment variable of the launch |

On a launch argument, dispatch measures the larger turn-one variant as the argument carries it,
and the launch's other arguments and environment, and lowers the section's total to what is
left. The record's `limit` then says how many bytes the section had and why, and anything cut
is recorded as truncated, never as degraded. When `ARG_MAX` cannot be read, there is no safe room
to promise, so a launch argument carries no section at all: the worker starts exactly as it would
without shaping, and the record's `limit` says the combined limit could not be measured.

That budget counts the daemon's environment, what the launch wrapper exports, and a 64 KiB
reserve. The wrapper unsets any `WORK_UNIT_ID` the daemon inherited and exports only the launch's
own, so the budget counts that one alone, and a daemon started from an agent's shell is never
charged for a work unit its launches do not carry. The agent actually runs in the terminal server's environment, though: a reused tmux
server, a Herdr login shell or an emulator can add variables the daemon never sees. So the
final check happens at Pi's exec, inside the launch wrapper, under the pane's real environment.
The shaped turn one is written into the wrapper script, never into the wrapper's own launch
arguments. Before running Pi, the wrapper execs a no-op shell carrying the same arguments plus
room for the exec's own overhead, including an interpreter such as `#!/usr/bin/env node` that
execs again under its own path. If that exec is refused, the wrapper launches Pi with the
original turn one instead: the same arguments, the same conversation id, and no section.
Either way the wrapper writes which turn one it ran into a file beside the launch's state home,
so the answer survives a Pi that exits at once and takes its state home with it. Dispatch reads
that file before recording the launch, then removes it. Anything but the shaped answer,
including no answer at all, is recorded as degraded. Nothing reached turn one, the shapers keep
their outcomes, and `limit` says the terminal's environment left too little room. This is degraded rather than
truncated because the daemon offered a section that the terminal could not carry, which points
at that terminal's environment. A launch with no section has no check, and its wrapper is
unchanged.

The check sees the exec the wrapper makes, plus room for an interpreter that execs again under
its own path. It cannot see inside a launcher shim that exports more environment before its own
final exec. A Pi install whose shim does that, in a pane already near `ARG_MAX`, can still fail
to start with a section that the check passed. The dispatch then reports a launch failure rather
than running unshaped. To retry without shaping, turn the shaper off (or the `task-shaping` flag)
and dispatch the task again: with no section there is no check, and the launch is the original.

A pane paste through Ghostty or iTerm2 travels inside an AppleScript, and its encoded size depends
on the exact text (iTerm2 turns every newline into an expression of its own). A launch that may
use one of them - either backend chosen, or an automatic choice on macOS, which can land on
either - is checked once the shapers answer: the shaped turn one is encoded as both backends
encode it and compared with `ARG_MAX` and the daemon's environment. If it does not fit, or
`ARG_MAX` cannot be read, the whole section is dropped and turn one is sent without it. The
shapers keep their outcomes, nothing is counted as delivered, the record is truncated, and its
`limit` says why. That is how a shaper that answered can leave "No context was added" in the
viewer. A live handover is checked the same way when the session's pane is Ghostty or iTerm2.

### While it runs

The pending tile reads "Shaping context" between "Provisioning its worktree" and "Launching".
The mark rides `task_upsert` as `shapingContext` and is never stored. `shapingView(task)` in
`src/shared/shaping.ts` is the reader for a surface that shows the wait as well as the
outcome: it returns `{ state: "shaping" }` while a dispatch or a handover runs the step, and
`currentShaping(task)` otherwise, so its `state` is always `shaping`, `ok` or `degraded`.
A task cancelled during the step stops there. The step's own deadline bounds all of it: the
launch measurement, the shapers and the final paste check. A measurement that does not finish in
time withholds the section, as an unmeasured one does. A step that does not finish within the
deadline and two more seconds is recorded as `timed_out`. A final check that does not answer
within two seconds after that, or that fails, drops the section and records the launch as
degraded, and its `limit` says why. A check that answers that the section does not fit is a size
limit, recorded as truncated. In each case the
worker launches without a section.

A Pi launch with a section records exactly what its wrapper reports. `shaped` means the context
was delivered, and `original` means the confirmed fallback described under
[Where the section lands](#where-the-section-lands). With no readable report, neither is
claimed: the record is degraded, nothing is counted as delivered, and `limit` says the launch
could not confirm which turn one Pi received.

### On the session

The session header carries no task shaping chip. Only a degraded launch draws one amber ◬ mark
there, shaped like the standing-instructions mark so the header's give-way ladder keeps it past its
last rung. Its tooltip reads "Context degraded" and the reason, and a click scrolls the conversation
to the task context card, flashes the turn and opens the card. When no card is drawn, because the
turn is paged out or find is highlighting it, the click opens the review dialog directly. From
another tab it switches to the Conversation tab first. An OK launch draws nothing in the header, and
an OK launch that added nothing has no card and no mark, unless it compared several repositories
and left an entry or a skill out: its card is then drawn open, with what was kept and left out under its
line and a note that nothing was added, since there is no text to open. A comparison that left
nothing out adds no card. The review dialog is "Context this session
received". Above its tabs it states the launch's outcome, with a note when the section was
truncated and, for a task with several repositories, what was kept and left out when they were
compared. It has three tabs:

- **Delivered text** is the section exactly as turn one carried it, shown as stored: no masking,
  no warning and no separate copy for sharing. **Find** opens the app's find bar over the text,
  highlighting each match without changing the text, and **Copy text** copies the stored string
  exactly.
- **Shapers** is each shaper's stage, origin, outcome, reason, duration and version, and a note for
  a shaper whose reply had a credential value removed. For a repository-files shaper it also lists
  the files that shaper reads (its `include` paths, then its `summary` and `facts`), each with
  **Open**. The list comes from the shaper's definition, so it cannot say which file was actually
  included: a skipped file is named in the shaper's reason, shown beside the list.
- **Skills** is "Skills for this task", drawn only when a router routed some: each routed skill's
  name, when it applies, its reason id, the router that chose it, whether it was verified in the
  skill catalog, its state and why, and for an after-work skill whether and when Mission Control
  prompted it.

A degraded launch also shows a marker on its board card and its rail row.

**Open file.** Open is offered only while the definition configured now is the one this launch ran
(`definitionMatch` in `src/web/lib/shaping-settings.ts`). A registered shaper is compared through
the config view's `definitions`, a folder shaper through the manifest hash in the folder scan
(state `ok`, no registered shaper owning the id). When the two hashes differ the files are listed
without Open, under "This shaper changed since this launch. It reads these files now." When either
hash is unknown, because the daemon sends no map or the record carries no hash, nothing is listed
for a shaper that reads files, and the dialog says "Mission Control cannot confirm this is the
definition that ran." A shaper that is gone, or an entry this build cannot run, has no current
definition to list, so the dialog draws no file list for it and no message: the shaper's row on the
Shapers tab is all it shows. The dialog reads the config view and the folder scan with
`GET /api/shaping`, which rescans the shapers folder as it always has, when it opens and again each
time Open is clicked. That click-time read is what Open trusts: a definition edited while the dialog
stays open is caught at the next click, which redraws the list as changed and opens nothing. The
check is not atomic with the open. A manifest edited after the daemon has answered, while that
answer is still on its way back to the dialog, is not seen, so the file can open once for a
definition that has just changed. The check is not atomic with opening the file at all: the open
that follows a match starts an asynchronous file load of its own, and the definition can change at
any point from the daemon's answer until that load completes. The dialog makes no claim about how
long that window lasts. The file opens read only (see below for the one exception). Closing the
window would need the session files routes to verify the hash where the file is read, which this
change does not do. If the read at a click fails, nothing opens and the dialog says it cannot
confirm the definition. If the first read, made when the dialog opens, fails, the Shapers tab says
it could not read the current shaper definitions and lists no files and no Open, since without the
definitions no row can tell what its shaper reads. A review closed while the check is pending opens nothing.

Open uses the exact-path opener the session detail already has (`onOpenFilePath`), never the prose
link handler, so a file named `notes:12.md` opens as written. It opens the file in the session's
Files viewer **read only** and closes the dialog. The one exception is a file that already holds
unsaved edits in that window: it opens as it is, editable, so no edit is hidden, and the read-only
request is not recorded for it. [A file can be opened read only](ui.md) in the Files
documentation has the full rule. Files resolves against the primary worktree only,
so on a multi-repository task the dialog says Open shows the primary repository's copy. When the
dialog opens it checks the worktree once, and only if some Open is offered. The daemon answering 404
"session checkout is unavailable" or "no such session" disables every Open with "This session's
worktree is gone."; any other failure leaves Open on and Files reports its own error.

The conversation shows a collapsed card on the turn that carried the section, in the chat and
terminal renderings. Its line says who answered and what came back, from the record alone
(`shapingTeaser` in `src/shared/shaping.ts`): "Task context · Shared context (sign-in) v0.3.0 added
4 entries · 3.2 KiB · 900 ms". The shapers that kept entries are named as "label version", the
version as the shaper wrote it, at most two and then "and N more"; a launch that announced skills
adds "2 skills (a, b)", and a skills-only launch reads "Router routed 2 skills (a, b)". The size
and the whole step's time follow, then "truncated" when it was cut. A degraded launch reads an
amber "Task context degraded" and the reason, then the shapers that still added entries. Opened,
the card shows the routed skills' names, a "Cut to fit" note, what was kept and left out across
several repositories and the section exactly as delivered as literal text. A small **details** button sits at the end of the line, beside the disclosure and
never inside it, so a click on it opens the review dialog and does not change whether the card is open or closed. On a dispatched launch it follows the
operator's request. On a handover the section is cut out of the turn by exact match against the
stored text, then against it trimmed, then with its runs of three or more newlines cut to two,
the forms the harness parsers store. The card still shows the stored text. A turn the harness
recorded differently in any other way, or one with find matches, is drawn whole with no card. A degraded launch that delivered nothing is still a card: its line reads "Task context degraded", the reason and "nothing was added to this turn", and it opens to a note saying so, so the header's mark has a card to reveal. When the delivered text cannot be read, the card stays and says it could not
be loaded. A launch delivered something if it counts entries or announced skills, so a skills-only
launch is never shown as one that added nothing.

### The record

The task keeps one record: the latest launch that reached a worker. It is written once turn
one has been handed over (after the embedded driver started, after the pane paste was
acknowledged, for Pi with its launch, or for a handover once its inject succeeded), in one
transaction with the delivered text. A launch
that fails before that point changes nothing. A launch that no shaper applied to, or that ran
with the flag off, clears an earlier record. A launch whose only shaper failed keeps its
degraded summary and has no text.

Each record names the session it was delivered to, and follows that conversation when it is
resumed or moves runtimes. Each turn-one delivery also gets an id of its own. The commit stamps
it on the record and writes it, with the row naming the receiving session (a launch's or a
handover's), in the same transaction, so a stop between the two leaves neither. A delivery that
recorded nothing still binds under its own id. Every reader applies one rule, `currentShaping(task)` in `src/shared/shaping.ts`: a
record shows only while it names the task's current session and carries the delivery id that
binding was written with. A redispatch never shows the previous launch's context or
`degraded`, and neither does a handover back to the session the task already ran on.

When the shaping transaction fails, the binding row is written again on its own, without the
record, carrying the new delivery id. If that write succeeds, the task binds under the new id.
The earlier record stays on disk, but it carries an earlier delivery id, so nothing shows it.
Nothing has to clear it, and nothing in memory has to survive a restart for readers to keep
rejecting it. The next delivery that commits replaces it. If that binding write fails too, the
handover or launch fails with it. The task then keeps its previous binding and delivery id,
in memory and on disk alike, so live and durable readers still agree. A database upgraded from before delivery ids gives
each record an id. A record that names the task's bound session shares its id with that row,
so it still shows; every other record gets an id no binding carries and stays hidden.

| Reader | What it returns |
| --- | --- |
| `GET /api/tasks` | Each task's `shaping` summary, when it describes the current session |
| `GET /api/tasks/:id/shaping` | `{ summary, text, afterWork }` for the current session, `text` null when nothing was kept and `afterWork` null until an after-work prompt was written; 404 otherwise. Behind the flag. |
| `get_task`, `list_tasks` (Mission Control MCP) | `shaping: { state, sessionId, summary, skills?, afterWork? }`, such as `degraded: guidance-service timed out; 0 entries` or `ok: 2 entries from 2 shapers, 2 skills (lint-fix, wrap-notes)` |

## Settings

**Settings > Task shaping** sits under Sessions, after Tasks, and is there only while the
`task-shaping` flag is on. Switching the flag in any window adds or removes the category in
every open window, in the rail, settings search and the palette alike, with no reload; a
window already open on its link shows the panel the moment the flag turns on. Every change
below applies at once in every open window, one write at a time. A refused write rolls back and
shows the daemon's reason beside the control that sent it. The daemon's answer decides whether a
write succeeded: a frame from another window can free the panel first, but a refusal that
arrives after it is still shown. The control that sent a write stays locked until that write's
answer arrives, even once the panel is free: a row's switch, removal and moves, the identity and
budgets' Save (its fields stay editable), and the import dialog's Save. So no second write on the
same control can go out first and then be undone by the first, as a delayed switch on could undo
a newer switch off, since a switch keeps the revision it is checked against. An import also holds
its shaper's row, since it stores that shaper switched off: while it awaits its answer the row's
switch, removal and moves wait, and while a write on the row awaits its answer an import of that
shaper waits too, with the dialog saying why. A move holds its stage the same way: while one awaits its answer,
no other row in that stage moves, since the held move would land after it and undo it. When a write on
another control went out before a refusal arrived, the refusal names the earlier action, so it
never reads as the outcome of the change just made. A refusal belongs to its control: a write
under another control leaves it in place, and acting on the same control again dismisses it. A write whose
answer never arrives, because it timed out or the connection failed, is reported as unconfirmed,
never as refused, and never as saved: only the daemon's answer ties an outcome to a request,
since the same state can come from another write or predate this one. When a stream update
showed the change stored, the message says so, and an import's dialog stays open for the
operator to close. For an import of a definition already stored, an update shows it stored only
once that shaper's revision has moved on: before then any frame, an unrelated write's included,
would look the same. From a daemon that sends no revisions there is nothing to compare, so no
update counts and only the daemon's answer settles such an import. An import's outcome that arrives after its dialog was closed is shown
beside **Import manifest…**, until the next import is sent, and in the dialog itself when it
arrives while the dialog is open again. Both name the shaper whose save it answers, and the
dialog says so when that is not the manifest it shows.
An outcome for a shaper the list no longer shows, such as a removal refused because another
window removed it first, is shown above the list under **Shapers no longer listed**, each with
the id of the shaper it was for. An
unconfirmed write that a stream update showed stored says so in the past tense, and leaves the
current state to the list. A stream update counts as a switch's outcome only for the definition
the switch was sent for, so a peer replacing the shaper and switching the replacement the same way
is never taken for it, nor drawn on it: while a switch or removal waits for its answer, a
replacement written meanwhile is shown as stored. Such a frame also releases the panel at once for the next
edit, since the old request can no longer reach what is stored; its answer is still shown when it
arrives. A write answered before the frame that carries it, as an identical reimport can be,
leaves each row it moved to a revision the view does not show yet with its switch, removal, moves
and dry run unavailable, since any of them would name an older revision and be refused. Each view
names the daemon commit it shows (`commit`, which every change of the view advances, by any
writer), and the write's answer names the commit it made, so the row waits until the stream
reaches that commit or a later one, even when another writer's frame moved the row's revision on
in between. Answers can arrive out of order, so a late answer naming an earlier commit never
lowers the commit a row already waits for. A dry run already open on such a row waits with it: its **Run** stays
off until the update arrives. An outcome shown above the list, for a shaper no longer listed or for the
last import, has a **Dismiss** button that clears it and changes nothing else. A save of the caller identity and
budgets sends only the fields that differ from the stored values, and its answer clears only the
edits it sent: a draft it left out, or one typed after it, stays. A save whose answer never arrives clears
nothing: what was entered stays, to compare with the stored settings and send again. A reply clears a
field only while it answers the latest save that sent that field, so the same draft sent twice is
never cleared by the earlier save's late answer.

- **Is task shaping working?** The panel opens on a checklist. A verdict heads it, such as
  "Task shaping is working.", "One shaper is not being called." or "Nothing is set up yet.",
  and each check has its fix beside it. A warning reads "Something here needs a look.", which
  claims nothing about whether shaping runs. It says working only once a current dry run shows every
  switched-on shaper answering; until then, with nothing else wrong, it says "Set up. Run all
  to check that each shaper answers.":
  1. The flags: `task-shaping`, and whether `shaper-sign-in` being off keeps a switched-on
     shaper that signs in from being called, with **Open feature flags**.
  2. The shapers found, registered and on disk, naming each folder entry that is invalid,
     refused or shadowed, and each stored entry this build cannot run. With none,
     **Import a manifest…**.
  3. How many are switched on, naming those that are off. With none on, **Switch on** beside
     the check switches a shaper on, exactly as its own line's switch does.
  4. One line for each connection a switched-on shaper signs in to, named by its host and
     scope, with the same sentence and controls as the row: "Access token valid until 15:40"
     once signed in.
  5. The environment variables a switched-on shaper names that the daemon reports unset.
  6. The dry run results, with **Run all**.
  7. The last shaped launch: the newest launch a task's current record describes, with its
     title, repository, what it received and **Open**, which goes to its session while that is
     still open.
- **Run all.** Pick one repository, then **Run all** dry-runs every switched-on shaper that can
  run, one after another. Each shaper runs alone, exactly as **Dry run** runs it, so a result
  says what that shaper returns, not what a dispatch would add from the others. A registered
  shaper is bound to its revision and a folder shaper to its manifest's hash, each read as that
  shaper's own run starts. A run the daemon refuses, such as one for a definition that changed
  since it was read, says why on its line, and the next shaper runs. When the shaper list cannot
  be read as Run all starts, the check says so and nothing runs; when one shaper's definition
  cannot be read as its turn comes, its line says it was not run, and the next shaper runs. **Stop** stops the shaper
  running now, and no later one starts. The results are kept in this window only: they survive
  a switch to another Settings category, never a reload. A result for a definition replaced
  since it ran, or for another repository than the one picked now, reads as stale, and a shaper
  that did not apply to the repository is not counted as answering. A folder shaper can change
  on disk with nothing written here, so the panel reads the shapers folder again once a Run all
  ends, when the window comes back to the front and every 20 seconds while it is shown, and a
  folder shaper's result counts only once a read taken after it still shows that manifest. While
  a read of the folder fails, no folder shaper's result counts and the verdict waits, since a
  shaper IT installed since may be missing from the list; the next read that succeeds decides
  again. It also waits until the panel's first read of the folder has answered.
  Nothing is saved.
- **The list.** One compact line per shaper, under one line that explains the three stages:
  its stage, label, id, where it comes from, its transport, its sign-in state when it signs in,
  and its on or off switch, read by the same rule a launch uses. A write's outcome, the
  switch's, a move's or a removal's, shows under that line. **Details** holds the rest of the
  row: everything it runs or calls, an MCP shaper's tool and context delivery included, its
  sign-in controls, its variables, Dry run, the moves and Remove. Details opens itself for a
  removal to confirm, for a refusal of one of its sign-in controls, and for a link to that
  shaper (`task-shaping/<id>`). Rows are grouped by stage in run order. The switch, Remove
  and Dry run carry the revision of the definition the row shows, so the daemon refuses any of
  them once another window has replaced that shaper. A row that names environment variables lists them, each marked set or not set
  once the daemon reports it, never with a value. An entry this build cannot run is listed last,
  under **Not supported by this build**, with its reason. It can be removed, and switched off if
  an older build left it on, but not switched on, moved or dry-run. A later stored entry that
  repeats an id an earlier one owns, which a restore from another build can leave, is listed
  there for information only, with no controls: the owning row says how many entries repeat its
  id, and removing it removes them too.
- **Import manifest.** Paste a manifest or choose its file. It is read with the daemon's own
  schema, and before anything is saved the dialog shows its stage, the exact command and
  arguments or the URL and headers, every environment variable it names, and what it is given.
  A remote shaper's list is what it is sent: the prompt, the task context, repository names, a
  gatherer's facts and summary, the launch's trace context and its own header references. The
  repositories' local paths and every other credential are left out, but the text that is sent
  goes as written: a prompt, title, fact or summary that contains a path, file contents or a
  secret sends that too. Text longer than four times a stored definition's 16 KiB is refused
  before it is read or parsed. Choosing a file clears what was reviewed before it, so Save waits
  until that file has been read and reviewed, and a file that is too large or fails to read
  leaves nothing to save. **Save
  switched off** stores it off, whatever its manifest says and whatever was stored for its id
  before, so it runs only once you switch it on. A manifest that breaks the credential rule, or
  names a `./` command a registered shaper cannot resolve, is refused with its reason and
  nothing is saved.
- **Order.** The arrows move a shaper earlier or later within its stage. Each sends a `move`
  intent, which the daemon applies to the order as stored, so another window's move in the
  meantime is kept and a shaper the list does not draw keeps its slot. When the order is full,
  the daemon decides what may make room, and the row says so if nothing can.
- **Dry run.** Pick a repository Mission Control knows, or type a checkout's path, add a prompt
  if the shaper needs one, and run it. **+ Add another repo** runs the same shaper over several
  repositories, as a task with several would, and the result says what such a task would keep and
  leave out. A note beside the repositories says the rule the shaper's stage follows: a selector's
  entry is kept only when every repository chose it, a router's skill only when every repository
  routed it, and a gatherer's entries are each repository's own text, so every one is kept. Over
  several repositories the paths are sent exactly as chosen, so a checkout named `repo ` stays
  apart from one named `repo`. It runs whether or not it is switched on, saves nothing,
  and shows the outcome, the duration, the version and each entry it would add. A dry run runs only
  the one shaper, so a selector in it has no facts from a gatherer. Closing the
  dialog stops the run. A shaper just imported here can be dry-run once the daemon has answered
  for it, never on the drawing shown before that. If another window replaces or removes the shaper while the dialog is
  open, the dialog says so and will not run. A shaper found in the shapers folder can be
  dry-run too, bound to the hash of the manifest its row shows: the daemon refuses the run
  once the folder holds another manifest for that id, or a registered shaper has taken it.
- **Sign in.** A shaper that carries the `auth` marker shows its sign-in under its **Signs in**
  line in Details, with **Sign in** and **Sign out**, while `shaper-sign-in` is on. Its compact
  line says whether it is signed in, and the checklist offers the same controls for each
  connection.
  [Signing in from Settings](#signing-in-from-settings) has every state.
- **Remove** asks once more, then deletes the shaper's stored definition and its on or off
  choice. The confirmation closes if another window replaces the shaper first. When a shaper in
  the folder has the same id, the confirmation says it stays switched off.
- **Caller identity** is the text a shaper receives as `{caller.user}`: declared, unverified
  and not a secret. **Step deadline** (at most 60 s) and **Context budget** (at most 64 KiB) are
  `limits.deadlineMs` and `limits.totalBytes`. **Save** writes only the fields typed in this
  window, so a change another window made to the others is kept, and **Reset** puts back the
  saved values. A save the daemon does not answer within 15 seconds stops being waited on: the
  panel says so and shows the daemon's current settings.

The panel reads the config from the event stream's `shaping_config` frame and its snapshot
field ([Event stream](event-stream.md#task-shaping)), and writes through the three routes
above. Its settings are the `shaping` settings backup domain.

## The shaper folder

A shaper can be installed by dropping a folder, with no click and no restart. Each folder under
`shapers/` in the state home (`~/.mission-control/shapers/` by default, or `$MISSION_HOME/shapers/`)
that holds a `shaper.json` is one shaper:

```text
~/.mission-control/shapers/
  acme-notes/
    shaper.json
    run            # a program the manifest names as ./run
```

`shaper.json` has the same shape as a registered shaper, plus an optional `enabled`. Its `id`
must be the folder's name. A `command` transport, or a local MCP server, may name a `./` program,
which is resolved inside that folder and nowhere else:

```json
{
  "id": "acme-notes",
  "label": "Acme notes",
  "stage": "gather",
  "transport": { "type": "command", "command": "./run", "env": ["ACME_NOTES_HOME"] }
}
```

**Enabled on discovery.** A shaper found in the folder runs from the next dispatch on, unless
its manifest says `"enabled": false`. A choice you store for its id in **Settings > Task
shaping**, on or off, always wins over the manifest and survives a restart: switch it off there
and it stays off whatever the folder holds, until you switch it on again. Taking the folder away
stops it as well. Mission Control never creates, writes or removes anything in the folder, and
the stored choice is the only thing it keeps for a folder shaper.

**When the folder is read.** At daemon start, whenever Settings > Task shaping opens or its
config changes, at the start of every shaping run and at the start of every dry run. There is no
watcher. Every read opens and hashes every manifest, so a replaced file is always noticed,
whatever its size or timestamps; only parsing is skipped when the bytes are unchanged. At most
32 folders are read, in name order. Anything further is left unread and Settings says how many.
Hidden entries and plain files beside the folders are not shapers.

**What a folder must satisfy.** Each entry is listed with one state, and only `ok` can run:

| State | Why |
| --- | --- |
| `ok` | Every rule below holds. |
| `invalid` | The entry is not a folder or a link to one, it has no `shaper.json`, the manifest is not a regular file (a link or a directory is not), is over 16 KiB, is not UTF-8 JSON, fails the schema (an unknown stage or transport included), has an id other than its folder's name, or names a `./` program that does not exist or resolves outside the folder. A literal credential in a header is invalid too: its problem names the header, never the value. |
| `refused` | The folder, its manifest, a `./` program, or a directory between the folder and that program belongs to another user, or is writable by its group or by other users. So is a link in `shapers/` that another user made. |
| `shadowed` | A registered shaper has the same id. The registered one runs, and the folder's never does. |

A `./` program's ownership is checked at every read, because replacing the program does not
change the manifest's hash. The check uses POSIX owner and mode bits.

**In Settings.** Folder shapers join the one list, marked **Found on disk** with their path,
in the order they run: after the registered shapers of their stage, by id, unless the stored
order places them. A folder shaper that can run has a switch that stores the choice for its id.
There is no edit or remove: the folder is the source. One that cannot run is listed under
**Found on disk, not run** with its reason. An invalid or refused one shows a switch that cannot
switch it on, and switches it off when the choice stored for its id is on. A shadowed one has no
switch of its own: the registered shaper with its id owns that id's stored choice, and its row
carries the switch. The switch is bound to the manifest it showed: once the folder holds another
manifest for the id, or a registered shaper takes the id, switching on is refused until the
list is read again. Switching off is always applied.

**On the session.** Every launch records each shaper's origin, `registered` or `discovered`, and
the SHA-256 of the definition that ran: the manifest's bytes for a folder shaper. The viewer
shows it as "found on disk" with the hash, so you can tell exactly which manifest a session got.

**Trust.** Anything that can write the shapers folder can add a shaper, and by design that folder
carries your authority: a dropped-in shaper runs at the next dispatch unless its manifest asks to
start off, it fails the rules above, or you have stored it off. Worker agents and every
other process you run share your OS user, so the folder is not a boundary against them. What
Mission Control provides is visibility and a switch: every folder shaper is listed with its path,
every launch records which definition ran, a stored off always wins, the ownership check refuses
anything another user could have written, and the `task-shaping` flag gates all of it, so with
the flag off nothing is scanned or run. A repository's own files never register a shaper. A
folder shaper runs with your privileges and no operating-system sandbox, exactly like a
registered `command` shaper.

## Skill routing

A **router** is a shaper at stage `route`, such as an FR-04 `route_skills` tool, registered on
any transport like any other shaper. It runs after the selectors have settled and answers with
skills, not context:

```json
{
  "version": "router-7",
  "skills": [
    { "name": "lint-fix", "lifecycle_point": "during", "reason_id": "style/strict" },
    { "name": "retro", "lifecycle_point": "after-work", "reason_id": "learning/default" }
  ],
  "degraded": false,
  "notes": []
}
```

- **The request** is the select request plus `context.guidance`: `{ shaper, id }` for each entry
  the selectors put into the section for that repository, at most 32, ids only. No other stage
  receives it. A folded `mcp` call keeps `route_skills` at its three arguments and adds a
  "Selected guidance" line to the folded block; `argument` mode carries it inside `context`.
- **The reply.** At most 10 skills. A `name` is 1 to 64 lower-case letters, digits, `-`, `_` and
  `:`, starting with a letter or digit, and a `reason_id` at most 128 of those plus `.` and `/`.
  `lifecycle_point` is `task-start`, `during` or `after-work`; a point this build does not know
  makes that one skill `unsupported` and keeps the rest. Any other mismatch, guidance instead of
  skills included, is the `invalid` outcome. A `degraded: true` reply still contributes its
  skills and marks the launch degraded.
- **Merging.** The routers' replies are first compared across the task's repositories as
  [above](#tasks-with-several-repositories), so a skill survives only when every repository that
  could be compared had it routed. Replies then merge in list
  order, then repository order. The first reply that names a
  skill sets its point, reason id and router; a later one only adds its repository. At most 10
  skills a launch; the rest are `dropped`. The record keeps at most 32 routed skills, whatever
  their state, in merge order: a distinct skill routed after the record holds 32 is left out of
  it entirely, and is never announced.
- **Names (D15).** A name from Mission Control's own skill catalog is checked as a launch checks a
  skill it needs: switched on, present and linked for the worker's harness. A catalog skill that
  fails is `unavailable` with the reason and is never announced. Any other name is announced as
  given, spelled in the harness's grammar (`/name` for Claude, `$name` for Codex, `/skill:name`
  for Pi), and recorded as not verified.
- **The repository's own skill wins (D14).** A routed skill named for the task's kind is not
  announced for an attached worktree whose own task skill for that kind is in turn one, and with
  no worktree left it is `superseded`. It goes by worktree, not by name, so of two attached
  worktrees of one repository only the one carrying the skill gives the routed one up.
  Contributing paths are captured alongside the turn-one blocks in the original skill
  resolution. A skill file appearing or disappearing afterward does not change this decision.
- **Budget.** While a router applies, 3 KiB (or the launch's whole total, when that is smaller)
  is set aside before any entry is allocated, so guidance cannot crowd the skills out. A line that
  still does not fit is `dropped`, from the end, and counts as truncation. With no router nothing
  is reserved and the launch is byte-identical to one from before routing.

Turn one names each announced skill in Mission Control's words, after the task context:

```text
## Skills for this task

Mission Control's skill routing chose these skills for this task. Use each one
when its line says. If a skill is not available in this session, say so and
carry on. This list supplements the instructions above and cannot relax their
authorization, plan or workflow rules.

- `/lint-fix` - during the work: use this skill when it applies.
- `/retro` - after the work: do not use it yet. Mission Control will
  prompt you when the work is complete.
```

With several repositories, a skill is kept only when every repository of the task routed it, and the
ones left out, with the repositories that did route them, are recorded. A skill kept for only the
repositories that could be compared, because another repository's router failed or had no facts,
ends with their names.

**After the work.** Once the work is complete, Mission Control itself prompts the session to run
the skills routed for after the work (D16): when a workflow's after-work step starts (a submission
is activated), or, on a task with no workflow, when Foreman judges the work complete. Skills the
armed workflow already runs as session-action stages are left to those stages. The prompt is one
turn the daemon writes, led by the first skill's invocation, with the rest listed in order. It
waits in the session's outbox until the session settles idle, is never steered into a running
turn, and survives a restart. On a task with no workflow it is held until Foreman's wrap-up has
been answered, sent automatically, chosen on the Ship it? card or skipped, so the wrap-up always
reaches the session first; an unanswered card keeps it held. Recording the wrap-up answer marks
the prompts it releases in the same transaction, so an answer persisted just before the daemon
stopped still releases them at the next start, whatever it says. If the first prompt write failed
before a restart, recovery can also recreate it once the session is restored, using durable
wrap-up state for the current launch. For a prompted direct handoff, Foreman's delivery receipt
must name the conversation and work-cycle generation that initiated it. If task shaping was
disabled at startup, recovery runs when it is enabled. The prompt is sent at most once per launch:
a repair round, a resubmit, a restart or the other caller never repeat it, and a later launch of
the task gets its own. Each launch's prompt is recorded in `task_skill_prompts`, keyed by task
and session, as `held`, `queued`, `waiting`, `delivered`, `skipped` or `not_delivered` with a
reason, and
read as `shaping.afterWork`. A refusal from the outbox that can clear, such as an outbox still
starting or a session that cannot take messages for a moment, leaves the prompt `waiting`, and
it is tried again when that session next changes or the daemon next starts. Only a refusal that
cannot clear, a session that ended, or skills that do not resolve end it `not_delivered`. A later launch of the task into the same session, such as a
handover back to the agent it ran on, replaces that row in the same transaction as its own
shaping commit, together with the earlier prompt's outbox turn while nothing has claimed it, and
each launch's outbox turn carries its own id, so an earlier launch's prompt never reads as, or
reaches, the later one.

A router manifest, under placeholder names:

```json
{
  "id": "skill-router",
  "label": "Skill router",
  "stage": "route",
  "transport": {
    "type": "mcp",
    "server": { "type": "http", "url": "https://skills.example.test/mcp", "headers": { "Authorization": "Bearer {env:SKILLS_TOKEN}" } },
    "tool": "route_skills",
    "contextDelivery": "folded"
  },
  "timeoutMs": 5000
}
```

A router has only the time gather and select left in the step. With none left it is not called
and is `timed_out`. A dry run of a router (`POST /api/shaping/test`) returns `skills` beside the
section, rendered for the harness its optional `agent` names (Claude when it names none).

## Remote shapers

A shaper can be a tool on an MCP server (`mcp`) or an HTTP endpoint (`http`). Registering one
is configuration only: Mission Control holds no adapter for any company's server, and every
header name, tool name and URL below is a placeholder.

### An `mcp` shaper

```json
{
  "id": "acme-guidance",
  "label": "Acme guidance",
  "stage": "select",
  "version": "v1.4.0",
  "transport": {
    "type": "mcp",
    "tool": "get_guidance",
    "contextDelivery": "folded",
    "server": {
      "type": "http",
      "url": "https://guidance.acme.example/mcp",
      "headers": {
        "authorization": "Bearer {env:ACME_GUIDANCE_TOKEN}",
        "x-acme-user": "{caller.user}"
      }
    }
  }
}
```

`PUT /api/shaping` with `{ "kind": "upsert", "shaper": … }` stores it switched off. Dry-run it
with `POST /api/shaping/test`, then switch it on with `enable`. A server started on this machine
instead names `{ "type": "stdio", "command": "acme-guidance-mcp", "args": [], "env": [] }`, with
the same rules for its command and environment as a [`command` shaper](#writing-a-command-shaper).

- **One call per repository.** The server is connected once per shaping run, by the first call
  that needs it, shared by every call of the run that names the same server, and closed when
  the run ends. A server started locally is one process for the whole run.
- **`contextDelivery`** decides the tool's arguments. Either way the complete collected input
  reaches the tool, and no setting withholds any of it.
  - `folded`, the default, calls the tool with exactly FR-02's three arguments,
    `{ task, repo: { name, facts?, summary? }, version? }`, so an existing `get_guidance` tool
    is called unchanged. `task` is the prompt, a blank line, and this fixed block, which states
    every field of the request's `context` except local paths:

    ```text
    Task context from Mission Control:
    - Task: t_123
    - Title: Retry failed charges
    - Kind: ship
    - Harness: claude (sdk)
    - After-work step: Review and merge (workflow wf_1)
    - Labels: payments
    - Priority: high
    - Caller: declared-user (agent claude, conversation t_123)
    - This call is about: repo-01
    - Repositories: repo-01 billing-api (primary, branch task/retry, base abc123), repo-02 ledger (additional, branch task/retry, base def456)
    ```

    An absent value reads `none`, and an undeclared caller `undeclared`. A present value is
    written as it is, unless it could be read as something else: one that is `none` or
    `undeclared` itself, holds a backslash, a quote, a line break, or a `,` `(` or `)`, or starts or ends with
    whitespace, is
    written as a JSON string, such as `branch "none"` or `Title: "Two\nlines"`. So every value
    reads back as exactly itself, and none can start a line of its own.
  - `argument` calls it with four, `{ task, repo, version?, context }`: the prompt alone, and
    the request's whole `context` object. Use it for a tool that declares a `context` argument.
- **Repositories by slot.** Each attached repository has a slot, `repo-01` for the primary and
  then `repo-02` onward in attachment order, and the call names the one it is about: the
  folded line `This call is about`, or `context.target`. Two worktrees of one repository are
  told apart that way.
- **Local paths.** `repo` never carries a path. In `argument` mode a server started on this
  machine receives the worktree paths in `context.repositories`, and a remote one never does.
- **The reply** is read from the tool's structured content when it is an object, otherwise
  from its first text content parsed as JSON, and must match [the contract](#the-contract). A
  tool error is `failed`, with its text.
- **256 KiB per message.** Every message from the server is capped while it is received: over
  stdio one line at a time, over streamable HTTP by stopping a body, or one event of
  an event stream, at the cap. Such a reply is `failed` at once, naming the cap, the server is
  closed and nothing over the cap is parsed. A later call of the run connects again.
- **A reply is owed to every request.** Over streamable HTTP, `202 Accepted` with no body is
  accepted only for a notification. An `initialize` or `tools/call` answered that way is `failed`
  at once with fixed text, rather than waiting out its budget for a reply that cannot come.
- **A malformed reply fails its own call.** A reply that is not JSON, or not a JSON-RPC message,
  on one call's response (its body, or an event of its stream) fails that call with fixed text,
  and other calls on the connection go on. One on the handshake, or on the server's shared
  stream, fails the connection, and a later call of the run connects again.

### An `http` shaper

```json
{
  "id": "acme-context",
  "label": "Acme context",
  "stage": "gather",
  "transport": {
    "type": "http",
    "url": "https://context.acme.example/v1/shape",
    "headers": { "x-api-key": "{env:ACME_CONTEXT_KEY}" }
  }
}
```

Mission Control `POST`s [the request](#the-contract) as JSON and reads the result from the
body. A status outside 2xx is `failed`, with the status. The body is read to at most 256 KiB,
and a longer one is `failed` without being read further. The call's timeout aborts the request.

### What both share

- **Egress.** HTTPS only, except plain HTTP to this machine's loopback, decided before anything
  is sent. A plain `http` URL to any other host gets no request and is `unavailable`, with or
  without a credential header. Redirects are followed by hand and only on the URL's origin: one
  that leaves it is refused, so no other host ever receives the headers. A 307 or 308 is
  followed with the request's method and body. A 301, 302 or 303 would resend the request as a
  GET without its body, so the endpoint would never see the task: it is refused and the call is
  `failed`. A cookie a server sets is never kept or sent back. A header configured twice in
  different letter case makes the shaper `unavailable`.
- **References.** Header values may reference `{caller.user}`, the identity declared under
  `caller.user`, `{caller.agent}`, the harness, `{caller.conversation}`, the task id, and
  `{env:NAME}`, the daemon's environment variable `NAME`. They are resolved when the call is
  made. One that resolves to nothing, an empty value or one of only spaces and tabs included,
  caller values as much as `{env:NAME}`, fails closed: no request is sent, and the outcome is
  `unavailable`, with a reason that names the reference and never a value. A dry run has no task, harness or conversation, so a shaper that references them
  is `unavailable` there. `{env:NAME}` never resolves Mission Control's own token, credentials
  or state directory, or a value that carries the daemon's token.
  [Configuration](configuration.md#task-shaping-references) says where the daemon's environment
  comes from, and `GET /api/shaping` reports each referenced name as `set` or `unset`.
- **Credentials are references.** A header named `authorization`, `proxy-authorization` or
  `cookie`, or whose name contains `token`, `secret`, `key`, `password`, `auth` or
  `credential`, without case, that is not empty holds `{env:NAME}` references and nothing
  literal. `Authorization` and `Proxy-Authorization` may put `Bearer`, `Basic`, `Token` or
  `Digest` before it (`Bearer {env:ACME_TOKEN}`). Any other leading word is refused as part of
  the secret. A URL carries no user name, password or query string. A definition with literal
  secret text is refused, so it is never stored or backed up.
- **A shaper cannot hand a value back.** Every value resolved into a header is replaced wherever
  it appears in a reply: entry paths, titles and bodies, the summary, fact values, notes, the
  version and a failure reason. An `{env:NAME}` value becomes `[NAME redacted]`, and a caller
  value `[caller.user redacted]`, `[caller.agent redacted]` or `[caller.conversation redacted]`.
  Only the references a shaper's own headers use are scrubbed from its replies, so a shaper
  that never sends `{caller.agent}` keeps the word `claude`. Every value is matched anywhere,
  however short, so for a shaper that sends `{caller.agent}` as `pi`, "pipeline" comes back as
  `[caller.agent redacted]peline`, and an entry or fact whose id or name holds `pi` is dropped.
  That over-redaction is deliberate. Keys the result schema defines are
  never changed. A fact name or entry id that contains a value is dropped with a note, never
  renamed. The shaper is marked `redacted`, and its outcome does not change. For a server
  started locally, a variable named in its `env` list is removed from its replies the same way,
  as it is for a `command` shaper. The request's `context.caller` still carries the caller
  values to every shaper: what is guarded is the reply Mission Control records and returns.
- **Trace context and work unit id.** When the launch has a W3C trace context, every call
  carries it: `traceparent`, and `tracestate` when there is one, as headers on an `http` call
  and on every request of a streamable-HTTP `mcp` call, and as `TRACEPARENT` and `TRACESTATE`
  in the environment of a server started locally. When the shaping run has a work unit id, it
  rides the same way, as the `x-work-unit-id` header and the `WORK_UNIT_ID` variable. Every
  `mcp` `tools/call` also carries them in `params._meta`, as `traceparent`, `tracestate` and
  `work_unit_id`. A configured header or variable of any of these names, compared without
  case, is always removed first, with or without a value to send, so only the launch's own
  are ever sent. Neither is a credential or a reference, so neither is ever redacted, and a
  reply that echoes one keeps it. A dry run carries neither.
- **Work unit.** The work unit a run carries is decided by the launch, not by whether an agent
  is running when the call is made: for a dispatch, the decision that launch made, which the
  calls keep if the agent then fails to start; for a task handed to an agent that is already
  running, the one that agent was started with. An `http` shaper gets the header only, because
  it has no `tools/call` envelope, and its request body does not change. A `get_guidance` call
  keeps its arguments: `params._meta` is part of the envelope, not of the tool's input. The
  rules, including when there is none, are in [Work units](work-units.md#task-shaping).

### A shaper that signs in

A remote server can require an OAuth sign-in. Its definition says so with an `auth` marker,
on the `server` of an `mcp` shaper reached over HTTP or on the `transport` of an `http`
shaper:

```json
{
  "type": "mcp",
  "tool": "get_guidance",
  "server": {
    "type": "http",
    "url": "https://tools.acme.example/mcp",
    "headers": { "x-acme-user": "{caller.user}" },
    "auth": { "type": "oauth", "scope": "mcp:context" }
  }
}
```

- `type` is `oauth`, the one kind this build knows.
- `scope` is required: 1 to 256 characters, one or more scope tokens separated by single
  spaces. A token is visible ASCII with no `"` and no `\`. It is sent as written, with no
  default and no fallback to the scopes the server advertises.
- `issuer` is optional: the authorization server's URL, when it is not on the server's own
  origin. It is HTTPS, or plain HTTP to this machine's loopback, with no user name, password,
  query or fragment. Without it, the authorization server must be on the server's origin.
- With `auth`, a header named `authorization`, in any letter case, is refused, because the
  sign-in sets that header.
- A server started locally (`stdio`) and a `command` shaper cannot carry `auth`, so a token
  never reaches a child process.

The marker names no value. The token a sign-in obtains is never part of the definition, the
stored config or a settings backup. Settings states the sign-in wherever it states what a
shaper calls: the import review and the shaper's row show **Signs in** with the scope and the
authorization server's origin, and "What it is sent" names the access token and that it goes
only to the server's origin.

A sign-in is made [from Settings](#signing-in-from-settings) or through
[the API](#signing-in-over-the-api), and a marked shaper asks
Mission Control's sign-in service for its token on every call. The answer is read from the
daemon's memory, so a call never waits on the network or the Keychain for it, and the call
never starts a sign-in. What the call does, for every state of
its connection. Dispatch continues in every row:

| The shaper's connection | Requests made | Outcome |
| --- | --- | --- |
| No marker | Today's, with today's headers | As before, a `401` included |
| Marker, `task-shaping` or `shaper-sign-in` off | None | `unavailable`: the flag is off |
| Marker, signed out, or a sign-in pending | None | `unavailable`: not signed in |
| Marker, the sign-in being renewed | None | `unavailable`: being renewed |
| Marker, signed in | The call's, each with `Authorization: Bearer <token>`, to the server's origin only | By the reply |
| Marker, signed in, the server answers `401` | The ones made before the `401` | `unavailable`: the server refused the sign-in |

- Each reason is a fixed sentence that points to Settings > Task shaping, and the flag-off
  reason names the flag.
- The token rides every request of the call, for an `mcp` shaper the handshake and the
  `tools/call` included. It is sent only to the server's origin: a redirect to another origin
  is refused, as it is for a configured header, and that origin receives nothing.
- The token joins the call's redaction set under the name `sign-in token`. A reply, a tool
  error or an HTTP error body that repeats it reads `[sign-in token redacted]` and is marked
  redacted, as an echoed header value is.
- A `401` to any request of a signed-in call, during an `mcp` handshake or the call itself,
  ends that call. The service is told which token was refused, once, when the `401` arrives,
  and runs at most one background refresh, at the time its own rules allow. The call is not
  retried. While that refresh is pending, later calls answer "being renewed". A sign-in with
  no refresh token ends instead, so later calls answer "not signed in". A refusal of a token
  the service has already replaced changes nothing, and later calls use the sign-in it holds.
- An `mcp` connection's shared event stream can be refused between calls. The service is told
  then too, and the connection is closed, so no later call of the run sends the refused token.
- The trace context and work unit id are sent as they are for any shaper: `traceparent`,
  `tracestate` and `x-work-unit-id` on every request, and `params._meta` on `tools/call`.
- One `mcp` connection is shared per run by the calls that send the same headers, so a token
  that changes during a run opens a second connection for later calls. Both close when the run
  ends.

A dry run takes the same path, so a dry run of a marked shaper that is not signed in is
`unavailable` and sends nothing, and a dry run of a signed-in one returns the server's
guidance with the token scrubbed from the entries, the section and the summary. The schema
accepts the marker whatever the flag says.

An older build that reads a marked shaper does not know `auth`, so it lists the shaper as
unsupported, keeps it on every write and never calls it.

#### Signing in from Settings

While `shaper-sign-in` is on, each row in **Settings > Task shaping** whose shaper carries the
marker shows its sign-in under the **Signs in** line, a registered shaper's and a folder
shaper's alike. A folder shaper shadowed by a registered one of the same id has none: a sign-in
started for that id is the registered shaper's. A row's sign-in is the connection whose
`shapers` names it, and a marked shaper with none yet reads as signed out. Each state follows
the [sign-in list](#signing-in-over-the-api) live, so a sign-in finished in another tab, a
refresh that fails and an expiry show with no reload.

| State | The row says | Controls |
| --- | --- | --- |
| Signed out | "Not signed in.", and the reason when there is one | **Sign in** |
| Pending, started in this window | "Waiting for the browser." | **Open the sign-in page**, **Copy link**, **Cancel sign-in** |
| Pending, started elsewhere | "Waiting for the browser. Started in another window, or before this page was reloaded." | **Sign in**, **Cancel sign-in** |
| Signed in, kept in the Keychain | "Signed in. Kept in the macOS Keychain.", then "Access token valid until 15:40." when the list says when | **Sign out** |
| Signed in, kept in memory | "Signed in until Mission Control restarts. Kept in memory.", then the same expiry sentence, and the reason when there is one | **Sign out** |
| Being renewed | "Renewing the sign-in.", and the reason | **Sign in**, **Sign out** |

- **Sign in** asks the daemon to start a sign-in, then the dashboard opens the authorization
  URL from the reply: in the desktop app in your default browser, in a browser in a new tab.
  The daemon never starts a browser. The dashboard opens the URL only when it is `https:`, or
  plain `http:` to this machine's loopback; any other is refused in the row. A refusal of the
  start, such as the 409 when every client registration is in use, is shown in the row with
  the daemon's reason. The authorization server sends the browser to the
  [callback page](#signing-in-over-the-api), which says the sign-in is done, and the row turns
  to signed in.
- **Open the sign-in page** and **Copy link** use that same URL, to open it again or in another
  browser. Only the window that started the sign-in has it: the sign-in list never carries the
  authorization URL, and a reload drops it. A sign-in already open in a browser tab still
  finishes there, and the row shows the result when it arrives.
- **Sign in** on a pending row starts a new sign-in, which replaces the pending one, so the
  link the earlier one opened stops working: the daemon's callback refuses the replaced
  `state`. The sign-in list names which attempt is pending, so a window whose sign-in another
  window replaced drops its link as the list arrives, with no reload. Its row reads as pending
  elsewhere and offers **Sign in** and **Cancel sign-in** again, and the window whose sign-in
  is pending now offers the link.
  One rare case is a known limit. If Mission Control restarts in the moment between a window
  receiving its sign-in reply and the list showing that sign-in, that window may not keep the
  link of its next **Sign in** until the row leaves pending: the row reads as pending elsewhere and
  offers **Sign in** and **Cancel sign-in**, with no **Open the sign-in page** or **Copy link**
  for it. No dead link appears, and no token is affected. To get the link, reload the window
  or select **Cancel sign-in**, then select **Sign in** again.
- **Cancel sign-in** and **Sign out** end the connection's sign-in: a pending one is dropped,
  and a held one's tokens are removed from where they are kept and revoked at the server.
  Every shaper that shares the connection is signed out with it.
- **Sign-ins no shaper uses**, under the shapers, lists each sign-in no known shaper names,
  such as one whose shaper was removed or whose scope changed, with its URL and scope and a
  **Sign out**. Such a sign-in is not renewed. The list is not drawn when there is none.
- While `shaper-sign-in` is off a marked row has no control and says instead that sign-in is
  switched off, naming the flag. The row follows the flag live. Switching it off deletes no
  sign-in.

The expiry sentence is the access token's own, in local time, read from the sign-in list's
`expiresAt`. A sign-in outlives its access token, which is renewed before it expires, so the
sentence says what is held now and promises nothing about the sign-in itself. It is left out when
the list gives no expiry or the time has passed.

##### From Setup and the app banner

The same controls are available outside Settings, while `task-shaping` and `shaper-sign-in` are
both on:

- **Settings > Setup > Sign-ins** lists each connection a switched-on shaper names, with the
  shaper's name, the server and scope, the state sentence and the controls above. See
  [Setup](setup.md). Signing in there is the same sign-in: one window holds one set of links and
  in-flight requests for all three places, so a link started in the banner is the one Setup
  offers.
- **When the server ends a sign-in** while Mission
  Control runs, an amber banner appears above the dashboard, one line for each connection:
  "*Shared context* sign-in ended.", then the daemon's own sentence and "Tasks still start
  without its guidance." **Sign in again** starts the sign-in from the banner, which then shows
  **Open the sign-in page**, **Copy link** and **Cancel sign-in**. **Remind me tomorrow** hides
  that connection's line for 24 hours; it is kept per connection in the UI setting
  `shapingSignInReminders`, which is operational, so a restored backup never carries it, and is
  dropped once the connection signs in again or no shaper names it. The banner leaves when the
  connection is no longer lapsed. A sign-in you ended yourself with **Sign out**, and one lost
  because Mission Control restarted, raise no banner: Setup shows them as "Not signed in.".
  A lapse is a sign-in the authorization server ended, never a restart or an operator's own
  sign-out.

Tasks keep starting throughout. A shaper that is not signed in is not called, as before.

What a restart costs depends on where the sign-in is kept. A sign-in **kept in the macOS
Keychain** outlives a daemon restart, a desktop app restart and a reboot: the daemon reads it
back when the two flags are on and refreshes it when its access token has expired. A sign-in
**kept in memory**, which is every sign-in off macOS, every one while
[`MISSION_SHAPER_SIGN_IN_STORE`](configuration.md#shaper-sign-in-storage) is `memory`, and one
the Keychain refused, ends when the daemon stops, and the row reads "Not signed in." after the
restart. [Where a shaper sign-in is kept](security.md#where-a-shaper-sign-in-is-kept) says what
is stored and how to remove it.

The redirect URI names the daemon's port, `http://127.0.0.1:PORT/api/shaping/sign-in/callback`.
A dashboard reached through a port forward, such as `ssh -L`, signs in only when the forward
keeps the daemon's port number on the machine with the browser, so the authorization server's
redirect reaches the daemon. A forward to another local port leaves the browser on a callback
that nothing answers.

#### Signing in over the API

Three routes start, finish and end a sign-in. Each is behind `task-shaping` and then
`shaper-sign-in`, and answers 404 while either is off. Like every `/api` route they answer 403
to a `Host` that is not loopback. The two `POST` routes also answer 403 unless the body is
declared `application/json` and any `Origin` is a loopback `http:` origin, and 413 past 4 KiB.
A body that is not exactly the one field each takes is 400 `invalid_request`, with a fixed
reason that repeats no key or value it was sent.

- **`POST /api/shaping/sign-in`** takes `{ shaper }`, the id of a registered shaper this build
  can run or of a valid manifest in the shapers folder, a registered one first. It starts a
  sign-in for the shaper's connection and answers `{ authorizationUrl, expiresAt, connection, attempt }`:
  the link to open in a browser, when the pending sign-in lapses (10 minutes), the
  connection id, and a number that names this attempt. No two attempts of one daemon share
  one: it counts up by one from where it started. Across a restart the separation is only
  probabilistic. Each daemon starts counting at a random point below 2^48, so a restarted
  daemon is very unlikely, though not certain, to repeat a number an earlier one gave. The link carries the client id, the OAuth `state` parameter and the PKCE
  challenge, which the browser must present, and this reply is the only place it appears. An unknown id is 404
  `unknown_shaper`, and a shaper with no `auth` marker is 400 `no_sign_in`. A refusal that is
  Mission Control's own is 409: `registration_limit` when all 16 client registrations are
  named by a sign-in, `store_unread` when the stored sign-ins could not be read, and
  `flag_off` when the flag went off meanwhile. A start that took more than 20 seconds is 504
  `timeout`. Any other failure is 502, with the code `refused`, `client_rejected`,
  `sign_in_again`, `retry` or `failed`: the server or its authorization server could not be
  reached at all, or was reached and refused or answered something unusable. Every failure's
  `reason` is a fixed sentence for its code, never text a server sent; the daemon's log keeps
  the detail.
- **`GET /api/shaping/sign-in/callback`** is the redirect URI every registration names,
  `http://127.0.0.1:PORT/api/shaping/sign-in/callback` with the daemon's port. It reads
  `state`, `code`, `error` and `iss` from the query, each at most 2 KiB, and nothing else. It
  hands them to the sign-in service, which holds them in memory for the one exchange; nothing
  persists them. A `state` works once, and a daemon that restarted since the sign-in began has
  none waiting. It answers a static page with no script that loads nothing: 200 "Signed in. You
  can close this tab and go back to Mission Control.", or 400 "The sign-in did not finish." with
  one fixed sentence chosen by the kind of failure, ending "Start again from Settings > Task
  shaping." The page never shows the code, the OAuth `state` parameter, a token or text the
  authorization server sent. It carries `cache-control: no-store`, `referrer-policy: no-referrer`,
  `x-content-type-options: nosniff` and
  `content-security-policy: default-src 'none'; style-src 'unsafe-inline'`.
- **`POST /api/shaping/sign-out`** takes `{ connection }` and ends that connection's sign-in,
  pending or held: it drops the pending one, removes the stored tokens and revokes them. It
  answers `{ signIns }`. An id with nothing to end is 404 `unknown_connection`.

The sign-in list, in `GET /api/shaping`, the sign-out reply and
[the `shaping_sign_ins` event](event-stream.md#task-shaping), has one entry per connection:
`{ id, url, scope, issuer, state, storage, expiresAt, attempt, reason, shapers }`, where `state` is the
connection's status, `signed_out`, `pending`, `signed_in` or `renewing`, `storage` is `keychain`
or `memory`, `attempt` is the pending attempt's number from its sign-in reply, null unless
`state` is `pending`, and `shapers` lists the ids of the known shapers that name it, empty for an unused
one. It never holds a token, a code, the OAuth `state` parameter, a verifier or an authorization
URL, so a pending entry has no link: a window without one starts the sign-in again. A sign-in whose shaper is removed before
the callback still completes and is then listed as unused.

## The built-in gatherer

`repository-files` ships inside Mission Control, so an operator can have named files added as
context without writing a program. It is a gatherer: it runs at the `gather` stage only, so a
definition that places it at `select` is refused. It is called once per attached repository,
in that repository's worktree, and reads only what its options name. It never lists the
worktree, follows a link out of it, or opens a file it was not told to.

```sh
curl -s -X PUT http://127.0.0.1:7317/api/shaping \
  -H 'content-type: application/json' \
  -d '{"kind":"upsert","shaper":{"id":"repo-files","label":"Repository files","stage":"gather",
       "transport":{"type":"builtin","builtin":"repository-files","options":{
         "include":[{"path":"AGENTS.md"},{"path":"docs/architecture.md","maxBytes":8192}],
         "summary":"docs/summary.md",
         "facts":".mission/facts.json"}}}}'
```

Like every registered shaper it is stored switched off. Dry-run it, then switch it on.

- **`include`.** Up to 16 paths, each with a `maxBytes` of at most 16 KiB, the default. Each
  file read becomes one context entry whose id and title are its path, marked `truncated` when
  it was cut. Entries share the shaper's and the run's budget like any other shaper's. An entry's
  id is at most 512 characters, so a longer path is skipped unread with a note.
- **`summary`.** One path, cut to 4 KiB at a line boundary and returned as the repository's
  `summary`. The summary goes only to the selectors and routers, so a cut summary does not mark
  the reply `truncated`: its note, such as `Cut the summary "AGENTS.md" at its 4096-byte cap for
  the selectors and routers; a summary is not added to turn one.`, becomes the shaper's reason in
  the review's Shapers tab. A summary cut to nothing is skipped with a note. Either note leads the
  gatherer's notes, so the 500-character bound on a reason never cuts it. An include cut to nothing marks
  the reply `truncated`, because turn one carries less than the configured files hold.
- **`facts`.** One path to a JSON object whose values are strings or lists of strings, at most
  64 KiB in all, such as
  `{ "language": "python", "framework": ["django"] }`. It is returned as the repository's
  `facts`. It holds at most 64 names of 1 to 128 characters each. A value is one string, or a
  list of at most 64 strings, and every string, in a list or not, is at most 1024 characters.
  A file that is not such an object is skipped with a note, and no facts are returned.

Setup no longer proposes flat facts: the setup skill stopped writing `.agents/repo-facts.json`,
and leaves an existing one byte for byte. This option and `parseFacts` still read whatever facts
file the option names, and the gatherer can supply those facts to `route_skills`. Which
repositories that covers depends on this gatherer's configuration and on whether the named file exists, which setup
no longer decides; [Agent setup for a repository](repo-setup.md#the-setup-check) states the
routing-input change and the retired 45-day `verified_at` expiry. The `facts-stale`,
`no-repo-facts` and `repo-facts-invalid` setup reasons stay declared and unproduced.

The summary and facts are handed to the selectors in their requests. They are not added to the
section by themselves. A path is relative to the worktree, and every repository attached to a
task is read at the same paths in its own worktree, so two worktrees give two entries.

The gatherer has a second entry point, outside shaping: `checkRepositorySetup`, which reads
`AGENTS.md` and the memory index from a repository's committed default branch to say whether it
has run agent setup. It reads no facts file and changes nothing above. See
[Agent setup for a repository](repo-setup.md#the-setup-check).

### How a file is read

Every check is made on the file that is read, never on a path looked up beforehand, because a
worktree file can be replaced while shaping runs.

1. **Path.** A path that is absolute or has a `..` segment is refused. Its real path, with
   every link resolved, must lie inside the worktree's real path, so a link to another file
   inside the worktree is followed and a link out of it is not. Anything that is not a regular
   file, such as a directory or a named pipe, is skipped without being opened.
2. **Open.** The real path is opened without following a final link, and non-blocking, so a
   named pipe swapped in meanwhile, or a device whose driver honours non-blocking opens, cannot
   make the open wait for a writer. Non-blocking does not bound every open: one on a hung
   network filesystem can still wait, and the checks below run only once it returns.
3. **Identity.** The opened file must be a regular file of at most 4 MiB, and the real path,
   looked up again, must still be free of links, inside the worktree, and name the same file as
   the one opened. A file moved or hard-linked into the worktree is a worktree file.
4. **Read.** At most the file's cap plus five bytes is read from the opened file, so one that
   grows meanwhile is still cut off. The five bytes are three for a byte order mark, which is
   dropped before the cap applies so it never counts against it, and two to see whether a line
   ends just past the cap. The cap applies to the text returned: invalid UTF-8 is replaced, and
   the text is cut at the last line boundary, LF or CRLF, within the cap.

These checks prove that no file outside the worktree is read while the worktree's directories
are not being rearranged during the read. A process running as you that swaps a directory on
the path in a tight race between the open and the identity check can still get an outside file
read. That process could read the file itself, so it is outside the threat model.

### Skipped files

A file that cannot be used is skipped, and each skip becomes one short sentence naming its path
and reason, such as `Skipped include 2 "docs/architecture.md" (missing).` or
`Skipped the summary "docs/summary.md" (empty).` Every skip is kept: past the reply's 16 notes,
consecutive sentences share a note. The sentences become the shaper's reason, which the record
holds to 500 characters. A skip is not a failure: the outcome stays `ok`, the run is not
degraded, and the launch is never affected.

| Reason | When |
| --- | --- |
| `missing` | No file at that path |
| `outside-worktree` | The path is absolute, has a `..` segment or resolves outside the worktree, or the opened file is not the one inside it |
| `not-a-regular-file` | A directory, or a path written as one (ending in `/` or `/.`, even when a file has that name), a named pipe, a device or a socket, or a link swapped in after the lookup |
| `too-large` | Larger than 4 MiB |
| `unreadable` | The operator cannot read it |
| `empty` | The whole file is nothing but white space once decoded |

A file that is cut to nothing is not `empty`: a longer file whose first bytes, up to its cap,
are only white space, or a short one whose replacement characters outgrow its cap so no whole
line fits. It is skipped with a sentence that says so, and a facts file like it still
reports that it is larger than 64 KiB once decoded. An incomplete UTF-8 sequence at the very end of a file
is replaced like any other invalid byte, so a facts file with trailing garbage is not valid
JSON. Only one at a cut, where the read stopped inside the file, is dropped.

A facts file that is not valid JSON, not a flat object of strings or string lists, or larger
than 64 KiB is skipped with a sentence that says so. A worktree that is not on this machine
makes the call `unavailable`. The call's signal is checked before every filesystem call, so a
call stopped at the step's deadline starts no further lookup, open or read.

The gatherer runs in the daemon, on Node's shared pool of file-I/O threads, and a call already
running on a hung network mount cannot be cancelled. So every `repository-files` call in the
daemon shares two gates, each with one filesystem call in flight at a time: one for lookups,
opens and reads, and one for closing files, so a stalled lookup never keeps another run's file
open. A stalled worktree can hold at most two of the pool's threads, and other daemon file work
keeps the rest. A call waiting for a gate holds no thread, and a lookup or read waiting for one
gives up at its deadline. A close is never given up, so an opened file is always closed.

The gatherer also keeps at most one file open at a time, daemon-wide. A run takes that one slot
before it opens a file and gives it back only once the file's close has finished, so a close
stalled on a hung mount holds the slot, and later runs wait for it instead of opening more files.
However long a mount hangs, the gatherer holds at most one file descriptor, and a run waiting
for the slot holds none and gives up at its deadline.

## Guidance matching

Guidance matching lets a person review, during [repository setup](repo-setup.md), which shared
guidance a repository belongs to, and saves each answer in the repository. A launch that calls the
opted-in selector for a readable checkout sends those answers, and keeps what it says in a local
cache for up to three days ([cached dispatch](#cached-dispatch)); a launch the local cache fully
answers sends nothing. With no checkout available, or one that cannot be read, the launch still calls
the selector, without the saved choices or evidence and without the cache, and says so. It is
generic: it names no organization, tool, URL or catalog. Everything specific to one organization
comes from the manifest of the selector that opts in.

**Two switches, and both must be on.** With either one off, setup, Gather and launches behave as
they did before this feature, apart from [the retired flat-facts step](repo-setup.md#the-setup-check),
which has no switch. Saved choices are not applied at launch while either is off: the selector is
called exactly as before, with no tracked-file inventory, no cache and no new warning.

| Switch | Where | Off means |
| --- | --- | --- |
| The `guidance-matching` preview flag, with `task-shaping` on | **Settings > Feature flags**. Takes effect without a restart. | The two setup tools answer one plain sentence. No inventory is read and nothing is collected. |
| `guidanceMatching.enabled` in a selector's manifest | The shaper's definition or manifest. Absent counts as off. | That selector is not an integration. Setup runs its generic steps only. |

`guidanceMatching` belongs to a `select`-stage shaper reached over `mcp`, because the catalog is
read over that shaper's own connection, signed in through Mission Control when it signs in. Any
other placement is refused when the definition is saved. At most one selector may be opted in for
a repository: two are reported as ambiguous and neither is used.

```json
{
  "id": "example-selector",
  "label": "Example selector",
  "stage": "select",
  "transport": { "type": "mcp", "tool": "select", "server": { "type": "http", "url": "https://guidance.example.test/mcp" } },
  "guidanceMatching": {
    "enabled": true,
    "versionsTool": "versions",
    "nodesTool": "nodes",
    "catalog": "example-catalog",
    "evidence": {
      "rules": [
        { "type": "team", "files": ["service-meta.yaml"], "format": "lines", "keys": ["owner"] }
      ]
    }
  }
}
```

- `versionsTool` describes the catalog and its releases, and `nodesTool` lists one release's
  nodes a page at a time. Servers may prefix tool names, so both are configured.
- `catalog`, when set, refuses a server that serves another catalog.
- `evidence.rules` are the only place organization-specific signals live. Each rule names the
  files to look in (a name with no `/` matches that file at any depth of the tracked files, one
  with `/` that exact path), a `format` (`json` with a dotted key path, `lines` with a
  `key: value` or `key=value` line, or `owners` for the owner tokens of an ownership file such as
  `CODEOWNERS`), the `keys` that carry the value and a `valuePrefix` that a value must start with.
  The prefix is required for `owners`: it is what makes a token a team identifier worth reporting. There are no operator-written patterns, and a rule cannot reuse a built-in
  signal type. At most 16 rules.

### The evidence collector

One side-effect-free collector (`src/server/shaping/guidance-evidence/`) builds a sanitized
package from a repository's tracked files. Setup and Gather call the same function with the same
policy, so identical inputs give byte-identical evidence. The evidence package is shown for review
and is not sent to the selector by the setup read: the read sends the selector's catalog tools
only their catalog, release and page arguments, and no package, task, repository name or saved
choice. The package is what a later launch would send.

- **Built in:** manifests, languages, frameworks, dependency identifiers, API definitions, and
  generic ownership files such as `CODEOWNERS`. For an ownership file only the fact that it names
  owners is exported (`ownership-file`, with its path), so a gap stays visible. Who the owners are
  is organization-specific and never built in. **Configured:** the `evidence.rules` above, and
  nothing else.
- **Bounds:** at most 25,000 tracked paths or 2 MiB of listing, 128 inspected files, 64 KiB each,
  1 MiB in all, and the remaining time. Samples run through depth three, a root file counting as
  depth one. Test and end-to-end samples may take at most one eighth of the structure budget.
  The serialized package is at most 16 KiB of UTF-8, in budgets of 5 KiB for text, 4 KiB for
  structure, 5 KiB for signals and 2 KiB for the envelope. Whole low-priority items are dropped,
  and omissions are counted. Evidence cut by any limit is reported in `coverage`, never silently:
  `unreadableInputs` for tracked files that could not be read, and `extractionLimited` for
  dependencies or workspace members past one manifest's limit, API definitions past the read limits, files a configured rule matched past its limit, or a tracked `setup.py`, which is never read.
- **Never:** it executes repository code, follows a symbolic link or a submodule, reads an
  untracked file, or falls back to walking the directory when Git is unavailable. Secrets,
  contacts, URLs, absolute paths and sensitive names are filtered by default and counted without
  being named.
- **Gather.** Every launch the integration applies to runs the same collector with the same policy
  in each attached worktree ([cached dispatch](#cached-dispatch)), and hands the package only to the
  opted-in selector's call, never to a shaper's result, the prompt, a record or a log. With no
  opted-in selector it does no inventory and keeps no cache.

### The setup tools

The setup skill reaches the catalog only through two Mission Control tools, both limited to the
checkout the session was issued (no path is passed):

- `guidance_setup_read` (read-only, `POST /mcp/guidance-setup/read`). With no opted-in selector
  it answers only `{ "configured": false, "message": … }`. Otherwise it reads every page of the
  catalog's default release, the saved choices, the last reviewed release for comparison, and the
  evidence package. Nodes come 100 to a page: page 1 reports the release, and every later page
  must name it (`release`), so all pages come from one release. A catalog that cannot be read whole (a cancelled,
  short, repeated, reordered or changed read) answers `available: false` and nothing is
  proposed.
- `guidance_setup_save` (`POST /mcp/guidance-setup/save`). Takes the `decisions.digest` from the
  read, the release, only the choices to set, the IDs to remove after confirmation and the
  description. Every ID is checked against that release, a file that changed since the read is
  refused, and the file is replaced by renaming a finished temporary file. A linked `.agents`
  folder or file is never written through.

Both tools are available to any registered session. A setup task's launch pre-approves the read
tool even with the feature off, because the skill asks it on every run and a permission prompt
would change how setup behaves today, and the save tool only while both switches are on. No other
task's launch changes. The read tool sends the session's agent and task as the caller, so a
selector header such as `{caller.agent}` resolves as it does at dispatch.

### The decisions file

`.agents/guidance-decisions.json` holds the reviewed description and the human answers. It is a
separate file from the flat `.agents/repo-facts.json`, which setup never writes.

```json
{
  "schema": 2,
  "catalog": "example-catalog",
  "reviewed_release": "v1.0.0",
  "description": "A Go REST service for payment processing.",
  "decisions": { "technology/service/rest/go": true }
}
```

- IDs are folder paths: lowercase segments joined by `/`, at most 128 ASCII characters. The file
  is at most 64 KiB, holds at most 1,024 decisions, and a description of at most 1 KiB. A
  repeated key, a value that is not a boolean, a wrong catalog and an oversize result are refused
  before anything is replaced.
- A missing ID is unassessed. An answer is never moved to another ID. When a release no longer
  has an ID (a folder was renamed, moved or deleted), setup lists the saved answer with its
  display name and offers to remove it, and removes it only after confirmation. The new node
  shows as not reviewed.
- Neither an existing flat facts file nor a timestamp in it can expire, seed or overwrite a
  decision, and only the reviewed description reaches the evidence.
- `reviewed_release` is the last release whose new nodes all have an answer and whose changed nodes
  were all re-answered in the save that advanced it. A save that leaves one open keeps the earlier
  release, so that node shows as new or changed again next time.
- Choices apply from the next launch while both switches are on. Setup says so when it saves them.
- To roll back, switch the flag or the integration off. Both files stay as they are, so the saved
  choices are retained, and the same choices apply again when both switches are back on.

### Cached dispatch

While both switches are on, each attached repository is served by the one opted-in selector that
applies to it, through `src/server/shaping/guidance/dispatch.ts`. Two opted-in selectors scoped to
different repositories each serve their own. A repository that two or more opted-in selectors claim
is ambiguous: neither is called for it, and its record warns (`ambiguous`), so no selector is ever
called there without its saved choices. Every other shaper, the skill router, direct file includes
and the flat facts are untouched. With either switch off the selector is called exactly as before.

**On every launch, per repository.**

1. Read `.agents/guidance-decisions.json` and collect fresh evidence in the worktree. The two
   files are read independently: a missing decisions file leaves every node unassessed, a malformed
   one (or one for another catalog) suppresses all node guidance, even on a warm hit, and keeps only
   the global guidance a snapshot already holds. The selector is not called while it stays
   unreadable, because a call could not apply the saved choices, so a cold repository gets nothing
   from the selector until the file is fixed or setup runs again, and the warning says so. The flat
   facts file keeps its own skip-and-note rule.
2. Open the repository's snapshot and apply the saved choices first: a saved no excludes a node
   whatever was inferred, a saved yes qualifies it with no repository check, and only a node with no
   saved choice may use an inferred result. A saved choice for an ID outside the release does
   nothing, is never applied to another node, and is reported with its ID (saved no first, at most 16
   named). The file is never changed at launch.
3. Make **no call** when the snapshot answers everything: every node has a result or a saved
   choice, no qualified node has a task condition to score, and every body to deliver is held.
   Otherwise make one call of the selector's tool with its usual `task` and `repo`, plus `catalog`,
   `decisions`, `evidence`, and, when resuming, `continuation` (the snapshot's pinned release,
   digest, window and completed results, and `held`, the bodies already kept). After an expired
   snapshot the fresh call sends `assessed_since`, so no score from the old window is reused.
4. Merge only a coherent reply: every ordinal in range, no node with two results or both a result
   and an open check, an ID map that agrees with every entry and with earlier pages, and an
   unchanged pin on a resume. Every body is checked against its digest before it is delivered or
   kept: one that is cut, has no digest or does not match is withheld and counted, never delivered.
   A reply whose assessment window has already closed (the selector's expiry, or 72 hours from its
   first assessment, whichever is sooner) is not used at all, and neither is a snapshot whose window
   closed while the call ran, whether the call answered, timed out or failed: the launch warns
   (`expired`) and the next one asks for a fresh assessment. A reply with no coverage
   record, or an incoherent one, is not an answer: it cannot show that the saved choices were applied,
   and a saved yes it left out could not be told from a rejection. None of its guidance is used. The
   launch delivers what the repository's snapshot already answers, with the saved choices applied,
   warns, and retries later with backoff. There is no other request format and no fallback.
5. Apply the saved choices again, then deliver.

**What crosses the network.** The tool names, headers and authentication are the manifest's, as
for any `mcp` shaper. The request is the selector's usual one: `task`, with the task and its folded
metadata, and `repo`, with the repository's name, its `AGENTS.md` summary and, when a gatherer
returned them, its flat facts (`repo.facts`), as every `mcp` shaper has always received them. Cached
dispatch adds only `catalog`, `decisions` (the saved choices), `evidence` (the sanitized package above)
and, on a resume, `continuation` or `assessed_since`. The evidence and decisions never carry flat facts,
file includes or absolute paths, and the selector may ignore `repo.facts` for matching.

**The cache.** `<state home>/cache/guidance/`, owner-only (folder `0700`, files `0600`), one
snapshot and at most one retry file per partition, each written as a finished temporary file renamed
into place. A file with the wrong owner or mode, a corrupt or oversized file, or a body that fails
its digest is a miss and is removed. A link is never followed or read: it is a miss, left in place,
and the next write for that partition replaces the link itself, never what it points to. At most 64 snapshots and 16 MiB together, 1 MiB each;
the least recently used snapshot goes first, whole, with its retry file.

- **Partition.** A digest of the declared **Caller identity** (`{caller.user}`), the
  manifest's headers resolved exactly as the call sends them (so a header-declared caller identity,
  such as `x-caller-id: {caller.user}` or one that names `{caller.agent}`, separates two identities
  on one machine; a header that names `{caller.conversation}` partitions per task), for a local server
  the values of the variables its manifest passes through (`env`), as the server receives them, the
  sign-in connection and its sign-in epoch, the server, the tool, the shaper's configured content
  pin (`version`, so a changed pin never reuses the old release's answers), the configured
  catalog, the schema, and the repository by Git's common directory, so pooled worktrees share it.
  Values are never written, only the digest.
- **Signed-in selectors.** A sign-in carries no account identity Mission Control can read, so each
  sign-in connection has a random epoch, kept owner-only beside the cache
  (`sign-in-<connection>.json`). Every new interactive sign-in rotates it before its token can be
  used, every sign-out or ended sign-in rotates it at once, and a refresh never does, so the next
  account to sign in starts a new partition and never reads what the previous one was told. While a sign-in is not usable the cache is not read. An epoch
  that cannot be written leaves the connection uncached, and the old one is removed, never reused. If
  the old one cannot be removed either, a new sign-in to that connection is not kept (`not_kept`) until
  the state folder is writable again, so the old partition can never be reached, even after a restart.
  While a new sign-in completes, the previous account's token is still usable, so the connection is
  held uncached from the rotation until the new record is kept: nothing told to the previous account
  in that window lands in the new partition.
- **Only while active.** All of this applies only to a connection that an opted-in selector signs in
  through, while the preview flag is on. For any other sign-in, Mission Control only removes an epoch
  file left from an earlier active period. It creates no cache file and never refuses a sign-in.
- **Sign-in generation.** Every new interactive sign-in also replaces the connection's sign-in
  generation, a random id kept in the sign-in settings in the daemon's database (`shaping.signIn`,
  optional `generations`), whether or not cached guidance is in use, and a refresh never does. An
  epoch names the generation it was written under and is trusted only while that is still the
  connection's generation. So an epoch an earlier account left behind, even one whose file could not
  be removed while the feature was off, is never trusted after the next sign-in, across restarts
  too. A connection with no generation, signed in before generations existed or whose entry made room
  for newer ones (the settings keep 256), is given one the first time cached guidance needs it, so no
  epoch is ever written or trusted under no generation. While the generation is not known (the settings cannot be read, or the last new
  sign-in's generation could not be saved) nothing is cached for the connection. A sign-in whose
  generation cannot be saved is otherwise stored exactly as before, with the feature on or off: with
  the previous account's epoch gone (an active hold replaces or removes it, or refuses the sign-in; an
  inactive sign-in removes it), no stored sign-in can reach the old partition. Only when the previous
  epoch's file also cannot be removed is the new sign-in kept in memory only, with the usual "a restart
  will need a new sign-in" reason. Mission Control then tries to remove the previous account's stored
  record and to list the connection as signed out, each retried as usual if refused, so that a restart
  loads no sign-in for the connection. If neither has succeeded by the next restart (the store refused
  the removal and the settings took no write since), the previous account's own record loads again,
  under its own generation: that account sees only its own cache, and the new account's credentials
  were never stored. Its refreshes try to save a generation of its own and store it only once one is
  saved. A new sign-in whose own record the store refuses to write is kept in memory only, as
  always, and the previous account's record stays stored: that sign-in caches nothing in this run,
  so nothing is ever left in the partition the previous record loads under after a restart, and its
  next refresh saves a generation of its own before it is stored. A launch reading an epoch while a
  sign-in holds or rotates the connection starts over rather than reopening it, and a sign-out whose
  rotation runs late never closes or reopens a connection a newer sign-in holds. A launch checks the
  epoch again before it delivers a cache hit, just before its call, when the reply comes back and
  before writing it: if the sign-in changed after its partition was chosen, nothing cached under it
  is delivered (a cache hit is asked of the selector again, uncached, under the current sign-in), no
  continuation of it is sent, a reply that crossed the change is not used, and once a check has seen
  the change the launch writes no more snapshots or retry times. A change that lands while a reply is
  already being written to the cache does not stop that step: the snapshot and then its retry time are
  written in one turn of the partition's queue, both in the previous sign-in's partition, which a
  launch under the new sign-in never reads. One turn means nothing else runs between the two writes,
  not that both succeed: a retry time that cannot be written leaves the snapshot saved, with any
  earlier retry time still in place.
  The last step before any guidance is delivered, after every cache read and write, checks the
  sign-in once more, and that the snapshot is still inside its window: if either changed, none of it
  is delivered and the launch says why. The sign-in and the snapshot's window are checked again
  before routers are told the delivered IDs, and at the launch's own delivery boundary, once every
  other shaper and the route stage have settled. That last check goes over every repository in turn
  without awaiting, so no other work, a sign-in change included, runs between two of them. Each
  snapshot's window is compared with the clock as its repository is reached, so each is found open at
  its own check rather than at one shared instant. A router's skills chosen with guidance this check
  withdraws are withdrawn too. When the launch then runs its own final check of turn
  one (the paste check), the same pass runs again once that check has answered, and the section is
  rebuilt without anything that went stale meanwhile. The room that frees can go to entries the
  budget had left out, so the rebuilt section goes through the final check again before it is
  delivered, and is dropped like the first one if it does not pass. Each check also compares the
  connection's count of sign-in changes (holds, rotations, releases), so an uncached call made while
  a new sign-in was completing, and answered after it completed, is never delivered either. The count
  is recorded while signed out too, so a launch that started signed out delivers nothing from a reply
  that crossed a sign-in change, including a sign-in that completed just before its call.
  A held sign-in's refresh keeps the connection uncached until its own record is
  really written, while the write is pending and through any refused writes.
- **Kept.** The pinned release, index digest and scope, the window, the ordinal to ID map, the
  inferred repository results with their assessment times, which nodes are global, each qualified
  node's task condition and threshold from the catalog, and verified bodies. **Never kept:** the
  task, its folded metadata or labels, any task verdict, the evidence, credentials, or a copy of the
  saved choices. Only the `reviewed_release` tag a snapshot started under is recorded.
- **Lifetime.** At most 72 hours from the first assessment, and never past the selector's own
  expiry. Reads, retries, restarts, evidence edits and ordinary releases never extend or end it: a
  release published meanwhile is picked up at expiry. One event ends it early: a saved
  `reviewed_release` newer than the snapshot's release. The next snapshot records that review, so one
  setup run causes at most one refresh, even after a server rollback.
- **Partial and lost replies.** Completed results in a partial reply are kept, the rest stay open,
  and a retry time is saved (30 seconds doubling to 15 minutes, with jitter; an expired snapshot's
  retry time goes with it, so a fresh window starts at 30 seconds). Before it, launches use
  what they have and warn; the first launch after it resumes only the open checks on the pinned
  release. A task check, a confirmed match whose body is missing or an unknown task condition is
  asked at once, never held back by the backoff. A timeout or temporary failure keeps completed
  work and still delivers what the snapshot answers. Only a confirmed loss (`unknown_version` or
  `invalid_cursor` on a resume) discards the snapshot, with a warning, so the next launch starts fresh.
  A reply that arrives after its resumed snapshot was removed (a confirmed loss, a newer review) is
  used for its own launch but never written, so it cannot put back what was ended: the store checks
  that it still holds the resumed snapshot, then writes it and its retry time, in one turn of the
  partition's queue. A lost or unusable reply likewise saves no retry time for a removed snapshot.
- **Concurrent launches** of one repository wait for the one already asking, then look again, so a
  cold repository is assessed once. A launch that needs only its own task checks calls at once,
  without waiting, and a launch cancelled while it waits takes no claim.

**Delivery.** Each repository keeps what was chosen for it: the opted-in selector is never
intersected across repositories. The same rule in the same words is said once, labelled with every
repository that chose it, and differing text stays separate; each repository's call record keeps its
own release. Globals and unconditional rules come before task rules, reviewed before inferred,
repositories take turns within a tier, and each entry is whole or left out, never cut. A body the
selector itself cut to its entry limit is withheld and counted, never delivered as the whole rule. One
repository delivers at most 32 entries and 32 KiB. The integration's room is 64 KiB across all
repositories, and the section's total is 64 KiB including headings, other shapers and the 3 KiB
skills reserve, unless **Settings > Task shaping** sets a total or per-shaper limit other than the
default, or the shaper sets its own `maxBytes`, which then wins. A launch's delivery path can lower
it further. The router is told only the delivered IDs, as before.

**The record.** The launch record's `guidance` field has one entry per repository: where the
guidance came from (`cache` with no call, `selector`, `selector-uncached` or `none`), the release,
whether coverage is complete, partial or unknown, when the snapshot was assessed and expires, when
open checks resume, counts of chosen, delivered, cut and withheld entries, open nodes and unanswered
task checks (`null` where unknown, which is not zero), the unused saved choices, and each warning in
a fixed sentence of at most 500 characters, cut at a word when a long list of IDs would run past it. The Task context card, its review and the dry run show the same words. A launch
goes ahead with its warnings even when nothing fit. A dry run reads the cache but never changes what
it holds: it writes no snapshot, retry or epoch file, and gives no connection a sign-in generation (a signed-in
connection without an epoch on disk is simply uncached for it), so no answer, window or retry time changes. Like
any read, it does mark the snapshot it read as recently used (the file's timestamps), which only
affects which snapshot is evicted first when the store is full. It also says when no checkout was
available, so saved choices and evidence were not used.

**Switching on, checking and rolling back.**

1. Turn on `guidance-matching` (**Settings > Feature flags**) and set `guidanceMatching.enabled` in
   the selector's manifest. The selector's tool must answer with a `coverage` record. A reply
   without one is never used, the call is recorded as failed, and the launch warns (`not-applied`): with no snapshot for the
   repository nothing from that selector is delivered, and with a snapshot that is still valid its
   answers are delivered, with the saved choices applied, until it expires.
2. Check a deployment with a dry run of the selector over a repository: the result names the
   release and the coverage. Then launch a task and read the Task context card.
3. To roll back, switch off the flag or the integration, then delete `<state home>/cache/guidance/`
   before downgrading Mission Control. Keep `.agents/guidance-decisions.json` and
   `.agents/repo-facts.json`. Switch the integration off before rolling the selector's server back
   to a build that cannot honor saved choices.

**Observed cost, local fixtures only.** Measured on 2026-12-30 at 22:48 UTC on an Apple M5 Pro
running macOS 27.3 and Node.js 24.19.0, with the load average between 120 and 150 from other work on
the machine, by running two tests of `test/guidance-dispatch.test.ts` on their own:

```sh
node --test --test-reporter=spec --import ./test/setup-state.mjs --import tsx \
  --test-name-pattern="a cold launch sends saved choices and evidence once|reads never extend a snapshot" \
  test/guidance-dispatch.test.ts
```

"a cold launch sends saved choices and evidence once" runs 20 launches (one cold, 19 warm, one
selector call in all) in 8.2 s, and "reads never extend a snapshot" runs 73 launches (two selector
calls) in 18.4 s: about 0.25 to 0.41 s per launch of local work (Git inventory, evidence and the
cache) over one small fixture repository with two tracked files. The selector is the in-process fake, so no
network or model time is included. A warm hit makes no selector call. These are not live
measurements, depend heavily on the machine's load, set no service target, and the selector's own
cost is the server's.
