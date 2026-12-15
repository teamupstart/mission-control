import { join } from "node:path";
import type { Page } from "@playwright/test";
import type { FormExchange } from "../../src/shared/voice-form-targets.ts";
import type { Session } from "../../src/shared/types.ts";
import { expect, test } from "../fixtures/test.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { writeCodexCatalogMode } from "../fixtures/fake-agents.ts";
import { activityListener, formTurns, offered, releaseTurn } from "../fixtures/voice-form.ts";
import { beListener, sayAccepted } from "../fixtures/voice.ts";
import { holdToTalk, setupCards } from "../fixtures/voice-cards.ts";

test.beforeEach(async ({ dashboard: page, daemon }) => {
  await setupCards(page, daemon);
  expect((await page.request.put(daemon.baseURL + "/api/voice/config", { data: { showTranscript: false } })).ok()).toBe(true);
  expect((await page.request.put(daemon.baseURL + "/api/feature-flags", {
    data: { kind: "flag", id: "voice-form-fill", enabled: true },
  })).ok()).toBe(true);
});

test("hidden transcript opens before final, coalesces pauses, honors manual edits and submits only by keyboard", async ({ dashboard: page, daemon }) => {
  const posts: string[] = [];
  page.on("request", request => {
    if (request.method() === "POST" && request.url().endsWith("/api/tasks")) posts.push(request.postDataJSON().intent);
  });
  const ready = offered(page);
  const listener = await activityListener(daemon);
  await ready;
  const dialog = page.getByRole("dialog", { name: "Dispatch an agent" });
  const status = dialog.getByRole("status", { name: "Voice form fill" });
  const description = dialog.getByPlaceholder("What should this agent do?");
  const labels = dialog.getByPlaceholder("e.g. bug, infra");
  await listener.activity("words", "Dispatch");
  await expectContentClearsBorder(dialog);
  await expect(status).toContainText("Submit manually");
  await expect(description).toBeFocused();
  expect(formTurns(daemon)).toHaveLength(0);
  await listener.activity("words", "Dispatch slow login fix");
  await listener.activity("pause");
  await expect.poll(() => formTurns(daemon).length).toBe(1);
  await expect(status).toContainText("Filling draft");
  await listener.activity("start");
  const phrase = "Dispatch slow login fix slow label it auth";
  await listener.activity("words", phrase);
  await listener.activity("pause");
  await expect.poll(() => formTurns(daemon).length).toBe(2);
  await description.fill("Keep this manual edit");
  releaseTurn(daemon);
  await expect(labels).toHaveValue("auth");
  await expect(status).toContainText("fixture-haiku");
  await expect(status).toContainText("Check Kind");
  await expect(description).toHaveValue("Keep this manual edit");
  await expect(dialog.getByPlaceholder("search repos or type a path…")).toHaveValue(daemon.repo);
  await listener.final(phrase);
  const calls = formTurns(daemon);
  expect(calls).toHaveLength(2);
  expect(calls[1].speech.map((entry: { text: string }) => entry.text)).toEqual(["slow login fix", "slow label it auth"]);
  expect(calls[1].form.fields.map((entry: { id: string }) => entry.id))
    .toEqual(["repository", "intent", "kind", "labels", "model", "effort"]);
  for (const width of [1280, 560]) {
    await page.setViewportSize({ width, height: 960 });
    await expect(status).toBeInViewport();
    expect(await status.evaluate(element => element.scrollWidth <= element.clientWidth)).toBe(true);
    if (process.env.MC_E2E_EVIDENCE) await page.screenshot({ path: join(artifactsDir("voice-form"), width + ".png") });
  }
  expect(posts).toEqual([]);
  expect((await (await page.request.get(daemon.baseURL + "/api/voice/heard")).json()).entries).toHaveLength(0);
  await dialog.getByLabel("Kind").selectOption("scout");
  await expect(status).not.toContainText("Check Kind");
  await dialog.locator("select").filter({ hasText: "finish without a Workflow" }).selectOption("__none");
  await description.press("Control+Enter");
  await expect(dialog).toBeHidden();
  expect(posts).toEqual(["Keep this manual edit"]);
});

test("legacy speech stays text inside an editor, resumes the draft outside it and excludes Ensemble", async ({ dashboard: page, daemon }) => {
  const ready = offered(page);
  const listener = await beListener(daemon);
  try {
    await ready;
    const dialog = page.getByRole("dialog", { name: "Dispatch an agent" });
    const task = dialog.getByPlaceholder("What should this agent do?");
    await page.getByRole("button", { name: "Dispatch" }).click();
    await expectContentClearsBorder(dialog);
    await expect(task).toBeFocused();
    await sayAccepted(daemon, "Dispatch keep this");
    await expect(task).toHaveValue("Dispatch keep this");
    expect(formTurns(daemon)).toHaveLength(0);
    await dialog.getByPlaceholder("search repos or type a path…").fill(daemon.repo);
    await page.keyboard.press("Escape");
    await dialog.getByRole("button", { name: "Add another repo" }).click();
    await dialog.getByPlaceholder("repo to attach…").fill(daemon.secondRepo);
    await page.keyboard.press("Escape");
    await dialog.getByRole("button", { name: "Attach repo" }).click();
    await dialog.getByRole("button", { name: /^(Backlog|Task) details/ }).click();
    const title = dialog.getByPlaceholder("summarized from the task if left blank");
    await title.fill("Private manual title");
    const blurred = page.waitForResponse(r => r.url().endsWith("/api/voice/open-cards") && !r.request().postDataJSON().dictationTarget);
    await page.keyboard.press("Escape");
    await blurred;
    await sayAccepted(daemon, "Dispatch kind scout");
    const status = dialog.getByRole("status", { name: "Voice form fill" });
    await expect(status).toContainText("Resumed your draft");
    await expect(status).toContainText("Final speech only");
    await expect(dialog.getByLabel("Kind")).toHaveValue("scout");
    await expect(task).toHaveValue("Dispatch keep this");
    await expect(title).toHaveValue("Private manual title");
    await expect(dialog.getByRole("button", { name: "Detach repo: " + daemon.secondRepo })).toBeVisible();
    const sent = JSON.stringify(formTurns(daemon));
    expect(sent).not.toContain("Private manual title");
    expect(sent).not.toContain(daemon.secondRepo);
    await dialog.getByRole("radio", { name: "Ensemble" }).click();
    await expect(status).toBeHidden();
    await sayAccepted(daemon, "Dispatch change this");
    await expect(dialog.getByRole("radio", { name: "Ensemble" })).toBeChecked();
    expect(formTurns(daemon)).toHaveLength(1);
  } finally { listener.stop(); }
});

test("saying only Dispatch waits for the next phrase through autofocus", async ({ dashboard: page, daemon }) => {
  const ready = offered(page);
  const listener = await beListener(daemon);
  try {
    await ready;
    await sayAccepted(daemon, "Dispatch");
    const dialog = page.getByRole("dialog", { name: "Dispatch an agent" });
    await expectContentClearsBorder(dialog);
    const task = dialog.getByPlaceholder("What should this agent do?");
    const status = dialog.getByRole("status", { name: "Voice form fill" });
    await expect(status).toContainText("Voice fill active");
    await expect(task).toBeFocused();
    await expect(task).toHaveValue("");
    expect(formTurns(daemon)).toHaveLength(0);
    await sayAccepted(daemon, "fix login");
    await expect(task).toHaveValue("fix login");
    await expect(status).toContainText("fixture-haiku");
    expect(formTurns(daemon).map(turn => turn.speech)).toEqual([[{ sequence: 0, status: "new", text: "fix login" }]]);
    if (process.env.MC_E2E_EVIDENCE) await page.screenshot({ path: join(artifactsDir("voice-form"), "dispatch-alone.png") });
  } finally { listener.stop(); }
});

function snapshotHas(body: FormExchange, id: string, value: string) {
  return body.kind === "snapshot" && body.snapshot.fields.some(field => field.id === id && field.value === value);
}

function waitForFormSnapshot(page: Page, id: string, value: string) {
  return page.waitForResponse(response => response.ok() && response.url().endsWith("/api/voice/forms") &&
    snapshotHas(response.request().postDataJSON(), id, value));
}

test.describe("Codex rollout evidence", () => {
  // The fake records the level sent on turn/start. Seed a distinct fallback
  // so a missing effort on the first turn can never satisfy the assertion.
  test.use({ daemonEnv: { MC_E2E_CODEX_EFFORT: "low", MISSION_RUNTIME_META_POLL_MS: "200" } });

  test("spoken Model and Effort follow a corrected capture into the launched task", async ({ dashboard: page, daemon }) => {
    writeCodexCatalogMode(daemon.home, "new-sol");
    const ready = offered(page);
    const refreshed = await page.request.get(daemon.baseURL + "/api/harnesses/models?refresh=1");
    expect(refreshed.ok()).toBe(true);
    await page.reload();
    const listener = await activityListener(daemon);
    await ready;
    await listener.activity("words", "Dispatch fix login using GPT Sol 6.2 at high effort");
    await listener.activity("pause");
    const dialog = page.getByRole("dialog", { name: "Dispatch an agent" });
    await expectContentClearsBorder(dialog);
    const agent = dialog.getByRole("combobox", { name: "Agent" });
    const model = dialog.getByRole("combobox", { name: "Model" });
    const effort = dialog.getByRole("combobox", { name: /Effort for dispatched/ });
    await expect(agent).toHaveValue("codex");
    await expect(model).toHaveValue("gpt-6.2-sol");
    await expect(effort).toHaveValue("high");

    await listener.final("Dispatch fix login using GPT Sol 6.10 at medium effort");
    await expect(model).toHaveValue("gpt-6.10-sol");
    await expect(effort).toHaveValue("medium");
    await expect(dialog.getByPlaceholder("What should this agent do?")).toHaveValue("Fix login");
    await dialog.getByRole("combobox", { name: "After work", exact: true }).selectOption("__none");
    if (process.env.MC_E2E_EVIDENCE) {
      await dialog.screenshot({ path: join(artifactsDir("voice-form-model"), "corrected.png"), animations: "disabled" });
    }

    await test.step("A model-only correction keeps the compatible effort", async () => {
      await listener.nextCapture();
      await listener.final("actually use GPT 5.4");
      await expect(model).toHaveValue("gpt-5.4");
      expect(await agent.inputValue()).toBe("codex");
      expect(await effort.inputValue()).toBe("medium");
      if (process.env.MC_E2E_EVIDENCE) {
        await dialog.screenshot({ path: join(artifactsDir("voice-form-model"), "model-only.png"), animations: "disabled" });
      }
    });

    const launched = page.waitForResponse(response => response.url().endsWith("/api/tasks") &&
      response.request().method() === "POST");
    await listener.nextCapture();
    await listener.final("send it");
    const response = await launched;
    expect(response.ok()).toBe(true);
    const selection = { agent: "codex", model: "gpt-5.4", effort: "medium", intent: "Fix login" };
    expect(response.request().postDataJSON()).toMatchObject(selection);
    const { id } = await response.json();
    await expect(dialog).toBeHidden();
    const stored = await page.request.get(daemon.baseURL + "/api/tasks");
    expect(await stored.json()).toEqual([expect.objectContaining({ id, ...selection })]);
    await expect.poll(async () => {
      const sessions: Session[] = await (await page.request.get(daemon.baseURL + "/api/sessions")).json();
      return sessions.find(session => session.task?.id === id)?.meta;
    }).toEqual(expect.objectContaining({ modelId: selection.model, thinkingLevel: selection.effort }));
  });
});

test("ambiguous names and unsupported selections ask for clarification and keep the draft", async ({ dashboard: page, daemon }) => {
  let taskPosts = 0;
  page.on("request", request => {
    if (request.method() === "POST" && request.url().endsWith("/api/tasks")) taskPosts++;
  });
  const ready = offered(page);
  const listener = await activityListener(daemon);
  await ready;
  await listener.final("Dispatch fix login using GPT 5.6 Sol at high effort");
  const dialog = page.getByRole("dialog", { name: "Dispatch an agent" });
  await expectContentClearsBorder(dialog);
  const status = dialog.getByRole("status", { name: "Voice form fill" });
  const agent = dialog.getByRole("combobox", { name: "Agent" });
  const model = dialog.getByRole("combobox", { name: "Model" });
  const effort = dialog.getByRole("combobox", { name: /Effort for dispatched/ });
  const submission = dialog.getByRole("status", { name: "Dispatch voice submission" });
  await expect(status).toContainText(/Check .*Model/);
  expect(await model.inputValue()).toBe("");
  expect(await effort.inputValue()).toBe("");

  await listener.nextCapture();
  await listener.final("send it");
  await expect(submission).toContainText("Review your draft");
  expect(await (await page.request.get(daemon.baseURL + "/api/tasks")).json()).toEqual([]);

  await listener.nextCapture();
  await listener.final("use GPT 5.6 Sol on Codex at high effort");
  await expect(model).toHaveValue("gpt-5.6-sol");
  await expect(effort).toHaveValue("high");
  await expect(status).not.toContainText("Check");
  await dialog.getByRole("combobox", { name: "After work", exact: true }).selectOption("__none");

  await listener.nextCapture();
  await listener.final("use GPT 5.4 with max effort");
  await expect(status).toContainText("Check Model, Effort");
  expect(await agent.inputValue()).toBe("codex");
  expect(await model.inputValue()).toBe("gpt-5.6-sol");
  expect(await effort.inputValue()).toBe("high");
  async function expectVoiceSendBlocked() {
    await expect(dialog.getByRole("button", { name: "Dispatch now" })).toBeEnabled();
    // Wait for this command's notice even if the earlier ambiguous-model refusal is still visible.
    const refused = page.waitForResponse(async response => {
      if (!response.ok() || !response.url().endsWith("/api/voice/forms") ||
          response.request().postDataJSON()?.kind !== "take") return false;
      const instruction = await response.json();
      return instruction?.kind === "submission" && instruction.status === "unavailable";
    });
    await listener.nextCapture();
    await listener.final("send it");
    await refused;
    await expect(submission).toContainText("Review your draft");
    await expect(dialog).toBeVisible();
    expect(taskPosts).toBe(0);
    expect(await (await page.request.get(daemon.baseURL + "/api/tasks")).json()).toEqual([]);
  }
  await test.step("An unsupported effort blocks standalone send", expectVoiceSendBlocked);
  if (process.env.MC_E2E_EVIDENCE) {
    await dialog.screenshot({ path: join(artifactsDir("voice-form-model"), "unsupported.png"), animations: "disabled" });
  }

  await listener.nextCapture();
  await listener.final("actually use medium effort");
  await expect(effort).toHaveValue("medium");
  await expect(status).toContainText("Check Model.");
  expect(await model.inputValue()).toBe("gpt-5.6-sol");
  await test.step("An effort-only correction leaves the rejected model blocking send", expectVoiceSendBlocked);

  await listener.nextCapture();
  await listener.final("actually use GPT 5.4");
  await expect(model).toHaveValue("gpt-5.4");
  await expect(status).not.toContainText("Check");
  await listener.nextCapture();
  await listener.final("fix login using GPT 7 Sol");
  await expect(status).toContainText("Check Model");
  expect(await model.inputValue()).toBe("gpt-5.4");
  expect(await effort.inputValue()).toBe("medium");
});

test("explicit spoken clear requests restore the default model and effort independently", async ({ dashboard: page, daemon }) => {
  const ready = offered(page);
  const listener = await activityListener(daemon);
  await ready;
  await listener.final("Dispatch use GPT 5.6 Sol on Codex at high effort");
  const dialog = page.getByRole("dialog", { name: "Dispatch an agent" });
  await expectContentClearsBorder(dialog);
  const agent = dialog.getByRole("combobox", { name: "Agent" });
  const model = dialog.getByRole("combobox", { name: "Model" });
  const effort = dialog.getByRole("combobox", { name: /Effort for dispatched/ });
  await expect(model).toHaveValue("gpt-5.6-sol");
  await expect(effort).toHaveValue("high");

  await listener.nextCapture();
  await listener.final("clear the model override");
  await expect(model).toHaveValue("");
  expect(await effort.inputValue()).toBe("high");

  await listener.nextCapture();
  await listener.final("clear the effort override");
  await expect(effort).toHaveValue("");
  expect(await model.inputValue()).toBe("");
  expect(await agent.inputValue()).toBe("codex");
  await expect(dialog.getByRole("status", { name: "Voice form fill" })).not.toContainText("Check");
  if (process.env.MC_E2E_EVIDENCE) {
    await dialog.screenshot({ path: join(artifactsDir("voice-form-model"), "cleared-overrides.png"), animations: "disabled" });
  }
});

for (const edited of ["Model", "Effort"] as const) {
  test(`a manual ${edited} edit wins over a delayed crew reply while Task and Kind fill`, async ({ dashboard: page, daemon }) => {
    const config = await page.request.put(daemon.baseURL + "/api/harnesses/config", {
      data: { kindDefaults: { scout: { agent: "codex", model: null, effort: null } } },
    });
    expect(config.ok()).toBe(true);
    const ready = offered(page);
    const listener = await activityListener(daemon);
    await ready;
    await listener.final("Dispatch");
    const dialog = page.getByRole("dialog", { name: "Dispatch an agent" });
    await expectContentClearsBorder(dialog);
    const agent = dialog.getByRole("combobox", { name: "Agent" });
    const model = dialog.getByRole("combobox", { name: "Model" });
    const effort = dialog.getByRole("combobox", { name: /Effort for dispatched/ });
    await expect(agent).toHaveValue("claude");
    if (edited === "Effort") await model.selectOption("claude-sonnet-5-5");
    await listener.nextCapture();
    await listener.final("use GPT 5.4 at high effort to scout the slow login");
    await expect.poll(() => formTurns(daemon).length).toBe(1);
    if (edited === "Model") await model.selectOption("claude-sonnet-5-5");
    else await effort.selectOption("low");
    releaseTurn(daemon);
    await expect(dialog.getByPlaceholder("What should this agent do?")).toHaveValue("Scout the slow login");
    await expect(dialog.getByRole("combobox", { name: "Kind" })).toHaveValue("scout");
    expect(await agent.inputValue()).toBe("claude");
    expect(await model.inputValue()).toBe("claude-sonnet-5-5");
    expect(await effort.inputValue()).toBe(edited === "Effort" ? "low" : "");
    if (edited === "Model" && process.env.MC_E2E_EVIDENCE) {
      await dialog.screenshot({ path: join(artifactsDir("voice-form-model"), "manual-model.png"), animations: "disabled" });
    }
  });
}

test("retracting a spoken model preview restores the earlier harness and overrides", async ({ dashboard: page, daemon }) => {
  const ready = offered(page);
  const listener = await activityListener(daemon);
  await ready;
  await listener.activity("words", "Dispatch");
  const dialog = page.getByRole("dialog", { name: "Dispatch an agent" });
  await expectContentClearsBorder(dialog);
  const agent = dialog.getByRole("combobox", { name: "Agent" });
  const model = dialog.getByRole("combobox", { name: "Model" });
  const effort = dialog.getByRole("combobox", { name: /Effort for dispatched/ });
  await expect(agent).toHaveValue("claude");
  await model.selectOption("claude-sonnet-5-5");
  await effort.selectOption("low");

  const selected = waitForFormSnapshot(page, "model", "codex: gpt-5.6-sol");
  await listener.activity("words", "Dispatch use GPT 5.6 Sol on Codex at high effort");
  await listener.activity("pause");
  await selected;
  expect(await agent.inputValue()).toBe("codex");
  expect(await effort.inputValue()).toBe("high");

  await listener.final("Dispatch fix logout");
  await expect(dialog.getByPlaceholder("What should this agent do?")).toHaveValue("fix logout");
  expect(await agent.inputValue()).toBe("claude");
  expect(await model.inputValue()).toBe("claude-sonnet-5-5");
  expect(await effort.inputValue()).toBe("low");
});

test("a corrected Dispatch suffix retracts the acknowledged preview and replaces Task while voice stays active", async ({ dashboard: page, daemon }) => {
  const ready = offered(page);
  const listener = await activityListener(daemon);
  await ready;
  const acknowledged = waitForFormSnapshot(page, "intent", "fix logout");
  await listener.activity("words", "Dispatch fix logout");
  await listener.activity("pause");
  const dialog = page.getByRole("dialog", { name: "Dispatch an agent" });
  await expectContentClearsBorder(dialog);
  const task = dialog.getByPlaceholder("What should this agent do?");
  const status = dialog.getByRole("status", { name: "Voice form fill" });
  await expect(task).toHaveValue("fix logout");
  await acknowledged;
  if (process.env.MC_E2E_EVIDENCE) {
    await dialog.screenshot({ path: join(artifactsDir("voice-form-correction"), "preview.png") });
  }
  await listener.final("Dispatch fix login");
  await expect(task).toHaveValue("fix login");
  await expect(status).toContainText("Voice fill active");
  expect(formTurns(daemon).map(turn => turn.speech)).toEqual([
    [{ sequence: 0, status: "new", text: "fix logout" }],
    [{ sequence: 0, status: "corrected", text: "" }, { sequence: 1, status: "new", text: "fix login" }],
  ]);
  if (process.env.MC_E2E_EVIDENCE) {
    await dialog.screenshot({ path: join(artifactsDir("voice-form-correction"), "corrected.png") });
  }
});

test("a replacement suffix rewinds omitted preview fields before the next provider turn", async ({ dashboard: page, daemon }) => {
  const ready = offered(page);
  const listener = await activityListener(daemon);
  await ready;
  const preview = waitForFormSnapshot(page, "labels", "auth");
  await listener.activity("words", "Dispatch label auth");
  await listener.activity("pause");
  const dialog = page.getByRole("dialog", { name: "Dispatch an agent" });
  await expectContentClearsBorder(dialog);
  const labels = dialog.getByPlaceholder("e.g. bug, infra");
  await expect(labels).toHaveValue("auth");
  await preview;
  await listener.final("Dispatch fix login");
  await expect(dialog.getByPlaceholder("What should this agent do?")).toHaveValue("fix login");
  await expect(labels).toHaveValue("");
  await expect(dialog.getByPlaceholder("search repos or type a path…")).toHaveValue("");
  expect(formTurns(daemon)[1].form.fields).toContainEqual(expect.objectContaining({ id: "labels", value: "" }));
});

test("retracting a Kind preview restores After work and agent overrides", async ({ dashboard: page, daemon }) => {
  const saved = await page.request.put(daemon.baseURL + "/api/harnesses/config", {
    data: { kindDefaults: { scout: { agent: "codex", model: null, effort: null } } },
  });
  expect(saved.ok()).toBe(true);
  const ready = offered(page);
  const listener = await activityListener(daemon);
  await ready;
  await listener.activity("words", "Dispatch");
  const dialog = page.getByRole("dialog", { name: "Dispatch an agent" });
  await expectContentClearsBorder(dialog);
  const kind = dialog.getByLabel("Kind");
  const workflow = dialog.getByRole("combobox", { name: "After work", exact: true });
  const effort = dialog.getByLabel(/Effort for dispatched/);
  await kind.selectOption("bugfix");
  await workflow.selectOption("__default");
  await effort.selectOption("high");
  const preview = waitForFormSnapshot(page, "kind", "scout");
  await listener.activity("words", "Dispatch kind scout");
  await listener.activity("pause");
  await expect(kind).toHaveValue("scout");
  await expect(workflow).toHaveValue("__none");
  await expect(effort).toHaveValue("");
  await preview;
  await listener.final("This patch kind scout");
  await expect(kind).toHaveValue("bugfix");
  await expect(workflow).toHaveValue("__default");
  await expect(effort).toHaveValue("high");
});

test("a manual model choice during a Kind preview keeps its agent on rewind", async ({ dashboard: page, daemon }) => {
  const saved = await page.request.put(daemon.baseURL + "/api/harnesses/config", {
    data: { kindDefaults: { scout: { agent: "codex", model: null, effort: null } } },
  });
  expect(saved.ok()).toBe(true);
  const ready = offered(page);
  const listener = await activityListener(daemon);
  await ready;
  await listener.activity("words", "Dispatch");
  const dialog = page.getByRole("dialog", { name: "Dispatch an agent" });
  await expectContentClearsBorder(dialog);
  const agent = dialog.getByRole("combobox", { name: "Agent", exact: true });
  const model = dialog.getByRole("combobox", { name: "Model", exact: true });
  await expect(agent).toHaveValue("claude");
  const preview = waitForFormSnapshot(page, "kind", "scout");
  await listener.activity("words", "Dispatch kind scout");
  await listener.activity("pause");
  await preview;
  await expect(agent).toHaveValue("codex");
  const [chosen] = await model.selectOption({ index: 1 });
  expect(chosen).toBeTruthy();
  await listener.final("Dispatch");
  await expect(dialog.getByLabel("Kind")).toHaveValue("ship");
  await expect(agent).toHaveValue("codex");
  await expect(model).toHaveValue(chosen!);
});

test("voice opening exits an active Guided picker on a mounted Dispatch draft", async ({ dashboard: page, daemon }) => {
  const ready = offered(page);
  const listener = await beListener(daemon);
  try {
    await ready;
    await page.getByRole("button", { name: "Dispatch" }).click();
    const dialog = page.getByRole("dialog", { name: "Dispatch an agent" });
    await expectContentClearsBorder(dialog);
    await dialog.getByRole("switch", { name: "Guided" }).click();
    const repo = dialog.getByPlaceholder("search repos or type a path…");
    await expect(repo).toBeFocused();
    await repo.fill(daemon.repo);
    const released = page.waitForResponse(r => r.ok() && r.url().endsWith("/api/voice/open-cards") &&
      r.request().postDataJSON().formTargets?.includes("dispatch") && !r.request().postDataJSON().dictationTarget);
    await page.keyboard.press("Enter");
    const picker = dialog.getByRole("listbox", { name: "What kind of run is this?" });
    await expect(picker).toBeVisible();
    await released;
    await sayAccepted(daemon, "Dispatch fix login");
    await expect(dialog.getByPlaceholder("What should this agent do?")).toHaveValue("fix login");
    await expect(picker).toBeHidden();
    await expect(repo).toHaveValue(daemon.repo);
  } finally { listener.stop(); }
});

test("an opening corrected to just Dispatch keeps listening for the next phrase", async ({ dashboard: page, daemon }) => {
  const ready = offered(page);
  const listener = await activityListener(daemon);
  await ready;
  await listener.activity("words", "Dispatch label auth");
  await listener.activity("pause");
  const dialog = page.getByRole("dialog", { name: "Dispatch an agent" });
  await expectContentClearsBorder(dialog);
  const task = dialog.getByPlaceholder("What should this agent do?");
  const labels = dialog.getByPlaceholder("e.g. bug, infra");
  const status = dialog.getByRole("status", { name: "Voice form fill" });
  await expect(labels).toHaveValue("auth");
  await task.fill("My manual description");
  await listener.final("Dispatch");
  await expect(labels).toHaveValue("");
  await expect(task).toHaveValue("My manual description");
  await expect(status).toContainText("Voice fill active");
  await expect(status).not.toContainText("Check Kind");
  await expect(task).toBeFocused();
  await listener.nextCapture();
  await listener.activity("words", "kind scout");
  await listener.final("kind scout");
  await expect(dialog.getByLabel("Kind")).toHaveValue("scout");
  await expect(task).toHaveValue("My manual description");
  await expect(status).toContainText("fixture-haiku");
  const turns = formTurns(daemon);
  expect(turns).toHaveLength(2);
  expect(turns[1].speech.map((entry: { text: string }) => entry.text).filter(Boolean)).toEqual(["kind scout"]);
  if (process.env.MC_E2E_EVIDENCE) await page.screenshot({ path: join(artifactsDir("voice-form"), "keyword-follow-up.png") });
});

test("a retracted keyword restores empty Repo and Labels after two acknowledged previews and preserves a manual Task edit", async ({ dashboard: page, daemon }) => {
  const ready = offered(page);
  const listener = await activityListener(daemon);
  await ready;
  await listener.activity("words", "Dispatch label auth");
  const dialog = page.getByRole("dialog", { name: "Dispatch an agent" });
  await expectContentClearsBorder(dialog);
  const task = dialog.getByPlaceholder("What should this agent do?");
  const labels = dialog.getByPlaceholder("e.g. bug, infra");
  const repo = dialog.getByPlaceholder("search repos or type a path…");
  const captureDraft = async (stage: string) => {
    if (!process.env.MC_E2E_EVIDENCE) return;
    await page.setViewportSize({ width: 1280, height: 1100 });
    await repo.evaluate(input => { input.scrollLeft = input.scrollWidth; });
    await dialog.screenshot({ path: join(artifactsDir("voice-form-rollback"), stage + ".png") });
  };
  await expect(repo).toHaveValue("");
  expect(daemon.secondRepo).not.toBe(daemon.repo);
  const first = waitForFormSnapshot(page, "repository", daemon.repo);
  await listener.activity("pause");
  await expect(repo).toHaveValue(daemon.repo);
  await expect(labels).toHaveValue("auth");
  await first;
  await captureDraft("first");

  // Resume the same capture. Rollback must still use the value from before either pause.
  await listener.activity("start");
  await listener.activity("words", "Dispatch label auth switch repository");
  const second = waitForFormSnapshot(page, "repository", daemon.secondRepo);
  await listener.activity("pause");
  await expect(repo).toHaveValue(daemon.secondRepo);
  await expect(labels).toHaveValue("auth");
  await second;
  await task.fill("manual");
  await captureDraft("second");

  await listener.final("This patch label auth switch repository");
  await expect(repo).toHaveValue("");
  await expect(labels).toHaveValue("");
  await expect(task).toHaveValue("manual");
  await expect(dialog.getByRole("status", { name: "Voice form fill" })).toBeHidden();
  expect((await (await page.request.get(daemon.baseURL + "/api/voice/heard")).json()).entries).toHaveLength(0);
  await captureDraft("retracted");
});

test("released push-to-talk fills once and keeps follow-up speech through autofocus", async ({ dashboard: page, daemon }) => {
  const ready = offered(page);
  const listener = await holdToTalk(page, daemon);
  try {
    await ready;
    await listener.hold("Dispatch fix login");
    const dialog = page.getByRole("dialog", { name: "Dispatch an agent" });
    await expectContentClearsBorder(dialog);
    const task = dialog.getByPlaceholder("What should this agent do?");
    await expect(task).toHaveValue("fix login");
    await expect(task).toBeFocused();
    await listener.hold("include expired links");
    await expect(task).toHaveValue("include expired links");
    expect(formTurns(daemon)).toHaveLength(2);
    expect((await (await page.request.get(daemon.baseURL + "/api/voice/heard")).json()).entries).toHaveLength(0);
  } finally { listener.stop(); }
});

/**
 * The next applied form patch. Bounded, and on failure it says what each take answered: once,
 * under heavy load, no patch arrived and the test only hit its overall timeout, which left no
 * way to tell a provider that fell back to manual from a take that never came.
 */
async function nextFormPatch(page: Page) {
  const takes: string[] = [];
  const response = await page.waitForResponse(async response => {
    if (!response.url().endsWith("/api/voice/forms") || response.request().postDataJSON().kind !== "take") return false;
    const kind = (await response.json()).kind as string;
    takes.push(kind);
    return kind === "apply";
  }, { timeout: 45_000 }).catch((error: unknown) => {
    throw new Error(`No form patch was applied. Takes answered: ${JSON.stringify(takes)}`, { cause: error });
  });
  return (await response.json()).patch;
}

test("a voice Kind change to chat succeeds without dependencies", async ({ dashboard: page, daemon }) => {
  const ready = offered(page);
  const listener = await beListener(daemon);
  try {
    await ready;
    await sayAccepted(daemon, "Dispatch");
    const dialog = page.getByRole("dialog", { name: "Dispatch an agent" });
    await expectContentClearsBorder(dialog);
    const kind = dialog.getByLabel("Kind");
    await expect(kind).toHaveValue("ship");
    await expect(dialog.getByRole("button", { name: /Backlog details/ })).toContainText("no dependencies");
    const applied = nextFormPatch(page);
    await sayAccepted(daemon, "kind chat, review the login flow");
    expect(await applied).toEqual({ set: { kind: "chat", intent: "Review the login flow" }, unsure: [] });
    await expect(kind).toHaveValue("chat");
    await expect(dialog.getByPlaceholder("Start the conversation")).toHaveValue("Review the login flow");
    const status = dialog.getByRole("status", { name: "Voice form fill" });
    await expect(status).toContainText("fixture-haiku");
    await expect(status).not.toContainText("Check Kind");
    if (process.env.MC_E2E_EVIDENCE) {
      await page.screenshot({ path: join(artifactsDir("voice-form-compatibility"), "chat-accepted.png") });
    }
  } finally { listener.stop(); }
});

test("a voice Kind change to chat preserves the dependency and still fills Task", async ({ dashboard: page, daemon }) => {
  const title = "Prepare login fixtures";
  const prerequisite = await page.request.post(daemon.baseURL + "/api/tasks", {
    data: { repoRoot: daemon.repo, title, intent: title, kind: "ship", backlog: true, enabled: false, workflowId: null },
  });
  expect(prerequisite.ok()).toBe(true);
  const ready = offered(page);
  const listener = await beListener(daemon);
  try {
    await ready;
    await sayAccepted(daemon, "Dispatch");
    const dialog = page.getByRole("dialog", { name: "Dispatch an agent" });
    await expectContentClearsBorder(dialog);
    const kind = dialog.getByLabel("Kind");
    await expect(kind).toHaveValue("ship");
    await dialog.getByRole("button", { name: /Backlog details/ }).click();
    await dialog.getByRole("combobox", { name: "Add dependency" }).selectOption({ label: title + " (ship)" });
    const dependency = dialog.getByRole("button", { name: "Remove dependency: " + title + " (ship)" });
    await expect(dependency).toBeVisible();
    const applied = nextFormPatch(page);
    await sayAccepted(daemon, "kind chat, review the login flow");
    expect(await applied).toEqual({
      set: { kind: "chat", intent: "Review the login flow" }, unsure: [],
    });
    expect(formTurns(daemon)[0].form.fields).toContainEqual(expect.objectContaining({
      id: "kind", value: "ship", options: expect.arrayContaining([expect.objectContaining({ id: "chat" })]),
    }));
    await expect(dialog.getByRole("status", { name: "Voice form fill" })).toContainText("Check Kind");
    await expect(dialog.getByPlaceholder("What should this agent do?")).toHaveValue("Review the login flow");
    await expect(kind).toHaveValue("ship");
    await expect(dependency).toBeVisible();
    await expect(dialog.getByRole("button", { name: "Schedule after dependencies" })).toBeVisible();
    if (process.env.MC_E2E_EVIDENCE) {
      await page.setViewportSize({ width: 1280, height: 1400 });
      await page.mouse.move(0, 0);
      await dialog.screenshot({ path: join(artifactsDir("voice-form-compatibility"), "kind-warning.png") });
    }
  } finally { listener.stop(); }
});

test("voice fill switches between compatible indexed repositories without a Repo warning", async ({ dashboard: page, daemon }) => {
  const ready = offered(page);
  const listener = await beListener(daemon);
  try {
    await ready;
    await sayAccepted(daemon, "Dispatch");
    const dialog = page.getByRole("dialog", { name: "Dispatch an agent" });
    await expectContentClearsBorder(dialog);
    const repo = dialog.getByPlaceholder("search repos or type a path…");
    const kind = dialog.getByLabel("Kind");
    await repo.fill(daemon.repo);
    await page.keyboard.press("Escape");
    await expect(repo).toHaveValue(daemon.repo);
    await expect(kind).toHaveValue("ship");
    expect(daemon.secondRepo).not.toBe(daemon.repo);
    const captureRepo = async (name: string) => {
      if (!process.env.MC_E2E_EVIDENCE) return;
      // The two long fixture paths differ only at the end.
      await repo.evaluate(input => { input.scrollLeft = input.scrollWidth; });
      await page.screenshot({ path: join(artifactsDir("voice-form-compatibility"), name + ".png") });
    };
    await captureRepo("repo-original");

    const applied = nextFormPatch(page);
    await sayAccepted(daemon, "switch repository and fix login");
    expect(await applied).toEqual({ set: { repository: daemon.secondRepo, intent: "Fix login" }, unsure: [] });
    expect(formTurns(daemon)[0].form.fields).toContainEqual(expect.objectContaining({
      id: "repository", value: daemon.repo,
      options: expect.arrayContaining([expect.objectContaining({ id: daemon.repo }), expect.objectContaining({ id: daemon.secondRepo })]),
    }));
    await expect(repo).toHaveValue(daemon.secondRepo);
    await expect(kind).toHaveValue("ship");
    await expect(dialog.getByPlaceholder("What should this agent do?")).toHaveValue("Fix login");
    const status = dialog.getByRole("status", { name: "Voice form fill" });
    await expect(status).toContainText("fixture-haiku");
    await expect(status).not.toContainText("Check Repo");
    await captureRepo("repo-switched");
  } finally { listener.stop(); }
});

test("voice fill resumes an unindexed repository path and accepts only the Task edit", async ({ dashboard: page, daemon }) => {
  const ready = offered(page);
  const listener = await beListener(daemon);
  try {
    await ready;
    await page.getByRole("button", { name: "Dispatch" }).click();
    const dialog = page.getByRole("dialog", { name: "Dispatch an agent" });
    await expectContentClearsBorder(dialog);
    const custom = "/workspace/my-unindexed-project";
    const repo = dialog.getByPlaceholder("search repos or type a path…");
    await repo.fill(custom);
    await dialog.getByRole("button", { name: "Close", exact: true }).click();
    await expect(dialog).toBeHidden();

    const applied = nextFormPatch(page);
    await sayAccepted(daemon, "Dispatch switch repository and fix login");
    await expectContentClearsBorder(dialog);
    const patch = await applied;
    expect([daemon.repo, daemon.secondRepo]).toContain(patch.set.repository);
    expect(patch).toEqual({ set: { repository: expect.any(String), intent: "Fix login" }, unsure: [] });
    const [turn] = formTurns(daemon);
    expect(turn.form.fields).toContainEqual(expect.objectContaining({
      id: "repository", value: null, options: expect.arrayContaining([expect.objectContaining({ id: patch.set.repository })]),
    }));
    expect(JSON.stringify(turn)).not.toContain(custom);
    const status = dialog.getByRole("status", { name: "Voice form fill" });
    await expect(status).toContainText("Resumed your draft");
    await expect(status).toContainText("Check Repo");
    await expect(repo).toHaveValue(custom);
    await expect(dialog.getByLabel("Kind")).toHaveValue("ship");
    await expect(dialog.getByPlaceholder("What should this agent do?")).toHaveValue("Fix login");
    if (process.env.MC_E2E_EVIDENCE) {
      await page.screenshot({ path: join(artifactsDir("voice-form-compatibility"), "unindexed-repo.png") });
    }
  } finally { listener.stop(); }
});

test("an offered repository incompatible with the retained Kind warns about Repo and still fills Task", async ({ dashboard: page, daemon }) => {
  const ready = offered(page);
  const listener = await beListener(daemon);
  try {
    await ready;
    await page.getByRole("button", { name: "Dispatch" }).click();
    const dialog = page.getByRole("dialog", { name: "Dispatch an agent" });
    await expectContentClearsBorder(dialog);
    const repo = dialog.getByPlaceholder("search repos or type a path…");
    await repo.fill(daemon.repo);
    await page.keyboard.press("Escape");
    const kind = dialog.getByLabel("Kind");
    await expect(kind).toBeEnabled();
    // Pipeline is the only repository-dependent Kind. The shipped picker hides it,
    // so seed a retained selection through the normal change handler, then remount.
    await kind.evaluate((select: HTMLSelectElement) => {
      const option = new Option("pipeline", "pipeline");
      select.add(option);
      select.value = option.value;
      select.dispatchEvent(new Event("change", { bubbles: true }));
      option.remove();
    });
    await expect(kind).toHaveValue("pipeline");
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
    const applied = nextFormPatch(page);
    await sayAccepted(daemon, "Dispatch switch repository and fix login");
    await expectContentClearsBorder(dialog);
    expect(await applied).toEqual({
      set: { repository: daemon.secondRepo, intent: "Fix login" }, unsure: [],
    });
    await expect(dialog.getByPlaceholder("What should this agent do?")).toHaveValue("Fix login");
    const [turn] = formTurns(daemon);
    expect(turn.form.fields).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: "kind", value: "pipeline" }),
      expect.objectContaining({ id: "repository", value: daemon.repo,
        options: expect.arrayContaining([expect.objectContaining({ id: daemon.secondRepo })]) }),
    ]));
    await expect(dialog.getByRole("status", { name: "Voice form fill" })).toContainText("Check Repo");
    await expect(repo).toHaveValue(daemon.repo);
    await expect(kind).toHaveValue("pipeline");
    if (process.env.MC_E2E_EVIDENCE) {
      await page.screenshot({ path: join(artifactsDir("voice-form-compatibility"), "repo-warning.png") });
    }
  } finally { listener.stop(); }
});

test("provider exhaustion returns a manual instruction and keeps the active draft editable", async ({ dashboard: page, daemon }) => {
  const ready = offered(page);
  const listener = await beListener(daemon);
  try {
    await ready;
    const acknowledged = waitForFormSnapshot(page, "intent", "fix login");
    await sayAccepted(daemon, "Dispatch fix login");
    const dialog = page.getByRole("dialog", { name: "Dispatch an agent" });
    await expectContentClearsBorder(dialog);
    const task = dialog.getByPlaceholder("What should this agent do?");
    const status = dialog.getByRole("status", { name: "Voice form fill" });
    await expect(task).toHaveValue("fix login");
    await expect(status).toContainText("Voice fill active");
    const { instance } = (await acknowledged).request().postDataJSON();

    // Fail the fixture provider on the follow-up, leaving the form exchange intact.
    const terminal = page.waitForResponse(async response =>
      response.url().endsWith("/api/voice/forms") && response.request().postDataJSON().kind === "take" &&
      (!response.ok() || (await response.json()).kind !== "read"));
    await sayAccepted(daemon, "provider unavailable");
    const response = await terminal;
    expect(response.status()).toBe(200);
    expect(await response.json()).toMatchObject({ kind: "manual", formId: "dispatch", instance });
    expect(formTurns(daemon)[1].speech.at(-1).text).toBe("provider unavailable");
    await expect(status).toContainText("Finish manually");
    await expect(task).toHaveValue("fix login");
    if (process.env.MC_E2E_EVIDENCE) {
      await page.setViewportSize({ width: 1280, height: 1000 });
      await dialog.screenshot({ path: join(artifactsDir("voice-form-recovery"), "provider-stopped.png") });
    }
    await task.fill("fix login and expired links");
    await expect(task).toHaveValue("fix login and expired links");
    if (process.env.MC_E2E_EVIDENCE) {
      await dialog.screenshot({ path: join(artifactsDir("voice-form-recovery"), "provider-exhaustion.png") });
    }
  } finally { listener.stop(); }
});

for (const code of [409, 503]) {
  test(`HTTP ${code} on a snapshot acknowledgement keeps the applied Task editable for manual completion`, async ({ dashboard: page, daemon }) => {
    const ready = offered(page);
    const listener = await beListener(daemon);
    try {
      await ready;
      // Pass opening and read snapshots through. Only the acknowledgement of the applied edit fails.
      await page.route("**/api/voice/forms", route => {
        const body = route.request().postDataJSON();
        if (!snapshotHas(body, "intent", "fix login")) return route.continue();
        if (code === 503) return route.fulfill({ status: code });
        // Present an unknown reference so the daemon itself rejects the acknowledgement.
        return route.continue({ postData: JSON.stringify({ ...body, reference: crypto.randomUUID() }) });
      });
      const applied = nextFormPatch(page);
      const failed = page.waitForResponse(r => r.url().endsWith("/api/voice/forms") && r.status() === code);
      await sayAccepted(daemon, "Dispatch fix login");
      const dialog = page.getByRole("dialog", { name: "Dispatch an agent" });
      await expectContentClearsBorder(dialog);
      expect(await applied).toMatchObject({ set: { intent: "fix login" } });
      const response = await failed;
      if (code === 409) expect(await response.json()).toEqual({ error: "Expired form request." });
      const request = response.request();
      expect(request.method()).toBe("POST");
      expect(request.postDataJSON().kind).toBe("snapshot");
      const task = dialog.getByPlaceholder("What should this agent do?");
      const status = dialog.getByRole("status", { name: "Voice form fill" });
      await expect(status).toContainText("Voice fill stopped");
      await expect(status).toContainText("Finish manually");
      await expect(task).toHaveValue("fix login");
      if (process.env.MC_E2E_EVIDENCE) {
        await page.setViewportSize({ width: 1280, height: 1000 });
        await dialog.screenshot({ path: join(artifactsDir("voice-form-recovery"), `snapshot-${code}-failed.png`) });
      }
      await task.fill("fix login and expired links");
      await expect(task).toHaveValue("fix login and expired links");
      if (process.env.MC_E2E_EVIDENCE) {
        await dialog.screenshot({ path: join(artifactsDir("voice-form-recovery"), `snapshot-${code}-edited.png`) });
      }
    } finally { listener.stop(); }
  });
}

test("a failed form exchange preserves the active draft for manual completion", async ({ dashboard: page, daemon }) => {
  const ready = offered(page);
  const listener = await beListener(daemon);
  try {
    await ready;
    await sayAccepted(daemon, "Dispatch fix login");
    const dialog = page.getByRole("dialog", { name: "Dispatch an agent" });
    await expectContentClearsBorder(dialog);
    const task = dialog.getByPlaceholder("What should this agent do?");
    const status = dialog.getByRole("status", { name: "Voice form fill" });
    await expect(task).toHaveValue("fix login");
    await expect(status).toContainText("Voice fill active");
    await page.route("**/api/voice/forms", route => route.fulfill({ status: 503 }), { times: 1 });
    const failed = page.waitForResponse(r => r.url().endsWith("/api/voice/forms") && r.status() === 503);
    await sayAccepted(daemon, "kind scout");
    expect((await failed).request().postDataJSON().kind).toBe("take");
    await expect(status).toContainText("Finish manually");
    await expect(task).toHaveValue("fix login");
    await task.fill("fix login and expired links");
    await expect(task).toHaveValue("fix login and expired links");
    await expect(dialog.getByLabel("Kind")).toHaveValue("ship");
    expect(formTurns(daemon)).toHaveLength(1);
    if (process.env.MC_E2E_EVIDENCE) {
      await page.screenshot({ path: join(artifactsDir("voice-form-recovery"), "manual-completion.png") });
    }
  } finally { listener.stop(); }
});

for (const stop of ["mute", "close", "disable Voice", "disable Voice form fill", "switching windows", "Clear", "manual submission"]) {
  const outcome = stop === "Clear" ? "resets the draft" : "keeps the editable draft";
  test(`${stop} retires the pending voice patch and ${outcome}`, async ({ dashboard: page, daemon }) => {
    const ready = offered(page);
    const listener = await beListener(daemon);
    const releasePatch = Promise.withResolvers<void>();
    let peer: Page | undefined;
    try {
      await ready;
      if (stop === "switching windows") {
        // Load the other dashboard before holding the patch. Booting the app under
        // load can outlast the form request and exercise a timeout instead of blur.
        peer = await page.context().newPage();
        await peer.addInitScript(() => { document.hasFocus = () => false; });
        const background = offered(peer);
        await peer.goto(daemon.baseURL + "/#/fleet");
        await background;
        await page.bringToFront();
      }
      await sayAccepted(daemon, "Dispatch slow kind scout");
      const dialog = page.getByRole("dialog", { name: "Dispatch an agent" });
      await expectContentClearsBorder(dialog);
      const status = dialog.getByRole("status", { name: "Voice form fill" });
      await expect(status).toBeVisible();
      await expect.poll(() => formTurns(daemon).length).toBe(1);
      const task = dialog.getByPlaceholder("What should this agent do?");
      const kind = dialog.getByLabel("Kind");
      await expect(kind).toHaveValue("ship");
      await task.fill("kept");
      const repo = dialog.getByPlaceholder("search repos or type a path…");
      const workflow = dialog.locator("select").filter({ hasText: "finish without a Workflow" });
      const posts: unknown[] = [];
      const refusal = "Dispatch refused by the test server.";
      const expectReviewedDraft = async (stage: string) => {
        await expect(repo).toHaveValue(daemon.repo);
        await expect(task).toHaveValue("kept");
        await expect(task).toBeEditable();
        await expect(kind).toHaveValue("ship");
        await expect(workflow).toHaveValue("__none");
        if (process.env.MC_E2E_EVIDENCE) {
          await page.setViewportSize({ width: 1280, height: 1000 });
          await page.mouse.move(0, 0);
          await dialog.screenshot({ path: join(artifactsDir("voice-form-submit"), stage + ".png") });
        }
      };
      if (stop === "manual submission") {
        await repo.fill(daemon.repo);
        await page.keyboard.press("Escape");
        await workflow.selectOption("__none");
        // Refuse creation so the same mounted draft receives the late response.
        await page.route("**/api/tasks", route => {
          if (route.request().method() !== "POST") return route.continue();
          posts.push(route.request().postDataJSON());
          return route.fulfill({ status: 409, json: { error: refusal } });
        });
      }
      // Hold the actual apply response across teardown. The provider has finished,
      // and Kind is untouched, so field versions cannot mask a stale delivery.
      const pending = Promise.withResolvers<void>();
      await page.route("**/api/voice/forms", async route => {
        const response = await route.fetch();
        expect(await response.json()).toMatchObject({ kind: "apply", patch: { set: { kind: "scout" } } });
        pending.resolve();
        await releasePatch.promise;
        await route.fulfill({ response });
      }, { times: 1 });
      releaseTurn(daemon);
      await pending.promise;
      if (stop === "manual submission") {
        await expect(status).toBeVisible();
        await expectReviewedDraft("reviewed");
        await dialog.getByRole("button", { name: "Dispatch now" }).click();
        await expect(dialog.getByText(refusal)).toBeVisible();
        expect(posts).toEqual([expect.objectContaining({
          repoRoot: daemon.repo, intent: "kept", kind: "ship", workflowId: null, backlog: false,
        })]);
      } else if (stop === "Clear") {
        await dialog.getByRole("button", { name: "Clear", exact: true }).click();
        await expect(task).toHaveValue("");
        await expect(kind).toHaveValue("ship");
      } else if (stop === "close") {
        await page.keyboard.press("Escape");
        await expect(dialog).toBeHidden();
        await page.getByRole("button", { name: "Dispatch" }).click();
        await expectContentClearsBorder(dialog);
      } else if (stop === "mute") {
        expect((await page.request.post(daemon.baseURL + "/api/voice/mute", { data: { muted: true } })).ok()).toBe(true);
      } else if (peer) {
        const closed = page.waitForRequest(r => r.url().endsWith("/api/voice/forms") && r.postDataJSON().kind === "close");
        const focused = peer.waitForResponse(r => r.ok() && r.url().endsWith("/api/voice/open-cards") &&
          r.request().postDataJSON().focused);
        await peer.bringToFront();
        await peer.evaluate(() => {
          Reflect.deleteProperty(document, "hasFocus");
          window.dispatchEvent(new Event("focus"));
        });
        await focused;
        // Headless Chromium keeps both pages focused. Mirror the window blur on the original.
        await page.evaluate(() => {
          document.hasFocus = () => false;
          window.dispatchEvent(new Event("blur"));
        });
        await closed;
      } else {
        const id = stop === "disable Voice" ? "voice" : "voice-form-fill";
        expect(await page.evaluate(() => document.hasFocus())).toBe(true);
        expect((await page.request.put(daemon.baseURL + "/api/feature-flags", {
          data: { kind: "flag", id, enabled: false },
        })).ok()).toBe(true);
        expect(await page.evaluate(() => document.hasFocus())).toBe(true);
      }
      await expect(status).toBeHidden();
      const delivered = page.waitForResponse(r => r.url().endsWith("/api/voice/forms") && r.request().postDataJSON().kind === "take");
      releasePatch.resolve();
      const response = await delivered;
      expect(await response.finished()).toBeNull();
      if (peer) {
        await page.bringToFront();
        await page.evaluate(() => {
          Reflect.deleteProperty(document, "hasFocus");
          window.dispatchEvent(new Event("focus"));
        });
        await expect.poll(() => page.evaluate(() => document.hasFocus())).toBe(true);
      }
      await expect(status).toBeHidden();
      if (stop === "manual submission") {
        await expect(dialog.getByText(refusal)).toBeVisible();
        await expectReviewedDraft("refused");
        expect(posts).toHaveLength(1);
      }
      if (stop === "Clear") {
        await expect(task).toHaveValue("");
        await expect(task).toBeEditable();
      } else {
        await expect(task).toHaveValue("kept");
        await task.fill("kept draft");
        await expect(task).toHaveValue("kept draft");
      }
      await expect(kind).toHaveValue("ship");
      if (stop === "Clear" && process.env.MC_E2E_EVIDENCE) {
        await dialog.screenshot({ path: join(artifactsDir("voice-form-correction"), "cleared.png") });
      }
      if (stop === "close" && process.env.MC_E2E_EVIDENCE) {
        await page.screenshot({ path: join(artifactsDir("voice-form-recovery"), "reopened-after-patch.png") });
      }
      if (peer && process.env.MC_E2E_EVIDENCE) {
        await dialog.screenshot({ path: join(artifactsDir("voice-form-focus"), "returned.png") });
      }
    } finally {
      releasePatch.resolve();
      listener.stop();
      await peer?.close();
    }
  });
}
