# Workflows V2

December 29, 2026. You approved the first version of this plan. This version adds what you chose in that review (section 20, rows 30 to 32), splits the build into twelve phases ([phased-plan.md](phased-plan.md)), and corrects what a closer look at the code showed. Section 18 sums up what changed. Nothing is built yet. Code facts were read on `main` at `364b37d84` and checked again at `3b7c28885`.

Workflows V2 is a second, much smaller workflow engine that runs beside the current one (V1). The session hands in its work and evidence, judges review them, and their findings go back as one message. That repeats until the judges pass the work, and then the session opens the pull request. If the rounds run out first, one inbox card asks you what to do. Evidence, judges, Commands, Personas, stages and repair limits all stay. What goes is the checking between stages, which is what stops runs today.

Two promises shape everything below:

- **Judges decide.** No code rules on whether the work or its evidence is good enough.
- **A run never waits on nothing.** Something is running, a timer is set, or a card is open in your inbox. Section 5 names the four exceptions.

| You asked for | Section |
|---|---|
| A loop that runs by itself, repairs itself and rarely needs you | 2 to 6 |
| No more stops over git references, a merge of `main`, or files that weren't pushed | 3.3 |
| Judges, not code, decide whether the evidence is enough | 3.2, 3.5 |
| Evidence, judges, Commands, Personas and today's settings stay | 3, 7 |
| Repair limits, and judges that switch themselves off | 3.7 |
| Workflows you can export, share and import as JSON | 8 |
| The builder and screens stay mostly the same | 9 |
| Both engines side by side, then move everyone over and delete V1 | 10 to 15 |

## 1. Why V1 stops, and what changes

The scout report "Why Mission Control workflow runs stop" covers December 8 to 29, 2026. In that time 343 of 494 runs stopped at least once, 810 stops in all. An agent cleared 258 of those stops and a person cleared 170.

| What stopped V1 | Stops | In V2 |
|---|---:|---|
| Local Inspector couldn't finish | 213 | One model call, like any judge. If it can't run, it is skipped with a note |
| Pull request draft missing, or not matching the evidence | 173 | No draft check |
| Published pull request couldn't be matched to the reviewed files | 109 | Only checks that the pull request exists |
| Repair rounds used up | 89 | One inbox card with three choices |
| Evidence file changed, or a requirement couldn't be mapped to evidence | 63 | Files are copied when attached, and nothing is mapped |
| Taking the review copy failed | 56 | Tries again, then falls back to the last commit |
| Session ended | 56 | The run moves to the task's next session, or closes with the task |
| Command timed out | 29 | Goes back to the session as a failed check |
| AI provider at its limit | 10 | Switches provider, retries for an hour, then skips that judge |
| Pull request closed or merged before the last check | 10 | The run finishes |
| Instruction not delivered | 2 | Sent again |

Sorted by cause, 510 stops (63%) come from checks V2 doesn't have, counting 138 of Local Inspector's and 17 of the failed copies. V2 gets past another 211 (26%) by itself. The other 89 (11%, in 31 runs) are used-up rounds, where you asked to be asked. This is my reading of each cause, not a test. Phases 3 to 5 turn the causes into replay tests (section 14).

V1 also keeps sessions busy with paperwork. Of the 3,190 messages it typed into sessions in those weeks, 1,560 carried judges' findings and 1,097 were about evidence mapping, draft checks and failed copies.

## 2. Rules the design follows

1. **Judges decide.** Code never checks whether evidence is complete, recent or matched to a requirement. Judges are told that nothing else has checked it, and to say exactly what is missing.
2. **Copy once, never compare.** Work and evidence are copied when they are handed in. No later step checks that a commit, branch, file or pull request still equals an earlier one.
3. **Every failure has a next step.** Try again, skip with a note, send it back to the session, or open one of the five cards in section 4.
4. **Every wait ends.** Section 5 lists each wait and what ends it.
5. **Short, closed lists.** V2 has six states, five cards and six kinds of message. A test holds each list, so adding to one is a deliberate change.

## 3. How a run works

```mermaid
flowchart TB
  subgraph V1["V1: every check can stop the run"]
    direction LR
    a1[Session goes quiet] --> a2[Foreman decides the work is complete] --> a3[Evidence mapped to requirements] --> a4[Pull request draft checked] --> a5[Commands and judges] --> a6[Pull request matched to reviewed files] --> a7[Final gate]
  end
  subgraph V2["V2: one loop"]
    direction LR
    b1[Session submits work and evidence] --> b2[Copy taken] --> b3[Commands and judges] --> b4[Session opens the pull request] --> b5[Finished]
    b3 -->|findings, one message| b1
  end
```

A **run** is one review of one task, from the first submission to the pull request. Before that, the workflow is only bound to the session, as in V1. A **round** is one pass through the workflow's stages. A task has one run at a time, even when it changes several repositories. A run keeps the workflow version it started with.

### 3.1 States

| State | What is happening | What ends it |
|---|---|---|
| Working | The session is fixing what the last round found | It submits, it goes quiet, or you press **Submit now** |
| Judging | Commands and judges are running | Everything due has a result |
| Step | The session is doing something the workflow asked for, such as opening the pull request | The step is done, or its reminders are used up |
| Asking | The run is waiting for your answer to a card (section 4) | You answer, or the reason goes away |
| Finished | Passed, Passed with notes, Accepted by you, or Not reviewed | Nothing. **Review again** starts a new run |
| Stopped | You stopped it, its task ended, or it had no session for 24 hours | Nothing. **Review again** starts a new run |

```mermaid
stateDiagram-v2
  [*] --> Judging: first submission
  Working --> Judging: submitted
  Judging --> Working: findings sent
  Judging --> Step: stage asks the session to do something
  Step --> Judging: more stages follow
  Step --> Finished: pull request is open
  Judging --> Finished: no stages left
  Judging --> Asking: a card is needed
  Asking --> Working: more rounds
  Asking --> Judging: try again or skip
  Asking --> Step: accept or continue
  Asking --> Stopped: stop
```

V1 has 12 statuses and about 60 phases.

One pure function, `decide(facts)`, reads the stored facts and returns the next actions: start a Command, call a judge, send a message, open or close a card, finish. It runs on every event and on a five-second sweep, so a missed event costs seconds, not a stuck run. All state is in SQLite. After a restart, judge calls that were running are asked again, and a Command that was running is ended and started again. Neither counts as a failure, or uses up a round or one of the Command's allowed runs.

A round walks the workflow's graph, which stays exactly as V1 stores it:

1. Start every Command and judge that is due and has no result yet.
2. When a group finishes, a group with a failure fails. A skipped member doesn't fail it, and leaves a note.
3. While anything is running or waiting to retry, wait.
4. If the next stage is more judges, run them. If it is a step, send it to the session. If there is no next stage, finish.
5. If something failed, send every failure back in one message.

### 3.2 Starting a round

The session starts every round, the first one included, by calling a new tool, `submit_work`. If it goes quiet without calling it, Mission Control reminds it once per run, and after that submits for it. You can press **Submit now** whenever the session has the work. Before the first round, that button is in the Bind workflow dialog, where V1 has it.

A session counts as quiet when all of these hold:

- Its last turn ended normally.
- Nothing is open between you and it: no question, approval, dialog or snoozed card. V2's own cards don't count.
- It hasn't reported a blocker or a wait, isn't paused, and has no queued messages or running sub-agents. Those last two stop counting once the session itself has been idle for an hour, so a stuck sub-agent can't hold the run.
- It has been idle for 2 minutes, or for 10 minutes if the last message came from you. Pressing Stop on a turn counts as a message from you.
- For the first round only, there is something to review: changed files in any attached repository, committed or not, attached evidence, or a saved local plan. Until there is, the session is simply idle, as today.

What happens in the less common cases:

- **Submitted by Mission Control:** the summary is the session's last message.
- **Turn ended on a usage limit or an error:** that is not quiet. V2 tells the session to continue when the limit is expected to reset, or after 10 minutes for an error, then less and less often, up to every six hours. No round is used. If the conversation has become too long to go on, V2 waits, because that is already in your inbox.
- **Mission Control can't tell whether the session has stopped,** or can't tell a usage limit from a finished turn, which can happen with an agent in a terminal: only the session or you can submit. The session card and the run page say so.
- **The session doesn't have `submit_work`,** for example because it started before this feature: it gets the reminder, and then Mission Control submits.
- **Submitted while judges are running:** the evidence is added to the next round. The call doesn't start one. If findings are already waiting for the session, the tool returns them.
- **Manual start:** the first submission waits until you start the review. Later rounds start by themselves. This is for sessions you bind yourself. Tasks you dispatch always start automatically, as in V1.
- **Preview delivery,** or live delivery switched off in Settings: nothing is typed into the session. The run page shows the findings, or a step's instruction, for you to pass on. The first round starts as usual, without the reminder. Later ones start when the session or you submit.
- **Nothing changed since the last round:** the round runs anyway. New evidence or an explanation may be all a judge asked for.

`submit_work` takes a `summary` and an optional list of `evidence`. Each item is a file with a caption, or a command with its exit code, output and a caption.

- It never refuses because of evidence. The reply lists what was attached and what wasn't, with the reason, and the submission goes ahead.
- Files are copied at that moment. Changing or deleting one later has no effect.
- Attaching the same path or command again replaces the earlier item. Everything else stays for later rounds, marked with its round.
- V1's size limits stay: 48 images (5 MB each, 20 MB together) and 48 texts (64 KB each, 384 KB together). Longer text is shortened with a visible mark. If the total is too big, the oldest round's items go first and the judges are told.
- Files must be inside the task's checkouts, as in V1, but they no longer have to be ignored by Git. Files on the secrets deny list are not attached.

Every V2 session gets the same evidence instructions at launch: what each judge in its workflow looks for, how to attach files, screenshots and command output, and to call `submit_work` and end its turn when the work is ready. A session you bind a V2 workflow to later gets them with the first reminder. A workflow can also include a **Gather evidence** step, a new built-in Session Action, when it needs something special.

### 3.3 The copy

At the start of a round V2 takes one copy per repository: everything in the working tree except ignored files, committed or not. It doesn't touch the branch, the index or the files. Every judge's diff and files come from that copy, so merging `main`, rebasing, amending or editing during a round changes nothing they are given until the next one. Only Commands, and judges that open files themselves, see the checkout as it is at that moment. No review waits for work to be committed or pushed.

The diff is taken against the point where the branch left `main`, or the parent task's branch when tasks are stacked. If GitHub can't say which branch that is, V2 uses the last one it knew, with a note. The diff is worked out fresh each round and shown on the run page. Nothing is held up because it differs from an earlier one.

If a copy can't be taken, V2 tries for two minutes, then uses the last commit, then sends judges the summary and evidence with a note that the code couldn't be read. It never stops the run.

It reuses `captureWorktreeTree`, `mergeBaseWithSource` and, for stacked tasks, `resolveStackDiffBase`. Copies are kept under `refs/mission-control/workflows-v2/` and removed with your raw evidence retention.

### 3.4 Commands

Commands run in the session's own checkout, where dependencies and build caches already are. There is no extra worktree, install or cleanup. Because they share that checkout, the Commands of one run take turns.

| What happened | Result |
|---|---|
| Exit code 0 | Pass |
| Any other exit code | Fail, with the end of the output |
| Timed out | Fail, sent back to the session with its output so far |
| Killed, or couldn't start for another reason | Tried once more, then sent back as a failure |
| No command set for that slot | Skipped with a note, even if the slot is set to Block |
| Can't run at all: Commands are off, the repository isn't trusted, or the tool is missing | The slot's own setting: **Skip**, or **Block**, which opens a card |
| Its allowed runs are used up | The slot's own setting: Skip or Block |

- V1's limit on how often a Command runs in one run stays. The default is once for tests, lint, typecheck, build and documentation, so after a repair judges see the earlier result unless you raise it.
- In a task with several repositories, a Command runs once in each changed repository and fails if any of them fails.
- **CodeRabbit** only reviews commits, so it runs in a temporary checkout of the round's copy, with no install. If it gives no result, for any reason, it is skipped with a note. V1 stops there, and has no setting to change that.
- **Local Inspector** is a judge, not a Command, although the builder keeps it in the same list (section 3.5).

It reuses `runCheck`, `runSupervisedCheck` and V1's shared scheduler, so V1 and V2 together stay within your limit on Commands running at once.

### 3.5 Judges

Each judge is one model call. It gets, in this order:

1. The rules of the review and the reply format.
2. Its Persona's guidance, word for word, and any critical feedback you gave for this run.
3. The newest version of the request, with your later messages and inbox answers. Mission Control's own messages never change the request.
4. The session's summary and its recent messages.
5. The evidence: text, command output and images, each with its caption and round.
6. This round's Command results.
7. For each repository, every changed file by name, and the diff.
8. The current full text of changed documents and small files.
9. The repository's own instructions for agents.
10. What this judge found in earlier rounds.

Everything that comes from the repository or the session is marked as untrusted text, as in V1.

**Size.** A prompt is at most 500,000 characters, with V1's 240,000 for any one section. In December 97 of 451 runs had a larger diff than that. V2 fits as many whole files as it can, starting with files changed since the last round, and names the ones it left out.

**Verdict.** Pass or fail, a summary, and for a fail the changes it wants. Every finding sends the work back, as in V1. V1 sends a verdict back to the judge when its evidence references don't line up. V2 doesn't. A fail with no listed changes uses its summary, and only an unreadable reply is asked for again.

**When a provider fails.** A Claude usage limit switches to Codex at once, as today. Anything else is retried with growing gaps for up to an hour. Then that judge is skipped with a note. The hour is counted in tries, so a computer that sleeps doesn't use it up, and an outage is timed once, so later stages don't each wait another hour. If a model says the prompt is too long, it gets half as much, at most twice.

**Opening files.** A Persona with repository access can also read files in the session's checkout, if it runs on Claude. V1 allows it on Codex too, through a separate program that reads a sealed copy, and V2 leaves that out. On Codex and Gemini the judge reviews what is listed above and the run says so. No Persona on this machine has this access today.

**After a repair.** The setting **Judge passes** decides, as today. On: a judge that passed doesn't run again in that run. Off: every judge runs again after each repair. A judge that was skipped hasn't passed, so it is due again next round. A judge set to **Recheck after repairs** always runs again.

**Local Inspector** is one direct call with today's instructions, model and severity setting. Only the lines about a tool that V1 gives it change. It can send work back like any judge. If it can't run, is switched off in Settings, or has used its allowed runs (10 by default), it is skipped with a note, even if its slot is set to Block. It switches itself off at its limit, and when no round is left for its findings, so it never opens a card. It no longer splits very large changes or records which files it checked. So the GitHub Inspector, where it is on, reviews every V2 pull request itself. V1 can skip that review when a pull request holds exactly the files Local Inspector passed, which is how 20 of 363 pull requests here ended since December 8.

Judges run in the groups the workflow gives them. At most three model reviews run at once across V1 and V2, as today.

### 3.6 Findings

When a stage has all its results and something failed, the session gets one message. It has the round number, each judge or Command that failed and what it wants changed, what passed or was skipped, your critical feedback, and how to submit again.

The message waits until the session is idle. If Mission Control can't tell whether it arrived, it sends it again only when the session is still idle and no new turn began, with a line saying to ignore a repeat. If the message would be too long, each finding is shortened and the full text is available through `get_workflow_run`.

### 3.7 Limits

- **Judge limit** (default 5 repair rounds): when a judge objects again after its limit, it switches itself off for the run. Its open findings stay listed, and the run goes on. A workflow can still choose **Pause** instead, which opens a card.
- **Run limit** (default 15 repair rounds, up to 40): when the last allowed repair round still fails, a card opens, and no pull request is created while it waits for you.
- The first review isn't a repair, so a limit of 20 allows 21 rounds, as in V1.
- The judge limit is checked first. If only switched-off judges objected, the run goes on.
- **When you accept the work,** no judge or Command runs again in that run. Judges that haven't seen the work yet are skipped, and the run goes straight to the pull request, or to any other step the workflow still has. The card names those judges before you choose. The run page and the pull request list them, next to what was still open.

### 3.8 Steps and the pull request

A step is a Session Action, the same as today. V2 sends its text to the session and watches for its end.

| The step ends when | If that doesn't happen |
|---|---|
| **The session's turn finishes**, or it submits | Sent again if it never started, at most twice. Then the run goes on with a note |
| **A new commit** is in the checkout | Two reminders, then the run goes on with a note |
| **The pull request is open** for every changed repository, and the session's turn has ended | Two reminders, then the run goes on without it and a card tells you |

- A step runs in every round that reaches it, as in V1.
- When more judges follow a step, V2 takes a new copy, and they also get what the session attached during the step. The round number stays the same.
- One message covers every changed repository. If the step's skill isn't available, the message goes out without it, with a note.
- The pull request step is sent even if a pull request is already open, because the last repairs may not be pushed yet.
- V2 only asks GitHub whether a pull request exists for the branch, using `queryPr`. One that is already merged counts if it belongs to this work. A closed one doesn't.
- If GitHub can't be reached, V2 tries for an hour, then goes on with the note "pull request not confirmed". When GitHub's own limit is used up, Mission Control pauses all its GitHub calls together, and V2 waits for that pause to end first.
- `get_pull_request_writing` answers V2 sessions with the writing rules, the judges' results, the evidence files, and any open findings and judges that were skipped, which the description must list. It never refuses a V2 session, and makes no checks on bases or files.
- If there is nothing to publish, the step is skipped.

### 3.9 Finishing, and work after that

- A run finishes when the pull request is open. If the workflow has no pull request step, or has stages after it, the run finishes with its last stage.
- **Passed with notes** means something was skipped, switched off or left open. The run page and the pull request list it.
- Commits made after the judges passed, commits that weren't pushed, and files left uncommitted are noted on the run. They don't hold it up and aren't judged again.
- If the task's last open pull request is merged during a run, before the judges have passed the work, the run finishes as Not reviewed, with a note saying why.
- After a run has finished or been stopped, later work in the session is judged only when you press **Review again**. That starts a new run at once, with the earlier evidence carried in and marked as older.
- When a task ends, its run closes. When a task's session is replaced, the run continues with the new one. After 24 hours with no session, the run stops. Time with an open card doesn't count.

## 4. When V2 asks you

These are the only five reasons. They are normal inbox cards, so they also work by voice and on your phone.

| Card | When | Choices |
|---|---|---|
| Repair rounds used up | The last allowed round still failed | **Give it more rounds** (5 or 15, with a note for the session if you like; the run page takes any number up to 40). **Accept the work as it is** (no more judges or Commands run, and it goes straight to the pull request). **Stop the run** (no pull request; the work and results are kept) |
| No judge could run | The run is about to leave its judges, and none of those due in this round could run. Local Inspector doesn't count | **Continue without review**, marked Not reviewed. **Stop the run**. V2 keeps trying every 10 minutes. When one answers, the card closes by itself and every judge skipped for that reason in this round runs |
| No pull request | None appeared after two reminders. The run doesn't wait for your answer | **Ask the session again** (this doesn't reopen the run, which picks up the pull request when it appears). **Close this card** |
| A Command can't run | Only for a slot set to Block | **Try again** (this allows one more run). **Skip it for this run**. **Stop the run** |
| A judge reached its limit | Only for a workflow set to Pause | **Give it more rounds** (5 or 15). **Switch it off**. **Stop the run** |

Cards stay open if the session ends. They close when the run does, except No pull request, which stays until you answer or a pull request appears. You can answer a card or put it off with **Remind me later**, but not dismiss it, because a run may be waiting for it. Your answer goes to the run, not into the session, and only you can give it. They use `ReviewManager.create`. Today only workflow authoring approvals outlive their session, and V2's cards join them.

## 5. Every wait, and what ends it

| Waiting for | What ends it |
|---|---|
| The session to finish its work | Its submission. Otherwise one reminder, then Mission Control submits. A turn that hangs raises today's stuck session alert |
| You, on a question the session asked | Your answer. The question is already in your inbox |
| A wait the session declared | The session wakes, or the wait's own time limit passes (at most 4 hours) |
| A blocker the session reported | The session or you clear it. It stays under Blocked in your inbox until then |
| A session whose turn failed or hit a usage limit | A continue message, on a timer |
| A conversation that is too long to go on | You, or the task's next session. It is already in your inbox |
| The copy | Two minutes of retries, then a fallback |
| A Command | Its own time limit (1 minute to 2 hours), then it counts as failed |
| A judge | Success, or an hour of retries, then it is skipped |
| A message to arrive | Sent again when the session is idle |
| A step | It ends, or two reminders are used |
| GitHub | The end of its own pause, if there is one, then an hour of retries, then a note |
| A task with no session | A new session, the task ending, or 24 hours without an open card |
| A card | Your answer, or the reason going away |

Four waits have no timer and don't show in your inbox. The session card says which one it is. Three are what you chose: a workflow set to manual start, preview delivery (or live delivery switched off), and a session you paused. The fourth is a session where Mission Control can't see that the work has stopped, so only the session or you can submit. A step there ends when its commit or a new pull request appears, when the session submits, or when you skip it.

## 6. What V2 types into a session

1. The evidence and submission instructions, once, at launch.
2. One reminder to submit, at most once per run.
3. Findings, once per failed round.
4. A step's instruction.
5. Up to two reminders for a step.
6. A continue message after a turn that failed or hit a usage limit.

From the moment a V2 workflow is bound until a run finishes, and again during any later run, V2 **owns** the session, and Foreman doesn't judge the work or send wrap-up, recovery or pull request messages. A run you stopped leaves it that way until you unbind the workflow or a later run finishes. CodeRabbit follow-ups and stacking prompts wait while a run is open, as with V1. Foreman still answers questions and permission prompts where you let it, and sends messages you queued. Your own messages and answers go through.

## 7. Settings

**These stay, with the same meaning and defaults:**

| Where | Settings |
|---|---|
| Workflow | Name, description, automatic or manual start, live or preview delivery, maximum repair rounds, repair rounds per judge, Skip or Pause when a judge reaches its limit |
| Judge in a workflow | Persona, provider, model and effort, Recheck after repairs |
| Command | Command line, per-repository overrides, runs allowed, time limit, Skip or Block when it can't run or has used its runs, Local Inspector severity, CodeRabbit tuning |
| This machine | Judge passes, live delivery and trusted repositories, Commands on or off, Commands at once, retention, default workflow for each kind of task |
| A run | Switch a judge off, critical feedback for a judge, more rounds, stop |

**These are left out,** because nothing in V2 uses them: Final gate (with After findings and Missing PR), Evidence preflight, Repair resumption, and Allow skipping a member after an error. The builder hides them for V2 workflows.

**New:** one switch in Settings > Workflows, **Use V2 workflows by default** (section 12).

## 8. Sharing workflows as files

**Export** is a button in the Library. It saves the draft you see, or a published version you pick, as one JSON file. The file holds everything the workflow needs: the graph, its settings, and the full text of every Persona and Session Action in it, built-in ones included. It never holds Command lines, repository paths, trusted repositories or anything else about your machine.

```json
{
  "format": "mission-control-workflow",
  "formatVersion": 1,
  "exportedAt": "2026-12-29T12:00:00Z",
  "appVersion": "x.y.z",
  "workflow": {
    "engine": "v2", "name": "", "description": "",
    "graph": { "nodes": [{ "id": "n1", "kind": "persona", "personaId": "p1" }], "edges": [] },
    "settings": {
      "start": "automatic", "delivery": "live",
      "maxRepairRounds": 15, "judgeLimit": { "rounds": 5, "then": "skip" }
    }
  },
  "personas": [{
    "key": "p1", "sha256": "", "builtinId": null, "name": "", "description": "",
    "guidanceMarkdown": "", "runner": null, "model": null, "effort": null,
    "requests": { "repositoryAccess": "read" }
  }],
  "sessionActions": [{
    "key": "a1", "sha256": "", "builtinId": null, "name": "", "description": "",
    "promptMarkdown": "", "requiredSkillId": null, "completion": { "kind": "session_turn" }
  }],
  "sha256": ""
}
```

**Import** has two steps, and nothing is saved until the second:

1. **Preview.** It shows the workflow, the full text of every Persona and Session Action in the file, what will be reused or created, and any warnings.
2. **Confirm.** Everything is saved in one transaction as a published workflow, ready to use. If something changed since the preview, it asks you to look again.

How it matches what you already have:

- A Persona or Session Action whose content is exactly the same is reused. The match uses a SHA-256 of its instructions and settings, not its name, so importing twice creates no duplicates.
- One with a name you already use but different content is added as "Name (imported)". Nothing you have is changed. The workflow's own name follows the same rule.

What an import can't do:

- **Give a judge access to your files.** The preview lists the request with a box that is off unless you tick it. If the file matches a Persona you already have, that one keeps the access it has, and the preview says which.
- **Bring in Commands.** The file only says which slots it uses. A slot with no command here is skipped with a note.
- **Hide what is in it.** A file edited after export is flagged, an unknown field or step type is refused, and a file from a newer Mission Control says so.

Warnings cover a missing skill, a slot with no command, a provider or model you don't have (cleared to the default), and live delivery on a repository that isn't trusted. A workflow that couldn't be published, for example because it is too large, can't be imported.

Only V2 workflows can be exported or imported. A V1 workflow gets a **Copy to V2** button instead.

## 9. Screens

| Screen | Change |
|---|---|
| Library | V1 and V2 labels, a filter, and Export, Import and Copy to V2 |
| Builder | The same Pipeline and Graph views. Settings V2 doesn't use are hidden for V2 workflows |
| Workflow pickers in Dispatch, Backlog, Recurring missions, Settings, ensembles and Bind workflow | V2 workflows appear while the flag is on. Most pickers can only show text, so they read "Name (V2)" there, in Claude Code dispatch and in `mctl` |
| Runs | One list for both engines. A V2 run opens a new, smaller page |
| Session card and Board | V2's own words for the state, a link to the V2 page, and V2's stages |
| Line and Inbox counts | Unchanged. V2 runs are reported in V1's summary shape |
| The `workflow_library` tool agents use | Shows the engine, and accepts it when creating a workflow |
| Settings > Workflows | The default switch, and how V2 is doing next to V1 |

**The V2 run page** shows the state in one sentence, including what it is waiting for and when that ends. Below are the stages with each judge's result, a round picker, the open findings, the evidence, the messages sent, and a timeline. V1's pages have about 40 buttons for nudging a run along. V2 has eight: Submit now, Stop, Give more rounds, Switch a judge off, Critical feedback, Skip this step, Review again and Download run. It is built from V1's existing small pieces (`pipeline-bits.tsx`, `RunPipeline.tsx`), not from V1's run page.

In V1's summary shape, Working and Step are `waiting_for_action`, Judging is `running`, Asking is `blocked` and marked as needing you, Finished is `completed` and Stopped is `cancelled`. A new `label` field carries V2's own words.

## 10. Running beside V1

### 10.1 One Library, two engines

V1 and V2 share the Library, Personas, Session Actions, Commands, the graph format and its validation (`validateWorkflowGraph`). A workflow is marked with its engine when it is created, and its versions follow it. Names are compared within one engine, so a V2 copy can keep its V1 name and needs no rename when V1 goes.

### 10.2 One place to ask

Today, about 25 parts of Mission Control ask V1 directly, by calling its manager, by reading its run summaries, or with SQL on its tables. If they asked V1 about a V2 session they would hear "no workflow" and carry on. Foreman, for example, would tell the session to open a pull request in the middle of a review.

```mermaid
flowchart LR
  C["Foreman, tasks, auto-merge, hibernation, cleanup, tools"] --> R[Router]
  R --> A[V1 adapter] --> V1[V1 engine]
  R --> V2[V2 engine]
  V1 --> L["Shared Library: definitions, Personas, Session Actions, Commands"]
  V2 -->|library.ts only| L
```

So phase 1 puts a small router in front. Callers ask the router, and it asks the right engine. Both engines implement one interface, which is written out in [phased-plan.md](phased-plan.md), section 5.1. It covers binding, launch checks, ownership, completion claims, evidence, pull request writing, moving a session, run lists, stopping, reset and the merge gate.

Router rules:

- A workflow id goes to that workflow's engine, and a run or binding id to the engine that has it. A question about a conversation goes to the engine that owns it, else to the engine of the workflow its task names, else to V1. Lists are joined.
- For auto-merge, either engine saying "wait" is enough.
- If a task names a V2 workflow that never got bound, V2 answers when Foreman wants to ship the work. You get Foreman's usual Ship it? card, so nothing ships unreviewed without you. V1's answers don't change.
- Each engine checks the other before it takes a session, so one session never has two.
- Code that reads V1's tables with SQL reads two views instead, `workflow_owners` and `workflow_open_runs`, which join both engines' tables.

### 10.3 What the rest of Mission Control does with a V2 run

| Area | Behavior |
|---|---|
| Foreman | Leaves a session's work alone while a V2 workflow owns it (section 6). V2 doesn't need Foreman to be on. After the run finishes, its follow-up on failed CI and review comments works as today, wherever Foreman is on |
| Task completion | A task isn't completed while its run is open |
| Auto-merge | Held from the moment an automatic V2 workflow is bound until its run finishes, and during any run you start by hand. Then the pull request's own checks decide, even if a judge still objected. After a stopped run, auto-merge leaves the pull request to you, unless you unbind the workflow or a later run finishes |
| Hibernation, Continue in terminal | The session isn't put to sleep during a run. The run follows it when it moves |
| Reset | Stops the run |
| Checkout cleanup | Waits for an open run |
| Daemon shutdown | Waits for running calls, as with V1. Everything else resumes at the next start |
| The task's request | V2 recognizes its own messages from its message table, also after a restart, so none becomes the request |
| Evidence tools | V2 sessions use `submit_work` and V1 sessions keep `submit_workflow_evidence`. The launch text, plan text and skills name the right one, and each tool points to the other if it is called by mistake |
| Local plans | Mission Control attaches the saved plan itself. Publishing needs a finished V2 run that reviewed the approved revision |
| Ensembles | The engine is picked from the workflow version |
| Settings backups | V2 workflows are saved and restored with their engine |
| Recurring missions, task sources, repository setup, Claude Code dispatch | Their workflow ids go through the router |
| Agents' run tools | `list_workflow_runs`, `get_workflow_run`, and the tools that read a Command's output or set up a Command work with V2 runs |
| Telemetry, achievements, alerts | Read both engines |
| Model cost | Each judge's call reports its workflow, run, round, judge and verdict, so the cost dashboard and a pull request's cost include V2 |

### 10.4 Keeping V2 small

- V2 lives in `src/server/workflows-v2/`, `src/shared/workflow-v2/` and `src/web/workflows-v2/`. The router and V1 adapter live in `src/server/workflow-engines/`.
- V2's server code may import V1's through one file, `src/server/workflows-v2/library.ts`: definitions, Personas, Session Actions, Commands, process control and model calls. A lint rule in `scripts/oxlint-repository.mjs` enforces it, and stops V1 from importing V2.
- A helper that sits inside a large V1 file, such as `boundedWorkflowTranscript`, moves to its own file first. When V1 is deleted, `library.ts` lists what V2 still needs. V1's folders also hold code the whole app uses, such as its only page router (`useWorkflowRoute.ts`), so both move out first.

For scale, V1's server code is about 79,200 lines today and its screens are 28,500. My estimate for V2 is 10,000 to 14,000 and about 5,000.

## 11. Data

| Table | Holds |
|---|---|
| `workflow2_bindings` | Which workflow version a task or session uses, with its start, delivery and limits copied when it was bound |
| `workflow2_runs` | State, result, limits, open card, next timer, and each repository's pull request |
| `workflow2_rounds` | Who started it, summary, request text, and each repository's copy and base |
| `workflow2_results` | One row for each Command, judge and step in a round: result, findings, tries, next try, note |
| `workflow2_evidence` | Captions, content hash, size, round, and what it replaced |
| `workflow2_messages` | Every message V2 sends, and whether it arrived |
| `workflow2_events` | The timeline |

- There is at most one open run per binding and one active binding per task, or per conversation when there is no task. Unique indexes enforce both.
- `workflow_definitions` gains `engine` (default `v1`) and `copied_from`. Its unique name index becomes engine plus name. The change takes the next schema version when it merges. `engine` is added to the settings backup format in the same change, with a default for older backups.
- V1 has 55 workflow tables. V2 uses six of them (definitions, versions, Commands, Command overrides, built-in round limits, authoring proposals) and adds these seven.
- Evidence files are kept in the state folder, named by their hash. Your existing retention settings apply: evidence and copies go with raw evidence, and runs go with run history.

New routes, named here so the phases agree on them:

| Route | Used for |
|---|---|
| `POST /mcp/submit-work` | The session's `submit_work` tool |
| `GET /api/workflows-v2/runs/:id` | Everything the run page shows |
| `GET /api/workflows-v2/runs/:id/files/:key` | Evidence files, each round's diff, and a Command's full output |
| `POST /api/workflows-v2/runs/:id/<action>` | `submit`, `stop`, `rounds`, `members`, `feedback`, `skip-step` |
| `POST /api/workflows-v2/bindings/:id/start` | Submit now before the first round, starting a run by hand, and Review again |
| `POST /api/workflows/:id/copy-to-v2` | Copy to V2 |
| `GET /api/workflows/:id/share`, `POST /api/workflows/import/preview`, `POST /api/workflows/import` | Export and import |

Creating, editing, publishing and binding use today's routes. The daemon picks the engine from the workflow.

## 12. Built-in workflows, the flag and the default

**All six built-ins** ship in V2: No-Mistakes Review (High Rigor), General Review, Bug Fix Review, Plan Validation, Local Plan Validation and Documentation Review. They have new ids, the same names, and V1's stages and judge groups without the final gate. A round limit you changed on a V1 built-in also counts for its V2 version, until you change it there. V1 keeps being improved while V2 is built, so a test fails whenever a V1 built-in changes and its V2 twin doesn't, until the twin follows or the difference is written down.

**Copy to V2** makes a V2 workflow from any V1 workflow, under the same name, and lists the settings it left out. It is published if the original was.

**The flag** is `workflows-v2`, a preview you turn on yourself. Enable all doesn't turn it on. While it is off you can't create, copy, import or pick V2 workflows, and the built-in ones aren't listed. Anything that already uses V2 keeps working, so turning the flag off never strands a task.

**Use V2 workflows by default** is a switch in Settings > Workflows that appears only while the flag is on. It moves every kind of task that uses Mission Control's own default to the V2 version. It also covers local plans, repository setup and the **Ship it** button. A kind you set yourself keeps your choice, and you can change each one. The switch lists what will move before you turn it on.

**V2 next to V1** shows, for each engine: runs finished, runs that needed you, time to the pull request, rounds per run, and judges skipped or switched off.

V2 becomes the default for everyone only when you say so.

## 13. Phases

Each phase is one task and one pull request. [phased-plan.md](phased-plan.md) is the index: why the cuts are where they are, what the phases agree on, and which one builds each part of this plan. Every phase has its own file.

| # | Phase | Needs | You get |
|---:|---|---|---|
| 1 | Shared ground | The planning pull request | Nothing visible. Every caller asks one router |
| 2 | One loop, end to end | 1 | With the flag on, a session you bind yourself is reviewed, repaired and passed |
| 3 | It runs itself | 2 | Quiet sessions, provider outages, restarts and lost messages no longer need you |
| 4 | Commands and Local Inspector | 3 | Tests, lint, CodeRabbit and Local Inspector in V2 workflows |
| 5 | Steps, pull requests and tasks | 3 | A task goes from dispatch to an open pull request on V2 |
| 6 | The rest of Mission Control | 5 | Local plans, ensembles, missions, hibernation, Claude Code and agent tools work with V2 |
| 7 | Screens | 3 | V2 in the Library, builder, pickers and Runs |
| 8 | Built-ins and the default switch | 4, 6, 7 | All six built-in workflows, Copy to V2, and the switch. V2 is ready for daily use |
| 9 | Sharing | 7 | Export and import |
| 10 | Default for everyone | 8, 9 and your go-ahead | V2 is on by default, with a way back |
| 11 | Move everyone over | 10 and your go-ahead | Every V1 workflow copied, no new V1 runs |
| 12 | Delete V1 | 11, V1's old runs expired, and your go-ahead | One engine |

Phases 4, 5 and 7 can be built at the same time. So can 6 beside 4 and 7, and 9 beside 4, 5, 6 and 8.

## 14. Testing

| Kind | What it proves |
|---|---|
| Table tests for `decide` | Every state, limit and card in sections 3 to 5 |
| Random events | However submissions, results, failures, restarts and answers are ordered, an open run always has a busy session, a job, a timer or a card (apart from the four waits named in section 5), never sends a pull request step while a judge that is still on objects, unless you accepted the work, and never runs more rounds than you allowed |
| Replays | Each of the 48 causes behind V1's 810 stops, played against V2: gone, handled by itself, or one card |
| Restart at every write | The same result as without the restart, and no message sent twice on purpose |
| Port tests | The same tests run on both engines |
| Upgrade | A database from the version before, with V1 workflows, running and finished runs, and a settings backup |
| Browser specs | Every screen change, each card, and one full run, with fake agents. The fake Claude learns to call `submit_work` |
| By hand, once, at the start of phase 8 | 30 of December's reviews judged again with V2's prompt, to compare verdicts with V1's |
| By hand, once, at the end of phase 8 | Real tasks of each kind, with interruptions ([phased-plan.md](phased-plan.md), section 7) |

Each phase runs the tests it touches. The full suites run in CI.

Docs change with the code: a new `docs/workflows-v2.md`, and updates to the workflow, feature flag, UI, managed plan, Inspector and shipping, architecture, change contract and database guides. The in-app assistant's digest is almost full, so the new flag's entry needs a trim elsewhere.

## 15. Phases 10 to 12: making V2 the default and deleting V1

These start only on your word. You chose to have them written now, so their tasks are created with the rest and wait in the backlog with autopilot off. Autopilot skips them until you start one or switch it back on. The code will have moved by then, so each of them begins by checking its own file against the code as it is.

1. **Default for everyone** (phase 10). Mission Control's own defaults point to V2 and the flag becomes default-on. An explicit off stays off.
2. **Move over** (phase 11). Every V1 workflow you made is copied to V2, reusing a copy you already made. Defaults, recurring missions, queued tasks and ensembles move to the copies. No new V1 run starts, and runs already going finish on V1. The flag and the default switch go, because there is no V1 left to go back to. V1's pages stay readable for your run history retention, 45 days on this machine.
3. **Delete V1** (phase 12). Any V1 run still kept is written to a JSON file first. Code the rest of the app uses moves out. Then V1's engine, screens, tables and settings go.

## 16. Risks

| Risk | What limits it |
|---|---|
| Judges miss something V1's checks would have caught | They are told nothing else checked the evidence. The built-ins keep their evidence judge. V2 next to V1 shows the difference |
| A judge keeps asking for evidence the session can't give | It sees its own earlier findings, and switches itself off at its limit |
| V2 submits before the session is done | The quiet rules, the reminder, and the longer wait after you write. The cost is one early round |
| Files change while a Command runs or a judge has them open | Accepted with your choice of the session's own checkout. The next round sees the change |
| Something a judge objected to is merged | Accepted with your choice to merge when checks are green. The objection is listed in the pull request |
| You accept work that later judges never saw | Accepted with your choice to skip them. The card names those judges first, and the pull request lists them |
| Very large changes don't fit in one prompt | Same as V1. Every file is named, and what was left out is said |
| V1 changes under V2 while it is built. December alone had more than 150 commits to workflow code | Phase 1 lands first and in small steps. After that, one import file, the built-in test, and port tests on both engines |
| V2 grows into another V1 | The closed lists, each held by a test |

## 17. Checked, and still to check

**Checked by reading the code, not by running it:** each helper named here exists. Commands can run in any folder. Copies don't touch the branch. The graph rules have no tie to V1's engine. For sessions Mission Control runs itself, a finished turn reports whether it ended on a limit or an error (`onDriverTurnDone`). Claude's real reset time is known (`harnessUsageBlockedUntil`), and other agents get five hours. New sessions get Mission Control's tools at launch, so a new tool reaches them. A session that is already running keeps the tools it started with. The daemon can file its own cards. Codex's and Gemini's runners refuse tools. V1 repeats steps in later rounds.

**To check first, in the phase that needs it:**

| Question | Phase | How | If the answer is no |
|---|---:|---|---|
| Are the two SQL views safe on an existing database? | 1 | Upgrade test from the version before | Each engine writes its owner and open runs to one small shared table |
| Is a copy fast enough on a large checkout? | 2 | Time it on this repository | Copy only changed files on top of the last commit |
| Can Claude open files in a session's checkout, and in a second repository, in one call? | 2 | One real call each. Today's list of blocked folders covers the place checkouts live in | It opens files in the main repository only, or judges the diff alone |
| Can we tell when a session in a terminal stopped on a usage limit? | 3 | Mostly known: Claude Code marks those messages, and Codex has a field for errors. Replay recorded transcripts of each agent | Sessions of that agent in a terminal are never submitted automatically. They or you submit |
| Does CodeRabbit run in a temporary checkout? | 4 | Run it on a machine with its tool, which this one lacks | It is skipped with a note |
| Do the built-in Personas judge as well with V2's prompt? | 8 | The comparison in section 14 | Change the prompt's rules, not the Personas |

## 18. What changed since the version you approved

**Your answers:** accepting used-up work skips the later judges (3.7), the last three phases are written now (15), and the build is split into phases (13).

**Corrections,** from reading the code closely while writing the phases:

- Commands of one run take turns, because they share the session's checkout (3.4).
- CodeRabbit is skipped with a note whenever it gives no result, a timeout included, although by your answer 13 other Commands go back to the session. V1 has no Skip or Block for it, so there was no setting to follow (3.4).
- Local Inspector also switches itself off in a workflow set to Pause, and when no round is left for its findings, so it can never be the reason for a card (3.5).
- The pull request step is sent even when a pull request is already open. Before, that would have ended the run without the last repairs (3.8).
- The 24 hours without a session don't count while a card is open, so a card never closes because you were away (3.9).
- V2 waits for GitHub's pause to end before it counts tries (3.8). Mission Control got that shared pause on December 29.
- The inbox can only offer fixed amounts, so its card gives 5 or 15 more rounds. The run page takes any number up to 40 (4).
- Cards can't be dismissed, and your answer goes to the run instead of into the session (4).
- When a provider comes back after No judge could run, every judge that was skipped for it runs, not only the one that answered (4).
- If usage limits can't be seen for an agent in a terminal, its sessions are never submitted automatically. The first version only excluded them after an error, which can't work if errors can't be seen (3.2).
- Pressing Stop counts as a message from you, and evidence files don't have to be ignored by Git (3.2).
- Sessions that started before V2 don't have `submit_work`. They get the reminder, and then Mission Control submits (3.2).
- If a task's V2 workflow never got bound, V2 answers Foreman instead of refusing it. A refusal made Foreman repeat a paid model check every few seconds (10.2).
- V2's judges report their model cost (10.3).
- V2 is larger than I first said: 10,000 to 14,000 lines on the server instead of under 10,000 (10.4). I estimated it phase by phase this time.
- V1's folders hold code the whole app uses, so it moves out before V1 is deleted (10.4).
- The flag and the default switch go when V1 stops starting runs, one phase before V1 is deleted. An off would otherwise leave tasks without any workflow that can start (15).

Nothing in this plan is still open for you to decide.

## 19. My readings

You didn't decide these directly. I filled them in from your answers or from how V1 works, and the same goes for the corrections in section 18. Say so if any is wrong.

1. "Pass only once" means a judge that passed doesn't run again in that run, even after a repair. V1 runs it again when the code has changed.
2. Quiet means 2 minutes, or 10 after a message from you.
3. V2 tells a session to continue after a usage limit or an error, without asking you.
4. Work submitted while judges are running is judged only if there is a next round.
5. Accepting the work also ends its Commands. One that still fails doesn't run again, and later ones don't start.
6. Auto-merge is held for every V2 workflow with automatic start, and stays held after a stopped run. Foreman also leaves a stopped run's session alone. V1 only holds it for workflows with a final gate, and lets go when a run is cancelled.
7. Only judges on Claude can open files. V1 also allows it on Codex.
8. Local Inspector ignores Block, and switches itself off at its limit even in a workflow set to Pause, because you said it can never stop a run.
9. A run stops after its task has had no session for 24 hours.
10. An imported judge gets no access to your files unless you tick a box.
11. V1 and V2 workflows may share a name.
12. Pause at a judge's limit still asks you, because it is a setting you kept.
13. The GitHub Inspector, where it is on, reviews every V2 pull request itself, even if Local Inspector passed the same files.
14. A workflow without a pull request step, or with stages after it, finishes with its last stage.

## 20. Your decisions

All answered on December 29, 2026: 1 to 29 in three rounds of questions, and 30 to 32 in the review of this plan's first version. The last column is the phase that delivers it.

| # | Question | Your answer | Phase |
|---:|---|---|---|
| 1 | What starts a round? | The session submits. If it goes quiet, Mission Control submits for it | 2, 3 |
| 2 | What do judges review? | A copy taken when the round starts | 2 |
| 3 | Where do Commands run, and where do judges open files? | In the session's own checkout | 2, 4 |
| 4 | Should a judge that passed run again after a repair? | "This should be a setting as it is today. Right now the user can select this as a workflow setting and that same setting should be respected. So it can be run again or it can be pass only once." | 2 |
| 5 | What happens when a run uses up its rounds? | "The user should be prompted in the inbox for workflows when the workflow exhausts all of its total repair rounds, but if the judge gets automatically disabled after running through its max number of repair rounds for that judge, the workflow should progress on its own. However, if the workflow has a max total number of rounds of 20 and it gets to 20, then the user should be prompted in the inbox and it should not create a PR." | 2 |
| 6 | What if a judge can't run? | Retry for up to an hour, then skip that judge | 3 |
| 7 | May auto-merge merge work a judge still objects to? | Yes, once the pull request's own checks are green | 2 |
| 8 | Include Local Inspector? | Yes, but it can never stop a run | 4 |
| 9 | Which request do judges use if you change it mid-run? | The newest, from the next round on | 2 |
| 10 | How many runs for a task with several repositories? | One | 2, 5 |
| 11 | What does the used-up rounds card offer? | More rounds, accept as it is, and stop | 2 |
| 12 | What if no judge could run for an hour? | Hold the pull request, ask in the inbox, and keep trying | 3 |
| 13 | What if a Command can't finish? | Send it back to the session as a failure | 4 |
| 14 | What if no pull request appears? | Remind the session twice, then finish and tell you in the inbox | 5 |
| 15 | When is a run finished? | Always when the pull request is open | 5 |
| 16 | Does a small finding send work back? | Yes, every finding does | 2 |
| 17 | Run all the built-in judges at once? | No, keep V1's groups | 8 |
| 18 | How does the session know what evidence to gather? | Standard instructions in every run, plus an optional step | 3, 5 |
| 19 | How does Local Inspector run? | Like any other judge, with the same instructions, model and severity setting | 4 |
| 20 | Which built-ins come first? | All six | 8 |
| 21 | Can V1 workflows be shared as JSON? | No, only V2 workflows | 8, 9 |
| 22 | Remind a quiet session before submitting for it? | Yes, once per run | 3 |
| 23 | Is follow-up work after a finished run judged? | Only when you press Review again | 2, 7 |
| 24 | Which settings can V2 leave out? | Final gate, Evidence preflight, Repair resumption, and Allow skipping a member after an error. Keep Block on a Command | 2, 4, 7 |
| 25 | What does an import create? | A published workflow, after a preview | 9 |
| 26 | What are they called on screen? | V1 and V2 | 7 |
| 27 | How does V2 become the default? | You switch each kind of task yourself, and it becomes the default for everyone when you say so. "Settings should allow the user to swap to V2s on their workflow settings by default. This would only show up when the preview flag is enabled and in the future we will enable V2s by default in follow-up. after they are well tested." | 8, 10 |
| 28 | What happens to V1 while V2 is built? | Keep improving it as now | 1, 8 |
| 29 | How does V1 go away? | Copy every V1 workflow to V2, stop starting V1 runs, and delete V1 once its old runs expire | 11, 12 |
| 30 | When you accept work that has used up its rounds, what do the judges that haven't seen it do? | Skip them and go straight to the pull request | 2 |
| 31 | How is section 15 handled when this is split into phases? | Write its phases now and hold those tasks in the backlog | 10, 11, 12 |
| 32 | What happens after this plan? | Create a phased implementation plan | All |

## 21. Not in this plan

- Moving a V1 run onto V2 while it is going.
- Exporting or importing V1 workflows.
- Changing what any Persona looks for.
- Fixing V1's own stops. That work goes on separately.
- A gallery or website for shared workflows. Sharing is a file.
