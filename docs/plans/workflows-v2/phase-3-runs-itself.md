# Phase 3. It runs itself

Builds what keeps a run going without you: sections 3.2, 3.3, 3.5, 3.6, 3.9 and 5 of [the plan](plan.md). [All phases and the contracts they share](phased-plan.md).

## 1. Outcome

A session that forgets to submit is reminded once, and after that Mission Control submits for it. A session that hits a usage limit is told to continue when the limit resets. Provider outages, restarts, lost messages, failed copies and replaced sessions no longer stop a run. You hear from it only when no judge could run at all.

This is what V2 is for, so it gets a phase and a review of its own.

## 2. Before you start

**Needs:** phase 2.

**Settle one question first:** can we tell when a session in a terminal stopped on a usage limit or an error? Most of the answer is known. On this machine Claude Code marked 76 recent messages with `isApiErrorMessage` and `rate_limit`, and Codex writes an `error` on `task_complete` (seen, but not yet for a usage limit). Today's readers skip both. Replay recorded transcripts for each agent. Where it can't be told, sessions of that agent in a terminal are never submitted automatically: they or you submit, and the page says so. Without this rule, a session at its limit could use up every round.

## 3. Scope

**In:** the quiet rule, the reminder, automatic submission, continue messages, provider retries and the `no_judge` card, sending again, copy fallbacks, replaced sessions, and three kinds of test: random events, replays and restarts.

**Out:** Commands (4), steps and pull requests (5), and new tables or columns. Phase 2 created everything this needs.

## 4. What the code looks like today

- No single function says a session is quiet. The pieces are `settledIdle`, `awaitsOperator`, `hasBlocker`, `isAwaiting` and `isPaused` in `src/shared/`, `registry.completionHeldByQuestion`, `session.pendingTurns`, `session.queue.openCount` and `subagentCounts`. The last two have no time of their own.
- `registry.onDriverTurnDone` says how a turn ended, but only for sessions Mission Control runs itself, and nothing stores it.
- `harnessUsageBlockedUntil` knows the real reset time for Claude. Other agents get a flat five hours.
- Nothing marks a turn you stopped, and an agent may report it as failed.
- The switch from Claude to Codex (`usageFallbackRunner`, `isUsageExhaustion`) sits behind the `workflow-persona-model-fallback` flag, which is on by default.

## 5. Steps

1. **`quiet.ts`,** pure. It returns "quiet", or the reason why not and when to look again. That reason is what the run page shows as `waiting`. The rule is in the plan's section 3.2, plus these details:
   - None of V2's own messages is waiting or unsure. V2's own cards don't count as open questions.
   - Your last message is `getGoal(id)?.latestPromptAcceptedAt`. Pressing Stop counts as a message from you. `interruptSession` (`sdk/control.ts`), which the route and voice both use, announces it through the Registry, and V2 writes it to the binding's timeline.
   - Queued messages and sub-agents stop counting once the session itself has been idle for an hour.
   - A session that is neither `instrumented` nor `stateConfirmed` is never quiet.
   - "Something to review" is looked up once each time the session goes idle, not on every sweep.
2. **Reminder, then submission.** The first time a run's session is quiet it gets the reminder. It carries the evidence instructions, unless the session already had them. The next time, V2 submits, with the session's last message as the summary. A reminder that can't be typed after three tries is skipped, and V2 submits. A session without the `submit_work` tool still gets the reminder, and then V2 submits. **Review again** clears `reminded_at`, so each run has its own reminder. With Manual start neither happens before the first round. With preview delivery there is no reminder: the first round starts at the first quiet moment, and later ones wait for the session or you.
3. **Failed turns** (`continue.ts`). Store how the turn ended on the binding.

   | The turn ended with | V2 |
   |---|---|
   | `exhausted` | Continues at the reset time, plus a minute |
   | `failed` | Continues after 10 minutes, then 20, 40 and so on, up to every six hours |
   | `context_overflow` | Waits. Continuing would fail again, and it is already in your inbox |
   | `capacity` | Nothing while the daemon's own supervisor retries it, up to eight times. Once the session is idle, the same as `failed` |

   A normal turn clears it, and one you stopped counts as normal. With preview delivery the page says it instead of typing it. This only happens while a run is Working or in a step, or before the first round of an automatic workflow.
4. **Judges that can't run** (`members/judge.ts`). Claude out of usage: Codex at once, behind today's flag. Prompt too long for the model: send half as much, at most twice. Anything else: try again after 1, 2, 4, 8, 15, 15 and 15 minutes, then skip with a note. Tries are counted, not hours on the clock, so a laptop that sleeps overnight doesn't use them up. `outage_json` keeps the count per provider. A later judge on a provider that has already used them all is tried once.
5. **`no_judge`.** It opens when the run is about to leave its judges and none of those due in this round could run. A member that may not open a card (Local Inspector) doesn't count. V2 then tries one of them every 10 minutes. When one answers, the card closes and every judge skipped for that reason in this round runs.
6. **Sending again** (`messages.ts`). A refused message is tried again with growing gaps, up to an hour apart. An unsure one is sent again only if the session is idle and no turn began since: its transcript hasn't grown past the point stored when it was sent, and it hasn't been active. The second copy says to ignore a repeat.
7. **Copies that fail** (`copy.ts`). Try for two minutes, then use the last commit, then send the judges the summary and evidence. Each fallback is a note.
8. **Sessions that go away.** The binding follows the task to its next session. Without a task, it follows the conversation. If the new session hasn't seen the last findings, it gets them. After 24 hours with no session the run stops. Time with an open card doesn't count. Don't judge this after a start until `onSessionsObserved` has fired.
9. **Run page and cards.** What the run waits for and when that ends, the reminder, automatic submissions, notes, and the new inbox card. Before the first round there is no run page, so the session card says what a bound session waits for.
10. **Docs:** `docs/workflows-v2.md` gets the waits and what ends them.

## 6. Data

No schema change. This phase starts using `reminded_at`, `turn_failure`, `turn_failure_at`, `continue_tries`, `next_at` and `session_left_at` on bindings, `outage_json` on runs, and `tries`, `next_at` and `first_failed_at` on results. Open runs from phase 2 pick up the new rules at the next start.

## 7. Tests and checks

- `test/workflow-v2-quiet.test.ts`: one test for each reason a session isn't quiet.
- `test/workflow-v2-recovery.test.ts`: every row of the plan's section 5 that exists so far, including a restart in the middle of each wait.
- `test/workflow-v2-random.test.ts`: submissions, results, failures, restarts and answers in random order, with a fixed seed, a fake clock and a run time under a minute. An open run always has a busy session, a job, a timer or a card, apart from the plan's four named waits. No run has more rounds than you allowed. No pull request step starts while a judge that is still on objects in that round, unless you accepted the work. No message is sent twice unless the first was unsure.
- `test/workflow-v2-replays.test.ts` lists the 48 causes behind V1's 810 stops by name, each with a replay or the sentence "V2 has no such step". Phases 4 and 5 fill in theirs, and phase 8 fails if one is still open.

  | V1's causes | Stops | What the replay does | Must end in | Phase |
  |---|---:|---|---|---:|
  | Rounds used up | 89 | The last round fails | One card | 3 |
  | Evidence file changed, mapping unreadable, unchanged evidence | 63 | Change and delete a file after it was attached. Submit the same again | A normal round | 3 |
  | Capture: base or GitHub or git fetch, disk full, checkout moved, daemon restart, transcript too long, file missing | 56 | Make each one fail | A round, with a note where something was missing | 3 |
  | Session disappeared, session lost during a pull request step | 56 | Remove it, with and without a new one | The run follows it, or closes with the task | 3, 5 |
  | Provider quota | 10 | Usage limit, then an outage of over an hour | Codex, then skipped | 3 |
  | Delivery refused, skill reload | 2 | Refuse the message once | Sent again | 3, 5 |
  | Local Inspector: provider unavailable, authentication, deadline, invalid verdict, requested, size | 75 | The call fails, or the change is too big | Skipped, or reviewed in part, with a note | 4 |
  | Local Inspector: redaction, quota, saturation, capability, resolution, query budget, policy, binary, incompatible, assignment, unreconciled, allowance, and two others | 138 | V2 has no such step | | 4 |
  | Command timeout | 29 | A Command that never ends | Sent back | 4 |
  | Draft: not staged, preflight unverified, wants changes, quota, other episode | 173 | Open the pull request without a draft | Finished | 5 |
  | Published pull request: readback, text differs, head not recovered, files differ, base moved, checkout changed | 109 | Change each after the judges passed | Finished, with a note | 5 |
  | Pull request closed or merged before the gate | 10 | Do both | Finished | 5 |

- Browser spec `workflows-v2-runs-itself.spec.ts`, with shortened times: a quiet session is reminded and then submitted, a failed turn is continued, and an outage opens the card, which closes when the provider is back.
- Then typecheck, lint, konsistent, build and smoke.

## 8. Done when

- A real session that never calls `submit_work` still gets reviewed here, with the flag on.
- Every wait in the plan's section 5 that exists so far has a test for its end.
- The random test passes on 1,000 orders, and the answer to the question in section 2 is in the pull request.

## 9. What later phases rely on

The quiet rule, the retry list, `outage_json`, and that a session or provider problem never needs its own handling in a member. Phases 4 and 5 add their waits to the same list and their causes to the same replay file.

## 10. Audit

- Phase 2 has no end for three waits: a judge that can't run, a copy that fails, and a message that may not have arrived. This phase gives each one an end.
- The plan said sessions in a terminal wouldn't be submitted "after an error" if errors can't be seen. That can't work, so they aren't submitted automatically at all in that case.
