import { PluginFilesError } from "./files.ts";
import { GitReadingStopped, type GitPluginReading } from "./git-source.ts";
import { uiPluginStore, type UiPluginStore } from "./store.ts";

/** How long a plugin from Git goes without being checked. */
export const UI_PLUGIN_CHECK_AGE_MS = 24 * 60 * 60 * 1000;
/** How often the daemon looks for one that is due. A computer that slept catches up within this. */
const LOOK_EVERY_MS = 10 * 60 * 1000;

/**
 * Looking for newer versions of the plugins that came from Git: each once a day while plugins are
 * on, and when the operator asks. A newer version waits for approval. Nothing here can run one.
 */
export class UiPluginUpdates {
  private readonly running = new Map<string, Promise<void>>();
  private stopping: AbortController | null = null;
  private looking = false;

  constructor(private readonly store: UiPluginStore) {}

  /** Start the daily checks. Returns what stops them, along with any check that is under way. */
  start(): () => void {
    const stopping = this.stopping = new AbortController();
    const timer = setInterval(() => void this.look(), LOOK_EVERY_MS);
    timer.unref();
    void this.look();
    return () => {
      clearInterval(timer);
      stopping.abort();
      if (this.stopping === stopping) this.stopping = null;
    };
  }

  /** Check every plugin that is due, one after another. */
  async look(): Promise<void> {
    const stopping = this.stopping;
    if (this.looking || !stopping) return;
    this.looking = true;
    try {
      for (const id of this.store.dueForCheck(UI_PLUGIN_CHECK_AGE_MS)) {
        if (stopping.signal.aborted) return;
        await this.check(id);
      }
    } catch (error) {
      console.warn(`[plugins] could not look for newer versions: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      this.looking = false;
    }
  }

  /** Check one plugin now. Asking twice at once is one check. */
  check(id: string): Promise<void> {
    let check = this.running.get(id);
    if (!check) {
      check = this.run(id).finally(() => this.running.delete(id));
      this.running.set(id, check);
    }
    return check;
  }

  private async run(id: string): Promise<void> {
    const plugin = this.store.toCheck(id);
    if (!plugin) return;
    const stop = this.stopping?.signal;
    let found: GitPluginReading | { problems: string[] };
    try {
      found = await this.store.git.latest(plugin.source, plugin.commits, stop);
    } catch (error) {
      if (error instanceof GitReadingStopped) return;
      if (!(error instanceof PluginFilesError)) {
        console.warn(`[plugins] a check for a newer version failed: ${error instanceof Error ? error.message : String(error)}`);
      }
      found = { problems: error instanceof PluginFilesError ? error.problems : ["Mission Control could not check this plugin."] };
    }
    await this.store.recordCheck(id, plugin.source, found, stop);
  }
}

let shared: UiPluginUpdates | null = null;
/** The daemon's one checker, for its one store. */
export function uiPluginUpdates(): UiPluginUpdates {
  return shared ??= new UiPluginUpdates(uiPluginStore());
}
