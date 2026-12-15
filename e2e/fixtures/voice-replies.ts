import { mkdirSync } from "node:fs";
import type { Locator, Page } from "@playwright/test";
import { withDaemonDb } from "./daemon-db.ts";
import { fixtureSupervisorEnv } from "../../test/helpers/voice-supervisor.ts";
import type { Session } from "../../src/shared/types.ts";
import type { SpeakerSummary } from "../../src/shared/voice-announcements.ts";
import { artifactsDir } from "./artifacts.ts";
import type { DaemonHandle } from "./daemon.ts";
import { expect, test as base } from "./test.ts";
import { runningAgent } from "./voice-cards.ts";
import { enableVoice, startModelServer, type ModelServer } from "./voice.ts";
import { openVoiceTab } from "./voice-settings.ts";

// Voice replies in the inbox (`voice-inbox-replies`): what the Replies specs share. A daemon whose
// supervised fixture listener speaks through the pinned test models and tags each WAV with the
// voice and line it was asked for, and a running Claude session called Finch whose fake agent
// answers through the spoken adapter probe.

/** The Replies specs' test: a model server for the listener's voices, and a daemon that speaks through it. */
export const test = base.extend<{ models: ModelServer }>({
  // eslint-disable-next-line no-empty-pattern -- Playwright requires a destructured fixture argument.
  models: async ({}, provide) => {
    const models = await startModelServer();
    try { await provide(models); } finally { await models.close(); }
  },
  daemonEnv: async ({ models }, provide) => {
    await provide({ ...fixtureSupervisorEnv, ...models.env,
      MISSION_VOICE_SPEECH_MODEL_MANIFEST: models.env.MISSION_VOICE_MODEL_MANIFEST!,
      NODE_OPTIONS: "--import=" + new URL("./spoken-replies-synth.mjs", import.meta.url).href });
  },
});

const SYNTH_TAG = "\nMC-SYNTH:";

/** Save a screenshot under `e2e/.artifacts/<folder>/` when evidence is asked for. */
export async function capture(folder: string, target: Locator, name: string) {
  if (!process.env.MC_E2E_EVIDENCE) return;
  const dir = artifactsDir(folder);
  mkdirSync(dir, { recursive: true });
  await target.page().mouse.move(0, 0);
  await target.screenshot({ path: dir + name + ".png" });
}

export async function api<T>(daemon: DaemonHandle, path: string, body?: unknown, method?: string): Promise<T> {
  const response = await fetch(daemon.baseURL + path, {
    method: method ?? (body === undefined ? "GET" : "POST"), headers: { "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  if (!response.ok) throw new Error(`${path} answered ${response.status}: ${await response.text()}`);
  return await response.json() as T;
}

/** What the fake listener last played: the voice and line synthesis was asked for. */
export function heard(audio: Uint8Array | null): { voice: string; text: string } | null {
  if (!audio) return null;
  const raw = Buffer.from(audio).toString("latin1");
  const at = raw.lastIndexOf(SYNTH_TAG);
  return at < 0 ? null : JSON.parse(Buffer.from(audio.subarray(at + SYNTH_TAG.length)).toString("utf8"));
}

export async function setFlag(daemon: DaemonHandle, id: string, enabled: boolean) {
  await api(daemon, "/api/feature-flags", { kind: "flag", id, enabled }, "PUT");
}

/** Voice, spoken replies and Replies on. */
export async function enable(daemon: DaemonHandle) {
  await enableVoice(daemon);
  await setFlag(daemon, "voice-spoken-replies", true);
  await setFlag(daemon, "voice-inbox-replies", true);
}

/** Completion acknowledgment on and the voices downloaded, then a running Claude session called Finch and the voice it speaks in. */
export async function prepare(page: Page, daemon: DaemonHandle) {
  await openVoiceTab(page, "Spoken replies", daemon.baseURL);
  const settings = page.getByRole("region", { name: "Spoken replies" });
  const completion = settings.getByRole("checkbox", { name: "Completion acknowledgment", exact: true });
  await completion.check();
  await expect(completion).toBeChecked();
  await settings.getByRole("button", { name: /^Download/ }).click();
  await expect(settings).toContainText("Each session and resident speaks in its own Mission Control voice.", { timeout: 30_000 });
  const session = await runningAgent(page, daemon, "Finch");
  const identity = await api<SpeakerSummary>(daemon, "/api/voice/speakers?session=" + encodeURIComponent(session.id));
  return { settings, session, identity };
}

/**
 * Widen the Replies scope from its default, spoken requests only, to typed requests that got a
 * spoken cue too. A spec that files Replies from `send`, which types its requests, needs it.
 */
export async function fileCuedTypedRequests(daemon: DaemonHandle) {
  await api(daemon, "/api/voice/config", { spokenReplies: { replyScope: "voice-and-cued" } }, "PUT");
}

/** A typed operator request, as the composer sends one. Answers the request id. */
export async function send(daemon: DaemonHandle, session: Session, text: string): Promise<string> {
  const { pendingTurn } = await api<{ pendingTurn: { id: string } }>(daemon,
    "/api/sessions/" + encodeURIComponent(session.id) + "/send", { text, submit: true });
  return pendingTurn.id;
}

export const replyState = (daemon: DaemonHandle, requestId: string) => withDaemonDb(daemon, db =>
  (db.prepare("SELECT state FROM voice_replies WHERE request_id = ?").get(requestId) as { state: string } | undefined)?.state ?? null);

export const confirmed = (daemon: DaemonHandle, requestId: string) => withDaemonDb(daemon, db =>
  (db.prepare("SELECT final_record_id FROM operator_request_deliveries WHERE request_id = ?").get(requestId) as { final_record_id: string | null } | undefined)?.final_record_id ?? null);

export async function openInbox(page: Page): Promise<Locator> {
  await page.goto(page.url().split("#")[0] + "#/fleet");
  const inbox = page.getByRole("dialog", { name: "Attention inbox" });
  const toRead = page.locator("button.pulse-seg", { hasText: "to read" });
  await expect(async () => {
    if (!(await inbox.isVisible())) await toRead.click({ timeout: 3000 });
    await expect(inbox).toBeVisible({ timeout: 3000 });
  }).toPass({ timeout: 45_000 });
  return inbox;
}

export const repliesGroup = (inbox: Locator) => inbox.getByRole("group", { name: "Replies" });
