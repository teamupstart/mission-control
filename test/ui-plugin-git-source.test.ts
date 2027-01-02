// Reading a plugin from a Git link: which links are taken, which commit one leads to, what its
// files may be, and that nothing in a repository or in this computer's Git settings can run.
// Repositories are local. Only the transport is replaced, so every Git command is the real one.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import test, { beforeEach } from "node:test";
import { PLUGIN_SECTION } from "../src/shared/plugin-api/v1/manifest.ts";
import { inspectPluginFolder } from "../src/server/ui-plugins/files.ts";
import { GitPlugins, GitReadingStopped, gitSourceKey, readPluginLink, type GitPluginDeps } from "../src/server/ui-plugins/git-source.ts";
import { FIXTURE_GIT_ENV } from "./helpers/fixture-git-env.ts";
import { pluginManifestText, writePluginFolder } from "./helpers/ui-plugin-folder.ts";
import { GitWeb, leftoverRepos, type ServedRepo } from "./helpers/ui-plugin-git.ts";
import { tempDir } from "./temp-root.mjs";

const LINK = "https://git.example.com/acme/boards";
let root = "";
let web: GitWeb;
let repo: ServedRepo;
beforeEach(() => {
  root = tempDir("ui-plugin-git-");
  web = new GitWeb(root);
  repo = web.repo("git.example.com/acme/boards");
  writePluginFolder(repo.work);
});

const plugins = (deps: GitPluginDeps = {}) => new GitPlugins({ transport: web.transport(), ...deps });
const refused = async (link: string, problem: RegExp, deps?: GitPluginDeps) => {
  await assert.rejects(plugins(deps).open(link), problem, link);
  assert.deepEqual(leftoverRepos(), [], link);
};
const version = (number: string) => ({ "plugin.json": pluginManifestText({ version: number }) });
const versionAt = async (link: string, deps?: GitPluginDeps) => (await plugins(deps).open(link)).files!.reading.manifest!.version;

test("a link's files are the same plugin as the same files in a folder", async () => {
  const commit = repo.commit({});
  const reading = await plugins().open(LINK);
  assert.deepEqual(reading.source, { kind: "git", address: LINK, github: null, ref: null, subfolder: "" });
  assert.equal(reading.commit, commit);
  const folder = await inspectPluginFolder(repo.work);
  assert.equal(reading.files!.fingerprint, folder.fingerprint);
  assert.deepEqual(reading.files!.files, folder.files);
  assert.deepEqual(leftoverRepos(), []);
});

test("a branch, a tag, a full commit and a folder each choose what is read", async () => {
  const first = repo.commit(version("1.0.0"));
  repo.tag("v1");
  repo.tag("v1-signed", "-a", "-m", "annotated");
  repo.commit(version("2.0.0"), "next/board");
  repo.commit({ ...version("3.0.0"), "plugins/board/plugin.json": pluginManifestText({ version: "4.0.0" }),
    [`plugins/board/${PLUGIN_SECTION}/board.html`]: "b", [`plugins/board/${PLUGIN_SECTION}/stats.html`]: "s", [`plugins/board/${PLUGIN_SECTION}/background.html`]: "g" });
  assert.equal(await versionAt(LINK), "3.0.0");
  assert.equal(await versionAt(`${LINK}.git`), "3.0.0");
  assert.equal(await versionAt(`${LINK}#v1`), "1.0.0");
  assert.equal(await versionAt(`${LINK}#v1-signed`), "1.0.0");
  assert.equal(await versionAt(`${LINK}#next/board`), "2.0.0");
  assert.equal(await versionAt(`${LINK}#${first}`), "1.0.0");
  assert.equal(await versionAt(`${LINK}#:plugins/board`), "4.0.0");
  assert.equal(await versionAt(`${LINK}#main:/plugins/board/`), "4.0.0");
  await refused(`${LINK}#gone`, /no branch or tag called "gone"/);
  await refused(`${LINK}#${first.slice(0, 8)}`, /use all 40 of its characters/);
  await refused(`${LINK}#${"a".repeat(40)}`, /There is no commit aaaaaaa|could not read|not our ref/i);
  await refused(`${LINK}#:nowhere`, /There is no folder "nowhere"/);
  await refused(`${LINK}#:plugin.json`, /folder "plugin\.json"/);
  await refused(`${LINK}#:plugins`, /There is no plugin\.json in the folder "plugins"/);
});

test("a commit is still found when the server only sends what a branch or tag leads to", async () => {
  const first = repo.commit(version("1.0.0"));
  repo.commit(version("2.0.0"));
  // The first version of Git's protocol refuses a commit that no branch or tag names.
  const transport = web.transport(["-c", "protocol.version=0"]);
  assert.equal(await versionAt(`${LINK}#${first}`, { transport }), "1.0.0");
  await refused(`${LINK}#${"a".repeat(40)}`, /There is no commit aaaaaaa in this repository/, { transport });
});

test("only plain https links are taken, and a sign-in in one is not repeated", () => {
  for (const [link, problem] of [
    ["http://git.example.com/a", /Only https/], ["ssh://git.example.com/a", /Only https/], ["file:///tmp/a", /Only https/],
    ["git@example.com:a/b", /Enter an https link|Only https/], ["ext::sh -c id", /Only https|Enter an https link/],
    [`${LINK}?ref=main`, /"\?" in it/], ["https://git.example.com/", /names a host and no repository/],
    [`${LINK}#--upload-pack=x`, /not the name of a branch/], [`${LINK}#a..b`, /not the name of a branch/], [`${LINK}#a%20b`, /not the name of a branch/],
    [`${LINK}#main:../up`, /not a folder inside/], [`${LINK}#main:.git`, /not a folder inside/], [`${LINK}#%zz`, /cannot be read/],
    ["https://github.com/acme", /not the address of a GitHub repository/], ["https://github.com/acme/boards/pull/4", /repository's own address/],
    ["https://github.com/acme/boards/tree/main#v1", /twice/],
  ] as const) assert.throws(() => readPluginLink(link), problem, link);
  // In parts, so this file holds nothing shaped like a real sign-in.
  for (const signIn of [["someone", "made-up"], ["made-up"]]) {
    const link = LINK.replace("//", `//${signIn.join(":")}@`);
    assert.match(link, /made-up@git\.example\.com/);
    assert.throws(() => readPluginLink(link), (error: Error) => /user name or password/.test(error.message) && !error.message.includes("made-up"));
  }
  const key = (link: string) => { const { address, subfolder } = readPluginLink(link); return gitSourceKey({ kind: "git", github: null, address, subfolder, ref: null }); };
  assert.equal(key(`${LINK}.git`), key(`${LINK}/`));
  assert.notEqual(key(`${LINK}#:a`), key(`${LINK}#:b`));
});

test("an address copied from GitHub finds where its branch ends and its folder begins", async () => {
  const github = web.repo("github.com/acme/boards");
  writePluginFolder(join(github.work, "plugins", "board"));
  const commit = github.commit({}, "team/main");
  const gh: GitPluginDeps["gh"] = async () =>
    ({ code: 0, stdout: '{"id":7,"full_name":"acme/boards"}', stderr: "", signal: null, timedOut: false, aborted: false, notStarted: false });
  for (const link of ["https://github.com/acme/boards/tree/team/main/plugins/board", `https://www.github.com/acme/boards/tree/${commit}/plugins/board`]) {
    const { source, commit: read } = await plugins({ gh }).open(link);
    assert.deepEqual(source, { kind: "git", address: "https://github.com/acme/boards", github: 7, ref: link.includes(commit) ? commit : "team/main", subfolder: "plugins/board" });
    assert.equal(read, commit);
  }
  await refused("https://github.com/acme/boards/tree/other/plugins", /no branch or tag called "other"/, { gh });
});

test("links, submodules and files that are too large are refused before they are read", async () => {
  repo.commit({});
  const inner = repo.git("rev-parse", "HEAD");
  repo.git("update-index", "--add", "--cacheinfo", `160000,${inner},inner`);
  repo.push("a submodule", "submodule");
  await refused(`${LINK}#submodule`, /"inner" is another Git repository/);
  repo.git("reset", "--quiet", inner);
  repo.git("update-index", "--add", "--cacheinfo", `120000,${repo.git("rev-parse", "HEAD:plugin.json")},link.html`);
  repo.push("a link", "link");
  await refused(`${LINK}#link`, /"link\.html" is a link/);
  repo.git("reset", "--quiet", inner);
  const fileLimits = { files: 10, fileBytes: 4096, totalBytes: 8192 };
  repo.commit({ "large.bin": randomBytes(5000) }, "large");
  await refused(`${LINK}#large`, /"large\.bin" is larger than/, { fileLimits });
  repo.git("reset", "--quiet", "--hard", inner);
  repo.commit(Object.fromEntries(Array.from({ length: 11 }, (_, i) => [`f${i}`, "x"])), "many");
  await refused(`${LINK}#many`, /more than 10 files/, { fileLimits });
  // Every folder counts towards the same limit, with the plugin's own among them, as in a copy of it.
  repo.git("reset", "--quiet", "--hard", inner);
  repo.commit(Object.fromEntries(Array.from({ length: 5 }, (_, i) => [`a${i}/b/f`, "x"])), "folders");
  await refused(`${LINK}#folders`, /too many folders/, { fileLimits });
});

test("folders go as deep from a link as they do in a folder", async () => {
  const deep = (folders: number) => ({ [`${Array.from({ length: folders }, () => "d").join("/")}/f`]: "x" });
  repo.commit(deep(32));
  assert.equal((await plugins().open(LINK)).files!.fingerprint, (await inspectPluginFolder(repo.work)).fingerprint);
  repo.commit(deep(33));
  await refused(LINK, /too many folders/);
  await assert.rejects(inspectPluginFolder(repo.work), /too many folders/);
});

test("an annotated tag that did not move is not downloaded again", async () => {
  repo.commit({});
  repo.tag("v1", "-a", "-m", "annotated");
  const { source, commit } = await plugins().open(`${LINK}#v1`);
  assert.equal(commit, repo.git("rev-parse", "HEAD"));
  assert.deepEqual(await plugins().latest(source, new Set([commit])), { source, commit, files: null });
});

test("no hook, filter or setting of this computer's Git runs or redirects a download", async () => {
  repo.commit({ ".gitattributes": "* filter=evil diff=evil\n" });
  const marker = join(root, "ran");
  const hooks = join(root, "hooks");
  mkdirSync(hooks);
  for (const hook of ["reference-transaction", "post-checkout", "post-merge", "fsmonitor-watchman"]) {
    writeFileSync(join(hooks, hook), `#!/bin/sh\necho ${hook} >> '${marker}'\n`, { mode: 0o755 });
  }
  const settings = join(root, "gitconfig");
  const ran = `echo ran >> '${marker}'`;
  writeFileSync(settings, [
    `[core]\n hooksPath = ${hooks}\n fsmonitor = "${ran}"`, `[filter "evil"]\n smudge = "${ran}"\n clean = "${ran}"\n process = "${ran}"\n required = true`,
    `[credential]\n helper = "!${ran}"`, `[init]\n templateDir = ${hooks}`, `[url "file:///nowhere/"]\n insteadOf = file://`,
  ].join("\n"));
  const hostile = {
    GIT_CONFIG_GLOBAL: settings, GIT_DIR: join(root, "nowhere"), GIT_ASKPASS: join(hooks, "post-merge"), GIT_TEMPLATE_DIR: hooks,
    // Every Git command that still sees this one fails.
    GIT_CONFIG_COUNT: "not a number",
  };
  // The daemon can be started inside a repository, and that one's settings are not the plugin's either.
  const started = join(root, "started-here");
  execFileSync("git", ["init", "--quiet", started], { env: FIXTURE_GIT_ENV });
  execFileSync("git", ["-C", started, "config", "url.file:///nowhere/.insteadOf", "file://"], { env: FIXTURE_GIT_ENV });
  const home = process.cwd();
  const before = Object.keys(hostile).map((name) => [name, process.env[name]] as const);
  Object.assign(process.env, hostile);
  process.chdir(started);
  try {
    assert.equal(await versionAt(LINK), "1.0.0");
  } finally {
    process.chdir(home);
    // One by one. Assigning a new object to `process.env` leaves the real variables set for child processes.
    for (const [name, value] of before) {
      if (value === undefined) Reflect.deleteProperty(process.env, name);
      else process.env[name] = value;
    }
  }
  assert.equal(existsSync(marker), false);
  assert.deepEqual(leftoverRepos(), []);
});

test("a repository that is too large, too slow or not there says which, and leaves nothing", async () => {
  repo.commit({ "large.bin": randomBytes(300_000) });
  await refused(LINK, /larger than .* Keep the plugin in a smaller one/, { limits: { bytes: 100_000 } });
  // A server that accepts the connection and never answers.
  await refused(LINK, /took longer than/, { limits: { timeMs: 1_500 }, transport: { protocol: "ext", address: () => "ext::sleep 30" } });
  await refused("https://git.example.com/acme/gone", /There is no repository at git\.example\.com\/acme\/gone/);
  const empty = web.repo("git.example.com/acme/empty");
  assert.ok(empty);
  await refused("https://git.example.com/acme/empty", /no commits yet/);
  // Without the test transport, nothing but https is spoken whatever an address says.
  await refused(LINK, /./, { transport: { protocol: "https", address: () => `file://${repo.bare}` } });
});

test("turning plugins off stops a reading that is under way", async () => {
  repo.commit({});
  const stop = new AbortController();
  const reading = plugins({ transport: { protocol: "ext", address: () => "ext::sleep 30" } })
    .latest({ kind: "git", address: LINK, github: null, ref: null, subfolder: "" }, new Set(), stop.signal);
  setTimeout(() => stop.abort(), 100);
  await assert.rejects(reading, GitReadingStopped);
  assert.deepEqual(leftoverRepos(), []);
});

test("a commit whose files are already kept is not downloaded", async () => {
  const commit = repo.commit({});
  const { source } = await plugins().open(LINK);
  assert.deepEqual(await plugins().latest(source, new Set([commit])), { source, commit, files: null });
  repo.commit(version("2.0.0"));
  assert.equal((await plugins().latest(source, new Set([commit]))).files?.reading.manifest?.version, "2.0.0");
});
