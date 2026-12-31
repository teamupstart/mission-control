import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { Locator, Page } from "@playwright/test";
import { expect, test } from "../fixtures/test.ts";
import type { DaemonHandle } from "../fixtures/daemon.ts";
import { artifactsDir } from "../fixtures/artifacts.ts";
import { expectContentClearsBorder } from "../fixtures/modal-inset.ts";
import { requestInputReview } from "../../src/shared/request-input.ts";
import type { GuidanceSetupReadReply, GuidanceSetupSaveReply } from "../../src/shared/guidance-matching.ts";
import type { Session, Task } from "../../src/shared/types.ts";
import { startGuidanceHttp } from "../../test/fixtures/fake-guidance-mcp.mjs";

/**
 * Guidance matching's setup review, end to end with fakes: a loopback MCP server stands in for the
 * catalog, a fake worker session stands in for the setup agent, and the test plays the agent's part
 * (it asks the cards the skill describes and saves what the answers say). The daemon's routes, the
 * connection to the configured selector, the grouped inbox card, the individual yes, no or defer
 * card and the file on disk are all real. No model tokens, no network beyond loopback.
 */

const json = { "content-type": "application/json" };
const HELD_TURN = "E2E_HOLD_TURN_UNTIL_RELEASED";
const token = (daemon: DaemonHandle) => readFileSync(join(daemon.home, "token"), "utf8").trim();
const DECISIONS = ".agents/guidance-decisions.json";

async function put(daemon: DaemonHandle, path: string, body: unknown): Promise<void> {
  const response = await fetch(`${daemon.baseURL}${path}`, { method: "PUT", headers: json, body: JSON.stringify(body) });
  expect(response.status, await response.clone().text()).toBe(200);
}

async function tool<T>(daemon: DaemonHandle, name: "read" | "save", cwd: string, input: Record<string, unknown>): Promise<T> {
  const response = await fetch(`${daemon.baseURL}/mcp/guidance-setup/${name}`, {
    method: "POST", headers: { ...json, "x-harness-token": token(daemon) },
    body: JSON.stringify({ env: {}, sessionId: null, cwd, repoSlot: "repo-01", ...input }),
  });
  expect(response.status, await response.clone().text()).toBe(200);
  return await response.json() as T;
}

async function ask(daemon: DaemonHandle, cwd: string, body: Record<string, unknown>): Promise<string> {
  const response = await fetch(`${daemon.baseURL}/mcp/reviews`, {
    method: "POST", headers: { ...json, "x-harness-token": token(daemon) }, body: JSON.stringify({ env: {}, cwd, ...body }),
  });
  expect(response.status, await response.clone().text()).toBe(200);
  return ((await response.json()) as { id: string }).id;
}

async function answer(daemon: DaemonHandle, id: string): Promise<Array<{ selected: string[] }>> {
  const response = await fetch(`${daemon.baseURL}/mcp/reviews/${id}/wait`, { headers: { "x-harness-token": token(daemon) } });
  const result = await response.json() as { status: string; selections: Array<{ selected: string[] }> };
  expect(result.status).toBe("answered");
  return result.selections;
}

async function openInbox(page: Page): Promise<Locator> {
  const inbox = page.getByRole("dialog", { name: "Attention inbox" });
  const chip = page.locator("button.pulse-seg", { hasText: "to answer" });
  await expect(async () => {
    if (!(await inbox.isVisible())) await chip.click({ timeout: 3000 });
    await expect(inbox).toBeVisible({ timeout: 3000 });
  }).toPass({ timeout: 45_000 });
  await expectContentClearsBorder(inbox);
  return inbox;
}

test("a configured review reads the catalog over the selector's connection, asks grouped and individual cards, and saves only what was answered", async ({ dashboard: page, daemon }) => {
  test.setTimeout(180_000);
  const catalog = await startGuidanceHttp({ mode: "catalog" });
  try {
    await put(daemon, "/api/feature-flags", { kind: "flag", id: "task-shaping", enabled: true });
    await put(daemon, "/api/feature-flags", { kind: "flag", id: "guidance-matching", enabled: true });
    await put(daemon, "/api/shaping", { kind: "upsert", shaper: {
      id: "catalog-selector", label: "Catalog selector", stage: "select",
      transport: { type: "mcp", tool: "get_guidance", server: { type: "http", url: catalog.url, headers: {} } },
      guidanceMatching: { enabled: true, versionsTool: "list_versions", nodesTool: "list_guidance_nodes" },
    } });
    await put(daemon, "/api/shaping", { kind: "enable", id: "catalog-selector", enabled: true });

    // A worker session whose checkout the setup tools are limited to.
    const created = await fetch(`${daemon.baseURL}/api/tasks`, {
      method: "POST", headers: json, body: JSON.stringify({
        repoRoot: daemon.repo, title: "Set up this repository", intent: `${HELD_TURN} set up`, kind: "ship", agent: "claude", runtime: "sdk", workflowId: null,
      }),
    });
    const task = await created.json() as Task;
    let session: Session | undefined;
    await expect.poll(async () => {
      session = (await (await fetch(`${daemon.baseURL}/api/sessions`)).json() as Session[]).find((entry) => entry.task?.id === task.id);
      return session?.agentSessionId ? session.state : null;
    }, { timeout: 60_000 }).toBe("working");
    const cwd = session!.cwd!;
    // One tracked manifest the evidence can show: a React dependency.
    writeFileSync(join(cwd, "package.json"), JSON.stringify({ name: "fixture-app", dependencies: { react: "^18.0.0" } }));
    execFileSync("git", ["-C", cwd, "add", "-f", "package.json"]);

    // Choices saved in an earlier review of release v1.0.0, two of whose folders the current release no
    // longer has: one saved as no, one saved as yes.
    mkdirSync(join(cwd, ".agents"), { recursive: true });
    const earlier = `${JSON.stringify({
      schema: 2, catalog: "fixture-catalog", reviewed_release: "v1.0.0",
      decisions: { "business-domain/payments": false, "technology/service/legacy-soap": true },
    }, null, 2)}\n`;
    writeFileSync(join(cwd, DECISIONS), earlier);

    // Read: every page of the default release, over the configured connection.
    const read = await tool<GuidanceSetupReadReply>(daemon, "read", cwd, {});
    expect(read.configured && read.available).toBe(true);
    if (!read.configured || !read.available) return;
    expect(read.catalog).toMatchObject({ name: "fixture-catalog", release: "v1.1.0", reviewable: 6, page: 1, pages: 1 });
    expect(read.nodes.map((node) => node.id)).toContain("business-domain/billing");
    expect(read.decisions).toMatchObject({ state: "valid", reviewedRelease: "v1.0.0" });
    expect(read.decisions?.saved).toEqual([
      { id: "business-domain/payments", answer: false, state: "gone", name: "Guidance for payments" },
      { id: "technology/service/legacy-soap", answer: true, state: "gone", name: "Guidance for legacy-soap" },
    ]);
    expect(read.review?.counts.gone).toBe(2);
    const digest = read.decisions!.digest;
    expect(read.evidence?.package?.scope.inventory).toBe("complete");
    // The launch's own selector call (`get_guidance`) is the one dispatch has always made, and sends no catalog or saved choice.
    expect(catalog.calls.map((call) => call.name).filter((name) => name.startsWith("list_"))).toEqual(["list_versions", "list_guidance_nodes", "list_guidance_nodes", "list_guidance_nodes", "list_guidance_nodes"]);
    expect(catalog.calls.filter((call) => call.name === "get_guidance").every((call) => !("decisions" in (call.arguments ?? {})))).toBe(true);

    // The proposals come from each node's criteria tested against the collected evidence, the way the
    // skill describes, and never from a folder's name. This stand-in judge reads only `criteria`: the
    // fixture's folder names point the wrong way on purpose (`legacy-ui` is a React front end, and
    // `react-native` is an Expo app, which the evidence does not show). A criterion that names nothing the
    // evidence can show is unsure, and an unsure node is not proposed.
    const evidence = read.evidence!.package!;
    expect(evidence.coverage).toMatchObject({ unreadableInputs: 0, extractionLimited: false, inspectLimited: false });
    const shown = new Set([...evidence.signals.map((signal) => `${signal.type}:${signal.value}`), ...evidence.structure.components.flatMap((component) => component.indicators.map((indicator) => `indicator:${indicator}`))]);
    const judge = (criteria: string | null): "yes" | "no" | "unsure" => {
      const checks: Array<[RegExp, boolean]> = [
        [/React/, shown.has("dependency:react") || shown.has("framework:react")],
        [/Expo/, shown.has("dependency:expo")],
        [/gRPC|protobuf/, shown.has("api-definition:grpc") || shown.has("api-definition:protobuf")],
        [/written in Go/, shown.has("language:go")],
      ];
      const check = checks.find(([pattern]) => pattern.test(criteria ?? ""));
      if (!check) return "unsure";
      return check[1] ? "yes" : "no";
    };
    const verdicts = Object.fromEntries(read.nodes.map((node) => [node.id, judge(node.criteria)]));
    expect(verdicts).toEqual({
      "business-domain/billing": "unsure",
      "business-domain/cross-cutting/core-engineering": "unsure",
      "technology/frontend/legacy-ui": "yes",
      "technology/frontend/react-native": "no",
      "technology/service/grpc": "no",
      "technology/service/rest/go": "no",
    });
    const supported = read.nodes.filter((node) => verdicts[node.id] === "yes");
    const unsupported = read.nodes.filter((node) => verdicts[node.id] === "no");
    const unsure = read.nodes.filter((node) => verdicts[node.id] === "unsure");
    const evidenceLine = `Evidence: ${evidence.signals.filter((signal) => signal.type === "dependency" || signal.type === "framework").map((signal) => `${signal.type} ${signal.value} (${signal.source})`).join("; ")}. Inventory ${evidence.scope.inventory}, ${evidence.coverage.pathsListed} tracked files.`;
    const shoot = async (target: Locator, name: string) => {
      if (!process.env.MC_E2E_EVIDENCE) return;
      mkdirSync(artifactsDir("guidance-setup-review"), { recursive: true });
      await page.mouse.move(0, 0);
      await target.screenshot({ path: `${artifactsDir("guidance-setup-review")}${name}.png` });
    };

    // A grouped card of proposed yes answers: the user accepts the proposal by ticking it.
    const yesQuestion = "Proposed yes: which of these apply to this repository?";
    const yesCard = await ask(daemon, cwd, requestInputReview({
      question: yesQuestion, context: evidenceLine, multiSelect: true,
      options: supported.map((node) => ({ label: node.id, detail: node.criteria ?? "", recommended: true })),
    }));
    const inbox = await openInbox(page);
    await inbox.getByRole("group", { name: yesQuestion }).getByRole("checkbox", { name: /technology\/frontend\/legacy-ui/ }).check();
    await shoot(inbox, "1-proposed-yes");
    await inbox.getByRole("button", { name: "Submit" }).click();
    await expect(inbox).toBeHidden();
    expect((await answer(daemon, yesCard))[0]!.selected).toEqual(["o0"]);

    // A grouped card of proposed no answers. The user overrides the proposal for one node by leaving it
    // unticked: an unticked proposal is not answered, and never becomes a no.
    const noNodes = unsupported;
    expect(noNodes.length).toBe(3);
    const noQuestion = "Proposed no: the evidence shows nothing for these. Which do you accept?";
    const noCard = await ask(daemon, cwd, requestInputReview({
      question: noQuestion, context: `${evidenceLine} No package for these was found.`, multiSelect: true,
      options: noNodes.map((node) => ({ label: node.id, detail: node.criteria ?? "", recommended: true })),
    }));
    const second = await openInbox(page);
    const kept = noNodes.filter((node) => !node.id.endsWith("/go"));
    for (const node of kept) await second.getByRole("group", { name: noQuestion }).getByRole("checkbox", { name: new RegExp(node.id.replaceAll("/", "\\/")) }).check();
    await shoot(second, "2-proposed-no-with-override");
    await second.getByRole("button", { name: "Submit" }).click();
    await expect(second).toBeHidden();
    const acceptedNo = (await answer(daemon, noCard))[0]!.selected.map((optionId) => noNodes[Number(optionId.slice(1))]!.id).sort();
    expect(acceptedNo).toEqual(kept.map((node) => node.id).sort());

    // An individual card for a node the evidence cannot decide: no proposal is made, and the user answers.
    expect(unsure.map((node) => node.id)).toEqual(["business-domain/billing", "business-domain/cross-cutting/core-engineering"]);
    const single = "Does business-domain/billing apply to this repository? The evidence cannot decide.";
    const individual = await ask(daemon, cwd, requestInputReview({
      question: single, context: `${evidenceLine} The condition is about the business, which no tracked file shows.`,
      options: [{ label: "Yes" }, { label: "No" }, { label: "Defer" }],
    }));
    const third = await openInbox(page);
    await third.getByRole("group", { name: single }).getByRole("radio", { name: "Yes" }).check();
    await shoot(third, "3-unsure-answered-by-user");
    await third.getByRole("button", { name: "Submit" }).click();
    await expect(third).toBeHidden();
    expect((await answer(daemon, individual))[0]!.selected).toEqual(["o0"]);

    // Saved choices whose ID the release no longer has: each is listed with its earlier answer and its
    // display name, and removal is offered one decision at a time. Declining keeps the choice.
    const goneChoices = read.decisions!.saved.filter((entry) => entry.state === "gone");
    const askRemoval = async (entry: (typeof goneChoices)[number]) => {
      const question = `The release no longer has ${entry.id} (${entry.name}). Remove your saved answer, ${entry.answer ? "yes" : "no"}?`;
      const id = await ask(daemon, cwd, requestInputReview({
        question, context: `Folder IDs are paths: a renamed or moved folder is a new node, and its saved answer stays with the old ID until you remove it. Your answer is not moved to any other ID.`,
        options: [{ label: "Keep the saved answer", recommended: true }, { label: "Remove the saved answer" }],
      }));
      return { question, id };
    };
    const keep = await askRemoval(goneChoices[0]!);
    const fifth = await openInbox(page);
    await fifth.getByRole("group", { name: keep.question }).getByRole("radio", { name: /Keep the saved answer/ }).check();
    await shoot(fifth, "5-gone-choice-kept");
    await fifth.getByRole("button", { name: "Submit" }).click();
    await expect(fifth).toBeHidden();
    expect((await answer(daemon, keep.id))[0]!.selected).toEqual(["o0"]);
    const removal = await askRemoval(goneChoices[1]!);
    const sixth = await openInbox(page);
    await sixth.getByRole("group", { name: removal.question }).getByRole("radio", { name: /Remove the saved answer/ }).check();
    await shoot(sixth, "6-gone-choice-removed");
    await sixth.getByRole("button", { name: "Submit" }).click();
    await expect(sixth).toBeHidden();
    expect((await answer(daemon, removal.id))[0]!.selected).toEqual(["o1"]);
    const remove = [goneChoices[1]!.id];

    // The exact changes, confirmed before anything is written.
    const set: Record<string, boolean> = {
      "technology/frontend/legacy-ui": true,
      ...Object.fromEntries(acceptedNo.map((id) => [id, false])),
      "business-domain/billing": true,
    };
    const changes = [
      ...Object.entries(set).sort(([left], [right]) => (left < right ? -1 : 1)).map(([id, yes]) => `- ${id}: ${yes ? "yes" : "no"}`),
      `- remove saved answer: ${remove[0]}`,
    ].join("\n");
    const confirmQuestion = "Save exactly these changes to .agents/guidance-decisions.json?";
    const confirm = await ask(daemon, cwd, requestInputReview({
      question: confirmQuestion, context: `${changes}\n\nNot answered, so not saved: technology/service/rest/go (proposal left unticked) and business-domain/cross-cutting/core-engineering (unsure). Kept: business-domain/payments, saved no, whose ID the release no longer has.\n\nThe choices are recorded and apply from the next launch while both switches are on.`,
      options: [{ label: "Save these changes", recommended: true }, { label: "Cancel, save nothing" }],
    }));
    const fourth = await openInbox(page);
    await fourth.getByRole("group", { name: confirmQuestion }).getByRole("radio", { name: "Save these changes" }).check();
    await shoot(fourth, "4-confirm-exact-changes");
    await fourth.getByRole("button", { name: "Submit" }).click();
    await expect(fourth).toBeHidden();
    expect((await answer(daemon, confirm))[0]!.selected).toEqual(["o0"]);

    const saved = await tool<GuidanceSetupSaveReply>(daemon, "save", cwd, {
      catalog: "fixture-catalog", release: "v1.1.0", expectedDigest: digest, set, remove, description: "A fixture repository.",
    });
    expect(saved).toMatchObject({ saved: true, changed: true, path: DECISIONS });
    const text = readFileSync(join(cwd, DECISIONS), "utf8");
    const file = JSON.parse(text) as { reviewed_release: string; description: string; decisions: Record<string, boolean> };
    // The declined removal is kept as it was; the confirmed one is gone; nothing moved to another ID.
    expect(file.decisions).toEqual({ ...set, "business-domain/payments": false });
    expect(file.decisions).not.toHaveProperty("technology/service/legacy-soap");
    // The unsure core-engineering node, new in v1.1.0, was not answered, so the last reviewed release stays v1.0.0
    // and that node still shows as new next time.
    expect(file.reviewed_release).toBe("v1.0.0");
    expect(file.decisions).not.toHaveProperty("technology/service/rest/go");
    expect(file.decisions).not.toHaveProperty("business-domain/cross-cutting/core-engineering");
    expect(existsSync(join(cwd, ".agents/repo-facts.json"))).toBe(false);
    if (process.env.MC_E2E_EVIDENCE) {
      mkdirSync(artifactsDir("guidance-setup-review"), { recursive: true });
      writeFileSync(`${artifactsDir("guidance-setup-review")}saved-decisions.json`, text);
    }
    const ticked = [...Object.keys(set), "business-domain/payments"].sort();

    // A second read shows the saved choices, and a stale save is refused.
    const again = await tool<GuidanceSetupReadReply>(daemon, "read", cwd, {});
    expect(again.configured && again.available && again.decisions?.saved.map((entry) => entry.id).sort()).toEqual(ticked);
    const stale = await tool<GuidanceSetupSaveReply>(daemon, "save", cwd, {
      catalog: "fixture-catalog", release: "v1.1.0", expectedDigest: "absent", set: { "business-domain/billing": false },
    });
    expect(stale).toMatchObject({ saved: false, kind: "conflict" });
  } finally {
    await catalog.close();
  }
});
