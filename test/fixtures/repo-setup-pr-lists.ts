import type { RepoSetupListedPr } from "../../src/server/repo-setup/open-pr.ts";

// One table of fake open pull request lists, run through both the daemon's lookup
// (`findPreviousSetupRun`) and the agent's first-step command (`repoSetupPrCheckCommand`), which
// must agree on every row (docs/repo-setup.md, "The setup task").

export const RECORDED_URL = "https://github.com/acme/widgets/pull/7";

const unrelated = (n: number): RepoSetupListedPr => ({
  url: `https://github.com/acme/widgets/pull/${1000 + n}`,
  headRefName: `feature/thing-${n}`,
  body: "Adds a thing.",
  files: [{ path: `src/thing-${n}.ts` }],
});

/** An unmarked pull request on another branch that changes only `path`. */
const onlyFile = (n: number, path: string): RepoSetupListedPr => ({ ...unrelated(n), files: [{ path }] });

export interface PrListRow {
  name: string;
  prs: RepoSetupListedPr[];
  candidates: string[];
  /** The URL both lookups report, `list-cut`, or null when nothing matches. */
  expected: string | "list-cut" | null;
}

export const REPO_SETUP_PR_LIST_ROWS: PrListRow[] = [
  { name: "a recorded URL", prs: [unrelated(1), { ...unrelated(2), url: RECORDED_URL }], candidates: [RECORDED_URL], expected: RECORDED_URL },
  { name: "the marker", prs: [{ ...unrelated(3), body: "Setup.\n\n<!-- mission-control-agent-setup -->\nmission-control-agent-setup" }], candidates: [], expected: unrelated(3).url },
  { name: "the setup branch prefix", prs: [{ ...unrelated(4), headRefName: "harness/set-up-agent-context-in-widgets-1a2b3c" }], candidates: [], expected: unrelated(4).url },
  { name: "a root AGENTS.md", prs: [onlyFile(5, "AGENTS.md")], candidates: [], expected: unrelated(5).url },
  { name: "a nested AGENTS.md", prs: [onlyFile(6, "packages/api/AGENTS.md")], candidates: [], expected: unrelated(6).url },
  { name: "a nested CLAUDE.md", prs: [onlyFile(7, "docs/CLAUDE.md")], candidates: [], expected: unrelated(7).url },
  { name: ".agents/repo-facts.json", prs: [onlyFile(8, ".agents/repo-facts.json")], candidates: [], expected: unrelated(8).url },
  { name: "a file under .agents/memory/", prs: [onlyFile(9, ".agents/memory/MEMORY.md")], candidates: [], expected: unrelated(9).url },
  { name: "an unrelated pull request", prs: [unrelated(10), onlyFile(11, "docs/.agents/repo-facts.json")], candidates: [RECORDED_URL], expected: null },
  {
    name: "a pull request whose changed files GitHub cut at 100, with no signal among them",
    prs: [unrelated(20), { ...unrelated(21), files: Array.from({ length: 100 }, (_, i) => ({ path: `src/big-${i}.ts` })), changedFiles: 140 }],
    candidates: [],
    expected: "list-cut",
  },
  {
    name: "the same cut pull request, carrying the marker",
    prs: [{ ...unrelated(22), body: "mission-control-agent-setup", files: Array.from({ length: 100 }, (_, i) => ({ path: `src/big-${i}.ts` })), changedFiles: 140 }],
    candidates: [],
    expected: unrelated(22).url,
  },
  { name: "999 with no match, one short of the cutoff", prs: Array.from({ length: 999 }, (_, i) => unrelated(5000 + i)), candidates: [], expected: null },
  { name: "1000 with no match", prs: Array.from({ length: 1000 }, (_, i) => unrelated(100 + i)), candidates: [], expected: "list-cut" },
  {
    name: "1000 holding a match",
    prs: [...Array.from({ length: 999 }, (_, i) => unrelated(2000 + i)), onlyFile(3999, "AGENTS.md")],
    candidates: [],
    expected: onlyFile(3999, "AGENTS.md").url,
  },
];
