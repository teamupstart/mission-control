import assert from "node:assert/strict";
import test from "node:test";
import {
  REPO_SETUP_LINE_MAX_COLUMNS,
  REPO_SETUP_REASONS,
  RepoSetupChangedEventSchema,
  RepoSetupRefusalSchema,
  repoSetupCopy,
  repoSetupReceipt,
  type RepoSetupReason,
} from "../src/shared/repo-setup.ts";
import { displayWidth } from "../src/shared/display-width.ts";

// The nudge's words (docs/repo-setup.md, "Words"): one shared function both surfaces show
// unchanged, and one receipt sentence for every outcome and refusal.

const columns = displayWidth;

test("one, two and three reasons are listed in tuple order after the repository name", () => {
  assert.equal(repoSetupCopy({ repoName: "api", reasons: ["no-agents-md"] }).line, "api is not set up for agents: no AGENTS.md");
  assert.equal(
    repoSetupCopy({ repoName: "api", reasons: ["no-memory-index", "no-agents-md"] }).line,
    "api is not set up for agents: no AGENTS.md · no memory index",
  );
  // Three reasons never fit 72 columns beside the name (27 for the lead, 46 for the list), so the
  // last folds into a count.
  assert.equal(
    repoSetupCopy({ repoName: "api", reasons: ["no-memory-index", "no-repo-facts", "no-agents-md"] }).line,
    "api is not set up for agents: no AGENTS.md · no repo facts · +1 more",
  );
});

test("the five fields carry the plan's wording", () => {
  const copy = repoSetupCopy({ repoName: "api", reasons: ["no-agents-md"] });
  assert.deepEqual({ ...copy, line: undefined }, {
    line: undefined,
    start: "Start agent setup",
    later: "Not now",
    laterHint: "Hide for 7 days",
    never: "Never for this repository",
  });
});

test("line never passes 72 columns: reasons fold into +N more, then the name is clipped", () => {
  const all = [...REPO_SETUP_REASONS] as RepoSetupReason[];
  const three: RepoSetupReason[] = ["no-agents-md", "no-repo-facts", "no-memory-index"];
  assert.equal(
    repoSetupCopy({ repoName: "mission-control", reasons: three }).line,
    "mission-control is not set up for agents: no AGENTS.md · +2 more",
  );
  const long = "a-repository-whose-directory-name-is-much-longer-than-any-terminal-row-allows";
  const clipped = repoSetupCopy({ repoName: long, reasons: ["no-agents-md", "no-memory-index"] }).line;
  assert.ok(clipped.endsWith("… is not set up for agents: no AGENTS.md · no memory index"), clipped);
  assert.equal(columns(clipped), REPO_SETUP_LINE_MAX_COLUMNS);
  for (const repoName of ["x", "api", "mission-control", long]) {
    for (let count = 1; count <= all.length; count++) {
      const line = repoSetupCopy({ repoName, reasons: all.slice(0, count) }).line;
      assert.ok(columns(line) <= REPO_SETUP_LINE_MAX_COLUMNS, `${columns(line)} columns: ${line}`);
      assert.ok(line.includes("no AGENTS.md"), "the first reason is always named");
    }
  }
});

test("a repository name of wide characters is measured by terminal columns", () => {
  const all = [...REPO_SETUP_REASONS] as RepoSetupReason[];
  const names = [
    "ミッションコントロール", // 11 characters, 22 columns
    "数据平台服务仓库数据平台服务仓库数据平台服务仓库", // 24 characters, 48 columns
    "🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀🚀",
    "👩‍💻-tools-👨‍👩‍👧‍👦-and-more-of-them-to-make-it-long-enough",
    "café-é-ü-combining-accents-are-zero-width-and-stay-whole",
  ];
  for (const repoName of names) {
    for (let count = 1; count <= all.length; count++) {
      const line = repoSetupCopy({ repoName, reasons: all.slice(0, count) }).line;
      assert.ok(columns(line) <= REPO_SETUP_LINE_MAX_COLUMNS, `${columns(line)} columns: ${line}`);
      assert.ok(line.includes("no AGENTS.md"), line);
      // A clipped name is a whole-grapheme prefix of the real one.
      const shown = line.slice(0, line.indexOf(" is not set up for agents"));
      const prefix = shown.endsWith("…") ? shown.slice(0, -1) : shown;
      assert.ok(repoName.startsWith(prefix), `${prefix} is a prefix of ${repoName}`);
    }
  }
  // 48 columns of CJK beside both reasons (57 columns) cannot fit: the name keeps 15 columns,
  // seven wide characters and the ellipsis, clipped at a character boundary.
  const wide = repoSetupCopy({ repoName: names[1]!, reasons: ["no-agents-md", "no-memory-index"] }).line;
  assert.equal(wide, "数据平台服务仓… is not set up for agents: no AGENTS.md · no memory index");
  assert.equal(columns(wide), 72);
  assert.ok(Array.from(wide).length < 72, "counted by code point it would look shorter than it draws");
});

test("a name of wide angle brackets is clipped by their two columns each", () => {
  const line = repoSetupCopy({ repoName: "\u2329".repeat(20), reasons: ["no-agents-md"] }).line;
  assert.ok(columns(line) <= REPO_SETUP_LINE_MAX_COLUMNS, `${columns(line)} columns: ${line}`);
});

test("a name with a tab, a newline or a terminal escape still gives one row of at most 72 columns", () => {
  const unsafe = /[\p{Cc}\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/u;
  assert.equal(
    repoSetupCopy({ repoName: "api\tv2", reasons: ["no-agents-md"] }).line,
    "api\\tv2 is not set up for agents: no AGENTS.md",
  );
  assert.equal(
    repoSetupCopy({ repoName: "two\nlines", reasons: ["no-agents-md"] }).line,
    "two\\nlines is not set up for agents: no AGENTS.md",
  );
  assert.equal(
    repoSetupCopy({ repoName: "red\u001b[31m", reasons: ["no-agents-md"] }).line,
    "red\\u001b[31m is not set up for agents: no AGENTS.md",
  );
  const all = [...REPO_SETUP_REASONS] as RepoSetupReason[];
  for (const repoName of [
    "\t".repeat(80), // 80 tabs: each one would advance the cursor up to eight columns
    "a\nb\rc\u0007d\u0000e\u007ff\u0085g",
    "name-with-\u202Ebidi\u2066override\u2069-and-more-text-to-be-long",
    `${"\n".repeat(30)}x`,
  ]) {
    for (let count = 1; count <= all.length; count++) {
      const line = repoSetupCopy({ repoName, reasons: all.slice(0, count) }).line;
      assert.doesNotMatch(line, unsafe, JSON.stringify(line));
      assert.ok(columns(line) <= REPO_SETUP_LINE_MAX_COLUMNS, `${columns(line)} columns: ${JSON.stringify(line)}`);
      assert.equal(columns(line), line.length, "an escaped line is plain text, one column a character");
    }
  }
});

test("a receipt writes out every character a terminal would act on", () => {
  const receipts = [
    repoSetupReceipt({ kind: "later", repoName: "a\nb" }),
    repoSetupReceipt({ kind: "existing", repoName: "api", task: { id: "t1", title: "Set up\u001b[2J" } }),
    repoSetupReceipt({ kind: "filed", repoName: "api", task: { id: "t1", title: "T" }, held: "held\tthere" }),
    repoSetupReceipt({ kind: "unavailable", repoName: "api", reason: "no\rgo" }),
  ];
  for (const receipt of receipts) assert.doesNotMatch(receipt, /\p{Cc}/u, JSON.stringify(receipt));
  assert.equal(receipts[0], "Not now: the agent setup note for a\\nb is hidden for 7 days.");
});

test("every outcome and refusal has one receipt, and a held filing names its hold", () => {
  const task = { id: "t1", title: "Set up agent context in api" };
  const receipts = [
    repoSetupReceipt({ kind: "filed", repoName: "api", task }),
    repoSetupReceipt({ kind: "filed", repoName: "api", task, held: "Enable Skills and the setup skill before starting an agent setup task" }),
    repoSetupReceipt({ kind: "existing", repoName: "api", task }),
    repoSetupReceipt({ kind: "later", repoName: "api" }),
    repoSetupReceipt({ kind: "never", repoName: "api" }),
    repoSetupReceipt({ kind: "reset", repoName: "api" }),
    repoSetupReceipt({ kind: "not-applicable", repoName: "api" }),
    repoSetupReceipt({ kind: "set-up", repoName: "api" }),
    repoSetupReceipt({ kind: "open-pr", repoName: "api", url: "https://github.com/o/api/pull/7" }),
    repoSetupReceipt({ kind: "no-commits", repoName: "api" }),
    repoSetupReceipt({ kind: "unavailable", repoName: "api", reason: "start is not available in this build" }),
  ];
  assert.equal(new Set(receipts).size, receipts.length, "each receipt is its own sentence");
  assert.equal(receipts[1], 'Filed "Set up agent context in api"; it is waiting in the backlog: Enable Skills and the setup skill before starting an agent setup task.');
  assert.equal(receipts[5], "Not now and Never are cleared for api.");
  assert.ok(receipts[8]!.endsWith("https://github.com/o/api/pull/7"));
  for (const receipt of receipts) {
    assert.doesNotMatch(receipt, /—/, "no em dash");
    assert.doesNotMatch(receipt, /Open Setup|Fix in Setup|Machine setup|mctl setup|setup check/, "no words of the other setup surfaces");
  }
  assert.doesNotMatch(receipts[5]!, /note|show/i, "Ask again never promises the note");
});

test("a refusal parses with its receipt", () => {
  const receipt = repoSetupReceipt({ kind: "unavailable", repoName: "api", reason: "start is not available in this build" });
  assert.equal(RepoSetupRefusalSchema.safeParse({ error: "start is not available in this build", kind: "unavailable", receipt }).success, true);
  assert.equal(RepoSetupRefusalSchema.safeParse({ error: "x", kind: "gone", receipt }).success, false);
});

test("the repo_setup_changed event names only the repository", () => {
  assert.deepEqual(RepoSetupChangedEventSchema.parse({ type: "repo_setup_changed", repoRoot: "/work/api" }), {
    type: "repo_setup_changed", repoRoot: "/work/api",
  });
  assert.equal(RepoSetupChangedEventSchema.safeParse({ type: "repo_setup_changed", repoRoot: "" }).success, false);
  assert.equal(RepoSetupChangedEventSchema.safeParse({ type: "repo_index_changed", repoRoot: "/work/api" }).success, false);
});
