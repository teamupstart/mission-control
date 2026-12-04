import { createHash, randomUUID } from "node:crypto";
import { chmodSync, closeSync, copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { isolatedGitEnvironment } from "../git/worktree-tree.ts";
import { run } from "../util/exec.ts";
import {
  createDirectoryAt, heldAt, holdDirectory, holdDirectoryAt, manifestEntries, manifestLines, removeListed, type EntryKind,
} from "./manifest.ts";

/**
 * Git mechanics for recovery diffs. Nothing here writes to the source checkout or its
 * repository: every object, index and fetched ref goes to maintenance-owned scratch.
 *
 * A recovery item is a self-contained bare repository, shallow at the verified published
 * base, holding the original unpublished commits up to HEAD and two commits on top of HEAD:
 * the saved index and the working files (including non-ignored new files). Each is a full Git
 * tree, so binary content, file modes, symlinks and deletions replay exactly.
 *
 * Git hashes working files through its clean conversion (line endings, `text`/`eol`
 * attributes, filter drivers), so a tree can match while the bytes on disk differ. Capture
 * therefore also records a digest of the raw working-file bytes, folds it into the source
 * fingerprint, and requires a fresh checkout of the captured tree to reproduce it exactly.
 */

const GIT_TIMEOUT_MS = 10 * 60_000;
const OID = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const IDENTITY = {
  GIT_AUTHOR_NAME: "Mission Control recovery", GIT_AUTHOR_EMAIL: "recovery@mission-control.invalid",
  GIT_COMMITTER_NAME: "Mission Control recovery", GIT_COMMITTER_EMAIL: "recovery@mission-control.invalid",
  GIT_AUTHOR_DATE: "@0 +0000", GIT_COMMITTER_DATE: "@0 +0000",
};
// Never run repository hooks, fsmonitor daemons or pagers from maintenance reads. Record the
// executable bit actually on disk: a repository with core.filemode=false would otherwise hash
// a chmod-only edit as unchanged, and Restore would write the committed mode instead.
/**
 * Configuration every maintenance read passes on the command line. It turns off the
 * repository's fsmonitor, hooks, untracked cache, automatic gc and maintenance, and reflog
 * writes, and forces executable-bit tracking. It does not make a command read-only: filter
 * drivers still run and the command itself may write, so callers keep their own write controls.
 */
export const SAFE_GIT_CONFIG: readonly string[] = ["-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", "-c", "core.untrackedCache=false",
  "-c", "gc.auto=0", "-c", "maintenance.auto=false", "-c", "core.filemode=true", "-c", "core.logAllRefUpdates=false"];
const SAFE = SAFE_GIT_CONFIG;

/** A capture or restore that cannot proceed safely. The message is shown to the operator. */
export class RecoveryHold extends Error {}

async function git(args: string[], env: NodeJS.ProcessEnv = {}, input?: string): Promise<string> {
  const result = await run("git", [...SAFE, ...args], {
    env: isolatedGitEnvironment({ GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "", ...env }),
    timeoutMs: GIT_TIMEOUT_MS, maxBuffer: 256 * 1024 * 1024, ...(input === undefined ? {} : { input }),
  });
  if (result.code !== 0) {
    const detail = (result.stderr || result.stdout).trim().split("\n").slice(-3).join(" ");
    const command = args.filter((arg, i) => args[i - 1] !== "-C" && arg !== "-C" && !arg.startsWith("-"))[0] ?? "command";
    throw new RecoveryHold(`git ${command} failed: ${detail || `exit ${result.code}`}`);
  }
  return result.stdout;
}

function oid(value: string, what: string): string {
  const trimmed = value.trim();
  if (!OID.test(trimmed)) throw new RecoveryHold(`Git returned no object ID for ${what}.`);
  return trimmed;
}

/** The hash a repository names its objects with; every repository holding a source's objects uses the same. */
export type ObjectFormat = "sha1" | "sha256";

function objectFormat(value: string): ObjectFormat {
  const format = value.trim();
  if (format !== "sha1" && format !== "sha256") throw new RecoveryHold(`The repository uses an unsupported object format (${format || "unknown"}).`);
  return format;
}

/** The object format of the repository at `repo`. */
export async function repositoryObjectFormat(repo: string, run: typeof git = git): Promise<ObjectFormat> {
  return objectFormat(await run(["-C", repo, "rev-parse", "--show-object-format"]));
}

export interface SourceState {
  commonDir: string;
  /** Read under the grant: the scratch, fetch and item repositories, and every checkout of the item, use it. */
  objectFormat: ObjectFormat;
  headOid: string;
  headTree: string;
  indexTree: string;
  workTree: string;
  /** Digest of the raw bytes of every file in `workTree`, as they are on disk. */
  workBytes: string;
  branch: string | null;
  fingerprint: string;
}

/**
 * The source fingerprint: HEAD, staged state, working files and their raw bytes. A change to
 * any one differs, including a line-ending-only edit that Git's conversion hides from the tree.
 */
export function recoveryFingerprint(state: Pick<SourceState, "headOid" | "indexTree" | "workTree" | "workBytes">): string {
  return createHash("sha256").update(`${state.headOid}\n${state.indexTree}\n${state.workTree}\n${state.workBytes}\n`).digest("hex");
}

export const CONVERTED_BYTES = "Git line-ending or filter conversion changes a working file's bytes, so a recovery diff cannot reproduce them exactly.";

/**
 * Digest every file `tree` lists, read raw from `dir` with no Git conversion: regular files by
 * content, symlinks by target, each with its type and executable bit as they are on disk.
 * Gitlinks are pointers and are covered by the submodule checks.
 */
async function workingBytes(dir: string, tree: string, env: NodeJS.ProcessEnv = {}, guard: SourceGuard = () => {}): Promise<string> {
  const hash = createHash("sha256");
  guard();
  for (const line of (await git(["-C", dir, "ls-tree", "-r", "-z", "--full-tree", tree], env)).split("\0")) {
    if (!line) continue;
    guard();
    const mode = line.slice(0, line.indexOf(" "));
    const path = line.slice(line.indexOf("\t") + 1);
    if (mode === "160000") continue;
    let bytes: Buffer | string;
    let disk: string;
    try {
      const stat = lstatSync(join(dir, path));
      disk = stat.isSymbolicLink() ? "link" : stat.isFile() ? (stat.mode & 0o100 ? "exec" : "file") : "other";
      bytes = mode === "120000" ? readlinkSync(join(dir, path)) : readFileSync(join(dir, path));
    } catch {
      throw new RecoveryHold("A working file changed or became unreadable during capture. Capture will retry.");
    }
    hash.update(`${mode}\0${disk}\0${path}\0`).update(bytes).update("\0");
  }
  return hash.digest("hex");
}

/** Write `tree`'s files into `dest`'s work tree the way Restore does, using a private index. */
async function checkoutWorkingFiles(dest: string, tree: string, index: string, env: NodeJS.ProcessEnv = {}, run: typeof git = git,
  guard: SourceGuard = () => {}): Promise<void> {
  guard();
  const off = await filtersOff(dest);
  await run(["-C", dest, ...off, "read-tree", tree], { ...env, GIT_INDEX_FILE: index });
  await run(["-C", dest, ...off, "checkout-index", "-a", "-f"], { ...env, GIT_INDEX_FILE: index });
}

/**
 * For a capture with no recovery item (an empty proof): check out the working tree into a
 * fresh repository, as Restore would, and require the raw bytes to match the source. Otherwise
 * Git's conversion would hide bytes on disk behind a clean-looking delta. The probe borrows the
 * source's object store, so each command that can read it runs only after `guard` passes.
 */
export async function requireReproducibleBytes(scratch: string, state: SourceState, guard: SourceGuard = () => {}): Promise<void> {
  const probe = join(scratch, "bytes-probe");
  rmSync(probe, { recursive: true, force: true });
  try {
    await git(["init", "-q", `--object-format=${state.objectFormat}`, probe]);
    writeFileSync(join(probe, ".git", "objects", "info", "alternates"), `${join(scratch, "objects")}\n${join(state.commonDir, "objects")}\n`);
    await checkoutWorkingFiles(probe, state.workTree, join(scratch, "bytes-probe.index"), {}, guarded(guard));
    if (await workingBytes(probe, state.workTree, {}, guard) !== state.workBytes) throw new RecoveryHold(CONVERTED_BYTES);
  } finally {
    rmSync(probe, { recursive: true, force: true });
    rmSync(join(scratch, "bytes-probe.index"), { force: true });
  }
}

function objectEnv(scratch: string, commonDir: string): NodeJS.ProcessEnv {
  return { GIT_OBJECT_DIRECTORY: join(scratch, "objects"), GIT_ALTERNATE_OBJECT_DIRECTORIES: join(commonDir, "objects") };
}

/**
 * `-c` options that switch off every filter driver configured for `dir`, at any scope, so a
 * maintenance read or a replay never starts an external clean, smudge or process command. Git
 * then reads and writes the raw bytes; built-in conversion (line endings, `ident`, encodings)
 * still applies, and the raw-byte digest catches any difference it makes.
 */
async function filtersOff(dir: string): Promise<string[]> {
  const keys = await git(["-C", dir, "config", "--name-only", "--get-regexp", "^filter\\."]).catch(() => "");
  const names = new Set(keys.split("\n").map(key => /^filter\.(.+)\.[^.]+$/.exec(key.trim())?.[1]).filter((name): name is string => !!name));
  return [...names].flatMap(name => ["clean", "smudge", "process"].flatMap(key => ["-c", `filter.${name}.${key}=`])
    .concat(["-c", `filter.${name}.required=false`]));
}

/**
 * A local-path origin is resolved against the checkout's top level, where Git itself resolves it,
 * so scratch fetches and a restored checkout name the same repository. URLs are kept as written.
 */
function absoluteOrigin(url: string, top: string): string {
  if (/^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(url)) return url;
  const colon = url.indexOf(":");
  const slash = url.indexOf("/");
  if (colon > 0 && (slash === -1 || colon < slash)) return url;
  if (isAbsolute(url)) return url;
  // Git resolves a relative path component by component, following a link before its `..`, so a
  // lexical `resolve` could name a different repository. The OS realpath resolves it the same way.
  try { return realpathSync.native(`${top}/${url}`); } catch { return resolve(top, url); }
}

/**
 * `url` without credentials, for anything stored or written to a restored checkout. An http(s) URL
 * loses its whole userinfo (a token is often the user name); any other URL keeps its user name,
 * which ssh needs, and loses only a password. Paths and scp-style addresses carry no password.
 */
export function withoutCredentials(url: string): string {
  return url.replace(/^([A-Za-z][A-Za-z0-9+.-]*:\/\/)([^/?#@]*)@/, (_match, scheme: string, info: string) => {
    if (/^https?:\/\/$/i.test(scheme)) return scheme;
    const user = info.split(":", 1)[0]!;
    return user ? `${scheme}${user}@` : scheme;
  });
}

/**
 * Called before every read of a source checkout: each Git command run in it, the index copy and
 * each working file. It throws once capture may no longer read, so a grant revoked or a cleanup
 * mode switched while one command runs stops the next read instead of the whole helper.
 */
export type SourceGuard = () => void;

/**
 * `git` for commands that can read the source checkout or its object store (directly, or from
 * scratch through an alternate): each one runs only after `guard` passes.
 */
function guarded(guard: SourceGuard): typeof git {
  return (args, env, input) => { guard(); return git(args, env, input); };
}

/**
 * Read HEAD, the index and the working files of `source` into trees in `scratch`'s private
 * object store. The source's index is copied, never locked or rewritten.
 */
export async function readSourceState(source: string, scratch: string, label = "read", guard: SourceGuard = () => {}): Promise<SourceState> {
  const sgit = guarded(guard);
  const [top, commonDir, indexPath] = (await sgit(["-C", source, "rev-parse", "--path-format=absolute",
    "--show-toplevel", "--git-common-dir", "--git-path", "index"])).trim().split("\n");
  if (!top || !commonDir || !indexPath) throw new RecoveryHold("The checkout is not a readable Git working tree.");
  const format = await repositoryObjectFormat(source, sgit);
  const headOid = oid(await sgit(["-C", source, "rev-parse", "--verify", "-q", "HEAD^{commit}"])
    .catch(() => { throw new RecoveryHold("The checkout has no commit to recover from."); }), "HEAD");
  const branch = (await sgit(["-C", source, "symbolic-ref", "-q", "--short", "HEAD"]).catch(() => "")).trim() || null;
  mkdirSync(join(scratch, "objects"), { recursive: true, mode: 0o700 });
  const env = objectEnv(scratch, commonDir);
  // Any command that writes an index may hash a racily clean entry, which runs filters too.
  guard();
  const off = await filtersOff(source);
  const staged = join(scratch, `${label}.index`);
  guard();
  // The copy takes the source's mode, read-only under a read grant, and Git rewrites it only when
  // its cache-tree is stale: replace any earlier read under this label and make the copy writable.
  rmSync(staged, { force: true });
  try { copyFileSync(indexPath, staged); } catch { throw new RecoveryHold("The checkout's index is unreadable."); }
  chmodSync(staged, 0o600);
  // An intent-to-add entry (`git add -N`) is a flag on an index entry. A tree cannot carry it, so
  // `write-tree` would drop it and Restore would leave the file untracked. diff-files reports
  // exactly those entries as added: every other index entry is compared, never added.
  if (await sgit(["-C", source, ...off, "diff-files", "-z", "--name-only", "--diff-filter=A"], { ...env, GIT_INDEX_FILE: staged }))
    throw new RecoveryHold(INTENT_TO_ADD);
  const indexTree = oid(await sgit(["-C", source, ...off, "write-tree"], { ...env, GIT_INDEX_FILE: staged })
    .catch(error => { throw new RecoveryHold(`The index cannot be represented: ${String((error as Error).message)}`); }), "index");
  // Start the working-file index from the staged tree with no stat data, so Git hashes every
  // file. A copied index would carry a new mtime and could trust stale stat data for a
  // same-size rewrite within one timestamp.
  const working = join(scratch, `${label}.work.index`);
  await sgit(["-C", source, ...off, "read-tree", indexTree], { ...env, GIT_INDEX_FILE: working });
  await sgit(["-C", source, ...off, "add", "-A", "--", ":/"], { ...env, GIT_INDEX_FILE: working });
  const workTree = oid(await sgit(["-C", source, ...off, "write-tree"], { ...env, GIT_INDEX_FILE: working }), "working files");
  const headTree = oid(await sgit(["-C", source, "rev-parse", "HEAD^{tree}"], env), "HEAD tree");
  // `git add` records an embedded repository as a gitlink, which is a pointer, not content.
  const links = async (tree: string) => new Set((await sgit(["-C", source, "ls-tree", "-r", "-z", tree], env))
    .split("\0").filter(line => line.startsWith("160000 ")));
  const committed = await links(headTree);
  for (const tree of [indexTree, workTree]) {
    for (const link of await links(tree)) {
      if (!committed.has(link)) throw new RecoveryHold("A nested repository or changed submodule cannot be represented in a recovery diff.");
    }
  }
  // A gitlink records only the submodule's commit. Uncommitted work inside a submodule leaves
  // it unchanged, so a dirty submodule would otherwise look like a clean, empty delta.
  for (const link of await links(workTree)) await requireCleanSubmodule(source, link.slice(link.indexOf("\t") + 1), guard);
  const workBytes = await workingBytes(source, workTree, env, guard);
  const state = { commonDir, objectFormat: format, headOid, headTree, indexTree, workTree, workBytes, branch };
  return { ...state, fingerprint: recoveryFingerprint(state) };
}

const DIRTY_SUBMODULE = "A submodule has uncommitted changes that a recovery diff cannot represent.";
export const INTENT_TO_ADD = "The index has an intent-to-add entry (git add -N), which a recovery diff cannot represent. Stage the file or remove the entry; capture retries.";

/** Hold unless the submodule at `path` is absent or empty (uninitialized), or has no local changes. */
async function requireCleanSubmodule(source: string, path: string, guard: SourceGuard): Promise<void> {
  const dir = join(source, path);
  let entries: string[];
  guard();
  try { entries = readdirSync(dir); } catch (error) {
    // Only a missing directory is an uninitialized submodule; anything unreadable might hold work.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw new RecoveryHold("A submodule's working tree is unreadable.");
  }
  if (!entries.length) return;
  if (!entries.includes(".git")) throw new RecoveryHold(DIRTY_SUBMODULE);
  guard();
  const off = await filtersOff(dir);
  const status = await guarded(guard)(["-C", dir, ...off, "status", "--porcelain=v1", "--untracked-files=normal", "--ignore-submodules=none"])
    .catch(() => { throw new RecoveryHold("A submodule's working tree is unreadable."); });
  if (status.trim()) throw new RecoveryHold(DIRTY_SUBMODULE);
}

export const UNPUBLISHED_SUBMODULE = "A submodule commit the checkout records is not on any of that submodule's remote branches, so a recovery diff cannot carry it. Push the submodule commit; capture retries.";

/**
 * Hold unless every submodule commit that an unpublished commit, the index or the working files
 * record beyond the published base is on one of that submodule's remote-tracking branches. The
 * item carries only the gitlinks, never the submodule's objects, so a commit made only inside the
 * submodule would be lost with the checkout. Remote-tracking branches are the submodule's own
 * record of its remote as of its last fetch or push; capture does not contact the submodule's
 * remote. The trees are read in the scratch fetch repository, which borrows the source's object
 * store, so every command is guarded.
 */
export async function requirePublishedSubmodules(source: string, scratch: string, state: SourceState, baseOid: string, baseTree: string,
  guard: SourceGuard = () => {}): Promise<void> {
  const sgit = guarded(guard);
  const fetchRepo = join(scratch, "fetch.git");
  const links = async (tree: string) => new Map((await sgit(["-C", fetchRepo, "ls-tree", "-r", "-z", tree])).split("\0")
    .filter(line => line.startsWith("160000 "))
    .map(line => [line.slice(line.indexOf("\t") + 1), line.slice(0, line.indexOf("\t")).split(" ")[2]!] as const));
  const published = await links(baseTree);
  const recorded = new Set<string>();
  // Every unpublished commit is preserved in the item, so each one's gitlinks count, not only HEAD's.
  const unpublished = (await sgit(["-C", fetchRepo, "rev-list", state.headOid, "--not", baseOid])).split("\n").filter(Boolean);
  for (const tree of new Set([...unpublished, state.indexTree, state.workTree])) {
    for (const [path, commit] of await links(tree)) if (published.get(path) !== commit) recorded.add(`${path}\0${commit}`);
  }
  for (const entry of recorded) {
    const [path, commit] = entry.split("\0") as [string, string];
    const dir = join(source, path);
    guard();
    // An uninitialized submodule has no objects to prove the commit is published.
    if (!existsSync(join(dir, ".git"))) throw new RecoveryHold(UNPUBLISHED_SUBMODULE);
    const remote = await sgit(["-C", dir, "for-each-ref", "--contains", commit, "--format=%(refname)", "refs/remotes"])
      .catch(() => "");
    if (!remote.trim()) throw new RecoveryHold(UNPUBLISHED_SUBMODULE);
  }
}

export interface PublishedBase {
  baseOid: string;
  originUrl: string;
  publishedRef: string;
}

/**
 * Refresh the published branch from origin into scratch and choose the unique merge base. The
 * scratch repository borrows the source's object store, so its commands are guarded too.
 * The upstream counts only when it tracks origin; otherwise origin's default branch is used.
 * An episode's starting HEAD or a local tracking ref never stands in for publication.
 */
export async function verifyPublishedBase(source: string, scratch: string, state: SourceState,
  onFetch: () => void = () => {}, guard: SourceGuard = () => {}): Promise<PublishedBase> {
  const sgit = guarded(guard);
  const configured = (await sgit(["-C", source, "remote", "get-url", "origin"]).catch(() => "")).trim();
  if (!configured) throw new RecoveryHold("The repository has no origin remote to verify a published base.");
  const top = (await sgit(["-C", source, "rev-parse", "--show-toplevel"])).trim();
  // The fetch uses the configured URL as written; only a credential-free copy is returned, stored
  // and written into a restored checkout.
  const fetchUrl = absoluteOrigin(configured, top);
  const fetchRepo = join(scratch, "fetch.git");
  await git(["init", "-q", "--bare", `--object-format=${state.objectFormat}`, fetchRepo]);
  writeFileSync(join(fetchRepo, "objects", "info", "alternates"), `${join(state.commonDir, "objects")}\n${join(scratch, "objects")}\n`);
  const candidates: string[] = [];
  if (state.branch) {
    const remote = (await sgit(["-C", source, "config", "--get", `branch.${state.branch}.remote`]).catch(() => "")).trim();
    const merge = (await sgit(["-C", source, "config", "--get", `branch.${state.branch}.merge`]).catch(() => "")).trim();
    if (remote === "origin" && merge.startsWith("refs/heads/")) candidates.push(merge);
  }
  onFetch();
  const symref = await sgit(["-C", source, "ls-remote", "--symref", "origin", "HEAD"]).catch(error => {
    throw new RecoveryHold(`Could not verify origin: ${(error as Error).message}`);
  });
  const fallback = /^ref: (refs\/heads\/\S+)\s+HEAD$/m.exec(symref)?.[1];
  if (fallback && !candidates.includes(fallback)) candidates.push(fallback);
  if (!candidates.length) throw new RecoveryHold("Could not verify origin's default branch.");
  let publishedRef: string | null = null;
  let failure = "";
  for (const ref of candidates) {
    try {
      await sgit(["-C", fetchRepo, "fetch", "-q", "--no-tags", "--no-write-fetch-head", fetchUrl, `+${ref}:refs/published/base`]);
      publishedRef = ref;
      break;
    } catch (error) { failure = (error as Error).message; }
  }
  if (!publishedRef) throw new RecoveryHold(`Could not refresh the published branch from origin: ${failure}`);
  guard();
  const result = await run("git", [...SAFE, "-C", fetchRepo, "merge-base", "--all", state.headOid, "refs/published/base"],
    { env: isolatedGitEnvironment({ GIT_OPTIONAL_LOCKS: "0" }), timeoutMs: GIT_TIMEOUT_MS });
  const bases = result.stdout.split("\n").map(line => line.trim()).filter(Boolean);
  if (result.code !== 0 && result.code !== 1) throw new RecoveryHold(`Could not compute the published base: ${result.stderr.trim()}`);
  if (!bases.length) throw new RecoveryHold("The checkout's history is unrelated to the published branch.");
  if (bases.length > 1) throw new RecoveryHold("The published base is ambiguous: the checkout has more than one merge base with origin.");
  const baseOid = oid(bases[0]!, "base");
  await sgit(["-C", fetchRepo, "cat-file", "-e", `${baseOid}^{commit}`]);
  return { baseOid, originUrl: withoutCredentials(fetchUrl), publishedRef };
}

export function deltasEmpty(state: SourceState, baseTree: string): boolean {
  return baseTree === state.headTree && state.headTree === state.indexTree && state.indexTree === state.workTree;
}

/**
 * A clean proof needs HEAD to be the verified published base itself as well as equal trees.
 * Unpublished commits that net to no change (a commit and its revert) are still unfinished
 * work: they get a recovery item that carries the commits, never a clean proof.
 */
export function cleanAtBase(state: SourceState, baseTree: string, baseOid: string): boolean {
  return state.headOid === baseOid && deltasEmpty(state, baseTree);
}

export async function treeOf(source: string, commit: string, guard: SourceGuard = () => {}): Promise<string> {
  return oid(await guarded(guard)(["-C", source, "rev-parse", `${commit}^{tree}`]), "base tree");
}

export interface RecoveryRefs {
  base: string;
  head: string;
  index: string;
  work: string;
}

/**
 * Build the self-contained recovery repository at `itemRepo`. It holds the base snapshot, the
 * original unpublished commits from the base to HEAD (their real objects, so their messages,
 * authors and order survive even when they net to no change), and two carrier commits for the
 * saved index and working files. Commits the unpublished history rests on (the base, and any
 * older commit a merged side branch started from) are shallow boundaries with full trees, so
 * the item stays usable after the original checkout and its repository change.
 */
export async function buildRecoveryItem(source: string, scratch: string, itemRepo: string, state: SourceState, baseOid: string,
  guard: SourceGuard = () => {}): Promise<RecoveryRefs> {
  const sgit = guarded(guard);
  const env = { ...objectEnv(scratch, state.commonDir), ...IDENTITY };
  const commit = async (tree: string, parent: string, message: string) =>
    oid(await sgit(["-C", source, "commit-tree", tree, "-p", parent, "-m", message], env), message);
  const index = await commit(state.indexTree, state.headOid, "Recovered staged changes");
  const work = await commit(state.workTree, index, "Recovered working files");
  const objects = new Set([index, work]);
  const boundaries = new Set([baseOid]);
  // Every object of the unpublished commits, and the commits that history rests on.
  for (const line of (await sgit(["-C", source, "rev-list", "--objects", "--boundary", state.headOid, "--not", baseOid], env)).split("\n")) {
    const [id] = line.split(" ");
    if (!id) continue;
    if (id.startsWith("-")) boundaries.add(id.slice(1));
    else objects.add(id);
  }
  // Boundary commits are shallow in the item: each needs its commit and full tree.
  for (const line of (await sgit(["-C", source, "rev-list", "--objects", "--no-walk", ...boundaries], env)).split("\n")) {
    const [id] = line.split(" ");
    if (id) objects.add(id);
  }
  for (const tree of new Set([state.indexTree, state.workTree])) {
    objects.add(tree);
    for (const line of (await sgit(["-C", source, "ls-tree", "-r", "-t", "-z", tree], env)).split("\0")) {
      const match = /^\d+ (blob|tree) ([0-9a-f]+)\t/.exec(line);
      if (match) objects.add(match[2]!);
    }
  }
  await git(["init", "-q", "--bare", `--object-format=${state.objectFormat}`, itemRepo]);
  await sgit(["-C", source, "pack-objects", "-q", join(itemRepo, "objects", "pack", "pack")], env, [...objects].join("\n") + "\n");
  writeFileSync(join(itemRepo, "shallow"), [...boundaries].sort().join("\n") + "\n");
  const refs = { base: baseOid, head: state.headOid, index, work };
  for (const [name, value] of Object.entries(refs)) await git(["-C", itemRepo, "update-ref", `refs/recovery/${name}`, value]);
  await git(["-C", itemRepo, "fsck", "--no-dangling", "--connectivity-only"]);
  return refs;
}

/** SHA-256 over every file of a recovery item, in path order. */
export function digestTree(root: string): string {
  const hash = createHash("sha256");
  const walk = (dir: string, prefix: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0)) {
      const path = join(dir, entry.name);
      const relative = prefix + entry.name;
      if (entry.isDirectory()) walk(path, relative + "/");
      else if (entry.isFile()) hash.update(`${relative}\0`).update(readFileSync(path)).update("\0");
      else hash.update(`${relative}\0other\0`);
    }
  };
  walk(root, "");
  return hash.digest("hex");
}

export interface ReplayExpectation {
  baseOid: string;
  /** The original HEAD commit: the restored branch must be exactly this commit. */
  headOid: string;
  headTree: string;
  indexTree: string;
  workTree: string;
  workBytes: string;
  branch: string | null;
  originUrl: string | null;
}

export interface ReplayOptions {
  /**
   * Where the configuration probes go: a directory on `dest`'s filesystem (so Git probes the same
   * settings), the daemon's own scratch whenever that is on it. Defaults to `dest`'s parent.
   */
  probeRoot?: string;
  /** `probeRoot` held open by the caller, already verified; the probes are created through it. Held here otherwise. */
  probeRootFd?: number;
  /** Runs before every Git command in `dest` and throws once `dest` is no longer the replay's own. */
  guard?: SourceGuard;
  /** Test seam: called with each probe once its Git commands are done, before it is read. */
  onProbe?: (probe: string) => void;
}

/** The branch a configuration probe is initialized on, so its HEAD has one exact expected content. */
const PROBE_BRANCH = "mission-control-probe";

/**
 * The configuration `git init --template=` and `git remote add` write on `root`'s filesystem. Two
 * probes are written, each a directory created exclusively through `root` held open at `rootFd`,
 * and every Git command in one runs only while `root` and the probe are still at their paths. Each
 * must hold exactly the entries those commands create, with HEAD exactly what initialization
 * writes, unchanged while it is read; the two configurations must be identical. The probes are
 * then removed, each only while it is the directory created for it, entry by entry under the
 * removal proof. Anything else keeps every probe left in place and holds the replay.
 */
async function probeConfig(root: string, rootFd: number, originUrl: string | null, format: ObjectFormat,
  onProbe: (probe: string) => void, guard: SourceGuard): Promise<string> {
  const probes: { path: string; identity: string; lines: string[] | null; config: string; head: string }[] = [];
  const kept = () => new RecoveryHold(`The configuration probes under ${root} hold files replay did not write and were left in place; review or remove them.`);
  for (let i = 0; i < 2; i++) {
    const name = `.config-probe-${randomUUID()}`;
    const path = join(root, name);
    guard();
    if (!heldAt(rootFd, root)) throw kept();
    const created = createDirectoryAt(rootFd, name);
    const fd = created ? holdDirectoryAt(rootFd, name) : null;
    if (fd === null) throw kept();
    try {
      const pgit = guarded(() => {
        guard();
        if (!heldAt(rootFd, root) || !heldAt(fd, path)) throw kept();
      });
      await pgit(["init", "-q", "--template=", `--object-format=${format}`, `--initial-branch=${PROBE_BRANCH}`, path]);
      if (originUrl) await pgit(["-C", path, "remote", "add", "origin", originUrl]);
      onProbe(path);
      const lines = manifestLines(path);
      const read = (file: string) => { try { return readFileSync(join(path, ".git", file), "utf8"); } catch { return ""; } };
      const config = read("config");
      const head = read("HEAD");
      const reread = manifestLines(path);
      probes.push({ path, identity: created!, lines: lines && reread && lines.join("") === reread.join("") ? lines : null, config, head });
    } finally { closeSync(fd); }
  }
  if (probes.some(p => !p.lines || !manifestEntries(p.lines).every(e => PROBE_ENTRIES.get(e.path) === e.kind)
    || p.head !== `ref: refs/heads/${PROBE_BRANCH}\n` || p.config !== probes[0]!.config)) throw kept();
  for (const probe of probes) if (!removeListed(probe.path, probe.lines!, probe.identity)) throw kept();
  return probes[0]!.config;
}

/**
 * Replay a recovery item into a fresh independent repository at `dest`: a recovery commit
 * with the captured HEAD content on top of the exact base, the saved index, and the working
 * files left unstaged. `dest` must be the empty directory the caller just created exclusively;
 * every Git command in it runs only after `options.guard` passes. `tmp` holds the private indexes
 * and stays outside the checkout and its parent. The record lists every entry `dest` holds once
 * replay is done, read where the operator never sees it.
 */
export async function replayRecoveryItem(itemRepo: string, dest: string, tmp: string, expected: ReplayExpectation, label: string,
  options: ReplayOptions = {}): Promise<ReplayRecord> {
  const guard = options.guard ?? (() => {});
  const dgit = guarded(guard);
  mkdirSync(tmp, { recursive: true, mode: 0o700 });
  // The item's own object format: the replayed checkout keeps the original object IDs.
  const format = await repositoryObjectFormat(itemRepo);
  // The configuration replay will leave, written by the same commands before `dest` is touched.
  const probeRoot = options.probeRoot ?? dirname(dest);
  const probeRootFd = options.probeRootFd ?? holdDirectory(probeRoot);
  if (probeRootFd === null) throw new RecoveryHold(`The configuration probe location ${probeRoot} could not be opened.`);
  let config: string;
  try {
    config = await probeConfig(probeRoot, probeRootFd, expected.originUrl, format, options.onProbe ?? (() => {}), guard);
  } finally { if (options.probeRootFd === undefined) closeSync(probeRootFd); }
  guard();
  let empty = false;
  try { empty = readdirSync(dest).length === 0; } catch { /* reported below */ }
  if (!empty) throw new RecoveryHold("The replay destination is not the empty directory created for it.");
  // No template: the repository holds only what the commands below write (see `replayedEntries`).
  await dgit(["init", "-q", "--template=", `--object-format=${format}`, dest]);
  await dgit(["-C", dest, "fetch", "-q", "--no-tags", "--update-shallow", "--no-write-fetch-head", itemRepo, "+refs/recovery/*:refs/recovery/*"]);
  const branch = replayBranch(expected, label);
  await dgit(["-C", dest, "update-ref", `refs/heads/${branch}`, "refs/recovery/head"]);
  await dgit(["-C", dest, "symbolic-ref", "HEAD", `refs/heads/${branch}`]);
  const working = join(tmp, "checkout.index");
  await checkoutWorkingFiles(dest, expected.workTree, working, {}, dgit, guard);
  guard();
  const off = await filtersOff(dest);
  await dgit(["-C", dest, ...off, "read-tree", expected.indexTree]);
  guard();
  await run("git", [...SAFE, "-C", dest, ...off, "update-index", "-q", "--refresh"], { env: isolatedGitEnvironment(), timeoutMs: GIT_TIMEOUT_MS });
  for (const name of ["base", "head", "index", "work"]) await dgit(["-C", dest, "update-ref", "-d", `refs/recovery/${name}`]);
  if (expected.originUrl) await dgit(["-C", dest, "remote", "add", "origin", expected.originUrl]);
  await verifyReplay(dest, tmp, expected, guard);
  const entries = manifestLines(dest);
  if (!entries) throw new RecoveryHold("The replayed checkout could not be read back.");
  return { config, entries };
}

/** What replay wrote that Git's own checks do not cover, recorded where the operator never sees it. */
export interface ReplayRecord {
  config: string;
  /** Every entry under the replayed checkout when replay finished, as `manifestLines` reads it. */
  entries: string[];
}

/**
 * Prove that every replayed file holds what replay wrote, not just that it is at an expected path:
 * the commit, index and working bytes verify, every object hashes to its name, and HEAD, the
 * branch, the shallow list and the configuration hold their exact bytes. Read-only: scratch goes to
 * `scratch`, outside `dest` and its workspace.
 */
export async function proveReplay(itemRepo: string, dest: string, scratch: string, expected: ReplayExpectation, label: string, record: ReplayRecord): Promise<void> {
  await verifyReplay(dest, scratch, expected);
  const unproven = () => new RecoveryHold("The replayed checkout holds files the replay did not write.");
  const read = (path: string) => { try { return readFileSync(join(dest, ".git", path), "utf8"); } catch { throw unproven(); } };
  const lines = (text: string) => text.split("\n").filter(Boolean).sort().join("\n");
  const branch = replayBranch(expected, label);
  if (read("config") !== record.config || read("HEAD") !== `ref: refs/heads/${branch}\n`
    || read(`refs/heads/${branch}`) !== `${expected.headOid}\n`
    || lines(read("shallow")) !== lines(readFileSync(join(itemRepo, "shallow"), "utf8"))) throw unproven();
  const fsck = await run("git", [...SAFE, "-C", dest, "fsck", "--no-dangling", "--no-progress", "--strict"],
    { env: isolatedGitEnvironment({ GIT_OPTIONAL_LOCKS: "0" }), timeoutMs: GIT_TIMEOUT_MS });
  if (fsck.code !== 0) throw unproven();
  // fsck proves each object hashes to its name, not that replay fetched it: the object store must
  // hold exactly the item's objects, each stored once, so no added object (even a valid one, or a
  // second copy in another pack) passes.
  const objects = async (repo: string) => (await git(["-C", repo, "cat-file", "--batch-all-objects", "--batch-check=%(objectname)"]))
    .split("\n").filter(Boolean).sort();
  const held = await objects(dest);
  if (held.join("\n") !== (await objects(itemRepo)).join("\n")) throw unproven();
  const counts = Object.fromEntries((await git(["-C", dest, "count-objects", "-v"])).split("\n").filter(Boolean)
    .map(line => [line.slice(0, line.indexOf(":")), line.slice(line.indexOf(":") + 1).trim()]));
  if (Number(counts.count) + Number(counts["in-pack"]) !== held.length || Number(counts.garbage) !== 0) throw unproven();
}

function replayBranch(expected: ReplayExpectation, label: string): string {
  return `recovery/${(expected.branch ?? "detached").replace(/[^A-Za-z0-9._/-]/g, "-")}-${label}`;
}

/** Every entry `git init --template=` and `git remote add` create in the configuration probe. */
const PROBE_ENTRIES = new Map<string, EntryKind>([[".git", "d"], [".git/HEAD", "f"], [".git/config", "f"], [".git/objects", "d"],
  [".git/objects/info", "d"], [".git/objects/pack", "d"], [".git/refs", "d"], [".git/refs/heads", "d"], [".git/refs/tags", "d"]]);
const LOOSE_OBJECT_DIR = /^\.git\/objects\/[0-9a-f]{2}$/;
const LOOSE_OBJECT = /^\.git\/objects\/[0-9a-f]{2}\/[0-9a-f]{38}(?:[0-9a-f]{24})?$/;
const PACK_FILE = /^\.git\/objects\/pack\/pack-[0-9a-f]{40}(?:[0-9a-f]{24})?\.(?:pack|idx|rev)$/;

/**
 * Whether a path inside a replayed checkout, with its kind, is one replay writes: the captured
 * working files and their directories, and the Git metadata that `init --template=`, `fetch`,
 * `update-ref`, `symbolic-ref`, `read-tree` and `remote add` create with reflogs off. Anything
 * else, a note in `.git` included, did not come from the replay.
 */
export async function replayedEntries(itemRepo: string, expected: ReplayExpectation, label: string): Promise<(path: string, kind: EntryKind) => boolean> {
  const allowed = new Map<string, EntryKind>();
  const withParents = (path: string, kind: EntryKind) => {
    allowed.set(path, kind);
    for (let at = path.lastIndexOf("/"); at > 0; at = path.lastIndexOf("/", at - 1)) allowed.set(path.slice(0, at), "d");
  };
  for (const line of (await git(["-C", itemRepo, "ls-tree", "-r", "-z", "--full-tree", expected.workTree])).split("\0")) {
    if (!line) continue;
    const mode = line.slice(0, line.indexOf(" "));
    withParents(line.slice(line.indexOf("\t") + 1), mode === "120000" ? "l" : mode === "160000" ? "d" : "f");
  }
  for (const [path, kind] of [[".git/HEAD", "f"], [".git/config", "f"], [".git/index", "f"], [".git/shallow", "f"],
    [".git/objects/info", "d"], [".git/objects/pack", "d"], [".git/refs/tags", "d"], [".git/refs/recovery", "d"],
    [`.git/refs/heads/${replayBranch(expected, label)}`, "f"]] as const) withParents(path, kind);
  return (path, kind) => allowed.get(path) === kind
    || (kind === "d" && LOOSE_OBJECT_DIR.test(path))
    || (kind === "f" && (LOOSE_OBJECT.test(path) || PACK_FILE.test(path)));
}

/** True when a quiet Git comparison finds no difference (exit 0), false when it finds one (exit 1). */
async function gitSame(args: string[], env: NodeJS.ProcessEnv): Promise<boolean> {
  const result = await run("git", [...SAFE, ...args], {
    env: isolatedGitEnvironment({ GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0", GIT_ASKPASS: "", ...env }), timeoutMs: GIT_TIMEOUT_MS,
  });
  if (result.code === 0 || result.code === 1) return result.code === 0;
  throw new Error(`git ${args[2] ?? args[0]} failed: ${(result.stderr || result.stdout).trim()}`);
}

/**
 * Verify a replayed checkout's HEAD content, index and working files against the capture.
 * Verification only reads `dest`: both indexes it compares are private copies in `tmp`, and no
 * object is written or freshened there, so a verified destination still holds exactly what was
 * promoted and the ownership proof journaled at promotion still describes it.
 */
export async function verifyReplay(dest: string, tmp: string, expected: ReplayExpectation, guard: SourceGuard = () => {}): Promise<void> {
  mkdirSync(tmp, { recursive: true, mode: 0o700 });
  const git = guarded(guard);
  // The exact original commit, which fixes its whole unpublished history, on top of the base.
  const [headOid, headTree] = (await git(["-C", dest, "rev-parse", "HEAD", "HEAD^{tree}"])).trim().split("\n");
  const onBase = await git(["-C", dest, "merge-base", "--is-ancestor", expected.baseOid, "HEAD"]).then(() => true, () => false);
  if (headOid !== expected.headOid || headTree !== expected.headTree || !onBase) throw new RecoveryHold("The restored commit content did not verify.");
  // The saved index, read from a private copy and compared entry by entry with the captured tree.
  guard();
  const off = await filtersOff(dest);
  const staged = join(tmp, "verify-staged.index");
  try { copyFileSync(join(dest, ".git", "index"), staged); } catch { throw new RecoveryHold("The restored index did not verify."); }
  guard();
  if (!(await gitSame(["-C", dest, ...off, "diff-index", "--cached", "--quiet", expected.indexTree, "--"], { GIT_INDEX_FILE: staged })))
    throw new RecoveryHold("The restored index did not verify.");
  // The working files the way `add -A` sees them: every captured path matches on disk, in
  // content and mode, and no other file that is not ignored is present.
  const index = join(tmp, "verify.index");
  rmSync(index, { force: true });
  await git(["-C", dest, ...off, "read-tree", expected.workTree], { GIT_INDEX_FILE: index });
  guard();
  await run("git", [...SAFE, "-C", dest, ...off, "update-index", "-q", "--refresh"],
    { env: isolatedGitEnvironment({ GIT_OPTIONAL_LOCKS: "0", GIT_INDEX_FILE: index }), timeoutMs: GIT_TIMEOUT_MS });
  const others = await git(["-C", dest, "ls-files", "-z", "--others", "--exclude-standard"], { GIT_INDEX_FILE: index });
  guard();
  if (others || !(await gitSame(["-C", dest, ...off, "diff-files", "--quiet"], { GIT_INDEX_FILE: index })))
    throw new RecoveryHold("The restored working files did not verify.");
  // The tree check goes through Git's conversion; the bytes on disk must match exactly too.
  if (await workingBytes(dest, expected.workTree, {}, guard) !== expected.workBytes) throw new RecoveryHold(CONVERTED_BYTES);
}
