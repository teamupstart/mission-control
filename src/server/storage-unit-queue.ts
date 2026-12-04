import { execFile } from "node:child_process";
import { lstat } from "node:fs/promises";
import { join } from "node:path";
import { executableLocator } from "./executables/locator.ts";
import { priorityDuCommand } from "./storage-du.ts";

export function storagePaceDivisor() {
  const value = Number(process.env.MISSION_STORAGE_PACE_DIVISOR);
  return Number.isSafeInteger(value) && value > 0 ? value : 1;
}

export type UnitResult =
  | { kind: "gone" | "failed"; durationMs: number }
  | { kind: "ok" | "partial"; bytes: number; durationMs: number };
export type UnitMeasurer = (root: string, key: string, signal: AbortSignal, priority?: "background" | "normal") => Promise<UnitResult | null>;

const UNIT_TIMEOUT_MS = 5 * 60_000;

async function runUnit(bin: string, args: string[], signal: AbortSignal, timeout: number) {
  const executable = await executableLocator.resolveCommand(bin);
  if (!executable || signal.aborted) return {stdout: "", partial: false, failed: true};
  return new Promise<{ stdout: string; partial: boolean; failed: boolean }>(resolve => {
    execFile(executable.path, args, {env: executable.env, signal, timeout, killSignal: "SIGKILL"}, (error, stdout) => {
      resolve({stdout, partial: Boolean(error), failed: !!error && (error.killed || typeof error.code !== "number")});
    });
  });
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

type Kind = "lifecycle" | "change";
export class StorageUnitQueue {
  private waiting = new Map<string, Kind>();
  private active?: { key: string; kind: Kind; controller: AbortController };
  private timer?: NodeJS.Timeout;
  private coolUntil = 0;
  private lifecycleAt = 0;
  private resolvedRoot: string;
  constructor(private deps: {
    resolveRoot: () => string; now: () => number; measure: UnitMeasurer;
    result(key: string, result: UnitResult): void; skipped?(key: string): void; changed(): void;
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
    return root;
  }

  request(key: string, kind: Kind) {
    if (kind === "change" && (this.waiting.has(key) || this.active?.key === key)) return;
    this.waiting.set(key, kind);
    this.schedule();
    this.deps.changed();
  }

  forget(key: string) {
    this.waiting.delete(key);
    if (this.active?.key === key) this.active.controller.abort();
    this.schedule();
  }

  clear() {
    clearTimeout(this.timer);
    this.waiting.clear();
    this.active?.controller.abort();
    this.coolUntil = this.lifecycleAt = 0;
  }

  private schedule() {
    clearTimeout(this.timer);
    if (this.active || !this.waiting.size) return;
    const [key, kind] = [...this.waiting].find(([, k]) => k === "lifecycle") ?? this.waiting.entries().next().value!;
    const due = kind === "change" ? this.coolUntil : this.lifecycleAt;
    this.timer = setTimeout(() => void this.walk(key, kind), Math.max(0, due - this.deps.now()));
    this.timer.unref();
  }

  private async walk(key: string, kind: Kind) {
    const root = this.refreshRoot();
    this.waiting.delete(key);
    const controller = new AbortController();
    this.active = {key, kind, controller};
    const started = this.deps.now();
    try {
      const result = await this.deps.measure(root, key, controller.signal)
        .catch((): UnitResult => ({kind: "failed", durationMs: Math.max(0, this.deps.now() - started)}));
      // A symlink can switch while du is running, even without another request.
      if (!controller.signal.aborted && this.refreshRoot() === root) {
        if (result) this.deps.result(key, result);
        else this.deps.skipped?.(key);
      }
    } finally {
      const end = this.deps.now();
      const rest = Math.max(1000, 9 * (end - started));
      this.coolUntil = Math.max(this.coolUntil, end + rest / storagePaceDivisor());
      this.lifecycleAt = end + Math.min(rest, 10_000) / storagePaceDivisor();
      this.active = undefined;
      this.schedule();
      this.deps.changed();
    }
  }
}
