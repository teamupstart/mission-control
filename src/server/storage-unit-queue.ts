import { run } from "./util/exec.ts";
import { defaultStoragePacing, type StoragePacing } from "./storage-pacing.ts";
import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { priorityDuCommand } from "./storage-du.ts";

export type UnitResult =
  | { kind: "gone" | "failed"; durationMs: number }
  | { kind: "ok" | "partial"; bytes: number; durationMs: number };
export type UnitMeasurer = (root: string, key: string, signal: AbortSignal, priority?: "background" | "normal") => Promise<UnitResult | null>;

const UNIT_TIMEOUT_MS = 5 * 60_000;

async function runUnit(bin: string, args: string[], signal: AbortSignal, timeout: number) {
  const result = await run(bin, args, {signal, timeoutMs: timeout, killSignal: "SIGKILL"});
  return {stdout: result.stdout, partial: result.code !== 0, failed: result.outcomeUnknown || result.overflowed};
}

export function unitMeasurer(
  execute = runUnit, platform = process.platform, launcherPresent?: (path: string) => boolean,
): UnitMeasurer {
  return async (root, key, signal, priority = "background") => {
    const started = Date.now();
    const duration = () => Math.max(0, Date.now() - started);
    let path = root;
    try {
      const device = (await lstat(root)).dev;
      for (const part of key.split("/")) {
        path = join(path, part);
        const stat = await lstat(path);
        if (signal.aborted || !stat.isDirectory() || stat.dev !== device) return null;
      }
      const args = ["-sk", "-x", path];
      const command = priority === "normal" ? {bin: "du", args} : priorityDuCommand(platform, args, launcherPresent);
      const result = await execute(command.bin, command.args, signal, UNIT_TIMEOUT_MS);
      if (signal.aborted) return null;
      if (result.partial) await lstat(path);
      const match = /^(\d+)\t/.exec(result.stdout);
      if (result.failed || !match) return {kind: "failed", durationMs: duration()};
      return {kind: result.partial ? "partial" : "ok", bytes: Number(match[1]) * 1024, durationMs: duration()};
    } catch (error) {
      if (signal.aborted) return null;
      return {kind: (error as NodeJS.ErrnoException).code === "ENOENT" ? "gone" : "failed", durationMs: duration()};
    }
  };
}
export const measureUnit = unitMeasurer();

type Kind = "lifecycle" | "change" | "deadline";
const urgency = {change: 0, lifecycle: 1, deadline: 2};
export class StorageUnitQueue {
  private waiting = new Map<string, Kind>();
  private active?: { key: string; kind: Kind; controller: AbortController };
  private stoppedOnce = new Set<string>();
  private timer?: NodeJS.Timeout;
  private coolUntil = 0;
  private lifecycleAt = 0;
  private resolvedRoot: string;
  constructor(private deps: {
    pacing?: StoragePacing;
    resolveRoot: () => string; now: () => number; measure: UnitMeasurer;
    rootChanged?(): void;
    rank?(key: string, kind: Kind): number;
    result(key: string, result: UnitResult, started: number): void; skipped?(key: string): void; changed(): void;
  }) { this.resolvedRoot = deps.resolveRoot(); }

  get count() { return new Set([...this.waiting.keys(), ...(this.active ? [this.active.key] : [])]).size; }
  get root() { return this.resolvedRoot; }

  refreshRoot(root = this.deps.resolveRoot()) {
    if (root === this.resolvedRoot) return root;
    this.resolvedRoot = root;
    // Waiting keys are relative. Replay an unfinished walk there too, unless
    // removal or deactivation already cancelled it.
    const active = this.active;
    if (active && !active.controller.signal.aborted) {
      if (!this.waiting.has(active.key)) this.waiting.set(active.key, active.kind);
      active.controller.abort();
    }
    this.deps.rootChanged?.();
    return root;
  }

  request(key: string, kind: Kind) {
    const pending = this.waiting.get(key);
    if (pending && urgency[pending] >= urgency[kind]) return;
    const active = this.active;
    if (active?.key === key && !active.controller.signal.aborted && kind !== "lifecycle" && urgency[active.kind] >= urgency[kind]) return;
    if (kind === "deadline" && active?.kind === "change" && !active.controller.signal.aborted && !this.stoppedOnce.has(active.key)) {
      this.stoppedOnce.add(active.key);
      if (!this.waiting.has(active.key)) this.waiting.set(active.key, "change");
      active.controller.abort();
    }
    this.waiting.set(key, kind);
    this.schedule();
    this.deps.changed();
  }

  /** An adopted removal invalidates the observation in flight. A queued replacement still needs sizing. */
  cancelActive(key: string) {
    if (this.active?.key === key) this.active.controller.abort();
  }

  forget(key: string) {
    this.waiting.delete(key);
    this.stoppedOnce.delete(key);
    this.cancelActive(key);
    this.schedule();
  }

  clear() {
    clearTimeout(this.timer);
    this.waiting.clear();
    this.stoppedOnce.clear();
    this.active?.controller.abort();
    this.coolUntil = this.lifecycleAt = 0;
  }

  private nextRequest() {
    return [...this.waiting].sort(([a, x], [b, y]) =>
      urgency[y] - urgency[x] || (this.deps.rank?.(b, y) ?? 0) - (this.deps.rank?.(a, x) ?? 0))[0]!;
  }

  private schedule() {
    clearTimeout(this.timer);
    if (this.active || !this.waiting.size) return;
    const [, kind] = this.nextRequest();
    const due = kind === "change" ? this.coolUntil : kind === "deadline" ? 0 : this.lifecycleAt;
    this.timer = setTimeout(() => void this.walk(...this.nextRequest()), Math.max(0, due - this.deps.now()));
    this.timer.unref();
  }

  private async walk(key: string, kind: Kind) {
    const root = this.refreshRoot();
    this.waiting.delete(key);
    const controller = new AbortController();
    this.active = {key, kind, controller};
    const started = this.deps.now();
    try {
      let result = await this.deps.measure(root, key, controller.signal)
        .catch((): UnitResult => ({kind: "failed", durationMs: Math.max(0, this.deps.now() - started)}));
      if (kind === "deadline" && result?.kind === "failed" && result.durationMs >= UNIT_TIMEOUT_MS && !controller.signal.aborted) {
        const firstDuration = result.durationMs;
        const retryStarted = this.deps.now();
        result = await this.deps.measure(root, key, controller.signal, "normal")
          .catch((): UnitResult => ({kind: "failed", durationMs: Math.max(0, this.deps.now() - retryStarted)}));
        if (result) result = {...result, durationMs: firstDuration + result.durationMs};
      }
      // A symlink can switch while du is running, even without another request.
      if (!controller.signal.aborted && this.refreshRoot() === root) {
        this.stoppedOnce.delete(key);
        if (result) this.deps.result(key, result, started);
        else this.deps.skipped?.(key);
      }
    } finally {
      const end = this.deps.now();
      const rest = (this.deps.pacing ?? defaultStoragePacing).cooldown(end - started);
      this.coolUntil = Math.max(this.coolUntil, end + rest.changeMs);
      this.lifecycleAt = end + rest.lifecycleMs;
      this.active = undefined;
      this.schedule();
      this.deps.changed();
    }
  }
}
