import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import type { DaemonHandle } from "./daemon.ts";
import { expect } from "./test.ts";

const execute = promisify(execFile);

/**
 * The production Swift listener loop, fed a playlist at microphone callback pace into this daemon.
 * Returns the Unix time the feed started, which the playlist's window offsets count from. Needs the
 * macOS speech models (`MISSION_LONG_VOICE_MODELS`); the specs that call it skip without them.
 */
export async function nativeListener(daemon: DaemonHandle, models: string, wav: string): Promise<number> {
  return (await nativeListenerRun(daemon, models, wav)).fedAt;
}

/** The same run, with how many phrases the listener itself cut the audio into and transcribed. */
export async function nativeListenerRun(daemon: DaemonHandle, models: string, wav: string): Promise<{ fedAt: number; phrases: number }> {
  const { stdout, stderr } = await execute("swift", ["test", "-c", "release", "--package-path", "native/voice-listener",
    "--filter", "ContinuousSpeechTests.testContinuousDesktopCapture"], {
    env: { ...process.env, MISSION_LONG_VOICE_NATURAL: "1", MISSION_LONG_VOICE_HELD: "0", MISSION_LONG_VOICE_WAV: wav,
      MISSION_VOICE_MODEL_DIR: models, MISSION_VOICE_LISTENER_INSTANCE: "desktop-cpu", MISSION_VOICE_DAEMON_URL: daemon.baseURL,
      MISSION_VOICE_TOKEN_FILE: join(daemon.home, "token") }, timeout: 1_200_000, maxBuffer: 16 * 1024 * 1024,
  });
  const fedAt = Number(stdout.match(/feed started at Unix ms (\d+)/u)?.[1]);
  expect(fedAt, stdout).toBeGreaterThan(0);
  return { fedAt, phrases: `${stdout}\n${stderr}`.match(/event=phrase-decoded/gu)?.length ?? 0 };
}
