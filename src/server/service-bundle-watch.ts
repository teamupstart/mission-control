import { existsSync } from "node:fs";

/**
 * A background-service job ends itself when the app it runs from is gone.
 *
 * The LaunchAgents' `KeepAlive` follows the app binary (`PathState`), which only stops launchd starting a job
 * again after it exits. A daemon or Foreman that is already running when the app is moved to the Trash would
 * keep working unattended from a deleted bundle. Each checks for its binary and exits through the same
 * `SIGTERM` path launchd itself uses, so shutdown is the normal graceful one.
 */
export function watchServiceBundle(options: {
  env?: Readonly<Record<string, string | undefined>>;
  exists?: (path: string) => boolean;
  stop?: () => void;
  intervalMs?: number;
} = {}): (() => void) | null {
  const env = options.env ?? process.env;
  const executable = env.MISSION_APP_EXECUTABLE;
  if (!env.MISSION_BACKGROUND_SERVICE || !executable) return null;
  const exists = options.exists ?? existsSync;
  const stop = options.stop ?? (() => { process.kill(process.pid, "SIGTERM"); });
  const timer = setInterval(() => {
    if (exists(executable)) return;
    clearInterval(timer);
    stop();
  }, options.intervalMs ?? 15_000);
  timer.unref?.();
  return () => clearInterval(timer);
}

watchServiceBundle();
