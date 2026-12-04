import { Worker } from "node:worker_threads";

export type WatchState = "off" | "unavailable" | "live";
export interface ChangeEstimate {
  events: number; growthBytes: number; unbasedBytes: number; unbased: boolean; burst: boolean; unsized: boolean;
}
export interface ChangeReport {
  type: "events"; postedAt: number; units: [string, ChangeEstimate][]; containers: string[];
}
export function watcherModeFor(platform: NodeJS.Platform, env: NodeJS.ProcessEnv) {
  if (env.MISSION_STORAGE_WATCH === "off") return "disabled";
  if (env.MISSION_STORAGE_WATCH === "on" || platform === "darwin") return "start";
  return "unsupported";
}

interface WatchThread extends Pick<Worker, "terminate" | "unref" | "postMessage"> {
  on(event: "message", listener: (msg: ChangeReport | {type: "ready"}) => void): unknown;
  on(event: "error" | "exit", listener: () => void): unknown;
}

function startWorker(root: string): WatchThread {
  return new Worker(new URL("./storage-watch-worker.mjs", import.meta.url), {workerData: {root}, execArgv: []});
}

export class StorageWatch {
  state: WatchState = "off";
  private worker?: WatchThread;
  private retry?: NodeJS.Timeout;
  constructor(
    private transition: (state: WatchState) => void,
    private report: (message: ChangeReport) => void,
    private spawn = startWorker,
  ) {}

  private set(state: WatchState) {
    if (state === this.state) return;
    this.state = state;
    this.transition(state);
  }

  start(root: string) {
    const mode = watcherModeFor(process.platform, process.env);
    if (mode === "disabled") return;
    this.set("unavailable");
    if (mode === "unsupported") return;
    let delay = 5000;
    const restart = () => {
      this.set("unavailable");
      this.retry = setTimeout(launch, delay);
      this.retry.unref();
      delay = Math.min(300_000, delay * 2);
    };
    const launch = () => {
      let worker: WatchThread;
      try { worker = this.spawn(root); }
      catch { restart(); return; }
      this.worker = worker;
      worker.on("message", (msg: ChangeReport | {type: "ready"}) => {
        if (worker !== this.worker) return;
        if (msg.type === "ready") this.set("live");
        else this.report(msg);
      });
      worker.on("error", () => { /* Exit follows an uncaught worker error. */ });
      worker.on("exit", () => {
        if (worker !== this.worker) return;
        this.worker = undefined;
        restart();
      });
      worker.unref();
    };
    launch();
  }

  walked(key: string, startedAt: number, reason: "measured" | "raised") {
    this.worker?.postMessage({type: "walked", key, startedAt, reason});
  }

  stop() {
    clearTimeout(this.retry);
    const worker = this.worker;
    this.worker = undefined;
    if (worker) void worker.terminate();
    this.set("off");
  }
}
