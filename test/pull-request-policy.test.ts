import assert from "node:assert/strict";
import { after, test } from "node:test";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { serve } from "@hono/node-server";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { parsePullRequestWriting } from "../src/shared/pull-request-writing-source.ts";
import { leadingRuleWritingCases } from "./helpers/pull-request-writing-cases.ts";
import { tempDir } from "./temp-root.mjs";

const home = tempDir("mission-pr-policy-");
process.env.MISSION_HOME = home;
for (const agent of ["CLAUDE", "CODEX", "PI"]) process.env[`${agent}_SKILLS_DIR`] = join(home, agent);
// The signed caller capability is written in a directory namespaced by daemon port.
const reservation = createServer();
await new Promise<void>(resolve => reservation.listen(0, "127.0.0.1", resolve));
const reservedAddress = reservation.address();
assert(reservedAddress && typeof reservedAddress !== "string");
const port = reservedAddress.port;
await new Promise<void>((resolve, reject) => reservation.close(error => error ? reject(error) : resolve()));
process.env.MISSION_PORT = String(port);
const { APP_CONFIG_ENTRIES } = await import("../src/shared/app-config-entries.ts");
const { Registry } = await import("../src/server/registry.ts");
const { ReviewManager } = await import("../src/server/reviews.ts");
const { TaskManager } = await import("./helpers/task-manager-fixture.ts");
const { QueueManager } = await import("../src/server/queue.ts");
const { buildApp } = await import("../src/server/routes.ts");
const { ensureToken } = await import("../src/server/auth.ts");
const { openDb, closeDb, setAppConfig } = await import("../src/server/db.ts");
const { getSkillsConfig } = await import("../src/server/skills/config.ts");
const { run } = await import("../src/server/util/exec.ts");
after(() => { closeDb(); rmSync(home, { recursive: true, force: true }); });

test("writing imports with leading horizontal rules round-trip through settings", async (t) => {
  const registry = new Registry();
  const tasks = new TaskManager(registry);
  const app = buildApp({ registry, tasks, reviews: new ReviewManager(registry), queues: new QueueManager(registry) });
  const route = "/api/skills/pull-request-writing";
  const headers = { host: "127.0.0.1", "content-type": "application/json" };
  const read = async () => {
    const response = await app.request(route, { headers });
    assert.equal(response.status, 200);
    return response.json();
  };
  const save = (expectedRevision: string, markdown: string | null) =>
    app.request(route, {
      method: "PUT", headers, body: JSON.stringify({ expectedRevision, markdown, format: "body" }),
    });
  const shipped = await read();
  assert.equal(shipped.active.source, "shipped");

  for (const { kind, body } of leadingRuleWritingCases) {
    await t.test(kind, async () => {
      const imported = parsePullRequestWriting(body, "file");
      assert.deepEqual(imported, { markdown: body });
      assert.deepEqual(parsePullRequestWriting(body, "body"), { markdown: body });
      assert.ok("markdown" in imported);
      const initial = await read();
      assert.equal(initial.override, null);
      assert.deepEqual(initial.active, shipped.active);

      const response = await save(initial.revision, imported.markdown);
      assert.equal(response.status, 200, await response.clone().text());
      try {
        const persisted = await read();
        assert.deepEqual(persisted, await response.json());
        assert.equal(persisted.active.markdown, body);
        assert.equal(persisted.active.source, "personal");
        assert.match(persisted.active.digest, /^[a-f\d]{64}$/);
        assert.notEqual(persisted.revision, initial.revision);
      } finally {
        const reset = await save((await read()).revision, null);
        assert.equal(reset.status, 200);
      }
    });
  }
});

test("HTTP settings and the real MCP policy tool share one live preference, including legacy, disabled, and invalid settings", { timeout: 30_000 }, async () => {
  const registry = new Registry();
  const tasks = new TaskManager(registry);
  const app = buildApp({ registry, tasks, reviews: new ReviewManager(registry), queues: new QueueManager(registry) });
  const token = ensureToken();
  let mode: "live" | "old-daemon" | "malformed" = "live";
  const server = serve({ hostname: "127.0.0.1", port: 0, fetch: (request) => {
    if (mode === "old-daemon") return new Response("Not found", { status: 404 });
    if (mode === "malformed") return Response.json({});
    return app.fetch(request);
  } });
  await new Promise<void>((resolve) => server.listening ? resolve() : server.once("listening", resolve));
  const address = server.address();
  assert(address && typeof address !== "string");
  const client = new Client({ name: "pr-policy-test", version: "1" });
  try {
    await client.connect(new StdioClientTransport({ command: process.execPath,
      args: ["--import", "tsx", fileURLToPath(new URL("../src/mcp/server.ts", import.meta.url))],
      env: { ...process.env, MISSION_HOME: home, MISSION_PORT: String(address.port), MISSION_API_TOKEN: token } as Record<string, string>,
      stderr: "pipe",
    }));
    const read = () => client.callTool({ name: "get_pull_request_policy", arguments: {} });
    const expectPolicy = async (alwaysDraftPr: boolean) => {
      const result = await read();
      assert.notEqual(result.isError, true, JSON.stringify(result));
      assert.deepEqual(JSON.parse((result.content as { text: string }[])[0]!.text), { alwaysDraftPr });
    };
    const write = (body: object) => app.request("/api/skills/config", {
      method: "PUT", headers: { host: "127.0.0.1", "content-type": "application/json", "x-harness-token": token }, body: JSON.stringify(body),
    });
    await expectPolicy(false);
    setAppConfig(APP_CONFIG_ENTRIES.skills, { enabled: false, skills: {}, generation: 7, generationAt: 42 });
    await expectPolicy(false);
    for (const alwaysDraftPr of [true, false, true]) {
      const response = await write({ alwaysDraftPr });
      assert.equal(response.status, 200, await response.clone().text());
      assert.equal((await response.json()).alwaysDraftPr, alwaysDraftPr);
      await expectPolicy(alwaysDraftPr);
      assert.equal(getSkillsConfig().generation, 7);
      assert.equal(getSkillsConfig().enabled, false);
    }
    assert.equal((await write({ alwaysDraftPr: "false" })).status, 400);
    await expectPolicy(true);
    closeDb();
    await expectPolicy(true); // Reopening persistence does not reset the choice.
    openDb().prepare("UPDATE app_config SET value = ? WHERE key = ?").run(JSON.stringify({ alwaysDraftPr: true, globalInstall: "invalid" }), "skills");
    await expectPolicy(true); // Creation can read a valid preference independently of skill delivery.
    openDb().prepare("UPDATE app_config SET value = ? WHERE key = ?").run(JSON.stringify({ alwaysDraftPr: "false" }), "skills");
    assert.equal((await read()).isError, true, "corrupt settings must not become a false policy");
    openDb().prepare("UPDATE app_config SET value = ? WHERE key = ?").run("{", "skills");
    assert.equal((await read()).isError, true, "corrupt JSON must also refuse");
    mode = "old-daemon";
    assert.equal((await read()).isError, true, "an unavailable endpoint must not default off");
    mode = "malformed";
    assert.equal((await read()).isError, true, "a missing boolean must not default off");
  } finally {
    await client.close();
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    await tasks.stop();
  }
});

test("file imports distinguish a leading Markdown rule from native metadata", () => {
  const markdown = "---\r\n\r\n## Impact\r\n\r\nDescribe the change.\r\n";
  assert.deepEqual(parsePullRequestWriting(`\uFEFF${markdown}`), { markdown });
  const formatted = "---\r\n\r\n**Describe the change.**\r\n\r\n---\r\n\r\nVerify it.\r\n";
  assert.deepEqual(parsePullRequestWriting(`\uFEFF${formatted}`), { markdown: formatted });
  const formattedHeading = "---\r\n\r\n**Impact**\r\n---\r\n\r\nDescribe the change.\r\n";
  assert.deepEqual(parsePullRequestWriting(`\uFEFF${formattedHeading}`), { markdown: formattedHeading });
  assert.deepEqual(parsePullRequestWriting(markdown, "body"), { markdown });
  const legacy = parsePullRequestWriting(markdown, "legacy");
  assert.equal("code" in legacy && legacy.code, "invalid_frontmatter");

  const bodyWithTwoRules = "---\n\n## Impact\n\nDescribe the change.\n\n---\n\n## Verification\n";
  assert.deepEqual(parsePullRequestWriting(bodyWithTwoRules), { markdown: bodyWithTwoRules });
  const headings = "---\n\n## Impact\n\n---\n\n## Verification\n";
  assert.deepEqual(parsePullRequestWriting(headings), { markdown: headings });
  assert.deepEqual(parsePullRequestWriting(headings, "legacy"), { markdown: "## Verification" });
  for (const rule of ["---", "***", "___", "  * * *"]) {
    for (const heading of ["", "## Impact\n\n"]) {
      const markdown = `---\n\n${heading}${rule}\n\nDescribe the change.\n`;
      assert.deepEqual(parsePullRequestWriting(markdown), { markdown });
    }
  }
  const rulesAfterHeadings = "---\n\n## Impact\n\n### Scope\n\n***\n\n---\n\nVerify it.\n";
  assert.deepEqual(parsePullRequestWriting(rulesAfterHeadings), { markdown: rulesAfterHeadings });
  assert.deepEqual(parsePullRequestWriting("---\n---\nDescribe the change.\n"), { markdown: "Describe the change.\n" });
  assert.deepEqual(parsePullRequestWriting("---\n\n---\n\nDescribe the change.\n", "legacy"), { markdown: "Describe the change." });
  for (const title of ["Impact", "**Impact**", "*Impact*"]) {
    for (const underline of ["======", "---"]) {
      const setext = `---\n\n${title}\n${underline}\n\nDescribe the change.\n`;
      assert.deepEqual(parsePullRequestWriting(setext), { markdown: setext });
    }
  }
  for (const marker of ["-", "+", "*", "1.", "1)"]) {
    for (const heading of ["", "## Impact\n\n", "Impact\n======\n\n"]) {
      const list = `---\n\n${heading}${marker} Describe the change: include context\n`;
      assert.deepEqual(parsePullRequestWriting(list), { markdown: list });
    }
  }
  const standaloneList = "---\n\n- name: example\n";
  assert.deepEqual(parsePullRequestWriting(standaloneList), { markdown: standaloneList });
  const fencedExample = "```yaml\ncontext: fork\n---\n```\n";
  for (const marker of ["-", "+", "*", "1.", "1)"]) {
    const markdown = `---\n\n${marker} Describe the change.\n\n${fencedExample}`;
    assert.deepEqual(parsePullRequestWriting(markdown), { markdown });
  }
  for (const block of ["> Verify it.", "Verify it.", "## Verification\n\n> Verify it."]) {
    const markdown = `---\n\n- Describe the change.\n\n${block}\n\n${fencedExample}`;
    assert.deepEqual(parsePullRequestWriting(markdown), { markdown });
  }
  const proseListExample = "Describe the change.\n\n- Verification: run the tests.\n\n```yaml\nexample: value\n---\n```\n";
  const proseListMarkdown = `---\n\n${proseListExample}`;
  assert.deepEqual(parsePullRequestWriting(proseListMarkdown), { markdown: proseListMarkdown });
  assert.deepEqual(parsePullRequestWriting(`---\n\nname: example\n---\n${proseListExample}`), { markdown: proseListExample });
  const colonProse = "Verification: run the tests.";
  const yamlExample = "```yaml\nexample: value\n```\n";
  for (const fence of [yamlExample, fencedExample]) {
    for (const list of ["", "\n\n- Record the result."]) {
      const markdown = `---\n\n${colonProse}${list}\n\n${fence}`;
      assert.deepEqual(parsePullRequestWriting(markdown), { markdown });
    }
    for (const metadata of ["name: example", "name: example\ndescription: Writing preferences", "name: example\n\n- Record the result."]) {
      assert.deepEqual(parsePullRequestWriting(`---\n\n${metadata}\n\n${fence}`), {
        code: "invalid_frontmatter",
        message: "Close the skill frontmatter with a line containing ---.",
      });
    }
    for (const directive of ["allowed-tools: Bash", "context: fork", "disable-model-invocation: true"]) {
      assert.deepEqual(parsePullRequestWriting(`---\n\n${directive}\n\n${fence}`), {
        code: "unsupported_frontmatter",
        message: "Use only name, description, and Mission catalog metadata. Execution directives and companion imports are unsupported.",
      });
    }
  }
  for (const item of [
    "* Describe the change.",
    "  * Describe the change: include context.",
    "+ Describe the change: include context.",
    "1. Describe the change: include context.\n2. Verify: include results.",
    "1) Describe the change: include context.",
  ]) {
    const markdown = `---\n\n## Impact\n\n${item}\n\n---\n\nVerify it.\n`;
    assert.deepEqual(parsePullRequestWriting(markdown), { markdown });
  }

  for (const block of [
    "Describe the change.\n",
    "**Describe the change.**\n",
    "## Impact\n\n**Describe the change.**\n",
    "## Impact\n\n### Scope\n\n**Describe the change.**\n\n---\n\nVerify it.\n",
    "**Describe the change.**\n\n---\n\nVerify it.\n",
    "*Describe the change.*\n",
    "`Describe the change.`\n",
    "`Describe the change.`\n\n---\n\nVerify it.\n",
    "[Describe the change.](https://example.invalid)\n",
    "[Describe the change.](https://example.invalid)\n\n---\n\nVerify it.\n",
    '"Describe the change."\n',
    "    Describe the change.\n",
    "Describe the change.\n\n---\n\nVerify it.\n",
    "> Describe the change.\n",
    ">\n> Describe the change: include context.\n",
    "```yaml\ncontext: fork\n---\n```\n",
    "Describe the change.\n\n```yaml\ncontext: fork\n---\n```\n\nVerify it.\n",
    "**Describe the change.**\n\n```yaml\ncontext: fork\n---\n```\n\nVerify it.\n",
    "## Impact\n\n*Describe the change.*\n\n~~~yaml\ncontext: fork\n---\n~~~\n",
    "[Describe the change.](https://example.invalid)\n\n```yaml\ncontext: fork\n---\n```\n",
    "Describe the change.\r\n\r\n~~~yaml\r\ncontext: fork\r\n---\r\n~~~\r\n\r\n---\r\n\r\nVerify it.\r\n",
    "~~~text\nDescribe the change.\n~~~\n",
  ]) {
    const markdown = `---\n\n${block}`;
    assert.deepEqual(parsePullRequestWriting(markdown), { markdown });
  }

  assert.deepEqual(parsePullRequestWriting("---\n\nname: example\n---\nBody"), { markdown: "Body" });
  assert.deepEqual(parsePullRequestWriting("---\n\ndescription: >\n  Describe the change.\n---\nBody"), { markdown: "Body" });
  const codeBody = "Describe the change.\n\n```yaml\ncontext: fork\n---\n```\n";
  assert.deepEqual(parsePullRequestWriting(`---\n\nname: example\n---\n${codeBody}`), { markdown: codeBody });
  const opening = "---\n\n## Native metadata comment\n";
  assert.deepEqual(parsePullRequestWriting(`${opening}name: example\n---\nBody`), { markdown: "Body" });
  for (const [source, code] of [
    [`${opening}name: example\n`, "invalid_frontmatter"],
    [`${opening}name: [\n---\nBody`, "invalid_frontmatter"],
    [`${opening}allowed-tools: Bash\n---\nBody`, "unsupported_frontmatter"],
    [`${opening}[example]\n---\nBody`, "unsupported_frontmatter"],
    ["---\n\n[example]\n\n---\n\n[example]: https://example.invalid\n", "unsupported_frontmatter"],
    ["---\n\n[example]\n---\n\n[example]: https://example.invalid\n", "unsupported_frontmatter"],
    ["---\n\nname: [\n---\nBody", "invalid_frontmatter"],
    ["---\n\nname: [\n\n```yaml\ncontext: fork\n---\n```\n", "invalid_frontmatter"],
    ["---\n\n**Describe the change.**\n\nname: [\n\n```yaml\ncontext: fork\n---\n```\n", "invalid_frontmatter"],
    ['---\n\n"**Unterminated native quote**\n\n```yaml\ncontext: fork\n---\n```\n', "invalid_frontmatter"],
    ["---\n\n- name: example\n---\nDescribe the change.", "unsupported_frontmatter"],
    [`---\n\n- Describe the change.\n\n---\n\n${fencedExample}`, "unsupported_frontmatter"],
    [`---\n\n${colonProse}\n\n---\n\n${fencedExample}`, "unsupported_frontmatter"],
    [`---\n\nname: [\n\n- Record the result.\n\n${yamlExample}`, "invalid_frontmatter"],
    [`---\n\n- Describe the change.\n\nname: [\n\n${fencedExample}`, "invalid_frontmatter"],
    [`---\n\n- Describe the change.\n\n> Verify it.\n\nname: [\n\n${fencedExample}`, "invalid_frontmatter"],
    [`---\n\nname: [\n\n${proseListExample}`, "invalid_frontmatter"],
    ["---\n\n## Native metadata\n\n- name: example\n\n---\nDescribe the change.", "unsupported_frontmatter"],
    ["---\n\n- name: [\n---\nBody", "invalid_frontmatter"],
    ['---\n\n"Unterminated quote\n---\nBody', "invalid_frontmatter"],
    ['---\n\n"Use a short title"\n---\nDescribe the change.', "unsupported_frontmatter"],
    ['---\n\n"**Use a short title**"\n---\nDescribe the change.', "unsupported_frontmatter"],
    ["---\n\n'Use a short title'\n\n---\nDescribe the change.", "unsupported_frontmatter"],
    ["---\n\nname: example\n", "invalid_frontmatter"],
    ["---\n\n**Describe the change.**\n\nname: example\n", "invalid_frontmatter"],
    ["---\n\n## Impact\n\n**Describe the change.**\n\nname: example\n", "invalid_frontmatter"],
    ["---\n\n    name: [\n---\nBody", "invalid_frontmatter"],
    ["---\n\n    context: fork\n---\nBody", "unsupported_frontmatter"],
    ["---\n\ncontext: fork\n---\nBody", "unsupported_frontmatter"],
    ["---\n\n+ Describe the change: include context.\nname: example\n\n---\nBody", "unsupported_frontmatter"],
    ["---\n\n>\n  Describe the change.\n---\nBody", "unsupported_frontmatter"],
  ] as const) {
    const parsed = parsePullRequestWriting(source);
    assert.equal("code" in parsed && parsed.code, code);
  }
});

test("cached standalone creation and edits require a refresh, and REST creation and edits use the selected revision", async t => {
  const { applyFeatureFlagIntent } = await import("../src/server/feature-flags/index.ts");
  const { maintainScoutSessionCredentials } = await import("../src/server/scouts/session-credentials.ts");
  const { sessionScoutCredentialLocator } = await import("../src/server/scouts/submission-auth.ts");
  const { sessionScoutCredentialPath } = await import("../src/shared/harness-runtime.mjs");
  const { applySkillsConfig } = await import("../src/server/skills/config.ts");
  const { mergeSettingPayload, settingPayloadForEntry } = await import("../src/server/settings-backups/config-registry.ts");
  const { PullRequestWritingReadResultSchema, PullRequestWritingSettingsErrorSchema, PULL_REQUEST_WRITING_MAX_BYTES } =
    await import("../src/shared/pull-request-writing.ts");
  const registry = new Registry();
  const tasks = new TaskManager(registry);
  const app = buildApp({ registry, tasks, reviews: new ReviewManager(registry), queues: new QueueManager(registry) });
  const stopCredentials = maintainScoutSessionCredentials(registry);
  const settings = "/api/skills/pull-request-writing";
  const headers = { host: "127.0.0.1", "content-type": "application/json" };
  const read = () => app.request(settings, { headers });
  const write = (expectedRevision: string, markdown: string | null, extra?: HeadersInit) =>
    app.request(settings, { method: "PUT", headers: { ...headers, ...extra }, body: JSON.stringify({ expectedRevision, markdown }) });
  const flag = (enabled: boolean) => applyFeatureFlagIntent({ kind: "flag", id: "pull-request-writing", enabled });
  try {
    setAppConfig(APP_CONFIG_ENTRIES.skills, { enabled: true, defaultSkillEnabled: true, alwaysDraftPr: true, generation: 4, skills: { retro: false } });
    // Default-on: the settings endpoint answers 200 without enabling the flag first.
    const defaultOn = await read();
    assert.equal(defaultOn.status, 200);
    flag(false);
    assert.equal((await read()).status, 404);
    assert.equal((await app.request("/mcp/pull-request-writing", {
      method: "POST", headers, body: JSON.stringify({ pullRequestUrl: "x".repeat(8 * 1024) }),
    })).status, 413);
    flag(true);
    const initial = await (await read()).json();
    assert.equal(initial.override, null);
    assert.equal(initial.active.source, "shipped");
    assert.ok(initial.active.markdown.indexOf("## For Humans") < initial.active.markdown.indexOf("## For Agents"));
    const firstDraft = {
      title: "fix(api): preserve responses during rollout",
      body: "## Impact\n\nKeep responses stable during rollout.\n\n## Verification\n\nRan the focused API checks.",
    };
    const secondDraft = { title: "fix(api): describe the rollout", body: "## Rollout\n\n## Checks" };
    const draftInstructions = (draft: typeof firstDraft) => `Title: ${draft.title}\n\n${draft.body}`;
    const source = "---\nname: engineering-handoff\ndescription: Use the team format\n---\n" + draftInstructions(firstDraft);
    assert.equal((await write(initial.revision, source, { "x-harness-token": ensureToken() })).status, 403);
    assert.equal((await write(initial.revision, source, { origin: "https://external.example" })).status, 403);
    const saved = await write(initial.revision, source);
    assert.equal(saved.status, 200);
    const custom = await saved.json();
    assert.equal(custom.active.source, "personal");
    assert.equal(custom.active.markdown, draftInstructions(firstDraft));
    assert.equal(custom.override, source);
    assert.equal((await write(initial.revision, null)).status, 409);
    assert.equal(getSkillsConfig().alwaysDraftPr, true);
    assert.equal(getSkillsConfig().generation, 4);
    assert.equal(getSkillsConfig().skills.retro, false);
    for (const [bad, code] of [
      ["  ", "empty_body"],
      ["\0abc", "invalid_text"],
      ["\ud800", "invalid_text"],
      ["é".repeat(PULL_REQUEST_WRITING_MAX_BYTES / 2 + 1), "too_large"],
      ["---\ncontext: fork\n---\nbody", "unsupported_frontmatter"],
      ["---\nname: [\n---\nbody", "invalid_frontmatter"],
    ]) {
      const validation = parsePullRequestWriting(bad!);
      assert.equal("code" in validation && validation.code, code);
      assert.equal((await write(custom.revision, bad!)).status, 400);
    }
    const invalidUtf8 = await app.request(settings, {
      method: "PUT", headers,
      body: Buffer.concat([Buffer.from(`{"expectedRevision":"${custom.revision}","markdown":"`), Buffer.from([255]), Buffer.from('"}')]),
    });
    assert.equal(invalidUtf8.status, 400);
    assert.equal((await (await read()).json()).revision, custom.revision);
    const backup = settingPayloadForEntry(APP_CONFIG_ENTRIES.skills, getSkillsConfig());
    assert.equal(APP_CONFIG_ENTRIES.skills.schema.parse(mergeSettingPayload(
      APP_CONFIG_ENTRIES.skills, { ...getSkillsConfig(), pullRequestSkillMarkdown: null }, backup,
    )).pullRequestSkillMarkdown, source);
    assert.equal(APP_CONFIG_ENTRIES.skills.schema.parse(mergeSettingPayload(APP_CONFIG_ENTRIES.skills,
      getSkillsConfig(), { enabled: false, alwaysDraftPr: true })).pullRequestSkillMarkdown, null);
    assert.throws(() => mergeSettingPayload(APP_CONFIG_ENTRIES.skills, getSkillsConfig(), { pullRequestSkillMarkdown: "\0" }));
    assert.ok(applySkillsConfig({ enabled: true, globalInstall: true }).refused.length === 0);
    const session = registry.registerSdkSession({
      id: "sdk:standalone-writing", name: "Standalone", agent: "claude",
      cwd: home, gitRoot: home, repoRoot: home, agentSessionId: "standalone-writing-native",
    });
    const credential = readFileSync(sessionScoutCredentialPath(`session:${sessionScoutCredentialLocator(session.id)}`), "utf8").trim();
    const scopedRead = (repoSlot: string, version = 1) => app.request("/mcp/pull-request-writing", {
      method: "POST", headers: { ...headers, "x-harness-token": ensureToken(), "x-mission-scout-credential": credential },
      body: JSON.stringify({ version, operation: "draft", repoSlot }),
    });
    const response = await scopedRead("repo-01");
    assert.equal(response.status, 200, await response.clone().text());
    assert.deepEqual(await response.json(), { repoSlot: "repo-01", workflow: false, writing: custom.active });
    const httpd = serve({ hostname: "127.0.0.1", port, fetch: app.fetch });
    await new Promise<void>(resolve => httpd.listening ? resolve() : httpd.once("listening", resolve));
    const address = httpd.address();
    assert(address && typeof address !== "string");
    const client = new Client({ name: "scoped-writing-test", version: "1" });
    try {
      await client.connect(new StdioClientTransport({ command: process.execPath,
        args: ["--import", "tsx", fileURLToPath(new URL("../src/mcp/server.ts", import.meta.url))],
        env: { ...process.env, MISSION_HOME: home, MISSION_PORT: String(address.port), MISSION_API_TOKEN: ensureToken(),
          MISSION_SCOUT_SESSION_LOCATOR: sessionScoutCredentialLocator(session.id) } as Record<string, string>,
        stderr: "pipe",
      }));
      // A process can still have the pre-feature instructions cached after its global
      // link points at the new wrapper. Its only tool call is the original no-argument read.
      const legacyPolicy = () => client.callTool({ name: "get_pull_request_policy", arguments: {} });
      const cached = await legacyPolicy();
      assert.equal(cached.isError, true);
      assert.match((cached.content as { text: string }[])[0]!.text,
        /409.*Refresh or restart.*draft again using the selected writing instructions/);
      const unscoped = await app.request("/api/skills/pull-request-policy", { headers });
      assert.deepEqual(await unscoped.json(), { alwaysDraftPr: true });
      flag(false);
      const previewOff = await legacyPolicy();
      assert.notEqual(previewOff.isError, true, JSON.stringify(previewOff));
      assert.deepEqual(JSON.parse((previewOff.content as { text: string }[])[0]!.text), { alwaysDraftPr: true });
      flag(true);
      await t.test("version 1 scoped reads require a current session-local Pull Request copy", async () => {
        const { clearRetiringSkillFolders, markRetiringSkillFolders, materializeSessionBundle } =
          await import("../src/server/skills/session-bundle.ts");
        const globalFolders = [join(home, "CLAUDE")];
        // Exercise the session copy while the global link is being retired.
        markRetiringSkillFolders(globalFolders);
        try {
          const materialize = () => materializeSessionBundle({
            agent: "claude", owner: { kind: "session", sessionId: session.id }, config: getSkillsConfig(),
          });
          const bundle = materialize();
          assert.ok(bundle);
          assert.ok(bundle.manifest.skills.includes("pull-request"));
          const copy = join(bundle.root, ".claude", "skills", "mission-pull-request", "SKILL.md");
          const installed = readFileSync(copy, "utf8");
          const previousDigest = "a".repeat(64);
          assert.notEqual(bundle.manifest.digests["pull-request"], previousDigest);
          // Simulate a bundle that survived an upgrade with the previous wrapper and digest.
          writeFileSync(copy, "# Pull Request\n\nUse the For Humans and For Agents headings.\n");
          writeFileSync(join(bundle.dir, "manifest.json"), JSON.stringify({
            ...bundle.manifest, digests: { ...bundle.manifest.digests, "pull-request": previousDigest },
          }));

          const readWriting = () => client.callTool({
            name: "get_pull_request_writing", arguments: { version: 1, repoSlot: "repo-01", operation: "draft" },
          });
          const staleCopy = await readWriting();
          assert.equal(staleCopy.isError, true);
          assert.deepEqual(staleCopy.content, [{ type: "text", text:
            'Could not read pull request writing (409): {"error":"Refresh or restart this session to load the version 1 Pull Request skill and Mission Control tools."}',
          }]);

          assert.deepEqual(materialize()?.problems, []);
          assert.equal(readFileSync(copy, "utf8"), installed);
          const refreshed = await readWriting();
          assert.notEqual(refreshed.isError, true, JSON.stringify(refreshed));
          assert.deepEqual(PullRequestWritingReadResultSchema.parse(JSON.parse((refreshed.content as { text: string }[])[0]!.text)),
            { repoSlot: "repo-01", workflow: false, writing: custom.active });
        } finally {
          clearRetiringSkillFolders(globalFolders);
        }
      });
      // Script the author turn from the installed native skill's tool instruction. The
      // fixture authors each candidate from the Markdown returned over real signed MCP.
      const wrapper = readFileSync(join(home, "CLAUDE", "mission-pull-request", "SKILL.md"), "utf8");
      const invokeNativeSkill = async () => {
        const invocation = /For standalone work call Mission Control `([a-z_]+)` with `version: (\d+)`,\s*`operation: (draft)`/.exec(wrapper);
        assert.ok(invocation, "the installed native wrapper must direct a scoped standalone read");
        assert.match(wrapper, /Use the returned\s+Markdown/);
        const result = await client.callTool({
          name: invocation[1]!, arguments: { version: Number(invocation[2]), repoSlot: "repo-01", operation: invocation[3] },
        });
        assert.notEqual(result.isError, true, JSON.stringify(result));
        const selected = PullRequestWritingReadResultSchema.parse(JSON.parse((result.content as { text: string }[])[0]!.text));
        assert.equal(selected.workflow, false);
        const draft = /^Title: ([^\n]+)\n\n([\s\S]+)$/.exec(selected.writing.markdown);
        assert.ok(draft, "the selected example supplies the candidate title and body");
        return { candidate: { title: draft[1]!, body: draft[2]! }, digest: selected.writing.digest };
      };
      const first = await invokeNativeSkill();
      assert.deepEqual(first, { candidate: firstDraft, digest: custom.active.digest });
      assert.match(wrapper, /MISSION_PR_WRITING_DIGEST=<digest> gh pr edit/);
      const tokenEnv = { ...process.env, MISSION_API_TOKEN: ensureToken(), DRAFT_PR_FIXTURE_STORE: join(home, "existing-pr.json") };
      const fakeGithub = fileURLToPath(new URL("./fixtures/draft-pr-gh.mjs", import.meta.url));
      const github = async (...argv: string[]) => {
        const result = await run(process.execPath, [fakeGithub, ...argv], { env: tokenEnv });
        assert.equal(result.code, 0, result.stderr);
        return result.stdout.trim();
      };

      const creationBody = join(home, "standalone-create-body.md");
      writeFileSync(creationBody, first.candidate.body);
      const publication = readFileSync(join(home, "CLAUDE", "mission-pull-request", "PUBLICATION.md"), "utf8");
      const policyCall = /Immediately before creating each PR, call Mission Control's `(get_pull_request_policy)`/.exec(publication);
      assert.ok(policyCall, "the current wrapper identifies itself on the standalone policy read");
      const writingVersion = /For signed standalone work, pass `writingVersion: (\d+)`/.exec(wrapper);
      assert.ok(writingVersion, "the native wrapper supplies the standalone policy version");
      const policy = await client.callTool({ name: policyCall[1]!, arguments: { writingVersion: Number(writingVersion[1]) } });
      assert.notEqual(policy.isError, true, JSON.stringify(policy));
      const creationPolicy = JSON.parse((policy.content as { text: string }[])[0]!.text);
      assert.deepEqual(creationPolicy, { alwaysDraftPr: true });
      const createdUrl = await github(
        "api", "repos/fixture/repo/pulls", "-f", "head=feature", "-f", "base=main",
        "-f", `title=${first.candidate.title}`, "-F", `body=@${creationBody}`,
        ...(creationPolicy.alwaysDraftPr ? ["-F", "draft=true"] : []), "--jq", ".html_url",
      );
      const created = JSON.parse(await github("pr", "view", createdUrl)) as { title: string; body: string; isDraft: boolean };
      assert.deepEqual({ title: created.title, body: created.body }, firstDraft);
      assert.equal(created.isDraft, true);

      const url = await github("pr", "create", "--title", "Original title", "--body", "Original body", "--draft");
      const editBody = join(home, "standalone-pr-body.md");
      const editPr = async (candidate: typeof firstDraft, digest?: string) => {
        const args = [url, "--title", candidate.title, "--body-file", editBody];
        const command = `${digest ? `MISSION_PR_WRITING_DIGEST=${digest} ` : ""}gh pr edit ${args.map(arg => JSON.stringify(arg)).join(" ")}`;
        const script = fileURLToPath(new URL("../hooks/harness-hook.mjs", import.meta.url));
        const hook = await run(process.execPath, [script, "PreToolUse"], {
          env: tokenEnv,
          input: JSON.stringify({ session_id: session.agentSessionId, cwd: session.cwd,
            tool_name: "Bash", tool_input: { command } }),
        });
        assert.equal(hook.code, 0, hook.stderr);
        if (hook.stdout.trim()) return JSON.parse(hook.stdout).hookSpecificOutput;
        writeFileSync(editBody, candidate.body);
        await github("pr", "edit", ...args);
        return null;
      };
      const staleEdit = await editPr({ title: "Cached edit", body: "## For Humans\n\n## For Agents" });
      assert.partialDeepStrictEqual(staleEdit, { permissionDecision: "deny" });
      assert.match(staleEdit.permissionDecisionReason, /Refresh or restart.*prepare the edit again/);
      assert.partialDeepStrictEqual(JSON.parse(await github("pr", "view", url)), { title: "Original title", body: "Original body", isDraft: true });

      await t.test("reporting an existing standalone PR reads selected writing and edits only with task authorization", async () => {
        assert.match(wrapper, /issued `repoSlot` before preparing, updating or reporting its PR/);
        const verification = publication.split("## Reporting an existing standalone PR\n")[1];
        assert.ok(verification);
        const readCommand = /Before reporting an existing standalone PR, read it from GitHub with `gh (pr) (view) <url>`/.exec(verification);
        assert.ok(readCommand, "the published contract must require a GitHub read before reporting an existing PR");
        assert.match(verification, /publication verification above[\s\S]*selected writing\s+instructions and the mandatory requirements/);
        const readBack = publication.split("<!-- mission:pr-publication:verification:start -->")[1]?.split("<!-- mission:pr-publication:verification:end -->")[0];
        assert.ok(readBack);
        assert.doesNotMatch(readBack, /repair mismatches/);
        const authorizedRepair = /For authorized writes, repair mismatches and verify again before reporting completion/.test(publication);
        const authorizesRepair = /If the task authorizes an edit, follow the repair guidance/.test(verification);
        const readPublished = async () => JSON.parse(await github(readCommand[1]!, readCommand[2]!, url)) as {
          title: string; body: string; isDraft: boolean;
        };
        const reportExisting = async (authorizedToEdit: boolean) => {
          const selected = await invokeNativeSkill();
          let published = await readPublished();
          const matches = () => published.title === selected.candidate.title && published.body === selected.candidate.body;
          if (!matches() && authorizedToEdit && authorizesRepair && authorizedRepair) {
            assert.equal(await editPr(selected.candidate, selected.digest), null);
            published = await readPublished();
          }
          return { verified: matches(), title: published.title, body: published.body, isDraft: published.isDraft };
        };
        assert.deepEqual(await reportExisting(false), {
          verified: false, title: "Original title", body: "Original body", isDraft: true,
        });
        assert.deepEqual(await reportExisting(true), { verified: true, ...firstDraft, isDraft: true });
      });

      await t.test("an invalid draft flag blocks creation policy but not signed writing reads or edits", async () => {
        const validSkills = getSkillsConfig();
        try {
          openDb().prepare("UPDATE app_config SET value = ? WHERE key = 'skills'")
            .run(JSON.stringify({ ...validSkills, alwaysDraftPr: "invalid" }));
          const reader = await client.callTool({
            name: "get_pull_request_writing", arguments: { version: 1, repoSlot: "repo-01", operation: "draft" },
          });
          assert.notEqual(reader.isError, true, JSON.stringify(reader));
          assert.deepEqual(JSON.parse((reader.content as { text: string }[])[0]!.text), {
            repoSlot: "repo-01", workflow: false, writing: custom.active,
          });
          assert.equal(await editPr(firstDraft, first.digest), null);
          const invalidPolicy = await client.callTool({ name: "get_pull_request_policy", arguments: { writingVersion: 1 } });
          assert.equal(invalidPolicy.isError, true);
          assert.match((invalidPolicy.content as { text: string }[])[0]!.text, /409.*Stored Skills settings are invalid/);
        } finally {
          setAppConfig(APP_CONFIG_ENTRIES.skills, validSkills);
        }
      });
      const unpublished = await client.callTool({
        name: "get_pull_request_writing", arguments: { version: 1, repoSlot: "repo-01", operation: "publish" },
      });
      assert.equal(unpublished.isError, true);
      assert.match((unpublished.content as { text: string }[])[0]!.text, /409.*No current reviewed pull request handoff/);

      const updated = await write((await (await read()).json()).revision, draftInstructions(secondDraft));
      assert.equal(updated.status, 200);
      const second = await updated.json();
      assert.notEqual(second.active.digest, custom.active.digest);
      const secondSelection = await invokeNativeSkill();
      assert.deepEqual(secondSelection, { candidate: secondDraft, digest: second.active.digest });
      assert.partialDeepStrictEqual(await editPr(firstDraft, first.digest), { permissionDecision: "deny" });
      assert.equal(await editPr(secondDraft, secondSelection.digest), null);
      assert.partialDeepStrictEqual(JSON.parse(await github("pr", "view", url)), { ...secondDraft, isDraft: true });

      const shipped = { title: "fix(api): use the shipped instructions", body: "## For Humans\n\n## For Agents" };
      flag(false);
      const refusedAfterRollback = await editPr({ ...secondDraft, title: "Prepared before preview rollback" }, secondSelection.digest);
      assert.partialDeepStrictEqual(refusedAfterRollback, { permissionDecision: "deny" });
      assert.match(refusedAfterRollback.permissionDecisionReason, /Refresh or restart/);
      assert.partialDeepStrictEqual(JSON.parse(await github("pr", "view", url)), { ...secondDraft, isDraft: true });
      assert.equal(await editPr(shipped), null);
      assert.equal(await editPr(shipped, initial.active.digest), null);
      flag(true);
      assert.equal(await editPr(secondDraft, secondSelection.digest), null);

      const beforeReset = await (await read()).json();
      const reset = await (await write(beforeReset.revision, null)).json();
      assert.equal(reset.active.digest, initial.active.digest);
      assert.notEqual(reset.revision, beforeReset.revision);
      assert.deepEqual((await (await scopedRead("repo-01")).json()).writing, reset.active);
      const refusedAfterReset = await editPr({ ...secondDraft, title: "Prepared under the reset revision" }, secondSelection.digest);
      assert.partialDeepStrictEqual(refusedAfterReset, { permissionDecision: "deny" });
      assert.match(refusedAfterReset.permissionDecisionReason, /Refresh or restart/);
      assert.partialDeepStrictEqual(JSON.parse(await github("pr", "view", url)), { ...secondDraft, isDraft: true });
      assert.equal(await editPr(shipped), null);
      assert.equal(await editPr({ ...shipped, title: "fix(api): update from the shipped digest" }, reset.active.digest), null);
      assert.partialDeepStrictEqual(JSON.parse(await github("pr", "view", url)), {
        ...shipped, title: "fix(api): update from the shipped digest", isDraft: true,
      });
    } finally {
      await client.close();
      await new Promise<void>((resolve, reject) => httpd.close(error => error ? reject(error) : resolve()));
    }
    assert.equal((await scopedRead("repo-02")).status, 403);
    const stale = await scopedRead("repo-01", 0);
    assert.equal(stale.status, 400);
    assert.match(await stale.text(), /version 1 Pull Request skill/);

    let boundary = await (await read()).json();
    for (const bytes of [16_383, 16_384]) {
      const markdown = "é".repeat(Math.floor(bytes / 2)) + "a".repeat(bytes % 2);
      assert.equal(Buffer.byteLength(markdown), bytes);
      const savedBoundary = await write(boundary.revision, markdown);
      assert.equal(savedBoundary.status, 200);
      boundary = await savedBoundary.json();
      assert.equal(boundary.active.markdown, markdown);
    }
    const oversize = boundary.active.markdown + "a";
    assert.equal(Buffer.byteLength(oversize), 16_385);
    const rejected = await write(boundary.revision, oversize);
    assert.equal(rejected.status, 400);
    const sizeError = await rejected.json();
    assert.match(sizeError.error, /16385 UTF-8 bytes.*16384 bytes/);
    assert.equal(sizeError.issues[0].params.code, "too_large");
    assert.deepEqual(await (await read()).json(), boundary);

    await t.test("unmarked pre-upgrade sources keep their normalized runtime Markdown and digest", async () => {
      const original = openDb().prepare("SELECT value FROM app_config WHERE key = 'skills'").get()!;
      const save = openDb().prepare("UPDATE app_config SET value = ? WHERE key = 'skills'");
      const settings = JSON.parse(String(original.value));
      try {
        for (const [legacy, expected] of [
          ["    Describe the impact.\n", "Describe the impact."],
          ["---\nname: legacy\n---\n\n    Describe the impact.\n", "Describe the impact."],
          ["\n---\n\n## Impact\n", "---\n\n## Impact"],
        ] as const) {
          save.run(JSON.stringify({ ...settings, pullRequestSkillMarkdown: legacy }));
          const response = await scopedRead("repo-01");
          assert.equal(response.status, 200, await response.clone().text());
          const { writing } = PullRequestWritingReadResultSchema.parse(await response.json());
          assert.equal(writing.markdown, expected);
          assert.equal(writing.digest, createHash("sha256").update(expected).digest("hex"));
        }
      } finally {
        save.run(String(original.value));
      }
    });

    await t.test("saved editor bodies are tagged and round-trip through backup and scoped reads", async () => {
      const body = "    fix(api): preserve the response\n\nExplain verification.  \nInclude a migration note.\n";
      const initial = await (await read()).json();
      const writeBody = (expectedRevision: string, markdown: string) => app.request(settings, {
        method: "PUT", headers, body: JSON.stringify({ expectedRevision, markdown, format: "body" }),
      });
      const saved = await writeBody(initial.revision, body);
      assert.equal(saved.status, 200);
      const personal = await saved.json();
      assert.equal(personal.override, body);
      assert.equal(personal.active.markdown, body);
      const tagged = { format: "body", markdown: body };
      assert.deepEqual(getSkillsConfig().pullRequestSkillMarkdown, tagged);
      const { SettingsBackupService } = await import("../src/server/settings-backups/service.ts");
      const { SettingsBackupStore } = await import("../src/server/settings-backups/store.ts");
      const { WorkflowStore } = await import("../src/server/workflows/store.ts");
      const backups = new SettingsBackupService(new WorkflowStore(), new SettingsBackupStore(join(home, "pr-writing-backups")),
        undefined, undefined, { reconcileSkills: () => {} });
      const backup = await backups.ensureDailySnapshot();
      assert.equal(backup.status, "ready", JSON.stringify(backup));
      const changed = "## Instructions replaced before restore";
      assert.equal((await writeBody(personal.revision, changed)).status, 200);
      assert.equal((await (await scopedRead("repo-01")).json()).writing.markdown, changed);
      const restored = await backups.restore(backup.id, backup.snapshot.digest);
      assert.equal(restored.status, "restored", JSON.stringify(restored));
      assert.deepEqual(getSkillsConfig().pullRequestSkillMarkdown, tagged);
      const restoredRead = await scopedRead("repo-01");
      assert.equal(restoredRead.status, 200, await restoredRead.clone().text());
      assert.deepEqual((await restoredRead.json()).writing, personal.active);

      const leadingBreak = `\n---\n\n${"é".repeat((PULL_REQUEST_WRITING_MAX_BYTES - 6) / 2)}`;
      assert.equal(Buffer.byteLength(leadingBreak), PULL_REQUEST_WRITING_MAX_BYTES);
      const currentSettings = await (await read()).json();
      const atLimit = await writeBody(currentSettings.revision, leadingBreak);
      assert.equal(atLimit.status, 200, await atLimit.clone().text());
      const current = await atLimit.json();
      assert.equal(current.active.markdown, leadingBreak);
      assert.equal((await writeBody(current.revision, `${leadingBreak}a`)).status, 400);
      assert.deepEqual(await (await read()).json(), current);
    });

    await t.test("only the operator can replace or reset a corrupt writing override with its current revision", async () => {
      const valid = getSkillsConfig();
      const saveRaw = (value: object) => openDb().prepare("UPDATE app_config SET value = ? WHERE key = ?").run(JSON.stringify(value), "skills");
      const otherSettings = { ...valid, futureDeliverySetting: "preserve me" };
      const corrupt = { ...otherSettings, pullRequestSkillMarkdown: "\0" };
      try {
        for (const replacement of [null, "## Customer impact\n\nExplain verification."]) {
          saveRaw(corrupt);
          const livePolicy = await app.request("/api/skills/pull-request-policy", { headers });
          assert.equal(livePolicy.status, 200);
          assert.deepEqual(await livePolicy.json(), { alwaysDraftPr: valid.alwaysDraftPr });
          const invalid = await read();
          assert.equal(invalid.status, 409);
          const { revision, error } = PullRequestWritingSettingsErrorSchema.parse(await invalid.json());
          assert.match(error, /Stored Skills settings are invalid/);
          const scoped = await scopedRead("repo-01");
          assert.equal(scoped.status, 409);
          assert.deepEqual(await scoped.json(), { error });
          assert.equal((await write(revision, replacement, { "x-harness-token": ensureToken() })).status, 403);
          assert.equal((await write(initial.revision, replacement)).status, 409);
          assert.deepEqual(await (await read()).json(), { revision, error });

          const response = await write(revision, replacement);
          assert.equal(response.status, 200);
          const restored = await response.json();
          assert.notEqual(restored.revision, revision);
          assert.equal(restored.override, replacement);
          assert.deepEqual(restored.active, replacement === null ? initial.active : (await (await scopedRead("repo-01")).json()).writing);
          assert.deepEqual(getSkillsConfig(), { ...valid, pullRequestSkillMarkdown: replacement });
          const savedRow = openDb().prepare("SELECT value FROM app_config WHERE key = 'skills'").get();
          assert.deepEqual(JSON.parse(String(savedRow?.value)), { ...otherSettings, pullRequestSkillMarkdown: replacement });
        }
        const invalidOtherField = { ...corrupt, alwaysDraftPr: "incorrect" };
        saveRaw(invalidOtherField);
        const { revision } = PullRequestWritingSettingsErrorSchema.parse(await (await read()).json());
        assert.equal((await write(revision, null)).status, 409);
        const savedRow = openDb().prepare("SELECT value FROM app_config WHERE key = 'skills'").get();
        assert.deepEqual(JSON.parse(String(savedRow?.value)), invalidOtherField);
      } finally {
        setAppConfig(APP_CONFIG_ENTRIES.skills, valid);
      }
    });

    assert.equal((await app.request("/mcp/pull-request-writing", {
      method: "POST", headers: { ...headers, "x-harness-token": ensureToken() },
      body: JSON.stringify({ version: 1, operation: "draft", repoSlot: "repo-01" }),
    })).status, 403, "machine token cannot impersonate a live session");
  } finally {
    flag(false);
    stopCredentials();
    await tasks.stop();
  }
});
