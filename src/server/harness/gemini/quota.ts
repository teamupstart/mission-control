import { tmpdir } from "node:os";
import { z } from "zod";
import { GEMINI_INTEGRATION_FLAG_ID } from "@shared/feature-flag-registry.ts";
import type { AccountRateLimitWindow } from "@shared/types.ts";
import { agentSubprocessEnv, cleanupAgentSubprocessEnv } from "../../agent-subprocess-env.ts";
import { featureEnabled, onFeatureFlagsChanged } from "../../feature-flags/index.ts";
import type { Registry } from "../../registry.ts";
import { AGY_PROBE_TIMEOUT_MS } from "../../setup/agy.ts";
import { run } from "../../util/exec.ts";
import { unref } from "../../util/timers.ts";
import { agyExecutable } from "./sdk-deps.ts";

const envelope = z.object({
  status: z.literal("SUCCESS"),
  command: z.object({ name: z.literal("usage"), data: z.object({ groups: z.array(z.unknown()) }) }),
});
const group = z.object({ name: z.string().trim().min(1).max(100), buckets: z.array(z.unknown()) });
const bucket = z.object({
  id: z.string().min(1).max(100),
  window: z.enum(["weekly", "5h"]),
  remaining_fraction: z.number().min(0).max(1),
  disabled: z.boolean().optional(),
  reset_time: z.iso.datetime({ offset: true }).optional(),
});

/** Read structured buckets only. The CLI's display text rounds the remaining fractions. */
export function agyQuotaWindows(body: unknown): AccountRateLimitWindow[] {
  const parsed = envelope.safeParse(body);
  if (!parsed.success) return [];
  const windows = new Map<string, AccountRateLimitWindow>();
  for (const item of parsed.data.command.data.groups) {
    const entry = group.safeParse(item);
    if (!entry.success) continue;
    for (const raw of entry.data.buckets) {
      const result = bucket.safeParse(raw);
      if (!result.success || result.data.disabled) continue;
      const { id, window, remaining_fraction, reset_time } = result.data;
      const weekly = window === "weekly";
      windows.set(id, {
        id,
        label: `${entry.data.name} · ${weekly ? "weekly" : "5-hr"}`,
        durationMinutes: (weekly ? 7 * 24 : 5) * 60,
        usedPercentage: 100 - remaining_fraction * 100,
        resetsAt: reset_time ? Date.parse(reset_time) / 1000 : null,
      });
    }
  }
  return [...windows.values()];
}

async function probe(signal: AbortSignal): Promise<AccountRateLimitWindow[]> {
  const bin = await agyExecutable();
  if (signal.aborted) return [];
  const env = agentSubprocessEnv();
  try {
    const result = await run(bin, ["usage", "--json"], {
      env, cwd: tmpdir(), signal, timeoutMs: AGY_PROBE_TIMEOUT_MS, maxBuffer: 64 * 1024,
    });
    if (result.code !== 0 || result.overflowed || result.outcomeUnknown) return [];
    return agyQuotaWindows(JSON.parse(result.stdout));
  } finally {
    cleanupAgentSubprocessEnv(env);
  }
}

/** One account read per fleet interval, independent of the number of open conversations. */
export function startAgyQuota(
  registry: Pick<Registry, "applyPassiveRateLimits">,
  interval: number,
  readQuota = probe,
): () => void {
  let active: AbortController | null = null;
  let timer: ReturnType<typeof setTimeout> | undefined;
  function publish(windows: AccountRateLimitWindow[]): void {
    registry.applyPassiveRateLimits({ source: "gemini", updatedAt: Date.now(), windows });
  }
  async function refresh(signal: AbortSignal): Promise<void> {
    // A failed or signed-out probe must not leave the previous account's quota on screen.
    const windows = await readQuota(signal).catch(() => []);
    if (signal.aborted) return;
    publish(windows);
    timer = unref(setTimeout(() => void refresh(signal), interval));
  }
  function stop(): void {
    active?.abort();
    active = null;
    clearTimeout(timer);
  }
  function reconcile(): void {
    const enabled = featureEnabled(GEMINI_INTEGRATION_FLAG_ID);
    if (enabled === !!active) return;
    if (!enabled) {
      stop();
      publish([]);
      return;
    }
    active = new AbortController();
    void refresh(active.signal);
  }
  const unsubscribe = onFeatureFlagsChanged(reconcile);
  reconcile();
  return () => { unsubscribe(); stop(); };
}
