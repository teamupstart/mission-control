// One way to name things: the named-option resolver, the target resolver, the picker, the `mctl get`
// catalogs and the did-you-mean for commands and flags. Commands run through the CLI's injectable IO
// and fetch seam against a fake daemon whose catalogs and session rows come from the real builders
// of `GET /dispatch/catalog/:name` and `GET /dispatch/sessions`, so no table lives in the test either.
import { BUILTIN_WORKFLOW_DEFAULTS } from "../src/shared/task.ts";
import { resolve as resolvePath } from "node:path";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { command as get } from "../src/cli/commands/get.ts";
import { runCli } from "../src/cli/index.ts";
import type { CliIo, Picker } from "../src/cli/commands/index.ts";
import {
  KeyDecoder,
  canPick,
  initialPickerState,
  pickerStep,
  renderPicker,
  visibleItems,
  type PickerKey,
} from "../src/cli/present/picker.ts";
import {
  failNamed,
  resolveEffort,
  resolveKind,
  resolveModel,
  resolvePersona,
  resolveProfile,
  resolveProvider,
  resolveRepo,
  resolveWorkflow,
  type Named,
} from "../src/cli/resolve/named.ts";
import { matchChoice } from "../src/cli/present/choices.ts";
import { pickItems, resolveTarget, type TargetRule } from "../src/cli/resolve/target.ts";
import {
  CATALOG_NAMES,
  CATALOG_SCHEMAS,
  assignSlugs,
  identityTag,
  slugify,
  type CatalogName,
} from "../src/shared/home-dispatch-catalog.ts";
import {
  kindsCatalog,
  modelsCatalog,
  personasCatalog,
  profilesCatalog,
  reposCatalog,
  workflowsCatalog,
} from "../src/server/home-dispatch/catalog.ts";
import { orderRows, sessionRow } from "../src/server/home-dispatch/session-list.ts";
import type { Session } from "../src/shared/types.ts";

const NOW = Date.UTC(2026, 11, 14, 12, 0, 0);
const MINUTE = 60_000;

// ---- the fake daemon: registries as fixtures, answers from the real builders ----

interface Registries {
  workflows: Array<{ id: string; name: string }>;
  personas: Array<{ id: string; name: string; builtin?: boolean }>;
  profiles: Array<{ id: string; name: string; builtin?: boolean }>;
  repos: string[];
  /** Path prefixes that really lead somewhere else, as the daemon sees them. */
  symlinks?: Record<string, string>;
  /** The slugs the daemon has handed out, by catalog and identity, kept across requests like the stored ledger. */
  ledgers?: Record<string, Record<string, string>>;
  sessions: Session[];
}

function registries(): Registries {
  return {
    workflows: [
      { id: "builtin-workflow:no-mistakes-review", name: "No Mistakes Review" },
      { id: "builtin-workflow:bug-fix-review", name: "Bug Fix Review" },
      { id: "wf-custom-1", name: "Nightly Audit" },
    ],
    personas: [
      { id: "builtin:architect", name: "Architect", builtin: true },
      { id: "persona-7", name: "Release Captain" },
    ],
    profiles: [
      { id: "builtin:sidekick", name: "Sidekick", builtin: true },
      { id: "profile-3", name: "Doc Gardener" },
    ],
    repos: ["/work/mission-control", "/work/other-repo"],
    sessions: [],
  };
}

function session(over: Record<string, unknown>): Session {
  return {
    id: "proc:ttys001:100:1", agent: "claude", runtime: "terminal", name: "adhoc-session", state: "idle",
    repoRoot: null, gitRoot: null, gitBranch: null, task: null, meta: null, cost: null, startedAt: null,
    firstSeen: NOW - 60 * MINUTE, lastSeen: NOW - 30 * MINUTE, lastActivity: null, ...over,
  } as unknown as Session;
}

function fakeDaemon(reg: Registries, calls: string[] = []): NonNullable<CliIo["fetch"]> {
  const ledger = (name: string): Record<string, string> => ((reg.ledgers ??= {})[name] ??= {});
  return async (url) => {
    calls.push(url);
    const parsed = new URL(url);
    const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200 });
    const catalog = /^\/dispatch\/catalog\/(.+)$/.exec(parsed.pathname)?.[1];
    if (catalog === "kinds") return json(kindsCatalog());
    if (catalog === "workflows") return json(workflowsCatalog({ workflows: reg.workflows, configured: {} as never, builtinDefaults: BUILTIN_WORKFLOW_DEFAULTS.v1, planStorage: "repository" }, ledger("workflows")));
    if (catalog === "models") return json(modelsCatalog());
    if (catalog === "personas") return json(personasCatalog(reg.personas, ledger("personas")));
    if (catalog === "profiles") return json(profilesCatalog(reg.profiles, ledger("profiles")));
    if (catalog === "repos") {
      const here = parsed.searchParams.get("here");
      const holds = (dir: string | null) => reg.repos.find((r) => dir === r || dir?.startsWith(r + "/")) ?? null;
      let path = parsed.searchParams.get("path");
      for (const [link, target] of Object.entries(reg.symlinks ?? {})) if (path?.startsWith(link)) path = target + path.slice(link.length);
      // The kernel collapses `..` only after symlinks are followed; the fake does the same last step.
      if (path !== null) path = resolvePath(path);
      return json(reposCatalog(reg.repos, holds(here), parsed.searchParams.has("path") ? holds(path) : undefined, ledger("repos")));
    }
    if (parsed.pathname === "/dispatch/sessions") {
      const rows = reg.sessions.map((s) => sessionRow(s, { residentName: () => null, needsYou: new Set() }));
      return json({ sessions: orderRows(rows) });
    }
    return new Response("{}", { status: 404 });
  };
}

function harness(reg: Registries, over: Partial<CliIo> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const calls: string[] = [];
  const io: CliIo = {
    stdout: (t) => out.push(t), stderr: (t) => err.push(t), env: {}, cwd: "/work/mission-control/src",
    stdinIsTty: false, now: () => NOW, fetch: fakeDaemon(reg, calls), ...over,
  };
  return { io, out, err, calls };
}

function ok<T>(named: Named<T>): T {
  assert.ok(named.ok, named.ok ? "" : named.message);
  return named.value;
}
function refused<T>(named: Named<T>): string {
  assert.equal(named.ok, false, "the name must be refused");
  assert.equal(named.ok ? 0 : named.code, 2);
  return named.ok ? "" : named.message;
}

// ---- 1. every option type accepts its slug and its display name in any letter case ----

test("every named option accepts its slug and its display name in any letter case", async () => {
  const { io } = harness(registries());
  for (const input of ["no-mistakes-review", "No Mistakes Review", "NO MISTAKES REVIEW", "nightly-audit", "NIGHTLY AUDIT"]) {
    assert.equal(ok(await resolveWorkflow(io, input)).kind, "workflow", input);
  }
  assert.equal(ok(await resolveWorkflow(io, "none")).kind, "none");
  assert.equal(ok(await resolveWorkflow(io, "None")).kind, "none");
  assert.equal(ok(await resolveWorkflow(io, "DEFAULT")).kind, "default");
  assert.equal(ok(await resolveWorkflow(io, "Nightly Audit")).id, "wf-custom-1");

  assert.equal(ok(await resolveKind(io, "ship")).slug, "ship");
  assert.equal(ok(await resolveKind(io, "BUGFIX")).slug, "bugfix");

  assert.equal(ok(await resolveProvider(io, "claude")).slug, "claude");
  assert.equal(ok(await resolveProvider(io, "claude code")).slug, "claude");
  assert.equal(ok(await resolveProvider(io, "CODEX")).slug, "codex");

  assert.equal(ok(await resolveModel(io, "claude-opus-5-5", "claude")).slug, "claude-opus-5-5");
  assert.equal(ok(await resolveModel(io, "OPUS 5.5", "claude")).slug, "claude-opus-5-5");

  assert.equal(ok(await resolveEffort(io, "high", "claude")).slug, "high");
  assert.equal(ok(await resolveEffort(io, "HIGH", "claude")).slug, "high");

  assert.equal(ok(await resolveRepo(io, "mission-control")).path, "/work/mission-control");
  assert.equal(ok(await resolveRepo(io, "OTHER-REPO")).path, "/work/other-repo");
  assert.equal(ok(await resolveRepo(io, "/work/other-repo")).slug, "other-repo");
  assert.equal(ok(await resolveRepo(io, "/work/other-repo/src/deep")).slug, "other-repo", "a path inside a repository names it");
  assert.equal(ok(await resolveRepo(io, "../../other-repo")).slug, "other-repo", "a relative path resolves against the working directory");

  assert.equal(ok(await resolvePersona(io, "architect")).id, "builtin:architect");
  assert.equal(ok(await resolvePersona(io, "release captain")).id, "persona-7");
  assert.equal(ok(await resolvePersona(io, "release-captain")).id, "persona-7");
  assert.equal(ok(await resolveProfile(io, "SIDEKICK")).id, "builtin:sidekick");
  assert.equal(ok(await resolveProfile(io, "Doc Gardener")).id, "profile-3");
});

// ---- 2. no prefix, no fuzzy guess; a miss names the closest and the valid choices ----

test("a unique prefix of a valid slug is refused with a did-you-mean naming the full slug", async () => {
  const { io } = harness(registries());
  const workflow = refused(await resolveWorkflow(io, "nightly"));
  assert.match(workflow, /unknown workflow nightly\. Did you mean nightly-audit\?/);
  assert.match(refused(await resolveProvider(io, "cla")), /Did you mean claude\?/);
  assert.match(refused(await resolveKind(io, "bug")), /Did you mean bugfix\?/);
  assert.match(refused(await resolvePersona(io, "arch")), /Did you mean architect\?/);
  assert.match(refused(await resolveRepo(io, "mission")), /Did you mean mission-control\?/);
  assert.match(refused(await resolveEffort(io, "hi", "claude")), /Did you mean high\?/);
  assert.match(refused(await resolveModel(io, "claude-opus", "claude")), /Did you mean claude-opus-5/);
});

test("a miss lists the valid choices, or the mctl get command when there are many", async () => {
  const { io } = harness(registries());
  const few = refused(await resolveKind(io, "wibble"));
  assert.match(few, /^unknown kind wibble\. Valid kinds: ship, bugfix, plan, scout, document, chat$/);
  const many = refused(await resolveModel(io, "wibble", "claude"));
  assert.match(many, /unknown model wibble for Claude Code\./);
  assert.match(many, /Run `mctl get models` to list them\./);
  assert.doesNotMatch(many, /claude-opus-5-5, /);
  assert.match(refused(await resolveRepo(io, "/elsewhere/else")), /no workspace repository holds the path \/elsewhere\/else.*mctl get repos/);
});

test("failNamed prints the miss on stderr with the usage line and returns its exit code", async () => {
  const h = harness(registries());
  const named = await resolveKind(h.io, "wibble");
  assert.ok(!named.ok);
  assert.equal(failNamed(h.io, "run", "mctl run <kind>", named), 2);
  assert.match(h.err.join(""), /^mctl run: unknown kind wibble\..*\nusage: mctl run <kind>\n$/s);
  assert.deepEqual(h.out, []);
});

// ---- 3. a model is scoped to the chosen provider ----

test("a model that belongs to another provider is refused with the provider it belongs to", async () => {
  const { io } = harness(registries());
  const message = refused(await resolveModel(io, "claude-opus-5-5", "codex"));
  assert.match(message, /model claude-opus-5-5 belongs to Claude Code \(claude\), not Codex/);
  assert.match(refused(await resolveModel(io, "Opus 5.5", "codex")), /belongs to Claude Code \(claude\)/);
  assert.equal(ok(await resolveModel(io, "gpt-6.2-sol", "codex")).slug, "gpt-6.2-sol");
});

// ---- 4. an item added to its owning registry is listed and resolvable with no CLI change ----

test("an item added to an owning registry is listed by mctl get and resolvable without a CLI change", async () => {
  const reg = registries();
  const before = harness(reg);
  assert.match(refused(await resolveWorkflow(before.io, "weekly-digest")), /unknown workflow/);
  assert.match(refused(await resolvePersona(before.io, "gremlin")), /unknown persona/);

  reg.workflows.push({ id: "wf-9", name: "Weekly Digest" });
  reg.personas.push({ id: "persona-9", name: "Gremlin" });
  reg.profiles.push({ id: "profile-9", name: "Night Owl" });
  reg.repos.push("/work/brand-new");
  const after = harness(reg);
  assert.equal(ok(await resolveWorkflow(after.io, "weekly-digest")).id, "wf-9");
  assert.equal(ok(await resolvePersona(after.io, "GREMLIN")).id, "persona-9");
  assert.equal(ok(await resolveProfile(after.io, "night-owl")).id, "profile-9");
  assert.equal(ok(await resolveRepo(after.io, "brand-new")).path, "/work/brand-new");

  assert.equal(await runCli(["get", "workflows"], after.io), 0);
  assert.match(after.out.join(""), /weekly-digest\s+Weekly Digest/);
  const personas = harness(reg);
  assert.equal(await runCli(["get", "personas", "--json"], personas.io), 0);
  assert.ok(JSON.parse(personas.out.join("")).personas.some((p: { slug: string }) => p.slug === "gremlin"));
});

test("slugs are kebab case, a built-in keeps its own, and no two items share one", () => {
  assert.equal(slugify("No Mistakes Review"), "no-mistakes-review");
  assert.equal(slugify("  Caf\u00e9 \u2014 r\u00e9sum\u00e9!! "), "cafe-resume");
  assert.equal(slugify("***"), "item");
  const items = [
    { id: "builtin:plan-check", name: "Plan Check", stated: "plan-check" },
    { id: "a", name: "Plan check" },
    { id: "b", name: "Plan Check" },
    { id: "c", name: "None" },
    { id: "d", name: "Solo" },
  ];
  const slugs = assignSlugs(items, (i) => ({ stated: (i as { stated?: string }).stated, name: i.name, identity: i.id }), ["none", "default"]);
  assert.equal(slugs[0], "plan-check");
  assert.equal(slugs[1], `plan-check-${identityTag("a")}`, "a name a stated slug holds is tagged with the item's own identity");
  assert.equal(slugs[2], `plan-check-${identityTag("b")}`);
  assert.equal(slugs[3], `none-${identityTag("c")}`, "a reserved slug is never taken");
  assert.equal(slugs[4], "solo", "a name nobody shares stays plain");
  assert.equal(new Set(slugs).size, slugs.length);
});

test("a display name two items share is ambiguous (exit 2) and never resolves to the first; a unique slug still wins", async () => {
  const reg = registries();
  reg.workflows.push({ id: "wf-dup", name: "Nightly Audit" });
  reg.workflows.push({ id: "builtin-workflow:plan-check", name: "Plan Check" });
  reg.workflows.push({ id: "wf-pc", name: "plan-check" });
  const { io } = harness(reg);
  const tagFirst = `nightly-audit-${identityTag("wf-custom-1")}`;
  const tagSecond = `nightly-audit-${identityTag("wf-dup")}`;
  const shared = refused(await resolveWorkflow(io, "Nightly Audit"));
  assert.ok(shared.includes(`workflow Nightly Audit names 2 items. Use a slug: ${tagFirst}, ${tagSecond}`), shared);
  assert.equal(ok(await resolveWorkflow(io, tagFirst)).id, "wf-custom-1");
  assert.equal(ok(await resolveWorkflow(io, tagSecond)).id, "wf-dup");
  assert.equal(ok(await resolveWorkflow(io, "plan-check")).id, "builtin-workflow:plan-check", "a unique slug beats another item's display name");
});

test("a slug an item once held is never reissued to another, even after that item is removed", async () => {
  const reg = registries();
  reg.workflows = [{ id: "wf-a", name: "Nightly Audit" }];
  const first = harness(reg);
  assert.equal(ok(await resolveWorkflow(first.io, "nightly-audit")).id, "wf-a", "alone, the item takes the plain slug");
  reg.workflows.push({ id: "wf-b", name: "Nightly Audit" });
  const second = harness(reg);
  assert.equal(ok(await resolveWorkflow(second.io, "nightly-audit")).id, "wf-a", "adding a same-named item leaves the first slug alone");
  const slugB = `nightly-audit-${identityTag("wf-b")}`;
  assert.equal(ok(await resolveWorkflow(second.io, slugB)).id, "wf-b");
  reg.workflows = reg.workflows.filter((w) => w.id !== "wf-a");
  const third = harness(reg);
  assert.match(refused(await resolveWorkflow(third.io, "nightly-audit")), /unknown workflow/, "the removed item's slug is a miss, not the survivor");
  assert.equal(ok(await resolveWorkflow(third.io, slugB)).id, "wf-b", "the survivor keeps its own slug");
  assert.equal(ok(await resolveWorkflow(third.io, "Nightly Audit")).id, "wf-b", "its display name still names it, now that it is unique");
});

test("assignSlugs keeps a recorded slug, reserves a removed item's slug, and records what it gives out", () => {
  const ledger: Record<string, string> = {};
  const pick = (i: { id: string; name: string }) => ({ name: i.name, identity: i.id });
  assert.deepEqual(assignSlugs([{ id: "a", name: "Audit" }], pick, [], ledger), ["audit"]);
  assert.deepEqual(ledger, { a: "audit" });
  const withB = assignSlugs([{ id: "a", name: "Audit" }, { id: "b", name: "Audit" }], pick, [], ledger);
  assert.deepEqual(withB, ["audit", `audit-${identityTag("b")}`]);
  const aloneB = assignSlugs([{ id: "b", name: "Audit" }], pick, [], ledger);
  assert.deepEqual(aloneB, [`audit-${identityTag("b")}`], "a is gone but its slug stays taken");
  const fresh = assignSlugs([{ id: "c", name: "Audit" }], pick, [], ledger);
  assert.equal(fresh[0], `audit-${identityTag("c")}`, "a new item cannot take the slug a removed one held");
});

test("a tagged slug never lands on a plain slug another new item takes in the same pass", () => {
  const tag = identityTag("/a/api");
  const paths = ["/a/api", "/b/api", `/c/api-${tag}`];
  const ledger: Record<string, string> = {};
  const slugs = assignSlugs(paths, (path) => ({ name: path.split("/").at(-1)!, identity: path }), [], ledger);
  assert.equal(new Set(slugs).size, 3, slugs.join(", "));
  assert.equal(slugs[2], `api-${tag}`, "the unique plain name keeps its own slug");
  assert.notEqual(slugs[0], slugs[2]);
});

test("a slug stays bound to its item when a neighbour with the same name is removed", async () => {
  const reg = registries();
  reg.repos = ["/a/api", "/b/api", "/c/api"];
  const before = harness(reg);
  const slugB = `api-${identityTag("/b/api")}`;
  assert.equal(ok(await resolveRepo(before.io, slugB)).path, "/b/api");
  reg.repos = ["/b/api", "/c/api"];
  const after = harness(reg);
  assert.equal(ok(await resolveRepo(after.io, slugB)).path, "/b/api", "removing /a/api does not renumber /b/api");
  assert.equal(ok(await resolveRepo(after.io, `api-${identityTag("/c/api")}`)).path, "/c/api");
  reg.repos = ["/c/api"];
  const alone = harness(reg);
  assert.match(refused(await resolveRepo(alone.io, slugB)), /unknown repo/, "a slug of a removed item is a miss, never another item");
});

test("a repository is found by exact name before any path reading, and a path resolves through the daemon", async () => {
  const reg = registries();
  reg.repos = ["/work/app", "/work/.tools", "/work/linked-target"];
  const { io, calls } = harness(reg, { cwd: "/work/app/src" });
  assert.equal(ok(await resolveRepo(io, ".tools")).path, "/work/.tools", "an exact name that starts with a dot is a name");
  assert.ok(calls.every((call) => !call.includes("path=")), "a name needs no path lookup");
  assert.equal(ok(await resolveRepo(io, "../../.tools")).path, "/work/.tools", "explicit path syntax is a path");
  assert.equal(ok(await resolveRepo(io, ".")).path, "/work/app", "dot is the working directory");

  // A symlink inside /work/app that points into /work/linked-target: the daemon resolves the real root.
  reg.symlinks = { "/work/app/shortcut": "/work/linked-target" };
  assert.equal(ok(await resolveRepo(io, "/work/app/shortcut/src")).path, "/work/linked-target", "the daemon's resolved root decides, not the path text");
  assert.match(refused(await resolveRepo(io, "/elsewhere/else")), /no workspace repository holds the path/);
});

test("an explicit path reaches the daemon with its parent segments intact, so a symlink is followed before `..`", async () => {
  const reg = registries();
  reg.repos = ["/work/app"];
  const { io, calls } = harness(reg, { cwd: "/work/app/src/", env: { HOME: "/home/me" } });
  await resolveRepo(io, "/work/app/link/..");
  await resolveRepo(io, "deep/../x");
  await resolveRepo(io, "~/code/../app");
  const sent = calls.map((call) => new URL(call).searchParams.get("path")).filter((value) => value !== null);
  assert.deepEqual(sent, ["/work/app/link/..", "/work/app/src/deep/../x", "/home/me/code/../app"]);
});

// ---- 9. every catalog validates against its shared schema with --json ----

test("each mctl get catalog prints JSON that validates against its shared schema", async () => {
  const reg = registries();
  for (const name of CATALOG_NAMES) {
    const h = harness(reg);
    assert.equal(await runCli(["get", name, "--json"], h.io), 0, name);
    assert.equal(h.out.length, 1, "stdout carries one JSON line and nothing else");
    assert.deepEqual(h.err, []);
    const parsed = CATALOG_SCHEMAS[name as CatalogName].safeParse(JSON.parse(h.out[0]!));
    assert.ok(parsed.success, `${name}: ${parsed.success ? "" : parsed.error.message}`);
  }
});

test("get prints slug, display name and the default's marker; models are grouped by provider", async () => {
  const reg = registries();
  const kinds = harness(reg);
  assert.equal(await runCli(["get", "kinds"], kinds.io), 0);
  const kindText = kinds.out.join("");
  assert.match(kindText, /^SLUG\s+NAME\s+DEFAULT/m);
  assert.match(kindText, /^ship\s+ship\s+default\s/m);
  assert.doesNotMatch(kindText, /^bugfix\s+bugfix\s+default/m);

  const workflows = harness(reg, { configured: undefined } as never);
  assert.equal(await runCli(["get", "workflows"], workflows.io), 0);
  const workflowText = workflows.out.join("");
  assert.match(workflowText, /^SLUG\s+NAME\s+DEFAULT FOR/m);
  assert.match(workflowText, /^bug-fix-review\s+Bug Fix Review\s+bugfix/m, "a workflow shows the kinds it is the default for");

  const models = harness(reg);
  assert.equal(await runCli(["get", "models"], models.io), 0);
  const text = models.out.join("");
  assert.match(text, /^Claude Code \(claude\)/m);
  assert.match(text, /^Codex \(codex\)/m);
  assert.ok(text.indexOf("claude-opus-5-5") < text.indexOf("Codex (codex)"), "a provider's models sit under its heading");
  assert.ok(text.indexOf("gpt-6.2-sol") > text.indexOf("Codex (codex)"));
  assert.match(text, /^ {2}SLUG\s+NAME\s+DEFAULT/m);

  const repos = harness(reg);
  assert.equal(await runCli(["get", "repos"], repos.io), 0);
  assert.match(repos.out.join(""), /^mission-control\s+mission-control\s+default\s+\/work\/mission-control$/m, "the repository holding the working directory is the default");
});

test("get without a catalog, or with an unknown one, is a usage error naming the catalogs", async () => {
  const none = harness(registries());
  assert.equal(await runCli(["get"], none.io), 2);
  assert.match(none.err.join(""), /missing the catalog to list\. Valid catalogs: kinds, workflows, models, personas, repos, profiles/);
  const typo = harness(registries());
  assert.equal(await runCli(["get", "workflow"], typo.io), 2);
  assert.match(typo.err.join(""), /unknown catalog workflow\. Did you mean workflows\?/);
  assert.deepEqual(typo.calls, [], "no daemon call is made for a usage error");
  const old = harness(registries());
  assert.equal(await runCli(["get", "tasks"], old.io), 2, "tasks are not a catalog");
});

test("get usage lists only the catalogs, and help lists get", async () => {
  const help = harness(registries());
  assert.equal(await runCli(["get", "--help"], help.io), 0);
  const text = help.out.join("");
  assert.match(text, /usage: mctl get \(kinds\|workflows\|models\|personas\|repos\|profiles\) \[--json\]/);
  assert.doesNotMatch(text, /tasks|\bls\b/);
});

test("docs/cli.md documents get and the naming rules, and mctl get --help matches it", async () => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const doc = readFileSync(`${root}docs/cli.md`, "utf8");
  const help = harness(registries());
  assert.equal(await runCli(["get", "--help"], help.io), 0);
  assert.equal(help.out.join(""), `usage: ${get.usage}\n\n${get.summary}\n`);
  assert.ok(doc.includes(get.usage), "the usage line is in the doc");
  assert.ok(doc.includes(get.summary), "the summary is in the doc");
  for (const name of CATALOG_NAMES) assert.ok(doc.includes(`\`${name}\``), `${name} is documented`);
  for (const heading of ["## mctl get", "## Naming things", "### Named options", "### Targets", "### Unknown commands and flags"]) {
    assert.ok(doc.includes(heading), heading);
  }
  assert.doesNotMatch(doc, /\u2014/, "no em dash in project prose");
  const listed = harness(registries());
  assert.equal(await runCli(["--help"], listed.io), 0);
  assert.match(listed.out.join(""), /^ {2}get\s+List the named values/m);
});

test("get reports a daemon that is down or refuses as exit 1, not a usage error", async () => {
  const down = harness(registries(), { fetch: async () => { throw new Error("ECONNREFUSED"); } });
  assert.equal(await runCli(["get", "kinds"], down.io), 1);
  assert.match(down.err.join(""), /^mctl get: the Mission Control daemon did not answer/);
  const off = harness(registries(), { fetch: async () => new Response(JSON.stringify({ feature: "headless-mode" }), { status: 404 }) });
  assert.equal(await runCli(["get", "kinds"], off.io), 1);
  assert.match(off.err.join(""), /headless mode is off/);
});

// ---- 5, 6, 7. targets ----

const COMPLETABLE: TargetRule = {
  command: "complete",
  usage: "mctl complete [<session>]",
  argument: "<session>",
  eligible: (row) => row.state === "awaiting_review",
  refusal: (row) => `is ${row.state.replace(/_/g, " ")}, and only a session awaiting review can be completed`,
};

function targetRegistries(): Registries {
  const reg = registries();
  reg.sessions = [
    session({
      id: "sdk:granite-1", agent: "claude", runtime: "sdk", name: "sdk-a", state: "awaiting_review",
      repoRoot: "/work/mission-control", gitBranch: "feat/a",
      task: { id: "task-1", title: "Add the ls command", kind: "ship", callSign: "Granite" }, lastActivity: NOW - 2 * MINUTE,
    }),
    session({
      id: "sdk:granite-2", agent: "codex", runtime: "sdk", name: "sdk-b", state: "awaiting_review",
      repoRoot: "/work/other-repo", gitBranch: "feat/b",
      task: { id: "task-2", title: "Fix the flaky test", kind: "bugfix", callSign: "Granite" }, lastActivity: NOW - 9 * MINUTE,
    }),
    session({
      id: "sdk:basalt-3", agent: "claude", runtime: "sdk", name: "sdk-c", state: "working",
      task: { id: "task-3", title: "Write the docs", kind: "document", callSign: "Basalt" }, lastActivity: NOW - 1 * MINUTE,
    }),
    session({
      id: "sdk:quartz-4", agent: "claude", runtime: "sdk", name: "Quartz Session", state: "awaiting_review",
      task: { id: "task-4", title: "Plan the work", kind: "plan", callSign: "Quartz" }, lastActivity: NOW - 4 * MINUTE,
    }),
  ];
  return reg;
}

test("a call sign, a session name or a full id resolves, in any letter case for names", async () => {
  const reg = targetRegistries();
  const byCallSign = await resolveTarget(harness(reg).io, COMPLETABLE, "QUARTZ");
  assert.ok(byCallSign.ok && byCallSign.row.sessionId === "sdk:quartz-4");
  const byName = await resolveTarget(harness(reg).io, COMPLETABLE, "quartz session");
  assert.ok(byName.ok && byName.row.sessionId === "sdk:quartz-4", "the session's own name resolves even when a call sign names the row");
  const byId = await resolveTarget(harness(reg).io, COMPLETABLE, "sdk:granite-2");
  assert.ok(byId.ok && byId.row.sessionId === "sdk:granite-2", "a full id always resolves exactly, whatever the name says");
  const byTaskId = await resolveTarget(harness(reg).io, COMPLETABLE, "task-2");
  assert.ok(byTaskId.ok && byTaskId.row.sessionId === "sdk:granite-2");
});

test("an ambiguous target exits 2 and lists every match with enough detail to tell them apart", async () => {
  const h = harness(targetRegistries());
  const result = await resolveTarget(h.io, COMPLETABLE, "granite");
  assert.deepEqual(result, { ok: false, code: 2 });
  const text = h.err.join("");
  assert.match(text, /granite names 2 sessions/);
  assert.match(text, /Claude Code.*awaiting review.*task Add the ls command.*mission-control@feat\/a.*\(id sdk:granite-1\)/);
  assert.match(text, /Codex.*task Fix the flaky test.*other-repo@feat\/b.*\(id sdk:granite-2\)/);
  assert.deepEqual(h.out, []);
});

test("a name that matches only an ineligible session is a refusal (exit 1), and an unknown name is exit 2", async () => {
  const refusal = harness(targetRegistries());
  assert.deepEqual(await resolveTarget(refusal.io, COMPLETABLE, "basalt"), { ok: false, code: 1 });
  assert.match(refusal.err.join(""), /^mctl complete: Basalt is working, and only a session awaiting review can be completed\n$/);
  const unknown = harness(targetRegistries());
  assert.deepEqual(await resolveTarget(unknown.io, COMPLETABLE, "quartzz"), { ok: false, code: 2 });
  assert.match(unknown.err.join(""), /no session is named quartzz\. Did you mean Quartz\?/);
});

test("a name two sessions share is ambiguous even when only one is eligible", async () => {
  const reg = targetRegistries();
  reg.sessions.push(session({
    id: "sdk:twin-eligible", agent: "claude", runtime: "sdk", name: "twin-a", state: "awaiting_review",
    task: { id: "task-t1", title: "First twin", kind: "ship", callSign: "Twin" }, lastActivity: NOW - MINUTE,
  }), session({
    id: "sdk:twin-busy", agent: "codex", runtime: "sdk", name: "twin-b", state: "working",
    task: { id: "task-t2", title: "Second twin", kind: "ship", callSign: "Twin" }, lastActivity: NOW - MINUTE,
  }));
  const h = harness(reg);
  assert.deepEqual(await resolveTarget(h.io, COMPLETABLE, "twin"), { ok: false, code: 2 });
  assert.match(h.err.join(""), /twin names 2 sessions/);
  assert.match(h.err.join(""), /\(id sdk:twin-eligible\)/);
  assert.match(h.err.join(""), /\(id sdk:twin-busy\)/, "the session the command cannot act on is listed too");
  const exact = await resolveTarget(harness(reg).io, COMPLETABLE, "sdk:twin-eligible");
  assert.ok(exact.ok && exact.row.sessionId === "sdk:twin-eligible", "an id still picks the one");
});

test("a task id resolves to the session of that task the command can act on, even when an ended one is listed first", async () => {
  const reg = targetRegistries();
  reg.sessions.unshift(session({
    id: "sdk:old-run", agent: "claude", runtime: "sdk", name: "old", state: "exited",
    task: { id: "task-9", title: "Retried work", kind: "ship", callSign: "Slate" }, lastActivity: NOW - 60 * MINUTE,
  }));
  reg.sessions.push(session({
    id: "sdk:new-run", agent: "claude", runtime: "sdk", name: "new", state: "awaiting_review",
    task: { id: "task-9", title: "Retried work", kind: "ship", callSign: "Slate" }, lastActivity: NOW - MINUTE,
  }));
  const h = harness(reg);
  const found = await resolveTarget(h.io, COMPLETABLE, "task-9");
  assert.ok(found.ok && found.row.sessionId === "sdk:new-run");
  reg.sessions = reg.sessions.filter((s) => s.id !== "sdk:new-run");
  const refusal = harness(reg);
  assert.deepEqual(await resolveTarget(refusal.io, COMPLETABLE, "task-9"), { ok: false, code: 1 });
  reg.sessions.push(session({
    id: "sdk:new-run-2", agent: "claude", runtime: "sdk", name: "new2", state: "awaiting_review",
    task: { id: "task-9", title: "Retried work", kind: "ship", callSign: "Slate" }, lastActivity: NOW,
  }), session({
    id: "sdk:new-run-3", agent: "claude", runtime: "sdk", name: "new3", state: "awaiting_review",
    task: { id: "task-9", title: "Retried work", kind: "ship", callSign: "Slate" }, lastActivity: NOW,
  }));
  const several = harness(reg);
  assert.deepEqual(await resolveTarget(several.io, COMPLETABLE, "task-9"), { ok: false, code: 2 });
  assert.match(several.err.join(""), /task-9 names 2 sessions/);
});

test("picker rows that would read the same carry the session id; distinct rows stay clean", () => {
  const rows = [
    { sessionId: "sdk:a", kind: "ad-hoc", name: "pi 200", state: "idle", agent: "pi", provider: "Pi", runtime: "terminal", needsYou: false },
    { sessionId: "sdk:b", kind: "ad-hoc", name: "pi 200", state: "idle", agent: "pi", provider: "Pi", runtime: "terminal", needsYou: false },
    { sessionId: "sdk:c", kind: "ad-hoc", name: "Quartz", state: "idle", agent: "claude", provider: "Claude Code", runtime: "sdk", needsYou: false },
  ] as const;
  const items = pickItems(rows as never, NOW);
  assert.match(items[0]!.detail!, /^id sdk:a, /, "the id leads, so a width cut cannot hide it");
  assert.match(items[1]!.detail!, /^id sdk:b, /);
  assert.doesNotMatch(items[2]!.detail!, /id sdk/);
});

/** A stand-in action command: resolve the target, then call an action route. */
async function completeLike(io: CliIo, input: string | undefined, calls: string[]): Promise<number> {
  const target = await resolveTarget(io, COMPLETABLE, input);
  if (!target.ok) return target.code;
  calls.push(`ACTION ${target.row.sessionId}`);
  return 0;
}

test("with no target on a terminal the picker shows only eligible items, and cancelling exits 130 with no action", async () => {
  const shown: string[][] = [];
  const cancel: Picker = async (_prompt, items) => {
    shown.push(items.map((item) => item.label));
    return null;
  };
  const reg = targetRegistries();
  const actions: string[] = [];
  const h = harness(reg, { stdinIsTty: true, stdoutIsTty: true, pick: cancel });
  assert.equal(await completeLike(h.io, undefined, actions), 130);
  assert.deepEqual(shown, [["Granite", "Quartz", "Granite"]], "Basalt is working, so it is not offered; rows keep the daemon's order");
  assert.deepEqual(actions, [], "no action ran");
  assert.deepEqual(h.out, []);
  assert.ok(h.calls.every((call) => !call.includes("ACTION")));
  assert.ok(h.calls.every((call) => new URL(call).pathname === "/dispatch/sessions"), "only the read route was called");

  const choose: Picker = async (_prompt, items) => items.findIndex((item) => item.label === "Quartz");
  const chosen = harness(reg, { stdinIsTty: true, stdoutIsTty: true, pick: choose });
  assert.equal(await completeLike(chosen.io, undefined, actions), 0);
  assert.deepEqual(actions, ["ACTION sdk:quartz-4"]);
});

test("a picker with nothing eligible is a refusal, not an empty menu", async () => {
  const reg = targetRegistries();
  reg.sessions = reg.sessions.filter((s) => s.state === "working");
  let opened = false;
  const h = harness(reg, { stdinIsTty: true, stdoutIsTty: true, pick: async () => { opened = true; return 0; } });
  assert.equal(await completeLike(h.io, undefined, []), 1);
  assert.equal(opened, false);
  assert.match(h.err.join(""), /no session is eligible/);
});

test("with no target and no terminal the command exits 2 naming the missing argument and never prompts", async () => {
  for (const io of [
    { stdinIsTty: false, stdoutIsTty: false },
    { stdinIsTty: true, stdoutIsTty: false },
    { stdinIsTty: false, stdoutIsTty: true },
  ]) {
    let prompted = false;
    const h = harness(targetRegistries(), { ...io, pick: async () => { prompted = true; return 0; } });
    assert.equal(await completeLike(h.io, undefined, []), 2);
    assert.match(h.err.join(""), /^mctl complete: missing <session>\./);
    assert.match(h.err.join(""), /usage: mctl complete/);
    assert.equal(prompted, false);
    assert.deepEqual(h.calls, [], "it does not even read the daemon");
  }
});

// ---- the picker's keys ----

test("the picker filters as you type, moves with arrows, chooses on Enter and cancels on Esc or Ctrl-C", () => {
  const items = [{ label: "Granite", detail: "Claude Code" }, { label: "Basalt", detail: "Codex" }, { label: "Quartz" }];
  let state = initialPickerState(items);
  const decoder = new KeyDecoder();
  const run = (keys: PickerKey[]) => {
    for (const key of keys) {
      const outcome = pickerStep(state, key);
      if (outcome.done) return outcome;
      state = outcome.state;
    }
    return null;
  };
  const press = (chunk: string) => run(decoder.feed(chunk));
  assert.equal(visibleItems(state).length, 3);
  press("\u001b[B");
  assert.equal(state.cursor, 1);
  press("\u001b[B\u001b[B");
  assert.equal(state.cursor, 2, "the cursor stops at the last item");
  press("\u001b[A");
  assert.equal(state.cursor, 1);

  press("codex");
  assert.deepEqual(visibleItems(state).map((v) => v.item.label), ["Basalt"], "the filter reads the detail too, in any case");
  assert.equal(state.cursor, 0);
  assert.match(renderPicker("Choose", state).join("\n"), /> Basalt  Codex/);
  press("zz");
  assert.equal(visibleItems(state).length, 0);
  assert.equal(press("\r"), null, "Enter on an empty list chooses nothing");
  press("\u007f\u007f");
  assert.deepEqual(press("\r"), { done: true, index: 1 }, "the index is the item's own, not its place in the filtered list");

  assert.equal(press("\u001b"), null, "a lone Esc is held until nothing follows it");
  assert.deepEqual(run(decoder.flush()), { done: true, cancelled: true });
  assert.deepEqual(press("\u0003"), { done: true, cancelled: true });
});

test("the key decoder keeps split arrows whole and ignores sequences it does not use", () => {
  const decoder = new KeyDecoder();
  assert.deepEqual(decoder.feed("\u001b"), []);
  assert.equal(decoder.waiting, true);
  assert.deepEqual(decoder.feed("[B"), [{ kind: "down" }], "an arrow split across chunks is still an arrow, not a cancel");
  assert.deepEqual(decoder.feed("\u001b["), []);
  assert.deepEqual(decoder.feed("A"), [{ kind: "up" }]);
  assert.deepEqual(decoder.feed("a\u001b[3~b"), [{ kind: "char", text: "a" }, { kind: "char", text: "b" }], "Delete adds nothing to the filter");
  assert.deepEqual(decoder.feed("\u001b[1;5C\u001bOH\u001bxz"), [{ kind: "char", text: "z" }], "modified arrows, Home and Alt keys are consumed whole");
  assert.deepEqual(decoder.flush(), []);
  assert.deepEqual(decoder.feed("\u001b\u0003"), [{ kind: "cancel" }], "Ctrl-C right after Esc still cancels");
  assert.deepEqual(decoder.feed("\u001b\u001b"), [{ kind: "cancel" }], "a double Esc cancels");
  decoder.feed("\u001b");
  assert.deepEqual(decoder.flush(), [{ kind: "cancel" }]);
  assert.equal(decoder.waiting, false);
});

test("the picker fits its lines to the terminal so a redraw clears exactly what it drew, and opens only on three terminals", () => {
  const long = [{ label: "Granite", detail: "Claude Code, working, task " + "very long title ".repeat(12) + ", mission-control@feat/x" }];
  for (const line of renderPicker("Choose a session", initialPickerState(long), 80)) {
    assert.ok([...line].length <= 79, `${line.length} columns: ${line}`);
  }
  assert.ok(renderPicker("Choose", initialPickerState(long)).some((line) => line.length > 100), "no width means no cut");
  assert.equal(canPick({ stdin: true, stdout: true, stderr: true }), true);
  assert.equal(canPick({ stdin: true, stdout: true, stderr: false }), false, "a redirected stderr hides the menu");
  assert.equal(canPick({ stdin: true, stdout: false, stderr: true }), false);
  assert.equal(canPick({ stdin: false, stdout: true, stderr: true }), false);
});

test("a row with no session id in its detail keeps its whole name, so near-identical names stay distinct", () => {
  const prefix = "the same first twenty-five characters, ";
  const items = [
    { label: `${prefix}alpha`, detail: "Claude Code, working" },
    { label: `${prefix}bravo`, detail: "Claude Code, working" },
  ];
  const lines = renderPicker("Choose a session", initialPickerState(items), 80);
  assert.ok(lines.some((line) => line.includes("alpha")), lines.join("\n"));
  assert.ok(lines.some((line) => line.includes("bravo")), lines.join("\n"));
  const shared = [{ label: `${prefix}alpha`, detail: "id session-1, Claude Code, working" }];
  const [, row] = renderPicker("Choose a session", initialPickerState(shared), 80);
  assert.match(row!, /id session-1/, "a row that shows an id still keeps it on screen");
});

// ---- 8. unknown commands and flags ----

test("an unknown command gets the nearest listed command, the usage line and exit 2, and runs nothing", async () => {
  const h = harness(registries());
  assert.equal(await runCli(["lss"], h.io), 2);
  const text = h.err.join("");
  assert.match(text, /^mctl: unknown command lss\. Did you mean mctl ls\?\n/);
  assert.match(text, /usage: mctl <command> \[args\]/);
  assert.deepEqual(h.out, []);
  assert.deepEqual(h.calls, [], "the suggestion was not run");
});

test("a command that help does not list is never suggested", async () => {
  const h = harness(registries());
  // `logs` is a registered stub: a near miss must not name it.
  for (const typo of ["lgss", "lgs"]) {
    const each = harness(registries());
    assert.equal(await runCli([typo], each.io), 2, typo);
    assert.doesNotMatch(each.err.join(""), /Did you mean mctl logs\b/, typo);
  }
  assert.deepEqual(h.calls, []);
});

test("a mistyped flag suggests the nearest flag of that command, exits 2 and runs nothing", async () => {
  const ls = harness(registries());
  assert.equal(await runCli(["ls", "--stat", "idle"], ls.io), 2);
  assert.match(ls.err.join(""), /unknown flag --stat\. Did you mean --state\?/);
  assert.match(ls.err.join(""), /usage: mctl ls /);
  assert.deepEqual(ls.calls, []);
  assert.deepEqual(ls.out, []);

  const get = harness(registries());
  assert.equal(await runCli(["get", "kinds", "--jsn"], get.io), 2);
  assert.match(get.err.join(""), /unknown flag --jsn\. Did you mean --json\?/);
  assert.deepEqual(get.calls, []);

  const status = harness(registries());
  assert.equal(await runCli(["status", "--lin"], status.io), 2);
  assert.match(status.err.join(""), /Did you mean --line\?/);
  assert.deepEqual(status.calls, []);

  const far = harness(registries());
  assert.equal(await runCli(["ls", "--zzzzzz"], far.io), 2);
  assert.doesNotMatch(far.err.join(""), /Did you mean/, "a flag nothing is near gets no suggestion");
});

test("a slug an item once held is refused, not matched to a new item with the same display name", () => {
  const live = [{ slug: "audit-1x2y", label: "Audit" }];
  const plain = matchChoice("workflow", "audit", live, { listCommand: "mctl get workflows" });
  assert.equal(plain.ok, true, "with no retired slug the display name matches as before");
  const refused = matchChoice("workflow", "Audit", live, { listCommand: "mctl get workflows", retired: ["audit"] });
  assert.equal(refused.ok, false);
  assert.match(refused.ok ? "" : refused.message, /was the slug of an item that is no longer listed/);
  assert.match(refused.ok ? "" : refused.message, /mctl get workflows/);
  // The live slug still resolves, and a retired slug that a live item holds again is that item's.
  assert.equal(matchChoice("workflow", "audit-1x2y", live, { retired: ["audit"] }).ok, true);
  assert.equal(matchChoice("workflow", "audit", [{ slug: "audit", label: "Audit" }], { retired: ["audit"] }).ok, true);
});
