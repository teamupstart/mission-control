import assert from "node:assert/strict";
import test from "node:test";
import { requestInputReview } from "../src/shared/request-input.ts";
import type { ReviewItem } from "../src/shared/types.ts";
import type { ConversationTurn } from "../src/server/voice/conversation-listener.ts";
import { ConversationQuestions, type ExchangeOutcome, type SpokenChoice } from "../src/server/voice/conversation-questions.ts";
import type { PlaybackObservation } from "../src/server/voice/conversation.ts";

function question(labels?: string[]): ReviewItem {
  return { ...requestInputReview({ question: "Which color?", options: labels?.map(label => ({ label })) }),
    snoozable: true, id: "one", sessionId: "guest", status: "pending", response: null, createdAt: 1, resolvedAt: null };
}

function fixture(t: test.TestContext, review = question(), hostNowUs?: () => number) {
  let clock = 0;
  const now = () => ++clock;
  const target = { name: "Finch", sessionId: "guest", identity: "episode", generation: "call", member: 2 };
  const lines: Array<{ key: string; words: string; job: string; valid(): boolean }> = [];
  const outcomes: ExchangeOutcome[] = [];
  const answers: SpokenChoice[] = [];
  const env = { private: false, refusePlayback: false, refuseCommit: false, throwCommit: false, reviews: [review] };
  const exchange = new ConversationQuestions({
    owner: {
      privateAnnouncements: () => env.private,
      forSession: () => env.reviews,
      commit(answer) {
        if (env.throwCommit) throw new Error("Review write failed");
        if (env.refuseCommit || review.status !== "pending") return false;
        answers.push(answer);
        review.status = "answered";
        exchange.revalidate();
        return true;
      },
    },
    target: () => target, nowUs: hostNowUs ?? now, changed() {},
    say(words, key, valid) {
      if (env.refusePlayback) {
        env.refusePlayback = false; // Refuse one admission, leaving the fallback audible.
        return false;
      }
      lines.push({ words, key, valid, job: "job-" + lines.length });
      return true;
    },
    terminal: event => outcomes.push(event),
  });
  t.after(() => exchange.retire());
  const last = () => lines.at(-1)!;
  function event(outcome: PlaybackObservation["outcome"], line = last()) {
    const atUs = now();
    exchange.playback({ generation: target.generation, eventKey: line.key, jobId: line.job, atUs, outcome });
    return atUs;
  }
  function play() {
    event("started");
    event("finished");
  }
  function capture(text: string, interruptedJob?: string, pressedAtUs = now()) {
    return { ...target, listener: "mic", pressedAtUs, interruptedJob, onsetUs: pressedAtUs,
      utterance: { id: String(pressedAtUs), text, backend: "fluidaudio", capturedAt: 10, words: [] } } satisfies ConversationTurn;
  }
  async function say(words: string | ConversationTurn) {
    assert.equal(exchange.accept(typeof words === "string" ? capture(words) : words), true);
    await new Promise(resolve => setImmediate(resolve));
  }
  return { exchange, env, target, lines, last, outcomes, answers, event, play, capture, say, review };
}

test("guest requires fresh physical onset after the complete question, then a separate yes after readback starts", async t => {
  const { exchange, review, event, capture, say, lines, answers, last, outcomes } = fixture(t);
  const held = capture("Green");
  assert.ok(exchange.offer(review));
  assert.match(last().words, /Finch, ensemble member 2/);
  event("started");
  const selection = capture("Blue");
  event("finished");
  await say(held);
  await say(selection);
  assert.equal(lines.length, 1);
  await say("Deep green");
  assert.match(last().words, /Your answer is Deep green/);
  const early = capture("yes", last().job);
  await say("yes");
  event("started");
  await say(early);
  await say("yes");
  assert.equal(answers.length, 0);
  const yes = capture("Yes.", last().job);
  event("stopped");
  assert.equal(answers.length, 0);
  await say(yes);
  await say(yes);
  assert.deepEqual(answers, [{ reviewId: review.id, text: "Deep green", selections: null }]);
  assert.deepEqual(outcomes.map(o => o.result), ["submitted"]);
});

test("naturally finished readback accepts only the verified overlapping onset without a playback interruption", async t => {
  const { exchange, review, event, capture, say, answers, last, play } = fixture(t);
  assert.ok(exchange.offer(review));
  play();
  await say("Green");
  event("started");
  const unrelated = capture("yes");
  const overlap = capture("yes");
  event("finished");
  exchange.readbackOverlap(unrelated.onsetUs, "other job");
  await say(unrelated);
  assert.equal(answers.length, 0);
  exchange.readbackOverlap(overlap.onsetUs, last().job);
  await say(overlap);
  assert.deepEqual(answers, [{ reviewId: review.id, text: "Green", selections: null }]);
});

test("Yes is a choice before it can be confirmation, correction fences delayed recognition and stale jobs", async t => {
  const { exchange, review, last, play, say, event, capture, answers } = fixture(t, question(["Yes", "Green"]));
  exchange.offer(review);
  play();
  play();
  await say("Yes");
  assert.match(last().words, /answer is Yes/);
  const original = last();
  event("started");
  const correction = capture("No, use Green", original.job);
  const delayed = capture("yes", original.job);
  event("stopped");
  await say(correction);
  assert.match(last().words, /answer is Green/);
  assert.ok(!original.valid());
  event("finished", original);
  play();
  await say(delayed);
  assert.equal(answers.length, 0);
  await say("yes");
  assert.deepEqual(answers[0]?.selections, [{ decisionId: "q", selected: ["o1"], other: null }]);
});

test("interrupted question repeats, discussion and ambiguity stay bound, an explicit Other uses the owner", async t => {
  const { exchange, review, lines, last, event, say, play, answers } = fixture(t, question(["Red", "Blue"]));
  exchange.offer(review);
  event("started");
  event("stopped");
  assert.equal(last().words, lines[0]!.words);
  for (const words of ["Let's discuss", "What are my options?", "Red or Blue", "Option C"]) {
    play();
    if (last().words.includes("asks,")) play(); // discussion cue, question, then options
    play();
    await say(words);
    assert.equal(exchange.projection?.phase, "asking");
  }
  play();
  play();
  await say("My answer is Amber");
  play();
  await say("yes");
  assert.equal(answers[0]?.selections?.[0]?.other, "Amber");
});

test("the first two interruptions repeat the question and the third dismisses it exactly once", t => {
  const { exchange, review, event, lines, last, outcomes, answers } = fixture(t);
  assert.ok(exchange.offer(review));
  const prompt = last().words;
  for (let stops = 1; stops <= 2; stops++) {
    event("started");
    event("stopped");
    assert.equal(lines.length, stops + 1);
    assert.equal(last().words, prompt);
    assert.equal(exchange.projection?.phase, "asking");
    assert.equal(outcomes.length, 0);
  }
  const finalAttempt = last();
  event("started");
  event("stopped");
  assert.equal(exchange.projection, undefined);
  assert.deepEqual(outcomes, [{ sessionId: review.sessionId, reviewId: review.id, generation: "call", result: "dismissed" }]);
  event("stopped", finalAttempt);
  assert.equal(outcomes.length, 1);
  assert.deepEqual(lines.map(line => line.words), [prompt, prompt, prompt, "Please answer in your inbox."]);
  assert.equal(review.status, "pending");
  assert.equal(answers.length, 0);
});

test("a stop, echo or wrong job cannot assent, silence expires without a default", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { exchange, review, last, play, say, event, capture, answers, outcomes } = fixture(t);
  exchange.offer(review);
  play();
  await say("Green");
  event("started");
  const echo = capture(last().words, last().job);
  event("stopped");
  await say(capture("yes", "other job"));
  await say("yes");
  await say(echo);
  t.mock.timers.tick(90_001);
  assert.equal(answers.length, 0);
  assert.equal(review.status, "pending");
  assert.equal(outcomes[0]?.result, "expired");
  assert.equal(exchange.projection, undefined);
});

for (const cause of ["manual", "edit", "changed", "replaced", "identity", "privacy", "exit", "cancel", "no"]) {
  test(cause + " during readback cannot spend a delayed yes or announce success", async t => {
    const f = fixture(t);
    const { exchange, review, play, say, capture, answers, lines, env } = f;
    exchange.offer(review);
    play();
    await say("Green");
    play();
    const late = capture("yes");
    switch (cause) {
      case "manual": review.status = "answered"; break;
      case "edit": assert.ok(exchange.cancel({ scope: "exchange", exchangeId: exchange.projection!.id, reviewId: review.id })); break;
      case "changed": review.body = "Changed"; break;
      case "replaced": env.reviews = [{ ...review, id: "other" }]; break;
      case "identity": f.target.identity = "different"; break;
      case "privacy": env.private = true; break;
      case "exit": exchange.retire(); break;
      case "cancel": case "no": await say(cause); break;
    }
    await say(late);
    assert.equal(answers.length, 0);
    assert.equal(exchange.projection, undefined);
    assert.equal(lines.some(line => line.words === "Answer sent."), false);
  });
}

test("protected, ambiguous, unsafe or unrelated questions never open an exchange", t => {
  const { exchange, review, env, lines } = fixture(t);
  for (const patch of [
    { snoozable: false }, { kind: "plan-decisions" }, { sessionId: "another" }, { status: "answered" },
    { goalAmendment: {} }, { intentProposal: {} }, { standingApprovalEligible: true },
    { body: "[workflow-recovery:run]" }, { question: "Approve the deployment?" },
    { question: "What is your password?" }, question(["Red", "red."]),
    { decisions: [...question(["Yes"]).decisions!, ...question(["No"]).decisions!] },
  ]) {
    const candidate = { ...review, ...patch } as ReviewItem;
    env.reviews = [candidate];
    assert.equal(exchange.offer(candidate), false);
  }
  assert.equal(lines.length, 0);
});

test("“Which backup for permanent destruction?” and unfamiliar purposes stay manual before playback or submission", t => {
  const { exchange, env, review, lines, capture, answers, outcomes } = fixture(t);
  const options = [{ label: "First" }, { label: "Last" }];
  for (const prompt of [
    "Which backup for permanent destruction?",
    "Which backup for disposal?",
    "Which backup should I use for destruction?",
    "Which backup for disposal should I display?",
    "Which backup for comparison and disposal?",
    "Which backup for display? Purge everything else.",
    "Which backup slated for incineration?",
    "Select the backup for disposal.",
    "What should I call the build for destruction?",
  ]) {
    for (const choices of [options, undefined]) {
      const candidate = { ...review, ...requestInputReview({ question: prompt, options: choices }) };
      env.reviews = [candidate];
      assert.equal(exchange.offer(candidate), false, prompt);
      assert.equal(exchange.projection, undefined);
      assert.equal(exchange.accept(capture("First")), false);
      assert.equal(exchange.accept(capture("yes")), false);
      assert.equal(candidate.status, "pending");
    }
  }
  assert.deepEqual(lines, []);
  assert.deepEqual(answers, []);
  assert.deepEqual(outcomes, []);
});

test("“Which database should I drop?” stays manual before playback, while the same choices allow a display preference", async t => {
  const options = [{ label: "Production" }, { label: "Staging" }];
  const review = { ...question(), ...requestInputReview({ question: "Which database should I display?", options }) };
  const destructive = { ...review, ...requestInputReview({ question: "Which database should I drop?", options }), id: "drop" };
  const { exchange, env, lines, capture, answers, outcomes, play, say, last } = fixture(t, review);
  env.reviews.push(destructive);
  assert.equal(exchange.offer(destructive), false);
  assert.equal(exchange.projection, undefined);
  assert.equal(exchange.accept(capture("Production")), false);
  assert.equal(exchange.accept(capture("yes")), false);
  assert.equal(lines.length, 0);
  assert.equal(answers.length, 0);
  assert.equal(outcomes.length, 0);
  assert.ok(exchange.offer(review));
  assert.equal(exchange.offer(destructive), false);
  play();
  play();
  await say("Production");
  assert.match(last().words, /Your answer is Production/);
  play();
  assert.equal(answers.length, 0);
  await say("yes");
  assert.deepEqual(answers.map(answer => [answer.reviewId, answer.text]), [[review.id, "Production"]]);
  assert.equal(exchange.projection, undefined);
  assert.equal(destructive.status, "pending");
});

test("Which action with Format disk and Keep disk stays manual before playback or queueing", t => {
  const { exchange, env, review, capture, answers, lines, outcomes, target } = fixture(t);
  const disk = { ...review, id: "disk", ...requestInputReview({ question: "Which action?",
    options: [{ label: "Format disk" }, { label: "Keep disk" }] }) };
  env.reviews.push(disk);
  assert.equal(exchange.offer(disk), false);
  assert.equal(exchange.projection, undefined);
  assert.equal(exchange.accept(capture("Format disk")), false);
  assert.equal(exchange.accept(capture("yes")), false);
  assert.equal(lines.length, 0);
  assert.equal(answers.length, 0);
  assert.equal(outcomes.length, 0);
  assert.ok(exchange.offer(review));
  assert.equal(exchange.offer(disk), false);
  assert.ok(exchange.cancel({ scope: "review", generation: target.generation, reviewId: review.id }));
  assert.equal(exchange.projection, undefined);
  assert.equal(disk.status, "pending");
});

test("one action or ambiguous option keeps the whole choice manual even under a value question", t => {
  const { exchange, env, review, lines } = fixture(t);
  for (const options of [
    [{ label: "Blue" }, { label: "Format disk" }],
    [{ label: "Format Disk" }, { label: "Blue" }],
    [{ label: "Green" }, { label: "Blue and format disk" }],
    [{ label: "Green" }, { label: "Rotate credentials" }],
    [{ label: "Shred" }, { label: "Keep" }],
    [{ label: "Blue" }, { label: "Green", detail: "Format disk" }],
    [{ label: "Blue" }, { label: "Green", detail: "Reinitialize the volume." }],
  ]) {
    for (const prompt of ["Which option?", "Do you prefer dark mode?"]) {
      const candidate = { ...review, ...requestInputReview({ question: prompt, options }) };
      env.reviews = [candidate];
      assert.equal(exchange.offer(candidate), false, JSON.stringify({ prompt, options }));
      assert.equal(exchange.projection, undefined);
      assert.equal(candidate.status, "pending");
    }
  }
  assert.equal(lines.length, 0);
});

test("“Reinitialize the selected database.” and formatting instructions keep Production and Staging pending without playback or submission", t => {
  const options = [{ label: "Production" }, { label: "Staging" }];
  const { exchange, env, review, lines, capture, answers, outcomes } = fixture(t);
  for (const context of [
    "Reinitialize the selected database.",
    "Please **reinitialise** the chosen one.",
    "The selected database will be displayed.\n\nShred both copies.",
    "Repurpose whichever one I select.",
    "The selected database will be formatted",
    "Format the selected database.",
    "I will reformat the selected database.",
    "The selected database will be reinitialized.",
    "The selected database will be reinitialized and then be displayed.",
    "I'll reinitialize the selected database.",
  ]) {
    const candidate = { ...review, ...requestInputReview({ question: "Which database?", options, context }) };
    env.reviews = [candidate];
    assert.equal(exchange.offer(candidate), false, context);
    assert.equal(exchange.projection, undefined);
    assert.equal(exchange.accept(capture("Production")), false);
    assert.equal(exchange.accept(capture("yes")), false);
    assert.equal(candidate.status, "pending");
  }
  assert.deepEqual(lines, []);
  assert.deepEqual(answers, []);
  assert.deepEqual(outcomes, []);
  const display = { ...review, ...requestInputReview({ question: "Which database?", options,
    context: "The selected database will be displayed." }) };
  env.reviews = [display];
  assert.ok(exchange.offer(display));
});

function frameworkChoice() {
  return { ...question(), ...requestInputReview({ question: "Which framework should I use?", options: [
    { label: "Vue", detail: "Progressive framework." },
    { label: "Next.js", detail: "React framework with server-side rendering." },
  ] }) };
}

for (const utterance of ["Next.js", "Use Next dot J S", "Next JS", "option B"]) {
  test("Next.js with descriptive details stays pending through readback and resolves after a separate yes via " + utterance, async t => {
    const { exchange, review, play, say, last, answers, outcomes } = fixture(t, frameworkChoice());
    assert.ok(exchange.offer(review));
    play();
    assert.equal(last().words, "Options, A, Vue. B, Next dot J S.");
    play();
    await say(utterance);
    assert.equal(last().words, "Your answer is Next dot J S. Say yes to send.");
    play();
    assert.equal(review.status, "pending");
    assert.equal(answers.length, 0);
    await say("yes");
    assert.deepEqual(answers, [{ reviewId: review.id, text: "Next.js",
      selections: [{ decisionId: "q", selected: ["o1"], other: null }] }]);
    assert.equal(review.status, "answered");
    assert.deepEqual(outcomes.map(o => o.result), ["submitted"]);
  });
}

test("framework discussion speaks Progressive framework and Next.js details before accepting Vue", async t => {
  const { exchange, review, play, say, last, answers } = fixture(t, frameworkChoice());
  assert.ok(exchange.offer(review));
  play();
  play();
  await say("Let's discuss");
  play();
  assert.equal(last().words, "Vue, Progressive framework.");
  play();
  assert.equal(last().words, "Next dot J S, React framework with server-side rendering.");
  play();
  play();
  await say("Vue");
  assert.equal(last().words, "Your answer is Vue. Say yes to send.");
  play();
  assert.equal(review.status, "pending");
  await say("yes");
  assert.deepEqual(answers.map(a => a.text), ["Vue"]);
});

test("dotted software labels do not authorize a link, private name, action or disguised instruction", t => {
  const { exchange, env, lines, answers } = fixture(t);
  for (const option of [
    { label: "internal.example.com" }, { label: "private.js" }, { label: "Next.js.example.com" },
    { label: "Next.js", detail: "Progressive framework. Rotate the keys." },
    { label: "Next.js", detail: "Deploy framework." },
    { label: "Next.js", detail: "Reinitialize the selected database." },
  ]) {
    const review = frameworkChoice();
    Object.assign(review.decisions![0]!.options[1]!, option);
    env.reviews = [review];
    assert.equal(exchange.offer(review), false, JSON.stringify(option));
    assert.equal(review.status, "pending");
  }
  assert.deepEqual(lines, []);
  assert.deepEqual(answers, []);
});

test("a technical preference cannot authorize deployment or an action in the context, label or detail", t => {
  const options = [{ label: "React" }, { label: "Vue" }];
  const { exchange, env, review, lines, answers } = fixture(t);
  for (const ask of [
    { question: "Which framework should I deploy?", options },
    { question: "Which framework should I use?", context: "Promote the selected one to production.", options },
    { question: "Which framework should I use?", options: [{ label: "React" }, { label: "Rotate credentials" }] },
    { question: "Which framework should I use?", options: [{ label: "React" }, { label: "Vue", detail: "Publish the app." }] },
    { question: "Which action should I use?", options },
  ]) {
    const candidate = { ...review, ...requestInputReview(ask) };
    env.reviews = [candidate];
    assert.equal(exchange.offer(candidate), false, JSON.stringify(ask));
    assert.equal(exchange.projection, undefined);
    assert.equal(candidate.status, "pending");
  }
  assert.deepEqual(lines, []);
  assert.deepEqual(answers, []);
});

test("requests for names cannot turn an action label into an ordinary choice", t => {
  const { exchange, env, review, lines } = fixture(t);
  for (const [prompt, first, second] of [
    ["Which city?", "Boston", "Format Disk"],
    ["Which city?", "Boston", "Rotate Credentials"],
    ["Which city?", "Boston", "Seattle and reinitialize it"],
    ["Which operation?", "Boston", "Seattle"],
    ["Which country?", "Canada", "Format Disk"],
    ["Which country?", "Canada", "Canada and format the disk"],
    ["Which country?", "Canada", "Shred"],
  ] as const) {
    const candidate = { ...review, ...requestInputReview({ question: prompt,
      options: [{ label: first }, { label: second }] }) };
    env.reviews = [candidate];
    assert.equal(exchange.offer(candidate), false, second);
    assert.equal(candidate.status, "pending");
  }
  assert.equal(lines.length, 0);
});

for (const [prompt, first, second] of [
  ["Which color?", "Light blue", "Dark green"],
  ["Which backup for comparison?", "First", "Last"],
  ["Which backup should I display?", "First", "Last"],
  ["Which database should I use?", "Postgres", "SQLite"],
  ["Which country?", "United States", "Canada"],
  ["Which country?", "Canada", "United States"],
  ["Which country should I use?", "Japan", "South Africa"],
  ["Which city?", "Boston", "Seattle"],
  ["Which city should I use?", "Seattle", "Boston"],
  ["Which city do you prefer?", "Lisbon", "Toronto"],
  ["Which city?", "New York", "San Francisco"],
  ["Which language?", "Danish", "Portuguese"],
  ["Which framework should I use?", "React", "Vue"],
  ["Which UI library do you prefer?", "Preact", "Solid"],
  ["Which package manager should we use?", "npm", "pnpm"],
  ["Which bundler?", "Vite", "Rollup"],
] as const) {
  test("ordinary values " + first + " and " + second + " play in order and require separate confirmation", async t => {
    const review = { ...question(), ...requestInputReview({ question: prompt, options: [{ label: first }, { label: second }] }) };
    const { exchange, play, say, last, answers } = fixture(t, review);
    assert.ok(exchange.offer(review));
    play();
    assert.equal(last().words, "Options, A, " + first + ". B, " + second + ".");
    play();
    await say("Use " + second);
    assert.equal(last().words, "Your answer is " + second + ". Say yes to send.");
    play();
    assert.equal(review.status, "pending");
    assert.equal(answers.length, 0);
    await say("yes");
    assert.equal(review.status, "answered");
    assert.deepEqual(answers.map(answer => answer.text), [second]);
    assert.deepEqual(answers[0]?.selections, [{ decisionId: "q", selected: ["o1"], other: null }]);
  });
}

test("destructive choices and unknown operations stay manual across prompts, context, labels and details", t => {
  const options = [{ label: "Production" }, { label: "Staging" }];
  const { exchange, review, env, lines } = fixture(t);
  for (const ask of [
    { question: "Which database should we decommission?", options },
    { question: "Which workspace should I sunset?", options },
    { question: "Which workspace are we sunsetting?", options },
    { question: "Which table should be truncated?", options },
    { question: "Pick a workspace to sunset.", options },
    { question: "Which database?", context: "The selected database will be dropped.", options },
    { question: "Which action?", options: [{ label: "Drop Production" }, { label: "Keep both" }] },
    { question: "Which approach?", options: [{ label: "Clean", detail: "Truncate the table." }, { label: "Keep" }] },
  ]) {
    const candidate = { ...review, ...requestInputReview(ask) };
    env.reviews = [candidate];
    assert.equal(exchange.offer(candidate), false, ask.question);
    assert.equal(exchange.projection, undefined);
    assert.equal(candidate.status, "pending");
  }
  assert.equal(lines.length, 0);
});

test("protected actions in request_input questions, context or choices stay manual even with Yes and No", t => {
  const { exchange, review, env, lines, answers } = fixture(t);
  const options = [{ label: "Yes" }, { label: "No" }];
  for (const ask of [
    { question: "Is it okay to merge this pull request?", options },
    { question: "Ready for me to deploy?", options },
    { question: "Is it OK if I change the access rules?", options },
    { question: "Can we make this workspace public?", options },
    { question: "Could I invite a new administrator?", options },
    { question: "Should we allow external users?", options },
    { question: "Would you like me to share the private file?", options },
    { question: "Which choice?", context: "May I change the access rules?", options },
    { question: "Which choice?", context: "This will delete the backup.", options },
    { question: "Which choice?", options: [{ label: "Publish" }, { label: "Wait" }] },
    { question: "Which choice?", options: [{ label: "Yes", detail: "Merge the PR." }, { label: "No" }] },
    { question: "Which approach?", options: [{ label: "Clean", detail: "Wipe the database." }, { label: "Keep" }] },
    { question: "Do you prefer a fresh start?", context: "Selecting Yes will wipe the database.", options },
    { question: "Which way should we go?", options },
  ]) {
    const candidate = { ...review, ...requestInputReview(ask), workflowDecisionEligible: true };
    env.reviews = [candidate];
    assert.equal(exchange.offer(candidate), false, ask.question);
    assert.equal(exchange.projection, undefined);
    assert.equal(candidate.status, "pending");
  }
  assert.equal(lines.length, 0);
  assert.equal(answers.length, 0);
});

for (const prompt of [
  "Is it alright to wipe the database?",
  "Would it be acceptable to retire the old workspace?",
  "Do I have your blessing to rotate the keys?",
  "Would you prefer that I empty the archive?",
  "Would you like the old workspace retired?",
  "Do you want to empty the archive?",
]) {
  test("“" + prompt + "” stays manual with or without Yes/No options", t => {
    for (const options of [[{ label: "Yes" }, { label: "No" }], undefined]) {
      const review = { ...question(), ...requestInputReview({ question: prompt, options }) };
      const { exchange, lines, answers, capture } = fixture(t, review);
      assert.equal(exchange.offer(review), false);
      assert.equal(exchange.projection, undefined);
      assert.equal(exchange.accept(capture("Yes")), false);
      assert.equal(exchange.accept(capture("Yes")), false);
      assert.equal(lines.length, 0);
      assert.equal(answers.length, 0);
      assert.equal(review.status, "pending");
    }
  });
}

test("“May I change the access rules?” stays manual while an ordinary Yes or No preference can be confirmed", async t => {
  const review = { ...question(), ...requestInputReview({ question: "Do you prefer dark mode?",
    options: [{ label: "Yes" }, { label: "No" }] }) };
  const { exchange, play, say, answers, env, lines } = fixture(t, review);
  const approval = { ...review, id: "access", ...requestInputReview({ question: "May I change the access rules?",
    options: [{ label: "Yes" }, { label: "No" }] }) };
  env.reviews.push(approval);
  assert.equal(exchange.offer(approval), false);
  assert.equal(lines.length, 0);
  assert.ok(exchange.offer(review));
  play();
  play();
  await say("Yes");
  play();
  assert.equal(review.status, "pending");
  await say("yes");
  assert.deepEqual(answers.map(answer => [answer.reviewId, answer.text]), [[review.id, "Yes"]]);
  assert.equal(approval.status, "pending");
});

test("a direct Yes/No preference allows a spoken No followed by separate confirmation", async t => {
  const review = { ...question(), ...requestInputReview({ question: "Would you like larger text?",
    options: [{ label: "No" }, { label: "Yes" }] }) };
  const { exchange, play, say, answers, last } = fixture(t, review);
  assert.ok(exchange.offer(review));
  play();
  play();
  await say("No");
  assert.match(last().words, /Your answer is No/);
  assert.equal(review.status, "pending");
  play();
  await say("Yes");
  assert.deepEqual(answers.map(answer => answer.text), ["No"]);
});

test("filing order survives duplicate delivery and dismissal keeps the first item pending", async t => {
  const { exchange, review, env, lines, say } = fixture(t);
  const second = { ...review, id: "two", ...requestInputReview({ question: "Which size?" }) };
  env.reviews.push(second);
  for (const q of [review, second, review]) assert.ok(exchange.offer(q));
  assert.equal(lines.length, 1);
  await say("cancel");
  assert.equal(review.status, "pending");
  assert.equal(exchange.projection?.reviewId, second.id);
  assert.match(lines.at(-1)!.words, /Which size/);
});

test("editing a queued question withdraws only its own filing in this generation", async t => {
  const { exchange, review, env, target, lines, say } = fixture(t);
  const second = { ...review, id: "two", ...requestInputReview({ question: "Which size?" }) };
  env.reviews.push(second);
  exchange.offer(review);
  exchange.offer(second);
  assert.ok(!exchange.cancel({ scope: "review", generation: "prior call", reviewId: second.id }));
  assert.ok(!exchange.cancel({ scope: "exchange", exchangeId: target.generation, reviewId: second.id }));
  assert.ok(exchange.cancel({ scope: "review", generation: target.generation, reviewId: second.id }));
  assert.equal(exchange.projection?.reviewId, review.id);
  await say("cancel");
  assert.equal(exchange.projection, undefined);
  assert.ok(!lines.some(l => l.words.includes("Which size")));
});

test("an edit before the snapshot can withdraw the newly active review only in the matching call", async t => {
  const { exchange, review, target, play, say, outcomes, answers } = fixture(t);
  assert.ok(exchange.offer(review));
  play();
  await say("Green");
  play();
  const active = exchange.projection!;
  assert.equal(exchange.cancel({ scope: "review", generation: active.id, reviewId: review.id }), false);
  assert.equal(exchange.cancel({ scope: "exchange", exchangeId: target.generation, reviewId: review.id }), false);
  assert.equal(exchange.cancel({ scope: "review", generation: "old", reviewId: review.id }), false);
  assert.deepEqual(exchange.projection, active);
  assert.ok(exchange.cancel({ scope: "review", generation: target.generation, reviewId: review.id }));
  assert.equal(exchange.projection, undefined);
  assert.deepEqual(outcomes.map(o => o.result), ["dismissed"]);
  assert.equal(review.status, "pending");
  assert.equal(answers.length, 0);
});

test("a stale exchange id or mismatched review id cannot cancel the current spoken proposal", async t => {
  const { exchange, review, play, say, last, answers, outcomes } = fixture(t);
  assert.ok(exchange.offer(review));
  const staleId = exchange.projection!.id;
  assert.ok(exchange.cancel({ scope: "exchange", exchangeId: staleId, reviewId: review.id }));
  assert.ok(exchange.offer(review));
  play();
  await say("Green");
  const readback = last();
  play();
  const current = exchange.projection!;
  assert.notEqual(current.id, staleId);
  assert.equal(current.phase, "confirming");
  assert.equal(exchange.cancel({ scope: "exchange", exchangeId: staleId, reviewId: review.id }), false);
  assert.equal(exchange.cancel({ scope: "exchange", exchangeId: current.id, reviewId: "other-review" }), false);
  assert.deepEqual(exchange.projection, current);
  assert.ok(readback.valid());
  assert.equal(review.status, "pending");
  assert.equal(answers.length, 0);
  assert.deepEqual(outcomes.map(o => o.result), ["dismissed"]);
  await say("yes");
  assert.deepEqual(answers, [{ reviewId: review.id, text: "Green", selections: null }]);
  assert.equal(review.status, "answered");
  assert.deepEqual(outcomes.map(o => o.result), ["dismissed", "submitted"]);
});

test("a discussion reads only safe details and never submits or reuses a previous yes window", async t => {
  const review = question(["Blue", "Green"]);
  review.decisions![0]!.options[0]!.detail = "Matches the logo.";
  const { exchange, play, say, last, answers } = fixture(t, review);
  exchange.offer(review);
  play();
  play();
  await say("Blue");
  play();
  await say("Let's discuss");
  play();
  assert.equal(last().words, "Blue, Matches the logo.");
  play();
  play();
  await say("yes");
  assert.equal(answers.length, 0);
  assert.equal(exchange.projection?.phase, "asking");
});

test("a readback echo, sensitive or oversized text cannot be used as confirmation", async t => {
  const { exchange, review, play, say, event, capture, last, lines, answers } = fixture(t);
  exchange.offer(review);
  play();
  await say("Green");
  event("started");
  const echo = capture(last().words, last().job);
  event("stopped");
  await say(echo);
  assert.equal(exchange.projection?.phase, "asking");
  for (const words of ["API key", "blue ".repeat(35)]) {
    play();
    await say(words);
    assert.equal(exchange.projection?.phase, "asking");
  }
  assert.equal(answers.length, 0);
  assert.ok(!lines.some(l => /API key|blue blue/u.test(l.words)));
});

for (const failure of ["refused question", "refused readback", "failed question", "failed readback", "refused commit", "throwing commit"]) {
  test(failure + " ends once as failed and leaves the inbox answerable", async t => {
    const { exchange, env, review, event, play, say, last, lines, answers, outcomes } = fixture(t);
    env.refusePlayback = failure === "refused question";
    assert.ok(exchange.offer(review));
    if (failure === "failed question") {
      event("started");
      event("failed");
    } else if (failure !== "refused question") {
      play();
      env.refusePlayback = failure === "refused readback";
      await say("Green");
      if (failure === "failed readback") {
        event("started");
        event("failed");
      } else if (failure.endsWith("commit")) {
        play();
        env.refuseCommit = failure === "refused commit";
        env.throwCommit = failure === "throwing commit";
        await say("yes");
      }
    }
    assert.deepEqual(outcomes, [{ sessionId: review.sessionId, reviewId: review.id, generation: "call", result: "failed" }]);
    assert.equal(exchange.projection, undefined);
    assert.equal(review.status, "pending");
    assert.equal(review.response, null);
    assert.equal(answers.length, 0);
    assert.ok(!lines.some(line => line.words === "Answer sent."));
    // A failed player cannot deliver a fallback. A refused job or write can.
    if (failure.startsWith("failed")) assert.ok(!last().valid());
    else assert.equal(last().words, "Please answer in your inbox.");
  });
}

test("question completion is exclusive, authenticated readback interruption is inclusive", async t => {
  const { exchange, review, event, capture, say, lines, answers, last, outcomes } = fixture(t);
  exchange.offer(review);
  event("started");
  const finished = event("finished");
  await say(capture("Blue", undefined, finished));
  assert.equal(lines.length, 1);
  assert.equal(exchange.projection?.phase, "listening");
  await say("Green");
  assert.match(last().words, /answer is Green/);
  const start = event("started");
  const yes = capture("yes", last().job, start);
  event("stopped");
  assert.equal(answers.length, 0);
  await say(yes);
  assert.deepEqual(answers.map(answer => answer.text), ["Green"]);
  assert.deepEqual(outcomes.map(outcome => outcome.result), ["submitted"]);
});

test("pending through 89,999 ms, expires at 90,000 ms and discards an in-flight yes", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { exchange, review, play, capture, say, answers, outcomes, last } = fixture(t);
  exchange.offer(review);
  play();
  await say("Green");
  const readback = last();
  play();
  t.mock.timers.tick(89_999);
  assert.equal(exchange.projection?.phase, "confirming");
  assert.ok(readback.valid());
  assert.equal(review.status, "pending");
  assert.equal(outcomes.length, 0);
  const delayed = capture("yes");
  t.mock.timers.tick(1);
  assert.equal(exchange.projection, undefined);
  assert.ok(!readback.valid());
  assert.deepEqual(outcomes.map(o => o.result), ["expired"]);
  await say(delayed);
  assert.equal(review.status, "pending");
  assert.equal(answers.length, 0);
});

for (const elapsedUs of [89_999_999, 90_000_000, 90_000_001]) {
  test("confirmation at " + elapsedUs + " microseconds checks the host deadline before the timer runs", async t => {
    t.mock.timers.enable({ apis: ["setTimeout"] });
    let host = 100;
    const { exchange, review, play, say, capture, answers, outcomes, last } = fixture(t, question(), () => host);
    assert.ok(exchange.offer(review));
    play();
    await say("Green");
    play();
    const yes = capture("yes");
    host += elapsedUs;
    assert.equal(exchange.projection?.phase, "confirming");
    await say(yes);
    assert.equal(exchange.projection, undefined);
    const expired = elapsedUs >= 90_000_000;
    assert.deepEqual(answers.map(answer => answer.text), expired ? [] : ["Green"]);
    assert.equal(review.status, expired ? "pending" : "answered");
    assert.equal(last().words, expired ? "Please answer in your inbox." : "Answer sent.");
    t.mock.timers.tick(90_000);
    assert.deepEqual(outcomes.map(o => o.result), [expired ? "expired" : "submitted"]);
  });
}

for (const count of [0, 1, 2, 3, 4, 11, 12, 13]) {
  test(count + " options respect the twelve-choice limit and complete groups of three before listening", async t => {
    const labels = Array.from({ length: count }, (_, i) => "Color " + (i + 1));
    const review = question(count ? labels : ["placeholder"]);
    // An empty structured decision differs from an open question with no decision.
    if (!count) review.decisions![0]!.options = [];
    const { exchange, lines, event, play, last, say, capture, answers } = fixture(t, review);
    if (!count || count > 12) {
      assert.equal(exchange.offer(review), false);
      assert.equal(lines.length, 0);
      assert.equal(exchange.projection, undefined);
      return;
    }
    assert.ok(exchange.offer(review));
    play();
    const groups = Math.ceil(count / 3);
    for (let group = 0; group < groups; group++) {
      const offset = group * 3;
      const expected = labels.slice(offset, offset + 3).map((label, i) =>
        String.fromCharCode(65 + offset + i) + ", " + label);
      assert.equal(last().words, "Options, " + expected.join(". ") + ".");
      event("started");
      const early = capture("Option A");
      await say("Option A");
      assert.equal(exchange.projection?.phase, "asking");
      event("finished");
      await say(early);
    }
    assert.equal(lines.length, 1 + groups);
    assert.equal(exchange.projection?.phase, "listening");
    await say("Option A");
    assert.match(last().words, /Your answer is Color 1\./);
    assert.equal(review.status, "pending");
    assert.equal(answers.length, 0);
  });
}

for (const waiting of [9, 10, 11]) {
  test(waiting + " waiting questions preserve the active one and admit at most ten in order", t => {
    const { exchange, env, review, outcomes, lines } = fixture(t);
    assert.ok(exchange.offer(review));
    for (let i = 1; i <= waiting; i++) {
      const queued = { ...review, id: "waiting-" + i, ...requestInputReview({ question: "Which color for room " + i + "?" }) };
      env.reviews.push(queued);
      assert.equal(exchange.offer(queued), i <= 10);
    }
    assert.equal(lines.length, 1);
    const accepted = env.reviews.slice(0, 11);
    for (const item of accepted) {
      const active = exchange.projection!;
      assert.equal(active.reviewId, item.id);
      assert.ok(exchange.cancel({ scope: "exchange", exchangeId: active.id, reviewId: item.id }));
    }
    assert.deepEqual(outcomes.map(o => o.reviewId), accepted.map(q => q.id));
    assert.equal(exchange.projection, undefined);
    assert.ok(env.reviews.every(q => q.status === "pending"));
  });
}
