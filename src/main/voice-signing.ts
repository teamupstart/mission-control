import { safeStorage } from "electron";
import { createPrivateKey, generateKeyPairSync, type KeyObject } from "node:crypto";
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { createVoiceSupervisor, readSigningKey } from "../server/voice/supervisor-auth.ts";
import { readVoiceRecord, writeVoiceRecord } from "../server/voice/recovery-files.ts";
import { stateDir } from "../shared/harness-runtime.mjs";
import { logMain } from "./main-log.ts";

let opened: Promise<KeyObject | undefined> | undefined;

/**
 * The app's one private key. Voice signs its reports with it and plugin approval its tickets,
 * whichever needs it first. A key that could not be opened is tried again next time, except an
 * inherited descriptor, which can be read only once.
 */
export function shellKey(): Promise<KeyObject | undefined> {
  return opened ??= openShellKey().then((key) => {
    if (!key && process.env.MISSION_VOICE_SHELL_CREDENTIAL_FD === undefined) opened = undefined;
    return key;
  });
}

/** The packaged shell is also the launch service for the daemon it starts. */
export async function shellVoiceSigner() {
  const key = await shellKey();
  return key && createVoiceSupervisor("shell", key);
}

async function openShellKey(): Promise<KeyObject | undefined> {
  try {
    const fd = process.env.MISSION_VOICE_SHELL_CREDENTIAL_FD;
    if (fd !== undefined) return readSigningKey(Number(fd));
    // An external launch service owns that verifier and must supply its matching credential.
    if (process.env.MISSION_VOICE_SHELL_PUBLIC_KEY || !await safeStorage.isAsyncEncryptionAvailable()) return undefined;
    const home = stateDir();
    const file = join(home, "voice", "shell-credential.json");
    const exists = lstatSync(file, { throwIfNoEntry: false });
    let der: Buffer;
    if (exists) {
      const sealed = Buffer.from(JSON.parse(readVoiceRecord(home, file)), "base64");
      const { result } = await safeStorage.decryptStringAsync(sealed);
      der = Buffer.from(result, "base64");
    } else {
      der = generateKeyPairSync("ed25519").privateKey.export({ format: "der", type: "pkcs8" });
    }
    try {
      if (!exists) {
        const sealed = await safeStorage.encryptStringAsync(der.toString("base64"));
        if (!writeVoiceRecord(home, file, sealed.toString("base64"))) throw new Error("Credential storage unavailable");
      }
      return createPrivateKey({ format: "der", type: "pkcs8", key: der });
    } finally { der.fill(0); }
  } catch {
    logMain("Voice playback and plugin approval with the background service are unavailable. Could not open the shell supervisor credential.");
    return undefined;
  }
}
