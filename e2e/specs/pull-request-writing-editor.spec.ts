import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { APIResponse, Page } from "@playwright/test";
import { PULL_REQUEST_WRITING_MAX_BYTES } from "../../src/shared/pull-request-writing.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { withDaemonDb } from "../fixtures/daemon-db.ts";
import { seedRepo } from "../fixtures/daemon.ts";
import { openFeatureFlagsAdvanced } from "../fixtures/feature-flags-advanced.ts";
import { connect, dispatch } from "../fixtures/session-control.ts";
import { expect, test } from "../fixtures/test.ts";

const editorTitle = "Pull request writing instructions";
const route = "/api/skills/pull-request-writing";
type SkillsStreamWindow = Window & { skipNextSkillsRefresh?: boolean };
type WritingReadFixtureWindow = SkillsStreamWindow & { writingReadStream?: EventSource };

const example = [
  "## Impact",
  "Use `fix(api): preserve the response (MC-42)` as the title pattern.",
  "Use **Impact** and **Verification** as headings. Include a migration note.",
  "Place screenshots in a pull request comment.",
  "![External image](https://example.invalid/pr-preview.png)",
  '<iframe src="https://example.invalid/frame"></iframe>',
].join("\n\n");

async function openEditor(page: Page, baseURL: string) {
  await page.goto(`${baseURL}/#/settings/skills`);
  await page.getByText(editorTitle, { exact: true }).click();
  const markdown = page.getByRole("textbox", { name: "Instruction Markdown" });
  await expect(markdown).toBeVisible();
  return markdown;
}

async function togglePreview(page: Page, baseURL: string, enable: boolean) {
  await openFeatureFlagsAdvanced(page, baseURL);
  const toggle = page.getByRole("button", { name: /^Pull request writing instructions:/ });
  await expect(toggle).toBeVisible();
  if ((await toggle.getAttribute("aria-pressed")) !== String(enable)) {
    await toggle.click();
  }
  await expect(toggle).toHaveAttribute("aria-pressed", String(enable));
}

test("Settings search for SKILL.md offers a jump to the editor by default and hides it when disabled", async ({ dashboard, daemon }) => {
  const palette = dashboard.getByRole("dialog", { name: "Search everything" });
  const search = palette.getByRole("combobox", { name: "Search everything" });
  const result = palette.getByRole("option", { name: /^Pull request writing instructions, setting/ });
  await dashboard.goto(`${daemon.baseURL}/#/fleet`);
  await dashboard.keyboard.press("Meta+k");
  await search.fill("SKILL.md");
  await expect(result).toBeVisible();
  await result.click();
  await expect(palette).toBeHidden();
  await expect(dashboard).toHaveURL(/#\/settings\/skills$/);
  const editor = dashboard.locator('[data-anchor="skills/pull-request-writing"]');
  await expect(editor).toHaveClass(/settings-flash/);
  await editor.getByText(editorTitle, { exact: true }).click();
  await expect(editor.getByRole("textbox", { name: "Instruction Markdown" })).toHaveValue(/For Humans/);

  await togglePreview(dashboard, daemon.baseURL, false);
  await dashboard.goto(`${daemon.baseURL}/#/fleet`);
  await dashboard.keyboard.press("Meta+k");
  await search.fill("Always create draft PRs");
  await expect(palette.getByRole("option", { name: /^Always create draft PRs, setting/ })).toBeVisible();
  await search.fill("SKILL.md");
  await expect(result).toHaveCount(0);
  await search.press("Escape");
  await expect(palette).toBeHidden();
});

test("keeps the disclosure open and the draft intact when the Skills catalog arrives", async ({ dashboard, daemon }) => {
  const release = Promise.withResolvers<void>();
  await dashboard.route(`${daemon.baseURL}/api/skills`, async request => {
    await release.promise;
    await request.continue();
  });
  try {
    await togglePreview(dashboard, daemon.baseURL, true);
    const markdown = await openEditor(dashboard, daemon.baseURL);
    const catalogRow = dashboard.getByRole("checkbox", { name: /Enable \/pull-request in every/ });
    await expect(catalogRow).toHaveCount(0);
    const pending = "## Keep this draft while Skills loads";
    await markdown.fill(pending);
    release.resolve();
    await expect(catalogRow).toBeVisible();
    await expect(markdown).toBeVisible();
    await expect(markdown).toHaveValue(pending);
    await expect(dashboard.getByRole("button", { name: "Save", exact: true })).toBeEnabled();
    if (process.env.MC_E2E_EVIDENCE === "1") {
      const dir = artifactsDir("pull-request-writing-editor");
      mkdirSync(dir, { recursive: true });
      await dashboard.locator("details").filter({ has: markdown }).screenshot({ path: join(dir, "catalog-loaded-draft.png") });
    }
  } finally {
    release.resolve();
  }
});

test("imports and previews Markdown locally, saves a personal copy for signed drafts in both repositories, and restores shipped instructions", async ({ dashboard, daemon }) => {
  await dashboard.goto(`${daemon.baseURL}/#/settings/skills`);
  await expect(dashboard.getByRole("checkbox", { name: "Always create draft PRs" })).toBeVisible();
  await expect(dashboard.getByText(editorTitle, { exact: true })).toBeVisible();
  const markdown = await openEditor(dashboard, daemon.baseURL);
  const shipped = await markdown.inputValue();
  expect(shipped).toContain("For Humans");
  expect(shipped).toContain("For Agents");
  await expect(dashboard.getByText(/^Shipped · Revision [a-f\d]{12}$/)).toBeVisible();
  const choose = dashboard.getByRole("button", { name: "Choose SKILL.md" });
  const importDescription = "Load a local SKILL.md into your draft";
  await expect(choose).toHaveAccessibleDescription(importDescription);
  await choose.focus();
  const importTooltip = dashboard.locator(".tooltip").filter({ hasText: importDescription });
  await expect(importTooltip).toBeVisible();
  if (process.env.MC_E2E_EVIDENCE === "1") {
    const dir = artifactsDir("pull-request-writing-editor");
    mkdirSync(dir, { recursive: true });
    await dashboard.screenshot({ path: join(dir, "import-control-tooltip.png") });
  }
  await markdown.focus();
  await expect(importTooltip).toBeHidden();

  const sourcePath = join(daemon.home, "SKILL.md");
  const imported = `\n${example}\n`;
  const source = `---\nname: another-skill\ndescription: Use our PR format.\n---\n${imported}`;
  writeFileSync(sourcePath, source);
  const peer = seedRepo(daemon.home, "second-repository");
  const client = await connect(daemon, await dispatch(daemon, "verify writing instructions", daemon.repo, [peer]));
  const readWriting = async (repoSlot: string) => {
    const reply = await client.callTool({
      name: "get_pull_request_writing", arguments: { version: 1, operation: "draft", repoSlot },
    });
    expect(reply.isError, JSON.stringify(reply)).not.toBe(true);
    return JSON.parse((reply.content as { text: string }[])[0]!.text);
  };

  try {
    const externalRequests: string[] = [];
    await dashboard.route("https://example.invalid/**", async request => {
      externalRequests.push(request.request().url());
      await request.abort();
    });
    const chooseFile = dashboard.getByRole("button", { name: "Choose SKILL.md" });
    await markdown.focus();
    await dashboard.keyboard.press("Tab");
    await expect(chooseFile).toBeFocused();
    const picker = dashboard.waitForEvent("filechooser");
    await dashboard.keyboard.press("Enter");
    await (await picker).setFiles(sourcePath);
    await expect(markdown).toHaveValue(imported);
    await expect(markdown).toBeFocused();
    const preview = dashboard.getByRole("button", { name: "Preview", exact: true });
    await dashboard.keyboard.press("Tab");
    await expect(chooseFile).toBeFocused();
    await dashboard.keyboard.press("Tab");
    await expect(preview).toBeFocused();
    await dashboard.keyboard.press("Enter");
    await expect(preview).toHaveAttribute("aria-expanded", "true");
    const rendered = dashboard.getByRole("region", { name: "Instructions preview" });
    await expect(rendered.getByRole("heading", { name: "Impact" })).toBeVisible();
    await expect(rendered).toContainText("fix(api): preserve the response (MC-42)");
    await expect(rendered.getByRole("img")).toHaveCount(0);
    await expect(rendered.locator("iframe")).toHaveCount(0);
    expect(externalRequests).toEqual([]);
    await rendered.getByText("Fixed publication requirements").click();
    await expect(rendered.getByRole("heading", { name: "Mandatory review and publication requirements" })).toBeVisible();
    await rendered.getByText("Fixed publication requirements").click();
    expect(await readWriting("repo-01")).toMatchObject({ workflow: false, writing: { source: "shipped", markdown: shipped } });

    if (process.env.MC_E2E_EVIDENCE === "1") {
      const dir = artifactsDir("pull-request-writing-editor");
      mkdirSync(dir, { recursive: true });
      await dashboard.locator("details").filter({ has: markdown }).screenshot({ path: join(dir, "unsaved-preview.png") });
    }

    await dashboard.getByRole("button", { name: "Save", exact: true }).click();
    const personal = dashboard.getByText(/^Personal copy · Revision [a-f\d]{12}$/);
    await expect(personal).toBeVisible();
    const first = await readWriting("repo-01");
    const second = await readWriting("repo-02");
    expect(first).toMatchObject({ repoSlot: "repo-01", writing: { source: "personal", markdown: imported } });
    expect(second).toMatchObject({ repoSlot: "repo-02", writing: first.writing });
    expect(readFileSync(sourcePath, "utf8")).toBe(source);

    await dashboard.reload();
    await dashboard.getByText(editorTitle, { exact: true }).click();
    await expect(markdown).toHaveValue(imported);
    await markdown.fill("No longer needed");
    await dashboard.getByRole("button", { name: "Cancel", exact: true }).click();
    await expect(markdown).toHaveValue(imported);
    await expect(markdown).toBeFocused();

    await togglePreview(dashboard, daemon.baseURL, false);
    await dashboard.goto(`${daemon.baseURL}/#/settings/skills`);
    await expect(dashboard.getByText(editorTitle, { exact: true })).toHaveCount(0);
    expect(await readWriting("repo-01")).toMatchObject({ writing: { source: "shipped" } });
    await togglePreview(dashboard, daemon.baseURL, true);
    await openEditor(dashboard, daemon.baseURL);
    await expect(markdown).toHaveValue(imported);
    await dashboard.getByRole("button", { name: "Restore shipped default" }).click();
    await expect(markdown).toHaveValue(shipped);
    expect(await readWriting("repo-02")).toMatchObject({ writing: { source: "shipped", markdown: shipped } });
    expect(await (await dashboard.request.get(`${daemon.baseURL}${route}`)).json()).toMatchObject({ override: null });
  } finally {
    await client.close();
  }
});

test("preserves leading indentation in typed and imported Markdown through preview and save", async ({ dashboard, daemon }) => {
  await togglePreview(dashboard, daemon.baseURL, true);
  const markdown = await openEditor(dashboard, daemon.baseURL);
  const preview = dashboard.getByRole("button", { name: "Preview", exact: true });
  const save = dashboard.getByRole("button", { name: "Save", exact: true });
  const rendered = dashboard.getByRole("region", { name: "Instructions preview" });
  const visibleCode = rendered.locator("pre code").filter({ visible: true });
  const typedTitle = "fix(api): preserve the response";
  const typed = `    ${typedTitle}\n\nDescribe the change.  \nInclude the migration note.\n`;
  await markdown.fill(typed);
  await preview.click();
  await expect(visibleCode).toHaveText(typedTitle);
  await expect(rendered.locator("br")).toHaveCount(1);
  await save.click();
  await expect(preview).toHaveAttribute("aria-expanded", "false");
  await dashboard.reload();
  await dashboard.getByText(editorTitle, { exact: true }).click();
  await expect(markdown).toHaveValue(typed);

  const importedTitle = "feat(api): explain the response";
  const body = `    ${importedTitle}\n\nExplain the rollout.\n`;
  await dashboard.getByLabel("SKILL.md to import").setInputFiles({
    name: "SKILL.md", mimeType: "text/markdown", buffer: Buffer.from(`---\nname: example\n---\n${body}`),
  });
  await expect(markdown).toHaveValue(body);
  await preview.click();
  await expect(visibleCode).toHaveText(importedTitle);
  await save.click();
  await expect(preview).toHaveAttribute("aria-expanded", "false");
  const saved = await dashboard.request.get(`${daemon.baseURL}${route}`);
  await expect(saved).toBeOK();
  expect(await saved.json()).toMatchObject({ active: { source: "personal", markdown: body } });
});

for (const { kind, body, headings, ruleCount, listItems, blockquote, code, paragraph, bold } of [
  { kind: "sections", body: "---\n\n## Impact\n\n---\n\n## Verification\n", headings: ["Impact", "Verification"], ruleCount: 2, listItems: [] },
  { kind: "a thematic break after an ATX heading", body: "---\n\n## Impact\n\n***\n\nDescribe the change.\n",
    headings: ["Impact"], ruleCount: 2, listItems: [], paragraph: "Describe the change." },
  { kind: "a dash list", body: "---\n\n## Impact\n\n- Describe the change\n", headings: ["Impact"], ruleCount: 1, listItems: ["Describe the change"] },
  { kind: "an asterisk list", body: "---\n\n## Impact\n\n* Describe the change: include context\n", headings: ["Impact"], ruleCount: 1,
    listItems: ["Describe the change: include context"] },
  { kind: "an asterisk list with a later rule", body: "---\n\n## Impact\n\n* Describe the change.\n\n---\n\nVerify it.\n",
    headings: ["Impact"], ruleCount: 2, listItems: ["Describe the change."], paragraph: "Verify it." },
  { kind: "a plus list with a later rule", body: "---\n\n## Impact\n\n+ Describe the change: include context.\n\n---\n\nVerify it.\n",
    headings: ["Impact"], ruleCount: 2, listItems: ["Describe the change: include context."], paragraph: "Verify it." },
  { kind: "an ordered list with a later rule", body: "---\n\n## Impact\n\n1. Describe the change: include context.\n\n---\n\nVerify it.\n",
    headings: ["Impact"], ruleCount: 2, listItems: ["Describe the change: include context."], paragraph: "Verify it." },
  { kind: "a Setext heading", body: "---\n\nImpact\n======\n\nDescribe the change.\n", headings: ["Impact"], ruleCount: 1, listItems: [] },
  { kind: "a formatted Setext heading", body: "---\n\n**Impact**\n---\n\nDescribe the change.\n",
    headings: ["Impact"], ruleCount: 1, listItems: [], bold: "Impact", paragraph: "Describe the change." },
  { kind: "a standalone list", body: "---\n\n- Describe the change.\n", headings: [], ruleCount: 1, listItems: ["Describe the change."] },
  { kind: "a blockquote", body: "---\n\n> Describe the change.\n", headings: [], ruleCount: 1, listItems: [], blockquote: "Describe the change." },
  { kind: "a fenced code block", body: "---\n\n```text\nDescribe the change.\n```\n", headings: [], ruleCount: 1, listItems: [], code: "Describe the change." },
  { kind: "prose and a fenced delimiter", body: "---\n\nDescribe the change.\n\n```yaml\ncontext: fork\n---\n```\n\nVerify it.\n",
    headings: [], ruleCount: 1, listItems: [], code: "context: fork\n---", paragraph: "Verify it." },
  { kind: "formatted prose and a fenced delimiter", body: "---\n\n**Describe the change.**\n\n```yaml\ncontext: fork\n---\n```\n\nVerify it.\n",
    headings: [], ruleCount: 1, listItems: [], bold: "Describe the change.", code: "context: fork\n---", paragraph: "Verify it." },
  { kind: "a list and a fenced delimiter", body: "---\n\n- Describe the change.\n\n```yaml\ncontext: fork\n---\n```\n",
    headings: [], ruleCount: 1, listItems: ["Describe the change."], code: "context: fork\n---" },
  { kind: "a list and blockquote before a fenced delimiter", body: "---\n\n- Describe the change.\n\n> Verify it.\n\n```yaml\ncontext: fork\n---\n```\n",
    headings: [], ruleCount: 1, listItems: ["Describe the change."], blockquote: "Verify it.", code: "context: fork\n---" },
  { kind: "prose and a list before a fenced delimiter", body: "---\n\nDescribe the change.\n\n- Verification: run the tests.\n\n```yaml\nexample: value\n---\n```\n",
    headings: [], ruleCount: 1, listItems: ["Verification: run the tests."], paragraph: "Describe the change.", code: "example: value\n---" },
  { kind: "a colon paragraph and list before a fenced delimiter", body: "---\n\nVerification: run the tests.\n\n- Record the result.\n\n```yaml\nexample: value\n---\n```\n",
    headings: [], ruleCount: 1, listItems: ["Record the result."], paragraph: "Verification: run the tests.", code: "example: value\n---" },
  { kind: "a colon paragraph and list before a fence without a delimiter", body: "---\n\nVerification: run the tests.\n\n- Record the result.\n\n```yaml\nexample: value\n```\n",
    headings: [], ruleCount: 1, listItems: ["Record the result."], paragraph: "Verification: run the tests.", code: "example: value" },
  { kind: "an ordinary paragraph", body: "---\n\nDescribe the change.\n", headings: [], ruleCount: 1, listItems: [], paragraph: "Describe the change." },
  { kind: "a bold paragraph", body: "---\n\n**Describe the change.**\n", headings: [], ruleCount: 1, listItems: [], bold: "Describe the change." },
  { kind: "an ATX heading followed by a bold paragraph", body: "---\n\n## Impact\n\n**Describe the change.**\n",
    headings: ["Impact"], ruleCount: 1, listItems: [], bold: "Describe the change." },
  { kind: "bold Markdown with a later rule", body: "---\n\n**Describe the change.**\n\n---\n\nVerify it.\n",
    headings: [], ruleCount: 2, listItems: [], bold: "Describe the change.", paragraph: "Verify it." },
  { kind: "an indented code block", body: "---\n\n    Describe the change.\n", headings: [], ruleCount: 1, listItems: [], code: "Describe the change." },
  { kind: "a second horizontal rule", body: "---\n\n---\n\nDescribe the change.\n", headings: [], ruleCount: 2, listItems: [], paragraph: "Describe the change." },
]) {
  test(`imports, previews and saves ${kind} after a leading horizontal rule`, async ({ dashboard, daemon }) => {
    await togglePreview(dashboard, daemon.baseURL, true);
    const markdown = await openEditor(dashboard, daemon.baseURL);
    const shipped = await markdown.inputValue();
    const chooseFile = dashboard.getByLabel("SKILL.md to import");
    await chooseFile.setInputFiles({ name: "SKILL.md", mimeType: "text/markdown", buffer: Buffer.from(body) });
    await expect(markdown).toHaveValue(body);
    await expect(dashboard.getByText(/^Shipped · Revision .* · Unsaved changes$/)).toBeVisible();
    await dashboard.getByRole("button", { name: "Preview", exact: true }).click();
    const preview = dashboard.getByRole("region", { name: "Instructions preview" });
    await expect(preview.getByRole("separator")).toHaveCount(ruleCount);
    await expect(preview.getByRole("heading")).toHaveText(headings);
    await expect(preview.getByRole("listitem")).toHaveText(listItems);
    if (blockquote) await expect(preview.getByRole("blockquote")).toHaveText(blockquote);
    if (code) await expect(preview.getByRole("code")).toHaveText(code);
    if (paragraph) await expect(preview.getByRole("paragraph")).toContainText([paragraph]);
    if (bold) await expect(preview.getByRole("strong")).toHaveText(bold);
    const url = `${daemon.baseURL}${route}`;
    expect(await (await dashboard.request.get(url)).json()).toMatchObject({ active: { source: "shipped", markdown: shipped } });

    await dashboard.getByRole("button", { name: "Save", exact: true }).click();
    await expect(dashboard.getByText(/^Personal copy · Revision [a-f\d]{12}$/)).toBeVisible();
    expect(await (await dashboard.request.get(url)).json()).toMatchObject({ active: { source: "personal", markdown: body } });
    await expect(markdown).toHaveValue(body);
  });
}

test("rejected SKILL.md imports preserve the pending draft and rendered preview", async ({ dashboard, daemon }) => {
  await togglePreview(dashboard, daemon.baseURL, true);
  const markdown = await openEditor(dashboard, daemon.baseURL);
  const shipped = await markdown.inputValue();
  const body = "---\n\nVerification: run the tests.\n\n- Record the result.\n\n```yaml\nexample: value\n```\n";
  const chooseFile = dashboard.getByLabel("SKILL.md to import");
  await chooseFile.setInputFiles({ name: "SKILL.md", mimeType: "text/markdown", buffer: Buffer.from(body) });
  await expect(markdown).toHaveValue(body);
  await dashboard.getByRole("button", { name: "Preview", exact: true }).click();
  const preview = dashboard.getByRole("region", { name: "Instructions preview" });
  const previewBody = preview.locator(".pr-writing-preview").first();
  await expect(previewBody.getByRole("code")).toHaveText("example: value");
  const rendered = await previewBody.innerText();
  const unclosedHeader = "---\n\nname: example\ndescription: Writing preferences\n\n";
  const unclosedHeaderWithList = "---\n\nname: example\n\n- Record the result.\n\n";
  const unclosedExecutionDirective = "---\n\nallowed-tools: Bash\n\n";
  const fence = "```yaml\nexample: value\n```\n";
  const fenceWithLiteral = "```yaml\nexample: value\n---\n```\n";
  for (const [source, error] of [
    ["---\n\n## Native metadata\ncontext: fork\n---\nBody", /Execution directives and companion imports are unsupported/],
    ["---\n\n## Native metadata\nname: [\n---\nBody", /line \d+/],
    ['---\n\n"Unterminated quote\n---\nBody', /Missing closing.*quote/],
    ["---\n\n- name: example\n---\nDescribe the change.", /Use only name, description, and Mission catalog metadata/],
    ["---\n\n- Describe the change.\n\n---\n\n```yaml\ncontext: fork\n---\n```\n", /Use only name, description, and Mission catalog metadata/],
    ["---\n\nVerification: run the tests.\n\n---\n\n```yaml\nexample: value\n---\n```\n", /Use only name, description, and Mission catalog metadata/],
    ['---\n\n"Use a short title"\n---\nDescribe the change.', /Use only name, description, and Mission catalog metadata/],
    ['---\n\n"**Use a short title**"\n---\nDescribe the change.', /Use only name, description, and Mission catalog metadata/],
    ["---\n\nname: example\n", /Close the skill frontmatter/],
    [unclosedHeader + fence, /Close the skill frontmatter/],
    [unclosedHeader + fenceWithLiteral, /Close the skill frontmatter/],
    [unclosedHeaderWithList + fence, /Close the skill frontmatter/],
    [unclosedHeaderWithList + fenceWithLiteral, /Close the skill frontmatter/],
    [unclosedExecutionDirective + fence, /Execution directives and companion imports are unsupported/],
    [unclosedExecutionDirective + fenceWithLiteral, /Execution directives and companion imports are unsupported/],
  ] as const) {
    await chooseFile.setInputFiles({ name: "SKILL.md", mimeType: "text/markdown", buffer: Buffer.from(body) });
    await expect(dashboard.getByRole("alert")).toHaveCount(0);
    await chooseFile.setInputFiles({ name: "SKILL.md", mimeType: "text/markdown", buffer: Buffer.from(source) });
    await expect(dashboard.getByRole("alert")).toHaveText(error);
    await expect(markdown).toHaveValue(body);
    await expect(preview).toBeVisible();
    await expect(previewBody).toHaveText(rendered);
    if (process.env.MC_E2E_EVIDENCE === "1" && source === unclosedExecutionDirective + fenceWithLiteral) {
      const dir = artifactsDir("pull-request-writing-editor");
      mkdirSync(dir, { recursive: true });
      await dashboard.locator("details").filter({ has: markdown }).screenshot({ path: join(dir, "unclosed-execution-directive-preview.png") });
    }
  }
  const url = `${daemon.baseURL}${route}`;
  expect(await (await dashboard.request.get(url)).json()).toMatchObject({ active: { source: "shipped", markdown: shipped } });

  await dashboard.getByRole("button", { name: "Save", exact: true }).click();
  await expect(dashboard.getByText(/^Personal copy · Revision [a-f\d]{12}$/)).toBeVisible();
  expect(await (await dashboard.request.get(url)).json()).toMatchObject({ active: { source: "personal", markdown: body } });
  await expect(markdown).toHaveValue(body);
});

test("accepts SKILL.md at 16383 and 16384 UTF-8 bytes and preserves the draft at 16385", async ({ dashboard, daemon }) => {
  await togglePreview(dashboard, daemon.baseURL, true);
  const markdown = await openEditor(dashboard, daemon.baseURL);
  const chooseFile = dashboard.getByLabel("SKILL.md to import");
  const frontmatter = "---\nname: example\ndescription: Writing preferences\n---\n";
  let pending = "";
  for (const size of [
    PULL_REQUEST_WRITING_MAX_BYTES - 1, PULL_REQUEST_WRITING_MAX_BYTES, PULL_REQUEST_WRITING_MAX_BYTES + 1,
  ]) {
    const heading = `## Instructions from a ${size}-byte file\n\n`;
    const paddingBytes = size - Buffer.byteLength(frontmatter + heading);
    const body = heading + "é".repeat(Math.floor(paddingBytes / 2)) + "a".repeat(paddingBytes % 2);
    const buffer = Buffer.from(frontmatter + body);
    expect(buffer.byteLength).toBe(size);
    await chooseFile.setInputFiles({ name: "SKILL.md", mimeType: "text/markdown", buffer });
    if (size <= PULL_REQUEST_WRITING_MAX_BYTES) {
      await expect(markdown).toHaveValue(body);
      pending = body;
    } else {
      await expect(dashboard.getByRole("alert")).toHaveText("Skill source is 16385 UTF-8 bytes. The limit is 16384 bytes.");
      await expect(markdown).toHaveValue(pending);
    }
  }
});

test("validates blank Markdown and the UTF-8 byte limit for direct edits", async ({ dashboard, daemon }) => {
  await togglePreview(dashboard, daemon.baseURL, true);
  const markdown = await openEditor(dashboard, daemon.baseURL);
  const save = dashboard.getByRole("button", { name: "Save", exact: true });
  const preview = dashboard.getByRole("button", { name: "Preview", exact: true });
  const required = dashboard.getByRole("alert").filter({ hasText: "Enter a Markdown instruction body." });
  await expect(preview).toHaveAttribute("aria-expanded", "false");

  await markdown.fill("");
  await expect(markdown).toHaveAttribute("aria-invalid", "true");
  await expect(required).toBeVisible();
  await expect(save).toBeDisabled();
  await expect(preview).toBeDisabled();

  const belowLimit = "é".repeat(8_191) + "a";
  for (const [body, bytes] of [[belowLimit, 16_383], [`${belowLimit}b`, 16_384]] as const) {
    expect(Buffer.byteLength(body, "utf8")).toBe(bytes);
    await markdown.fill(body);
    await expect(markdown).toHaveAttribute("aria-invalid", "false");
    await expect(dashboard.getByRole("alert")).toHaveCount(0);
    await expect(save).toBeEnabled();
    await expect(preview).toBeEnabled();
  }

  const overLimit = `${belowLimit}bc`;
  expect(Buffer.byteLength(overLimit, "utf8")).toBe(16_385);
  await markdown.fill(overLimit);
  await expect(markdown).toHaveAttribute("aria-invalid", "true");
  await expect(dashboard.getByRole("alert")).toHaveText("Skill source is 16385 UTF-8 bytes. The limit is 16384 bytes.");
  await expect(save).toBeDisabled();
  await expect(preview).toBeDisabled();

  const heading = "---\n\n## Keep the leading rule\n\n";
  const paddingBytes = PULL_REQUEST_WRITING_MAX_BYTES - Buffer.byteLength(heading);
  const leadingRule = heading + "é".repeat(Math.floor(paddingBytes / 2)) + "a".repeat(paddingBytes % 2);
  expect(Buffer.byteLength(leadingRule, "utf8")).toBe(16_384);
  await markdown.fill(leadingRule);
  await expect(save).toBeEnabled();
  await expect(preview).toBeEnabled();
  await preview.click();
  const rendered = dashboard.getByRole("region", { name: "Instructions preview" });
  await expect(rendered.getByRole("separator")).toBeVisible();
  if (process.env.MC_E2E_EVIDENCE === "1") {
    const dir = artifactsDir("pull-request-writing-editor");
    mkdirSync(dir, { recursive: true });
    await dashboard.locator("details").filter({ has: markdown }).screenshot({ path: join(dir, "thematic-break-at-limit.png") });
  }
  await save.click();
  await expect(dashboard.getByText(/^Personal copy · Revision [a-f\d]{12}$/)).toBeVisible();
  const settings = await dashboard.request.get(`${daemon.baseURL}${route}`);
  await expect(settings).toBeOK();
  expect(await settings.json()).toMatchObject({ active: { source: "personal", markdown: leadingRule } });
  await dashboard.reload();
  await dashboard.getByText(editorTitle, { exact: true }).click();
  await expect(markdown).toHaveValue(leadingRule);
});

test("an unreadable SKILL.md preserves the draft and allows another file to be chosen", async ({ dashboard, daemon }) => {
  await togglePreview(dashboard, daemon.baseURL, true);
  const markdown = await openEditor(dashboard, daemon.baseURL);
  const pending = "## Pending instructions";
  await markdown.fill(pending);
  const input = dashboard.getByLabel("SKILL.md to import");
  await input.evaluate(element => {
    // Fail the read on this selection alone. The next File uses Chromium's normal reader.
    element.addEventListener("change", () => {
      const file = (element as HTMLInputElement).files?.[0];
      if (!file) throw new Error("Expected the fixture file to be selected.");
      Object.defineProperty(file, "arrayBuffer", {
        value: () => Promise.reject(new DOMException("The fixture file is unreadable.", "NotReadableError")),
      });
    }, { capture: true, once: true });
  });
  await input.setInputFiles({ name: "SKILL.md", mimeType: "text/markdown", buffer: Buffer.from("## Unreadable instructions") });
  const readError = dashboard.getByRole("alert").filter({ hasText: "Could not read the selected SKILL.md." });
  await expect(readError).toBeVisible();
  await expect(markdown).toHaveValue(pending);
  await expect(dashboard.getByRole("button", { name: "Save", exact: true })).toBeEnabled();
  const chooseFile = dashboard.getByRole("button", { name: "Choose SKILL.md" });
  await expect(chooseFile).toBeEnabled();
  if (process.env.MC_E2E_EVIDENCE === "1") {
    const dir = artifactsDir("pull-request-writing-editor");
    mkdirSync(dir, { recursive: true });
    await dashboard.locator("details").filter({ has: markdown }).screenshot({ path: join(dir, "unreadable-import.png") });
  }

  const picker = dashboard.waitForEvent("filechooser");
  await chooseFile.click();
  const replacement = "## Readable replacement";
  await (await picker).setFiles({ name: "SKILL.md", mimeType: "text/markdown", buffer: Buffer.from(replacement) });
  await expect(markdown).toHaveValue(replacement);
  await expect(readError).toHaveCount(0);
});

test("retries a failed settings read and loads the active instructions", async ({ dashboard, daemon }) => {
  await togglePreview(dashboard, daemon.baseURL, true);
  const url = `${daemon.baseURL}${route}`;
  await expect.poll(async () => (await dashboard.request.get(url)).status()).toBe(200);
  const { active } = await (await dashboard.request.get(url)).json();
  const error = "Writing settings are temporarily unavailable.";
  await dashboard.route(url, request => request.fulfill({ status: 503, json: { error } }), { times: 1 });
  await dashboard.goto(`${daemon.baseURL}/#/settings/skills`);
  await dashboard.getByText(editorTitle, { exact: true }).click();
  const markdown = dashboard.getByRole("textbox", { name: "Instruction Markdown" });
  await expect(dashboard.getByRole("alert").filter({ hasText: error })).toBeVisible();
  await expect(markdown).toHaveCount(0);
  await dashboard.getByRole("button", { name: "Retry loading instructions" }).click();
  await expect(markdown).toHaveValue(active.markdown);
  await expect(dashboard.getByRole("alert").filter({ hasText: error })).toHaveCount(0);
});

test("Settings can restore shipped Markdown from a corrupt saved override", async ({ dashboard, daemon }) => {
  await togglePreview(dashboard, daemon.baseURL, true);
  const markdown = await openEditor(dashboard, daemon.baseURL);
  const url = `${daemon.baseURL}${route}`;
  const initial = await dashboard.request.get(url);
  await expect(initial).toBeOK();
  const { active: shipped, revision } = await initial.json();
  const personal = await dashboard.request.put(url, { data: { expectedRevision: revision, markdown: "## Personal copy" } });
  await expect(personal).toBeOK();

  // The operator route rejects corrupt source. Seed just the invalid stored override.
  const changes = withDaemonDb(daemon, db => db.prepare(
    "UPDATE app_config SET value = json_set(value, '$.pullRequestSkillMarkdown', char(0)) WHERE key = 'skills'",
  ).run().changes);
  expect(changes).toBe(1);
  const unreadable = await dashboard.request.get(url);
  expect(unreadable.status()).toBe(409);
  const recovery = await unreadable.json();
  expect(recovery).toEqual({ revision: expect.any(String), error: expect.stringContaining("Stored Skills settings are invalid") });

  await dashboard.reload();
  await dashboard.getByText(editorTitle, { exact: true }).click();
  const error = dashboard.getByRole("alert").filter({ hasText: recovery.error });
  const restore = dashboard.getByRole("button", { name: "Restore shipped default" });
  await expect(error).toBeVisible();
  await expect(dashboard.getByText("Active instructions unavailable", { exact: true })).toBeVisible();
  await expect(markdown).toHaveValue("");
  await expect(restore).toBeEnabled();
  if (process.env.MC_E2E_EVIDENCE === "1") {
    const dir = artifactsDir("pull-request-writing-editor");
    mkdirSync(dir, { recursive: true });
    await dashboard.locator("details").filter({ has: markdown }).screenshot({ path: join(dir, "corrupt-override-restore.png") });
  }

  const restored = dashboard.waitForResponse(response => response.url() === url && response.request().method() === "PUT");
  await restore.click();
  const response = await restored;
  expect(response.ok()).toBe(true);
  expect(response.request().postDataJSON()).toEqual({ expectedRevision: recovery.revision, markdown: null, format: "body" });
  await expect(error).toHaveCount(0);
  await expect(markdown).toHaveValue(shipped.markdown);
  await expect(dashboard.getByText(/^Shipped · Revision [a-f\d]{12}$/)).toBeVisible();
  expect(await (await dashboard.request.get(url)).json()).toMatchObject({ override: null, active: shipped });
});

test("rejected Save and Restore preserve the pending text and saved revision", async ({ dashboard, daemon }) => {
  await togglePreview(dashboard, daemon.baseURL, true);
  const markdown = await openEditor(dashboard, daemon.baseURL);
  const save = dashboard.getByRole("button", { name: "Save", exact: true });
  const restore = dashboard.getByRole("button", { name: "Restore shipped default" });
  const saved = "## Current personal copy";
  const pending = "## Pending replacement";
  await markdown.fill(saved);
  await save.click();
  await expect(dashboard.getByText(/^Personal copy · Revision [a-f\d]{12}$/)).toBeVisible();
  const url = `${daemon.baseURL}${route}`;
  const before = await (await dashboard.request.get(url)).json();
  expect(before).toMatchObject({ active: { source: "personal", markdown: saved }, override: saved });
  await markdown.fill(pending);

  for (const [button, body, error] of [
    [save, pending, "The daemon refused this save."],
    [restore, null, "The daemon refused this restore."],
  ] as const) {
    await dashboard.route(url, async request => {
      if (request.request().method() !== "PUT") return request.continue();
      expect(request.request().postDataJSON()).toEqual({ expectedRevision: before.revision, markdown: body, format: "body" });
      await request.fulfill({ status: 409, json: { revision: before.revision, error } });
    });
    await button.click();
    await expect(dashboard.getByRole("alert").filter({ hasText: error })).toBeVisible();
    await expect(markdown).toHaveValue(pending);
    await expect(save).toBeEnabled();
    expect(await (await dashboard.request.get(url)).json()).toEqual(before);
    await dashboard.unroute(url);
  }
  await dashboard.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(markdown).toHaveValue(saved);
});

test("a stale Restore with no pending edits reloads the newer copy and asks the operator to retry", async ({ dashboard, daemon }) => {
  await togglePreview(dashboard, daemon.baseURL, true);
  const markdown = await openEditor(dashboard, daemon.baseURL);
  await markdown.fill("## Current personal copy");
  await dashboard.getByRole("button", { name: "Save", exact: true }).click();
  await expect(dashboard.getByText(/^Personal copy · Revision [a-f\d]{12}$/)).toBeVisible();
  await expect(dashboard.getByRole("button", { name: "Cancel", exact: true })).toBeDisabled();

  const url = `${daemon.baseURL}${route}`;
  const { revision: previous } = await (await dashboard.request.get(url)).json();
  const newer = "## Newer saved personal copy";
  await dashboard.route(url, async request => {
    if (request.request().method() !== "PUT") return request.continue();
    expect(request.request().postDataJSON()).toEqual({ expectedRevision: previous, markdown: null, format: "body" });
    // Save the newer copy at the transport boundary, after Restore captured
    // its expected revision. The real daemon then rejects the stale request.
    const response = await dashboard.request.put(url, { data: { expectedRevision: previous, markdown: newer } });
    await expect(response).toBeOK();
    await request.continue();
  });

  const rejected = dashboard.waitForResponse(response => response.url() === url && response.request().method() === "PUT");
  const restore = dashboard.getByRole("button", { name: "Restore shipped default" });
  await restore.click();
  const response = await rejected;
  expect(response.status()).toBe(409);
  const latest = await (await dashboard.request.get(url)).json();
  expect(latest).toMatchObject({ active: { source: "personal", markdown: newer }, override: newer });
  expect(latest.revision).not.toBe(previous);
  expect(await response.json()).toMatchObject({ revision: latest.revision });

  await expect(dashboard.getByRole("alert")).toHaveText("Skills settings changed. Review the active revision and try again.");
  await expect(markdown).toHaveValue(newer);
  await expect(dashboard.getByText(`Personal copy · Revision ${latest.active.digest.slice(0, 12)}`)).toBeVisible();
  await expect(restore).toBeEnabled();
  if (process.env.MC_E2E_EVIDENCE === "1") {
    const dir = artifactsDir("pull-request-writing-editor");
    mkdirSync(dir, { recursive: true });
    await dashboard.locator("details").filter({ has: markdown }).screenshot({ path: join(dir, "stale-restore.png") });
  }
});

for (const [action, delivery] of [
  ["Save", "early"], ["Restore shipped default", "early"], ["Save", "after confirmation"], ["Save", "after conflict"],
] as const) {
  const holdRead = delivery !== "early";
  const staleWrite = delivery === "after conflict";
  const outcome = staleWrite ? "clear a stale Save's refresh error" : `hide a confirmed ${action}${holdRead ? ` ${delivery}` : ""}`;
  test(`a pre-commit read of the same revision cannot ${outcome}`, async ({ dashboard, daemon }) => {
    await dashboard.addInitScript(() => {
      const NativeEventSource = window.EventSource;
      window.EventSource = class extends NativeEventSource {
        constructor(url: string | URL, options?: EventSourceInit) {
          super(url, options);
          if (String(url) !== "/events") return;
          const state = window as WritingReadFixtureWindow;
          state.writingReadStream = this;
          this.addEventListener("message", event => {
            if (!state.skipNextSkillsRefresh) return;
            const { type, domain } = JSON.parse(event.data);
            if (type !== "settings_config_changed" || domain !== "skills") return;
            state.skipNextSkillsRefresh = false;
            event.stopImmediatePropagation();
          });
        }
      };
    });
    await dashboard.reload();
    await togglePreview(dashboard, daemon.baseURL, true);
    const markdown = await openEditor(dashboard, daemon.baseURL);
    const url = `${daemon.baseURL}${route}`;
    const initial = await dashboard.request.get(url);
    await expect(initial).toBeOK();
    const shipped = await initial.json();
    const pending = "## Confirmed personal copy";
    const restoring = action === "Restore shipped default";
    if (restoring) {
      const personal = await dashboard.request.put(url, { data: { expectedRevision: shipped.revision, markdown: pending } });
      await expect(personal).toBeOK();
      await expect(markdown).toHaveValue(pending);
    } else {
      await markdown.fill(pending);
    }
    const state = await (await dashboard.request.get(url)).json();
    const started = Promise.withResolvers<void>();
    const commit = Promise.withResolvers<void>();
    const captured = Promise.withResolvers<APIResponse>();
    const releaseRead = Promise.withResolvers<void>();
    const error = "Fixture post-commit refresh failed.";
    let failReads = false;
    await dashboard.route(url, async request => {
      if (request.request().method() === "PUT") {
        started.resolve();
        await commit.promise;
      } else if (failReads) {
        await request.fulfill({ status: 503, json: { error } });
        return;
      } else if (holdRead) {
        const beforeCommit = await request.fetch();
        captured.resolve(beforeCommit);
        await releaseRead.promise;
        await request.fulfill({ response: beforeCommit });
        return;
      }
      await request.continue();
    });

    try {
      const written = dashboard.waitForResponse(response => response.url() === url && response.request().method() === "PUT");
      await dashboard.getByRole("button", { name: action, exact: true }).click();
      await started.promise;
      const read = dashboard.waitForResponse(response => response.url() === url && response.request().method() === "GET" && response.ok());
      // Deliver an invalidation before the held write reaches the daemon so the
      // real GET observes the revision used to start the write.
      await dashboard.evaluate(() => {
        const stream = (window as WritingReadFixtureWindow).writingReadStream!;
        stream.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ type: "settings_config_changed", domain: "skills" }) }));
      });
      const beforeCommit = await (holdRead ? captured.promise : read);
      expect(beforeCommit.ok()).toBe(true);
      expect(await beforeCommit.json()).toMatchObject({ revision: state.revision });
      if (holdRead) {
        // Keep the held read in flight and let the write's own refresh fail.
        await dashboard.evaluate(() => { (window as WritingReadFixtureWindow).skipNextSkillsRefresh = true; });
      } else {
        await dashboard.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
      }

      failReads = true;
      if (staleWrite) {
        const peer = await dashboard.request.put(url, { data: { expectedRevision: state.revision, markdown: "## Newer peer copy" } });
        await expect(peer).toBeOK();
      }
      commit.resolve();
      const response = await written;
      expect(response.status()).toBe(staleWrite ? 409 : 200);
      const current = await response.json();
      expect(current.revision).not.toBe(state.revision);
      const failedRefresh = dashboard.getByRole("alert").filter({ hasText: error });
      await expect(failedRefresh).toBeVisible();
      await expect(dashboard.getByRole("button", { name: "Choose SKILL.md" })).toBeEnabled();
      if (holdRead) {
        releaseRead.resolve();
        await (await read).finished();
        await dashboard.evaluate(() => new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))));
        await expect(failedRefresh).toBeVisible();
      }
      if (staleWrite) {
        await expect(markdown).toHaveValue(pending);
        await expect(dashboard.getByText(/Unsaved changes/)).toBeVisible();
        await expect(dashboard.getByRole("button", { name: "Save", exact: true })).toBeDisabled();
        await expect(dashboard.getByRole("button", { name: "Restore shipped default" })).toBeDisabled();
        return;
      }
      await expect(dashboard.getByText(/Unsaved changes/)).toHaveCount(0);
      await expect(markdown).toHaveValue(restoring ? shipped.active.markdown : pending);
      const source = restoring ? "Shipped" : "Personal copy";
      await expect(dashboard.getByText(`${source} · Revision ${current.active.digest.slice(0, 12)}`, { exact: true })).toBeVisible();
    } finally {
      commit.resolve();
      releaseRead.resolve();
    }
  });
}

test("a delayed Save cannot replace a newer revision even when its follow-up read fails", async ({ dashboard, daemon }) => {
  await togglePreview(dashboard, daemon.baseURL, true);
  const markdown = await openEditor(dashboard, daemon.baseURL);
  const peer = await dashboard.context().newPage();
  const release = Promise.withResolvers<void>();
  try {
    const peerMarkdown = await openEditor(peer, daemon.baseURL);
    const url = `${daemon.baseURL}${route}`;
    const committed = Promise.withResolvers<APIResponse>();
    const refreshError = "Fixture follow-up read failed.";
    let failRefresh = false;
    await dashboard.route(url, async request => {
      if (request.request().method() === "PUT") {
        const saved = await request.fetch();
        committed.resolve(saved);
        await release.promise;
        await request.fulfill({ response: saved });
      } else if (failRefresh) {
        failRefresh = false;
        await request.fulfill({ status: 503, json: { error: refreshError } });
      } else {
        await request.continue();
      }
    });

    const firstCopy = "## First saved instructions";
    const newerCopy = "## Newer saved instructions";
    await markdown.fill(firstCopy);
    await dashboard.getByRole("button", { name: "Save", exact: true }).click();
    await expect(await committed.promise).toBeOK();
    await expect(peerMarkdown).toHaveValue(firstCopy);
    await peerMarkdown.fill(newerCopy);
    await peer.getByRole("button", { name: "Save", exact: true }).click();
    await expect(peer.getByText(/Unsaved changes/)).toHaveCount(0);

    await dashboard.getByText("Skills settings changed. Review the active revision.", { exact: true }).click();
    await expect(dashboard.getByRole("heading", { name: "Newer saved instructions" })).toBeVisible();
    await expect(markdown).toHaveValue(firstCopy);
    failRefresh = true;
    release.resolve();
    await expect(dashboard.getByRole("alert").filter({ hasText: refreshError })).toBeVisible();
    await expect(dashboard.getByText(/Unsaved changes/)).toHaveCount(0);
    await expect(markdown).toHaveValue(newerCopy);
  } finally {
    release.resolve();
    await peer.close();
  }
});

test("a pending read of a newer revision survives a delayed Save and its failed follow-up read", async ({ dashboard, daemon }) => {
  await togglePreview(dashboard, daemon.baseURL, true);
  const markdown = await openEditor(dashboard, daemon.baseURL);
  const peer = await dashboard.context().newPage();
  const releaseSave = Promise.withResolvers<void>();
  const releaseRead = Promise.withResolvers<void>();
  const committed = Promise.withResolvers<APIResponse>();
  const newerRead = Promise.withResolvers<APIResponse>();
  const url = `${daemon.baseURL}${route}`;
  const firstCopy = "## First committed copy";
  const newerCopy = "## Superseding committed copy";
  const refreshError = "Fixture follow-up read failed.";
  let failRefresh = false;
  try {
    const peerMarkdown = await openEditor(peer, daemon.baseURL);
    await dashboard.route(url, async request => {
      if (request.request().method() === "PUT") {
        const result = await request.fetch();
        committed.resolve(result);
        await releaseSave.promise;
        await request.fulfill({ response: result });
        return;
      }
      if (failRefresh) {
        failRefresh = false;
        await request.fulfill({ status: 503, json: { error: refreshError } });
        return;
      }
      const result = await request.fetch();
      if ((await result.json()).active?.markdown === newerCopy) {
        newerRead.resolve(result);
        await releaseRead.promise;
      }
      await request.fulfill({ response: result });
    });

    await markdown.fill(firstCopy);
    await dashboard.getByRole("button", { name: "Save", exact: true }).click();
    await expect(await committed.promise).toBeOK();
    await expect(peerMarkdown).toHaveValue(firstCopy);
    await peerMarkdown.fill(newerCopy);
    await peer.getByRole("button", { name: "Save", exact: true }).click();
    await expect(peer.getByText(/Unsaved changes/)).toHaveCount(0);
    const held = await newerRead.promise;
    await expect(held).toBeOK();
    const { active } = await held.json();
    expect(active.markdown).toBe(newerCopy);

    failRefresh = true;
    releaseSave.resolve();
    const error = dashboard.getByRole("alert").filter({ hasText: refreshError });
    await expect(error).toBeVisible();
    await expect(dashboard.getByText(/Unsaved changes/)).toHaveCount(0);
    await expect(markdown).toHaveValue(firstCopy);

    releaseRead.resolve();
    await expect(markdown).toHaveValue(newerCopy);
    await expect(dashboard.getByText(`Personal copy · Revision ${active.digest.slice(0, 12)}`, { exact: true })).toBeVisible();
    await expect(error).toHaveCount(0);
  } finally {
    releaseSave.resolve();
    releaseRead.resolve();
    await peer.close();
  }
});

test("a timed-out settings read releases the editor after a confirmed Save", async ({ dashboard, daemon }) => {
  await togglePreview(dashboard, daemon.baseURL, true);
  const markdown = await openEditor(dashboard, daemon.baseURL);
  const url = `${daemon.baseURL}${route}`;
  const saved = "## Keep the confirmed copy after a read timeout";
  const release = Promise.withResolvers<void>();
  await dashboard.route(url, async request => {
    if (request.request().method() === "PUT") {
      await request.continue();
      return;
    }
    await release.promise;
    await request.abort().catch(() => {});
  });
  try {
    await markdown.fill(saved);
    await dashboard.getByRole("button", { name: "Save", exact: true }).click();
    await expect(dashboard.getByRole("alert").filter({ hasText: "Loading the active instructions timed out." })).toBeVisible();
    await expect(markdown).toBeEditable();
    await expect(markdown).toHaveValue(saved);
    await expect(dashboard.getByText(/^Personal copy · Revision [a-f\d]{12}$/)).toBeVisible();
    await expect(dashboard.getByRole("button", { name: "Choose SKILL.md" })).toBeEnabled();
    const persisted = await dashboard.request.get(url);
    await expect(persisted).toBeOK();
    expect(await persisted.json()).toMatchObject({ active: { source: "personal", markdown: saved } });
  } finally {
    release.resolve();
    await dashboard.unroute(url);
  }
  await dashboard.getByRole("button", { name: "Retry loading instructions" }).click();
  await expect(dashboard.getByRole("alert")).toHaveCount(0);
  await expect(dashboard.getByRole("button", { name: "Restore shipped default" })).toBeEnabled();
});

test("a timed-out Save retains the draft and checks whether the write committed", async ({ dashboard, daemon }) => {
  await togglePreview(dashboard, daemon.baseURL, true);
  const markdown = await openEditor(dashboard, daemon.baseURL);
  const url = `${daemon.baseURL}${route}`;
  const pending = "## Preserve this draft after a save timeout";
  const committed = Promise.withResolvers<APIResponse>();
  const release = Promise.withResolvers<void>();
  await dashboard.route(url, async request => {
    if (request.request().method() !== "PUT") { await request.continue(); return; }
    const response = await request.fetch();
    committed.resolve(response);
    await release.promise;
    await request.abort().catch(() => {});
  });
  try {
    await markdown.fill(pending);
    const save = dashboard.getByRole("button", { name: "Save", exact: true });
    await save.click();
    const response = await committed.promise;
    await expect(response).toBeOK();
    const { active } = await response.json();
    await expect(dashboard.getByRole("alert").filter({ hasText: "Saving the instructions timed out." })).toBeVisible();
    await expect(markdown).toBeEditable();
    await expect(markdown).toHaveValue(pending);
    await expect(dashboard.getByRole("status").filter({
      hasText: `Personal copy · Revision ${active.digest.slice(0, 12)} · Unsaved changes`,
    })).toBeVisible();
    await expect(dashboard.getByText("Skills settings changed. Review the active revision.")).toBeVisible();
    await expect(save).toBeDisabled();
    await expect(dashboard.getByRole("button", { name: "Cancel", exact: true })).toBeEnabled();
  } finally {
    release.resolve();
    await dashboard.unroute(url);
  }
});

test("a late successful settings read preserves the newer revision and pending draft", async ({ dashboard, daemon }) => {
  await togglePreview(dashboard, daemon.baseURL, true);
  const markdown = await openEditor(dashboard, daemon.baseURL);
  const url = `${daemon.baseURL}${route}`;
  const pending = "## Pending migration details";
  await markdown.fill(pending);

  const initial = await dashboard.request.get(url);
  await expect(initial).toBeOK();
  const { revision } = await initial.json();
  const error = "Fixture read failed. Try again.";
  await dashboard.route(url, request => request.fulfill({ status: 503, json: { error } }), { times: 1 });
  const earlier = await dashboard.request.put(url, { data: { expectedRevision: revision, markdown: "## Earlier saved copy" } });
  await expect(earlier).toBeOK();
  const { revision: earlierRevision } = await earlier.json();
  await expect(dashboard.getByRole("alert").filter({ hasText: error })).toBeVisible();

  const captured = Promise.withResolvers<APIResponse>();
  const release = Promise.withResolvers<void>();
  // Retry has no effect-owned abort signal. A live settings event can start a
  // newer read while this successful response is still on its way back.
  await dashboard.route(url, async request => {
    const response = await request.fetch();
    captured.resolve(response);
    await release.promise;
    await request.fulfill({ response });
  }, { times: 1 });

  try {
    await dashboard.getByRole("button", { name: "Retry loading instructions" }).click();
    const retrying = dashboard.getByText("Retrying instruction load…", { exact: true });
    await expect(retrying).toBeVisible();
    const held = await captured.promise;
    await expect(held).toBeOK();
    expect(await held.json()).toMatchObject({ revision: earlierRevision, active: { markdown: "## Earlier saved copy" } });

    const newer = await dashboard.request.put(url, { data: { expectedRevision: earlierRevision, markdown: "## Newer saved copy" } });
    await expect(newer).toBeOK();
    const { active } = await newer.json();
    const status = dashboard.getByText(`Personal copy · Revision ${active.digest.slice(0, 12)} · Unsaved changes`, { exact: true });
    await expect(status).toBeVisible();
    await dashboard.getByText("Skills settings changed. Review the active revision.", { exact: true }).click();
    const reviewedMarkdown = dashboard.getByRole("heading", { name: "Newer saved copy" });
    await expect(reviewedMarkdown).toBeVisible();
    await expect(retrying).toBeVisible();

    release.resolve();
    await expect(retrying).toHaveCount(0);
    expect(await status.isVisible()).toBe(true);
    expect(await reviewedMarkdown.isVisible()).toBe(true);
    expect(await markdown.inputValue()).toBe(pending);
  } finally {
    release.resolve();
  }
});

test("preserves pending edits through a stale Save, a failed refresh, Retry and live updates", async ({ dashboard, daemon }) => {
  await dashboard.addInitScript(() => {
    const NativeEventSource = window.EventSource;
    window.EventSource = class extends NativeEventSource {
      constructor(url: string | URL, options?: EventSourceInit) {
        super(url, options);
        this.addEventListener("message", event => {
          const state = window as SkillsStreamWindow;
          if (!state.skipNextSkillsRefresh) return;
          const { type, domain } = JSON.parse(event.data);
          if (type === "settings_config_changed" && domain === "skills") {
            state.skipNextSkillsRefresh = false;
            event.stopImmediatePropagation();
          }
        });
      }
    };
  });
  await dashboard.reload();
  await togglePreview(dashboard, daemon.baseURL, true);
  const markdown = await openEditor(dashboard, daemon.baseURL);
  const save = dashboard.getByRole("button", { name: "Save", exact: true });
  const restore = dashboard.getByRole("button", { name: "Restore shipped default" });
  await markdown.fill("## Previously saved personal copy");
  await save.click();
  const personal = dashboard.getByText(/^Personal copy · Revision [a-f\d]{12}$/);
  await expect(personal).toBeVisible();
  const savedStatus = await personal.innerText();

  const chooseFile = dashboard.getByLabel("SKILL.md to import");
  const pending = "## My pending edits\n\nKeep this migration note.";
  await markdown.fill(pending);
  for (const [buffer, error] of [
    [Buffer.from([0xc3, 0x28]), /not valid UTF-8/],
    [Buffer.from("   \n"), /Enter a Markdown instruction body/],
    [Buffer.from("---\ncontext: fork\n---\nBody"), /Execution directives and companion imports are unsupported/],
    [Buffer.from("---\nname: [\n---\nBody"), /line 1/],
  ] as const) {
    await chooseFile.setInputFiles({ name: "SKILL.md", mimeType: "text/markdown", buffer });
    await expect(dashboard.getByRole("alert").filter({ hasText: error })).toBeVisible();
    await expect(markdown).toHaveValue(pending);
  }
  const second = await dashboard.context().newPage();
  try {
    const otherMarkdown = await openEditor(second, daemon.baseURL);
    // Hold the first Save until the peer writes. Skip that one live event so
    // the editor must recover the newer revision through its own refresh.
    let sendStaleWrite!: () => void;
    const gate = new Promise<void>(resolve => { sendStaleWrite = resolve; });
    let writeStarted!: () => void;
    const waiting = new Promise<void>(resolve => { writeStarted = resolve; });
    let failRefresh = false;
    const refreshError = "Could not refresh the writing instructions.";
    await dashboard.route(`**${route}`, async request => {
      if (request.request().method() === "PUT") {
        writeStarted();
        await gate;
      }
      if (request.request().method() === "GET" && failRefresh) {
        failRefresh = false;
        await request.fulfill({ status: 503, json: { error: refreshError } });
        return;
      }
      await request.continue();
    });
    await expect(restore).toBeEnabled();
    const refused = dashboard.waitForResponse(response =>
      response.url().endsWith(route) && response.request().method() === "PUT");
    await save.click();
    await waiting;
    try {
      await dashboard.evaluate(() => { (window as SkillsStreamWindow).skipNextSkillsRefresh = true; });
      await otherMarkdown.fill("## Active from the other dashboard");
      await second.getByRole("button", { name: "Save", exact: true }).click();
      await expect(second.getByText(/^Personal copy · Revision [a-f\d]{12}$/)).toBeVisible();
      await expect.poll(() => dashboard.evaluate(() => (window as SkillsStreamWindow).skipNextSkillsRefresh)).toBe(false);
      failRefresh = true;
    } finally {
      sendStaleWrite();
    }
    expect((await refused).status()).toBe(409);
    const readError = dashboard.getByRole("alert").filter({ hasText: refreshError });
    await expect(readError).toBeVisible();
    await expect(markdown).toBeEditable();
    await expect(save).toBeDisabled();
    await expect(restore).toBeDisabled();
    await expect(markdown).toHaveValue(pending);
    await expect(dashboard.getByText(`${savedStatus} · Unsaved changes`, { exact: true })).toBeVisible();
    const review = dashboard.getByText("Skills settings changed. Review the active revision.", { exact: true });
    await expect(review).toHaveCount(0);
    if (process.env.MC_E2E_EVIDENCE === "1") {
      const dir = artifactsDir("pull-request-writing-editor");
      mkdirSync(dir, { recursive: true });
      await dashboard.locator("details").filter({ has: markdown }).screenshot({ path: join(dir, "stale-save-refresh-failed.png") });
    }
    await dashboard.getByRole("button", { name: "Retry loading instructions" }).click();
    await expect(readError).toHaveCount(0);
    await review.click();
    await expect(dashboard.getByRole("heading", { name: "Active from the other dashboard" })).toBeVisible();
    await expect(markdown).toHaveValue(pending);
    await expect(save).toBeDisabled();
    await expect(restore).toBeDisabled();
    if (process.env.MC_E2E_EVIDENCE === "1") {
      const dir = artifactsDir("pull-request-writing-editor");
      mkdirSync(dir, { recursive: true });
      await dashboard.locator("details").filter({ has: markdown }).screenshot({ path: join(dir, "stale-edit.png") });
    }
    await dashboard.getByRole("button", { name: "Keep edits against this revision" }).click();
    await expect(markdown).toHaveValue(pending);
    await expect(save).toBeEnabled();
    await expect(restore).toBeEnabled();
    await save.click();
    await expect(otherMarkdown).toHaveValue(pending);
    await expect(dashboard.getByText(/Unsaved changes/)).toHaveCount(0);
    await dashboard.unroute(`**${route}`);

    // Leave this draft idle while the peer saves, so the settings event must
    // reconcile the active revision before either write button is pressed.
    const idleDraft = "## Unsaved migration details";
    await markdown.fill(idleDraft);
    await expect(save).toBeEnabled();
    await expect(restore).toBeEnabled();
    await otherMarkdown.fill("## New active instructions");
    await second.getByRole("button", { name: "Save", exact: true }).click();
    await expect(second.getByText(/Unsaved changes/)).toHaveCount(0);
    await expect(save).toBeDisabled();
    await expect(restore).toBeDisabled();
    await expect(markdown).toHaveValue(idleDraft);
    await dashboard.getByText("Skills settings changed. Review the active revision.", { exact: true }).click();
    await expect(dashboard.getByRole("heading", { name: "New active instructions" })).toBeVisible();
    if (process.env.MC_E2E_EVIDENCE === "1") {
      const dir = artifactsDir("pull-request-writing-editor");
      mkdirSync(dir, { recursive: true });
      await dashboard.locator("details").filter({ has: markdown }).screenshot({ path: join(dir, "live-conflict.png") });
    }
    await dashboard.getByRole("button", { name: "Keep edits against this revision" }).click();
    await expect(markdown).toHaveValue(idleDraft);
    await expect(save).toBeEnabled();
    await expect(restore).toBeEnabled();
  } finally {
    await second.close();
  }
});
