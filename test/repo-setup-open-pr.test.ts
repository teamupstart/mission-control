import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";
import { tempDir } from "./temp-root.mjs";
import { REPO_SETUP_PR_LIST_ROWS } from "./fixtures/repo-setup-pr-lists.ts";

// The previous-run lookup (docs/repo-setup.md, "The setup task"): one table of fake open pull
// request lists runs through the daemon's matcher and through the agent's first-step command,
// executed by a shell against a fake `gh` that applies the command's own `--jq` filter.

const home = realpathSync(tempDir("mission-repo-setup-open-pr-"));
process.env.MISSION_HOME = home;
const { matchPreviousSetupRun, repoSetupPrSignal } = await import("../src/server/repo-setup/open-pr.ts");
const contract = await import("../src/shared/repo-setup.ts");
after(() => rmSync(home, { recursive: true, force: true }));

// A fake `gh` that prints the fixture list through the `--jq` filter it was given, as `gh` does.
const bin = join(home, "bin");
mkdirSync(bin, { recursive: true });
writeFileSync(join(bin, "gh"), `#!/bin/sh
while [ "$#" -gt 0 ]; do
  if [ "$1" = "--jq" ]; then shift; exec jq -r "$1" "$FAKE_GH_LIST"; fi
  shift
done
cat "$FAKE_GH_LIST"
`);
chmodSync(join(bin, "gh"), 0o755);

function runCommand(command: string, list: unknown): string[] {
  const file = join(home, "list.json");
  writeFileSync(file, JSON.stringify(list));
  const out = execFileSync("sh", ["-c", command], {
    env: { PATH: `${bin}:${process.env.PATH ?? ""}`, FAKE_GH_LIST: file },
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  return out.split("\n").filter(Boolean);
}

for (const row of REPO_SETUP_PR_LIST_ROWS) {
  test(`the lookup and the first-step command agree: ${row.name}`, () => {
    const answer = matchPreviousSetupRun(row.prs, row.candidates);
    const printed = runCommand(contract.repoSetupPrCheckCommand(row.candidates, "acme/widgets"), row.prs);
    if (row.expected === null) {
      assert.equal(answer.kind, "none");
      assert.deepEqual(printed, []);
    } else if (row.expected === "list-cut") {
      assert.equal(answer.kind, "unknown");
      assert.deepEqual(printed, ["list-cut"]);
    } else {
      assert.deepEqual(answer.kind === "open" ? answer.url : answer, row.expected);
      assert.deepEqual(printed, [row.expected]);
    }
  });
}

test("a candidate matches however its URL is spelled", () => {
  assert.equal(repoSetupPrSignal({ url: "https://github.com/ACME/widgets/pull/7" }, ["https://github.com/acme/widgets/pull/7"]), "candidate");
});

test("isRepoSetupPath names exactly the files the setup skill writes", () => {
  for (const path of ["AGENTS.md", "a/b/AGENTS.md", "CLAUDE.md", "x/CLAUDE.md", ".agents/repo-facts.json", ".agents/memory/MEMORY.md", ".agents/memory/a/b.md", "./AGENTS.md"]) {
    assert.equal(contract.isRepoSetupPath(path), true, path);
  }
  for (const path of ["README.md", "AGENTS.md.bak", "docs/.agents/repo-facts.json", "src/.agents/memory/x.md", ".agents/other.json", "agents.md"]) {
    assert.equal(contract.isRepoSetupPath(path), false, path);
  }
});

test("the intent points at the first-step block, renders the invocation on its own line, and carries the marker and push rules", () => {
  const intent = contract.repoSetupTaskIntent({ repoName: "widgets", invocation: "/setup" });
  assert.ok(intent.split("\n").includes("/setup"));
  assert.ok(intent.includes("Agent setup: check for an earlier pull request"));
  assert.ok(intent.includes("report_blocker"));
  assert.ok(intent.includes("<!-- mission-control-agent-setup -->"));
  assert.ok(intent.includes("Push only this task's own branch, never the default branch."));
  const block = contract.repoSetupFirstStepBlock(["https://github.com/acme/widgets/pull/7"], "acme/widgets");
  assert.ok(block.startsWith(contract.REPO_SETUP_FIRST_STEP_HEADING));
  assert.ok(block.includes(contract.repoSetupPrCheckCommand(["https://github.com/acme/widgets/pull/7"], "acme/widgets")));
  assert.ok(block.includes("gh pr list --repo github.com/acme/widgets "), "the first-step command names origin's repository and host, never gh's own choice or an inherited GH_HOST");
});
