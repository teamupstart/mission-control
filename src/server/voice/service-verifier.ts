import { createPublicKey, randomUUID } from "node:crypto";
import { once } from "node:events";
import { chmodSync } from "node:fs";
import { createServer, type Socket } from "node:net";
import { loadNativeStateLockBinding } from "../state-ownership-native.ts";

/** Only Electron main may introduce a key. The same executable also runs arbitrary Node scripts. */
export function desktopPeer(socket: Socket): boolean {
  // Node exposes the accepted Unix descriptor through its pipe handle. Fail closed on ABI changes.
  const fd = (socket as Socket & { _handle?: { fd?: number } })._handle?.fd;
  if (fd === undefined || process.platform !== "darwin" || process.execPath !== process.env.MISSION_APP_EXECUTABLE) return false;
  const native = loadNativeStateLockBinding() as ReturnType<typeof loadNativeStateLockBinding> & {
    verifiedDesktopPeer(fd: number): number | undefined;
    processArguments(pid: number): { argv: string[]; env: string[] } | null | undefined;
  };
  const pid = native.verifiedDesktopPeer(fd);
  if (!pid) return false;
  const record = native.processArguments(pid);
  return !!record && !record.env.some(entry => /^(ELECTRON_RUN_AS_NODE|NODE_OPTIONS|MISSION_VOICE_SHELL_CREDENTIAL_FD)=/u.test(entry))
    && !record.argv.some(arg => /^--(type|inspect|inspect-brk|remote-debugging-port)(=|$)/u.test(arg))
    && native.verifiedDesktopPeer(fd) === pid;
}

/** Only the public verifier crosses this socket. Neither the HTTP token nor a signed report
 * can provision a verifier. A new connection cannot rotate this daemon's pinned key. */
export async function serveServiceVerifier(authenticate = desktopPeer) {
  const path = "/tmp/mission-voice-" + randomUUID() + ".sock";
  const server = createServer({ allowHalfOpen: true }, socket => {
    socket.on("error", () => socket.destroy());
    socket.setTimeout(2000, () => socket.destroy());
    let key = "";
    socket.setEncoding("ascii");
    socket.on("data", chunk => {
      key += chunk;
      if (key.length > 60) socket.destroy();
    });
    socket.on("end", () => {
      try {
        if (key.length !== 60 || !authenticate(socket)) return socket.destroy();
        const pub = createPublicKey({ format: "der", type: "spki", key: Buffer.from(key, "base64") });
        if (pub.asymmetricKeyType !== "ed25519" || pub.export({ format: "der", type: "spki" }).toString("base64") !== key) return socket.destroy();
        process.env.MISSION_VOICE_SHELL_PUBLIC_KEY ??= key;
        socket.end(process.env.MISSION_VOICE_SHELL_PUBLIC_KEY === key ? "ok" : "refused");
      } catch { socket.destroy(); }
    });
  });
  server.maxConnections = 8;
  server.listen(path);
  try {
    await once(server, "listening");
    chmodSync(path, 0o600);
    return { path, close: () => server.close() };
  } catch (error) { server.close(); throw error; }
}
