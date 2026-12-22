import { mkdirSync } from "node:fs";
import type { Locator, Page } from "@playwright/test";
import type { WorkStreamColor, WorkStreamSummary } from "../../src/shared/work-stream.ts";
import { artifactsDir } from "./artifacts.ts";
import { expect } from "./test.ts";

export const WS_EVIDENCE_DIR = artifactsDir("work-streams-phase2");

export async function enableWorkStreams(baseURL: string): Promise<void> {
  const res = await fetch(`${baseURL}/api/feature-flags`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ kind: "flag", id: "work-streams", enabled: true }),
  });
  expect(res.ok, "enable work-streams flag").toBe(true);
}

export async function setSkin(baseURL: string, skin: "orca-dark" | "orca-light"): Promise<void> {
  const res = await fetch(`${baseURL}/api/ui/config`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ skin }),
  });
  expect(res.ok, `set skin ${skin}`).toBe(true);
}

export async function setLayout(baseURL: string, layout: "board" | "console"): Promise<void> {
  const res = await fetch(`${baseURL}/api/ui/config`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ layout }),
  });
  expect(res.ok, `set layout ${layout}`).toBe(true);
}

export async function createWorkStream(
  baseURL: string,
  name: string,
  color: WorkStreamColor = "#e0714a",
): Promise<WorkStreamSummary> {
  const res = await fetch(`${baseURL}/api/work-streams`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ name, color }),
  });
  expect(res.ok, `create work stream ${name}`).toBe(true);
  const body = (await res.json()) as { ok: true; stream: WorkStreamSummary };
  return body.stream;
}

export async function createTask(
  baseURL: string,
  opts: {
    repoRoot: string;
    title: string;
    intent: string;
    kind?: "ship" | "chat";
    workStreamId?: string | null;
    backlog?: boolean;
  },
): Promise<{ id: string }> {
  const res = await fetch(`${baseURL}/api/tasks`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      repoRoot: opts.repoRoot,
      title: opts.title,
      intent: opts.intent,
      kind: opts.kind ?? "ship",
      agent: "claude",
      workflowId: null,
      backlog: opts.backlog ?? true,
      ...(opts.workStreamId !== undefined ? { workStreamId: opts.workStreamId } : {}),
    }),
  });
  expect(res.ok, `create task ${opts.title}`).toBe(true);
  return (await res.json()) as { id: string };
}

export async function shootEvidence(page: Page, name: string): Promise<void> {
  if (!process.env.MC_E2E_EVIDENCE) return;
  mkdirSync(WS_EVIDENCE_DIR, { recursive: true });
  await page.screenshot({ path: `${WS_EVIDENCE_DIR}${name}.png`, animations: "disabled" });
}

export async function shootEvidenceSkins(page: Page, baseName: string): Promise<void> {
  if (!process.env.MC_E2E_EVIDENCE) return;
  mkdirSync(WS_EVIDENCE_DIR, { recursive: true });
  const prev = await page.evaluate(() => ({
    skin: document.documentElement.dataset.skin ?? null,
    scheme: document.documentElement.style.colorScheme ?? "",
  }));
  const captureSkin = async (skin: "orca-dark" | "orca-light", suffix: "dark" | "light") => {
    await page.evaluate(
      ({ nextSkin, nextScheme }) => {
        document.documentElement.dataset.skin = nextSkin;
        document.documentElement.style.colorScheme = nextScheme;
      },
      { nextSkin: skin, nextScheme: suffix },
    );
    await page.evaluate(
      () => new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r()))),
    );
    await page.screenshot({
      path: `${WS_EVIDENCE_DIR}${baseName}-${suffix}.png`,
      animations: "disabled",
    });
  };
  await captureSkin("orca-dark", "dark");
  await captureSkin("orca-light", "light");
  await page.evaluate(({ skin, scheme }) => {
    if (skin === null) delete document.documentElement.dataset.skin;
    else document.documentElement.dataset.skin = skin;
    document.documentElement.style.colorScheme = scheme;
  }, prev);
}

/**
 * Assert two adjacent action buttons inside a status notice do not overlap and keep visible
 * spacing at desktop and compact viewport widths (View 19 & View 20 operator requirement).
 */
export async function expectButtonsClearEachOther(a: Locator, b: Locator): Promise<void> {
  await expect(a).toBeVisible();
  await expect(b).toBeVisible();
  const boxA = await a.boundingBox();
  const boxB = await b.boundingBox();
  expect(boxA).not.toBeNull();
  expect(boxB).not.toBeNull();
  const horizontalOverlap = boxA!.x < boxB!.x + boxB!.width && boxB!.x < boxA!.x + boxA!.width;
  const verticalOverlap = boxA!.y < boxB!.y + boxB!.height && boxB!.y < boxA!.y + boxA!.height;
  expect(horizontalOverlap && verticalOverlap, "notice action buttons must never overlap").toBe(
    false,
  );
  if (verticalOverlap) {
    const gap = Math.max(boxB!.x - (boxA!.x + boxA!.width), boxA!.x - (boxB!.x + boxB!.width));
    expect(gap, "horizontal gap between notice buttons").toBeGreaterThanOrEqual(6);
  } else {
    const gap = Math.max(boxB!.y - (boxA!.y + boxA!.height), boxA!.y - (boxB!.y + boxB!.height));
    expect(gap, "vertical gap between wrapped notice buttons").toBeGreaterThanOrEqual(6);
  }
}
