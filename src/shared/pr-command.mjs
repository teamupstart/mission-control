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
const PULLS_ENDPOINT_RE = /(?:^|\s)["']?\/?repos\/[^\s"'/]+(?:\/[^\s"'/]+)?\/pulls["']?(?=[\s)]|$)/;
const WRITE_FLAG_RE = /(?:^|\s)(?:-[fF]|--field|--raw-field|--input)(?=[\s=])|(?:^|\s)(?:-X|--method)[\s=]*["']?POST\b/i;
const READ_METHOD_RE = /(?:^|\s)(?:-X|--method)[\s=]*["']?(?:GET|HEAD)\b/i;
const HTML_URL_ONLY_RE = /(?:^|\s)(?:-q|--jq)[\s=]+["']?\.html_url["']?(?=[\s)]|$)/;

/** The text of one shell command starting at `start`: up to an unquoted `;`, `&`, `|` or newline. */
function simpleCommandAt(text, start) {
  let quote = null;
  for (let i = start; i < text.length; i++) {
    const c = text[i];
    if (c === "\\" && quote !== "'") i++;
    else if (quote) {
      if (c === quote) quote = null;
    } else if (c === "'" || c === '"') quote = c;
    else if (c === ";" || c === "&" || c === "|" || c === "\n") return text.slice(start, i);
  }
  return text.slice(start);
}

function opensPullRequestViaApi(command) {
  for (const match of command.matchAll(GH_API_RE)) {
    const args = simpleCommandAt(command, match.index + match[0].length);
    if (
      PULLS_ENDPOINT_RE.test(args) &&
      WRITE_FLAG_RE.test(args) &&
      !READ_METHOD_RE.test(args) &&
      HTML_URL_ONLY_RE.test(args)
    ) {
      return true;
    }
  }
  return false;
}

// The native skill edits an existing PR by URL with this direct CLI form. Read each
// simple command outside quoted arguments, so prose or a PR body mentioning it is not an edit.
const PR_EDIT_RE = /^\s*(?:MISSION_PR_WRITING_DIGEST=([a-f0-9]{64})\s+)?gh\s+pr\s+edit(?=\s|$)/;
const SHELL_WORD_RE = /(?:[^\s"'\\]|\\.|"(?:[^"\\]|\\.)*"|'[^']*')+/g;

function literalShellArgument(word) {
  // Quoting and escaping can make shell metacharacters literal. Expansions leave a gap.
  let value = "";
  let offset = 0;
  for (const part of word.matchAll(/'([^']*)'|"((?:[^"\\$`]|\\.)*)"|\\(.)|([^\s'"\\$`(){}<>]+)/g)) {
    if (part.index !== offset) return null;
    value += part[1] ?? part[2]?.replace(/\\(["\\$`])/g, "$1") ?? part[3] ?? part[4];
    offset += part[0].length;
  }
  return offset === word.length ? value : null;
}

/** Read an explicit base from a CLI or REST creation example. Null means the argument needs clarification. */
export function pullRequestCommandBase(command) {
  const create = /^gh\s+pr\s+create(?=\s|$)/.exec(command);
  const api = create ? null : /^(?:repo=.*?&&\s*)?gh\s+api(?=\s|$)/.exec(command);
  const prefix = create ?? api;
  if (!prefix) return undefined;
  const args = simpleCommandAt(command, prefix[0].length);
  if (api && (!PULLS_ENDPOINT_RE.test(args) || READ_METHOD_RE.test(args))) return undefined;
  const words = args.match(SHELL_WORD_RE) ?? [];
  const flag = create ? /^(?:--base|-B)(?:=(.*))?$/ : /^(?:-[fF]|--(?:raw-)?field)(?:=(.*))?$/;
  let base;
  for (let index = 0; index < words.length; index++) {
    const word = words[index];
    const decoded = literalShellArgument(word);
    const match = flag.exec(decoded ?? word);
    if (!match) continue;
    const argument = match[1] ?? words[++index] ?? "";
    const literal = decoded !== null && match[1] !== undefined ? argument : literalShellArgument(argument);
    if (api && !literal?.startsWith("base=")) {
      if (/^["']?base(?:=|["']?$)/.test(argument)) return null;
      continue;
    }
    const candidate = api ? literal?.slice(5) : literal;
    if (!candidate || (base !== undefined && base !== candidate)) return null;
    base = candidate;
  }
  // An unmatched quote or escape must not let the token matcher salvage part of a word.
  return base !== undefined && args.replace(SHELL_WORD_RE, "").trim() ? null : base;
}

const PR_EDIT_TEXT_FLAG_RE = /^(?:--(?:title|body|body-file|attach)|-[tbF])(?:=|$)/;
const PR_EDIT_REPO_FLAG_RE = /^(?:--repo(?:=|$)|-R)/;
const PR_EDIT_TARGET_RE = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/([1-9]\d*)\/?$/i;
const LITERAL_ABSOLUTE_CD_RE = /^\s*cd\s+(?:--\s+)?(?:"(\/[^"$`\\\r\n]*)"|'(\/[^'\r\n]*)'|(\/[\w./-]*))\s*&&\s*$/;

/** Report the digest, explicit pull request identity and any provable checkout override. */
export function pullRequestEdit(command) {
  if (typeof command !== "string") return undefined;
  let edit;
  for (let start = 0; start < command.length;) {
    const part = simpleCommandAt(command, start);
    const match = PR_EDIT_RE.exec(part);
    const args = match ? (part.slice(match[0].length).match(SHELL_WORD_RE) ?? [])
      .map(arg => arg.replace(/^(["'])(.*)\1$/, "$2")) : [];
    if (match && args.some(arg => PR_EDIT_TEXT_FLAG_RE.test(arg))) {
      const digest = match[1] ?? null;
      const prefix = command.slice(0, start);
      // A literal absolute `cd ... &&` proves where the edit runs if it runs at all.
      // Other prefixes can depend on shell state, substitutions or a failed directory change.
      const cd = LITERAL_ABSOLUTE_CD_RE.exec(prefix);
      const target = cd?.[1] ?? cd?.[2] ?? cd?.[3];
      const checkout = prefix.trim() ? (target && !target.split("/").includes("..") ? target : null) : undefined;
      // The native command puts the URL first. Other selectors cannot establish this exemption.
      const pr = args.some(arg => PR_EDIT_REPO_FLAG_RE.test(arg)) ? null : PR_EDIT_TARGET_RE.exec(args[0] ?? "");
      const number = Number(pr?.[2]);
      const targetPullRequest = pr && Number.isSafeInteger(number) ? { repository: pr[1].toLowerCase(), number } : undefined;
      edit = edit ? { writingDigest: edit.writingDigest ?? digest, checkout: null }
        : { writingDigest: digest, ...(checkout !== undefined ? { checkout } : {}), ...(targetPullRequest ? { targetPullRequest } : {}) };
    }
    start += part.length + 1;
  }
  return edit;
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
export function openPullRequestCommand(base) {
  const baseArg = /^[\w./+-]+$/.test(base) ? base : "'" + base.replaceAll("'", "'\\''") + "'";
  return (
    `${originRepositoryShell} && ` +
    `gh api "repos/$repo/pulls" -f head="$(git branch --show-current)" -f base=${baseArg} ` +
    `-f title="<title>" -F body=@<body-file> --jq .html_url`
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
