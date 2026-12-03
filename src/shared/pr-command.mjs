// Does this Bash command OPEN a pull request?
//
// Its own module because of who asks and what they do with the answer. The hook asks
// (`hooks/harness-hook.mjs`, bare node, no bundler at edit time) and reports a single
// boolean; the Inspector treats that boolean as proof it may write review comments on
// the pull request under the operator's GitHub identity. A predicate that decides
// something that public should not be an unexported regex inside a file nothing can
// import.
//
// The asymmetry is the whole design. A false negative costs one uninspected PR. A false
// positive writes to a stranger's. So this reads the COMMAND, never the output - `gh pr
// view` prints exactly the URL `gh pr create` does - and any future loosening has to
// walk past the table in `test/inspector-adoption.test.ts`.

/**
 * `gh pr create`, anywhere in a command line - after a `&&`, inside `$(...)`, and with
 * VALUELESS flags in front of the subcommand (`gh pr --draft create`).
 *
 * A flag that takes a separate value (`gh --repo o/r pr create`) does NOT match, and is
 * left that way deliberately: widening this to "skip any token" would start matching
 * `gh some-alias pr create`, and the whole point of reading the command is that it is
 * the strict end of the two provenance signals. The cost is one uninspected PR.
 *
 * It reads the command as TEXT, so prose that quotes the command can match too -
 * `echo 'run gh pr create when ready'`. That is harmless because the boolean is only
 * half the signal: adoption needs a PR URL in the same tool response as well
 * (`registry.ts`, `evt.prCreated && evt.prUrl`), and a sentence about the command has
 * none.
 */
export const PR_CREATE_RE =
  /(?:^|[\s;&|(`])gh\s+(?:-{1,2}\S+\s+)*pr\s+(?:-{1,2}\S+\s+)*create(?:\s|$)/;

/**
 * The REST form of opening a pull request, which is the one Mission Control's instructions
 * give (`openPullRequestCommand`). `gh pr create` always reads the repository's `parent`, so
 * on a fork of an org that enforces SAML SSO it fails for any token not authorized there,
 * `--repo` or not. `POST repos/{owner}/{repo}/pulls` names one repository and nothing else.
 *
 * Strict in the same direction as `PR_CREATE_RE`, and in one more: the command must print
 * only `.html_url`. The full JSON response carries the description, and a description that
 * mentions another pull request's URL would hand the URL half of the provenance rule a PR
 * nobody here opened. With `--jq .html_url` the output is exactly the one URL `gh pr create`
 * would have printed. A command without it opens an uninspected PR, the cheap direction.
 */
const GH_API_RE = /(?:^|[\s;&|(`])gh\s+(?:-{1,2}\S+\s+)*api(?=\s)/g;
/** Read literal argument boundaries without evaluating shell substitutions or variables. */
export function commandWords(text) {
  const words = [];
  let word = "";
  let quote = "";
  let started = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === "\\" && quote !== "'") {
      if (++i === text.length) return [];
      if (quote === '"' && !'\"\\$`\n'.includes(text[i])) word += "\\";
      if (text[i] !== "\n") word += text[i];
    } else if (quote) {
      if (c === quote) quote = "";
      else word += c;
    } else if (c === "'" || c === '"') quote = c;
    else if (";&|\n)`".includes(c) || (!started && c === "#")) break;
    else if (/\s/.test(c)) {
      if (started) words.push(word);
      word = "";
      started = false;
      continue;
    } else word += c;
    started = true;
  }
  if (quote) return [];
  if (started) words.push(word);
  return words;
}

function opensPullRequestViaApi(command) {
  for (const match of command.matchAll(GH_API_RE)) {
    const args = commandWords(command.slice(match.index + match[0].length));
    let endpoint = false;
    let write = false;
    let onlyUrl = false;
    let valid = true;
    for (let i = 0; i < args.length; i++) {
      const arg = args[i];
      const flag = /^(--method|-X|--field|--raw-field|-[fF]|--input|--jq|-q|--hostname|-H|--header)(?:=(.*))?$/s.exec(arg);
      if (!flag) {
        if (!endpoint && /^\/?repos\/[^\s/]+(?:\/[^\s/]+)?\/pulls$/.test(arg)) endpoint = true;
        else valid = false;
        continue;
      }
      const value = flag[2] ?? args[++i];
      if (!value) valid = false;
      if (["--method", "-X"].includes(flag[1])) {
        if (value !== "POST") valid = false;
        else write = true;
      } else if (["--jq", "-q"].includes(flag[1])) {
        if (value !== ".html_url") valid = false;
        else onlyUrl = true;
      } else if (["--field", "--raw-field", "-f", "-F", "--input"].includes(flag[1])) write = true;
    }
    if (valid && endpoint && write && onlyUrl) return true;
  }
  return false;
}

/** Whether `command` opens a pull request. Non-strings are never a match. */
export function opensPullRequest(command) {
  return (
    typeof command === "string" &&
    (PR_CREATE_RE.test(command) || opensPullRequestViaApi(command))
  );
}

/**
 * The shell line that sets `$repo` to the checkout's `origin` as `owner/name`.
 *
 * Every instruction that names a repository reads it this way rather than through gh's
 * `{owner}/{repo}` placeholders or a bare `gh` call: those resolve through gh's
 * base-repository choice, which outside a terminal prefers a remote named `upstream` - on a
 * fork, the parent this exists to avoid. Skills are markdown and copy this line verbatim;
 * `test/skills-catalog.test.ts` holds each copy to it.
 */
export const originRepositoryShell =
  "repo=$(git remote get-url origin | sed -E 's#^.*github\\.com[:/]##; s#\\.git$##')";

/** The command every Mission Control instruction gives for opening a pull request on `base`. */
export function openPullRequestCommand(base, stackedPrUrl) {
  let target = originRepositoryShell;
  let head = '"$(git branch --show-current)"';
  if (stackedPrUrl !== undefined) {
    const parent = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/\d+\/?$/i.exec(stackedPrUrl);
    if (!parent) throw new Error("Expected a github.com pull request URL for the stack");
    // The agent fills in the repository that received the child branch when pushing.
    // A remote name inferred from the base would be ambiguous in fork checkouts.
    target = `repo=${parent[1]} && head_repo='<owner/repo receiving the child push>' && ` +
      'head=$(git branch --show-current) && test -n "$head" && ' +
      'if [ "$head_repo" != "$repo" ]; then head="${head_repo%%/*}:$head"; fi';
    head = '"$head" -f head_repo="${head_repo#*/}"';
  }
  const literalBase = /^[A-Za-z0-9_./-]+$/.test(base) ? base : "'" + base.replaceAll("'", "'\\''") + "'";
  return (
    `${target} && ` +
    `gh api "repos/$repo/pulls" -f head=${head} -f base=${literalBase} ` +
    `-f title="<title>" -F body=@<body-file> --hostname github.com --jq .html_url`
  );
}

/**
 * A GitHub PR URL as `gh pr create` prints it, scoped to a real pull path so a repo or
 * compare link never masquerades as one.
 *
 * The OTHER half of the two-signal provenance rule the module header describes, and here
 * for the same reason the first half is: three surfaces need it - the Claude hook bridge,
 * and both embedded drivers - and each was carrying its own copy of the same regex. The
 * command says the agent OPENED a pull request; this says which one, and neither reaches
 * `adoptPr` without the other.
 */
export const PR_URL_RE = /https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/\d+/;

/**
 * EVERY distinct PR URL in `text`, in the order they appear. Non-strings yield none.
 *
 * One command can open more than one pull request, and on a multi-repo task it routinely
 * does - the agent is asked for one per repository it changed, and `cd b && gh pr create`
 * after `cd a && gh pr create` in a single tool call prints both URLs into one output. The
 * first-match reader below saw only the first, so the second repository's pull request was
 * never announced, never adopted, and never counted by the completion quorum.
 *
 * Deduped, because the same URL printed twice (a `gh pr create` that a `gh pr view` then
 * echoes) is one pull request, and the announcement downstream is once-per-PR anyway.
 */
export function pullRequestUrlsIn(text) {
  if (typeof text !== "string") return [];
  return [...new Set(text.match(new RegExp(PR_URL_RE, "g")) ?? [])];
}

/**
 * The first PR URL in `text`, or null. Non-strings are stringified by the caller.
 *
 * Kept, and defined in terms of `pullRequestUrlsIn`, for the callers that genuinely want ONE
 * - `Session.prUrl` is the scalar "this session's current-branch pull request", and a card
 * chip has one slot. Callers that own a SET use the plural directly.
 */
export function pullRequestUrlIn(text) {
  return pullRequestUrlsIn(text)[0] ?? null;
}
