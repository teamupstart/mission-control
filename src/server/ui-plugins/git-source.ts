import { mkdtemp, readdir, rm, stat } from "node:fs/promises";
import { devNull, tmpdir } from "node:os";
import { join } from "node:path";
import { isExactCommit, type UiPluginGitSource } from "@shared/ui-plugins.ts";
import { ghBin } from "../config.ts";
import { locateExecutable } from "../executables/locator.ts";
import { SAFE_GIT_CONFIG } from "../recovery/git.ts";
import { classifyGhFailure, runGh } from "../repo-clone/gh.ts";
import { run, spawnStreaming, type StreamingSpawnResult } from "../util/exec.ts";
import { gitBlobPrefix, gitTreeEntries, offlineGitEnv } from "../util/git-tree.ts";
import { PluginFilesError, inspectGitFiles, type PluginFileLimits, type PluginFiles } from "./files.ts";

/**
 * Reading a plugin from a Git link. One commit is fetched into a bare repository in the temp
 * folder, its files are read from Git's own storage, and the repository is deleted. Nothing is
 * checked out, so no hook, filter or file in the repository can run.
 */

export const GIT_FETCH_LIMITS = {
  /** For one whole reading, from looking the repository up to its last file. */
  timeMs: 60_000,
  /** What one fetch may download. A plugin is at most 25 MB, and may share its repository. */
  bytes: 100 * 1024 * 1024,
};
/** How often a running fetch is measured. */
const MEASURE_MS = 200;
const COMMIT = /^[0-9a-f]{40}$/;
/** Parts of a branch's name tried when a GitHub address does not say where the name ends. */
const MAX_REF_PARTS = 16;

export interface GitPluginDeps {
  limits?: Partial<typeof GIT_FETCH_LIMITS>;
  fileLimits?: PluginFileLimits;
  gh?: typeof runGh;
  /** How tests reach their local repositories. Anything but this is `https` only. */
  transport?: { protocol: string; address: (address: string) => string; config?: readonly string[] };
}

const refuse: (problem: string) => never = (problem) => { throw new PluginFilesError([problem]); };

/** A link as written. Its repository has not been looked up yet. */
export interface PluginLink {
  address: string;
  /** `owner/name` on github.com. */
  github: string | null;
  ref: string | null;
  subfolder: string;
  /** What follows `/tree/` in an address copied from GitHub: a branch, tag or commit, then a folder. */
  tree: string[] | null;
}

const LINK_HELP = "Add #branch:folder to the end to choose a branch, tag or commit, and a folder inside the repository.";

function readRef(text: string): string | null {
  if (text === "") return null;
  if (/^[-/]|[\p{Cc}\s~^:?*[\\]|\.\.|@\{|\/\/|[/.]$|\.lock$/u.test(text)) refuse(`"${text}" is not the name of a branch, tag or commit.`);
  const commit = text.toLowerCase();
  return COMMIT.test(commit) ? commit : text;
}

function readSubfolder(text: string): string {
  const parts = text.split("/").filter((part) => part !== "");
  if (parts.some((part) => part === "." || part === ".." || part.toLowerCase() === ".git" || /[\p{Cc}\\]/u.test(part))) {
    refuse(`"${text}" is not a folder inside the repository.`);
  }
  return parts.join("/");
}

/** Read a link, without asking anyone about it. */
export function readPluginLink(text: string): PluginLink {
  let url: URL;
  try { url = new URL(text.trim()); } catch { return refuse("Enter an https link, such as https://github.com/owner/repository."); }
  if (url.protocol !== "https:") refuse("Only https Git links can be used.");
  // Said without repeating the link, which holds the sign-in.
  if (url.username !== "" || url.password !== "") refuse("This link has a user name or password in it. Remove it, because Mission Control does not store sign-ins.");
  if (url.search !== "") refuse(`This link has a "?" in it. Use the repository's own address. ${LINK_HELP}`);
  let fragment: string;
  let path: string[];
  try {
    fragment = decodeURIComponent(url.hash.slice(1));
    path = url.pathname.split("/").filter((part) => part !== "");
    for (const part of path) decodeURIComponent(part);
  } catch { return refuse("This link has characters that cannot be read."); }
  const colon = fragment.indexOf(":");
  const ref = readRef(colon < 0 ? fragment : fragment.slice(0, colon));
  const subfolder = readSubfolder(colon < 0 ? "" : fragment.slice(colon + 1));
  if (path.length === 0) refuse("This link names a host and no repository.");
  if (url.hostname !== "github.com" && url.hostname !== "www.github.com") {
    return { address: `https://${url.host}/${path.join("/")}`, github: null, ref, subfolder, tree: null };
  }
  const [owner, name = "", kind, ...rest] = path;
  const repository = `${owner}/${name.replace(/\.git$/, "")}`;
  if (!/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/.test(repository) || /\/\.{1,2}$/.test(repository)) refuse("This is not the address of a GitHub repository.");
  const tree = kind === "tree" && rest.length > 0 ? rest.map(decodeURIComponent) : null;
  if (kind !== undefined && !tree) refuse(`Use the repository's own address. ${LINK_HELP}`);
  if (tree && fragment !== "") refuse("This link names a branch or folder twice. Use one of them.");
  return { address: `https://github.com/${repository}`, github: repository, ref, subfolder, tree };
}

/** What makes two installs the same plugin: the repository, by GitHub's number when it has one, and the folder. */
export function gitSourceKey({ github, address, subfolder }: UiPluginGitSource): string {
  // An address never contains `#`, so no address and folder can read as another pair.
  return github !== null ? `github:${github}:${subfolder}` : `git:${address.replace(/\.git$/, "")}#${subfolder}`;
}

export interface GitPluginReading {
  source: UiPluginGitSource;
  commit: string;
  /** Null when `commit` is one the caller already has, so nothing was downloaded. */
  files: PluginFiles | null;
}

/** One reading's time limit together with the caller's own stop. */
interface Job {
  signal: AbortSignal;
  /** The caller stopped it, as turning plugins off does. */
  stopped: () => boolean;
}

/** Where a name leads: what to fetch, and the commit it was at when asked. */
interface Target {
  fetch: string;
  commit: string;
}

/** Thrown when the caller stopped the reading. It is not a problem to show anyone. */
export class GitReadingStopped extends Error {}

export class GitPlugins {
  private readonly limits: typeof GIT_FETCH_LIMITS;

  constructor(private readonly deps: GitPluginDeps = {}) {
    this.limits = { ...GIT_FETCH_LIMITS, ...deps.limits };
  }

  /** Read the plugin a link names. */
  open(text: string, signal?: AbortSignal): Promise<GitPluginReading> {
    const link = readPluginLink(text);
    return this.job(signal, async (job) => {
      const repository = link.github === null ? { address: link.address, github: null }
        : await this.gitHubRepository(`repos/${link.github}`, `github.com/${link.github}`, job);
      const { ref, subfolder, target } = link.tree
        ? await this.resolveTree(repository.address, link.tree, job)
        : { ref: link.ref, subfolder: link.subfolder, target: await this.resolve(repository.address, link.ref, job) };
      const source: UiPluginGitSource = { kind: "git", ...repository, ref, subfolder };
      return { source, ...await this.fetch(source, target, job) };
    });
  }

  /**
   * What a plugin's source holds now. A GitHub repository is looked up by its number, so one that
   * was renamed or transferred is followed, and another one at its old address is not. Nothing is
   * downloaded when its commit is one of `known`.
   */
  latest(source: UiPluginGitSource, known: ReadonlySet<string>, signal?: AbortSignal): Promise<GitPluginReading> {
    return this.job(signal, async (job) => {
      const repository = source.github === null ? { address: source.address, github: null }
        : await this.gitHubRepository(`repositories/${source.github}`, source.address.replace("https://", ""), job);
      const now = { ...source, ...repository };
      const target = await this.resolve(now.address, now.ref, job);
      if (known.has(target.commit)) return { source: now, commit: target.commit, files: null };
      return { source: now, ...await this.fetch(now, target, job) };
    });
  }

  private async job<T>(stop: AbortSignal | undefined, work: (job: Job) => Promise<T>): Promise<T> {
    const limit = AbortSignal.timeout(this.limits.timeMs);
    const job: Job = { signal: stop ? AbortSignal.any([stop, limit]) : limit, stopped: () => stop?.aborted === true };
    try {
      return await work(job);
    } catch (error) {
      if (job.stopped()) throw new GitReadingStopped();
      // Whatever the interrupted step said about itself, the reason is the time limit.
      if (limit.aborted) refuse(`The repository took longer than ${Math.round(this.limits.timeMs / 1000)} seconds to answer. Try again.`);
      throw error;
    }
  }

  /** A GitHub repository's permanent number and its address now, read with the `gh` sign-in. */
  private async gitHubRepository(path: string, label: string, { signal }: Job): Promise<{ address: string; github: number }> {
    const reply = await (this.deps.gh ?? runGh)(["api", path], { timeoutMs: this.limits.timeMs, signal });
    if (reply.code !== 0) refuse(`Mission Control could not identify this repository. ${classifyGhFailure(reply, label).message}`);
    let found: { id?: unknown; full_name?: unknown } | null = null;
    try { found = JSON.parse(reply.stdout) as { id?: unknown; full_name?: unknown } | null; } catch { /* said below */ }
    if (!Number.isSafeInteger(found?.id) || typeof found?.full_name !== "string" || !/^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/.test(found.full_name)) {
      return refuse("Mission Control could not identify this repository. GitHub did not give its number.");
    }
    return { address: `https://github.com/${found.full_name}`, github: found.id as number };
  }

  /** The refs among `names` that the repository has, each with the commit it leads to. */
  private async refs(address: string, names: readonly string[], job: Job): Promise<Map<string, string>> {
    // The commit an annotated tag marks is listed only when its `^{}` name is asked for as well.
    const marked = names.filter((name) => name.startsWith("refs/tags/")).map((name) => `${name}^{}`);
    const result = await this.git(["ls-remote", "--", this.remote(address), ...names, ...marked], address, job);
    if (result.code !== 0) refuse(this.failure(result, address));
    const found = new Map<string, string>();
    for (const line of result.stdout.split("\n")) {
      const [commit = "", name = ""] = line.split("\t");
      // A name also matches the end of a longer one, so only the exact names count. An annotated
      // tag is listed twice, and the line ending in `^{}` is the commit it marks.
      const exact = name.replace(/\^\{\}$/, "");
      if (COMMIT.test(commit) && names.includes(exact) && (name !== exact || !found.has(exact))) found.set(exact, commit);
    }
    return found;
  }

  private async resolve(address: string, ref: string | null, job: Job): Promise<Target> {
    if (isExactCommit(ref)) return { fetch: ref, commit: ref };
    const names = ref === null ? ["HEAD"] : [`refs/heads/${ref}`, `refs/tags/${ref}`];
    const found = await this.refs(address, names, job);
    for (const name of names) {
      const commit = found.get(name);
      if (commit) return { fetch: name, commit };
    }
    if (ref === null) return refuse("This repository has no commits yet.");
    return refuse(/^[0-9a-f]{7,39}$/i.test(ref)
      ? `There is no branch or tag called "${ref}". To choose a commit, use all 40 of its characters.`
      : `There is no branch or tag called "${ref}" in this repository.`);
  }

  /** Split what follows `/tree/`. A branch's name can hold `/`, so the longest name that exists wins. */
  private async resolveTree(address: string, tree: readonly string[], job: Job): Promise<{ ref: string; subfolder: string; target: Target }> {
    const split = (length: number) => ({ ref: readRef(tree.slice(0, length).join("/"))!, subfolder: readSubfolder(tree.slice(length).join("/")) });
    const first = split(1);
    if (isExactCommit(first.ref)) return { ...first, target: { fetch: first.ref, commit: first.ref } };
    const choices = tree.slice(0, MAX_REF_PARTS).map((_, index) => tree.slice(0, index + 1).join("/")).reverse();
    const found = await this.refs(address, choices.flatMap((ref) => [`refs/heads/${ref}`, `refs/tags/${ref}`]), job);
    for (const ref of choices) {
      for (const name of [`refs/heads/${ref}`, `refs/tags/${ref}`]) {
        const commit = found.get(name);
        if (commit) return { ...split(ref.split("/").length), target: { fetch: name, commit } };
      }
    }
    return refuse(`There is no branch or tag called "${first.ref}" in this repository.`);
  }

  /** Download one commit and read the plugin's files from it. Nothing of the repository is kept. */
  private async fetch(source: UiPluginGitSource, target: Target, job: Job): Promise<{ commit: string; files: PluginFiles }> {
    const repo = await mkdtemp(join(tmpdir(), "mission-plugin-git-"));
    try {
      const made = await this.git(["init", "--quiet", "--bare", "--template=", repo], source.address, job);
      if (made.code !== 0) refuse(this.failure(made, source.address));
      const download = async (...refs: string[]) => this.measured(repo, job, (bounded) =>
        this.git(["-C", repo, "fetch", "--quiet", "--no-tags", "--no-auto-maintenance", ...refs], source.address, bounded));
      const fetched = await download("--depth=1", "--", this.remote(source.address), target.fetch);
      let commit = await this.commitAt(repo, "FETCH_HEAD", job);
      if (fetched.code !== 0 && isExactCommit(target.fetch)) {
        // Some servers only send what a branch or tag leads to. Ask for all of those and look there.
        const all = await download("--", this.remote(source.address), "+refs/heads/*:refs/heads/*", "+refs/tags/*:refs/tags/*");
        if (all.code !== 0) refuse(this.failure(all, source.address));
        commit = await this.commitAt(repo, target.fetch, job);
        if (!commit) refuse(`There is no commit ${target.fetch.slice(0, 7)} in this repository.`);
      } else if (fetched.code !== 0) refuse(this.failure(fetched, source.address));
      if (!commit) return refuse("This link does not lead to a commit.");
      return { commit, files: await this.files(repo, commit, source, job) };
    } finally {
      await rm(repo, { recursive: true, force: true, maxRetries: 3 }).catch((error: unknown) => {
        console.warn(`[plugins] could not delete a temporary repository: ${error instanceof Error ? error.message : String(error)}`);
      });
    }
  }

  private async files(repo: string, commit: string, { subfolder }: UiPluginGitSource, { signal }: Job): Promise<PluginFiles> {
    const own = await ownGitEnv();
    const env = offlineGitEnv({ ...process.env, ...own });
    const entries = await gitTreeEntries(repo, subfolder ? `${commit}:${subfolder}` : commit, {
      signal, submodules: true,
      run: (bin, args, options) => run(bin, args, { ...options, env }),
    });
    signal.throwIfAborted();
    const where = subfolder ? `the folder "${subfolder}" of this repository` : "this repository";
    if (!entries) return refuse(subfolder ? `There is no folder "${subfolder}" in this repository.` : "Mission Control could not list this repository's files.");
    return inspectGitFiles([...entries].map(([path, { mode, oid, size }]) => ({
      path, mode, size,
      read: async () => {
        const data = await gitBlobPrefix(repo, oid, size, { signal, offline: true, env: own });
        return data?.length === size ? data : refuse(`Mission Control could not read "${path}" from this repository.`);
      },
    })), where, this.deps.fileLimits);
  }

  private async commitAt(repo: string, name: string, job: Job): Promise<string | null> {
    const result = await this.git(["-C", repo, "rev-parse", "--quiet", "--verify", "--end-of-options", `${name}^{commit}`], "", job);
    const commit = result.stdout.trim();
    return result.code === 0 && COMMIT.test(commit) ? commit : null;
  }

  /** Run a fetch and stop it once the repository is larger than the limit. Git has no setting for this. */
  private async measured(repo: string, job: Job, fetch: (job: Job) => Promise<StreamingSpawnResult>): Promise<StreamingSpawnResult> {
    const tooLarge = new AbortController();
    const size = async (): Promise<number> => {
      const folder = join(repo, "objects", "pack");
      const names = await readdir(folder).catch(() => []);
      const sizes = await Promise.all(names.map((name) => stat(join(folder, name)).then((found) => found.size, () => 0)));
      return sizes.reduce((sum, bytes) => sum + bytes, 0);
    };
    const measure = async (): Promise<void> => { if (await size() > this.limits.bytes) tooLarge.abort(); };
    const timer = setInterval(() => void measure(), MEASURE_MS);
    let result: StreamingSpawnResult | null = null;
    try {
      result = await fetch({ ...job, signal: AbortSignal.any([job.signal, tooLarge.signal]) });
    } catch (error) {
      if (!tooLarge.signal.aborted) throw error;
    } finally {
      clearInterval(timer);
    }
    await measure();
    return result && !tooLarge.signal.aborted ? result
      : refuse(`This repository is larger than ${Math.round(this.limits.bytes / (1024 * 1024))} MB. Keep the plugin in a smaller one.`);
  }

  private remote(address: string): string {
    return this.deps.transport?.address(address) ?? address;
  }

  /** One Git command that reads no settings of this computer, asks nothing and can use one protocol. */
  private async git(args: string[], address: string, { signal }: Job): Promise<StreamingSpawnResult> {
    const signIn = address.startsWith("https://github.com/")
      ? ["-c", `credential.https://github.com.helper=!'${ghBin().replaceAll("'", "'\\''")}' auth git-credential`] : [];
    const result = await spawnStreaming("git", [
      ...SAFE_GIT_CONFIG,
      // One pack file, whatever its size, so a download can be measured.
      "-c", "fetch.unpackLimit=1", "-c", "fetch.recurseSubmodules=false", "-c", "core.askPass=", "-c", "credential.helper=",
      ...signIn, ...(this.deps.transport?.config ?? []), ...args,
    ], {
      // The daemon can be started inside a repository, and Git would read that one's settings.
      cwd: tmpdir(),
      env: {
        ...await ownGitEnv(), LC_ALL: "C", SSH_ASKPASS: undefined, GIT_TERMINAL_PROMPT: "0",
        GIT_ALLOW_PROTOCOL: this.deps.transport?.protocol ?? "https",
      },
      timeoutMs: this.limits.timeMs, signal,
    });
    if (signal.aborted) signal.throwIfAborted();
    return result;
  }

  /** Why Git failed, in a sentence. Git's own words are kept when no better ones are known. */
  private failure(result: StreamingSpawnResult, address: string): string {
    if (result.notStarted) return "Git is not installed, or could not be started.";
    const label = address.replace(/^https:\/\//, "");
    if (/could not read Username|Authentication failed|terminal prompts disabled|returned error: 40[134]|not found|does not appear to be a git repository/i.test(result.stderr)) {
      return `There is no repository at ${label} that Mission Control can read.${address.startsWith("https://github.com/") ? "" : " Private repositories work on github.com only."}`;
    }
    if (/Could not resolve host|Failed to connect|Connection (?:reset|refused|timed out)|Couldn't connect|SSL|unable to access/i.test(result.stderr)) {
      return `Mission Control could not reach ${label.split("/")[0]}. Check the connection and try again.`;
    }
    const said = result.stderr.split("\n").map((line) => line.trim()).find((line) => /^(fatal|error):/.test(line)) ?? "";
    return `Git could not read ${label}${said ? `: ${said.replace(/^(fatal|error): */, "")}` : "."}`;
  }
}

/**
 * This computer's Git settings can redirect an address or run a helper, so none of them are read,
 * from a file or from a variable. A variable can come from the login shell as well as the daemon.
 */
async function ownGitEnv(): Promise<Record<string, string | undefined>> {
  const names = Object.keys({ ...process.env, ...(await locateExecutable("git"))?.env }).filter((name) => name.startsWith("GIT_"));
  return { ...Object.fromEntries(names.map((name) => [name, undefined])), GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: devNull };
}
