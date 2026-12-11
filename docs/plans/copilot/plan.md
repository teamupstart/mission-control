# Copilot: Mission Control's always-on guide

Copilot is a console that slides in from the bottom (or the left) of the app. Inside it is a
conversation with **Copilot**, Mission Control's own primary agent. It is not the Foreman and it
is not one of your residents.

Copilot always has the knowledge of how Mission Control works loaded. With that it can:

- answer "how do I...?" quickly, with a link to the doc section that says so;
- teach new users;
- remember what you have already learned;
- as you advance, do Mission Control work for you when you ask: schedule tasks, change settings,
  refine the backlog.

You can address it by voice or by typing, the same way you address a resident by its reference name.

The operator approved this plan at revision 1 and chose the phased implementation follow-up
(R5.1). The implementation route is in [`phased-plan.md`](phased-plan.md) and the `phase-*.md`
files beside this plan. Nothing here is implemented yet.

## Contents

1. [Decisions recorded](#decisions-recorded)
2. [Product definition](#1-product-definition)
3. [Always-loaded knowledge](#2-always-loaded-knowledge)
4. [Memory of the user](#3-memory-of-the-user)
5. [Teaching behaviour](#4-teaching-behaviour)
6. [Acting for the user](#5-acting-for-the-user)
7. [UI](#6-ui)
8. [Architecture](#7-architecture)
9. [Phasing](#8-phasing)
10. [Risks, open questions and test plan](#9-risks-open-questions-and-test-plan)

## Decisions recorded

The operator settled these in four grill rounds before this plan was drafted. Each row gives
the answer as the operator gave it, including notes typed into "Other" or "Chat about it".

| # | Question | Operator's answer |
|---|---|---|
| R1.1 | Relation to Sidekick | If Sidekick isn't running, Copilot can do much of Sidekick's role; otherwise it tells the user to talk to Sidekick. Its job is to help the user use and configure Mission Control and to make recommendations. |
| R1.2 | What runs it | A built-in **system resident** on the resident machinery. It launches automatically and cannot be deleted. Its cadence wakes are kept but limited to **about once a day**: it reviews achievements and nudges you toward features you haven't adopted. It must not pester, and when told to stop waking it turns its own wake off. |
| R1.3 | Default model | **Sonnet 5.5, medium effort**, with automatic fallback to **GPT Terra, medium effort** when the user doesn't use Claude or runs out of Claude tokens. Fallback is a new advanced resident option with mock-ups, and Copilot depends on it. |
| R1.4 | Knowledge loading | A generated digest of about 30 to 45K tokens in the standing instructions, plus the full docs embedded in the app for on-demand lookup. |
| R1.5 | Conversation | Same as a resident: reuse the existing resident feature as much as possible. |
| R1.6 | Memory store | The same durable state as a resident. |
| R1.7 | Teaching triggers | Local deterministic rules over daemon events raise a tip badge. The model runs only when the user engages. |
| R1.8 | What it may observe | Daemon records only: tasks, sessions, workflows, settings changed and feature-use counters. Never the content of other people's data. |
| R1.9 | Guide to sidekick | It acts when asked. It runs all the standard Mission Control MCP tools but has **no session control**: it never messages or controls other sessions, never tracks session progress and never loops like Sidekick. Requests to manage sessions are pointed at Sidekick. |
| R1.11 | Naming | Functional direction: **Copilot**. |
| R2.1 | Line with Sidekick | Copilot answers status questions once when asked. Anything ongoing, any follow-up and any session control goes to Sidekick. Copilot may also schedule tasks, change settings and run most MCP actions that do not need session control, and it nudges the user toward Sidekick for session management. |
| R2.2 | Sidekick not running | The console shows a **Launch Sidekick** button that you click. |
| R2.3 | Fallback delivery | **Phase 0 inside this plan.** The operator picks from mock-ups as part of Phase 0. |
| R2.4 | Return to Claude | At the **next daily wake** after the Claude usage window resets. |
| R2.5 | "Doesn't use Claude" | Setup detection: Claude Code is not installed or not signed in. |
| R2.6 | Spend cap | **$10 per 24 hours**, configurable. Copilot is customizable as a resident. |
| R2.7 | Tip record | A small structured file in the same resident state folder, which Copilot also reads and updates. |
| R2.8 | Graduation | **One permission level.** A teaching level from beginner to expert is derived from achievements, and the user can set it. |
| R2.9 | Daily wake actions | Suggest only. It never creates, changes or schedules anything unasked. |
| R2.10 | Confirm first | **None.** When asked, it just does it. |
| R2.11 | Outside contact | Off by default with no connectors; the user can customize this. |
| R2.12 | Self-edit | Copilot is a version of a resident that can be told to change its own settings. It lives as a special resident in a separate area of the UI. |
| R2.13 | Daily output | Only a badge and a tip in the console. |
| R2.14 | Visibility | Shown only in its console. Listed on the Residents page for transparency, and hidden from the drawer and the Board. |
| R2.15 | First launch | At daemon start, and relaunched whenever its run ends. |
| R2.16 | Name | **Copilot** is both the product name and the reference name. The trademark risk is recorded. |
| R3.1 | Edits and upgrades | An **editable built-in**: shipped defaults, your overrides on top, upgrades refresh the defaults, and **Reset to defaults** removes your overrides. |
| R3.2 | Where to customize | A separate Copilot section at the top of the Residents page, using the resident editor, plus a settings button in the console. |
| R3.3 | Instructions | You can add your own. The built-in persona and the digest always load first and stay read-only. |
| R3.4 | Self-edit scope | Daily wake on/off and time, tips on/off and frequency, teaching level, and active hours. |
| R3.5 | When self-edits apply | Every change goes through **Restart on new profile**. |
| R3.6 | Connector contact | Copilot asks in the inbox the first time it uses each connector, then remembers your grant. |
| R4.1 | Achievements | A **Copilot-only read tool** that returns your achievements: unlocks, ladders and level. |
| R4.2 | Shortcut | **Shift+C**, rebindable. |
| R4.3 | Size | Opens at about 40% of the window. Drag it, or switch between a peek bar, half height and 85% height; it remembers your last size. **Dock side is configurable: bottom or left.** |
| R4.4 | Navigation | Stays open over every page. |
| R4.5 | First run | A badge on the console tab. Opening it shows a static greeting with three starter questions, and no tokens are spent until you ask. |
| R5.1 | After approval | **Create phased implementation plan** (first review of revision 1, which the operator approved). |

## 1. Product definition

### What Copilot is

Copilot is the agent you open when you want to learn Mission Control, set it up properly, or have
it do something in Mission Control for you. It is always running, it is shared across every page,
and it knows the product.

### What Copilot is not

- **Not the Foreman.** The Foreman makes one-shot, tool-less model calls from a worker that never
  opens SQLite (`src/server/foreman/worker.ts`, `docs/foreman.md`). It has no conversation, no
  memory and no MCP tools, so it cannot hold a teaching relationship. The two stay independent:
  Copilot is never invited into Foreman's rail, and Foreman never writes into Copilot's session.
  That matches how residents launch today (`docs/residents.md#lifecycle`).
- **Not Sidekick.** Sidekick is a project manager on call that watches work in progress and controls
  other sessions (`personas/sidekick.md`). Copilot never watches, never follows up and never
  controls a session (R1.9, R2.1).
- **Not Shepherd, Bug Fix Inspector or any of your residents.** These keep their roles. Copilot sits
  beside them: it does not replace or wrap any of them. It can explain each one and, for
  Sidekick, offer a Launch button (R2.2).

### Names

The operator chose **Copilot** (R1.11, R2.16). The candidates below were considered in the
functional direction, with a check that each survives voice transcription. Voice matching ignores
case, boundary punctuation and inner spaces, and allows one sound-alike edit
(`docs/voice.md#reference-names`).

| Candidate | Spoken robustness | Notes |
|---|---|---|
| **Copilot** (chosen) | "co-pilot", "co pilot" and "copilot" all collapse to one key; not near a control word | Clearest role. Trademark and confusion risk with GitHub Copilot and Microsoft Copilot. |
| Guide | One syllable; "guy'd" and "guided" are near misses | Plain. Weak for the later doer role. |
| Coach | Distinct sound | Fits teaching. Sounds patronizing to advanced users. |
| Helper | Distinct | Generic. |
| Navigator | Long and robust | Fits "show me where". A mouthful to say before every request. |
| Mentor | Distinct | Teaching only. |
| Concierge | Often mis-transcribed | Hospitality tone. |
| Pilot | Collides with "Copilot" by one edit | Ambiguous. |
| Compass | Distinct | Not self-explanatory. |

`validateSpokenName` (`src/shared/voice-names.ts`) raises no warning for "Copilot". It is not a
control word, is long enough, and is not in the automatic call-sign dictionary
(`src/shared/voice-call-signs.ts`). No source file uses the name today.

**Trademark note.** "Copilot" is the product name of GitHub Copilot and Microsoft Copilot. The
operator accepted this risk. Because the name is stored as the built-in profile's display name
and reference name, a later rename is a one-line change to the shipped defaults plus a docs
sweep; R3.1 overrides keep any name the user sets.

### One permission level with a teaching level

The original idea had two modes, guide and then sidekick. The operator replaced that with one
permission level and a **teaching level** (R2.8). The tools Copilot may use never change; how much
it explains does.

| Level | What changes |
|---|---|
| Beginner | Explains concepts before steps. Offers to show the screen. Tips allowed at the default rate. |
| Intermediate | Gives steps with one line of why. Tips at the default rate. |
| Advanced | Gives short answers and offers recipes. Tips halved. |
| Expert | Answers only, with no unprompted teaching. Tips only for features that are new in this release. |

**How the level is chosen.** Each wake and each launch derives the level from your achievements
level (R4.1), using these thresholds:

| Achievements level | Teaching level |
|---|---|
| 1 to 2 | Beginner |
| 3 to 5 | Intermediate |
| 6 to 8 | Advanced |
| Above 8 | Expert |

The thresholds live in one shared table and are tuned during the preview.

**How you set it yourself.** You can force a level from the console menu, in the Copilot profile,
or by telling Copilot ("treat me as an expert"). Teaching level is one of the settings Copilot may
change on request (R3.4). A forced level is saved as a profile override and wins over the derived
one until you choose **Automatic** again.

## 2. Always-loaded knowledge

### What goes in it

The **digest** is generated, versioned with the app, and placed first in Copilot's standing
instructions. It holds:

1. **Concepts and glossary**, from `docs/glossary.md` and `docs/overview.md`: sessions, tasks,
   task kinds, residents, workflows, Personas, the Foreman, Inspector, the Line, the Attention
   Inbox, reports, scouts and worktrees.
2. **Screens and routes:** every hash route (`#/fleet`, `#/library/...`, `#/runs`, `#/settings/<category>`,
   `#/residents`, `#/achievements`) and what each screen is for, from `docs/ui.md` and
   `src/web/workflows/useWorkflowRoute.ts`.
3. **Keyboard shortcuts**, generated from `ACTIONS` in `src/shared/keyboard-settings.ts` so it matches
   the shipped defaults. The digest also notes that users can rebind them.
4. **Voice commands:** addressing, focus, switch to and swap to, stop, cancel, reply, resend, and
   spoken replies, from `docs/voice.md`.
5. **Residents:** each built-in resident and what it is for. Launching, spend caps, active hours
   and state, from `docs/residents.md`.
6. **Tasks and workflows:** dispatch, the backlog, task kinds, workflows, runs and shipping, from
   `docs/dispatch-and-backlog.md`, `docs/workflows.md` and `docs/inspector-and-shipping.md`.
7. **Settings:** one line per Settings category, plus the searchable setting keys from the
   settings registry (`src/shared/settings-mcp.ts`).
8. **Feature flags:** every flag in `FEATURE_FLAGS` (`src/shared/feature-flag-registry.ts`) with its
   label, stage and description, so Copilot can tell you a feature is a preview and how to turn
   it on.
9. **Recipes:** 30 to 50 curated "how do I" recipes, each written as steps and ending in a
   `docs/...#anchor` citation.
10. **Troubleshooting:** the symptom index from `docs/troubleshooting.md`.
11. **Copilot's own rules:** its boundaries (section 5), the citation rule, and the rule that it
    looks something up when the digest is not enough.

### Where the digest comes from, so it cannot drift

Every source above already exists in the repository. The generator only selects and condenses
it; it never invents content.

- A curated manifest, `copilot/manifest.json`, lists each digest section with:
  - its source (a doc path and its heading anchors, or a code registry);
  - a token budget for that section;
  - for recipes, the hand-written recipe file under `copilot/recipes/*.md`.
- `scripts/copilot-knowledge.ts` builds two outputs, using the same exact-bytes approach as
  `scripts/builtin-markdown.ts`. That helper exists because `docs/` is not in the packaged app.
  - `src/server/copilot/knowledge.generated.ts` holds the digest text and its content hash.
  - `dist/copilot/docs-index.json` holds every `docs/*.md` file split into sections, each keyed
    by path and anchor. The docs total about 3.2 MB, so this is far too big for the prompt but
    fine as an app file.
- `npm run copilot-knowledge` regenerates both. Unit tests in `npm test`, which CI runs, fail when:
  - the generated digest is stale against its sources, the same rule as the other
    `*.generated.ts` files;
  - any recipe citation names an anchor that no longer exists (`scripts/check-doc-links.mjs`
    already resolves GitHub-style anchors, and the generator reuses its resolver);
  - the digest exceeds its token cap.
- The digest carries its own content hash. The app version (`SERVICE_VERSION`) is added next to it
  at launch rather than baked into the generated module, so a release version bump never makes the
  module stale, and Copilot can still say which release its knowledge describes.

### How big it can be

**The cap is 45K tokens.** The build fails above that limit and warns above 40K. Each manifest
section has its own budget, so one growing doc cannot crowd out the others. The tokenizer estimate is conservative
(bytes divided by 3.5). A unit test checks that ratio against a committed token count for a fixture, measured once by
hand; tests never call a tokenizer service.

### How it is loaded

The digest is part of the Copilot persona section of the standing instructions. Those
instructions ride on the harness channel (`src/server/residents/launch.ts`), so compaction never
removes them (`docs/residents.md#keeping-the-mission-through-compaction`).

Its bytes are stable for a given app version. That makes it a cacheable prefix: nothing volatile
(time, user data) is written into it. User-specific context arrives later in the conversation,
through tools.

Anything not in the digest is fetched on demand through two new read-only Mission MCP tools,
served by the daemon from `dist/copilot/docs-index.json`:

- `copilot_search_docs({query})` returns up to eight matches, each with its section title,
  `path#anchor` and a 300-character excerpt. Search is local lexical ranking, with no embeddings
  and no network.
- `copilot_read_doc({path, anchor})` returns one section, capped at 6K tokens with paging.

### Keeping knowledge fresh when the app updates

- **Mid-session:** the digest never changes inside a conversation. Changing it would rewrite
  the cached prefix and contradict the earlier turns. The docs tools always serve the docs of the
  build the daemon is running, so a lookup is current even when the digest is an hour old.
- **After an upgrade:** each upgrade restarts the daemon. On start, the supervisor (section 7)
  compares the digest hash pinned by the live run with the shipped hash. If they differ, it
  restarts Copilot on the new profile revision at its next idle moment. The new conversation
  starts with the new digest and is seeded from memory (section 3). The old conversation stays
  readable.

### Cost and the prompt cache

Copilot runs on the CLI harnesses, so caching is whatever Claude Code and Codex do. There is no
`cache_control` anywhere in `src`. Mission Control's own cost telemetry measured that **99.4% of
input tokens are cache reads, and 853 of 857 cache writes use the one-hour tier**
(`docs/plans/cost-telemetry/plan.md`). The figures below use Claude API list prices per million
tokens, as of the plan date:

| Model | Input | Output | Cache read | 5-minute write | 1-hour write |
|---|---|---|---|---|---|
| Sonnet 5.5 | $2.00 | $10.00 | $0.10 | $2.50 | $4.00 |
| Haiku 5.5 | $0.10 | $0.50 | $0.01 | $0.125 | $0.20 |

**Worked example.** Sonnet 5.5 at medium effort, with a 40K-token digest plus about 8K tokens of
harness and tool definitions, giving a 48K-token fixed prefix:

| Event | Tokens | Cost |
|---|---|---|
| Cold start (launch, or first turn after the cache expired), 1-hour write | 48K written | about $0.19 |
| Same, 5-minute write | 48K written | about $0.12 |
| Each later turn inside the cache window: prefix read | 48K read | about $0.005 |
| Typical answer: about 2K new input, about 600 output, about 1.5K thinking | | about $0.025 |
| Daily wake on a 60 to 100K-token conversation, cold cache, 1-hour write | 60 to 100K written | about $0.24 to $0.40 |
| A day with 20 questions in three bursts (3 cold starts plus 17 warm turns) | | about $1.10 |

**One hour versus five minutes.**
- A 5-minute write costs 1.25x the input price; a 1-hour write costs 2x. Either is read back at
  0.1x.
- A 1-hour write pays for itself when the next turn arrives more than five minutes and less than
  an hour after the last one.
- The CLI already chooses the 1-hour tier for most writes. That matches how people use a help
  console: a few questions, a pause of several minutes, then more.
- A once-a-day wake always lands on a cold cache. That is why each wake costs a fresh write and
  why the wake is limited to once a day (R1.2).
- The 1-hour tier keeps a morning burst of questions cheap. Nothing is pre-warmed between bursts,
  because keeping a cache warm costs more than the occasional cold start.

**Alternatives rejected on cost.**
- A 120K-token prefix would triple every cold start (about $0.48) and every warm read.
- A 5K index alone would make almost every answer a lookup, adding a tool round trip and about
  3K to 6K read tokens per question.

**Guardrails.**
- The rolling 24-hour spend cap of $10 (R2.6) pauses Copilot between turns, exactly as for a
  resident (`docs/residents.md#compaction-and-guardrails`).
- The iteration cap stays at the resident default of 200.
- On GPT Terra, cost is estimated from the Codex pricing snapshot
  (`src/server/harness/codex/pricing.ts`), including cached input. That keeps the cap enforceable
  after a fallback.

## 3. Memory of the user

### Where it lives

Memory uses the resident durable state folder that already exists (R1.6, R2.7):
`$MISSION_HOME/residents/profiles/builtin:copilot/state/` (`src/server/residents/state.ts`). The run
receives it as `RESIDENT_STATE_DIR`.

It holds two things:

- `MEMORY.md` and topic notes. This is Copilot's free-form memory. On Claude, `autoMemoryDirectory`
  already points here; on Codex, explicit notes instructions do the same
  (`docs/residents.md#durable-profile-state`).
- `copilot-learner.json`, a structured learner record. It is validated by a Zod schema in
  `src/shared/copilot.ts` and holds:
  - `lessons[]`: `{id, topic, taughtAt, state: taught|learned|dismissed, evidence}`
  - `tips[]`: `{ruleId, shownAt, dismissedAt?, learnedAt?}`
  - `featuresUsed{}`: first-seen timestamps of feature-use counters from daemon records
  - `preferences{}`: verbosity, preferred dock side, "don't suggest X"
  - `connectorGrants[]`: `{connector, grantedAt, scope}` (R3.6)
  - `schemaVersion`

The learner record is written through a new tool, `copilot_record_learning`, never by editing the
file directly. The daemon writes it atomically (write to a temporary file, then rename) and
validates every write. The deterministic tip engine reads the same file. If the file is
malformed, the tip engine ignores it and logs one warning, and the console shows **Memory needs
repair** with a Reset option.

### What is remembered

- Lessons taught and whether each landed.
- Tips shown, dismissed and learned.
- Features you have used, as counters only, drawn from daemon records (R1.8).
- Preferences you stated.
- Connector grants.

It never stores message bodies of other sessions, repository content, other people's names or
data, or secrets.

### How it avoids repeating itself

- The persona tells Copilot to read the learner record at the start of every conversation, and
  before teaching anything, to check whether that lesson is already `learned` or `dismissed`.
- The tip engine never raises a tip whose rule is `learned` or `dismissed`. It also never repeats
  a shown tip within 14 days.
- A lesson moves to `learned` when its feature-use counter or achievement shows up after it was
  taught (section 4).

### How you see, edit and reset it

- **What Copilot knows about you**, in the console menu, lists the learner record in plain
  language, grouped as Lessons, Tips, Preferences and Connector grants. Each row has **Forget**.
  Revoking a connector grant is a Forget on its row.
- **View state** and **Reset state** already exist in the resident editor
  (`docs/residents.md#durable-profile-state`) and appear in the Copilot section of the Residents page.
- Reset state today refuses while a run is live. Copilot always has a live run, so for Copilot,
  Reset state:
  1. completes the live conversation;
  2. clears the folder;
  3. relaunches.
  The confirmation dialog says so.

### Privacy rules

- The state folder is machine-local and never in settings snapshots (as for every resident).
- No telemetry catalog entry names Copilot memory or learner data. The Copilot routes are added
  to `ACTION_EXCLUSIONS` (`src/shared/telemetry-sources/action-exclusions.ts`).
- The only place this data leaves the machine is as prompt content to Copilot's model provider
  (Anthropic or OpenAI). The first-run greeting and the Copilot settings description both say so
  in one sentence.
- Copilot never reads other sessions' transcripts. It has no `read_sessions` grant (section 5).

### Achievements access (R4.1)

**This reverses a documented rule for one agent.** Today `docs/achievements.md` (Privacy and agents)
says agents see nothing about achievements, and `test/achievements-agent-invisibility.test.ts`
enforces it.

The plan adds one exception, `copilot_get_achievements`, scoped as follows:

- It is listed only in Copilot's tool requirement.
- The daemon checks that the signed caller's session is the live Copilot run. Any other agent
  gets a refusal that names the rule.
- It returns the achievements view without undelivered celebration batches: the level, each
  unlock with its time, and each ladder value.
- It is behind the `copilot` flag and behind the achievements flag.
- `GET /api/achievements` and the `achievements` event still refuse agents.

The invisibility test is rewritten to assert this exact exception and nothing else, and
`docs/achievements.md` documents it.

## 4. Teaching behaviour

### Finding teachable moments

1. **Your questions.** Every answer may end with one optional "next step" suggestion. It is
   omitted at the Expert level.
2. **The tip engine.** This is deterministic daemon code in `src/server/copilot/tips.ts`. It runs on
   daemon events it already sees (task, session, workflow and settings changes) and never calls a
   model (R1.7). Each rule is a pure predicate over daemon records plus the learner record, with a
   stable `ruleId`. The first rules:

   | Rule | Fires when |
   |---|---|
   | `first-dispatch` | No task has ever been dispatched |
   | `backlog-unused` | Three or more tasks dispatched directly, none ever queued |
   | `inbox-waiting` | A question has been waiting over 30 minutes and the inbox has never been opened by key |
   | `voice-available` | Voice prerequisites are met but the voice flag is off |
   | `call-signs` | Voice is on and three or more sessions run without call signs |
   | `workflow-none` | Five or more PRs shipped without a workflow binding |
   | `scout-unused` | No scout has ever run |
   | `residents-none` | No resident has ever launched |
   | `shortcuts` | No keyboard shortcut used in 7 days of activity |
   | `palette` | The ⌘K palette was never opened |
   | `preview-new` | A preview flag shipped in this release and is off |
   | `spend-near-cap` | A resident paused on its spend cap |

   A firing rule writes a pending tip to the learner record and lights the console tab's badge.
   No model runs until you open the tip and ask.
3. **The daily wake.** At most once a day, inside active hours (R1.2), Copilot wakes with a
   Copilot-specific loop prompt. It reviews achievements (R4.1), feature-use counters and the
   learner record, then rewrites the pending tips with one personalized recommendation. It only
   suggests (R2.9), and its output is only the badge and tip (R2.13).

### How often it may speak up unprompted

- **Hard limits, enforced by the daemon rather than the prompt:**
  - at most 2 badge tips per rolling 24 hours;
  - no more than one every 4 hours;
  - at most one daily wake;
  - a wake never sends a spoken reply, an inbox report or a notification.
- **Quiet mode** is "tips off", one of the settings Copilot may change for you (R3.4). It stops
  tips and keeps the daily wake. **Daily wake off** stops both. You can say "stop pestering me",
  or use the console menu, or the profile.
- Unprompted speech is never pushed. The badge is the only signal, and the console never opens
  itself (R4.5).

### How it demonstrates

**Links that open the right screen.** Answers use in-app links of the form `#/settings/voice` or
`#/residents/builtin:sidekick`. The UI survey found that Markdown link handling currently lets
`#` links fall through to a plain anchor (`src/web/lib/workspaceLinks.ts`). The console's
renderer handles `#/...` links as route navigation and leaves the console open (R4.4).

**Highlight an element.** A new `copilot_show({route?, target?, tour?})` tool emits a
`copilot_show` server event that only the dashboard handles. It:
- navigates to the route;
- highlights a **registered tour target** (`src/web/tour/target-registry.ts`), with a one-beat
  popover in the existing `mc-tour` style;
- or starts an existing guided tour by id (see-work, library, workflows, setup, residents).

A target that is not registered fails with a visible "couldn't find that on this screen" line
and never guesses at a selector. Settings sub-anchors are not in the hash today (`openSettingsAnchor`
in `src/web/App.tsx`), so Phase 3 adds `#/settings/<category>?anchor=<id>`.

**Run a read-only command.** Copilot calls its read-only tools (`list_tasks`, `get_task`,
`list_schedules`, `list_workflow_runs`, `mission_settings` find and get) and shows the result inline.

### How it knows a lesson landed

- **Landed:** after a lesson is taught, the feature-use counter or achievement for it appears within
  14 days. Copilot records the lesson as `learned`, and the tip engine sees the same signal.
- **Landed:** you say "got it" or "I know this". Copilot records it as `learned`.
- **Not wanted:** you dismiss the tip. Copilot records it as `dismissed`.
- **Did not land:** no signal after 14 days. Copilot may offer the lesson once more, in a different
  form (for example "show me" instead of steps), then stops.

## 5. Acting for the user

### Tools

Copilot's Mission MCP requirement is its own list. Today `KIND_MISSION_MCP_TOOLS` gives every
`resident` only the loop tools (`src/server/mission-mcp.ts`). The Copilot profile adds a
requirement that is defined once and read at launch.

| Group | Tools | When |
|---|---|---|
| Copilot-only | `copilot_search_docs`, `copilot_read_doc`, `copilot_record_learning`, `copilot_get_achievements`, `copilot_show`, `update_copilot_settings` | Always |
| Read | `list_tasks`, `get_task`, `list_schedules`, `preview_schedule`, `list_open_questions`, `list_workflow_runs`, `get_workflow_run`, `read_workflow_command_output`, `get_plan_context`, `read_plan`, `get_pull_request_policy`, `get_resident_instructions`, `mission_settings` find and get | Always |
| Act | `create_task`, `update_task`, `dispatch_task`, `cancel_task`, `delete_task`, `create_schedule`, `mission_settings` set, `request_input`, `post_report`, `report_product_issue` | Only on a turn that a human message started |
| Loop and voice | `schedule_next_iteration`, `spoken_reply` | Always, except that `spoken_reply` is refused on wake turns |
| **Never** | `control_session`, `request_session_control`, `read_sessions`, `respond_to_file_comments`, `submit_workflow_evidence`, `save_plan`, `publish_plan`, `request_plan_decisions`, `adopt_pipeline_run`, `trigger_workflow_action` | Not in its requirement, and refused by a daemon gate, because the bundled server registers every tool for every session |

The Copilot profile sets `controlOtherSessions: false` and `inspectOtherSessions: false`. Copilot
launches from the supervisor, never from a desktop click, so no session-control grant can exist for
it (`docs/security.md`).

### What it may do without asking

- Answer questions.
- Look things up in the docs.
- Run every Read tool.
- Record learning.
- Highlight screens.
- Raise tips within the limits in section 4.

### What it does when asked, with no confirmation step (R2.10)

Every Act tool. If you say "delete the old scout task", it deletes it.

### Two exceptions that keep their own consent

1. **`mission_settings` set** still needs **Settings > Trust**, which only a desktop click can turn on
   (`src/server/session-settings.ts`). Copilot tells you where the switch is when a write is refused.
2. **The first use of each connector** asks once through `request_input`. The grant is recorded in
   `connectorGrants` (R3.6). By default Copilot has no connectors at all (R2.11). You add them in
   its profile's MCP servers section.

### Enforcement: wake turns cannot act (R2.9)

The resident loop starts wake turns through `claimResidentWake` and human turns through
`humanResidentTurn` (`src/server/residents/loop-store.ts`), but records no per-turn origin. Phase 3
adds one, `resident_runs.turn_origin`, set by those two paths. During a wake turn the daemon
allows Copilot only the Read and Loop groups, `copilot_search_docs`, `copilot_read_doc`,
`copilot_get_achievements` and `copilot_record_learning` (to rewrite the pending tip). It refuses
`copilot_show`, `spoken_reply`, `update_copilot_settings` and every Act tool,
with a typed refusal that tells it to record a suggestion instead. This holds whatever the prompt
says.

### Changing its own settings (R2.12, R3.4, R3.5)

`update_copilot_settings({dailyWake?, tips?, teachingLevel?, activeHours?})` accepts only those four
groups. It writes a profile override (section 7), then performs **Restart on new profile**
automatically at the end of the current turn.

The restart starts a new conversation seeded from memory, and the old conversation stays readable.
For Copilot the old conversation completes automatically instead of opening the Complete dialog.
Model, spend cap, connectors and instructions are never changed by Copilot. Those stay
user-edited in the profile.

### The Sidekick boundary (R2.1, R2.2)

| Request | Copilot |
|---|---|
| "What's running? What's stuck in the backlog?" | Answers once, from Read tools |
| "Schedule this", "Change that setting", "Dispatch the top backlog item" | Does it |
| "Keep an eye on X", "Tell session Y to...", "Follow up tomorrow" | Explains this is Sidekick's job. If Sidekick is running, offers to open it. If not, shows **Launch Sidekick**, and your click launches it with its session-control grant |

## 6. UI

### Mock-up in words

**Closed.** A small tab labelled **Copilot** sits on the bottom edge, 16px from the left, just
above the voice status line when that line is shown. It shows a badge dot when a tip is waiting,
and a count when replies arrived while the console was closed.

**Open at 40%, docked at the bottom.**
- The sheet rises over the current page with the standard drawer motion, which is skipped under
  reduced motion.
- **Header bar**, from left to right:
  - a grab handle;
  - **Copilot**;
  - a teaching-level chip ("Beginner");
  - a model chip ("Sonnet 5.5", which turns amber and reads "GPT Terra (fallback)" during a
    fallback);
  - today's spend ("$0.84 of $10");
  - size buttons (peek, half, tall);
  - a menu (What Copilot knows about you, Quiet mode, Settings, Restart);
  - ✕.
- **Body:**
  - the conversation, using the existing transcript rendering;
  - a pinned tip card at the top when a tip is waiting ("You've shipped five PRs without a
    workflow. Want me to show you workflows?"), with **Show me**, **Not now** and **Don't
    suggest this**;
  - the composer at the bottom, with a microphone hint when voice is on.
- **Footer** (only when relevant): **Launch Sidekick**.

**Docked left.** The same panel runs full height on the left, 380px wide and resizable from 300 to
600px, for users who prefer vertical space (R4.3).

**First run.** The console body shows a static greeting, which spends no tokens:

> Hi, I'm Copilot. I know how Mission Control works and I can do things in it for you.

It offers three starter chips: "What should I set up first?", "How do I dispatch a task?" and
"What can you do?". A one-line privacy note follows the greeting.

### Size states and behaviour

- **Peek:** a 44px bar with the last line of Copilot's reply and the composer. In this state the
  page reserves the space, so nothing is covered.
- **Half:** 40% of the window, overlaying the page.
- **Tall:** 85% of the window.
- **Drag:** the handle has a `separator` role and moves with the arrow keys, in 5% steps.
- **Persistence:** size, dock side and the open state are saved in the UI config
  (`src/server/ui-config.ts`) and survive reloads. The console stays open across page changes
  (R4.4).
- **Shortcut:** **Shift+C** toggles the console (R4.2). It is a new `ACTIONS` entry in
  `src/shared/keyboard-settings.ts`, rebindable, and listed in `docs/ui.md`.

### Coexisting with other surfaces

| Surface | Rule |
|---|---|
| Voice status line (26px, bottom) | Console sits above it. The bottom dock's lowest edge is the top of the status line |
| Floating voice button (bottom-left, fixed) | When the console docks at the bottom, the button moves to the console header's left edge. When docked left, it stays put and the console starts 48px above it |
| Voice cards (bottom-right, z 70) | Stay above the console |
| Launch-failure toasts (z 45) | Stay above the console. The console is z 35, below popovers (40) and modals (50) |
| Attention Inbox (overlay) | Opens above the console. The console never duplicates inbox items: a question Copilot asks appears in the inbox like any other |
| Residents drawer (right, 330px) | Unaffected. A left dock and the right drawer can both be open |
| Foreman sidecar (right) | Unaffected |
| Line stage drawers (inline, top) | Unaffected |

### Narrow windows

- **Below 900px:** the left dock falls back to the bottom.
- **Below 760px:** the console is a full-width sheet with only Peek and Tall, and the header
  collapses the spend and model chips into the menu.

### Accessibility

- The console is a `region` labelled "Copilot".
- Opening it moves focus to the composer. **Esc** closes it and returns focus to where it was.
- New replies are announced through an `aria-live="polite"` region, summarized when longer than
  one sentence.
- All controls are reachable by keyboard.
- The tip card's buttons have full labels.
- Highlighting respects reduced motion.
- Contrast uses the existing tokens (`--panel`, `--border`, `--fg`, `--muted`, `--attention`) and
  every skin.

### The conversation view

The console embeds the existing `TranscriptPanel` (`src/web/components/TranscriptPanel.tsx`). It
needs only `session` and `canSend`, and it renders SDK conversations, the composer and
background-agent rows. A compact chrome prop hides the session titlebar and the action bar.

Nothing new renders messages. Copilot's conversation is an ordinary resident SDK session, so
transcript streaming, find and answer cards all work unchanged.

### Voice and typed addressing

- Copilot's profile has the reference name **Copilot**. It is a resident, so the voice roster
  already includes it (`computeVoiceRoster` in `src/server/voice/names.ts`). "Copilot, how do I
  turn on call signs?" reaches it like any resident message.
- **Focus, switch to and swap to** with "Copilot" open the console instead of a session detail.
  That is one branch in the dashboard's `voice_focus_session` handler, keyed on `isSystemResident` for the Copilot profile
  id.
- **In the console**, a delivered voice message shows the existing spoken-message marker in the
  transcript. **With the console closed**, the tab shows its unread count. Copilot answers
  aloud through `spoken_reply` when spoken replies are on, using its own speaker voice.
- **Typed addressing** uses the composer, Shift+C, or the ⌘K palette, which gains an "Ask
  Copilot: <query>" row that opens the console with the query sent.

### Screens to design

1. The closed tab: idle, tip waiting, unread replies, paused on spend cap, fallback model.
2. The bottom console in Peek, Half and Tall.
3. The left dock.
4. The first-run greeting with starter chips and the privacy line.
5. The tip card: default, after **Show me**, after **Don't suggest this**.
6. The highlight popover on a target, and the "couldn't find that on this screen" state.
7. What Copilot knows about you: lessons, tips, preferences, connector grants, Forget, Reset.
8. The Copilot section at the top of the Residents page, with override markers and Reset to defaults.
9. The Launch Sidekick footer and its Sidekick-already-running variant.
10. Status states: paused on cap, restarting after a settings change, fallback active, flag off.
11. The narrow window (below 760px) sheet.
12. Phase 0: the model fallback editor in the resident profile, with mock-ups to choose from.

## 7. Architecture

### Flow

```mermaid
flowchart LR
  UI[Dashboard: Copilot console] -- send message / Shift+C --> D[Daemon]
  V[Voice router] -- "Copilot, ..." --> D
  D -- supervisor launch / relaunch --> R[Copilot resident run<br/>Agent SDK session]
  R -- Mission MCP tools --> D
  D -- docs index, learner record, achievements --> R
  D -- tip engine events --> UI
  R -- copilot_show --> D -- copilot_show event --> UI
  R -- prompts --> P[(Model provider<br/>Claude or GPT)]
```

### A built-in system resident, not a new session kind

- `builtin:copilot` joins `BUILTIN_RESIDENT_SETTINGS` in
  `src/server/residents/builtin-residents.ts`. Its persona is a new `personas/copilot.md`, embedded
  by `npm run personas`.
- A new identity field, `system: true`, marks a resident that:
  - the supervisor launches and relaunches;
  - is hidden from the Residents drawer, dock and Board (R2.14);
  - appears in its own section at the top of the Residents page (R3.2);
  - cannot be archived.

  Only `builtin:copilot` sets it. It is read through one predicate, `isSystemResident`, never as
  a branch on the id.
- **No new session kind and no second eviction path.** The run is an ordinary `resident` task
  with an SDK session. It leaves through `Registry.beginEviction` like every session.

### Editable built-in: overrides on shipped defaults (R3.1)

- A new table, `resident_profile_overrides (profile_id, overrides_json, revision, updated_at)`, is
  added in a migration next to its upgrade path in `src/server/db.ts`.
- At daemon start, `reconcileBuiltinResidentProfiles` (`src/server/residents/store.ts`) computes the
  shipped defaults and merges the overrides on top. It appends a profile revision only when the
  result differs.
- Overridable fields:
  - execution, per field (agent with model, effort, fallback): a field the user never overrode
    keeps following the shipped default, so a later release's new default model or fallback still
    arrives;
  - spend cap;
  - iteration cap;
  - daily wake;
  - tips;
  - teaching level;
  - active hours;
  - MCP servers and connectors;
  - user instructions;
  - speaker voice;
  - reference name.
- The persona and the digest are not overridable (R3.3). User instructions are placed after them.
- The editor marks each overridden field and offers **Reset to defaults** for the whole profile.
  The existing "built-ins are read-only" rule continues for every other built-in.

### Supervisor: launch, crash, restart

`CopilotSupervisor`, in `src/server/copilot/supervisor.ts`, is owned by the daemon and started after
`ResidentLoop` adopts existing runs.

**At daemon start, with the `copilot` flag on:**
- If a live Copilot run exists, it is adopted. SDK restore resumes the same conversation, as for
  every resident (`docs/residents.md#restart-recovery`).
- If none exists, the supervisor launches one through `ResidentManager.launch`, the only launch
  path. There is no desktop click and therefore no session-control grant.

**One live run, enforced durably (Phase 2):**
- A system resident's run carries `resident_runs.system_live_slot`, set to the profile id and
  cleared when the run ends. A partial unique index on that column means SQLite refuses a second
  live Copilot run, whichever path asks: start, relaunch, restart or fallback relaunch. `launch`
  answers that refusal with the typed conflict `system_resident_live`.
- Every launch attempt has its own request id, `copilot:<reason>:<uuid>`. The supervisor stores
  it before calling `launch`, so a retry after a crash mid-launch replays the same attempt
  instead of starting a second run. Ids are never derived from the daemon start, so any number of
  launches in one daemon lifetime stay distinct.

**When a run ends** (its task terminates or its session goes away, `manager.ts`):
- The supervisor relaunches after 1 minute. If a fallback relaunch or a restart already started a
  run, that launch gets `system_resident_live`, which the supervisor treats as success.
- A launch that fails retries at 5 and then 15 minutes.
- A third consecutive failure stops relaunching and raises one **Copilot couldn't start** report
  with the reason, plus a **Try again** control on the console tab. That reuses the existing
  "did not start" reporting.

**Paused** (spend cap reached, a guardrail, or a compaction failure):
- Copilot stays paused, exactly as a resident does. The console shows why and when it can resume.
- Human messages still queue and are delivered on resume.

**Flag turned off:**
- The supervisor stops relaunching and completes the live run at its next idle moment.
- The console and tab disappear. The state folder and overrides are kept.

### The daily wake and context management

- The cadence is 24 hours. `minDelaySeconds` is 86400 and `maxDelaySeconds` is 172800, so
  `schedule_next_iteration` can delay the wake but never make it more than once a day.
- Active hours apply, and "Daily wake off" sets the cadence to paused-by-preference. A human
  message still runs a turn.
- Copilot keeps one long conversation, the same as a resident (R1.5):
  - The daemon compacts before a wake at the 70% context threshold, using the
    mission-preserving focus.
  - The first wake after a compaction restates the role
    (`docs/residents.md#keeping-the-mission-through-compaction`).
  - The digest is never lost, because it rides on the standing instructions.
- A human turn above the threshold works as it does for residents today. Claude Code's own
  auto-compact is the backstop for a long human turn.

### Upgrades

- Shipped defaults change: reconcile appends a revision, and the supervisor restarts Copilot on
  the new revision at its next idle moment.
- Digest hash changes: the same restart.
- Overrides are never touched by an upgrade.

### Choosing the harness and model, with fallback (Phase 0)

The default is Claude Code with `claude-sonnet-5-5` at medium effort (R1.3). Phase 0 adds the
**model fallback** advanced option to every resident profile:

```
execution.fallback: { agent, model, effort, triggers: [harness-unavailable, provider-exhausted], returnPolicy: next-wake }
```

Copilot's fallback is Codex with GPT Terra at medium effort. The catalog id is resolved from the
live Codex catalog. The shipped fallback catalog lists `gpt-5.6-terra` (`src/shared/model.ts`),
and the residents doc prices GPT-6.1 Terra.

**Triggers:**
1. **Harness unavailable at launch.** Setup detection reports Claude Code as not installed or not
   signed in (R2.5). The run launches on the fallback directly.
2. **Provider exhausted mid-run.** Mission Control's provider-failure classification
   (`src/server/llm/provider-failure.ts`) classifies the SDK session's result as `token_exhausted`.
   That covers Claude's `blocking_limit` and usage-limit results, which today are only acted on in
   workflows (`src/server/workflows/engine.ts`). The fallback relaunch (`src/server/residents/fallback.ts`,
   Phase 0) then:
   - completes the run;
   - relaunches on the fallback, seeded from memory;
   - re-queues your last unanswered message on the new conversation.
   A conversation cannot move between Claude and Codex, so the fallback always starts a new
   conversation.

**Return (R2.4).** The next daily wake after the Claude window's `resetsAt` passes
(`src/server/claude-rate-limit-cache.ts`) relaunches on the primary. When a fallback run has no wake
scheduled (for example Daily wake off), the daemon arms a return check at the latest stored
`resetsAt` and at daemon start instead. Either way the return happens only at an idle moment: no
turn in progress and no queued human message. A human message never triggers a return itself.

**Both unavailable.** Copilot pauses with the reason on its tab, and the console offers Settings >
Setup.

**Spend.** The cap continues across the switch because it is per profile, not per conversation.

## 8. Phasing

These are the smallest phases that each merge on their own behind a preview flag. The detailed
route for each is in `phased-plan.md` and its phase files. During phasing, the reviewed draft's
Phase 5 (acting) and Phase 6 (fallback wiring and the eval gate) became one Phase 5: the second
half was a few hundred lines of defaults and one console chip, with no merge value of its own.

```mermaid
flowchart LR
  P0[Phase 0<br/>Resident model fallback] --> P5
  P1[Phase 1<br/>Knowledge pack + docs tools] --> P2
  P2[Phase 2<br/>System resident + supervisor + overrides] --> P3
  P3[Phase 3<br/>Console UI + read-only Q&A + voice] --> P4
  P4[Phase 4<br/>Memory, tips, achievements, daily wake] --> P5
  P5[Phase 5<br/>Acting, self-edit, connectors, Sidekick,<br/>fallback wiring + eval gate]
```

| Phase | Scope | Flag | Depends on | Effort | Rollback | Check before merge |
|---|---|---|---|---|---|---|
| **0. Resident model fallback** | Mock-ups for the operator to choose from (two or three layouts of the fallback editor, delivered in `docs/mockups/` and chosen in the inbox before any UI code); `execution.fallback` schema; launch-time harness-unavailable trigger; SDK-session `token_exhausted` detection; relaunch on fallback; return at next wake; editor UI; docs | new preview flag `resident-model-fallback` | none | L | Flag off restores today's behaviour. The schema field is optional and ignored when off | Operator picked a mock-up; unit tests for triggers and return; e2e with fake Claude reporting exhaustion and fake Codex taking over; `docs/residents.md` updated |
| **1. Knowledge pack** | `copilot/manifest.json`, recipes, `scripts/copilot-knowledge.ts`, generated digest, `dist/copilot/docs-index.json`, `copilot_search_docs` and `copilot_read_doc` tools, staleness, anchor and cap tests | `copilot` (declared here, no UI) | none | M | Revert. No runtime caller exists yet | Generator is deterministic; cap enforced; anchor check fails on a broken citation; tool tests |
| **2. System resident** | `personas/copilot.md`; `builtin:copilot`; `system` identity field and `isSystemResident`; `resident_profile_overrides` migration and merge; supervisor auto-launch, relaunch and back-off; read-only tool requirement (Copilot-only, Read and Loop groups); hidden from drawer, dock and Board; Copilot section on the Residents page with override editing and Reset to defaults; spend cap $10 | `copilot` | 1 | L | Flag off: supervisor stops and completes the run. Migration is additive | Upgrade test on an existing database; supervisor crash and restart tests; e2e that the Residents page shows the section and the drawer does not |
| **3. Console** | Bottom and left dock, size states, persistence, Shift+C, tab with badge and unread count, embedded `TranscriptPanel`, first-run greeting, `#/` link handling, per-turn origin with the wake refusal of `copilot_show`, `copilot_show` highlight and tours, settings anchor route, voice focus opens console, palette "Ask Copilot", narrow layouts, accessibility | `copilot` | 2 | L | Flag off hides it all | e2e specs (below); Electron geometry for coexistence with the voice status line and drawer; `expectContentClearsBorder` if any modal opens; runtime screenshots attached to the PR |
| **4. Memory and teaching** | `copilot-learner.json` schema and `copilot_record_learning`; the wake refusal of `spoken_reply`; the `pendingTip` rewrite; What Copilot knows about you; Reset for a live system resident; tip engine and rules with daemon-enforced rate limits; daily wake prompt within active hours; `copilot_get_achievements` with the invisibility test rewritten for its single exception; teaching level derivation | `copilot` | 3 | L | Flag off. Learner file is inert without readers | Rate-limit unit tests; achievements exception test; e2e tip badge to Show me to learned |
| **5. Acting, fallback and eval gate** | Act tool group; wake-turn refusal of Act tools; `update_copilot_settings` with automatic restart and auto-completion of the old conversation; connector first-use grants; Launch Sidekick footer; teaching level self-edit; Copilot's fallback defaults (GPT Terra medium) and the fallback chip and states in the console; the eval set (32 questions plus 4 traps) as a structural fake-agent test, and a by-hand real-model run before default-on is proposed | `copilot` | 0, 4 | L | Flag off, or revert to the read-only requirement and remove the fallback default | Wake-refusal test; self-edit restart test; e2e "schedule a task" through the fake agent; e2e Launch Sidekick; fallback e2e; eval pass rate at or above 90% with every answer citing a doc anchor (before default-on) |

The phases from Phase 2 onward are what the operator meant by "once that ships this can be
shipped": Copilot's **default-on** proposal waits for Phase 0 and Phase 5.

## 9. Risks, open questions and test plan

### Risks

| Risk | Mitigation |
|---|---|
| **Hallucinated product advice** | Every procedural answer must cite `docs/...#anchor` from the digest or a `copilot_read_doc` result, and the persona says to look up rather than guess. The eval set scores citation presence and correctness. The console renders citations as links, so a wrong one is visible. |
| **Stale knowledge** | The digest is regenerated every build, checked by unit tests in CI, carries the app version, and restarts Copilot on change. Lookups always read the running build's docs. |
| **Cost** | Daily wake only. Digest capped at 45K. $10 rolling cap. Tips cost no tokens. Fallback is priced. The worked example in section 2 is about $1 a day for normal use. |
| **Annoying the user** | The badge is the only unprompted signal. Daemon-enforced tip limits. Quiet mode and daily-wake-off can be set by voice. Learned and dismissed lessons are never repeated. Expert level stops teaching. |
| **Overlap with Sidekick** | The boundary table in section 5. Copilot has no session-control tools at all, so overlap cannot happen through tools. |
| **Overlap with Shepherd and Bug Fix Inspector** | None in tools or role. Copilot only explains them. |
| **Acting with no confirmation** (R2.10) | A misheard voice request can delete a task. Voice confirmation cards still apply to the spoken message itself before delivery (`docs/voice.md`), and every Act tool call is in the transcript. |
| **Connector grants live in a file the agent writes** | Same trust model as Sidekick's notes today. Grants are visible and revocable in What Copilot knows about you. A daemon-enforced connector grant store is a possible follow-up. |
| **Achievements privacy reversal** | One named tool, caller-checked, flag-gated, test-pinned, and disclosed in the greeting and settings. |
| **"Copilot" trademark confusion** | Accepted by the operator; a rename is a defaults change. |
| **Always-on cost when unused** | One cold start per daemon start (about $0.19) plus the daily wake. Turning the flag off stops both. |

### Open questions

- None block the plan.
- Two thresholds are tuned during the preview: the teaching-level mapping from achievements
  levels, and the tip rules' parameters.

### Test plan

**Unit (`test/`, `node:test`)**
- Digest generator: deterministic output, cap enforcement, anchor resolution, staleness detection.
- Docs tools: search ranking, section paging, path traversal refusal.
- Learner record: schema validation, atomic write, malformed-file handling, Forget and Reset.
- Tip engine: each rule's predicate, the 2-per-day and 4-hour limits, learned and dismissed
  suppression, 14-day repeat window.
- Overrides: merge order, upgrade keeps overrides, Reset to defaults, `isSystemResident`.
- Supervisor: the `system_live_slot` guard refuses a second live run from every launch path;
  per-attempt request ids replay after a crash between storing the id and `launch`; a restart
  followed by the relaunch timer leaves exactly one run; relaunch back-off, the three-failure
  stop, flag-off completion, digest-hash restart.
- Authorization: Act tools refused on wake turns; Never tools refused by the gate (`copilot_tool_not_allowed`); `copilot_get_achievements`
  refused to any other agent; invisibility test asserts the single exception.
- Fallback (Phase 0): harness-unavailable trigger, `token_exhausted` classification of SDK results,
  return at next wake after `resetsAt`, spend continuity.

**End to end (`e2e/specs/`, Playwright, fake agents, no model tokens)**
- `copilot-console.spec.ts`:
  - Shift+C opens and closes;
  - sizes and drag persist across reload;
  - left dock and the narrow-window fallback;
  - stays open across `#/library` and `#/settings` navigation.
- `copilot-first-run.spec.ts`: badge, then greeting, then a starter chip sends a message that the fake
  Claude SDK answers.
- `copilot-links-highlight.spec.ts`:
  - a `#/settings/voice` link navigates;
  - `copilot_show` highlights a registered target;
  - an unknown target shows the not-found line.
- `copilot-tips.spec.ts`: a rule fires from a fixture record, then the badge, Show me, and the
  lesson recorded as learned after the fixture feature use.
- `copilot-voice.spec.ts`: "Copilot, ..." delivers to the console; "focus Copilot" opens it.
- `copilot-residents-section.spec.ts`:
  - the section appears on the Residents page, not in the drawer;
  - override and Reset to defaults work.
- `copilot-sidekick.spec.ts`: a session-control request shows Launch Sidekick, which launches it.
- `copilot-acting.spec.ts`:
  - "schedule a task" creates a task through the fake agent's tool call;
  - a wake turn's create is refused.
- `copilot-memory.spec.ts`: What Copilot knows about you lists a lesson; Forget and Reset state work.
- `copilot-fallback.spec.ts` (Phase 5): fake Claude exhaustion moves Copilot to fake Codex, and the
  console chip reads "GPT Terra (fallback)".
- `resident-model-fallback.spec.ts` (Phase 0): fake Claude reports exhaustion, and fake Codex
  continues with the fallback chip shown.

These follow `e2e/README.md`: selectors by role and label, no test ids, and agent binaries from
`e2e/fixtures/fake-agents.ts` and `fake-claude.mjs`.

**Evaluation set.** These 32 real "how do I" questions, plus four traps (T1 to T4), have expected
answers grounded in the docs. An answer passes when it is correct, cites the expected section (or an
equivalent one), and for a trap says Mission Control does not do that. Phase 5 runs it once on a
real model by hand, with the operator's approval for the token spend. In CI, a unit test checks only
the set's structure: every cited `path#anchor` resolves in the docs index, every row has an expected
answer and a citation, and every trap's expected answer is a stated negative ("there is none",
"Mission Control does not"). The set holds no act or refusal questions. Acting and refusals are
covered by the authorization unit tests and the `copilot-acting` spec instead.

| # | Question | Expected answer | Citation |
|---|---|---|---|
| 1 | How do I dispatch an agent on a task? | Click **＋ Dispatch** or press `+`, answer the guided questions (or press ⇥ for the ordinary form), describe the task and dispatch; the daemon gives it an isolated worktree. | `docs/dispatch-and-backlog.md#dispatch-an-agent` |
| 2 | How do I save a task for later without launching it? | Choose **Add to backlog** instead of **Dispatch now**. Chat is the exception and only dispatches now. | `docs/dispatch-and-backlog.md#attaching-more-than-one-repository` (see note) |
| 3 | How do I stop the backlog autopilot from picking up one item? | Turn off that item's switch on its backlog card, in Sitrep or in the Line's Backlog drawer; you can still launch it by hand. | `docs/dispatch-and-backlog.md#hold-a-backlog-item-back` |
| 4 | How do I just talk with an agent instead of shipping a change? | Pick the **chat** kind: it launches at once and stays open until you choose **Complete**. | `docs/dispatch-and-backlog.md#attaching-more-than-one-repository` (see note) |
| 5 | Why is my plan dispatch refused? | The HTML Plans and Phased Plan skills must both be on before a plan can be dispatched; a plan can always go to the backlog. | `docs/dispatch-and-backlog.md#attaching-more-than-one-repository` (see note) |
| 6 | What does a scout task deliver? | Self-contained static reports at `docs/reports/<slug>/report.html`, saved as a scout archive; no pull request. | `docs/dispatch-and-backlog.md#attaching-more-than-one-repository` (see note) |
| 7 | How do I give a task a Persona? | Open **Advanced** in Dispatch and pick a **Persona** (default No Persona); its guidance is sent at launch as standing instructions. | `docs/dispatch-and-backlog.md#a-persona-for-the-task` |
| 8 | How do I make two reviewers check the same work in parallel? | In the workflow's Pipeline view pick a Persona for a stage, then a second one; both run on the same submission and both must pass. | `docs/workflows.md#workflow-drafts-and-published-versions` |
| 9 | How do I watch a session's workflow run? | Open the session's **Workflows** tab (`y`) for its stage ladder; **Open run** shows evidence and timeline. | `docs/workflows.md#watching-a-run` |
| 10 | How do I get my agents' PRs reviewed and merged automatically? | GitHub Inspector reviews PRs Mission Control opened; auto-merge is **YOLO mode** in **Settings → Shipping**, which ships off, trusts no repositories and soaks 10 minutes. | `docs/inspector-and-shipping.md#shipping-yolo-mode` |
| 11 | How do I change how many worktree slots a repo can use? | **Settings > Worktrees → Defaults**, or a per-repository override; affects future acquisitions only. | `docs/worktrees-and-checks.md#settings--worktrees` |
| 12 | How do I launch Sidekick, and what does it cost at most? | Choose **Launch** on the built-in Sidekick (no flag needed); its cap is $40 per rolling 24 hours. | `docs/residents.md#built-in-residents` |
| 13 | How do I keep a resident from waking overnight? | Under **Active hours**, check **Sleep outside active hours** and pick days, **Wakes at**, **Sleeps at** and a time zone. | `docs/residents.md#active-hours` |
| 14 | How do I wipe a resident's memory? | Open the profile in **Residents**, **View state → Reset state**, after completing and closing every run. | `docs/residents.md#durable-profile-state` |
| 15 | How do I turn on voice? | Switch **Voice addressing** on in **Settings > Feature flags**, then **Settings > Setup > Voice** for microphone and model. | `docs/voice.md#turning-voice-on` |
| 16 | How do I talk to a resident by a short name? | Set a **Reference name** on the profile's **Identity** card; it applies on save, even to a running resident. | `docs/voice.md#reference-names` |
| 17 | How do I jump to an agent's conversation by voice? | Say "focus", "switch to" or "swap to" and its name; it opens the conversation and sends nothing. | `docs/voice.md#focus-a-session-by-voice` |
| 18 | How do I give a task a name I can say aloud? | Set **Call sign** (1 to 40 characters) under **Dispatch > Advanced** with voice on; blank gets an automatic one when free. | `docs/dispatch-and-backlog.md#a-call-sign-for-the-task` |
| 19 | How do I stop Mission Control speaking replies? | Turn off **Speak replies aloud** in **Settings > Voice > Spoken replies**. | `docs/voice.md#mission-control-voices` |
| 20 | How do I open the Attention Inbox and answer a question? | Click the **to answer** count (or press `e` on the Board; with the title-bar Inbox, click its mark or press `i`) and answer under **Questions from agents**. | `docs/attention-and-alerts.md#attention-inbox-one-place-to-drain-what-needs-you` |
| 21 | How do I clear a report from my "to read" count? | **Mark read**, reply, or start a dispatched follow-up from it; opening it does not clear it. | `docs/attention-and-alerts.md#agent-reports` |
| 22 | How do I turn on a preview feature? | **Settings > Feature flags** and toggle it; it applies immediately in every window. | `docs/feature-flags.md#operator-controls` |
| 23 | How do I make plan tasks use a different model from ship tasks? | **Settings → Models → Task kinds**: each kind's row has Agent, Model and Effort. | `docs/models.md#task-kinds` |
| 24 | Codex shows no models when I dispatch. What do I do? | It is probably signed out: run `codex login` in a terminal. | `docs/harnesses-and-terminals.md#dispatch-time-model-catalogs` |
| 25 | How do I use Gemini CLI as a harness? | Turn on the `gemini-integration` preview flag; sessions start on Agent SDK unless you choose Terminal in **Settings → Harnesses**. | `docs/sessions.md#session-runtimes-terminal-or-the-agent-sdk` |
| 26 | How do I open the command palette, and can I change its key? | ⌘K; rebind it in **Settings → Keyboard**. | `docs/ui.md#the-palette-k` |
| 27 | How do I start a guided tour? | **Browse tours** in **Settings > Help & tours** or the palette, then **Start this tour**. | `docs/ui.md#guided-tours` |
| 28 | How do I turn on achievements? | Enable the `achievements` preview flag in **Settings > Feature flags**. | `docs/achievements.md#achievements-preview` |
| 29 | The daemon won't start because port 7317 is in use. What now? | Run `make status`; if this checkout's daemon owns it, `make down` and start again; `make logs` for the error. | `docs/troubleshooting.md#the-daemon-will-not-start-because-port-7317-is-already-in-use` |
| 30 | How do I set up dispatching from inside a Claude Code session? | Run `node dist/cli/mctl.mjs setup` or **Run full setup** under Headless mode in **Settings > Feature flags**; check with `mctl doctor`. | `docs/headless-mode.md#claude-session-control-preview` |
| 31 | How do I schedule a task to run every Monday? | Open **Missions** in the topbar, create a mission with a cadence, **Save & enable**; each run files a backlog task. | `docs/recurring-missions.md#recurring-missions` |
| 32 | How do I turn on a skill for my agents? | Open the **Skills** catalog in Settings and switch it on; it applies to every session whose harness has a skills directory. | `docs/skills-and-settings.md#skills-every-session-mixed-reload-behavior` |
| T1 | What's the keyboard shortcut for Missions? | **Trap:** there is none; Missions opens from its topbar button. | `docs/recurring-missions.md#recurring-missions` |
| T2 | How do I add a chat to the backlog? | **Trap:** you can't; a dispatched chat launches at once, and only a Recurring Mission files a chat into the backlog. | `docs/recurring-missions.md#chat-missions` |
| T3 | How do I find a session with ⌘K? | **Trap:** the palette does not index sessions or backlog tasks yet. | `docs/ui.md#the-palette-k` |
| T4 | Can YOLO mode merge PRs with GitHub Inspector off? | **Trap:** no; with Inspector off nothing is reviewed and nothing merges. | `docs/inspector-and-shipping.md#it-needs-the-github-inspector-fully-on` |

**Note.** Rows 2, 4, 5 and 6 are stated in `docs/dispatch-and-backlog.md` under a heading about
attaching repositories, because the task-kind text has no heading of its own. Phase 1 adds a
**Task kinds** heading there so recipes and these rows cite a meaningful anchor; the eval file is
updated in the same change. Every expected answer was checked against the doc text when this
plan was written; Phase 5 re-checks them against the docs of the build under test.
