import { createPrivateKey, createPublicKey, randomBytes, sign, verify, type KeyObject } from "node:crypto";
import { closeSync, fstatSync, readSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { announcementName, readVoiceRecord, retirementDirectory } from "./recovery-files.ts";
import { voiceProcessBirth } from "./process-birth.ts";
import { confinedVoiceListener } from "./supervised-listener.ts";
import { reportBeforeDeadline, SupervisorRetirements } from "./supervisor-retirements.ts";

export class SupervisorStartRefused extends Error {}

export const VOICE_SUPERVISOR_PROOF_HEADER = "x-mission-voice-supervisor-proof";
export type SupervisorReportState = "started" | "exited";
export type SupervisorReporter = (instance: string, state: SupervisorReportState, proof: string, signal?: AbortSignal) => Promise<void | false>;
const verifierEnv = { shell: "MISSION_VOICE_SHELL_PUBLIC_KEY", dev: "MISSION_VOICE_DEV_PUBLIC_KEY" } as const;

function payload(instance: string, state: SupervisorReportState) {
  // Earlier start signatures did not attest filesystem confinement. The exit
  // protocol remains valid for those already-running children after upgrade.
  const protocol = state === "started" ? "mission-voice-confined/v1" : "mission-voice-supervised/v2";
  return Buffer.from([protocol, state, instance].join("\n"));
}

/** Consume a dedicated inherited credential descriptor before spawning any listener. */
export function readSigningKey(fd: number): KeyObject {
  if (!Number.isSafeInteger(fd) || fd < 3) throw new Error("A dedicated supervisor credential descriptor is required.");
  const bytes = Buffer.alloc(49); // RFC 8410 Ed25519 PKCS#8 seed, plus one byte to detect overflow.
  try {
    const stat = fstatSync(fd);
    // A service manager may open a private file under a different, protected OS identity
    // before dropping privileges, or send the same credential on a private pipe at each boot.
    const uid = process.getuid?.();
    const protectedFile = stat.isFile() && uid !== undefined && uid !== 0 && stat.uid !== uid && (stat.mode & 0o077) === 0;
    if (!protectedFile && !stat.isFIFO() && !stat.isSocket()) throw new Error("Unprotected supervisor credential.");
    let size = 0;
    while (size < bytes.length) {
      const n = readSync(fd, bytes, size, bytes.length - size, protectedFile ? size : null);
      if (!n) break;
      size += n;
    }
    if (size !== 48) throw new Error("Invalid supervisor credential.");
    return createPrivateKey({ key: bytes.subarray(0, size), type: "pkcs8", format: "der" });
  } finally {
    bytes.fill(0);
    closeSync(fd);
  }
}

/** Each boot imports the launcher's provisioned key. Only its public verifier goes to the daemon. */
export function createVoiceSupervisor(name: keyof typeof verifierEnv, credential: number | KeyObject) {
  const privateKey = typeof credential === "number" ? readSigningKey(credential) : credential;
  if (privateKey.type !== "private" || privateKey.asymmetricKeyType !== "ed25519") throw new Error("Expected a private Ed25519 supervisor key.");
  const der = createPublicKey(privateKey).export({ type: "spki", format: "der" });
  const prefix = name + "_" + der.toString("hex") + "_";
  const signature = (instance: string, state: SupervisorReportState) =>
    sign(null, payload(instance, state), privateKey).toString("hex");
  // Older Linux watches identified only the outer monitor. They cannot attest namespace exit.
  const watchProtocol = process.platform === "linux" ? "mission-voice-launch-pid/linux-v2" : "mission-voice-launch-pid/v1";
  const watchProof = (instance: string, pid: number, birth?: string) =>
    sign(null, Buffer.from((birth ? [watchProtocol, instance, pid, birth] : [watchProtocol, instance, pid]).join("\n")), privateKey).toString("hex");
  const queues = new Map<string, SupervisorRetirements>();
  const retirements = (home: string) => {
    const path = realpathSync(home);
    let queue = queues.get(path);
    if (!queue) {
      queue = new SupervisorRetirements(path, name, exit => supervisorIssuer(exit.instance, "exited", exit.proof)?.name === name,
        ({ instance, pid, proof, birth }) => instance.startsWith(prefix) && proof === watchProof(instance, pid, birth)
          ? { instance, proof: signature(instance, "exited") } : null);
      queues.set(path, queue);
    }
    return queue;
  };
  return {
    watched(home: string, instance: string, pid: number, birth: string) {
      const path = join(retirementDirectory(home), name + "-" + announcementName(instance) + ".json");
      const watch = JSON.parse(readVoiceRecord(home, path));
      return instance.startsWith(prefix) && watch.instance === instance && watch.pid === pid &&
        watch.birth === birth && watch.proof === watchProof(instance, pid, birth);
    },
    daemonEnv: { [verifierEnv[name]]: der.toString("base64") },
    retryPendingExits: (home: string, report: SupervisorReporter) => retirements(home).resume(report),
    pauseExitRetries: () => { for (const queue of queues.values()) queue.pause(); },
    async launch(stateHome: string, executable: string, args: string[], env: NodeJS.ProcessEnv,
      report: SupervisorReporter, record?: (instance: string, pid?: number, startedAt?: string) => void) {
      const instance = prefix + randomBytes(32).toString("hex");
      const home = realpathSync(stateHome);
      const start = confinedVoiceListener(home, instance);
      const queue = retirements(home);
      queue.connect(report);
      const retire = () => queue.enqueue({ instance, proof: signature(instance, "exited") });
      const startProof = signature(instance, "started");
      const announce = () => reportBeforeDeadline(report, instance, "started", startProof);
      const watch = (pid: number, birth: string) => queue.watch({ instance, pid, birth, proof: watchProof(instance, pid, birth) });
      // Until a child PID replaces this entry, no listener can pass the startup gate.
      watch(process.pid, voiceProcessBirth(process.pid));
      let refused = false;
      let observed = false;
      try {
        record?.(instance);
        refused = await announce() === false;
        if (refused) {
          queue.discardRefused(instance);
          throw new SupervisorStartRefused("Voice supervisor start was refused.");
        }
        const { child, lifetime } = await start(executable, args, env);
        observed = true;
        void lifetime.exited.then(retire);
        try { watch(lifetime.pid, lifetime.birth); record?.(instance, lifetime.pid, lifetime.birth); }
        catch (error) { child.stdin.destroy(); throw error; }
        // Install the observer before release, including for the first child on a fresh home.
        // EOF before this line exits the gate. After release only the OS can establish exit.
        const onBrokenGate = () => {};
        child.stdin.once("error", onBrokenGate);
        await new Promise<void>((resolve, reject) => {
          child.stdin.write("go\n", error => {
            if (error) { child.stdin.destroy(); reject(error); }
            else { child.stdin.off("error", onBrokenGate); resolve(); }
          });
        });
        return { instance, child, reannounce: async () => {
          if (!lifetime.running()) return false;
          return announce();
        } };
      } catch (error) {
        if (refused || observed) throw error;
        // No OS child started. Keep its signed retirement available across launch
        // service restarts while returning the actual launch error to the caller.
        retire();
        throw error;
      }
    },
    exitProof: (instance: string) => signature(instance, "exited"),
  };
}

/** Check the exact event against the immutable issuer embedded in this instance. */
export function supervisorIssuer(instance: string, state: SupervisorReportState, proof?: string) {
  const match = /^(shell|dev)_([a-f0-9]{88})_[a-f0-9]{64}$/u.exec(instance);
  if (!match || !proof || !/^[a-f0-9]{128}$/u.test(proof)) return null;
  try {
    const der = Buffer.from(match[2]!, "hex");
    const key = createPublicKey({ format: "der", type: "spki", key: der });
    if (key.asymmetricKeyType !== "ed25519" || !verify(null, payload(instance, state), key, Buffer.from(proof, "hex"))) return null;
    return { name: match[1] === "shell" ? "shell" as const : "dev" as const, key: der.toString("base64") };
  } catch {
    return null;
  }
}

export function verifySupervisorReport(instance: string, state: SupervisorReportState, proof: string | undefined, knownLaunch: () => boolean): boolean {
  const issuer = supervisorIssuer(instance, state, proof);
  // The original issuer can retire an existing child across verifier rotation.
  return !!issuer && (issuer.key === process.env[verifierEnv[issuer.name]] || (state === "exited" && knownLaunch()));
}
