// A `command` shaper for the browser suite. Run as `node fake-shaper.mjs <mode> [ms] [--wait <file>]`:
// it reads one shaping request from stdin and answers on stdout the way its mode says. No
// network, no model, no tokens.
//
//   ok        two guidance entries for the select stage
//   degraded  one fallback entry, and says it is degraded
//   slow      waits `ms` (default 20 s) before answering, so its call times out
//   garbage   prints something that is not JSON
//   file      two entries whose bodies end in a newline, as a file read does
//   brief     one entry named for the task it was asked about, so two tasks' sections differ
//   facts     a selector that answers from the repository's own facts: the CI policy for every
//             repository, plus a style entry for the language in `repo.facts.language`
//   silent    a selector that chooses nothing for any repository, so a task over several has nothing to
//             keep and nothing to leave out
//   by-repo   a selector that needs no facts: the CI policy for every repository, plus one entry
//             named for the repository it was asked about
//   disjoint  a selector whose answer shares nothing across repositories: one entry named for the
//             repository it was asked about, so a task over two of them keeps none
//   route     a router: `route <name>:<point>[,<name>:<point>...]` answers those skills, each
//             with a fixed reason id, as FR-04's `route_skills` would
//
// `--wait <file>` holds the answer until that file exists, so a spec can look at the dispatch
// while it is still shaping context, then release it. `--log <file>` appends one JSON line per
// request, so a spec can read what this shaper was actually sent.
import { appendFileSync, existsSync } from "node:fs";

const args = process.argv.slice(2);
const flagValue = (flag) => {
  const at = args.indexOf(flag);
  return at === -1 ? null : args[at + 1] ?? null;
};
const gate = flagValue("--wait");
const logAt = flagValue("--log");
const positional = args.filter((arg, at) => !arg.startsWith("--") && !(at > 0 && args[at - 1].startsWith("--")));
const [mode = "ok", ms] = positional;
const sleep = (delay) => new Promise((done) => setTimeout(done, delay));

const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const request = JSON.parse(Buffer.concat(chunks).toString("utf8"));
const reply = (value) => process.stdout.write(JSON.stringify(value));
if (logAt) {
  appendFileSync(logAt, `${JSON.stringify({
    stage: request.stage, repo: request.repo.name, target: request.context.target, facts: request.repo.facts ?? null,
    summary: request.repo.summary ?? null, repositories: request.context.repositories.map((entry) => `${entry.slot}:${entry.name}`),
  })}\n`);
}

if (gate) while (!existsSync(gate)) await sleep(50);

switch (mode) {
  case "ok":
    reply({
      version: "e2e-1",
      guidance: [
        { id: "payments/idempotency", title: "Idempotent charges", body: `Charge each key once in ${request.repo.name}.` },
        { id: "payments/retries", title: "Retry budget", body: "Back off exponentially and stop after five attempts." },
      ],
    });
    break;
  case "file":
    // Bodies shaped like file reads: each ends in a newline, and one has a blank-line run of its own.
    reply({
      version: "e2e-file-1",
      guidance: [
        { id: "AGENTS.md", title: "AGENTS.md", body: "# Agents\n\nRun the tests before you push.\n" },
        { id: "docs/style.md", title: "docs/style.md", body: "Prefer small functions.\n\n\nName things plainly.\n" },
      ],
    });
    break;
  case "degraded":
    reply({ degraded: true, notes: ["The guidance index is stale."], guidance: [{ id: "fallback", title: "Fallback", body: "Use the defaults." }] });
    break;
  case "slow":
    await sleep(Number(ms ?? 20_000));
    reply({ guidance: [{ id: "late", body: "This arrives too late to be used." }] });
    break;
  case "brief":
    reply({
      version: "e2e-brief-1",
      guidance: [{ id: "task/brief", title: `Brief for ${request.context.title}`, body: `Keep "${request.context.title}" to ${request.repo.name}.` }],
    });
    break;
  case "facts": {
    // What the repository's own facts select. The CI policy is chosen for every repository, so
    // it is the one entry that matches across a task's repositories.
    const language = [request.repo.facts?.language].flat()[0];
    const guidance = [{ id: "shared/ci-policy", title: "CI policy", body: "Run CI before you merge. This applies to every repository." }];
    if (language === "go") guidance.push({ id: "lang/go-style", title: "Go style", body: "Use gofmt and wrap errors with %w." });
    if (language === "python") guidance.push({ id: "lang/python-style", title: "Python style", body: "Use ruff and type-annotate public functions." });
    reply({ version: "e2e-facts-1", guidance });
    break;
  }
  case "silent":
    reply({ version: "e2e-silent-1", guidance: [] });
    break;
  case "disjoint":
    reply({
      version: "e2e-disjoint-1",
      guidance: [{ id: `only/${request.repo.name}`, title: `Notes on ${request.repo.name}`, body: `Applies to ${request.repo.name} alone.` }],
    });
    break;
  case "by-repo":
    reply({
      version: "e2e-by-repo-1",
      guidance: [
        { id: "shared/ci-policy", title: "CI policy", body: "Run CI before you merge. This applies to every repository." },
        { id: `only/${request.repo.name}`, title: `Notes on ${request.repo.name}`, body: `Applies to ${request.repo.name} alone.` },
      ],
    });
    break;
  case "garbage":
    process.stdout.write("this is not json");
    break;
  case "route":
    reply({
      version: "e2e-route-1",
      skills: String(ms ?? "").split(",").filter(Boolean).map((pair) => {
        const [name, point] = pair.split(":");
        return { name, lifecycle_point: point, reason_id: `e2e/${name}` };
      }),
    });
    break;
  default:
    process.stderr.write(`unknown mode ${mode}`);
    process.exit(2);
}
