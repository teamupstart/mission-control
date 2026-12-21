import { mkdirSync } from "node:fs";
import { join } from "node:path";
import type { Page, Locator } from "@playwright/test";
import type { Session } from "../../src/shared/types.ts";
import type { DaemonHandle } from "./daemon.ts";
import { expect } from "./test.ts";
import { artifactsDir } from "./artifacts.ts";
import { beListener, beVoiceShortcut, enableVoice, listenerDirective, submitDirectHold, voiceToken } from "./voice.ts";

/** Keep the monotonic origin that the dashboard used to calibrate the playback clock. */
export async function pausePlaybackClock(page: Page) {
  await page.clock.install({ time: new Date(await page.evaluate(() => performance.timeOrigin)) });
  await page.clock.pauseAt(new Date());
}

export async function setupCards(page: Page, daemon: DaemonHandle, seconds = 30) {
  await enableVoice(daemon);
  expect((await page.request.put(daemon.baseURL + "/api/voice/config", { data: { muted: false, cancelWindow: { enabled: true, seconds } } })).ok()).toBe(true);
  expect((await page.request.put(daemon.baseURL + "/api/voice/confirmation", { data: { confirmation: "toast" } })).ok()).toBe(true);
}

/** Push-to-talk with the address window on, a fixture listener and its shortcut armed for direct holds. */
export async function holdToTalk(page: Page, daemon: DaemonHandle) {
  await setupCards(page, daemon);
  expect((await page.request.put(daemon.baseURL + "/api/feature-flags", { data: {
    kind: "flag", id: "voice-prefix-recovery", enabled: true,
  } })).ok()).toBe(true);
  expect((await page.request.put(daemon.baseURL + "/api/voice/config", { data: { listeningMode: "push-to-talk" } })).ok()).toBe(true);
  const listener = await beListener(daemon, { backend: "fluidaudio", version: "4.3" });
  const { state } = await (await page.request.get(daemon.baseURL + "/api/voice/mute")).json();
  const shortcut = await beVoiceShortcut(daemon, state);
  const hold = async (text: string) => {
    const { localHold } = await listenerDirective(daemon);
    expect(localHold).toBeDefined();
    await submitDirectHold(daemon, localHold!.grant, text);
  };
  return { hold, stop: () => { shortcut.stop(); listener.stop(); } };
}

export async function allowStreamDisconnect(page: Page) {
  await page.addInitScript(() => {
    window.EventSource = class extends EventSource {
      constructor(url: string | URL, init?: EventSourceInit) {
        super(url, init);
        window.addEventListener("disconnect-fixture-stream", () => {
          if (this.readyState !== EventSource.OPEN) return;
          this.close();
          document.documentElement.dataset.fixtureStreamClosed = "true";
        }, { once: true });
      }
    };
  });
}

export async function runningAgent(page: Page, daemon: DaemonHandle, callSign: string, repoRoot = daemon.repo) {
  const created = await page.request.post(daemon.baseURL + "/api/tasks", { data: {
    repoRoot, intent: "Inspect the build", title: callSign ? callSign + " on builds" : "Inspect the build", ...(callSign && { callSign }),
    kind: "ship", agent: "claude", runtime: "sdk", workflowId: null,
  } });
  expect(created.ok(), await created.text()).toBe(true);
  const task = await created.json();
  let session!: Session;
  await expect.poll(async () => {
    const sessions: Session[] = await (await page.request.get(daemon.baseURL + "/api/sessions")).json();
    session = sessions.find(s => s.task?.id === task.id)!;
    return session?.agentSessionId && session.state;
  }, { timeout: 60_000 }).toBe("idle");
  if (!callSign) {
    // With voice on a task launched without a call sign is given one; take it off again so the
    // agent stays one with no spoken name.
    const cleared = await page.request.post(`${daemon.baseURL}/api/tasks/${task.id}/update`, { data: { callSign: null } });
    expect(cleared.ok(), await cleared.text()).toBe(true);
    await expect.poll(async () => {
      const sessions: Session[] = await (await page.request.get(daemon.baseURL + "/api/sessions")).json();
      session = sessions.find(s => s.task?.id === task.id)!;
      return session?.task?.callSign ?? null;
    }).toBeNull();
  }
  return session;
}

export async function postCachePlan(daemon: DaemonHandle, session: Session): Promise<string> {
  const response = await fetch(daemon.baseURL + "/mcp/reviews", { method: "POST",
    headers: { "content-type": "application/json", "x-harness-token": voiceToken(daemon) },
    body: JSON.stringify({ kind: "plan-decisions", env: {}, cwd: session.cwd, title: "Cache layer plan", body: "Choose the cache settings.",
      decisions: [["Where does the cache live?", "SQLite", "Postgres"], ["How are entries invalidated?", "TTL only", "Write-through"],
        ["Ship it behind a preview flag?", "Yes", "No"]].map(([question, a, b], i) => ({
        id: "d" + i, question, options: [{ id: "a", label: a }, { id: "b", label: b }],
      })) }),
  });
  expect(response.ok, await response.clone().text()).toBe(true);
  return (await response.json()).id;
}

export async function captureCard(target: Page | Locator, name: string) {
  if (!process.env.MC_E2E_EVIDENCE) return;
  const dir = artifactsDir("voice-confirmation");
  mkdirSync(dir, { recursive: true });
  await target.screenshot({ path: join(dir, name + ".png") });
}

export async function readTranscriptWithKeyboard(transcript: Locator, adjacentControl: Locator, direction: "Tab" | "Shift+Tab") {
  await expect(transcript).toHaveAttribute("tabindex", "0");
  await adjacentControl.focus();
  await adjacentControl.press(direction);
  await expect(transcript).toBeFocused();
  await transcript.press("Home");
  await expect.poll(() => transcript.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeGreaterThan(2);
  await transcript.press("End");
  await expect.poll(() => transcript.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeLessThan(2);
}

/** Compare the rendered box to the corresponding approved design at normal browser zoom. */
export async function expectCardGeometry(card: Locator, design: "confirmation-card" | "routing-exceptions", selector: string) {
  const reference = await card.page().context().newPage();
  try {
    await reference.goto(new URL(`../../docs/plans/voice-addressing-for-agents/mockup-${design}.html`, import.meta.url).href);
    const properties = ["width", "padding", "row-gap", "border-radius", "border-left-width", "box-sizing"];
    const expected = await reference.locator(selector).first().evaluate((element, properties) =>
      properties.map(property => getComputedStyle(element).getPropertyValue(property)), properties);
    const isVoiceCard = await card.evaluate(element => element.classList.contains("voice-card"));
    for (const [index, property] of properties.entries()) {
      // Orca Phase 3 unified floating .voice-card corners to var(--radius-lg) (10px),
      // replacing the pre-Orca 12px card radius while keeping inner sub-boxes unchanged.
      const want = isVoiceCard && property === "border-radius" ? "10px" : expected[index]!;
      await expect(card).toHaveCSS(property, want);
    }
  } finally {
    await reference.close();
    await card.page().bringToFront();
  }
}
